/**
 * lib/published-store.js — storage for results that a browser published
 * (`result:publish`).
 *
 * Each record is two files in one dedicated directory: `<id>.json` (the result,
 * re-serialised from the parsed value) and `<id>.meta.json`
 * ({method, createdAt, expiresAt, bytes, sha256, deleteTokenHash}). The meta
 * file is written last and removed first, so a record exists exactly when its
 * meta file does. Files are created exclusively (hard-link of a temporary file,
 * which fails if the name exists) and never modified afterwards.
 *
 * Paths are built only from the configured directory and an id that passed
 * parsePermalinkId. Nothing here reads or writes app/<method>/output or Redis.
 * No IP address is stored.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./config");
const { parsePermalinkId } = require("./permalink-id");

const DAY_MS = 86400 * 1000;
const APP_DIR = path.resolve(__dirname, "..", "app");

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function retentionDays(opts) {
  const d = Number((opts && opts.retentionDays) || config.published_retention_days);
  return Number.isFinite(d) && d > 0 ? d : 365;
}

/** The configured directory, or null when unset, relative or inside app/. */
function storeDir(opts) {
  const dir = (opts && opts.dir) || config.published_results_dir;
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return null;
  const resolved = path.resolve(dir);
  if (resolved === APP_DIR || resolved.indexOf(APP_DIR + path.sep) === 0) return null;
  return resolved;
}

function paths(dir, id) {
  return { json: path.join(dir, id + ".json"), meta: path.join(dir, id + ".meta.json") };
}

// Exclusive create: write a temp file, then link it into place. link() fails
// with EEXIST if the target exists, so an existing record is never replaced.
async function createExclusive(dir, target, data) {
  const tmp = path.join(dir, ".tmp-" + crypto.randomBytes(8).toString("hex"));
  await fs.promises.writeFile(tmp, data, { flag: "wx", mode: 0o640 });
  try {
    await fs.promises.link(tmp, target);
  } finally {
    await fs.promises.unlink(tmp).catch(function () {});
  }
}

function hashToken(token) {
  return sha256(String(token));
}

/**
 * Store a validated result. `json` is the re-serialised string from
 * validate(). Returns {id, expiresAt, deleteToken, bytes} or throws.
 * @param {{id: string, json: string}} rec  id comes from newPublishedId
 */
async function publish(rec, opts) {
  const parsed = parsePermalinkId(rec.id);
  if (!parsed) throw new Error("bad id");
  const dir = storeDir(opts);
  if (!dir) throw new Error("published_results_dir is not configured");
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o750 });
  const now = Date.now();
  const expiresAt = new Date(now + retentionDays(opts) * DAY_MS);
  const deleteToken = crypto.randomBytes(32).toString("hex");
  const bytes = Buffer.byteLength(rec.json, "utf8");
  const meta = {
    method: parsed.method,
    createdAt: new Date(now).toISOString(),
    expiresAt: expiresAt.toISOString(),
    bytes: bytes,
    sha256: sha256(rec.json),
    deleteTokenHash: hashToken(deleteToken)
  };
  const p = paths(dir, rec.id);
  await createExclusive(dir, p.json, rec.json);
  try {
    await createExclusive(dir, p.meta, JSON.stringify(meta));
  } catch (e) {
    await fs.promises.unlink(p.json).catch(function () {});
    throw e;
  }
  return { id: rec.id, expiresAt: meta.expiresAt, deleteToken: deleteToken, bytes: bytes };
}

async function readMeta(dir, id) {
  try {
    const m = JSON.parse(await fs.promises.readFile(paths(dir, id).meta, "utf8"));
    return m && typeof m === "object" ? m : null;
  } catch (e) {
    return null;
  }
}

/**
 * Returns null (no such published record), {expired: true}, or
 * {method, results, expiresAt}. An expired record is reported as expired even
 * if the prune script has not removed it yet.
 */
async function getPublished(id, opts) {
  if (!parsePermalinkId(id)) return null;
  const dir = storeDir(opts);
  if (!dir) return null;
  const meta = await readMeta(dir, id);
  if (!meta) return null;
  if (!(Date.parse(meta.expiresAt) > Date.now())) return { expired: true, method: meta.method };
  try {
    const results = JSON.parse(await fs.promises.readFile(paths(dir, id).json, "utf8"));
    return { method: meta.method, results: results, expiresAt: meta.expiresAt };
  } catch (e) {
    return null;
  }
}

/** Synchronous existence check (used by the spawn guards). */
function existsSync(id, opts) {
  if (!parsePermalinkId(id)) return false;
  const dir = storeDir(opts);
  if (!dir) return false;
  return fs.existsSync(paths(dir, id).meta);
}

/**
 * Delete a record if the token matches. Returns "deleted", "not_found" or
 * "forbidden"; on "deleted" also {bytes}.
 */
async function unpublish(id, token, opts) {
  if (!parsePermalinkId(id)) return { status: "not_found" };
  const dir = storeDir(opts);
  if (!dir) return { status: "not_found" };
  const meta = await readMeta(dir, id);
  if (!meta) return { status: "not_found" };
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return { status: "forbidden" };
  const given = Buffer.from(hashToken(token), "hex");
  const want = Buffer.from(String(meta.deleteTokenHash), "hex");
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { status: "forbidden" };
  const p = paths(dir, id);
  await fs.promises.unlink(p.meta);
  await fs.promises.unlink(p.json).catch(function () {});
  return { status: "deleted", bytes: meta.bytes };
}

module.exports = { publish, getPublished, unpublish, existsSync, storeDir, retentionDays };
