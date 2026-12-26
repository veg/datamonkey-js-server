const cs = require("../lib/clientsocket.js"),
  logger = require("../lib/logger.js").logger,
  job = require("./job.js"),
  jobdel = require("../lib/jobdel.js"),
  fs = require("fs"),
  path = require("path"),
  util = require("util"),
  JobStatus = require(__dirname + "/../lib/jobstatus.js").JobStatus,
  config = require("../lib/config");

const jobRegistry = require("../lib/jobregistry.js");

// Use the shared redis@5 client factory (see lib/redis-client.js). redis@5 is
// promise-native and camelCases commands (hset -> hSet, hget -> hGet,
// rpush -> rPush, lrem -> lRem, llen -> lLen).
const redisClient = require("../lib/redis-client");
const client = redisClient.client;
const { expireCompleted, expireTerminal } = redisClient;

// Native replacement for underscore's _.once: returns a function that invokes
// `fn` at most once, caching and returning that first result thereafter.
function once(fn) {
  let called = false;
  let result;
  return function() {
    if (!called) {
      called = true;
      result = fn.apply(this, arguments);
    }
    return result;
  };
}

// Promisified fs.readFile for the q -> native Promise migration in onError().
const readFileAsync = util.promisify(fs.readFile);

// The submission source becomes a scheduler comment and, when config.json maps
// it in slurm_qos_by_source, a SLURM QOS. See lib/submission-source.js.
const { injectSubmissionSource } = require("../lib/submission-source");

// Cap for the extracted error detail sent to the client (#220). Big enough
// for any HyPhy assertion/error block, small enough to never bloat the
// "script error" packet the way the raw progress/stdout fields can.
const ERROR_DETAILS_MAX_CHARS = 4096;

/**
 * Extract the actionable HyPhy failure reason from the job's log files (#220,
 * datamonkey3 issue). The wrapper scripts pipe HyPhy's stdout into the
 * PROGRESS file (see e.g. gard.sh), so an "## ASSERTION FAILED" block usually
 * sits at the tail of `progress` — while the scheduler's stderr holds only
 * srun/qsub kill noise. Scan progress first, then stderr, then stdout, for
 * the LAST error marker and return from there (capped). Fall back to a tail
 * of stderr, then progress, so the client always gets the most specific text
 * available. Returns "" when there is nothing better than the generic
 * wrapper message.
 */
function extractHyphyError(progress, stderr, stdout) {
  const markers = [
    "Master node received an error",
    "## ASSERTION FAILED",
    "### FATAL ERROR",
    "Error:"
  ];
  const sources = [progress, stderr, stdout];
  for (const src of sources) {
    if (!src || typeof src !== "string") continue;
    for (const marker of markers) {
      const at = src.lastIndexOf(marker);
      if (at !== -1) {
        return src.slice(at, at + ERROR_DETAILS_MAX_CHARS).trim();
      }
    }
  }
  // No explicit marker anywhere: prefer a non-empty stderr tail (real crash
  // output), else the progress tail (where HyPhy stdout ends up).
  for (const src of [stderr, progress]) {
    if (src && typeof src === "string" && src.trim().length > 0) {
      return src.slice(-2048).trim();
    }
  }
  return "";
}

// Base job runner. Declared as a class so subclasses can use `class X extends
// hyphyJob` (ES inheritance) instead of util.inherits. The methods are attached
// to the prototype below (valid on a class prototype) rather than inlined, to
// keep this a minimal, low-risk conversion — no method bodies move. No code
// ever does `new hyphyJob` directly; it is only ever subclassed.
class hyphyJob {}

hyphyJob.prototype.log = function(notification, complementary_info) {
  const self = this;

  if (complementary_info) {
    logger.info(
      [self.type, self.id, notification, complementary_info].join(" : ")
    );
  } else {
    logger.info([self.type, self.id, notification].join(" : "));
  }
};

hyphyJob.prototype.warn = function(notification, complementary_info) {
  const self = this;
  if (complementary_info) {
    logger.warn(
      [self.type, self.id, notification, complementary_info].join(" : ")
    );
  } else {
    logger.warn([self.type, self.id, notification].join(" : "));
  }
};

// Attach socket to redis channel
hyphyJob.prototype.attachSocket = function() {
  const self = this;
  logger.info(`[DEBUG REDIS] Attaching socket to job ${self.id}`);
  self.client_socket = new cs.ClientSocket(self.socket, self.id);
};

