/**
 * lib/publish-limits.js — abuse controls for result:publish and result:get.
 *
 * Client IP: the socket peer address, or, only when that peer is in
 * `trusted_proxies`, the right-most X-Forwarded-For entry that is not itself a
 * trusted proxy. Per-IP limits are Redis counters with TTLs (they fail open if
 * Redis is down or evicts them); the total stored bytes counter has no TTL and
 * fails closed.
 */

const config = require("./config");
const logger = require("./logger").logger;

const TOTAL_KEY = "published:total_bytes";
const DEFAULTS = {
  perHour: 10,
  perDay: 30,
  bytesPerDay: 100 * 1024 * 1024,
  totalMaxBytes: 10 * 1024 * 1024 * 1024
};

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

function limitsFromConfig() {
  return {
    perHour: num(config.publish_rate_per_hour, DEFAULTS.perHour),
    perDay: num(config.publish_rate_per_day, DEFAULTS.perDay),
    bytesPerDay: num(config.publish_bytes_per_day, DEFAULTS.bytesPerDay),
    totalMaxBytes: num(config.published_total_max_bytes, DEFAULTS.totalMaxBytes)
  };
}

function normalizeIp(ip) {
  if (typeof ip !== "string") return "unknown";
  return ip.trim().replace(/^::ffff:/i, "") || "unknown";
}

function trustedProxies(cfg) {
  const t = (cfg || config).trusted_proxies;
  const list = Array.isArray(t) ? t : typeof t === "string" ? t.split(",") : ["127.0.0.1", "::1"];
  return list.map(normalizeIp);
}

function clientIp(socket, cfg) {
  const trusted = trustedProxies(cfg);
  const hs = (socket && socket.handshake) || {};
  const peer = normalizeIp(hs.address || (socket && socket.conn && socket.conn.remoteAddress));
  if (trusted.indexOf(peer) === -1) return peer;
  const xff = hs.headers && hs.headers["x-forwarded-for"];
  if (typeof xff !== "string") return peer;
  const hops = xff.split(",").map(normalizeIp).filter(function (h) { return h !== "unknown"; });
  for (let i = hops.length - 1; i >= 0; i--) {
    if (trusted.indexOf(hops[i]) === -1) return hops[i];
  }
  return peer;
}

async function bump(client, key, by, ttlSeconds) {
  const n = by === 1 ? await client.incr(key) : await client.incrBy(key, by);
  if (n === by) await client.expire(key, ttlSeconds);
  return n;
}

async function retryAfter(client, key, fallback) {
  try {
    const t = await client.ttl(key);
    if (t > 0) return t;
  } catch (e) {
    // fall through
  }
  return fallback;
}

/**
 * Charge one publish attempt of `bytes` to `ip`. Resolves {ok: true} or
 * {ok: false, retryAfterSeconds}. Counter errors let the attempt through.
 */
async function consumePublish(client, ip, bytes, limits) {
  const l = limits || limitsFromConfig();
  const kh = "publish:h:" + ip;
  const kd = "publish:d:" + ip;
  const kb = "publish:b:" + ip;
  try {
    const h = await bump(client, kh, 1, 3600);
    const d = await bump(client, kd, 1, 86400);
    const b = await bump(client, kb, Math.max(1, bytes), 86400);
    if (h > l.perHour) return { ok: false, retryAfterSeconds: await retryAfter(client, kh, 3600) };
    if (d > l.perDay || b > l.bytesPerDay) return { ok: false, retryAfterSeconds: await retryAfter(client, kd, 86400) };
  } catch (e) {
    logger.error("publish-limits: counter failure, letting request through: " + e.message);
  }
  return { ok: true };
}

/** Fixed-window per-IP counter for light events (result:get, unpublish). */
async function consumeWindow(client, name, ip, limit, windowSeconds) {
  try {
    const key = name + ":" + ip;
    const n = await bump(client, key, 1, windowSeconds);
    if (n > limit) return { ok: false, retryAfterSeconds: await retryAfter(client, key, windowSeconds) };
  } catch (e) {
    logger.error("publish-limits: window counter failure: " + e.message);
  }
  return { ok: true };
}

/** True when storing `bytes` more would exceed the total quota. Throws if Redis fails. */
async function wouldExceedTotal(client, bytes, limits) {
  const l = limits || limitsFromConfig();
  const cur = Number((await client.get(TOTAL_KEY)) || 0);
  return cur + bytes > l.totalMaxBytes;
}

async function addTotal(client, bytes) {
  await client.incrBy(TOTAL_KEY, bytes);
}

async function subTotal(client, bytes) {
  await client.decrBy(TOTAL_KEY, bytes);
}

/** One publish in flight per socket. */
function createInflightGuard() {
  let busy = false;
  return {
    tryEnter: function () {
      if (busy) return false;
      busy = true;
      return true;
    },
    leave: function () {
      busy = false;
    }
  };
}

module.exports = {
  clientIp, consumePublish, consumeWindow, wouldExceedTotal, addTotal, subTotal,
  createInflightGuard, limitsFromConfig, TOTAL_KEY
};
