/**
 * app/axomeme/axomeme.sh must find a node binary on the compute node or fail
 * with a message that says so. It used to fall back to /usr/local/bin/node,
 * which does not exist on every cluster's compute nodes, and the job died with
 * a bare "No such file or directory".
 */
const should = require("should");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "../../app/axomeme/axomeme.sh");

function runWrapper(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "axomeme-node-"));
  // PATH holds only the tools the wrapper uses besides node.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  ["hostname", "cat"].forEach(function (tool) {
    const found = spawnSync("bash", ["-c", "command -v " + tool], { encoding: "utf8" }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  });
  const files = { sfn: path.join(dir, "status"), pfn: path.join(dir, "progress"), fn: path.join(dir, "aln") };
  const r = spawnSync("/bin/bash", [SCRIPT], {
    encoding: "utf8",
    env: Object.assign({ PATH: bin, cwd: dir, sfn: files.sfn, pfn: files.pfn, fn: files.fn, tree_fn: files.fn + ".tre" }, env)
  });
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : null);
  const out = { status: r.status, stderr: r.stderr, statusFile: read(files.sfn), progress: read(files.pfn), dir: dir };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

describe("axomeme.sh node binary", function () {
  before(function () {
    // The wrapper prepends /usr/local/bin to PATH; a node there would be found.
    if (fs.existsSync("/usr/local/bin/node")) this.skip();
  });

  it("fails clearly when no node is available", function () {
    const r = runWrapper({});
    r.status.should.equal(1);
    r.statusFile.should.equal("Error");
    r.progress.should.match(/AxoMEME could not start: no node binary on compute node/);
    r.stderr.should.match(/AXOMEME_NODE_BIN/);
  });

  it("uses AXOMEME_NODE_BIN when it is executable", function () {
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "axomeme-fakenode-"));
    const fake = path.join(fakeDir, "node");
    fs.writeFileSync(fake, "#!/bin/bash\necho fake-node-ran\n");
    fs.chmodSync(fake, 0o755);
    const r = runWrapper({ AXOMEME_NODE_BIN: fake });
    fs.rmSync(fakeDir, { recursive: true, force: true });
    r.status.should.equal(0);
    r.statusFile.should.equal("Completed");
    r.progress.should.equal("fake-node-ran");
  });

  it("falls back to PATH when AXOMEME_NODE_BIN is not executable", function () {
    const r = runWrapper({ AXOMEME_NODE_BIN: "/nonexistent/node" });
    r.status.should.equal(1);
    r.stderr.should.match(/AXOMEME_NODE_BIN='\/nonexistent\/node' is not executable/);
    r.progress.should.match(/no node binary/);
  });
});
