#!/usr/bin/env node
/* ===========================================================================
   backup.js — take a consistent copy of the database and put it somewhere
   that is not this server.

   The photos are already safe: they live in R2, which replicates them and is
   not on the box. The database is the part that only exists in one place, and
   it is the part that matters most — lose it and every photo in the bucket
   becomes an anonymous blob with no project, no phase and no date.

   What this does, in order:

     1. VACUUM INTO a temp file. This is SQLite's own consistent-snapshot
        mechanism: it takes a read lock, writes a defragmented copy, and
        releases. The server keeps serving throughout. Copying buildlog.db
        with `cp` while the server is running does NOT give you this — it can
        catch a half-written page and hand you a corrupt file that only
        reveals itself the day you need it.
     2. gzip it.
     3. Upload to R2 under backups/, alongside a small JSON manifest.
     4. Download it straight back and compare hashes. An upload that returned
        200 is not proof the bytes landed.
     5. Prune old copies: 7 daily, 4 weekly, 6 monthly.
     6. Record the outcome in DATA_DIR/backup-state.json, which is what
        /api/health and the watchdog read.

     node tools/backup.js              take a backup
     node tools/backup.js --dry-run    show what would happen, write nothing
     node tools/backup.js --local-only skip R2, keep the copy under DATA_DIR
     node tools/backup.js --quiet      only print on failure (for cron)

   Exits non-zero on failure so a timer or cron job can notice.
   =========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { makeR2 } = require('../lib/r2');

const DRY    = process.argv.includes('--dry-run');
const LOCAL  = process.argv.includes('--local-only');
const QUIET  = process.argv.includes('--quiet');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const DB_FILE     = path.join(DATA_DIR, 'buildlog.db');
const STATE_FILE  = path.join(DATA_DIR, 'backup-state.json');
const LOCAL_DIR   = path.join(DATA_DIR, 'backups');
const PREFIX      = 'backups/';

// Retention. Generous on purpose: these are a few megabytes each and R2
// charges $0.015/GB — a year of history costs less than a coffee, and the
// failure this protects against (noticing a corruption three weeks late) is
// the one that actually ends businesses.
const KEEP_DAILY   = Number(process.env.BACKUP_KEEP_DAILY   || 7);
const KEEP_WEEKLY  = Number(process.env.BACKUP_KEEP_WEEKLY  || 4);
const KEEP_MONTHLY = Number(process.env.BACKUP_KEEP_MONTHLY || 6);

const say  = (...a) => { if (!QUIET) console.log(...a); };
const warn = (...a) => console.error(...a);
const sha  = b => crypto.createHash('sha256').update(b).digest('hex');
const human = n => n < 1024 ? n + ' B'
  : n < 1048576 ? (n / 1024).toFixed(1) + ' KB'
  : (n / 1048576).toFixed(1) + ' MB';

const R2_CFG = {
  accountId:       process.env.R2_ACCOUNT_ID || '',
  accessKeyId:     process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  bucket:          process.env.R2_BUCKET || '',
  endpoint:        process.env.R2_ENDPOINT || '',
};
const r2ready = R2_CFG.accessKeyId && R2_CFG.secretAccessKey && R2_CFG.bucket &&
                (R2_CFG.accountId || R2_CFG.endpoint);
const r2 = (!LOCAL && r2ready) ? makeR2(R2_CFG) : null;

// ── state file ───────────────────────────────────────────────────────────────
// Shared with the health endpoint and the watchdog. Read-modify-write so a
// restore-check running alongside this does not lose its own fields.
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function writeState(patch) {
  if (DRY) return;
  const next = { ...readState(), ...patch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
}

// ── naming ───────────────────────────────────────────────────────────────────
// Sortable, unambiguous, and parseable back into a date for the pruning pass.
// UTC throughout: a backup set that shifts by an hour twice a year is a set
// whose retention maths quietly goes wrong.
function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
         'T' + p(d.getUTCHours()) + p(d.getUTCMinutes()) + 'Z';
}
const keyFor = s => `${PREFIX}buildlog-${s}.db.gz`;
function dateOfKey(key) {
  const m = String(key).match(/buildlog-(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})Z\.db\.gz$/);
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
}

// ── retention ────────────────────────────────────────────────────────────────
// Grandfather-father-son, as the union of three INDEPENDENT selections:
//
//   daily    the newest backup of each of the last KEEP_DAILY days
//   weekly   the newest backup of each of the last KEEP_WEEKLY ISO weeks
//   monthly  the newest backup of each of the last KEEP_MONTHLY months
//
// Independence is the whole point and it is easy to get wrong. If the tiers
// share their counters, the seven dailies swallow two of the weekly slots on
// the way past and you silently end up with a fortnight of history instead of
// the half-year you configured. Selecting each tier separately and taking the
// union gives 7 days + 4 weeks + 6 months of real coverage, with the overlaps
// collapsing on their own.
//
// A pure function of the key list, so the tests can hand it two years of
// synthetic dates and check the survivors without a bucket or a clock.
const _dayId   = d => d.toISOString().slice(0, 10);
const _monthId = d => d.toISOString().slice(0, 7);
const _weekId  = d => {
  // ISO week: the Thursday of the same week identifies the year unambiguously,
  // which is what keeps the last days of December in the right bucket.
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const jan1 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return t.getUTCFullYear() + '-W' + Math.ceil(((t - jan1) / 86400000 + 1) / 7);
};

function planRetention(keys) {
  const dated = keys.map(k => ({ key: k, at: dateOfKey(k) }))
                    .filter(x => x.at)
                    .sort((a, b) => b.at - a.at);          // newest first

  // The newest backup in each bucket, for the most recent `limit` buckets.
  function pick(idOf, limit) {
    const seen = new Set(), chosen = new Set();
    for (const item of dated) {
      const id = idOf(item.at);
      if (seen.has(id)) continue;                          // already have this day/week/month
      if (seen.size >= limit) break;                       // far enough back
      seen.add(id);
      chosen.add(item.key);
    }
    return chosen;
  }

  const daily   = pick(_dayId,   KEEP_DAILY);
  const weekly  = pick(_weekId,  KEEP_WEEKLY);
  const monthly = pick(_monthId, KEEP_MONTHLY);

  const keep = [], drop = [];
  for (const item of dated) {
    const why = daily.has(item.key)   ? 'daily'
              : weekly.has(item.key)  ? 'weekly'
              : monthly.has(item.key) ? 'monthly'
              : null;
    if (why) keep.push({ ...item, why });
    else drop.push(item);
  }
  return { keep, drop };
}

// ── the backup itself ────────────────────────────────────────────────────────
function snapshot(destFile) {
  // VACUUM INTO refuses to overwrite, which is the behaviour we want — but a
  // crashed previous run can leave the file behind.
  try { fs.unlinkSync(destFile); } catch (e) {}
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${destFile.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  return fs.readFileSync(destFile);
}

async function main() {
  const started = Date.now();
  say('\nBuildLogger backup' + (DRY ? '  (dry run)' : '') + '\n');

  if (!fs.existsSync(DB_FILE)) {
    warn('No database at ' + DB_FILE + ' — nothing to back up.');
    process.exit(2);
  }
  if (!r2 && !LOCAL) {
    warn('R2 is not configured, so there is nowhere off-box to put this.');
    warn('Set the R2_* variables, or pass --local-only if you genuinely want');
    warn('the backup to sit on the same disk as the thing it protects.');
    process.exit(2);
  }

  const at   = new Date();
  const key  = keyFor(stamp(at));
  const tmp  = path.join(DATA_DIR, '.backup-tmp.db');

  // 1 + 2 ── snapshot and compress
  let raw;
  try { raw = snapshot(tmp); }
  catch (e) {
    warn('Could not snapshot the database: ' + e.message);
    writeState({ lastAttempt: at.toISOString(), lastError: 'snapshot: ' + e.message });
    process.exit(1);
  }
  const gz = zlib.gzipSync(raw, { level: 9 });
  try { fs.unlinkSync(tmp); } catch (e) {}

  const digest = sha(gz);
  say(`  database   ${human(raw.length)} → ${human(gz.length)} gzipped`);
  say(`  key        ${key}`);
  say(`  sha256     ${digest.slice(0, 16)}…`);

  // A database that has shrunk dramatically since the last run is the shape of
  // an accident — a bad migration, a delete that ran wider than intended.
  // Backing it up is still right; saying nothing about it is not.
  const prev = readState();
  if (prev.lastBytes && raw.length < prev.lastBytes * 0.5) {
    warn(`  ⚠ the database is less than half the size it was at the last backup ` +
         `(${human(prev.lastBytes)} → ${human(raw.length)}). The backup was still taken, ` +
         `but check that nothing was deleted by mistake before the old copies age out.`);
  }

  if (DRY) {
    say('\n  dry run — nothing was written or uploaded\n');
    process.exit(0);
  }

  // 3 ── put it somewhere else
  if (r2) {
    try {
      await r2.put(key, gz, 'application/gzip');
    } catch (e) {
      warn('Upload failed: ' + e.message);
      writeState({ lastAttempt: at.toISOString(), lastError: 'upload: ' + e.message });
      process.exit(1);
    }

    // 4 ── read it back. "The API said 200" is not the same as "the bytes are
    // there and identical", and this is the one moment it is cheap to know.
    let back;
    try { back = await r2.get(key); } catch (e) { back = null; }
    if (!back || sha(back) !== digest) {
      warn('Verification FAILED: what came back from R2 is not what went up.');
      warn('The backup has NOT been recorded as successful.');
      writeState({ lastAttempt: at.toISOString(), lastError: 'verify: round trip mismatch' });
      process.exit(1);
    }
    say(`  uploaded   verified byte-for-byte`);
  } else {
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const dest = path.join(LOCAL_DIR, path.basename(key));
    fs.writeFileSync(dest, gz);
    say(`  written    ${dest}`);
  }

  // 5 ── prune
  let kept = 0, removed = 0;
  try {
    const existing = r2
      ? await r2.list(PREFIX)
      : fs.readdirSync(LOCAL_DIR).map(f => PREFIX + f);
    const { keep, drop } = planRetention(existing);
    kept = keep.length;
    for (const d of drop) {
      if (r2) await r2.del(d.key);
      else fs.unlinkSync(path.join(LOCAL_DIR, path.basename(d.key)));
      removed++;
    }
    say(`  retention  ${kept} kept, ${removed} removed`);
    if (!QUIET && keep.length) {
      const oldest = keep[keep.length - 1];
      say(`             oldest is ${oldest.at.toISOString().slice(0, 10)} (${oldest.why})`);
    }
  } catch (e) {
    // A pruning failure is untidy, not dangerous — the backup itself is safe.
    warn('  ⚠ retention pass failed (the backup is fine): ' + e.message);
  }

  // 6 ── record it
  writeState({
    lastSuccess: at.toISOString(),
    lastAttempt: at.toISOString(),
    lastKey: key,
    lastBytes: raw.length,
    lastGzBytes: gz.length,
    lastSha256: digest,
    kept,
    destination: r2 ? `r2://${R2_CFG.bucket}/${PREFIX}` : LOCAL_DIR,
    lastError: null,
  });

  say(`\n  done in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
  process.exit(0);
}

// Exported so the retention maths can be tested against synthetic date sets
// without a bucket, a database or a clock. Requiring this file must not take
// a backup as a side effect.
module.exports = { planRetention, dateOfKey, keyFor, stamp, snapshot };

if (require.main === module) {
  main().catch(e => {
    warn('Backup failed: ' + (e && e.stack || e));
    try { writeState({ lastAttempt: new Date().toISOString(), lastError: String(e && e.message || e) }); } catch (x) {}
    process.exit(1);
  });
}