// How long a terminal job keeps its subscriber after the terminal writes
// settle. The ClientSocket normally closes itself as soon as it relays the
// terminal packet; this is the backstop for when it never sees one (publish
// failed, or an override such as hivtrace delivers results without
// publishing). The grace period lets an in-flight terminal packet reach the
// socket before the subscriber goes away.
hyphyJob.SUBSCRIBER_RELEASE_GRACE_MS = 30 * 1000;

/**
 * Release this job's Redis pub/sub subscriber once the job is terminal.
 * Idempotent: ClientSocket.close() ignores repeat calls.
 */
hyphyJob.prototype.releaseSubscriber = function() {
  const self = this;
  const client_socket = self.client_socket;
  if (!client_socket) return;
  const timer = setTimeout(function() {
    client_socket.close();
  }, hyphyJob.SUBSCRIBER_RELEASE_GRACE_MS);
  if (timer && typeof timer.unref === "function") timer.unref();
};

// Can either initialize a new job or check on previous one
hyphyJob.prototype.init = function() {
  const self = this;

  // store parameters in redis
  logger.info(`Job ${self.id}: Storing parameters in redis`);
  client.hSet(self.id, "params", JSON.stringify(self.params));
  
  logger.info(`Job ${self.id}: Attaching socket`);
  self.attachSocket();

  // If check param set, don't start new job
  if (self.params["checkOnly"]) {
    logger.info(`Job ${self.id}: Check only mode - validating parameters`);
    // #453: a checkOnly run writes a transient `check-<ts>` params hash but
    // never spawns a job, so it never reaches a terminal path that would set a
    // TTL — one such hash accumulates per submission/validation. Expire it on
    // the short terminal window; the validation result is emitted to the socket
    // synchronously below and nothing reads this hash afterward.
    expireTerminal(self.id);
    // For check-only, just validate parameters and emit result
    self.validateParameters();
  } else {
    logger.info(`Job ${self.id}: Spawning new job`);
    self.spawn();
  }
};

