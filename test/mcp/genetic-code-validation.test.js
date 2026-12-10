/**
 * MCP pre-flight validation under a genetic code, and NEXUS input.
 *
 * Fixtures: res/mtdna-8seq-600nt.fasta is 8 carnivore mitochondrial sequences from HyPhy's own
 * test data (600 columns, 200 codons) with TGA in frame 2-3 times per sequence: a stop under the
 * Universal code and tryptophan under Vertebrate-mtDNA. res/small.nex is the 5-taxon demo NEXUS.
 */
const chai = require("chai");
const expect = chai.expect;
const fs = require("fs");
const path = require("path");

const spawnHelpers = require("../../lib/mcp/spawn-helpers");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { registerTools } = require("../../lib/mcp/tools");
const validation = require("../../lib/mcp/validation");
const { resolveGeneticCode, STOP_CODONS_BY_NAME } = require("../../lib/mcp/genetic-codes");
const code = require("../../app/code").code;

const MT = fs.readFileSync(path.join(__dirname, "res/mtdna-8seq-600nt.fasta"), "utf8");
const SMALL_NEX = fs.readFileSync(path.join(__dirname, "res/small.nex"), "utf8");
const TREE = "((a:0.1,b:0.1):0.1,c:0.1);";

async function callTool(server, name, args) {
  return server._registeredTools[name].handler(args || {});
}

describe("genetic-codes table", function () {
  it("has one stop set per row of app/code.js, in the same order", function () {
    Object.keys(STOP_CODONS_BY_NAME).forEach(function (name, i) {
      expect(code[String(i + 1)], "row " + i).to.equal(name);
    });
  });

  it("resolves by id, by name and by default", function () {
    expect(resolveGeneticCode({}).name).to.equal("Universal");
    expect(resolveGeneticCode({ gencodeid: 1 }).name).to.equal("Vertebrate-mtDNA");
    expect(resolveGeneticCode({ genetic_code: "Vertebrate mtDNA" }).id).to.equal(1);
    expect(resolveGeneticCode({ gencodeid: 99 }).error).to.be.a("string");
    expect(resolveGeneticCode({ genetic_code: "Klingon" }).error).to.be.a("string");
  });
});

describe("validateAlignment uses the job's genetic code", function () {
  it("warns about in-frame TGA under the Universal code", function () {
    var r = validation.validateAlignment(MT);
    expect(r.valid).to.be.true;
    expect(r.warnings.join("\n")).to.include("internal stop codon TGA");
    expect(r.warnings.join("\n")).to.include("Universal");
  });

  it("raises no stop-codon warning for the same file under Vertebrate-mtDNA, by name or id", function () {
    [{ genetic_code: "Vertebrate-mtDNA" }, { gencodeid: 1 }].forEach(function (params) {
      var r = validation.validateAlignment(MT, params);
      expect(r.valid).to.be.true;
      expect(r.warnings, JSON.stringify(params)).to.deep.equal([]);
    });
  });

  it("checks the code's own stops: AGA is a stop under Vertebrate-mtDNA but not Universal", function () {
    var seqs = [{ name: "s", seq: "ATGAGAATG" }];
    expect(validation.checkStopCodons(seqs).warnings).to.have.lengthOf(0);
    var mito = validation.checkStopCodons(seqs, resolveGeneticCode({ gencodeid: 1 }));
    expect(mito.warnings[0]).to.include("AGA");
  });

  it("rejects an unknown genetic code instead of falling back to Universal", function () {
    var r = validation.validateAlignment(MT, { gencodeid: 99 });
    expect(r.valid).to.be.false;
    expect(r.errors[0]).to.include("Unknown gencodeid");
  });
});

