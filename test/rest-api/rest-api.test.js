const chai = require("chai");
const expect = chai.expect;
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");

const { createRestApiRouter, buildSubmission, resolveSettings, trustProxySetting } = require("../../lib/rest-api");
const keys = require("../../lib/rest-api/keys");
const spawnHelpers = require("../../lib/mcp/spawn-helpers");
const jobService = require("../../lib/mcp/job-service");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { registerTools } = require("../../lib/mcp/tools");

const FIX = path.join(__dirname, "fixtures");
const ALIGNMENT = fs.readFileSync(path.join(FIX, "small.fasta"), "utf8");
const TREE = fs.readFileSync(path.join(FIX, "small.nwk"), "utf8").trim();
// Real HyPhy FEL output (hyphy/tests/hbltests/libv3/data/partitioned.nex.FEL.json)
const FEL_JSON = fs.readFileSync(path.join(FIX, "fel-results.json"), "utf8");

// Minimal in-memory stand-in for the redis commands the REST layer uses.
function fakeRedis(store) {
  const hashes = store || {};
  const strings = {};
  const lists = {};
  const ttls = {};
  return {
    hGetAll: async (k) => Object.assign({}, hashes[k] || {}),
    hSet: async (k, obj) => { hashes[k] = Object.assign(hashes[k] || {}, obj); },
    hIncrBy: async (k, f, n) => {
      hashes[k] = hashes[k] || {};
      hashes[k][f] = String(Number(hashes[k][f] || 0) + n);
      return Number(hashes[k][f]);
    },
    incr: async (k) => { strings[k] = (strings[k] || 0) + 1; return strings[k]; },
    expire: async (k, s) => { ttls[k] = s; },
    ttl: async (k) => ttls[k] || -1,
    rPush: async (k, v) => { lists[k] = lists[k] || []; lists[k].push(v); },
    lRange: async (k) => lists[k] || [],
    _hashes: hashes
  };
}

