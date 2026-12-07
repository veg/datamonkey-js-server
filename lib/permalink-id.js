/**
 * lib/permalink-id.js — the job-id format that doubles as a share capability.
 *
 * DM3 names backend jobs `<method>-<uuid v4>` (uuid from a CSPRNG). The method
 * prefix is the DM3 method name, which for three methods differs from the
 * backend route/directory name (ALIASES). This module has no dependencies so
 * both the analysis factory (spawn guard) and lib/result-store.js can use it.
 */

// DM3 method name -> backend route name, where they differ.
const ALIASES = { "contrast-fel": "cfel", "multi-hit": "multihit", "b-still": "bstill" };

// Methods whose results can be permalinked (backend route names; the same set
// as lib/routes/analysis-routes.js minus hivtrace, which has no result file).
const BACKEND_METHODS = [
  "absrel", "axomeme", "bgm", "bstill", "busted", "cfel", "fade", "fel", "fubar",
  "gard", "meme", "multihit", "nrm", "prime", "relax", "slac"
];

const PREFIXES = BACKEND_METHODS.concat(Object.keys(ALIASES));
const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

// Lowercase only, anchored, no path characters possible.
const PERMALINK_ID_RE = new RegExp("^(" + PREFIXES.join("|") + ")-(" + UUID_V4 + ")$");

/** Parse a job id. Returns { method, backendMethod } or null. */
function parsePermalinkId(id) {
  if (typeof id !== "string") return null;
  const m = PERMALINK_ID_RE.exec(id);
  if (!m) return null;
  return { method: m[1], backendMethod: ALIASES[m[1]] || m[1] };
}

module.exports = { PERMALINK_ID_RE, ALIASES, BACKEND_METHODS, parsePermalinkId };
