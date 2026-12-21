/**
 * lib/published-validate.js against real HyPhy results (hyphy-vision CD2 and
 * related outputs in test/published/res) plus mutated copies for rejections.
 */
const fs = require("fs");
const path = require("path");
const should = require("should");
const { validate, DEFAULT_MAX_BYTES } = require("../lib/published-validate");

const RES = path.join(__dirname, "published/res");
const read = function (n) { return fs.readFileSync(path.join(RES, n), "utf8"); };
const CASES = [
  ["fel", "CD2.FEL.json"],
  ["meme", "CD2.MEME.json"],
  ["slac", "CD2.SLAC.json"],
  ["absrel", "CD2.ABSREL.json"],
  ["gard", "Flu.GARD.json"],
  ["multi-hit", "yokoyama.MULTIHIT.json"]
];

describe("published results: validation", function () {
  CASES.forEach(function (c) {
    it("accepts a real " + c[0] + " result", function () {
      const r = validate(c[0], read(c[1]));
      r.ok.should.equal(true);
      JSON.parse(r.json).should.eql(JSON.parse(read(c[1])));
    });
  });

  it("keeps markup in headers (no HTML is stripped)", function () {
    const r = validate("meme", read("CD2.MEME.json"));
    r.json.should.containEql("<sup>");
  });

  it("rejects an unknown or unpublishable method", function () {
    validate("hivtrace", read("CD2.FEL.json")).status.should.equal("invalid_method");
    validate("axomeme", read("CD2.FEL.json")).status.should.equal("invalid_method");
    validate("../fel", read("CD2.FEL.json")).status.should.equal("invalid_method");
    validate(undefined, read("CD2.FEL.json")).status.should.equal("invalid_method");
  });

  it("rejects a payload over the size limit before parsing it", function () {
    const big = '{"x":"' + "a".repeat(2000) + '"';   // also not valid JSON
    const r = validate("fel", big, { maxBytes: 1000 });
    r.status.should.equal("too_large");
    r.limitBytes.should.equal(1000);
    DEFAULT_MAX_BYTES.should.equal(16777216);
  });

  it("measures bytes, not characters", function () {
    validate("fel", '{"a":"' + "é".repeat(600) + '"}', { maxBytes: 1000 }).status.should.equal("too_large");
  });

  it("rejects invalid JSON and non-strings", function () {
    validate("fel", "{not json").status.should.equal("invalid_json");
    validate("fel", { a: 1 }).status.should.equal("invalid_json");
    validate("fel", undefined).status.should.equal("invalid_json");
  });

  it("rejects a top level that is not an object", function () {
    validate("fel", "[1,2]").status.should.equal("not_a_result");
    validate("fel", "42").status.should.equal("not_a_result");
    validate("fel", "null").status.should.equal("not_a_result");
  });

  it("rejects the wrong shape for the declared method", function () {
    // a real FEL document declared as something else
    validate("absrel", read("CD2.FEL.json")).status.should.equal("not_a_result");
    validate("multi-hit", read("CD2.FEL.json")).status.should.equal("not_a_result");
    // a real aBSREL document declared as FEL
    validate("fel", read("CD2.ABSREL.json")).status.should.equal("not_a_result");
    // right keys, wrong method named by analysis.info
    const r = validate("meme", read("CD2.FEL.json"));
    r.status.should.equal("not_a_result");
    r.reason.should.match(/analysis\.info/);
  });

  it("accepts both headers HyPhy has used for Contrast-FEL", function () {
    const doc = JSON.parse(read("CD2.FEL.json"));
    ["Contrast-FEL (Fixed Effects Likelihood) investigates", "FEL-contrast (Fixed Effects Likelihood) investigates"].forEach(function (info) {
      doc.analysis.info = info;
      validate("contrast-fel", JSON.stringify(doc)).ok.should.equal(true);
    });
    doc.analysis.info = "FEL (Fixed Effects Likelihood) estimates";
    validate("contrast-fel", JSON.stringify(doc)).reason.should.match(/analysis\.info/);
  });

  it("rejects a result missing analysis.info or input", function () {
    const doc = JSON.parse(read("CD2.FEL.json"));
    delete doc.analysis;
    validate("fel", JSON.stringify(doc)).reason.should.match(/analysis\.info/);
    const doc2 = JSON.parse(read("CD2.FEL.json"));
    delete doc2.input;
    validate("fel", JSON.stringify(doc2)).reason.should.match(/input/);
  });

  it("rejects over-deep nesting", function () {
    const doc = JSON.parse(read("CD2.FEL.json"));
    let deep = {};
    let cur = deep;
    for (let i = 0; i < 40; i++) { cur.n = {}; cur = cur.n; }
    doc.extra = deep;
    validate("fel", JSON.stringify(doc)).reason.should.match(/nesting/);
  });

  it("rejects forbidden keys", function () {
    ["__proto__", "constructor", "prototype"].forEach(function (k) {
      const txt = read("CD2.FEL.json").replace(/^\{/, '{"' + k + '":{"x":1},');
      const r = validate("fel", txt);
      r.status.should.equal("not_a_result");
      r.reason.should.match(/forbidden key/);
    });
  });

  it("rejects a string over 1 MiB", function () {
    const doc = JSON.parse(read("CD2.FEL.json"));
    doc.input.note = "a".repeat(1024 * 1024 + 1);
    validate("fel", JSON.stringify(doc)).reason.should.match(/string/);
  });

  it("copes with a very deep document without overflowing the stack", function () {
    const txt = '{"a":' + "[".repeat(50000) + "]".repeat(50000) + "}";
    const r = validate("fel", txt);
    r.ok.should.equal(false);
  });
});
