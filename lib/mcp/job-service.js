/**
 * Transport-neutral job operations shared by the MCP tools (lib/mcp/tools.js)
 * and the REST API (lib/rest-api/). Both surfaces validate and build payloads
 * through these functions, so a rule added here applies to both.
 *
 * Every function returns plain data; the callers decide how to wrap it
 * (an MCP content envelope or an HTTP response).
 */
const validation = require("./validation"),
  spawnHelpers = require("./spawn-helpers");

/**
 * Pre-flight an analysis submission: alignment, codon frame, and
 * analysis-specific parameters.
 *
 * @param {{analysis_type: string, alignment: string, tree?: string|null, params?: object}} args
 * @returns {{ok: true, warnings: string[]} | {ok: false, body: object}}
 *   on failure, `body` is the error object (error, details, hint?, warnings?)
 */
function preflightSpawn(args) {
  let warnings = [];

  const alignResult = validation.validateAlignment(args.alignment);
  if (!alignResult.valid) {
    return {
      ok: false,
      body: {
        error: "Alignment validation failed",
        details: alignResult.errors,
        warnings: alignResult.warnings,
      },
    };
  }
  warnings = warnings.concat(alignResult.warnings);

  if (validation.CODON_METHODS.indexOf(args.analysis_type) !== -1) {
    const sequences = validation.parseFasta(args.alignment);
    const frameCheck = validation.checkCodonFrame(sequences);
    if (!frameCheck.valid) {
      return {
        ok: false,
        body: {
          error: "Codon alignment required for " + args.analysis_type,
          details: frameCheck.errors,
          hint: "All sequence lengths must be divisible by 3 for codon-based analyses.",
        },
      };
    }
  }

  const paramResult = validation.validateAnalysisParams(
    args.analysis_type,
    args.tree || null,
    args.params || {}
  );
  if (!paramResult.valid) {
    return {
      ok: false,
      body: {
        error: "Parameter validation failed for " + args.analysis_type,
        details: paramResult.errors,
        warnings: paramResult.warnings,
      },
    };
  }
  warnings = warnings.concat(paramResult.warnings);

  return { ok: true, warnings: warnings };
}

/**
 * Pre-flight and spawn. Does not catch exceptions from the constructors.
 *
 * @param {object} args
 * @param {Function} [spawnFn]  override for spawnHelpers.spawnAnalysis (tests)
 * @returns {{ok: true, job_id: string, analysis_type: string, warnings: string[]}
 *   | {ok: false, body: object}}
 */
function submitJob(args, spawnFn) {
  const pre = preflightSpawn(args);
  if (!pre.ok) return pre;
  const jobId = (spawnFn || spawnHelpers.spawnAnalysis)(
    args.analysis_type,
    args.alignment,
    args.tree || null,
    args.params || {}
  );
  return {
    ok: true,
    job_id: jobId,
    analysis_type: args.analysis_type,
    warnings: pre.warnings,
  };
}

/**
 * Read a job's status from the redis job registry.
 *
 * @returns {Promise<object|null>} null when the job does not exist
 */
async function getJobStatus(redisClient, jobId) {
  const jobData = await redisClient.hGetAll(jobId);
  if (!jobData || Object.keys(jobData).length === 0) return null;

  const response = { status: jobData.status || "unknown", job_id: jobId };

  if (jobData.torque_id) {
    try {
      response.torque_id = JSON.parse(jobData.torque_id).torque_id;
    } catch (e) {
      response.torque_id = jobData.torque_id;
    }
  }
  if (jobData.current_status) response.current_status = jobData.current_status;
  if (jobData.metadata) {
    try {
      response.metadata = JSON.parse(jobData.metadata);
    } catch (e) {}
  }
  if (jobData.error) {
    try {
      response.error = JSON.parse(jobData.error);
    } catch (e) {
      response.error = jobData.error;
    }
  }
  return response;
}

/**
 * Fetch a completed job's HyPhy JSON.
 *
 * @returns {Promise<{ok: true, results: *, size: number}
 *   | {ok: false, code: "not_found"|"not_completed"|"no_results", body: object}>}
 */
async function getJobResults(redisClient, jobId) {
  const jobData = await redisClient.hGetAll(jobId);

  if (!jobData || Object.keys(jobData).length === 0) {
    return { ok: false, code: "not_found", body: { error: "Job not found" } };
  }
  if (jobData.status !== "completed") {
    return {
      ok: false,
      code: "not_completed",
      body: { error: "Job not completed yet", status: jobData.status },
    };
  }
  if (!jobData.results) {
    return {
      ok: false,
      code: "no_results",
      body: { error: "No results available" },
    };
  }

  // Results are stored double-nested: JSON.stringify({ results: JSON.stringify(data), type: "completed" })
  // Same unwrapping logic as server.js job:status handler
  let results;
  try {
    const parsedResults = JSON.parse(jobData.results);
    if (parsedResults.results && typeof parsedResults.results === "string") {
      results = JSON.parse(parsedResults.results);
    } else {
      results = parsedResults.results || parsedResults;
    }
  } catch (e) {
    results = jobData.results;
  }
  return { ok: true, results: results };
}

exports.preflightSpawn = preflightSpawn;
exports.submitJob = submitJob;
exports.getJobStatus = getJobStatus;
exports.getJobResults = getJobResults;
