/**
 * lib/published-validate.js — validation of a result JSON that a browser asks
 * to publish (`result:publish`).
 *
 * Order: size (before parsing), JSON.parse, structural walk, per-method
 * signature. No HTML is stripped here: real HyPhy headers contain markup such
 * as `&beta;<sup>-</sup>`, and escaping is the viewer's job.
 *
 * validate() never throws; it returns {ok: true, value, json} or
 * {ok: false, status, ...} using the acknowledgement statuses of the design.
 */

const { parsePermalinkId } = require("./permalink-id");

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_STRING_CHARS = 1024 * 1024;
const FORBIDDEN_KEYS = ["__proto__", "constructor", "prototype"];

// Required top-level keys by backend method, taken from real HyPhy outputs.
const MLE_FAMILY = ["MLE", "fits", "tested"];
const SIGNATURES = {
  fel: MLE_FAMILY,
  cfel: MLE_FAMILY,
  meme: MLE_FAMILY,
  slac: MLE_FAMILY,
  fubar: MLE_FAMILY,
  fade: MLE_FAMILY,
  bgm: MLE_FAMILY,
  prime: MLE_FAMILY,
  absrel: ["test results", "branch attributes"],
  relax: ["test results", "branch attributes"],
  busted: ["test results", "branch attributes"],
  nrm: ["test results", "branch attributes"],
  gard: ["breakpointData"],
  multihit: ["Evidence Ratios", "Site substitutions"],
  bstill: []
};

// Where analysis.info names the method, it must match the declared one.
const INFO_NAMES = {
  fel: /^FEL\s*\(/,
  // Older HyPhy releases wrote "FEL-contrast"; current ones write "Contrast-FEL".
  cfel: /^(FEL-contrast|Contrast-FEL)\b/i,
  meme: /^MEME\b/,
  slac: /^SLAC\b/,
  busted: /^BUSTED\b/,
  relax: /^RELAX\b/,
  absrel: /^aBSREL\b/i,
  bgm: /^BGM\b/,
  fade: /^FADE\b/,
  gard: /^GARD\b/
};

function fail(status, extra) {
  return Object.assign({ ok: false, status: status }, extra || {});
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Iterative walk (a hostile document could otherwise blow the stack).
function walk(root) {
  const stack = [[root, 1]];
  while (stack.length) {
    const item = stack.pop();
    const node = item[0];
    const depth = item[1];
    if (depth > MAX_DEPTH) return "nesting deeper than " + MAX_DEPTH;
    const isArr = Array.isArray(node);
    const keys = isArr ? null : Object.keys(node);
    if (keys) {
      for (let i = 0; i < keys.length; i++) {
        if (FORBIDDEN_KEYS.indexOf(keys[i]) !== -1) return "forbidden key " + keys[i];
      }
    }
    const values = isArr ? node : keys.map(function (k) { return node[k]; });
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (typeof v === "string") {
        if (v.length > MAX_STRING_CHARS) return "string longer than 1 MiB";
      } else if (v !== null && typeof v === "object") {
        stack.push([v, depth + 1]);
      }
    }
  }
  return null;
}

function checkSignature(doc, backendMethod) {
  const needed = SIGNATURES[backendMethod] || [];
  const analysis = doc.analysis;
  const info = isPlainObject(analysis) ? analysis.info : undefined;
  // Old GARD files carry no analysis.info; everything else must.
  if (backendMethod !== "gard" || info !== undefined) {
    if (typeof info !== "string") return "missing analysis.info";
  }
  if (!isPlainObject(doc.input)) return "missing input";
  for (let i = 0; i < needed.length; i++) {
    if (!(needed[i] in doc)) return "missing " + needed[i];
  }
  const re = INFO_NAMES[backendMethod];
  if (re && typeof info === "string" && !re.test(info.trim())) {
    return "analysis.info does not describe this method";
  }
  return null;
}

/** The cheap checks that run before a request is charged to the rate limiter. */
function precheck(method, payload, opts) {
  const maxBytes = (opts && opts.maxBytes) || DEFAULT_MAX_BYTES;
  const publishable = (opts && opts.publishable) || require("./permalink-id").PUBLISHABLE_METHODS;
  if (typeof method !== "string" || publishable.indexOf(method) === -1) return fail("invalid_method");
  if (typeof payload !== "string") return fail("invalid_json");
  if (Buffer.byteLength(payload, "utf8") > maxBytes) return fail("too_large", { limitBytes: maxBytes });
  return null;
}

/**
 * @param {string} method  DM3 method name as sent by the client
 * @param {*} payload  the result as a JSON string
 * @param {{maxBytes?: number, publishable?: string[]}} [opts]
 */
function validate(method, payload, opts) {
  const early = precheck(method, payload, opts);
  if (early) return early;
  let value;
  try {
    value = JSON.parse(payload);
  } catch (e) {
    return fail("invalid_json");
  }
  if (!isPlainObject(value)) return fail("not_a_result", { reason: "top level is not an object" });
  const bad = walk(value);
  if (bad) return fail("not_a_result", { reason: bad });
  // parsePermalinkId on a dummy id maps DM3 spellings to the backend name.
  const parsed = parsePermalinkId(method + "-00000000-0000-4000-8000-000000000000");
  const sig = checkSignature(value, parsed.backendMethod);
  if (sig) return fail("not_a_result", { reason: sig });
  return { ok: true, value: value, json: JSON.stringify(value) };
}

module.exports = { validate, precheck, DEFAULT_MAX_BYTES, MAX_DEPTH, MAX_STRING_CHARS };
