/**
 * Result permalinks: lib/result-store.js (result:get) and the spawn guard in
 * lib/analysis-factory.js. The result body is a real HyPhy 2.5 FEL document
 * (test/fixtures/hyphy/bglobin.nex.FEL.json).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const should = require("should");
const EventEmitter = require("events").EventEmitter;
const config = require("../lib/config");
const resultStore = require("../lib/result-store");
const { PERMALINK_ID_RE, BACKEND_METHODS } = require("../lib/permalink-id");
const { ANALYSES } = require("../lib/routes/analysis-routes");
const jobRegistry = require("../lib/jobregistry");
const hyphyJob = require("../app/hyphyjob.js").hyphyJob;
const fel = require("../app/fel/descriptor.js").fel;

const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures/hyphy/bglobin.nex.FEL.json"), "utf8")
);
const FEL_OUT = path.join(__dirname, "../app/fel/output");
const created = [];
const ids = ["fel-1700000000000-abc123def"];
// Remove everything a test left behind: result files, and the .tre/.progress
// files the factory writes (asynchronously) for accepted spawns.
function sweep() {
  [FEL_OUT, path.join(__dirname, "../app/contrast-fel/output")].forEach(function (dir) {
    fs.readdirSync(dir).forEach(function (n) {
      if (ids.some(function (id) { return n.indexOf(id) === 0; })) fs.unlinkSync(path.join(dir, n));
    });
  });
}

function newId(method) {
  const id = (method || "fel") + "-" + crypto.randomUUID();
  ids.push(id);
  return id;
}
function writeResult(id, dir, suffix) {
  const f = path.join(dir || FEL_OUT, id + "." + (suffix || "FEL") + ".json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(FIXTURE));
  created.push(f);
  return f;
}
// What hyphyJob.onComplete stores in the `results` field of the job hash.
function storedResults(doc, id) {
  return JSON.stringify({ results: JSON.stringify(doc), type: "completed", id: id });
}
function fakeClient(hash, ttl) {
  const calls = [];
  return {
    calls: calls,
    hGetAll: async function (k) { calls.push(["hGetAll", k]); return hash || {}; },
    ttl: async function (k) { calls.push(["ttl", k]); return ttl === undefined ? 3600 : ttl; }
  };
}

describe("result permalinks: result-store", function () {
  after(sweep);

  describe("id format", function () {
    it("covers exactly the factory analyses plus gard", function () {
      const routes = ANALYSES.map(function (e) { return e[0]; })
        .filter(function (n) { return n !== "difFubar"; });
      BACKEND_METHODS.slice().sort().should.eql(routes.slice().sort());
    });
    it("accepts method-uuid and DM3 aliases", function () {
      ["fel", "contrast-fel", "multi-hit", "b-still", "cfel", "slac"].forEach(function (m) {
        PERMALINK_ID_RE.test(newId(m)).should.equal(true, m);
      });
    });
  });

  describe("getResult", function () {
    it("serves the Redis copy of a completed job", async function () {
      const id = newId();
      const client = fakeClient({ status: "completed", results: storedResults(FIXTURE, id),
        params: "SECRET-ALIGNMENT" }, 7200);
      const before = Date.now();
      const r = await resultStore.getResult(id, { client: client });
      r.status.should.equal("completed");
      r.method.should.equal("fel");
      r.results.should.eql(FIXTURE);
      JSON.stringify(r).should.not.containEql("SECRET-ALIGNMENT");
      // no file on disk, so expiry comes from the Redis TTL
      const exp = Date.parse(r.expiresAt);
      exp.should.be.within(before + 7100 * 1000, Date.now() + 7300 * 1000);
    });

    it("falls back to the result file when Redis has dropped the hash", async function () {
      const id = newId();
      const f = writeResult(id);
      const r = await resultStore.getResult(id, { client: fakeClient({}) });
      r.status.should.equal("completed");
      r.results.should.eql(FIXTURE);
      const days = (Date.parse(r.expiresAt) - fs.statSync(f).mtimeMs) / 86400000;
      days.should.be.approximately(resultStore.retentionMs() / 86400000, 0.01);
    });

    it("honours result_retention_days", async function () {
      const id = newId();
      writeResult(id);
      const old = config.result_retention_days;
      config.result_retention_days = 10;
      try {
        const r = await resultStore.getResult(id, { client: fakeClient({}) });
        const days = (Date.parse(r.expiresAt) - Date.now()) / 86400000;
        days.should.be.within(9.9, 10.01);
      } finally {
        if (old === undefined) delete config.result_retention_days; else config.result_retention_days = old;
      }
    });

    it("uses the file when the cached copy is corrupt", async function () {
      const id = newId();
      writeResult(id);
      const r = await resultStore.getResult(id, { client: fakeClient({ status: "completed", results: "{not json" }) });
      r.status.should.equal("completed");
      r.results.should.eql(FIXTURE);
    });

    it("resolves a DM3 alias to the backend output directory", async function () {
      const id = newId("contrast-fel");
      writeResult(id, path.join(__dirname, "../app/contrast-fel/output"), "FEL");
      const r = await resultStore.getResult(id, { client: fakeClient({}) });
      r.status.should.equal("completed");
      r.method.should.equal("contrast-fel");
    });

    it("reports not_found when neither store has it", async function () {
      const r = await resultStore.getResult(newId(), { client: fakeClient({}) });
      r.should.eql({ status: "not_found", method: "fel" });
    });

    it("still reads the file if Redis is down", async function () {
      const id = newId();
      writeResult(id);
      const client = { hGetAll: async function () { throw new Error("ECONNREFUSED"); } };
      (await resultStore.getResult(id, { client: client })).status.should.equal("completed");
    });

    it("reports running, queued, cancelled and error without results", async function () {
      const cases = [["running", "running"], ["queued", "queued"], ["cancelled", "cancelled"],
        ["error", "error"], ["aborted", "error"]];
      for (const [stored, want] of cases) {
        const r = await resultStore.getResult(newId(),
          { client: fakeClient({ status: stored, error: stored === "error" ? "HyPhy exited 1" : undefined }) });
        r.status.should.equal(want);
        should.not.exist(r.results);
        if (stored === "error") r.error.should.equal("HyPhy exited 1");
      }
    });

    describe("rejects bad ids without touching Redis or the filesystem", function () {
      const bad = [
        "../../etc/passwd",
        "fel-../../../../etc/passwd",
        "fel-" + crypto.randomUUID() + "/../x",
        "fel-" + crypto.randomUUID().toUpperCase(),
        "FEL-" + crypto.randomUUID(),
        "fel-1700000000000-abc123def",
        "6841d8a561d909c828a1016a",
        "nosuch-" + crypto.randomUUID(),
        // A v1-shaped id. The version nibble is replaced by position: replacing the
        // first "-4" also matched a second group that happened to start with 4,
        // which left a valid v4 id and failed this case about one run in sixteen.
        "fel-" + crypto.randomUUID().replace(/^(.{14})4/, "$11"),
        "",
        null,
        undefined,
        { toString: function () { return "fel"; } }
      ];
      bad.forEach(function (id, i) {
        it("case " + i + ": " + JSON.stringify(id), async function () {
          const client = fakeClient({ status: "completed", results: "x" });
          const origStat = fs.promises.stat, origRead = fs.promises.readFile;
          let fsTouched = false;
          fs.promises.stat = fs.promises.readFile = async function () { fsTouched = true; throw new Error("no"); };
          try {
            const r = await resultStore.getResult(id, { client: client });
            r.should.eql({ status: "invalid" });
          } finally {
            fs.promises.stat = origStat;
            fs.promises.readFile = origRead;
          }
          client.calls.should.have.length(0);
          fsTouched.should.equal(false);
        });
      });
    });
  });

  describe("unwrapStoredResults", function () {
    it("unwraps the double-nested form", function () {
      resultStore.unwrapStoredResults(storedResults(FIXTURE, "x")).should.eql(FIXTURE);
    });
    it("passes through a singly-nested object", function () {
      resultStore.unwrapStoredResults(JSON.stringify({ results: { a: 1 } })).should.eql({ a: 1 });
    });
    it("returns the raw string when it cannot be parsed", function () {
      resultStore.unwrapStoredResults("{oops").should.equal("{oops");
    });
  });

  describe("result:get handler", function () {
    it("acks with the result", function (done) {
      const h = resultStore.createResultGetHandler({
        getResult: async function (id) { return { status: "completed", id: id }; }
      });
      h({ jobId: "abc" }, function (r) { r.should.eql({ status: "completed", id: "abc" }); done(); });
    });
    it("passes null for a non-string jobId and ignores calls without an ack", function (done) {
      const seen = [];
      const h = resultStore.createResultGetHandler({
        getResult: async function (id) { seen.push(id); return { status: "invalid" }; }
      });
      h({ jobId: { a: 1 } }); // no callback: ignored
      h({ jobId: { a: 1 } }, function () { seen.should.eql([null]); done(); });
    });
    it("rate-limits per handler (socket)", async function () {
      const h = resultStore.createResultGetHandler({
        limit: 3, windowMs: 60000, getResult: async function () { return { status: "not_found" }; }
      });
      const out = [];
      for (let i = 0; i < 5; i++) {
        await new Promise(function (res) { h({ jobId: "x" }, function (r) { out.push(r.status); res(); }); });
      }
      out.should.eql(["not_found", "not_found", "not_found", "rate_limited", "rate_limited"]);
    });
    it("acks an error rather than throwing when the lookup fails", function (done) {
      const h = resultStore.createResultGetHandler({
        getResult: async function () { throw new Error("boom"); }
      });
      h({ jobId: "x" }, function (r) { r.status.should.equal("error"); done(); });
    });
  });
});

describe("result permalinks: spawn guard", function () {
  let origInit, socket, emitted;
  const params = function (id) {
    ids.push(id);
    return { analysis: { _id: id }, msa: [{ _id: "m", nj: "(A,B);", gencodeid: 0 }], tree: "(A,B);" };
  };
  beforeEach(function () {
    origInit = hyphyJob.prototype.init;
    hyphyJob.prototype.init = function () { this.__inited = true; };
    emitted = [];
    socket = new EventEmitter();
    socket.emit = function (ev, data) { emitted.push([ev, data]); };
  });
  afterEach(function (done) {
    hyphyJob.prototype.init = origInit;
    // the factory writes <id>.tre asynchronously; let it land before sweeping
    setTimeout(function () { sweep(); done(); }, 50);
  });

  it("refuses a permalink id whose result file exists", function () {
    const id = newId();
    writeResult(id);
    const job = new fel(socket, ">A\nACGT\n>B\nACGT\n", params(id));
    should.not.exist(job.__inited);
    emitted.should.eql([
      [
        "script error",
        { type: "script error", id: id, error: "duplicate job id", message: "duplicate job id", details: "duplicate job id" }
      ]
    ]);
  });

  it("refuses a permalink id that is already running", function () {
    const id = newId();
    jobRegistry.register({ id: id, cancel: function () {} });
    try {
      const job = new fel(socket, ">A\nACGT\n", params(id));
      should.not.exist(job.__inited);
      emitted[0][1].error.should.equal("duplicate job id");
    } finally {
      jobRegistry.unregister(id);
    }
  });

  it("accepts a fresh permalink id", function () {
    const id = newId();
    const job = new fel(socket, ">A\nACGT\n>B\nACGT\n", params(id));
    job.__inited.should.equal(true);
    emitted.should.eql([]);
  });

  it("does not apply to legacy ids, even when a file exists", function () {
    const id = "fel-1700000000000-abc123def";
    writeResult(id);
    const job = new fel(socket, ">A\nACGT\n>B\nACGT\n", params(id));
    job.__inited.should.equal(true);
  });
});
