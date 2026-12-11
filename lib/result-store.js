/**
 * lib/result-store.js — read-only access to a finished job's result by job id,
 * for DM3 result permalinks (`result:get` socket event).
 *
 * Redis keeps a completed job's hash only as a reconnect cache (24h by default,
 * and first in line for eviction). The durable copy is the HyPhy result file the
 * job wrote to `<app>/<method>/output/<id>.<SUFFIX>.json`. getResult() tries
 * Redis first, then that file.
 *
 * Only the result JSON, the method and an expiry date are returned. The stored
 * alignment and the job `params` are never read or served.
 *
 * The id is checked against PERMALINK_ID_RE before anything else, so no
 * filesystem or Redis access happens for malformed ids, and the file path is
 * built only from the descriptor's directory and the validated id.
 */

const fs = require("fs");
const path = require("path");
const config = require("./config");
const logger = require("./logger").logger;
const { parsePermalinkId } = require("./permalink-id");
const publishedStore = require("./published-store");
const limits = require("./publish-limits");

const DAY_MS = 86400 * 1000;
const DEFAULT_RETENTION_DAYS = 365;

/**
 * Unwrap the `results` field of a job hash. It is stored as
 * JSON.stringify({ results: "<HyPhy JSON string>", type: "completed", id }).
 * Returns the parsed HyPhy document; if the field cannot be parsed, returns the
 * raw string unchanged (callers that need an object check the type).
 */
function unwrapStoredResults(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed.results && typeof parsed.results === "string") {
      return JSON.parse(parsed.results);
    }
    return parsed.results || parsed;
  } catch (e) {
    logger.error("Error parsing job results: " + e.message);
    return raw;
  }
}

// Where a method's result file lives. Factory-built analyses carry their
// descriptor; GARD is hand-written and follows the same layout.
function locate(backendMethod) {
  const { ANALYSES } = require("./routes/analysis-routes");
  const entry = ANALYSES.find(function (e) {
    return e[0] === backendMethod;
  });
  if (entry && entry[1] && entry[1].descriptor) {
    const d = entry[1].descriptor;
    return { dir: d.dir, suffix: d.suffixes.results };
  }
  if (backendMethod === "gard") {
    return { dir: path.join(__dirname, "..", "app", "gard"), suffix: "GARD" };
  }
  return null;
}

function retentionMs() {
  const days = Number(config.result_retention_days);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS) * DAY_MS;
}

function mapStatus(s) {
  switch (s) {
  case "completed":
    return "completed";
  case "queued":
  case "pending":
    return "queued";
  case "cancelled":
    return "cancelled";
  case "error":
  case "aborted":
  case "failed":
    return "error";
  default:
    return "running";
  }
}

async function readDiskResult(file) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch (e) {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;
  try {
    const results = JSON.parse(await fs.promises.readFile(file, "utf8"));
    return { results: results, expiresAt: new Date(stat.mtimeMs + retentionMs()) };
  } catch (e) {
    logger.error("result-store: unreadable result file " + file + ": " + e.message);
    return null;
  }
}

/**
 * @param {string} id  job id
 * @param {{client?: object}} [deps]  redis client override (tests)
 * @returns {Promise<{status: string, method?: string, results?: object,
 *   expiresAt?: string, error?: string}>}
 */
async function getResult(id, deps) {
  const parsed = parsePermalinkId(id);
  if (!parsed) return { status: "invalid" };
  const client = (deps && deps.client) || require("./redis-client").client;

  // Results a browser published are served from their own store and never mix
  // with job output; an expired one is not_found whatever else exists.
  const pub = await publishedStore.getPublished(id, deps && deps.published);
  if (pub) {
    if (pub.expired) return { status: "not_found", method: parsed.method };
    return {
      status: "completed",
      method: parsed.method,
      origin: "published",
      results: pub.results,
      expiresAt: pub.expiresAt
    };
  }

  const where = locate(parsed.backendMethod);
  if (!where) return { status: "invalid" };

  const file = path.join(where.dir, "output", id + "." + where.suffix + ".json");
  const base = { method: parsed.method };

  let hash = null;
  let ttl = -2;
  try {
    hash = await client.hGetAll(id);
    if (hash && Object.keys(hash).length > 0) ttl = await client.ttl(id);
  } catch (e) {
    logger.error("result-store: redis read failed for " + id + ": " + e.message);
    hash = null;
  }

  if (hash && Object.keys(hash).length > 0) {
    const status = mapStatus(hash.status);
    if (status !== "completed") {
      const out = Object.assign({ status: status }, base);
      if (hash.error) out.error = hash.error;
      return out;
    }
    if (hash.results) {
      const results = unwrapStoredResults(hash.results);
      if (results && typeof results === "object") {
        const disk = await readDiskResult(file);
        const expiresAt = disk
          ? disk.expiresAt
          : new Date(Date.now() + (ttl > 0 ? ttl * 1000 : 0));
        return Object.assign({ status: "completed", results: results, expiresAt: expiresAt.toISOString() }, base);
      }
    }
    // completed but the cached copy is unusable: fall through to the file.
  }

  const disk = await readDiskResult(file);
  if (disk) {
    return Object.assign(
      { status: "completed", results: disk.results, expiresAt: disk.expiresAt.toISOString() },
      base
    );
  }
  return Object.assign({ status: "not_found" }, base);
}

/**
 * Handler for the `result:get` socket event: ack({status, ...}). Rate-limited
 * per client IP through Redis counters (so reconnecting does not reset it) when
 * `opts.socket` is given, and always per socket in a fixed window (`limit`
 * requests per `windowMs`).
 */
function createResultGetHandler(opts) {
  const limit = (opts && opts.limit) || 20;
  const windowMs = (opts && opts.windowMs) || 60000;
  const get = (opts && opts.getResult) || getResult;
  const socket = opts && opts.socket;
  let windowStart = 0;
  let count = 0;
  return async function (params, callback) {
    if (typeof callback !== "function") return;
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      count = 0;
    }
    if (++count > limit) {
      callback({ status: "rate_limited" });
      return;
    }
    if (socket) {
      const client = (opts && opts.client) || require("./redis-client").client;
      const r = await limits.consumeWindow(
        client, "resultget", limits.clientIp(socket), limit, Math.ceil(windowMs / 1000)
      );
      if (!r.ok) {
        callback({ status: "rate_limited", retryAfterSeconds: r.retryAfterSeconds });
        return;
      }
    }
    const id = params && typeof params.jobId === "string" ? params.jobId : null;
    get(id).then(callback, function (err) {
      logger.error("result:get failed: " + err.message);
      callback({ status: "error", error: "Internal error" });
    });
  };
}

module.exports = { locate, getResult, createResultGetHandler, unwrapStoredResults, retentionMs };