hyphyJob.prototype.spawn = function() {
  const self = this;

  self.log("spawning");

  const source = (self.params && self.params.submission_source)
            || (self.params && self.params.analysis && self.params.analysis.submission_source)
            || "unknown";
  self.qsub_params = injectSubmissionSource(self.qsub_params, source, config.submit_type, config);

  // A class that spawns the process and emits status events
  logger.info(`[JOB START] Job ${self.id}: Creating job runner`);
  logger.info(`[JOB START] Submit type: ${job.jobRunner.prototype.submit_type || config.submit_type}`);
  logger.info(`[JOB START] Parameters: ${JSON.stringify(self.qsub_params)}`);
  logger.info(`[JOB START] Results file: ${self.results_fn}`);
  logger.info(`[DEBUG HYPHY] Job ${self.id}: About to create jobRunner instance`);
  const hyphy_job_runner = new job.jobRunner(self.qsub_params, self.results_fn);
  logger.info(`[DEBUG HYPHY] Job ${self.id}: jobRunner instance created successfully`);

  // On status updates, report to datamonkey-js
  hyphy_job_runner.on("status update", function() {
    // HyPhy publishes updates to a specified progress file
    fs.readFile(self.progress_fn, "utf8", function(err, data) {
      if (err) {
        self.log(
          "status update",
          "error reading progress file " + self.progress_fn + ". error: " + err
        );
      } else if (data) {
        self.onStatusUpdate(data);
      } else {
        // No status update could be read,
        // but this could be due to the job just starting
        self.log("read progress file, but no data");
        self.onStatusUpdate(data);
      }
    });
  });

  // On errors, report to datamonkey-js
  hyphy_job_runner.on("script error", function(message) {
    // Check that job was not manually cancelled. redis@5 hGet returns a promise.
    client.hGet(self.id, "status").then(function(status) {
      if (status != "cancelled") {
        // #220: the runner's message ("<scheduler> process failed with exit
        // code: N" etc.) was previously dropped — onError() ran with an
        // undefined error and the client saw no reason at all.
        self.onError(message || "job runner reported a script error");
      }
    }).catch(function(err) {
      logger.error("Redis hGet status failed: " + err.message);
      self.onError();
    });
  });

  // When the analysis completes, return the results to datamonkey.
  hyphy_job_runner.on("completed", function() {
    logger.info(`[DEBUG HYPHY] Job ${self.id}: Received completed event from job runner`);
    self.onComplete();
  });

  // Report the torque job id back to datamonkey
  hyphy_job_runner.on("job created", function(torque_id) {
    self.onJobCreated(torque_id);
  });

  // Report the torque job id back to datamonkey
  hyphy_job_runner.on("job metadata", function(status) {
    self.onJobMetadata(status);
  });

  logger.info(`Job ${self.id}: Writing input file to ${self.fn}`, {
    stream_type: typeof self.stream,
    stream_length: self.stream ? (typeof self.stream === "string" ? self.stream.length : "not string") : 0,
    stream_is_null: self.stream === null,
    stream_is_undefined: self.stream === undefined
  });
  
  // Handle different types of stream data
  let dataToWrite = "";
  if (self.stream) {
    if (typeof self.stream === "string") {
      dataToWrite = self.stream;
      logger.info(`Job ${self.id}: Using string stream data, length: ${dataToWrite.length}`);
    } else if (Buffer.isBuffer(self.stream)) {
      dataToWrite = self.stream;
      logger.info(`Job ${self.id}: Using buffer stream data, length: ${dataToWrite.length}`);
    } else if (typeof self.stream === "object") {
      // If stream is an object, stringify it
      dataToWrite = JSON.stringify(self.stream);
      logger.info(`Job ${self.id}: Using object stream data, stringified length: ${dataToWrite.length}`);
    } else {
      dataToWrite = String(self.stream);
      logger.info(`Job ${self.id}: Using converted string stream data, length: ${dataToWrite.length}`);
    }
  } else {
    logger.warn(`Job ${self.id}: Stream is null/undefined, writing empty file`);
  }
  
  logger.info(`Job ${self.id}: About to write ${dataToWrite.length} bytes to ${self.fn}`);
  
  fs.writeFile(self.fn, dataToWrite, err => {
    if (err) {
      logger.error(`Job ${self.id}: Error writing input file: ${err.message}`);
      self.socket.emit("script error", {
        error: "Failed to write input file: " + err.message
      });
      return;
    }

    logger.info(`Job ${self.id}: Input file written successfully, submitting job`);
    
    // Pass filename in as opposed to generating it in spawn_hyphyJob
    hyphy_job_runner.submit(self.qsub_params, self.output_dir);
    
    logger.info(`Job ${self.id}: Job submitted to runner`);
  });

  // Register in the central job registry; a single process-level
  // "cancelJob" listener (lib/jobregistry.js) broadcast-cancels all
  // live jobs without leaking one listener per job (GH #400).
  jobRegistry.register(self);

  // Release the registry slot (and the redis subscriber) if the user
  // disconnects before the job reaches a terminal state.
  self.socket.on("disconnect", function() {
    self.log("user disconnected");
    if (self.client_socket) self.client_socket.close();
    jobRegistry.unregister(self.id);
  });
};

