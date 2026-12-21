/**
 * Scheduler flags derived from where a job was submitted from.
 *
 * Every job carries a submission source ("web", "mcp", "api", ...). The source
 * is always recorded as a scheduler comment. Under SLURM it can also select a
 * QOS, through the optional `slurm_qos_by_source` map in config.json:
 *
 *   "slurm_qos_by_source": { "api": "dm-api" }
 *
 * so that jobs from one path (the REST API, say) can be limited, prioritised
 * and reported separately from the rest with ordinary SLURM tools. A source
 * with no entry is submitted without --qos and gets the association's default.
 */

// SLURM QOS names are short identifiers; anything else is a config mistake and
// must not reach the sbatch command line.
const QOS_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function qosFor(source, cfg) {
  const map = cfg && cfg.slurm_qos_by_source;
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  if (!Object.prototype.hasOwnProperty.call(map, source)) return null;
  const qos = map[source];
  return typeof qos === "string" && QOS_NAME.test(qos) ? qos : null;
}

/**
 * Prepend the source-derived scheduler flags to a parameter list.
 *
 * @param {string[]} params       scheduler parameters built for the job
 * @param {string}   source       submission source
 * @param {string}   submitType   "slurm", "qsub" or "local"
 * @param {object}   [cfg]        config.json contents
 * @returns {string[]}
 */
function injectSubmissionSource(params, source, submitType, cfg) {
  if (!source || submitType === "local") return params;
  if (submitType === "qsub") {
    return ["-W", "comment=source=" + source].concat(params);
  }
  const flags = ["--comment=source=" + source];
  const qos = qosFor(source, cfg);
  if (qos) flags.push("--qos=" + qos);
  return flags.concat(params);
}

module.exports = { injectSubmissionSource, qosFor };
