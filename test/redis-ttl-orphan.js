// Orphaned job hashes (#453 follow-up): a job hash recreated after its
// terminal TTL expired must get the terminal TTL again instead of living
// forever. Seen in production when a checkOnly poll marked a still-running job
// aborted (TTL set, job dropped from active_jobs) and the job's own status
// watcher kept writing after the hash expired.
// Runs against the live, ISOLATED redis in config.json (redis@3 callback API).
var should = require("should"),
  redis = require("redis"),
  config = require("../config.json"),
  redisTtl = require("../lib/redis-ttl.js"),
  hyphyJob = require("../app/hyphyjob.js").hyphyJob;

var client = redis.createClient({ host: config.redis_host, port: config.redis_port });

function ttl(id, cb) {
  client.ttl(id, function(err, t) {
    should.not.exist(err);
    cb(t);
  });
}

// Let the fire-and-forget hexists/expire pair run.
function settle(fn) {
  setTimeout(fn, 150);
}

describe("orphaned job hashes get the terminal TTL", function() {
  this.timeout(10000);
  var suffix = process.pid + "-" + Date.now();
  var keys = [];
  function key(name) {
    var k = "orphan-" + name + "-" + suffix;
    keys.push(k);
    return k;
  }

  after(function(done) {
    client.del(keys, function() {
      client.quit(function() {
        done();
      });
    });
  });

  describe("expireIfOrphaned", function() {
    it("sets the terminal TTL on a hash without params", function(done) {
      var id = key("bare");
      client.hset(id, "status update", "{}", function() {
        redisTtl.expireIfOrphaned(client, id, function(err, expired) {
          should.not.exist(err);
          expired.should.be.true();
          ttl(id, function(t) {
            t.should.be.within(1, redisTtl.TERMINAL_TTL_SECONDS);
            done();
          });
        });
      });
    });

    it("leaves an in-flight hash (with params) without a TTL", function(done) {
      var id = key("live");
      client.hset(id, "params", "{}", "status", "running", function() {
        redisTtl.expireIfOrphaned(client, id, function(err, expired) {
          should.not.exist(err);
          expired.should.be.false();
          ttl(id, function(t) {
            t.should.equal(-1);
            done();
          });
        });
      });
    });

    it("does not create a key that does not exist", function(done) {
      var id = key("absent");
      redisTtl.expireIfOrphaned(client, id, function(err, expired) {
        should.not.exist(err);
        expired.should.be.false();
        client.exists(id, function(e, n) {
          n.should.equal(0);
          done();
        });
      });
    });

    it("ignores an empty id", function(done) {
      redisTtl.expireIfOrphaned(client, "", function(err, expired) {
        should.not.exist(err);
        expired.should.be.false();
        done();
      });
    });
  });

  // The production sequence: terminal transition, hash expires, the still-
  // running job's watcher writes again.
  describe("hyphyJob in-flight writers", function() {
    function job(id) {
      var j = Object.create(hyphyJob.prototype);
      j.id = id;
      j.type = "gard";
      j.torque_id = "orphan-torque-" + suffix;
      keys.push(j.torque_id);
      j.submit_type = "slurm";
      j.push_job_once = function() {};
      j.output_dir = require("os").tmpdir();
      j.qsub_script_name = "gard.sh";
      j.params = { msa: [{ sites: 10, sequences: 3 }] };
      return j;
    }

    it("onStatusUpdate on an expired job hash leaves it with a TTL", function(done) {
      var id = key("status");
      job(id).onStatusUpdate({ status: "running" });
      settle(function() {
        ttl(id, function(t) {
          t.should.be.within(1, redisTtl.TERMINAL_TTL_SECONDS);
          done();
        });
      });
    });

    it("onJobMetadata on an expired job hash leaves it with a TTL", function(done) {
      var id = key("metadata");
      job(id).onJobMetadata({ status: "running", raw_status: "RUNNING" });
      settle(function() {
        ttl(id, function(t) {
          t.should.be.within(1, redisTtl.TERMINAL_TTL_SECONDS);
          done();
        });
      });
    });

    it("onJobCreated on an expired job leaves the job and scheduler-id hashes with a TTL", function(done) {
      var id = key("created");
      var torque = "orphan-torque-created-" + suffix;
      keys.push(torque);
      job(id).onJobCreated({ torque_id: torque, status: "running", scheduler: "slurm" });
      settle(function() {
        ttl(id, function(t) {
          t.should.be.within(1, redisTtl.TERMINAL_TTL_SECONDS);
          ttl(torque, function(tt) {
            tt.should.be.within(1, redisTtl.TERMINAL_TTL_SECONDS);
            done();
          });
        });
      });
    });

    it("onJobCreated for a live job leaves both hashes without a TTL", function(done) {
      var id = key("created-live");
      var torque = "orphan-torque-live-" + suffix;
      keys.push(torque);
      client.hset(id, "params", "{}", function() {
        job(id).onJobCreated({ torque_id: torque, status: "queued", scheduler: "slurm" });
        settle(function() {
          ttl(id, function(t) {
            t.should.equal(-1);
            ttl(torque, function(tt) {
              tt.should.equal(-1);
              done();
            });
          });
        });
      });
    });

    it("a checkOnly poll does not recreate an expired job hash with its params", function(done) {
      var id = key("checkonly");
      var j = job(id);
      j.params = { checkOnly: true, torque_id: "orphan-torque-poll-" + suffix };
      j.attachSocket = function() {};
      j.checkJob = function() {};
      j.init();
      settle(function() {
        client.exists(id, function(err, n) {
          should.not.exist(err);
          n.should.equal(0);
          done();
        });
      });
    });

    it("a live job's hash (params present) keeps no TTL through status updates", function(done) {
      var id = key("inflight");
      client.hset(id, "params", "{}", function() {
        var j = job(id);
        j.onStatusUpdate({ status: "running" });
        j.onJobMetadata({ status: "running" });
        settle(function() {
          ttl(id, function(t) {
            t.should.equal(-1);
            done();
          });
        });
      });
    });
  });
});