hyphyJob.prototype.onJobCreated = function(torque_id) {
  const self = this;

  // onJobCreated fires on EVERY "job created" emission, and the status watcher
  // re-emits "job created" on every queued poll tick (job.js status_watcher).
  // Build the once()-guarded active_jobs push exactly ONCE per job instance —
  // rebuilding it here each call gave a fresh guard every tick, so a job queued
  // for N ticks pushed self.id into active_jobs N times (only one removed by the
  // terminal lRem count=1), leaking N-1 phantom entries until restart.
  if (!self.push_job_once) {
    self.push_active_job = function() {
      client.rPush("active_jobs", self.id);
    };
    self.push_job_once = once(self.push_active_job);
  }
  self.setTorqueParameters(torque_id);

  // Enhanced job info for client
  const scheduler = torque_id.scheduler || "unknown";
  
  // Create a status update packet
  const status_update = {
    type: "job created",
    torque_id: self.torque_id,
    id: self.id,
    status: torque_id.status || "queued",
    analysis_type: self.type,
    scheduler: scheduler,
    created_time: torque_id.ctime || new Date().toISOString(),
    sites: (self.params.msa && self.params.msa[0]) ? self.params.msa[0].sites : 0,
    sequences: (self.params.msa && self.params.msa[0]) ? self.params.msa[0].sequences : 0
  };
  
  // Add raw status if available
  if (torque_id.raw_status) {
    status_update.raw_status = torque_id.raw_status;
  }
  
  const str_redis_packet = JSON.stringify(status_update);

  self.log("job created", str_redis_packet);

  // Store job info in Redis. #453: a job id is the frontend-supplied Mongo _id
  // (not minted per run) and scheduler ids are recycled by SLURM/TORQUE, so a
  // resurrected/recycled key may still carry the TTL a PRIOR terminal transition
  // set on it. redis HSET does NOT clear an existing TTL, so we must PERSIST both
  // hashes as they transition (back) to in-flight — otherwise a live job's hash
  // could expire mid-run and break status polling / result delivery / cancel.
  client.persist(self.id).catch(function (err) {
    logger.error("[REDIS] persist(job hash) failed for " + self.id + ": " + err.message);
  });
  client.persist(self.torque_id).catch(function (err) {
    logger.error("[REDIS] persist(torque hash) failed for " + self.torque_id + ": " + err.message);
  });
  client.hSet(self.id, "torque_id", JSON.stringify({ torque_id: self.torque_id }));
  client.hSet(self.id, "status", status_update.status);
  client.hSet(self.id, "scheduler", scheduler);
  client.publish(self.id, str_redis_packet);

  // Store cross-references. redis@5 hSet takes an object for multi-field sets
  // (the old variadic field/value form is no longer supported).
  client.hSet(self.torque_id, {
    datamonkey_id: self.id,
    type: self.type,
    scheduler: scheduler
  });

  // Safely add msa properties if they exist. hSet coerces numbers to strings,
  // but rejects undefined, so keep the existing guards.
  if (self.params && self.params.msa && self.params.msa[0]) {
    if (self.params.msa[0].sites !== undefined) {
      client.hSet(self.torque_id, "sites", String(self.params.msa[0].sites));
    }
    if (self.params.msa[0].sequences !== undefined) {
      client.hSet(self.torque_id, "sequences", String(self.params.msa[0].sequences));
    }
  }
  
  // Add to active jobs
  self.push_job_once(self.id);
};

/**
 * Shared terminal-completion finalizer. Every onComplete path (base and the
 * gard/difFubar/hivtrace overrides) MUST route its terminal redis writes
 * through here so the hardening lives in one place: batched hSet/publish/lRem
 * under Promise.all().catch (a rejected redis@5 write can't silently zombie the
 * job) plus jobRegistry.unregister (drop the finished job from the live map so
 * a later cancelAll can't act on it). Historically each override re-implemented
 * this and battle-tests kept finding one that had drifted (missing unregister,
 * fire-and-forget writes); a single helper removes that whole bug class.
 *
 * @param {object} hashFields  fields to hSet on self.id (e.g. {results, status})
 * @param {string} [publishPacket]  stringified packet to publish on self.id.
 *   Omit (undefined) to skip the publish — hivtrace delivers results via the
 *   socket directly and does not publish a completion packet.
 */
hyphyJob.prototype.finalizeCompletion = function(hashFields, publishPacket) {
  const self = this;
  const writes = [
    client.hSet(self.id, hashFields),
    // Remove id from active_job queue
    client.lRem("active_jobs", 1, self.id),
    // Bound Redis growth (#453): the job hash embeds the full result JSON, read
    // back on WS reconnect + MCP get_results, so we retain (not drop) it and let
    // it expire after the completed-retention window. Set here — the single
    // completion chokepoint every override (gard/difFubar/hivtrace) routes
    // through — so they all inherit the TTL. expireCompleted never rejects, so
    // it is safe to fold into this batch. torque_id is the reverse-lookup hash;
    // expire it on the same window so the live/dead pair die together.
    expireCompleted(self.id, self.torque_id)
  ];
  if (publishPacket !== undefined) {
    writes.push(client.publish(self.id, publishPacket));
  }
  Promise.all(writes)
    .catch(function(err) {
      logger.error(
        `[REDIS] Terminal completion write failed for job ${self.id} - job may be left as a zombie: ${err.message}`
      );
    })
    .then(function() {
      self.releaseSubscriber();
    });
  // Drop the finished job from the live registry.
  jobRegistry.unregister(self.id);
};

