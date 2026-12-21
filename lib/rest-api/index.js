/**
 * REST API v1: a DM2-compatible HTTP surface (POST /api/v1/submit,
 * GET /api/v1/status, API keys) over the same job service the MCP tools use
 * (lib/mcp/job-service.js), so both paths share validation, payload building
 * and the redis job registry. See docs/rest-api.md.
 *
 * Mounted by lib/mcp/index.js only when config.rest_api_enabled is true.
 */
const express = require("express"),
  crypto = require("crypto"),
  logger = require("../logger.js").logger,
  jobService = require("../mcp/job-service"),
  spawnHelpers = require("../mcp/spawn-helpers"),
  keys = require("./keys");

// DM2 method names (case-insensitive) and the v3 analysis types they map to.
const METHOD_ALIASES = {
  absrel: "absrel",
  axomeme: "axomeme",
  bgm: "bgm",
  busted: "busted",
  "b-still": "bstill",
  bstill: "bstill",
  "contrast-fel": "cfel",
  contrastfel: "cfel",
  contrast_fel: "cfel",
  cfel: "cfel",
  diffubar: "difFubar",
  fade: "fade",
  fel: "fel",
  fubar: "fubar",
  gard: "gard",
  "hiv-trace": "hivtrace",
  hivtrace: "hivtrace",
  meme: "meme",
  multihit: "multihit",
  nrm: "nrm",
  prime: "prime",
  relax: "relax",
  slac: "slac",
};

// Body fields that are request plumbing rather than analysis parameters.
const RESERVED_FIELDS = [
  "api_key",
  "method",
  "alignment",
  "tree",
  "nwk_tree",
  "params",
  "gencodeid",
];
// DM2 fields that v3 has no use for. Accepted so DM2 clients keep working,
// and reported back in `ignored` rather than silently dropped.
const IGNORED_FIELDS = [
  "mail",
  "datatype",
  "fileExtension",
  "original_extension",
  "analysis_type",
];

const DEFAULTS = {
  maxBodyBytes: 6 * 1024 * 1024,
  maxAlignmentChars: 5 * 1024 * 1024,
  maxTreeChars: 1024 * 1024,
  keyJobLimit: 100,
  keyTtlSec: 1728000,
  ipPerMin: 120,
  keyPerMin: 30,
  issuePerHourPerIp: 5,
};

function num(v, d) {
  return typeof v === "number" && isFinite(v) && v > 0 ? v : d;
}

function resolveSettings(config) {
  config = config || {};
  return {
    maxBodyBytes: num(config.rest_api_max_body_bytes, DEFAULTS.maxBodyBytes),
    maxAlignmentChars: num(
      config.rest_api_max_alignment_chars,
      DEFAULTS.maxAlignmentChars
    ),
    maxTreeChars: num(config.rest_api_max_tree_chars, DEFAULTS.maxTreeChars),
    keyJobLimit: num(config.rest_api_key_job_limit, DEFAULTS.keyJobLimit),
    keyTtlSec: num(config.rest_api_key_ttl_sec, DEFAULTS.keyTtlSec),
    ipPerMin: num(config.rest_api_ip_per_min, DEFAULTS.ipPerMin),
    keyPerMin: num(config.rest_api_key_per_min, DEFAULTS.keyPerMin),
    issuePerHourPerIp: num(
      config.rest_api_issue_per_hour_per_ip,
      DEFAULTS.issuePerHourPerIp
    ),
    issueToken: config.rest_api_issue_token || "",
    recaptchaSecret: config.rest_api_recaptcha_secret || "",
    openIssuance: config.rest_api_open_issuance === true,
  };
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function extractApiKey(req) {
  const h = req.headers["x-api-key"];
  if (typeof h === "string" && h) return h;
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth))
    return auth.replace(/^Bearer\s+/i, "");
  if (req.body && typeof req.body.api_key === "string") return req.body.api_key;
  return "";
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Map a DM2-style flat request body onto the analysis arguments the MCP
 * spawn helpers take. Exported for tests.
 *
 * @returns {{ok: true, args: object, ignored: string[]} | {ok: false, status: number, body: object}}
 */
