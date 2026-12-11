#!/usr/bin/env node
/**
 * scripts/prune-published.js — delete expired published results and recompute
 * the `published:total_bytes` counter from what remains on disk.
 *
 *   node scripts/prune-published.js [--dry-run]
 *
 * Ops schedules this (for example daily from cron). Expired records already
 * read as not_found; this reclaims the disk and corrects counter drift.
 */
const fs = require("fs");
const path = require("path");

async function prune(dir, now, dryRun) {
  let total = 0;
  let removed = 0;
  let names = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch (e) {
    return { total: 0, removed: 0 };
  }
  for (const name of names) {
    if (name.indexOf(".tmp-") === 0) {
      // A temp file older than an hour is left over from a crashed publish.
      const st = await fs.promises.stat(path.join(dir, name)).catch(function () { return null; });
      if (st && now - st.mtimeMs > 3600 * 1000 && !dryRun) await fs.promises.unlink(path.join(dir, name)).catch(function () {});
      continue;
    }
    if (!/\.meta\.json$/.test(name)) continue;
    const id = name.replace(/\.meta\.json$/, "");
    let meta = null;
    try {
      meta = JSON.parse(await fs.promises.readFile(path.join(dir, name), "utf8"));
    } catch (e) {
      continue;
    }
    if (!(Date.parse(meta.expiresAt) > now)) {
      removed++;
      if (!dryRun) {
        await fs.promises.unlink(path.join(dir, name)).catch(function () {});
        await fs.promises.unlink(path.join(dir, id + ".json")).catch(function () {});
      }
    } else {
      total += Number(meta.bytes) || 0;
    }
  }
  return { total: total, removed: removed };
}

module.exports = { prune };

if (require.main === module) {
  const config = require("../lib/config");
  const store = require("../lib/published-store");
  const limits = require("../lib/publish-limits");
  const dryRun = process.argv.indexOf("--dry-run") !== -1;
  const dir = store.storeDir();
  if (!dir) {
    console.error("published_results_dir is not configured (must be absolute and outside app/)");
    process.exit(1);
  }
  prune(dir, Date.now(), dryRun)
    .then(async function (r) {
      console.log("removed " + r.removed + " expired record(s); " + r.total + " bytes remain");
      if (!dryRun) {
        const { client } = require("../lib/redis-client");
        await client.set(limits.TOTAL_KEY, String(r.total));
      }
      process.exit(0);
    })
    .catch(function (e) {
      console.error(e.message);
      process.exit(1);
    });
}
