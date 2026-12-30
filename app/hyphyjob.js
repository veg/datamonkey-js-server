const cs = require("../lib/clientsocket.js"),
  logger = require("../lib/logger.js").logger,
  job = require("./job.js"),
  jobdel = require("../lib/jobdel.js"),
  redis = require("redis"),
  Q = require("q"),
  _ = require("underscore"),
  fs = require("fs"),
  path = require("path"),
  JobStatus = require(__dirname + "/../lib/jobstatus.js").JobStatus,
  config = require("../config.json");

var jobRegistry = require("../lib/jobregistry.js");
var redisTtl = require("../lib/redis-ttl.js");

// Use redis as our key-value store
var client = redis.createClient({
  host: config.redis_host,
  port: config.redis_port
});

// Add error handler for Redis client
client.on("error", function(err) {
  logger.error("Redis hyphyjob client error: " + err.message);
});

var hyphyJob = function() {};

hyphyJob.prototype.log = function(notification, complementary_info) {
  var self = this;

  if (complementary_info) {
    logger.info(
      [self.type, self.id, notification, complementary_info].join(" : ")
    );
  } else {
    logger.info([self.type, self.id, notification].join(" : "));
  }
};

hyphyJob.prototype.warn = function(notification, complementary_info) {
  var self = this;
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
  var self = this;
  self.client_socket = new cs.ClientSocket(self.socket, self.id);
};

// Can either initialize a new job or check on previous one
hyphyJob.prototype.init = function() {
  var self = this;

  // store parameters in redis. Not for a checkOnly poll: its params are the
  // poll's, not the job's, and after the job's hash has expired the write
  // recreated it (params only, no TTL), so it was kept forever. The poll's
  // outcome (onComplete/onError/onStatusUpdate) writes whatever it needs.
  if (!self.params["checkOnly"]) {
    logger.info(`Job ${self.id}: Storing parameters in redis`);
    client.hset(self.id, "params", JSON.stringify(self.params));
  }
  
  logger.info(`Job ${self.id}: Attaching socket`);
  self.attachSocket();

  // If check param set, don't start new job
  if (self.params["checkOnly"]) {
    logger.info(`Job ${self.id}: Check only mode, looking up job ${self.params["torque_id"]}`);
    self.torque_id = self.params["torque_id"];
    self.checkJob();
  } else {
    logger.info(`Job ${self.id}: Spawning new job`);
    // #453 belt: the job id is the frontend-supplied Mongo _id (not minted per
    // run), so a reused id may still carry the TTL a PRIOR terminal transition
    // set on its hash. HSET does not clear an existing TTL — persist as the
    // hash (re-)enters the in-flight state.
    redisTtl.persistInFlight(client, self.id);
    self.spawn();
  }
};

