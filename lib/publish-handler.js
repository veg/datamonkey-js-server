/**
 * lib/publish-handler.js — Socket.IO handlers for `result:publish` and
 * `result:unpublish`. See lib/published-store.js for what is stored.
 *
 * Only the id, method, byte count and status are ever logged, never the
 * payload. The result is not spawned, queued, written under app/ or into a
 * Redis job hash, and nothing in it is fetched or used to build a path.
 */

const fs = require("fs");
const path = require("path");
const config = require("./config");
const logger = require("./logger").logger;
const validator = require("./published-validate");
const store = require("./published-store");
const limits = require("./publish-limits");
const { newPublishedId, parsePermalinkId } = require("./permalink-id");

// An id must not collide with a Redis job key or a job output file.
async function isTaken(client, id) {
  if (await client.exists(id)) return true;
  const parsed = parsePermalinkId(id);
  const where = require("./result-store").locate(parsed.backendMethod);
  if (!where) return false;
  return (
    fs.existsSync(path.join(where.dir, "output", id + "." + where.suffix + ".json")) ||
    fs.existsSync(path.join(where.dir, "output", id))
  );
}

function maxBytes(deps) {
  const n = Number((deps && deps.maxBytes) || config.published_max_bytes);
  return Number.isFinite(n) && n > 0 ? n : validator.DEFAULT_MAX_BYTES;
}

/**
 * @param {object} socket
 * @param {{client?: object, enabled?: boolean, store?: object}} [deps]  test overrides
 */
function createPublishHandler(socket, deps) {
  const guard = limits.createInflightGuard();
  const getClient = function () {
    return (deps && deps.client) || require("./redis-client").client;
  };
  const isEnabled = function () {
    return deps && deps.enabled !== undefined ? deps.enabled : config.publish_enabled === true;
  };
  const storeOpts = deps && deps.store;

  async function run(params) {
    if (!isEnabled()) return { status: "disabled" };
    const method = params && params.method;
    const payload = params && params.result;
    const vopts = { maxBytes: maxBytes(deps) };
    const early = validator.precheck(method, payload, vopts);
    if (early) {
      const out = { status: early.status };
      if (early.limitBytes) out.limitBytes = early.limitBytes;
      return out;
    }
    const bytes = Buffer.byteLength(payload, "utf8");
    const client = getClient();
    const ip = limits.clientIp(socket);
    const lim = await limits.consumePublish(client, ip, bytes, deps && deps.limits);
    if (!lim.ok) return { status: "rate_limited", retryAfterSeconds: lim.retryAfterSeconds };

    const v = validator.validate(method, payload, vopts);
    if (!v.ok) {
      const out = { status: v.status };
      if (v.reason) out.reason = v.reason;
      if (v.limitBytes) out.limitBytes = v.limitBytes;
      return out;
    }
    const jsonBytes = Buffer.byteLength(v.json, "utf8");
    if (await limits.wouldExceedTotal(client, jsonBytes, deps && deps.limits)) {
      return { status: "quota_exceeded" };
    }
    const id = newPublishedId(method);
    if (await isTaken(client, id)) throw new Error("generated id is taken");
    const rec = await store.publish({ id: id, json: v.json }, storeOpts);
    try {
      await limits.addTotal(client, rec.bytes);
    } catch (e) {
      logger.error("result:publish: could not update total counter: " + e.message);
    }
    logger.info("result:publish id=" + id + " method=" + method + " bytes=" + rec.bytes + " status=published");
    return { status: "published", id: rec.id, expiresAt: rec.expiresAt, deleteToken: rec.deleteToken };
  }

  return function (params, callback) {
    if (typeof callback !== "function") return;
    if (!guard.tryEnter()) {
      callback({ status: "rate_limited", retryAfterSeconds: 1 });
      return;
    }
    run(params).then(
      function (res) {
        guard.leave();
        if (res.status !== "published") {
          logger.info("result:publish status=" + res.status);
        }
        callback(res);
      },
      function (err) {
        guard.leave();
        logger.error("result:publish failed: " + err.message);
        callback({ status: "error" });
      }
    );
  };
}

function createUnpublishHandler(socket, deps) {
  const getClient = function () {
    return (deps && deps.client) || require("./redis-client").client;
  };
  const storeOpts = deps && deps.store;
  return async function (params, callback) {
    if (typeof callback !== "function") return;
    try {
      if (!(deps && deps.enabled !== undefined ? deps.enabled : config.publish_enabled === true)) {
        callback({ status: "disabled" });
        return;
      }
      const client = getClient();
      const r = await limits.consumeWindow(client, "unpublish", limits.clientIp(socket), 20, 60);
      if (!r.ok) {
        callback({ status: "rate_limited", retryAfterSeconds: r.retryAfterSeconds });
        return;
      }
      const id = params && typeof params.id === "string" ? params.id : null;
      const token = params && typeof params.deleteToken === "string" ? params.deleteToken : null;
      const res = await store.unpublish(id, token, storeOpts);
      if (res.status === "deleted") {
        try {
          await limits.subTotal(client, res.bytes || 0);
        } catch (e) {
          logger.error("result:unpublish: could not update total counter: " + e.message);
        }
        logger.info("result:unpublish id=" + id + " status=deleted");
      }
      callback({ status: res.status });
    } catch (err) {
      logger.error("result:unpublish failed: " + err.message);
      callback({ status: "error" });
    }
  };
}

module.exports = { createPublishHandler, createUnpublishHandler };
