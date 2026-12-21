// Minimal in-memory stand-in for the node-redis calls used by the publish code.
module.exports = function fakeRedis() {
  const data = new Map();
  const ttls = new Map();
  return {
    data: data,
    ttls: ttls,
    incr: async function (k) { return this.incrBy(k, 1); },
    incrBy: async function (k, n) {
      const v = Number(data.get(k) || 0) + n;
      data.set(k, String(v));
      return v;
    },
    decrBy: async function (k, n) { return this.incrBy(k, -n); },
    get: async function (k) { return data.has(k) ? data.get(k) : null; },
    set: async function (k, v) { data.set(k, String(v)); return "OK"; },
    expire: async function (k, s) { ttls.set(k, s); return 1; },
    ttl: async function (k) { return ttls.has(k) ? ttls.get(k) : data.has(k) ? -1 : -2; },
    exists: async function (k) { return data.has(k) ? 1 : 0; },
    hGetAll: async function () { return {}; }
  };
};
