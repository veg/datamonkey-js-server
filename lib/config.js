/**
 * lib/config.js — validated config loader (Phase 3, #410).
 *
 * Historically every module did `require("../config.json")` directly (27 sites),
 * with no validation: a missing or mistyped key surfaced as `undefined` at some
 * call site deep in a job submission, not at startup. This module loads
 * config.json, validates the critical keys with zod (already a dependency),
 * applies environment-variable overrides, and exports the validated object.
 *
 * Behavior for a VALID config is unchanged — the exported object has the same
 * keys/values as config.json (plus any env overrides). An INVALID config now
 * fails fast at startup with a clear message instead of an undefined-at-runtime
 * bug.
 *
 * USAGE (drop-in): replace `require("../config.json")` with `require("../lib/config")`.
 *
 * ENV OVERRIDES: a handful of deploy-critical keys can be overridden via env
 * (useful for containers): DM_REDIS_HOST, DM_REDIS_PORT, DM_REDIS_PASSWORD,
 * DM_SUBMIT_TYPE, DM_PORT, DM_MCP_PORT. Others can be added as needed.
 */

const path = require("path");
const { z } = require("zod");

// Load the raw config.json (same file every module used to require directly).
let raw;
try {
  raw = require(path.join(__dirname, "..", "config.json"));
} catch (e) {
  // Re-throw with a clearer message; a missing config.json is a hard startup error.
  throw new Error("config.js: could not load config.json — " + e.message);
}

// Apply environment-variable overrides for deploy-critical keys.
function applyEnvOverrides(cfg) {
  const out = Object.assign({}, cfg);
  if (process.env.DM_REDIS_HOST) out.redis_host = process.env.DM_REDIS_HOST;
  if (process.env.DM_REDIS_PORT) out.redis_port = parseInt(process.env.DM_REDIS_PORT, 10);
  if (process.env.DM_REDIS_PASSWORD) out.redis_password = process.env.DM_REDIS_PASSWORD;
  if (process.env.DM_SUBMIT_TYPE) out.submit_type = process.env.DM_SUBMIT_TYPE;
  if (process.env.DM_PORT) out.port = parseInt(process.env.DM_PORT, 10);
  if (process.env.DM_MCP_PORT) out.mcp_port = parseInt(process.env.DM_MCP_PORT, 10);
  // Redis memory-cleanup knobs (#453). TTLs for completed/terminal job keys and
  // the optional maxmemory best-effort CONFIG SET applied at client startup.
  if (process.env.DM_REDIS_RESULT_TTL)
    out.redis_result_ttl_seconds = parseInt(process.env.DM_REDIS_RESULT_TTL, 10);
  if (process.env.DM_REDIS_TERMINAL_TTL)
    out.redis_terminal_ttl_seconds = parseInt(process.env.DM_REDIS_TERMINAL_TTL, 10);
  if (process.env.DM_RESULT_RETENTION_DAYS)
    out.result_retention_days = parseFloat(process.env.DM_RESULT_RETENTION_DAYS);
  if (process.env.DM_PUBLISH_ENABLED) out.publish_enabled = /^(1|true|yes|on)$/i.test(process.env.DM_PUBLISH_ENABLED);
  if (process.env.DM_PUBLISHED_RESULTS_DIR) out.published_results_dir = process.env.DM_PUBLISHED_RESULTS_DIR;
  [
    ["DM_PUBLISHED_RETENTION_DAYS", "published_retention_days"],
    ["DM_PUBLISHED_MAX_BYTES", "published_max_bytes"],
    ["DM_PUBLISHED_TOTAL_MAX_BYTES", "published_total_max_bytes"],
    ["DM_PUBLISH_RATE_PER_HOUR", "publish_rate_per_hour"],
    ["DM_PUBLISH_RATE_PER_DAY", "publish_rate_per_day"],
    ["DM_PUBLISH_BYTES_PER_DAY", "publish_bytes_per_day"]
  ].forEach(function (p) {
    if (process.env[p[0]]) out[p[1]] = parseFloat(process.env[p[0]]);
  });
  if (process.env.DM_TRUSTED_PROXIES)
    out.trusted_proxies = process.env.DM_TRUSTED_PROXIES.split(",").map(function (s) { return s.trim(); });
  if (process.env.DM_REDIS_MAXMEMORY) out.redis_maxmemory = process.env.DM_REDIS_MAXMEMORY;
  return out;
}