describe("NEXUS input", function () {
  it("parseFasta reads a NEXUS MATRIX block", function () {
    var seqs = validation.parseFasta(SMALL_NEX);
    expect(seqs.map(function (s) { return s.name; })).to.deep.equal(["Seq1", "Seq2", "Seq3", "Seq4", "Seq5"]);
    expect(seqs[0].seq).to.equal("ATGCCATACTGGCTGCATGCATATAGCGCA");
  });

  it("joins an interleaved matrix, ignores comments and reads quoted names", function () {
    var nex = "#NEXUS\nBegin data;\nDimensions ntax=2 nchar=12;\nFormat datatype=dna gap=-;\nMatrix\n" +
      "[first block]\n'Taxon one' ATGATG\nB ATGCTG\n\n'Taxon one' AT-ATG\nB ATGCTG\n;\nEnd;\n";
    var seqs = validation.parseFasta(nex);
    expect(seqs).to.have.lengthOf(2);
    expect(seqs[0].name).to.equal("Taxon one");
    expect(seqs[0].seq).to.equal("ATGATGATATG");
    expect(seqs[1].seq).to.equal("ATGCTGATGCTG");
  });

  it("validateAlignment accepts NEXUS", function () {
    var r = validation.validateAlignment(SMALL_NEX);
    expect(r.valid, r.errors.join(";")).to.be.true;
    expect(r.sequence_count).to.equal(5);
    expect(r.alignment_length).to.equal(30);
  });

  it("rejects malformed NEXUS instead of passing it to the job", function () {
    var head = "#NEXUS\nBEGIN DATA;\n";
    var bad = {
      "protein data type": head + "FORMAT DATATYPE=PROTEIN;\nMATRIX\na MKV\nb MKV\n;\nEND;",
      "unequal lengths": head + "MATRIX\na ATGAAATAG\nb ATGAAA\n;\nEND;",
      "unquoted name with a space": head + "MATRIX\nHomo sapiens ATGAAATAG\nPan ATGAAATAG\n;\nEND;",
      "non-nucleotide characters": head + "MATRIX\na ATGxxTAG\nb ATGAAATAG\n;\nEND;",
      "unterminated matrix": head + "MATRIX\na ATGAAATAG\nb ATGAAATAG\nEND;"
    };
    Object.keys(bad).forEach(function (k) {
      expect(validation.validateAlignment(bad[k]).valid, k).to.be.false;
    });
  });

  it("applies the genetic code to NEXUS input too", function () {
    var lines = MT.split("\n");
    var nex = "#NEXUS\nBEGIN DATA;\nDIMENSIONS NTAX=8 NCHAR=600;\nFORMAT DATATYPE=DNA GAP=- MISSING=?;\nMATRIX\n";
    var name = null;
    lines.forEach(function (l) {
      if (l.charAt(0) === ">") name = l.slice(1).trim().replace(/\s+/g, "_");
      else if (l.trim()) nex += name + " " + l.trim() + "\n";
    });
    nex += ";\nEND;\n";
    expect(validation.validateAlignment(nex).warnings.join("\n")).to.include("TGA");
    expect(validation.validateAlignment(nex, { gencodeid: 1 }).warnings).to.deep.equal([]);
  });
});

describe("MCP tools with a mitochondrial alignment", function () {
  var server, original, spawned;

  before(function () {
    server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
    original = spawnHelpers.spawnAnalysis;
    spawnHelpers.spawnAnalysis = function (type, aln, tree, params) {
      spawned.push({ type: type, params: params });
      return "deadbeef9999";
    };
    registerTools(server, { hGetAll: function () { return Promise.resolve({}); } });
  });
  after(function () { spawnHelpers.spawnAnalysis = original; });
  beforeEach(function () { spawned = []; });

  it("validate_alignment reports the TGA under Universal and not under Vertebrate-mtDNA", async function () {
    var u = JSON.parse((await callTool(server, "validate_alignment", { alignment: MT })).content[0].text);
    expect(u.warnings.join("\n")).to.include("TGA");
    var m = JSON.parse((await callTool(server, "validate_alignment", {
      alignment: MT, params: { genetic_code: "Vertebrate-mtDNA" }
    })).content[0].text);
    expect(m.valid).to.be.true;
    expect(m.warnings).to.deep.equal([]);
  });

  it("spawn_analysis accepts NEXUS, as its description advertises", async function () {
    var r = await callTool(server, "spawn_analysis", { analysis_type: "fel", alignment: SMALL_NEX });
    expect(r.isError, r.content[0].text).to.not.be.true;
    expect(spawned).to.have.lengthOf(1);
  });

  it("spawn_analysis refuses axomeme with a non-Universal code, before spawning", async function () {
    var r = await callTool(server, "spawn_analysis", {
      analysis_type: "axomeme", alignment: MT, tree: TREE, params: { genetic_code: "Vertebrate-mtDNA" }
    });
    expect(r.isError).to.be.true;
    expect(r.content[0].text).to.match(/only supports the Universal genetic code/);
    expect(spawned).to.have.lengthOf(0);
  });

  it("spawn_analysis still accepts axomeme with the Universal code named explicitly", async function () {
    var r = await callTool(server, "spawn_analysis", {
      analysis_type: "axomeme", alignment: MT, tree: TREE, params: { genetic_code: "Universal" }
    });
    expect(r.isError, r.content[0].text).to.not.be.true;
    expect(spawned).to.have.lengthOf(1);
  });

  it("axomeme_scan refuses a non-Universal genetic_code before any model work", async function () {
    var r = await callTool(server, "axomeme_scan", {
      alignment: MT, tree: TREE, genetic_code: "Vertebrate-mtDNA"
    });
    expect(r.isError).to.be.true;
    var body = JSON.parse(r.content[0].text);
    expect(body.error).to.match(/only supports the Universal genetic code/);
    expect(body.hint).to.include("meme");
  });
});

describe("spawnAnalysis genetic code", function () {
  var original;
  var seen;
  before(function () {
    original = spawnHelpers.analysisMap.fel;
    spawnHelpers.analysisMap.fel = function (socket, aln, params) { seen = params; };
  });
  after(function () { spawnHelpers.analysisMap.fel = original; });

  it("turns a genetic_code name into the msa gencodeid the job descriptors read", function () {
    spawnHelpers.spawnAnalysis("fel", MT, TREE, { genetic_code: "Vertebrate-mtDNA" });
    expect(seen.msa[0].gencodeid).to.equal(1);
    expect(code[String(seen.msa[0].gencodeid + 1)]).to.equal("Vertebrate-mtDNA");
  });

  it("keeps Universal when no code is given", function () {
    spawnHelpers.spawnAnalysis("fel", MT, TREE, {});
    expect(seen.msa[0].gencodeid).to.equal(0);
  });
});
