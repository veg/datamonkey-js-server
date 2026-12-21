/**
 * Source-derived scheduler flags (lib/submission-source.js): every job gets a
 * source comment, and under SLURM a source listed in slurm_qos_by_source also
 * gets that QOS, which is how REST API jobs are kept apart from web jobs.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { injectSubmissionSource, qosFor } = require("../lib/submission-source");
const jobService = require("../lib/mcp/job-service");

const BASE = ["--ntasks=32", "--partition=datamonkey", "fel.sh"];
const CFG = { slurm_qos_by_source: { api: "dm-api" } };

describe("submission source scheduler flags", function () {
  it("adds only the comment when no QOS is mapped", function () {
    assert.deepStrictEqual(
      injectSubmissionSource(BASE, "web", "slurm", {}),
      ["--comment=source=web"].concat(BASE)
    );
    assert.deepStrictEqual(
      injectSubmissionSource(BASE, "web", "slurm", CFG),
      ["--comment=source=web"].concat(BASE)
    );
    assert.deepStrictEqual(
      injectSubmissionSource(BASE, "api", "slurm"),
      ["--comment=source=api"].concat(BASE)
    );
  });

  it("adds the mapped QOS for that source under SLURM", function () {
    assert.deepStrictEqual(
      injectSubmissionSource(BASE, "api", "slurm", CFG),
      ["--comment=source=api", "--qos=dm-api"].concat(BASE)
    );
  });

  it("never adds a QOS under qsub or local", function () {
    assert.deepStrictEqual(
      injectSubmissionSource(BASE, "api", "qsub", CFG),
      ["-W", "comment=source=api"].concat(BASE)
    );
    assert.strictEqual(injectSubmissionSource(BASE, "api", "local", CFG), BASE);
  });

  it("ignores malformed QOS settings", function () {
    assert.strictEqual(qosFor("api", { slurm_qos_by_source: { api: "a b" } }), null);
    assert.strictEqual(qosFor("api", { slurm_qos_by_source: { api: "x --wrap=id" } }), null);
    assert.strictEqual(qosFor("api", { slurm_qos_by_source: { api: 7 } }), null);
    assert.strictEqual(qosFor("api", { slurm_qos_by_source: ["dm-api"] }), null);
    assert.strictEqual(qosFor("api", { slurm_qos_by_source: "dm-api" }), null);
    assert.strictEqual(qosFor("toString", { slurm_qos_by_source: {} }), null);
  });

  it("passes the caller's source through submitJob to the spawner", function () {
    const seen = [];
    const spawn = function (type, alignment, tree, params, source) {
      seen.push(source);
      return "job-1";
    };
    const args = { analysis_type: "fel", alignment: ">a\nATGAAA\n>b\nATGAAG\n>c\nATGAAA\n", params: {} };
    const viaApi = jobService.submitJob(args, spawn, "api");
    const viaMcp = jobService.submitJob(args, spawn);
    assert.strictEqual(viaApi.ok, true, JSON.stringify(viaApi.body));
    assert.strictEqual(viaMcp.ok, true, JSON.stringify(viaMcp.body));
    assert.deepStrictEqual(seen, ["api", undefined]);
  });

  it("the REST API submits as source \"api\" and MCP stays the default", function () {
    const rest = fs.readFileSync(path.join(__dirname, "../lib/rest-api/index.js"), "utf8");
    assert.ok(/jobService\.submitJob\(built\.args, opts\.spawn, "api"\)/.test(rest));
    const spawn = fs.readFileSync(path.join(__dirname, "../lib/mcp/spawn-helpers.js"), "utf8");
    assert.ok(/const submissionSource = source \|\| "mcp";/.test(spawn));
    assert.ok(!/submission_source: "mcp"/.test(spawn));
  });
});