hyphyJob.prototype.onComplete = function() {
  const self = this;

  fs.readFile(self.results_fn, "utf8", function(err, data) {
    if (err) {
      // Error reading results file
      self.onError("unable to read results file. " + err);
    } else {
      if (data && data.length > 0) {
        // Prepare redis packet for delivery
        const redis_packet = { results: data };
        redis_packet.type = "completed";
        // #209: terminal packets carry the job id, like "status update" always
        // has. Without it a client holding several concurrent jobs on one socket
        // cannot tell which job just finished. Stamped here rather than in
        // finalizeCompletion because that helper receives an already-serialised
        // string, and re-parsing a results payload that can approach the 50 MB
        // guard below purely to insert one field is not worth it.
        redis_packet.id = self.id;

        const str_redis_packet = JSON.stringify(redis_packet);

        // Log that the job has been completed
        self.log("complete", "success");

        // Debug Redis publishing
        logger.info(`[DEBUG REDIS] Publishing completion to channel: ${self.id}`);
        logger.info(`[DEBUG REDIS] Completion data length: ${str_redis_packet.length} bytes`);
        logger.info(`[DEBUG REDIS] Completion packet type: ${redis_packet.type}`);
        logger.info(`[DEBUG REDIS] Results data length: ${data.length} bytes`);

        // Check if message is too large (Redis default max is 512MB but practical limit is lower)
        const MAX_REDIS_MESSAGE_SIZE = 50 * 1024 * 1024; // 50MB
        if (str_redis_packet.length > MAX_REDIS_MESSAGE_SIZE) {
          logger.warn(`[DEBUG REDIS] WARNING: Completion message is very large (${(str_redis_packet.length / 1024 / 1024).toFixed(2)}MB)`);
          logger.warn("[DEBUG REDIS] This may cause issues with Redis pub/sub");
        }

        // Store packet in redis + publish + dequeue + unregister (shared helper).
        self.finalizeCompletion(
          { results: str_redis_packet, status: "completed" },
          str_redis_packet
        );
        logger.info(`[DEBUG REDIS] Published completion event to Redis channel: ${self.id}`);
      } else {
        // Empty results file
        self.onError("job seems to have completed, but no results found");
      }
    }
  });
};

hyphyJob.prototype.onStatusUpdate = function(data) {
  const self = this;
  
  // If data is an object, extract the message
  let statusMessage = data;
  if (typeof data === "object") {
    if (data.status) {
      statusMessage = `Status: ${data.status}`;
      if (data.raw_status) {
        statusMessage += ` (${data.raw_status})`;
      }
    } else {
      statusMessage = JSON.stringify(data);
    }
  }
  
  self.current_status = statusMessage;

  // Create enhanced status update with scheduler info
  const status_update = {
    msg: self.current_status,
    torque_id: self.torque_id,
    id: self.id,
    analysis_type: self.type,
    stime: self.stime,
    ctime: self.ctime,
    phase: "running",
    scheduler: typeof data === "object" && data.scheduler ? 
      data.scheduler : 
      (self.submit_type === "qsub" ? "torque" : "slurm")
  };
  
  // Add detailed status information if available
  if (typeof data === "object") {
    if (data.status) {
      status_update.status = data.status;
    }
    if (data.raw_status) {
      status_update.raw_status = data.raw_status;
    }
  }

  // Prepare redis packet for delivery
  const redis_packet = status_update;
  redis_packet.type = "status update";

  const str_redis_packet = JSON.stringify(redis_packet);

  // Store packet in redis and publish to channel
  logger.info(`[DEBUG REDIS] Publishing status update to channel: ${self.id}`);
  logger.info(`[DEBUG REDIS] Status update data: ${str_redis_packet}`);
  
  client.hSet(self.id, {
    "status update": str_redis_packet,
    current_status: self.current_status
  });
  client.publish(self.id, str_redis_packet);

  // Log status update on server
  self.log("status update", str_redis_packet);
};

