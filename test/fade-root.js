// FADE needs a rooted tree: fade.js passes --root only for an unrooted tree
// with a usable root_node, and rejects the job before submission otherwise.

var should = require("should"),
  fs = require("fs"),
  os = require("os"),
  path = require("path"),
  root = require("../app/fade/root.js");

var UNROOTED = "((A:0.1,B:0.2):0.01,(C:0.1,D:0.1):0.02,E:0.3);";
var ROOTED = "(((A:0.1,B:0.2):0.01,(C:0.1,D:0.1):0.02):0.01,E:0.3);";

describe("FADE root resolution", function() {
  describe("isRootedNewick", function() {
    it("treats a two-child root as rooted", function() {
      root.isRootedNewick(ROOTED).should.be.true();
      root.isRootedNewick("(A,B);").should.be.true();
    });

    it("treats a trifurcating root (an NJ tree) as unrooted", function() {
      root.isRootedNewick(UNROOTED).should.be.false();
    });

    it("ignores commas inside [comments] and {tags}", function() {
      root.isRootedNewick("((A[&a=1,b=2],B{x,y}),C);").should.be.true();
      root.isRootedNewick("(A[&a=1,b=2],B,C);").should.be.false();
    });

    it("returns false for an empty or malformed tree", function() {
      root.isRootedNewick("").should.be.false();
      root.isRootedNewick(null).should.be.false();
      root.isRootedNewick("((A,B)").should.be.false();
    });
  });

  describe("treeHasNode", function() {
    it("matches whole node names only", function() {
      var t = "((ESCHERICHIA_COLI:0.4,ECOLI_2:0.1),X,Node7);";
      root.treeHasNode(t, "ESCHERICHIA_COLI").should.be.true();
      root.treeHasNode(t, "ESCHERICHIA").should.be.false();
      root.treeHasNode(t, "ECOLI").should.be.false();
      root.treeHasNode(t, "Node7").should.be.true();
    });

    it("treats regex characters in the name literally", function() {
      root.treeHasNode("(A.B,AxB,C);", "A.B").should.be.true();
      root.treeHasNode("(AxB,C,D);", "A.B").should.be.false();
    });
  });

  describe("resolveRoot", function() {
    it("ignores root_node when the tree is already rooted", function() {
      root.resolveRoot(ROOTED, "A").should.eql({ root: "" });
      root.resolveRoot(ROOTED, "").should.eql({ root: "" });
    });

    it("passes a valid root_node through for an unrooted tree", function() {
      root.resolveRoot(UNROOTED, " E ").should.eql({ root: "E" });
    });

    it("rejects an unrooted tree with no root_node", function() {
      root.resolveRoot(UNROOTED, "").error.should.match(/FADE requires a rooted tree/);
      root.resolveRoot(UNROOTED, undefined).error.should.match(/FADE requires a rooted tree/);
    });

    it("rejects a root_node that is not in the tree", function() {
      root.resolveRoot(UNROOTED, "Z").error.should.match(/does not appear in the submitted tree/);
    });

    it("rejects characters that would break --export or the shell", function() {
      ["A,B", "A B", "A'B", 'A"B', "A;rm", "$(x)"].forEach(function(name) {
        root.resolveRoot(UNROOTED, name).error.should.match(/not allowed/);
      });
    });
  });
});

describe("fade.js root_node handling", function() {
  var fade = require("../app/fade/fade.js").fade;
  var outDir = path.join(__dirname, "../app/fade/output");

  function params(tree, rootNode) {
    var id = "fade-root-test-" + Math.random().toString(36).slice(2);
    return {
      msa: [{ nj: tree }],
      analysis: {
        _id: id,
        substitution_model: "1",
        posterior_estimation_method: "3",
        root_node: rootNode
      }
    };
  }

  function cleanup(id) {
    fs.readdirSync(outDir)
      .filter(function(f) { return f.indexOf(id) === 0; })
      .forEach(function(f) { fs.unlinkSync(path.join(outDir, f)); });
  }

  it("rejects an unrooted tree without root_node before submission", function() {
    var emitted = [];
    var socket = { emit: function(ev, data) { emitted.push([ev, data]); }, on: function() {} };
    var p = params(UNROOTED, "");
    var job = new fade(socket, null, p);
    emitted.length.should.equal(1);
    emitted[0][0].should.equal("script error");
    emitted[0][1].error.should.match(/FADE requires a rooted tree/);
    fs.readFileSync(job.status_fn, "utf8").should.equal("Error");
    should.not.exist(job.client_socket); // init() never ran
    cleanup(p.analysis._id);
  });

  it("exports root_node to the job for an unrooted tree with a valid root", function() {
    var p = params(UNROOTED, "E");
    var proto = fade.prototype.init;
    fade.prototype.init = function() {}; // do not submit
    try {
      var job = new fade({ emit: function() {}, on: function() {} }, null, p);
      job.root_node.should.equal("E");
      job.qsub_params.join(" ").should.match(/root_node=E(,|\s|$)/);
    } finally {
      fade.prototype.init = proto;
      cleanup(p.analysis._id);
    }
  });

  it("exports an empty root_node for a rooted tree", function() {
    var p = params(ROOTED, "A");
    var proto = fade.prototype.init;
    fade.prototype.init = function() {};
    try {
      var job = new fade({ emit: function() {}, on: function() {} }, null, p);
      job.root_node.should.equal("");
      job.qsub_params.join(" ").should.match(/root_node=(,|\s|$)/);
    } finally {
      fade.prototype.init = proto;
      cleanup(p.analysis._id);
    }
  });
});