function buildSubmission(body, settings) {
  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 400,
      body: { error: "Request body must be a JSON object" },
    };
  }
  if (typeof body.method !== "string" || !body.method) {
    return {
      ok: false,
      status: 400,
      body: { error: "Method is null, undefined, or not in correct format" },
    };
  }
  const type = Object.prototype.hasOwnProperty.call(
    METHOD_ALIASES,
    body.method.toLowerCase()
  )
    ? METHOD_ALIASES[body.method.toLowerCase()]
    : null;
  if (!type || !spawnHelpers.analysisMap[type]) {
    return {
      ok: false,
      status: 400,
      body: {
        error: "Invalid Method given or method not supported :: " + body.method,
      },
    };
  }
  if (typeof body.alignment !== "string" || !body.alignment) {
    const hint = body.fastaLoc
      ? "fastaLoc (fetching an alignment from a URL) is not supported; send the alignment text in the `alignment` field"
      : "Missing `alignment`: send the alignment text (FASTA or NEXUS) in the request body";
    return { ok: false, status: 400, body: { error: hint } };
  }
  if (body.alignment.length > settings.maxAlignmentChars) {
    return {
      ok: false,
      status: 413,
      body: {
        error:
          "Alignment is too large (limit " +
          settings.maxAlignmentChars +
          " characters)",
      },
    };
  }
  const tree = body.tree !== undefined ? body.tree : body.nwk_tree;
  if (tree !== undefined && tree !== null && typeof tree !== "string") {
    return {
      ok: false,
      status: 400,
      body: { error: "`tree` must be a Newick string" },
    };
  }
  if (tree && tree.length > settings.maxTreeChars) {
    return {
      ok: false,
      status: 413,
      body: {
        error:
          "Tree is too large (limit " + settings.maxTreeChars + " characters)",
      },
    };
  }
  if (body.params !== undefined && !isPlainObject(body.params)) {
    return {
      ok: false,
      status: 400,
      body: { error: "`params` must be an object" },
    };
  }

  const params = {};
  const ignored = [];
  // Flat DM2-style fields first, so an explicit `params` object wins.
  Object.keys(body).forEach(function (k) {
    if (RESERVED_FIELDS.indexOf(k) !== -1 || k === "fastaLoc") return;
    if (IGNORED_FIELDS.indexOf(k) !== -1) {
      ignored.push(k);
      return;
    }
    params[k] = body[k];
  });
  Object.assign(params, body.params || {});
  if (body.gencodeid !== undefined && params.gencodeid === undefined)
    params.gencodeid = body.gencodeid;
  ["__proto__", "constructor", "prototype"].forEach(function (k) {
    delete params[k];
  });

  return {
    ok: true,
    args: {
      analysis_type: type,
      alignment: body.alignment,
      tree: tree || null,
      params: params,
    },
    ignored: ignored,
    type: type,
  };
}

/**
 * Express "trust proxy" value for the app that mounts this router. The per-IP
 * limits below key on req.ip, so behind a reverse proxy the app must be told
 * which peers may set X-Forwarded-For, or every client is counted as the proxy.
 * Uses the same `trusted_proxies` list as the socket-side limits; loopback only
 * when it is unset.
 * @param {object} config
 * @returns {string|string[]}
 */
function trustProxySetting(config) {
  const t = config && config.trusted_proxies;
  const list = Array.isArray(t) ? t : typeof t === "string" ? t.split(",") : [];
  const clean = list.map(function (s) { return String(s).trim(); }).filter(Boolean);
  return clean.length ? clean : "loopback";
}

/**
 * @param {object} opts
 * @param {object} opts.config      server config (rest_api_* keys)
 * @param {object} opts.redis       connected redis client
 * @param {Function} [opts.spawn]   override for spawnHelpers.spawnAnalysis (tests); validation still runs
 * @param {Function} [opts.fetch]   override for the reCAPTCHA call
 * @returns {import("express").Router}
 */
