/**
 * Multiple-hit options shared by FEL, MEME, BUSTED and aBSREL.
 *
 * The wrappers pass these straight to HyPhy, whose prompts accept only fixed
 * values. Anything else stops HyPhy with "Not a valid option" after the job
 * has been queued and run, so submissions are checked here first.
 */

/** HyPhy's `--multiple-hits` values (FEL, MEME, BUSTED, aBSREL). */
const MULTIPLE_HITS_OPTIONS = ["None", "Double", "Double+Triple"];

/** HyPhy's `--site-multihit` values (FEL, MEME); read only when multiple hits are on. */
const SITE_MULTIHIT_OPTIONS = ["Estimate", "Global"];

/**
 * Match a value against a list of options, ignoring case and surrounding
 * whitespace. A missing or empty value means `fallback`.
 * @param {*} value
 * @param {string[]} options
 * @param {string} fallback
 * @param {string} name - parameter name, for the error message
 * @returns {{value: string}|{error: string}}
 */
function normalizeOption(value, options, fallback, name) {
  if (value === undefined || value === null || value === "")
    return { value: fallback };
  const wanted = String(value).trim().toLowerCase();
  for (const option of options) {
    if (option.toLowerCase() === wanted) return { value: option };
  }
  return {
    error:
      name +
      " must be one of " +
      options.map((o) => '"' + o + '"').join(", ") +
      " (got " +
      JSON.stringify(String(value).slice(0, 40)) +
      ").",
  };
}

/**
 * @param {*} value
 * @returns {{value: string}|{error: string}}
 */
function normalizeMultipleHits(value) {
  return normalizeOption(value, MULTIPLE_HITS_OPTIONS, "None", "multiple_hits");
}

/**
 * @param {*} value
 * @returns {{value: string}|{error: string}}
 */
function normalizeSiteMultihit(value) {
  return normalizeOption(
    value,
    SITE_MULTIHIT_OPTIONS,
    "Estimate",
    "site_multihit"
  );
}

/**
 * Check and normalise an analysis instance's multiple-hit fields in place, for
 * a descriptor's validate() hook.
 *
 * site_multihit is only read by HyPhy when multiple hits are on; with
 * multiple_hits "None" an unrecognised value is replaced by the default
 * instead of refused.
 *
 * @param {object} self - the analysis instance
 * @param {string} label - method name for the message, e.g. "MEME"
 * @param {{multipleHits: string, siteMultihit?: string}} fields - property names on self
 * @returns {string|null} error message, or null when the values are usable
 */
function checkMultihitFields(self, label, fields) {
  const hits = normalizeMultipleHits(self[fields.multipleHits]);
  if ("error" in hits) return label + ": " + hits.error;
  self[fields.multipleHits] = hits.value;

  if (fields.siteMultihit) {
    const site = normalizeSiteMultihit(self[fields.siteMultihit]);
    if ("error" in site) {
      if (hits.value !== "None") return label + ": " + site.error;
      self[fields.siteMultihit] = "Estimate";
    } else {
      self[fields.siteMultihit] = site.value;
    }
  }
  return null;
}

/**
 * The same check on raw submitted parameters, for MCP/REST validation.
 * @param {string} label
 * @param {object} params
 * @param {{multipleHits: string, siteMultihit?: string}} fields - parameter names
 * @returns {string|null}
 */
function checkMultihitParams(label, params, fields) {
  const copy = {};
  copy[fields.multipleHits] = params[fields.multipleHits];
  if (fields.siteMultihit)
    copy[fields.siteMultihit] = params[fields.siteMultihit];
  return checkMultihitFields(copy, label, fields);
}

module.exports = {
  MULTIPLE_HITS_OPTIONS,
  SITE_MULTIHIT_OPTIONS,
  normalizeMultipleHits,
  normalizeSiteMultihit,
  checkMultihitFields,
  checkMultihitParams,
};