hyphyJob.prototype.onJobMetadata = function(data) {
  const self = this;
  self.stime = data.stime;
  self.ctime = data.ctime;
  
  // Publish job metadata to Redis for client updates
  if (data && (data.status || data.raw_status)) {
    // Create a metadata update packet
    const metadata_update = {
      type: "job metadata",
      torque_id: self.torque_id,
      id: self.id,
      status: data.status || "running",
      analysis_type: self.type,
      scheduler: data.scheduler || (self.submit_type === "qsub" ? "torque" : "slurm"),
      stime: self.stime,
      ctime: self.ctime
    };
    
    // Add raw status if available
    if (data.raw_status) {
      metadata_update.raw_status = data.raw_status;
    }
    
    const str_redis_packet = JSON.stringify(metadata_update);
    
    self.log("job metadata", str_redis_packet);
    
    // Store and publish metadata in a single call
    client.hSet(self.id, {
      status: metadata_update.status,
      metadata: str_redis_packet
    });
    client.publish(self.id, str_redis_packet);
  }
};

// If a job is cancelled early or the result contents cannot be read
hyphyJob.prototype.onError = function(error) {
  const self = this;

  // The packet that will delivered to datamonkey via the publish command
  const redis_packet = { error: error };
  redis_packet.type = "script error";
  // #209: see onComplete — a failing job must be attributable to a job id too,
  // and onError does not route through finalizeCompletion at all.
  redis_packet.id = self.id;

  // Read error path contents. q's Q.nfcall + Q.allSettled are replaced with
  // native promisified fs.readFile + Promise.allSettled. NOTE: q's settled
  // result shape is {state, value/reason} whereas native is
  // {status:'fulfilled'|'rejected', value/reason}. A rejected read therefore
  // has no `.value`, so the `|| "No ... content"` fallbacks below cover the
  // missing-file case exactly as before.
  const std_err_promise = readFileAsync(self.std_err, "utf-8");
  const progress_fn_promise = readFileAsync(self.progress_fn, "utf-8");
  const std_out_promise = readFileAsync(self.std_out, "utf-8");

  const promises = [std_err_promise, progress_fn_promise, std_out_promise];

  Promise.allSettled(promises).then(function(results) {
    // Prepare redis packet for delivery
    redis_packet.stderr = results[0].value || "No stderr content";
    redis_packet.progress = results[1].value || "No progress content";
    redis_packet.stdout = results[2].value || "No stdout content";
    // #220: surface the actionable HyPhy failure (e.g. an "## ASSERTION
    // FAILED" block) in a compact structured field. The raw fields above are
    // kept for compatibility, but the client UI shows `details` — extraction
    // runs on the RAW reads (not the placeholder strings) so a missing file
    // never masquerades as content.
    redis_packet.details = extractHyphyError(
      results[1].value,
      results[0].value,
      results[2].value
    );

    const str_redis_packet = JSON.stringify(redis_packet);

    // Enhanced logging for script errors
    logger.error(`[SCRIPT ERROR] Job ${self.id} failed`);
    logger.error(`[SCRIPT ERROR] Progress file: ${self.progress_fn}`);
    logger.error(`[SCRIPT ERROR] Stderr file: ${self.std_err}`);
    logger.error(`[SCRIPT ERROR] Stdout file: ${self.std_out}`);
    logger.error(`[SCRIPT ERROR] Stderr content: ${redis_packet.stderr}`);
    logger.error(`[SCRIPT ERROR] Progress content: ${redis_packet.progress}`);
    logger.error(`[SCRIPT ERROR] Stdout content: ${redis_packet.stdout}`);

    // log error with a warning
    self.warn("script error", str_redis_packet);

    // Publish error messages to redis
    Promise.all([
      client.hSet(self.id, {
        error: str_redis_packet,
        status: "error"
      }),
      client.publish(self.id, str_redis_packet),
      client.lRem("active_jobs", 1, self.id),
      // #453: onError does NOT route through finalizeCompletion, so the terminal
      // TTL must be set here too or errored job hashes leak forever. Shorter
      // window than completed jobs — nobody polls a failed job.
      expireTerminal(self.id, self.torque_id)
    ])
      .catch(function(err) {
        logger.error(
          `[REDIS] Terminal error write failed for job ${self.id} - job may be left as a zombie: ${err.message}`
        );
      })
      .then(function() {
        self.releaseSubscriber();
      });
    jobRegistry.unregister(self.id);
    // redis@5 lLen returns a promise instead of taking an (err, n) callback.
    client.lLen("active_jobs").then(function(n) {
      process.emit("jobCancelled", n);
    }).catch(function(err) {
      logger.error("Redis lLen active_jobs failed: " + err.message);
    });
  });
};

