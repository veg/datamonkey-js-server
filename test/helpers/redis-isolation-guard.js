// Loaded before every mocha run (.mocharc.json "require"). The suites write
// and delete job hashes, scheduler-id hashes and active_jobs entries, so they
// must never run against a production redis. config.json.tpl points at the
// production instance, so a checkout configured from it would otherwise do
// exactly that. Refuse to start unless config.json names an isolated redis.
var path = require("path");

var PRODUCTION_PORTS = [6379, 6380, 6381];

function check(config) {
  var port = Number(config.redis_port);
  var host = String(config.redis_host || "");
  if (PRODUCTION_PORTS.indexOf(port) !== -1) {
    return "redis_port " + port + " is a production redis port";
  }
  if (["127.0.0.1", "localhost", "::1"].indexOf(host) === -1) {
    return "redis_host '" + host + "' is not local";
  }
  return null;
}

var config;
try {
  config = require(path.join(__dirname, "../../config.json"));
} catch (e) {
  throw new Error("tests need a config.json that points at an isolated redis (" + e.message + ")");
}
var problem = check(config);
if (problem && process.env.DM_TEST_ALLOW_REDIS !== config.redis_host + ":" + config.redis_port) {
  throw new Error(
    "Refusing to run the tests: config.json " + problem + ". Point redis_host/redis_port at an " +
      "isolated instance (e.g. 127.0.0.1:6390). To override for a deliberate run, set " +
      "DM_TEST_ALLOW_REDIS=<host>:<port> to exactly that host and port."
  );
}

module.exports = { check: check, PRODUCTION_PORTS: PRODUCTION_PORTS };