function createRestApiRouter(opts) {
  const settings = resolveSettings(opts.config);
  const redis = opts.redis;
  const doFetch =
    opts.fetch || (typeof global.fetch === "function" ? global.fetch : null);
  const router = express.Router();

  function fail(res, status, error, extra) {
    return res
      .status(status)
      .json(Object.assign({ error: error }, extra || {}));
  }

  function handler(fn) {
    return function (req, res) {
      Promise.resolve(fn(req, res)).catch(function (err) {
        logger.error(
          "REST API " + req.method + " " + req.path + " error: " + err.message
        );
        if (!res.headersSent) fail(res, 500, "Internal error");
      });
    };
  }

  // Per-IP request limit on everything. Redis-backed, so it is shared across
  // pm2 workers and survives restarts.
  router.use(function (req, res, next) {
    keys.hit(redis, "ip:" + req.ip, settings.ipPerMin, 60).then(
      function (rl) {
        res.set("RateLimit-Remaining", String(rl.remaining));
        if (!rl.allowed) {
          res.set("Retry-After", String(rl.retryAfterSec));
          return fail(res, 429, "Too many requests from this address");
        }
        next();
      },
      function (err) {
        logger.error("REST API rate limiter error: " + err.message);
        fail(res, 503, "Rate limiter unavailable");
      }
    );
  });

  // Parsed after the IP limit so an over-limit client cannot make us buffer bodies.
  router.use(express.json({ limit: settings.maxBodyBytes }));

  async function requireKey(req, res) {
    const apiKey = extractApiKey(req);
    const found = await keys.lookupKey(redis, apiKey);
    if (found.state === "unknown") {
      fail(res, 401, "Invalid API key");
      return null;
    }
    if (found.state === "expired") {
      fail(res, 403, "Time has expired for this API key");
      return null;
    }
    const rl = await keys.hit(
      redis,
      "key:" + keys.hashKey(apiKey),
      settings.keyPerMin,
      60
    );
    if (!rl.allowed) {
      res.set("Retry-After", String(rl.retryAfterSec));
      fail(res, 429, "Too many requests for this API key");
      return null;
    }
    if (found.state === "exhausted") {
      fail(res, 429, "Job limit exceeded for this API key");
      return null;
    }
    return { apiKey: apiKey, info: found.info };
  }

  // POST /api/v1/submit
  router.post(
    "/submit",
    handler(async function (req, res) {
      const auth = await requireKey(req, res);
      if (!auth) return;

      const built = buildSubmission(req.body, settings);
      if (!built.ok) return res.status(built.status).json(built.body);

      if (!(await keys.reserveJob(redis, auth.apiKey))) {
        return fail(res, 429, "Job limit exceeded for this API key");
      }
      let result;
      try {
        result = jobService.submitJob(built.args, opts.spawn, "api");
      } catch (err) {
        await keys.releaseJob(redis, auth.apiKey);
        logger.error("REST API submit spawn failed: " + err.message);
        return fail(res, 500, "Could not start the job");
      }
      if (!result.ok) {
        await keys.releaseJob(redis, auth.apiKey);
        return res.status(400).json(result.body);
      }

      const now = new Date();
      await keys.recordJob(redis, auth.apiKey, {
        id: result.job_id,
        method: built.type,
        time_stamp: now.toISOString(),
      });
      logger.info(
        "REST API submit: job_id=" + result.job_id + " type=" + built.type
      );

      const body = {
        time_stamp: now.toISOString(),
        id: result.job_id,
        method: built.type,
        status: "pending",
        url: "/api/v1/results/" + result.job_id,
        status_url: "/api/v1/status?id=" + result.job_id,
      };
      if (result.warnings && result.warnings.length)
        body.warnings = result.warnings;
      if (built.ignored.length) body.ignored = built.ignored;
      res.status(200).json(body);
    })
  );

  function jobIdFrom(req) {
    const id =
      req.params.id || (req.query && req.query.id) || (req.body && req.body.id);
    return typeof id === "string" && /^[0-9a-f]{24}$/.test(id) ? id : null;
  }

  // GET /api/v1/status?id=<job id>   (also /status/:id)
  router.get(
    ["/status", "/status/:id"],
    handler(async function (req, res) {
      const id = jobIdFrom(req);
      if (!id) return fail(res, 400, "Missing or malformed job id");
      const st = await jobService.getJobStatus(redis, id);
      if (!st) return fail(res, 404, "No job found with id " + id);
      const body = {
        id: id,
        status: st.status,
        url: "/api/v1/results/" + id,
      };
      if (st.current_status) body.current_status = st.current_status;
      if (st.error) body.error = st.error;
      res.json(body);
    })
  );

  // GET /api/v1/results/:id
  router.get(
    "/results/:id",
    handler(async function (req, res) {
      const id = jobIdFrom(req);
      if (!id) return fail(res, 400, "Missing or malformed job id");
      const out = await jobService.getJobResults(redis, id);
      if (!out.ok) {
        const status =
          out.code === "not_found"
            ? 404
            : out.code === "not_completed"
              ? 409
              : 404;
        return res.status(status).json(out.body);
      }
      res.json(out.results);
    })
  );

  // GET /api/v1/methods
  router.get("/methods", function (req, res) {
    // Public, read-only and sent without credentials, so any page may read it
    // (the web app's API documentation lists the methods from here).
    res.set("Access-Control-Allow-Origin", "*");
    const methods = Object.keys(spawnHelpers.analysisInfo).map(function (k) {
      return Object.assign({ method: k }, spawnHelpers.analysisInfo[k]);
    });
    res.json({ methods: methods, aliases: METHOD_ALIASES });
  });

  async function checkCaptcha(token) {
    if (!doFetch || typeof token !== "string" || !token) return false;
    try {
      const r = await doFetch(
        "https://www.google.com/recaptcha/api/siteverify",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            secret: settings.recaptchaSecret,
            response: token,
          }).toString(),
        }
      );
      const j = await r.json();
      return j && j.success === true;
    } catch (e) {
      return false;
    }
  }

  // POST /api/v1/issueKey
  router.post(
    "/issueKey",
    handler(async function (req, res) {
      if (settings.issueToken) {
        const auth = req.headers["authorization"] || "";
        const given = /^Bearer\s+/i.test(auth)
          ? auth.replace(/^Bearer\s+/i, "")
          : "";
        if (!given || !safeEqual(given, settings.issueToken)) {
          return fail(res, 401, "A valid issuance token is required");
        }
      } else if (settings.recaptchaSecret) {
        if (!(await checkCaptcha(req.body && req.body.cap)))
          return fail(res, 417, "Invalid Capcha");
      } else if (!settings.openIssuance) {
        return fail(
          res,
          503,
          "API key issuance is not configured on this server"
        );
      }
      const rl = await keys.hit(
        redis,
        "issue:" + req.ip,
        settings.issuePerHourPerIp,
        3600
      );
      if (!rl.allowed) {
        res.set("Retry-After", String(rl.retryAfterSec));
        return fail(res, 429, "Too many keys requested from this address");
      }
      const issued = await keys.issueKey(redis, {
        limit: settings.keyJobLimit,
        ttlSec: settings.keyTtlSec,
      });
      res.status(200).json(issued);
    })
  );

  // POST /api/v1/keyInfo
  router.post(
    "/keyInfo",
    handler(async function (req, res) {
      const apiKey = extractApiKey(req);
      const found = await keys.lookupKey(redis, apiKey);
      if (found.state === "unknown") return fail(res, 401, "Invalid API key");
      const jobs = await keys.listJobs(redis, apiKey);
      res.json(
        Object.assign({ state: found.state }, found.info, {
          associated_job_ids: jobs,
        })
      );
    })
  );

  // Body-parser failures (too large, malformed JSON) and anything else.
  router.use(function (err, req, res, next) {
    if (res.headersSent) return next(err);
    if (err && err.type === "entity.too.large") {
      return fail(
        res,
        413,
        "Request body is too large (limit " + settings.maxBodyBytes + " bytes)"
      );
    }
    if (err && err.type === "entity.parse.failed")
      return fail(res, 400, "Malformed JSON body");
    logger.error("REST API error: " + (err && err.message));
    return fail(res, 500, "Internal error");
  });

  return router;
}

exports.createRestApiRouter = createRestApiRouter;
exports.trustProxySetting = trustProxySetting;
exports.buildSubmission = buildSubmission;
exports.resolveSettings = resolveSettings;
exports.METHOD_ALIASES = METHOD_ALIASES;
