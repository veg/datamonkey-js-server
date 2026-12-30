/**
 * MEME multiple_hits: HyPhy accepts only None, Double and Double+Triple. A
 * submission with any other value (a frontend offered "Triple") used to be
 * queued and then fail inside HyPhy. It is now refused before submission, on
 * the socket path (factory validate hook) and the MCP/REST path
 * (validateAnalysisParams). Uses the CI redis from config.json.
 */
const should = require("should");
const EventEmitter = require("events").EventEmitter;
const { normalizeMultipleHits, MULTIPLE_HITS_OPTIONS } = require("../lib/multiple-hits");
const validation = require("../lib/mcp/validation");
const redisClient = require("../lib/redis-client");
const hyphyJob = require("../app/hyphyjob.js").hyphyJob;
const fs = require("fs");
const path = require("path");
const meme = require("../app/meme/meme.js").meme;

describe("MEME multiple_hits", function () {
  describe("normalizeMultipleHits", function () {
    it("accepts exactly the HyPhy options, ignoring case and whitespace", function () {
      MULTIPLE_HITS_OPTIONS.should.eql(["None", "Double", "Double+Triple"]);
      normalizeMultipleHits("Double").should.eql({ value: "Double" });
      normalizeMultipleHits(" double+triple ").should.eql({ value: "Double+Triple" });
      normalizeMultipleHits("NONE").should.eql({ value: "None" });
    });

    it("treats a missing value as the default", function () {
      normalizeMultipleHits(undefined).should.eql({ value: "None" });
      normalizeMultipleHits(null).should.eql({ value: "None" });
      normalizeMultipleHits("").should.eql({ value: "None" });
    });

    it("rejects anything else, naming the valid options", function () {
      ["Triple", "Double Triple", "yes", 3].forEach(function (bad) {
        const r = normalizeMultipleHits(bad);
        should.not.exist(r.value);
        r.error.should.match(/"None", "Double", "Double\+Triple"/);
      });
    });
  });

  describe("MCP/REST validation", function () {
    it("refuses MEME with multiple_hits Triple", function () {
      const r = validation.validateAnalysisParams("meme", "((A,B),C);", { multiple_hits: "Triple" });
      r.valid.should.be.false();
      r.errors.join(" ").should.match(/MEME: multiple_hits must be one of/);
    });

    it("accepts the valid values and an omitted one", function () {
      ["None", "Double", "Double+Triple", undefined].forEach(function (v) {
        validation.validateAnalysisParams("meme", "((A,B),C);", { multiple_hits: v }).valid.should.be.true();
      });
    });
  });

  describe("socket path (analysis factory)", function () {
    this.timeout(5000);
    let savedInit, initCalls;
    before(function () {
      savedInit = hyphyJob.prototype.init;
      hyphyJob.prototype.init = function () { initCalls.push(this); };
    });
    after(function () { hyphyJob.prototype.init = savedInit; });
    beforeEach(function () { initCalls = []; });

    function params(id, multipleHits) {
      return {
        analysis: { _id: id, multiple_hits: multipleHits, msa: [{ usertree: "((A,B),C);" }] },
        msa: [{ _id: "m", gencodeid: 0, nj: "((A,B),C);" }]
      };
    }

    it("refuses Triple before queueing: script error, error hash with a TTL", async function () {
      const id = "meme-mh-bad-" + process.pid;
      const socket = new EventEmitter();
      const errors = [];
      socket.on("script error", function (p) { errors.push(p); });
      new meme(socket, ">A\nATG\n>B\nATG\n>C\nATG\n", params(id, "Triple"));

      initCalls.length.should.equal(0);
      errors.length.should.equal(1);
      errors[0].id.should.equal(id);
      errors[0].error.should.match(/MEME: multiple_hits must be one of .*\(got "Triple"\)/);

      await redisClient.ready;
      await new Promise((r) => setTimeout(r, 100));
      (await redisClient.client.hGet(id, "status")).should.equal("error");
      const ttl = await redisClient.client.ttl(id);
      ttl.should.be.above(0);
      await redisClient.client.del(id);
    });

    it("queues a valid value, normalised to HyPhy's spelling", function () {
      const id = "meme-mh-ok-" + process.pid;
      new meme(new EventEmitter(), ">A\nATG\n>B\nATG\n>C\nATG\n", params(id, "double+triple"));
      initCalls.length.should.equal(1);
      initCalls[0].multiple_hits.should.equal("Double+Triple");
      initCalls[0].qsub_params.join(" ").should.match(/multiple_hits=Double\+Triple/);
      const out = path.join(__dirname, "../app/meme/output");
      fs.readdirSync(out).filter((f) => f.startsWith(id)).forEach((f) => fs.rmSync(path.join(out, f)));
    });
  });
});
