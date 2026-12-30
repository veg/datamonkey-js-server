/**
 * Values HyPhy accepts for the `--multiple-hits` option of MEME (and FEL,
 * BUSTED, aBSREL). Anything else makes HyPhy stop with "Not a valid option",
 * after the job has already been queued and run.
 */
const MULTIPLE_HITS_OPTIONS = ["None", "Double", "Double+Triple"];

/**
 * Map a submitted multiple_hits value to the spelling HyPhy expects.
 * Matching ignores case and surrounding whitespace. A missing or empty value
 * means the default, "None".
 * @param {*} value
 * @returns {{value: string}|{error: string}}
 */
function normalizeMultipleHits(value) {
  if (value === undefined || value === null || value === "") return { value: "None" };
  const wanted = String(value).trim().toLowerCase();
  for (const option of MULTIPLE_HITS_OPTIONS) {
    if (option.toLowerCase() === wanted) return { value: option };
  }
  return {
    error:
      "multiple_hits must be one of " +
      MULTIPLE_HITS_OPTIONS.map((o) => '"' + o + '"').join(", ") +
      " (got " + JSON.stringify(String(value).slice(0, 40)) + ")."
  };
}

exports.MULTIPLE_HITS_OPTIONS = MULTIPLE_HITS_OPTIONS;
exports.normalizeMultipleHits = normalizeMultipleHits;