// Called when a job is first created
// Set id and output file names
hyphyJob.prototype.setTorqueParameters = function(torque_id) {
  const self = this;
  
  // Extract the ID, considering both object and string formats
  if (typeof torque_id === "object" && torque_id.torque_id) {
    self.torque_id = torque_id.torque_id;
  } else if (typeof torque_id === "string") {
    self.torque_id = torque_id;
  } else {
    // Default case
    self.torque_id = torque_id.toString();
  }
  
  // Determine scheduler type.
  // NOTE: config.submit_type is one of "slurm" | "qsub" | "local" (see
  // lib/config.js). This previously compared against "sbatch" — a value the
  // enum never holds — so isSlurm was ALWAYS false and the SLURM log-path
  // branch below was dead code: onError() then read the (nonexistent)
  // torque-style log path instead of the real SLURM <type>_<id>_<jobid>.err
  // files, dropping stderr from error reports. See #410 (2nd battle-test).
  const isSlurm = config.submit_type === "slurm";
  self.scheduler = isSlurm ? "slurm" : "torque";
  
  // Set output file paths based on scheduler type
  if (isSlurm) {
    // SLURM: logs are stored with method name and job ID as suffix for uniqueness
    const baseFileName = self.qsub_script_name.replace(".sh", "");
    self.std_err = path.join(self.output_dir, `${baseFileName}_${self.id}_${self.torque_id}.err`);
    self.std_out = path.join(self.output_dir, `${baseFileName}_${self.id}_${self.torque_id}.out`);
  } else {
    // Torque: logs have .e and .o prefixes with job ID
    self.std_err = path.join(self.output_dir, self.qsub_script_name) + ".e" + self.torque_id.split(".")[0];
    self.std_out = path.join(self.output_dir, self.qsub_script_name) + ".o" + self.torque_id.split(".")[0];
  }
  
  // Log the paths for debugging
  logger.info(`Job ${self.id} (${self.torque_id}) using ${self.scheduler} scheduler`);
  logger.info(`Standard error log: ${self.std_err}`);
  logger.info(`Standard output log: ${self.std_out}`);
};

// Cancel the job and report an error
hyphyJob.prototype.cancel = function() {
  const self = this;

  const cb = function() {
    self.onError("job cancelled");
  };

  self.warn("cancel called!");

  self.cancel_once = once(jobdel.jobDelete);
  self.cancel_once(self.torque_id, cb);
};

// Validate parameters for check-only mode
hyphyJob.prototype.validateParameters = function() {
  const self = this;
  
  // Basic validation - can be overridden by specific analysis types
  const errors = [];
  let valid = true;
  
  // Check required parameters based on analysis type
  if (!self.params.analysis_type) {
    errors.push("analysis_type is required");
    valid = false;
  }
  
  if (!self.params.genetic_code) {
    errors.push("genetic_code is required");
    valid = false;
  }
  
  // Emit validation result
  self.socket.emit("validated", {
    valid: valid,
    errors: errors
  });
  
  // Disconnect after validation. A check-only run never publishes anything,
  // and the MCP/REST stub socket's disconnect() does not emit "disconnect",
  // so release the subscriber explicitly.
  if (self.client_socket) self.client_socket.close();
  self.socket.disconnect();
};

// Return whether job has completed, still running, or aborted
hyphyJob.prototype.checkJob = function() {
  const self = this;

  // Get results file stats
  fs.stat(self.results_fn, (err, res) => {
    if (err || !res) {
      // Get status of job
      const jobStatus = new JobStatus(self.torque_id);
      jobStatus.returnJobStatus(self.torque_id, function(err, status) {
        if (err) {
          // If job has no status returned and there are no results, return aborted
          self.warn("no status, and no completed results; job aborted");
          self.onError("no status, and no completed results; job aborted");
          return;
        } else {
          // If job has status returned, don't do anything
          self.log("status", status);
          self.onStatusUpdate(status);
          return;
        }
      });
    } else if (res.size > 0) {
      //If job has no status returned and there are results, return completed
      self.onComplete();
      return;
    } else {
      self.warn("no status, and no completed results; job aborted");
      self.onError("no status, and no completed results; job aborted");
      return;
    }
  });
};

exports.hyphyJob = hyphyJob;
// Exported for tests (#220); not part of the public API.
exports.extractHyphyError = extractHyphyError;
