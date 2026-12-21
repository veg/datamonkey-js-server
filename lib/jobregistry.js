// Central registry of live jobs so a single process-level "cancelJob"
// listener can broadcast-cancel all active jobs without leaking one
// listener per job (see GH #400).

// Wrap a function so it runs at most once (native replacement for _.once).
function once(fn) {
  let called = false;
  let result;
  return function () {
    if (!called) {
      called = true;
      result = fn.apply(this, arguments);
    }
    return result;
  };
}

const activeJobs = new Map(); // id -> job instance

function register(job) {
  if (job && job.id) activeJobs.set(job.id, job);
}

function unregister(id) {
  if (id) activeJobs.delete(id);
}

function has(id) {
  return !!id && activeJobs.has(id);
}

function cancelAll() {
  activeJobs.forEach(function(job) {
    // Bind once per job so repeated cancelJob events cancel at most once.
    job.cancel_broadcast_once =
      job.cancel_broadcast_once || once(job.cancel.bind(job));
    job.cancel_broadcast_once();
  });
}

// Install the SINGLE permanent listener exactly once (module is cached by Node).
process.on("cancelJob", cancelAll);

module.exports = { register: register, unregister: unregister, has: has, cancelAll: cancelAll };
