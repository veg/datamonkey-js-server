/** lib/published-store.js, and how result-store and the spawn guards see it. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const should = require("should");
const config = require("../lib/config");
const store = require("../lib/published-store");
const resultStore = require("../lib/result-store");
const { newPublishedId, PERMALINK_ID_RE, PUBLISHABLE_METHODS } = require("../lib/permalink-id");
const fakeRedis = require("./helpers/fake-redis");
const { prune } = require("../scripts/prune-published");

const JSON_TEXT = fs.readFileSync(path.join(__dirname, "published/res/CD2.FEL.json"), "utf8");
const reserialised = JSON.stringify(JSON.parse(JSON_TEXT));
let dir;

describe("published results: store", function () {
  beforeEach(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-published-"));
  });
  afterEach(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generates ids that match the permalink format", function () {
    PERMALINK_ID_RE.test(newPublishedId("fel")).should.equal(true);
    PERMALINK_ID_RE.test(newPublishedId("contrast-fel")).should.equal(true);
    (function () { newPublishedId("axomeme"); }).should.throw();
    PUBLISHABLE_METHODS.should.not.containEql("axomeme");
  });

  it("round-trips a result and stores only the result and metadata", async function () {
    const id = newPublishedId("fel");
    const rec = await store.publish({ id: id, json: reserialised }, { dir: dir });
    rec.deleteToken.should.match(/^[0-9a-f]{64}$/);
    fs.readdirSync(dir).sort().should.eql([id + ".json", id + ".meta.json"]);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, id + ".meta.json"), "utf8"));
    Object.keys(meta).sort().should.eql(["bytes", "createdAt", "deleteTokenHash", "expiresAt", "method", "sha256"]);
    JSON.stringify(meta).should.not.containEql(rec.deleteToken);
    (fs.statSync(path.join(dir, id + ".json")).mode & 0o777).should.equal(0o640);
    const got = await store.getPublished(id, { dir: dir });
    got.results.should.eql(JSON.parse(JSON_TEXT));
    got.method.should.equal("fel");
    // Relative to the retention in force, so a deployment's own config does not fail the test.
    const days = store.retentionDays({});
    Date.parse(got.expiresAt).should.be.above(Date.now() + (days - 1) * 86400 * 1000);
    Date.parse(got.expiresAt).should.be.belowOrEqual(Date.now() + days * 86400 * 1000);
  });

  it("never overwrites an existing record", async function () {
    const id = newPublishedId("fel");
    await store.publish({ id: id, json: reserialised }, { dir: dir });
    await store.publish({ id: id, json: "{}" }, { dir: dir }).should.be.rejected();
    (await store.getPublished(id, { dir: dir })).results.should.eql(JSON.parse(JSON_TEXT));
  });

  it("refuses ids that are not server-made and unsafe directories", async function () {
    await store.publish({ id: "../x", json: "{}" }, { dir: dir }).should.be.rejected();
    await store.publish({ id: newPublishedId("fel"), json: "{}" }, { dir: "relative/dir" }).should.be.rejected();
    await store.publish({ id: newPublishedId("fel"), json: "{}" }, { dir: path.join(__dirname, "../app/fel/output") }).should.be.rejected();
  });

  it("treats an expired record as not found even before it is pruned", async function () {
    const id = newPublishedId("fel");
    await store.publish({ id: id, json: reserialised }, { dir: dir, retentionDays: 1e-9 });
    await new Promise(function (r) { setTimeout(r, 20); });
    (await store.getPublished(id, { dir: dir })).expired.should.equal(true);
    const out = await resultStore.getResult(id, { client: fakeRedis(), published: { dir: dir } });
    out.status.should.equal("not_found");
    should.not.exist(out.results);
  });

  it("unpublishes only with the right token", async function () {
    const id = newPublishedId("fel");
    const rec = await store.publish({ id: id, json: reserialised }, { dir: dir });
    (await store.unpublish(id, "0".repeat(64), { dir: dir })).status.should.equal("forbidden");
    (await store.unpublish(id, "", { dir: dir })).status.should.equal("forbidden");
    (await store.unpublish("fel-nonexistent", rec.deleteToken, { dir: dir })).status.should.equal("not_found");
    store.existsSync(id, { dir: dir }).should.equal(true);
    (await store.unpublish(id, rec.deleteToken, { dir: dir })).status.should.equal("deleted");
    fs.readdirSync(dir).should.eql([]);
    (await store.unpublish(id, rec.deleteToken, { dir: dir })).status.should.equal("not_found");
  });

  it("result:get serves a published record with origin published, without touching job output", async function () {
    const id = newPublishedId("fel");
    await store.publish({ id: id, json: reserialised }, { dir: dir });
    const client = fakeRedis();
    const out = await resultStore.getResult(id, { client: client, published: { dir: dir } });
    out.status.should.equal("completed");
    out.origin.should.equal("published");
    out.method.should.equal("fel");
    out.results.should.eql(JSON.parse(JSON_TEXT));
  });

  it("prune removes expired records and totals the rest", async function () {
    const keep = newPublishedId("fel");
    const drop = newPublishedId("fel");
    await store.publish({ id: keep, json: reserialised }, { dir: dir });
    await store.publish({ id: drop, json: reserialised }, { dir: dir, retentionDays: 1e-9 });
    await new Promise(function (r) { setTimeout(r, 20); });
    const r = await prune(dir, Date.now(), false);
    r.removed.should.equal(1);
    r.total.should.equal(Buffer.byteLength(reserialised));
    fs.readdirSync(dir).sort().should.eql([keep + ".json", keep + ".meta.json"]);
  });
});

describe("published results: spawn guard", function () {
  const hyphyJob = require("../app/hyphyjob.js").hyphyJob;
  const EventEmitter = require("events").EventEmitter;
  const fel = require("../app/fel/descriptor.js").fel;
  const gard = require("../app/gard/gard.js").gard;
  let origInit, origDir, emitted, socket;
  before(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-published-"));
    origDir = config.published_results_dir;
    config.published_results_dir = dir;
  });
  after(function () {
    config.published_results_dir = origDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(function () {
    origInit = hyphyJob.prototype.init;
    hyphyJob.prototype.init = function () { this.__inited = true; };
    emitted = [];
    socket = new EventEmitter();
    socket.emit = function (ev, data) { emitted.push([ev, data]); };
  });
  afterEach(function () { hyphyJob.prototype.init = origInit; });

  it("refuses to spawn a FEL job on a published id", async function () {
    const id = newPublishedId("fel");
    await store.publish({ id: id, json: reserialised });
    const job = new fel(socket, ">A\nACGT\n>B\nACGT\n", {
      analysis: { _id: id }, msa: [{ _id: "m", nj: "(A,B);", gencodeid: 0 }], tree: "(A,B);"
    });
    should.not.exist(job.__inited);
    emitted.should.eql([
      [
        "script error",
        { type: "script error", id: id, error: "duplicate job id", message: "duplicate job id", details: "duplicate job id" }
      ]
    ]);
  });

  it("refuses to spawn a GARD job on a published id", async function () {
    const id = newPublishedId("gard");
    await store.publish({ id: id, json: fs.readFileSync(path.join(__dirname, "published/res/Flu.GARD.json"), "utf8") });
    const job = new gard(socket, ">A\nACGT\n>B\nACGT\n", {
      analysis: { _id: id }, msa: [{ _id: "m", nj: "(A,B);", gencodeid: 0 }], tree: "(A,B);"
    });
    should.not.exist(job.__inited);
    emitted[0][1].error.should.equal("duplicate job id");
  });
});
