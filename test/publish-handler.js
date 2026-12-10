/** result:publish / result:unpublish handlers with a fake socket and fake Redis. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const should = require("should");
const handlers = require("../lib/publish-handler");
const limits = require("../lib/publish-limits");
const resultStore = require("../lib/result-store");
const fakeRedis = require("./helpers/fake-redis");

const RES = path.join(__dirname, "published/res");
const FEL = fs.readFileSync(path.join(RES, "CD2.FEL.json"), "utf8");
let dir, client;

function socket(address, xff) {
  return { handshake: { address: address || "203.0.113.5", headers: xff ? { "x-forwarded-for": xff } : {} } };
}
function call(handler, params) {
  return new Promise(function (resolve) { handler(params, resolve); });
}
function make(over, sock) {
  const deps = Object.assign({ client: client, enabled: true, store: { dir: dir } }, over || {});
  return {
    deps: deps,
    publish: handlers.createPublishHandler(sock || socket(), deps),
    unpublish: handlers.createUnpublishHandler(sock || socket(), deps)
  };
}

describe("result:publish handler", function () {
  beforeEach(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-published-"));
    client = fakeRedis();
  });
  afterEach(function () { fs.rmSync(dir, { recursive: true, force: true }); });

  it("publishes a real result and result:get then serves it", async function () {
    const h = make();
    const ack = await call(h.publish, { method: "fel", result: FEL });
    ack.status.should.equal("published");
    ack.id.should.match(/^fel-[0-9a-f-]{36}$/);
    ack.deleteToken.should.match(/^[0-9a-f]{64}$/);
    Date.parse(ack.expiresAt).should.be.above(Date.now());
    const out = await resultStore.getResult(ack.id, { client: client, published: { dir: dir } });
    out.origin.should.equal("published");
    out.results.should.eql(JSON.parse(FEL));
    Number(client.data.get(limits.TOTAL_KEY)).should.be.above(0);
  });

  it("publishes other methods (GARD, Multi-hit with the DM3 spelling)", async function () {
    const h = make();
    (await call(h.publish, { method: "gard", result: fs.readFileSync(path.join(RES, "Flu.GARD.json"), "utf8") })).status.should.equal("published");
    const mh = await call(h.publish, { method: "multi-hit", result: fs.readFileSync(path.join(RES, "yokoyama.MULTIHIT.json"), "utf8") });
    mh.status.should.equal("published");
    mh.id.should.match(/^multi-hit-/);
  });

  it("is disabled unless publish_enabled", async function () {
    const h = make({ enabled: false });
    (await call(h.publish, { method: "fel", result: FEL })).should.eql({ status: "disabled" });
    fs.readdirSync(dir).should.eql([]);
  });

  it("rejects bad method, invalid JSON, wrong shape and oversize without writing", async function () {
    const h = make({ maxBytes: 100000 });
    (await call(h.publish, { method: "nope", result: FEL })).status.should.equal("invalid_method");
    (await call(h.publish, { method: "fel", result: "{oops" })).status.should.equal("invalid_json");
    const shape = await call(h.publish, { method: "fel", result: fs.readFileSync(path.join(RES, "CD2.ABSREL.json"), "utf8") });
    shape.status.should.equal("not_a_result");
    shape.reason.should.be.a.String();
    const big = await call(h.publish, { method: "fel", result: "x".repeat(100001) });
    big.should.eql({ status: "too_large", limitBytes: 100000 });
    (await call(h.publish, {})).status.should.equal("invalid_method");
    (await call(h.publish, null)).status.should.equal("invalid_method");
    fs.readdirSync(dir).should.eql([]);
  });

  it("does not store an unvalidated body even when the id looks fine", async function () {
    const h = make();
    await call(h.publish, { method: "fel", result: "[]", id: "fel-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    fs.readdirSync(dir).should.eql([]);
  });

  it("rate limits per IP, including across sockets from the same address", async function () {
    const lim = { perHour: 2, perDay: 30, bytesPerDay: 1e9, totalMaxBytes: 1e12 };
    const h1 = make({ limits: lim });
    (await call(h1.publish, { method: "fel", result: FEL })).status.should.equal("published");
    (await call(h1.publish, { method: "fel", result: FEL })).status.should.equal("published");
    const third = await call(h1.publish, { method: "fel", result: FEL });
    third.status.should.equal("rate_limited");
    third.retryAfterSeconds.should.be.above(0);
    // reconnecting (a new handler, same client IP) does not reset it
    const h2 = make({ limits: lim });
    (await call(h2.publish, { method: "fel", result: FEL })).status.should.equal("rate_limited");
    // a different address has its own budget
    const h3 = make({ limits: lim }, socket("198.51.100.9"));
    (await call(h3.publish, { method: "fel", result: FEL })).status.should.equal("published");
  });

  it("enforces the daily byte budget", async function () {
    const h = make({ limits: { perHour: 100, perDay: 100, bytesPerDay: FEL.length + 10, totalMaxBytes: 1e12 } });
    (await call(h.publish, { method: "fel", result: FEL })).status.should.equal("published");
    (await call(h.publish, { method: "fel", result: FEL })).status.should.equal("rate_limited");
  });

  it("returns quota_exceeded when the total cap would be passed", async function () {
    const h = make({ limits: { perHour: 100, perDay: 100, bytesPerDay: 1e12, totalMaxBytes: 1000 } });
    (await call(h.publish, { method: "fel", result: FEL })).status.should.equal("quota_exceeded");
    fs.readdirSync(dir).should.eql([]);
  });

  it("allows one publish in flight per socket", async function () {
    const h = make();
    const first = call(h.publish, { method: "fel", result: FEL });
    const second = await call(h.publish, { method: "fel", result: FEL });
    second.status.should.equal("rate_limited");
    (await first).status.should.equal("published");
    (await call(h.publish, { method: "fel", result: FEL })).status.should.equal("published");
  });

  it("reports error when the store directory is unusable", async function () {
    const h = make({ store: { dir: "relative" } });
    (await call(h.publish, { method: "fel", result: FEL })).should.eql({ status: "error" });
  });

  it("ignores a callback that is not a function", function () {
    const h = make();
    h.publish({ method: "fel", result: FEL });
    h.unpublish({}, undefined);
  });

  describe("unpublish", function () {
    it("deletes with the token and frees the quota; rejects others", async function () {
      const h = make();
      const ack = await call(h.publish, { method: "fel", result: FEL });
      (await call(h.unpublish, { id: ack.id, deleteToken: "bad" })).status.should.equal("forbidden");
      (await call(h.unpublish, { id: "../etc", deleteToken: ack.deleteToken })).status.should.equal("not_found");
      (await call(h.unpublish, { id: ack.id, deleteToken: ack.deleteToken })).status.should.equal("deleted");
      Number(client.data.get(limits.TOTAL_KEY)).should.equal(0);
      const out = await resultStore.getResult(ack.id, { client: client, published: { dir: dir } });
      out.status.should.equal("not_found");
    });

    it("is rate limited per IP", async function () {
      const h = make();
      let last;
      for (let i = 0; i < 21; i++) last = await call(h.unpublish, { id: "fel-x", deleteToken: "t" });
      last.status.should.equal("rate_limited");
    });
  });
});

describe("publish limits: client IP", function () {
  it("uses the peer address when it is not a trusted proxy, ignoring X-Forwarded-For", function () {
    limits.clientIp(socket("203.0.113.5", "1.2.3.4")).should.equal("203.0.113.5");
  });
  it("uses the right-most untrusted X-Forwarded-For hop behind a trusted proxy", function () {
    limits.clientIp(socket("127.0.0.1", "9.9.9.9, 198.51.100.7")).should.equal("198.51.100.7");
    limits.clientIp(socket("::ffff:127.0.0.1", "198.51.100.7, 127.0.0.1")).should.equal("198.51.100.7");
    limits.clientIp(socket("127.0.0.1")).should.equal("127.0.0.1");
  });
});

describe("result:get per-IP limiting", function () {
  it("survives a reconnect (new handler, same address)", async function () {
    const c = fakeRedis();
    const get = async function () { return { status: "not_found" }; };
    const mk = function () { return resultStore.createResultGetHandler({ socket: socket(), client: c, limit: 2, getResult: get }); };
    const a = mk();
    (await call(a, { jobId: "x" })).status.should.equal("not_found");
    (await call(a, { jobId: "x" })).status.should.equal("not_found");
    (await call(mk(), { jobId: "x" })).status.should.equal("rate_limited");
  });
});