hyphyJob.prototype.spawn = function() {
  var self = this;

  self.log("spawning");

  // A class that spawns the process and emits status events
  logger.info(`Job ${self.id}: Creating job runner with qsub_params=${JSON.stringify(self.qsub_params)}`);
  var hyphy_job_runner = new job.jobRunner(self.qsub_params, self.results_fn);

  // On status updates, report to datamonkey-js
  hyphy_job_runner.on("status", function(status) {
    self.log("status", JSON.stringify(status));
    client.hset(self.id, "status", status);
  });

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
  hyphy_job_runner.on("script error", function() {
    // Check that job was not manually cancelled
    client.hget(self.id, "status", function(err, status) {
      if (status != "cancelled") {
        self.onError();
      }
    });
  });

  // When the analysis completes, return the results to datamonkey.
  hyphy_job_runner.on("completed", function() {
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

  logger.info(`Job ${self.id}: Writing input file to ${self.fn}`);
  fs.writeFile(self.fn, self.stream, err => {
    if (err) {
      logger.error(`Job ${self.id}: Error writing input file: ${err.message}`);
      throw err;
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
  var self = this;

  // onJobCreated fires on EVERY "job created" emission, and the status watcher
  // re-emits "job created" on every queued poll tick (job.js status_watcher).
  // Build the once()-guarded active_jobs push exactly ONCE per job instance —
  // rebuilding it here each call gave a fresh guard every tick, so a job queued
  // for N ticks pushed self.id into active_jobs N times (only one removed by the
  // terminal lrem), leaking N-1 phantom entries until restart.
  if (!self.push_job_once) {
    self.push_active_job = function() {
      client.rpush("active_jobs", self.id);
    };
    self.push_job_once = _.once(self.push_active_job);
  }
  self.setTorqueParameters(torque_id);

  // #453 suspenders: scheduler ids are recycled by SLURM/TORQUE and the job id
  // is a reused Mongo _id, so a resurrected/recycled key may still carry the
  // TTL a PRIOR terminal transition set on it. Redis HSET does NOT clear an
  // existing TTL, so we must PERSIST both hashes as they transition (back) to
  // in-flight — otherwise a live job's hash could expire mid-run and break
  // status polling / result delivery / cancel.
  redisTtl.persistInFlight(client, self.id, self.torque_id);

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
    sites: self.params.msa[0].sites,
    sequences: self.params.msa[0].sequences
  };
  
  // Add raw status if available
  if (torque_id.raw_status) {
    status_update.raw_status = torque_id.raw_status;
  }
  
  var str_redis_packet = JSON.stringify(status_update);

  self.log("job created", str_redis_packet);

  // Store job info in Redis
  client.hset(self.id, "torque_id", JSON.stringify({ torque_id: self.torque_id }));
  client.hset(self.id, "status", status_update.status);
  client.hset(self.id, "scheduler", scheduler);
  client.publish(self.id, str_redis_packet);
  
  // Store cross-references in a single hset call to avoid errors
  client.hset(
    self.torque_id, 
    "datamonkey_id", self.id,
    "type", self.type,
    "scheduler", scheduler
  );
  
  // Safely add msa properties if they exist
  if (self.params && self.params.msa && self.params.msa[0]) {
    if (self.params.msa[0].sites !== undefined) {
      client.hset(self.torque_id, "sites", self.params.msa[0].sites);
    }
    if (self.params.msa[0].sequences !== undefined) {
      client.hset(self.torque_id, "sequences", self.params.msa[0].sequences);
    }
  }
  // A job already marked terminal (and then expired) must not come back as a
  // job hash or scheduler-id hash with no TTL. See redisTtl.expireIfOrphaned.
  // Issued after the writes above, so it sees both hashes.
  redisTtl.expireIfOrphaned(client, self.id, self.torque_id);
  
  // Add to active jobs
  self.push_job_once(self.id);
};

hyphyJob.prototype.onComplete = function() {
  var self = this;

  fs.readFile(self.results_fn, "utf8", function(err, data) {
    if (err) {
      // Error reading results file
      self.onError("unable to read results file. " + err);
    } else {
      if (data && data.length > 0) {
        // Prepare redis packet for delivery
        var redis_packet = { results: data };
        redis_packet.type = "completed";

        var str_redis_packet = JSON.stringify(redis_packet);

        // Log that the job has been completed
        self.log("complete", "success");

        // Store packet in redis and publish to channel
        client.hset(
          self.id, 
          "results", str_redis_packet,
          "status", "completed"
        );
        client.publish(self.id, str_redis_packet);

        // Remove id from active_job queue (count 0 drains any historical
        // duplicate entries, not just the first)
        client.lrem("active_jobs", 0, self.id);
        // Bound Redis growth (#453): the job hash embeds the full result JSON,
        // read back on WS reconnect, so we retain (not drop) it and let it
        // expire after the completed-retention window. torque_id is the
        // reverse-lookup hash; expire it on the same window so the live/dead
        // pair die together.
        redisTtl.expireCompleted(client, self.id, self.torque_id);
        jobRegistry.unregister(self.id);
        delete this;
      } else {
        // Empty results file
        self.onError("job seems to have completed, but no results found");
        delete this;
      }
    }
  });
};

hyphyJob.prototype.onStatusUpdate = function(data) {
  var self = this;
  
  // If data is an object, extract the message
  let statusMessage = data;
  if (typeof data === 'object') {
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
  var status_update = {
    msg: self.current_status,
    torque_id: self.torque_id,
    id: self.id,
    analysis_type: self.type,
    stime: self.stime,
    ctime: self.ctime,
    phase: "running",
    scheduler: typeof data === 'object' && data.scheduler ? 
               data.scheduler : 
               (self.submit_type === "qsub" ? "torque" : "slurm")
  };
  
  // Add detailed status information if available
  if (typeof data === 'object') {
    if (data.status) {
      status_update.status = data.status;
    }
    if (data.raw_status) {
      status_update.raw_status = data.raw_status;
    }
  }

  // Prepare redis packet for delivery
  var redis_packet = status_update;
  redis_packet.type = "status update";

  var str_redis_packet = JSON.stringify(redis_packet);

  // Store packet in redis and publish to channel
  client.hset(
    self.id, 
    "status update", str_redis_packet,
    "current_status", self.current_status
  );
  client.publish(self.id, str_redis_packet);
  redisTtl.expireIfOrphaned(client, self.id);

  // Log status update on server
  self.log("status update", str_redis_packet);
};

hyphyJob.prototype.onJobMetadata = function(data) {
  var self = this;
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
    
    var str_redis_packet = JSON.stringify(metadata_update);
    
    self.log("job metadata", str_redis_packet);
    
    // Store and publish metadata in a single call
    client.hset(
      self.id, 
      "status", metadata_update.status,
      "metadata", str_redis_packet
    );
    client.publish(self.id, str_redis_packet);
    redisTtl.expireIfOrphaned(client, self.id);
  }
};

// If a job is cancelled early or the result contents cannot be read
hyphyJob.prototype.onError = function(error) {
  var self = this;

  // The packet that will delivered to datamonkey via the publish command
  var redis_packet = { error: error };
  redis_packet.type = "script error";

  // Read error path contents
  var std_err_promise = Q.nfcall(fs.readFile, self.std_err, "utf-8");
  var progress_fn_promise = Q.nfcall(fs.readFile, self.progress_fn, "utf-8");
  var std_out_promise = Q.nfcall(fs.readFile, self.std_out, "utf-8");

  var promises = [std_err_promise, progress_fn_promise, std_out_promise];

  Q.allSettled(promises).then(function(results) {
    // Prepare redis packet for delivery
    redis_packet.stderr = results[0].value;
    redis_packet.progress = results[1].value;
    redis_packet.stdout = results[2].value;

    var str_redis_packet = JSON.stringify(redis_packet);

    // log error with a warning
    self.warn("script error", str_redis_packet);

    // Publish error messages to redis
    client.hset(self.id, "error", str_redis_packet, "status", "error");
    // #453: onError does NOT route through the completion path, so the terminal
    // TTL must be set here too or errored job hashes leak forever. Shorter
    // window than completed jobs — nobody polls a failed job.
    redisTtl.expireTerminal(client, self.id, self.torque_id);
    client.publish(self.id, str_redis_packet);
    client.lrem("active_jobs", 0, self.id);
    jobRegistry.unregister(self.id);
    client.llen("active_jobs", function(err, n) {
      process.emit("jobCancelled", n);
    });

    delete this;
  });
};

// Called when a job is first created
// Set id and output file names
hyphyJob.prototype.setTorqueParameters = function(torque_id) {
  var self = this;
  
  // Extract the ID, considering both object and string formats
  if (typeof torque_id === 'object' && torque_id.torque_id) {
    self.torque_id = torque_id.torque_id;
  } else if (typeof torque_id === 'string') {
    self.torque_id = torque_id;
  } else {
    // Default case
    self.torque_id = torque_id.toString();
  }
  
  // Determine scheduler type
  const isSlurm = config.submit_type === "sbatch";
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
  var self = this;

  var cb = function() {
    self.onError("job cancelled");
  };

  self.warn("cancel called!");

  self.cancel_once = _.once(jobdel.jobDelete);
  self.cancel_once(self.torque_id, cb);
};

// Return whether job has completed, still running, or aborted
hyphyJob.prototype.checkJob = function() {
  var self = this;

  // Get results file stats
  fs.stat(self.results_fn, (err, res) => {
    if (err || !res) {
      // Get status of job
      var jobStatus = new JobStatus(self.torque_id);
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
