/**
 * API-key store and fixed-window rate limiter for the REST API.
 *
 * Keys follow the DM2 model (datamonkey-js app/models/api.js): each key has a
 * creation time, an expiry, a lifetime job quota (job_request_limit) and a
 * counter of jobs submitted (job_request_made), plus the list of jobs it
 * submitted. Only the SHA-256 of a key is stored, so a redis dump does not
 * disclose usable keys.
 */
const crypto = require("crypto");

const KEY_PREFIX = "dm_";
const NS = "restapi:key:";

function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

function isWellFormed(key) {
  return typeof key === "string" && /^dm_[0-9a-f]{48}$/.test(key);
}

/**
 * Create and store a new key.
 *
 * @param {object} redis
 * @param {{limit: number, ttlSec: number}} opts
 * @returns {Promise<{api_key: string, created: string, expires: string, job_request_limit: number}>}
 */
async function issueKey(redis, opts) {
  const apiKey = KEY_PREFIX + crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  const expires = now + opts.ttlSec * 1000;
  const k = NS + hashKey(apiKey);
  await redis.hSet(k, {
    created: String(now),
    expires: String(expires),
    job_request_limit: String(opts.limit),
    job_request_made: "0",
  });
  // Keep the record for a week past expiry so "expired" can be told apart
  // from "unknown" in keyInfo, then let redis reclaim it.
  await redis.expire(k, opts.ttlSec + 7 * 24 * 3600);
  return {
    api_key: apiKey,
    created: new Date(now).toISOString(),
    expires: new Date(expires).toISOString(),
    job_request_limit: opts.limit,
  };
}

/**
 * Look a key up.
 *
 * @returns {Promise<{state: "valid"|"unknown"|"expired"|"exhausted", info?: object}>}
 */
async function lookupKey(redis, apiKey) {
  if (!isWellFormed(apiKey)) return { state: "unknown" };
  const rec = await redis.hGetAll(NS + hashKey(apiKey));
  if (!rec || Object.keys(rec).length === 0) return { state: "unknown" };
  const info = {
    created: new Date(Number(rec.created)).toISOString(),
    expires: new Date(Number(rec.expires)).toISOString(),
    job_request_limit: Number(rec.job_request_limit),
    job_request_made: Number(rec.job_request_made),
  };
  info.job_remaining = Math.max(
    0,
    info.job_request_limit - info.job_request_made
  );
  if (Date.now() > Number(rec.expires)) return { state: "expired", info: info };
  if (info.job_request_made >= info.job_request_limit)
    return { state: "exhausted", info: info };
  return { state: "valid", info: info };
}

/**
 * Atomically take one job from the key's quota. Increments first and rolls
 * back when over the limit, so concurrent submissions cannot overshoot.
 *
 * @returns {Promise<boolean>} true when a unit of quota was reserved
 */
async function reserveJob(redis, apiKey) {
  const k = NS + hashKey(apiKey);
  const rec = await redis.hGetAll(k);
  if (!rec || Object.keys(rec).length === 0) return false;
  const made = await redis.hIncrBy(k, "job_request_made", 1);
  if (made > Number(rec.job_request_limit)) {
    await redis.hIncrBy(k, "job_request_made", -1);
    return false;
  }
  return true;
}

/** Give a reserved unit back, e.g. when the spawn itself failed. */
async function releaseJob(redis, apiKey) {
  await redis.hIncrBy(NS + hashKey(apiKey), "job_request_made", -1);
}

async function recordJob(redis, apiKey, entry) {
  const k = NS + hashKey(apiKey) + ":jobs";
  await redis.rPush(k, JSON.stringify(entry));
  await redis.expire(k, 60 * 24 * 3600);
}

async function listJobs(redis, apiKey) {
  const rows = await redis.lRange(NS + hashKey(apiKey) + ":jobs", 0, -1);
  return rows.map(function (r) {
    try {
      return JSON.parse(r);
    } catch (e) {
      return { raw: r };
    }
  });
}

/**
 * Fixed-window counter. Returns {allowed, remaining, retryAfterSec}.
 */
async function hit(redis, bucket, max, windowSec) {
  const k = "restapi:rl:" + bucket;
  const n = await redis.incr(k);
  if (n === 1) await redis.expire(k, windowSec);
  let ttl = windowSec;
  if (n > max) {
    const t = await redis.ttl(k);
    if (t > 0) ttl = t;
    else await redis.expire(k, windowSec);
  }
  return {
    allowed: n <= max,
    remaining: Math.max(0, max - n),
    retryAfterSec: ttl,
  };
}

exports.issueKey = issueKey;
exports.lookupKey = lookupKey;
exports.reserveJob = reserveJob;
exports.releaseJob = releaseJob;
exports.recordJob = recordJob;
exports.listJobs = listJobs;
exports.hit = hit;
exports.hashKey = hashKey;
exports.isWellFormed = isWellFormed;