// Schema for the CRITICAL keys the server can't run without. The many optional
// per-analysis keys (<analysis>_procs/_walltime/_nodes/_memory) and tool paths
// are allowed through via .passthrough() rather than enumerated — validating
// them all strictly would risk rejecting valid production configs, and they are
// read defensively (with `|| default`) at their call sites anyway.
const schema = z
  .object({
    port: z.number({ invalid_type_error: "port must be a number" }),
    redis_host: z.string().min(1, "redis_host is required"),
    redis_port: z.number({ invalid_type_error: "redis_port must be a number" }),
    redis_password: z.string().optional(),
    submit_type: z.enum(["slurm", "qsub", "local"], {
      errorMap: function () {
        return { message: "submit_type must be one of: slurm, qsub, local" };
      }
    }),
    // Present in most deployments; optional so a minimal (e.g. local/CI) config
    // without SLURM still validates.
    slurm_partition: z.string().optional(),
    slurm_mpi_type: z.string().optional(),
    mcp_port: z.number().optional(),
    loglevel: z.string().optional(),
    // Redis transient-data cleanup (#453). All optional — defaults are applied
    // at the redis-client helper (24h completed / 1h terminal) so an existing
    // config without these keys keeps working unchanged. redis_maxmemory is a
    // redis maxmemory string (e.g. "2gb") applied best-effort via CONFIG SET.
    redis_result_ttl_seconds: z.number().positive().optional(),
    redis_terminal_ttl_seconds: z.number().positive().optional(),
    // Advertised retention of the on-disk result file behind a permalink (days).
    // Nothing in this server deletes the files; this is the date shown to users
    // and must match whatever pruning ops actually runs. Default 365.
    result_retention_days: z.number().positive().optional(),
    // Publishing of browser-made results (result:publish). Off by default.
    publish_enabled: z.boolean().optional(),
    // Absolute directory outside app/ that holds published records.
    published_results_dir: z.string().optional(),
    published_retention_days: z.number().positive().optional(),
    published_max_bytes: z.number().positive().optional(),
    published_total_max_bytes: z.number().positive().optional(),
    publish_rate_per_hour: z.number().positive().optional(),
    publish_rate_per_day: z.number().positive().optional(),
    publish_bytes_per_day: z.number().positive().optional(),
    // Peers whose X-Forwarded-For is believed (default: loopback).
    trusted_proxies: z.array(z.string()).optional(),
    redis_maxmemory: z.union([z.string(), z.number()]).optional()
  })
  .passthrough()
  // Optional per-method SLURM partition overrides (`<method>_partition`, e.g.
  // gard_partition), resolved by lib/partition.js with slurm_partition as the
  // fallback. The method set is open-ended (it mirrors `<method>_procs`), so
  // validate every *_partition key instead of enumerating them: a typo'd
  // non-string value would otherwise reach sbatch as `--partition=[object ...]`.
  .superRefine(function (cfg, ctx) {
    Object.keys(cfg).forEach(function (key) {
      if (!/_partition$/.test(key) || key === "slurm_partition") return;
      const v = cfg[key];
      if (typeof v !== "string" || v.trim() === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: key + " must be a non-empty string (SLURM partition name)"
        });
      }
    });
  });

const merged = applyEnvOverrides(raw);

const result = schema.safeParse(merged);
if (!result.success) {
  const issues = result.error.issues
    .map(function (i) {
      return "  - " + (i.path.join(".") || "(root)") + ": " + i.message;
    })
    .join("\n");
  throw new Error("Invalid config.json:\n" + issues);
}

module.exports = result.data;
