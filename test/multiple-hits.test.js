/**
 * Multiple-hit options (FEL, MEME, BUSTED, aBSREL). HyPhy accepts only fixed
 * values; a submission with anything else (a frontend offered "Triple") used
 * to be queued and then fail inside HyPhy. It is now refused before
 * submission on the socket path (factory validate hook) and the MCP/REST path
 * (validateAnalysisParams). Uses the CI redis from config.json.
 */
const should = require("should");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events").EventEmitter;
const mh = require("../lib/multiple-hits");
const validation = require("../lib/mcp/validation");
const redisClient = require("../lib/redis-client");
const hyphyJob = require("../app/hyphyjob.js").hyphyJob;

const ALIGNMENT = ">A\nATG\n>B\nATG\n>C\nATG\n";
const TREE = "((A,B),C);";

describe("multiple-hit options", function () {
  describe("normalisation", function () {
    it("accepts exactly HyPhy's values, ignoring case and whitespace", function () {
      mh.MULTIPLE_HITS_OPTIONS.should.eql(["None", "Double", "Double+Triple"]);
      mh.SITE_MULTIHIT_OPTIONS.should.eql(["Estimate", "Global"]);
      mh.normalizeMultipleHits(" double+triple ").should.eql({
        value: "Double+Triple",
      });
      mh.normalizeSiteMultihit("GLOBAL").should.eql({ value: "Global" });
    });

    it("treats a missing value as the default", function () {
      [undefined, null, ""].forEach(function (v) {
        mh.normalizeMultipleHits(v).should.eql({ value: "None" });
        mh.normalizeSiteMultihit(v).should.eql({ value: "Estimate" });
      });
    });

    it("rejects anything else, naming the valid options", function () {
      ["Triple", "Double Triple", 3].forEach(function (bad) {
        mh.normalizeMultipleHits(bad).error.should.match(
          /"None", "Double", "Double\+Triple"/
        );
      });
      mh.normalizeSiteMultihit("None").error.should.match(
        /"Estimate", "Global" \(got "None"\)/
      );
    });

    it("refuses a bad site_multihit only when multiple hits are on", function () {
      const off = { multiple_hits: "none", site_multihit: "None" };
      should(
        mh.checkMultihitFields(off, "FEL", {
          multipleHits: "multiple_hits",
          siteMultihit: "site_multihit",
        })
      ).be.null();
      off.should.eql({ multiple_hits: "None", site_multihit: "Estimate" });

      const on = { multiple_hits: "Double", site_multihit: "None" };
      mh.checkMultihitFields(on, "FEL", {
        multipleHits: "multiple_hits",
        siteMultihit: "site_multihit",
      }).should.match(/^FEL: site_multihit must be one of/);
    });
  });

  describe("MCP/REST validation", function () {
    [
      ["meme", "MEME"],
      ["fel", "FEL"],
      ["absrel", "aBSREL"],
      ["busted", "BUSTED"],
    ].forEach(function (m) {
      it(
        m[1] + " refuses multiple_hits Triple and accepts the valid values",
        function () {
          const bad = validation.validateAnalysisParams(m[0], TREE, {
            multiple_hits: "Triple",
          });
          bad.valid.should.be.false();
          bad.errors
            .join(" ")
            .should.match(
              new RegExp(
                "^" +
                  m[1].replace("+", "\\+") +
                  ": multiple_hits must be one of"
              )
            );
          ["None", "Double", "Double+Triple", undefined].forEach(function (v) {
            validation
              .validateAnalysisParams(m[0], TREE, { multiple_hits: v })
              .errors.filter((e) => /multiple_hits|site_multihit/.test(e))
              .should.be.empty();
          });
        }
      );
    });

    it("BUSTED checks multihit, which the descriptor prefers over multiple_hits", function () {
      validation
        .validateAnalysisParams("busted", TREE, {
          multihit: "Triple",
          multiple_hits: "None",
        })
        .valid.should.be.false();
      validation
        .validateAnalysisParams("busted", TREE, { multihit: "Default" })
        .errors.filter((e) => /multiple_hits/.test(e))
        .should.be.empty();
    });

    it("MEME and FEL refuse site_multihit None when multiple hits are on", function () {
      ["meme", "fel"].forEach(function (type) {
        validation
          .validateAnalysisParams(type, TREE, {
            multiple_hits: "Double",
            site_multihit: "None",
          })
          .valid.should.be.false();
      });
    });
  });

  describe("socket path (analysis factory)", function () {
    this.timeout(5000);
    let savedInit, initCalls;
    before(function () {
      savedInit = hyphyJob.prototype.init;
      hyphyJob.prototype.init = function () {
        initCalls.push(this);
      };
    });
    after(function () {
      hyphyJob.prototype.init = savedInit;
    });
    beforeEach(function () {
      initCalls = [];
    });

    function params(id, analysis) {
      return {
        analysis: Object.assign(
          { _id: id, msa: [{ usertree: TREE }], tagged_nwk_tree: TREE },
          analysis
        ),
        msa: [{ _id: "m", gencodeid: 0, nj: TREE, usertree: TREE }],
      };
    }

    function cleanOutputs(method, id) {
      const out = path.join(__dirname, "../app", method, "output");
      if (!fs.existsSync(out)) return;
      fs.readdirSync(out)
        .filter((f) => f.startsWith(id))
        .forEach((f) => fs.rmSync(path.join(out, f)));
    }

    const CASES = [
      [
        "meme",
        "MEME",
        "../app/meme/meme.js",
        "meme",
        { multiple_hits: "Triple" },
        /MEME: multiple_hits must be one of .*\(got "Triple"\)/,
      ],
      [
        "fel",
        "FEL",
        "../app/fel/fel.js",
        "fel",
        { multiple_hits: "Double", site_multihit: "None" },
        /FEL: site_multihit must be one of/,
      ],
      [
        "absrel",
        "aBSREL",
        "../app/absrel/absrel.js",
        "absrel",
        { multiple_hits: "Triple" },
        /aBSREL: multiple_hits must be one of/,
      ],
      [
        "busted",
        "BUSTED",
        "../app/busted/busted.js",
        "busted",
        { multihit: "Triple" },
        /BUSTED: multiple_hits must be one of/,
      ],
    ];

    CASES.forEach(function (c) {
      it(
        c[1] +
          ": refused before queueing, with the reason in error, message and details",
        async function () {
          const Ctor = require(c[2])[c[3]];
          const id = c[0] + "-mh-bad-" + process.pid;
          const socket = new EventEmitter();
          const packets = [];
          socket.on("script error", function (p) {
            packets.push(p);
          });
          new Ctor(socket, ALIGNMENT, params(id, c[4]));

          initCalls.length.should.equal(0);
          packets.length.should.equal(1);
          packets[0].id.should.equal(id);
          packets[0].error.should.match(c[5]);
          packets[0].message.should.equal(packets[0].error);
          packets[0].details.should.equal(packets[0].error);

          await redisClient.ready;
          await new Promise((r) => setTimeout(r, 100));
          (await redisClient.client.hGet(id, "status")).should.equal("error");
          JSON.parse(
            await redisClient.client.hGet(id, "error")
          ).message.should.match(c[5]);
          (await redisClient.client.ttl(id)).should.be.above(0);
          await redisClient.client.del(id);
          cleanOutputs(c[0], id);
        }
      );
    });

    it("MEME: a valid value is queued in HyPhy's spelling", function () {
      const Ctor = require("../app/meme/meme.js").meme;
      const id = "meme-mh-ok-" + process.pid;
      new Ctor(
        new EventEmitter(),
        ALIGNMENT,
        params(id, { multiple_hits: "double+triple", site_multihit: "global" })
      );
      initCalls.length.should.equal(1);
      const exported = initCalls[0].qsub_params.join(" ");
      exported.should.match(/multiple_hits=Double\+Triple/);
      exported.should.match(/site_multihit=Global/);
      cleanOutputs("meme", id);
    });
  });
});