function startServer(redis, config, spawn, extra) {
  const app = express();
  app.set("trust proxy", trustProxySetting(config));
  app.use("/api/v1", createRestApiRouter(Object.assign({
    config: Object.assign({ rest_api_enabled: true }, config || {}),
    redis: redis,
    spawn: spawn
  }, extra || {})));
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function call(server, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : (typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, path: p, method: method,
      headers: Object.assign(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}, headers || {})
    }, (res) => {
      let buf = "";
      res.on("data", (c) => { buf += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, json: json, text: buf });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

describe("REST API v1", function () {
  let redis, server, spawned, apiKey;

  // Replaces only the final spawnAnalysis call; validation in the job service still runs.
  function fakeSubmit(type, alignment, tree, params) {
    spawned.push({ analysis_type: type, alignment: alignment, tree: tree, params: params });
    return "aabbccddeeff001122334455";
  }

  beforeEach(async function () {
    redis = fakeRedis();
    spawned = [];
    server = await startServer(redis, {}, fakeSubmit);
    const k = await keys.issueKey(redis, { limit: 3, ttlSec: 3600 });
    apiKey = k.api_key;
  });
  afterEach(function (done) { server.close(done); });

  describe("API keys", function () {
    it("stores only a hash of the key", async function () {
      const stored = Object.keys(redis._hashes).join(",");
      expect(stored).to.not.include(apiKey);
      expect(stored).to.include(keys.hashKey(apiKey));
    });

    it("rejects submit without a key", async function () {
      const r = await call(server, "POST", "/api/v1/submit", { method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(401);
      expect(spawned).to.have.length(0);
    });

    it("rejects an unknown key", async function () {
      const r = await call(server, "POST", "/api/v1/submit",
        { api_key: "dm_" + "0".repeat(48), method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(401);
    });

    it("rejects an expired key", async function () {
      const k = await keys.issueKey(redis, { limit: 3, ttlSec: 3600 });
      redis._hashes["restapi:key:" + keys.hashKey(k.api_key)].expires = String(Date.now() - 1000);
      const r = await call(server, "POST", "/api/v1/submit", { api_key: k.api_key, method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(403);
    });

    it("accepts the key from X-API-Key and Bearer headers", async function () {
      const a = await call(server, "POST", "/api/v1/submit", { method: "FEL", alignment: ALIGNMENT }, { "x-api-key": apiKey });
      const b = await call(server, "POST", "/api/v1/submit", { method: "FEL", alignment: ALIGNMENT }, { authorization: "Bearer " + apiKey });
      expect(a.status).to.equal(200);
      expect(b.status).to.equal(200);
    });

    it("enforces the lifetime job quota", async function () {
      const body = { api_key: apiKey, method: "FEL", alignment: ALIGNMENT };
      for (let i = 0; i < 3; i++) expect((await call(server, "POST", "/api/v1/submit", body)).status).to.equal(200);
      const r = await call(server, "POST", "/api/v1/submit", body);
      expect(r.status).to.equal(429);
      expect(r.json.error).to.match(/Job limit exceeded/);
      expect(spawned).to.have.length(3);
    });

    it("does not spend quota on a rejected submission", async function () {
      const bad = { api_key: apiKey, method: "RELAX", alignment: ALIGNMENT, tree: TREE };
      for (let i = 0; i < 5; i++) {
        const r = await call(server, "POST", "/api/v1/submit", bad);
        expect(r.status).to.equal(400);
      }
      const info = await call(server, "POST", "/api/v1/keyInfo", { api_key: apiKey });
      expect(info.json.job_request_made).to.equal(0);
    });

    it("keyInfo reports quota and the jobs the key submitted", async function () {
      await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "FEL", alignment: ALIGNMENT });
      const r = await call(server, "POST", "/api/v1/keyInfo", { api_key: apiKey });
      expect(r.status).to.equal(200);
      expect(r.json.job_request_limit).to.equal(3);
      expect(r.json.job_remaining).to.equal(2);
      expect(r.json.associated_job_ids[0].id).to.equal("aabbccddeeff001122334455");
      expect(JSON.stringify(r.json)).to.not.include(apiKey);
    });

    it("rate limits requests per key", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_key_per_min: 2 }, fakeSubmit);
      const body = { api_key: apiKey, method: "FEL", alignment: ALIGNMENT };
      expect((await call(server, "POST", "/api/v1/submit", body)).status).to.equal(200);
      expect((await call(server, "POST", "/api/v1/submit", body)).status).to.equal(200);
      const r = await call(server, "POST", "/api/v1/submit", body);
      expect(r.status).to.equal(429);
      expect(r.headers["retry-after"]).to.exist;
    });

    it("rate limits per IP across every route", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_ip_per_min: 2 }, fakeSubmit);
      await call(server, "GET", "/api/v1/methods");
      await call(server, "GET", "/api/v1/methods");
      expect((await call(server, "GET", "/api/v1/methods")).status).to.equal(429);
    });
  });

  describe("issueKey", function () {
    it("is refused when issuance is not configured", async function () {
      const r = await call(server, "POST", "/api/v1/issueKey", {});
      expect(r.status).to.equal(503);
    });

    it("requires the configured bearer token and returns a usable key", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_issue_token: "s3cret" }, fakeSubmit);
      expect((await call(server, "POST", "/api/v1/issueKey", {})).status).to.equal(401);
      expect((await call(server, "POST", "/api/v1/issueKey", {}, { authorization: "Bearer nope" })).status).to.equal(401);
      const r = await call(server, "POST", "/api/v1/issueKey", {}, { authorization: "Bearer s3cret" });
      expect(r.status).to.equal(200);
      expect(r.json.api_key).to.match(/^dm_[0-9a-f]{48}$/);
      expect(r.json.job_request_limit).to.equal(100);
      const s = await call(server, "POST", "/api/v1/submit", { api_key: r.json.api_key, method: "FEL", alignment: ALIGNMENT });
      expect(s.status).to.equal(200);
    });

    it("limits issuance per IP", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_open_issuance: true, rest_api_issue_per_hour_per_ip: 2 }, fakeSubmit);
      expect((await call(server, "POST", "/api/v1/issueKey", {})).status).to.equal(200);
      expect((await call(server, "POST", "/api/v1/issueKey", {})).status).to.equal(200);
      expect((await call(server, "POST", "/api/v1/issueKey", {})).status).to.equal(429);
    });

    it("counts clients behind a trusted proxy separately", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_open_issuance: true, rest_api_issue_per_hour_per_ip: 1 }, fakeSubmit);
      const from = (ip) => call(server, "POST", "/api/v1/issueKey", {}, { "X-Forwarded-For": ip });
      expect((await from("203.0.113.5")).status).to.equal(200);
      expect((await from("203.0.113.6")).status).to.equal(200);
      expect((await from("203.0.113.5")).status).to.equal(429);
    });

    it("ignores X-Forwarded-For from a peer that is not a trusted proxy", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_open_issuance: true, rest_api_issue_per_hour_per_ip: 1, trusted_proxies: ["10.9.9.9"] }, fakeSubmit);
      const from = (ip) => call(server, "POST", "/api/v1/issueKey", {}, { "X-Forwarded-For": ip });
      expect((await from("203.0.113.5")).status).to.equal(200);
      expect((await from("203.0.113.6")).status).to.equal(429);
    });

    it("derives the trust-proxy setting from trusted_proxies", function () {
      expect(trustProxySetting({})).to.equal("loopback");
      expect(trustProxySetting({ trusted_proxies: [] })).to.equal("loopback");
      expect(trustProxySetting({ trusted_proxies: ["127.0.0.1", " 10.0.0.2 "] })).to.deep.equal(["127.0.0.1", "10.0.0.2"]);
      expect(trustProxySetting({ trusted_proxies: "127.0.0.1,10.0.0.2" })).to.deep.equal(["127.0.0.1", "10.0.0.2"]);
    });

    it("verifies a reCAPTCHA token when a secret is configured", async function () {
      await new Promise((r) => server.close(r));
      const seen = [];
      const fetchStub = async (url, init) => {
        seen.push({ url, body: init.body });
        return { json: async () => ({ success: /response=good/.test(init.body) }) };
      };
      server = await startServer(redis, { rest_api_recaptcha_secret: "sek" }, fakeSubmit, { fetch: fetchStub });
      expect((await call(server, "POST", "/api/v1/issueKey", { cap: "bad" })).status).to.equal(417);
      expect((await call(server, "POST", "/api/v1/issueKey", {})).status).to.equal(417);
      expect((await call(server, "POST", "/api/v1/issueKey", { cap: "good" })).status).to.equal(200);
      expect(seen[0].url).to.match(/recaptcha\/api\/siteverify/);
    });
  });

  describe("submit", function () {
    it("builds the same arguments the MCP spawn path takes (DM2 flat fields)", async function () {
      const r = await call(server, "POST", "/api/v1/submit", {
        api_key: apiKey, method: "fel", alignment: ALIGNMENT, nwk_tree: TREE,
        gencodeid: 0, ds_variation: 1, mail: "a@b.c", datatype: 0, fileExtension: "fasta"
      });
      expect(r.status).to.equal(200);
      expect(r.json.id).to.equal("aabbccddeeff001122334455");
      expect(r.json.status).to.equal("pending");
      expect(r.json.url).to.equal("/api/v1/results/aabbccddeeff001122334455");
      expect(r.json.ignored).to.have.members(["mail", "datatype", "fileExtension"]);
      expect(spawned[0]).to.deep.equal({
        analysis_type: "fel", alignment: ALIGNMENT, tree: TREE,
        params: { ds_variation: 1, gencodeid: 0 }
      });
    });

    it("maps DM2 method names, including CONTRAST-FEL", async function () {
      const labelled = "((HIV1_B_JRCSF:0.05,HIV1_B_JRCSF_2:0.06){A},(HIV1_C_ZA_01:0.07,HIV1_C_ZA_02:0.04){B},(HIV1_A_UG_01:0.09,HIV1_A_UG_02:0.08){B},(SIVcpz_TAN1:0.05,SIVcpz_TAN2:0.07){B});";
      const big = (await keys.issueKey(redis, { limit: 10, ttlSec: 3600 })).api_key;
      for (const m of ["CONTRAST-FEL", "ContrastFEL", "aBSREL", "Slac"]) {
        const r = await call(server, "POST", "/api/v1/submit",
          { api_key: big, method: m, alignment: ALIGNMENT, nwk_tree: labelled });
        expect(r.status, m).to.equal(200);
      }
      expect(spawned.map((s) => s.analysis_type)).to.deep.equal(["cfel", "cfel", "absrel", "slac"]);
    });

    it("lets an explicit params object override flat fields", async function () {
      await call(server, "POST", "/api/v1/submit", {
        api_key: apiKey, method: "meme", alignment: ALIGNMENT, p_value: 0.5, params: { p_value: 0.01 }
      });
      expect(spawned[0].params.p_value).to.equal(0.01);
    });

    it("rejects an unknown method with 400", async function () {
      const r = await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "nope", alignment: ALIGNMENT });
      expect(r.status).to.equal(400);
      expect(r.json.error).to.match(/not supported/);
    });

    it("does not treat prototype property names as methods", async function () {
      const r = await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "constructor", alignment: ALIGNMENT });
      expect(r.status).to.equal(400);
    });

    it("refuses fastaLoc rather than fetching a URL", async function () {
      const r = await call(server, "POST", "/api/v1/submit",
        { api_key: apiKey, method: "FEL", fastaLoc: "http://169.254.169.254/x", fileExtension: "fasta" });
      expect(r.status).to.equal(400);
      expect(r.json.error).to.match(/fastaLoc.*not supported/);
    });

    it("applies the shared MCP validation (RELAX needs labelled branches)", async function () {
      const r = await call(server, "POST", "/api/v1/submit",
        { api_key: apiKey, method: "RELAX", alignment: ALIGNMENT, tree: TREE });
      expect(r.status).to.equal(400);
      expect(r.json.error).to.equal("Parameter validation failed for relax");
      expect(r.json.details.join(" ")).to.match(/TEST.*REFERENCE/);
    });

    it("rejects a non-codon alignment for codon methods", async function () {
      const r = await call(server, "POST", "/api/v1/submit",
        { api_key: apiKey, method: "FEL", alignment: ALIGNMENT.replace(/ATGG/, "ATG") });
      expect(r.status).to.equal(400);
    });

    it("enforces the alignment size limit with 413", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_max_alignment_chars: 100 }, fakeSubmit);
      const r = await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(413);
      expect(spawned).to.have.length(0);
    });

    it("enforces the request body limit with 413", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, { rest_api_max_body_bytes: 300 }, fakeSubmit);
      const r = await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(413);
    });

    it("answers malformed JSON with 400", async function () {
      const r = await call(server, "POST", "/api/v1/submit", "{not json");
      expect(r.status).to.equal(400);
    });

    it("returns 500 and refunds quota when the spawn throws", async function () {
      await new Promise((r) => server.close(r));
      server = await startServer(redis, {}, () => { throw new Error("qsub missing"); });
      const r = await call(server, "POST", "/api/v1/submit", { api_key: apiKey, method: "FEL", alignment: ALIGNMENT });
      expect(r.status).to.equal(500);
      expect(r.json.error).to.not.match(/qsub/);
      const info = await call(server, "POST", "/api/v1/keyInfo", { api_key: apiKey });
      expect(info.json.job_request_made).to.equal(0);
    });

    it("reaches spawnHelpers.spawnAnalysis through the shared job service", async function () {
      const calls = [];
      const orig = spawnHelpers.spawnAnalysis;
      spawnHelpers.spawnAnalysis = function () { calls.push([].slice.call(arguments)); return "112233445566778899aabbcc"; };
      try {
        await new Promise((r) => server.close(r));
        server = await startServer(redis, {}); // default spawn, looked up at call time
        const r = await call(server, "POST", "/api/v1/submit",
          { api_key: apiKey, method: "SLAC", alignment: ALIGNMENT, nwk_tree: TREE, gencodeid: 0 });
        expect(r.status).to.equal(200);
        expect(r.json.id).to.equal("112233445566778899aabbcc");
        // The last argument is the submission source, which routes API jobs to their own SLURM QOS.
        expect(calls[0]).to.deep.equal(["slac", ALIGNMENT, TREE, { gencodeid: 0 }, "api"]);
      } finally {
        spawnHelpers.spawnAnalysis = orig;
      }
    });

    it("gives the MCP tool and the REST API the same verdict on a bad submission", async function () {
      const mcp = new McpServer({ name: "t", version: "0" });
      registerTools(mcp, redis);
      const mcpOut = await mcp._registeredTools["spawn_analysis"].handler({
        analysis_type: "relax", alignment: ALIGNMENT, tree: TREE
      });
      const rest = await call(server, "POST", "/api/v1/submit",
        { api_key: apiKey, method: "RELAX", alignment: ALIGNMENT, tree: TREE });
      expect(mcpOut.isError).to.equal(true);
      expect(rest.json).to.deep.equal(JSON.parse(mcpOut.content[0].text));
    });
  });

  describe("status and results", function () {
    const JOB = "0123456789abcdef01234567";

    it("reports status without needing a key", async function () {
      redis._hashes[JOB] = { status: "running", current_status: "Fitting the model" };
      const r = await call(server, "GET", "/api/v1/status?id=" + JOB);
      expect(r.status).to.equal(200);
      expect(r.json).to.deep.include({ id: JOB, status: "running", current_status: "Fitting the model" });
      const r2 = await call(server, "GET", "/api/v1/status/" + JOB);
      expect(r2.json.status).to.equal("running");
    });

    it("does not leak the scheduler id", async function () {
      redis._hashes[JOB] = { status: "running", torque_id: JSON.stringify({ torque_id: "98765" }) };
      const r = await call(server, "GET", "/api/v1/status?id=" + JOB);
      expect(r.text).to.not.include("98765");
    });

    it("404s an unknown job and 400s a malformed id", async function () {
      expect((await call(server, "GET", "/api/v1/status?id=" + JOB)).status).to.equal(404);
      expect((await call(server, "GET", "/api/v1/status?id=../etc")).status).to.equal(400);
      expect((await call(server, "GET", "/api/v1/status")).status).to.equal(400);
    });

    it("returns real HyPhy JSON for a completed job", async function () {
      redis._hashes[JOB] = {
        status: "completed",
        results: JSON.stringify({ results: FEL_JSON, type: "completed" })
      };
      const r = await call(server, "GET", "/api/v1/results/" + JOB);
      expect(r.status).to.equal(200);
      expect(r.json).to.deep.equal(JSON.parse(FEL_JSON));
      expect(r.json.MLE).to.exist;
    });

    it("gives 409 while the job is still running", async function () {
      redis._hashes[JOB] = { status: "running" };
      const r = await call(server, "GET", "/api/v1/results/" + JOB);
      expect(r.status).to.equal(409);
      expect(r.json.status).to.equal("running");
    });

    it("matches MCP get_job_results byte for byte", async function () {
      redis._hashes[JOB] = {
        status: "completed",
        results: JSON.stringify({ results: FEL_JSON, type: "completed" })
      };
      const mcp = new McpServer({ name: "t", version: "0" });
      registerTools(mcp, redis);
      const out = await mcp._registeredTools["get_job_results"].handler({ job_id: JOB });
      const r = await call(server, "GET", "/api/v1/results/" + JOB);
      expect(r.text).to.equal(out.content[0].text);
    });
  });

  describe("methods", function () {
    it("lists every analysis type", async function () {
      const r = await call(server, "GET", "/api/v1/methods");
      expect(r.status).to.equal(200);
      expect(r.json.methods.map((m) => m.method)).to.have.members(Object.keys(spawnHelpers.analysisInfo));
    });

    it("can be read cross-origin, and is the only route that can", async function () {
      const r = await call(server, "GET", "/api/v1/methods");
      expect(r.headers["access-control-allow-origin"]).to.equal("*");
      const s = await call(server, "GET", "/api/v1/status?id=nope");
      expect(s.headers).to.not.have.property("access-control-allow-origin");
    });
  });

  describe("buildSubmission", function () {
    const settings = resolveSettings({});
    it("drops prototype-pollution keys from params", function () {
      const body = JSON.parse('{"method":"fel","alignment":"x","params":{"__proto__":{"p":1},"constructor":1}}');
      const out = buildSubmission(body, settings);
      expect(out.ok).to.equal(true);
      expect(Object.prototype.hasOwnProperty.call(out.args.params, "constructor")).to.equal(false);
      expect({}.p).to.equal(undefined);
    });
    it("rejects non-object params", function () {
      expect(buildSubmission({ method: "fel", alignment: "x", params: [1] }, settings).ok).to.equal(false);
    });
  });

  describe("mounted in the MCP HTTP server", function () {
    const mcpIndex = require("../../lib/mcp");
    const PORT = 47016;
    const listeners = [];
    // startMcpServer() calls app.listen itself; capture the listener so the test can close it.
    const origListen = express.application.listen;
    before(function () {
      express.application.listen = function () {
        const l = origListen.apply(this, arguments);
        listeners.push(l);
        return l;
      };
    });
    after(function () {
      express.application.listen = origListen;
      listeners.forEach((l) => l.close());
    });

    it("serves /api/v1 when enabled and 404s when not", async function () {
      const at = { address: () => ({ port: PORT }) };
      mcpIndex.startMcpServer({ mcp_port: PORT, rest_api_enabled: true }, fakeRedis());
      await new Promise((r) => setTimeout(r, 150));
      const on = await call(at, "GET", "/api/v1/methods");
      expect(on.status).to.equal(200);
      expect(on.json.methods.length).to.be.above(10);
      await new Promise((r) => listeners.pop().close(r));
      mcpIndex.startMcpServer({ mcp_port: PORT, rest_api_enabled: false }, fakeRedis());
      await new Promise((r) => setTimeout(r, 150));
      const off = await call(at, "GET", "/api/v1/methods");
      expect(off.status).to.equal(404);
    });
  });

  describe("config flag", function () {
    it("is off by default in config.json.tpl", function () {
      const tpl = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config.json.tpl"), "utf8"));
      expect(tpl.rest_api_enabled).to.equal(false);
    });
    it("mcp/index.js mounts the router only behind the flag", function () {
      const src = fs.readFileSync(path.join(__dirname, "../../lib/mcp/index.js"), "utf8");
      expect(src).to.match(/if \(config\.rest_api_enabled === true\) \{\s*app\.use\("\/api\/v1"/);
    });
  });
});
