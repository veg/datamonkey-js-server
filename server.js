const config = require("./lib/config"),
  // commander >=7 stopped exporting a Command instance directly and moved
  // parsed options off the program object onto .opts()
  { program } = require("commander"),
  path = require("path"),
  // The 16 standard analyses are required by lib/routes/analysis-routes.js.
  // hivtrace is special-cased and passed into the route registry.
  hivtrace = require("./app/hivtrace/hivtrace.js"),
  job = require("./app/job.js"),
  router = require(path.join(__dirname, "/lib/router.js")),
  analysisRoutes = require("./lib/routes/analysis-routes.js"),
  JobQueue = require(path.join(__dirname, "/lib/jobqueue.js")).JobQueue,
  logger = require("./lib/logger.js").logger,
  resultStore = require("./lib/result-store.js"),
  publishHandler = require("./lib/publish-handler.js"),
  // Derive the CLI version from package.json so it can never drift (was
  // hardcoded to a stale "2.8.0").
  pkg = require("./package.json");

//Script parameter for defining port number.
program
  .version(pkg.version)
  .usage("[options] <file ...>")
  .option("-p, --port <n>", "Port number", parseInt)
  .parse(process.argv);


//Assigns port number to variable, if none then refer to config.json
const ioOptions = { 
  "maxHttpBufferSize" : 1e8,
  cors: {
    origin: ["http://localhost:5173", "http://localhost:3000"],
    methods: ["GET", "POST"]
  }
};
let ioPort = config.port;

if (program.opts().port) {
  ioPort = program.opts().port;
}

const io = require("socket.io")(ioPort, ioOptions);

// Use the shared redis@5 client factory (see lib/redis-client.js). redis@5 is
// promise-native, so commands return promises and are camelCased
// (del stays del, hgetall -> hGetAll).
const { client, ready } = require("./lib/redis-client");
const reconcile = require("./lib/reconcile");
const mcp = require("./lib/mcp");

// Reconcile active_jobs against the live scheduler queue (#455) instead of
// blindly clearing it — jobs still live on the scheduler survive the restart;
// terminal/orphaned entries are dropped and their hashes get retention TTLs
// (#453). Socket handler registration AND the MCP server (v3's second spawn
// surface) are gated on reconciliation so no new submission can race the
// snapshot or the SCAN sweep. reconcileActiveJobs never rejects (fail-open)
// and the snapshot exec carries a 15s timeout, so boot always completes; the
// .catch is belt-and-braces. The io port still binds immediately (same
// v2-shipped contract; clients in the sub-second window auto-reconnect).
ready
  .then(function () {
    return reconcile.reconcileActiveJobs(client);
  })
  .then(registerHandlers)
  .catch(function (err) {
    logger.error("reconcile : unexpected boot error, registering handlers anyway: " + err.message);
    registerHandlers();
  });

function registerHandlers() {
  // For every new connection...
  io.sockets.on("connection", function(socket) {
    //Routes
    socket.on("job queue", function(jobs) {
      JobQueue(function(jobs) {
        socket.emit("job queue", jobs);
        socket.disconnect();
      });
    });

    // Query job status by ID (for reconnection after page refresh)
    socket.on("job:status", function(params, callback) {
      if (!params || !params.jobId) {
        if (callback) callback({ status: "error", error: "Missing jobId" });
        return;
      }

      // redis@5 hGetAll returns a promise resolving to the hash (an empty object
      // when the key is missing), so treat an empty object as "not found".
      client.hGetAll(params.jobId).then(function(jobData) {
        if (!jobData || Object.keys(jobData).length === 0) {
          if (callback) callback({ status: "not_found" });
          return;
        }

        const response = {
          status: jobData.status || "unknown",
          torque_id: jobData.torque_id
        };

        if (jobData.status === "completed" && jobData.results) {
          // Results are stored as: {"results":"{ stringified JSON }","type":"completed"}
          response.results = resultStore.unwrapStoredResults(jobData.results);
        }

        if (jobData.error) {
          response.error = jobData.error;
        }

        if (callback) callback(response);
      }).catch(function(err) {
        logger.error("Redis hGetAll job:status failed: " + err.message);
        if (callback) callback({ status: "not_found" });
      });
    });

    // Read-only result fetch for permalinks (/results/<jobId> in DM3). Kept
    // apart from job:status, whose `not_found` tells a submitting client its
    // job was never accepted. See lib/result-store.js.
    socket.on("result:get", resultStore.createResultGetHandler({ socket: socket }));

    // Opt-in publishing of browser-made results (disabled unless
    // publish_enabled is set). See lib/publish-handler.js.
    socket.on("result:publish", publishHandler.createPublishHandler(socket));
    socket.on("result:unpublish", publishHandler.createUnpublishHandler(socket));

    const r = new router.io(socket);

    // Analysis routes are data-driven — see lib/routes/analysis-routes.js.
    // It reproduces the 16 standard spawn/check/resubscribe/cancel blocks plus
    // the special hivtrace analysis. (Phase 3, #410)
    analysisRoutes.registerAnalysisRoutes(r, socket, { hivtrace: hivtrace });

    // Acknowledge new connection
    socket.emit("connected", { hello: "Ready to serve" });

  });

  // Start MCP server on separate port
  mcp.startMcpServer(config, client);
}

process.setMaxListeners(20); // bounded; GH #400 removed per-job cancelJob listeners

// -----------------------------------------------------------------------------
// Global process-level error handlers (Phase 0 guardrails, #410)
//
// These are a safety net for errors that escape the normal request/socket
// handling and would otherwise be handled by Node's default behavior.
// They log loudly through the existing winston logger so failures are visible
// in production, rather than being lost to stderr in a PM2 cluster worker.
// -----------------------------------------------------------------------------

// Unhandled promise rejections: log with full error + stack, but do NOT exit.
// A rejected promise leaves the process in a known-enough state to keep serving
// other requests; killing the worker here would be more disruptive than useful.
process.on("unhandledRejection", (reason, promise) => {
  logger.error("Unhandled promise rejection (#410 guardrail)", {
    reason: reason instanceof Error ? reason.message : reason,
    stack: reason instanceof Error ? reason.stack : null,
    promise: String(promise),
  });
});

// Uncaught exceptions: an exception reached the top of the stack, so this worker
// is in an unknown/undefined state. Log it, then exit non-zero after a short
// flush delay so the winston transport can write the record. PM2 will restart
// the worker. We deliberately do NOT swallow this — a corrupted process should
// be replaced, not kept alive serving requests from an unknown state.
process.on("uncaughtException", (err) => {
  logger.error("Uncaught exception — restarting worker (#410 guardrail)", {
    message: err && err.message,
    stack: err && err.stack,
  });
  // Give the logger a moment to flush before exiting; PM2 handles the restart.
  setTimeout(() => process.exit(1), 500);
});
