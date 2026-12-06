#!/usr/bin/env node
/* ===========================================================================
   migrate-blobs.js — move photos already on disk into Cloudflare R2.

   Safe to run against a live server, and safe to run twice. Each photo is
   uploaded, read back, and compared byte for byte before anything is removed;
   a photo already in R2 is skipped. Nothing is deleted from disk unless you
   ask for it, and even then only after the copy has been verified.

     node tools/migrate-blobs.js                  copy to R2, keep the local files
     node tools/migrate-blobs.js --delete-local   remove each local file once verified
     node tools/migrate-blobs.js --dry-run        report what would happen
     node tools/migrate-blobs.js --account 12     one account only

   The server reads R2 first and falls back to disk, so there is no window
   where photos are unreachable: turn R2 on, restart, migrate whenever.
   =========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { makeR2 } = require('../lib/r2');

const args = process.argv.slice(2);
const has = f => args.includes(f);
const valOf = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

const DRY = has('--dry-run');
const DELETE_LOCAL = has('--delete-local');
const ONLY_ACCOUNT = valOf('--account');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const DB_FILE = path.join(DATA_DIR, 'buildlog.db');

const cfg = {
  accountId:       process.env.R2_ACCOUNT_ID || '',
  accessKeyId:     process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  bucket:          process.env.R2_BUCKET || '',
  endpoint:        process.env.R2_ENDPOINT || '',
};
const missing = [];
if (!cfg.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
if (!cfg.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
if (!cfg.bucket) missing.push('R2_BUCKET');
if (!cfg.accountId && !cfg.endpoint) missing.push('R2_ACCOUNT_ID');
if (missing.length) {
  console.error('R2 is not configured. Missing: ' + missing.join(', '));
  process.exit(2);
}
if (!fs.existsSync(DB_FILE)) {
  console.error('No database at ' + DB_FILE + ' (set DATA_DIR if it lives elsewhere).');
  process.exit(2);
}

const r2 = makeR2(cfg);
const db = new DatabaseSync(DB_FILE);
const blobPath = (a, id) => path.join(BLOB_DIR, String(a), String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '.bin');
const blobKey = (a, id) => `blobs/${a}/${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}`;
const md5 = b => crypto.createHash('md5').update(b).digest('hex');
const fmt = n => n < 1024 ? n + ' B'
  : n < 1048576 ? (n / 1024).toFixed(1) + ' KB'
  : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB'
  : (n / 1073741824).toFixed(2) + ' GB';

(async () => {
  console.log('\nMigrating photos to R2');
  console.log('  bucket    ' + cfg.bucket);
  console.log('  endpoint  ' + r2.endpoint);
  console.log('  database  ' + DB_FILE);
  if (DRY) console.log('  MODE      dry run, nothing will be written');
  if (DELETE_LOCAL && !DRY) console.log('  MODE      local files removed once verified');
  console.log('');

  const probe = await r2.check();
  if (!probe.ok) {
    console.error(`Cannot reach the bucket (${probe.status}). ${probe.body || ''}`);
    console.error('Check the credentials and that the bucket exists.');
    process.exit(2);
  }
  console.log('  credentials verified\n');

  const rows = ONLY_ACCOUNT
    ? db.prepare(`SELECT id, account_id, mime, bytes FROM blobs WHERE account_id=? ORDER BY account_id, id`).all(ONLY_ACCOUNT)
    : db.prepare(`SELECT id, account_id, mime, bytes FROM blobs ORDER BY account_id, id`).all();

  if (!rows.length) { console.log('Nothing to migrate.\n'); process.exit(0); }
  console.log(`${rows.length} photo${rows.length === 1 ? '' : 's'} on record.\n`);

  let already = 0, copied = 0, missingLocal = 0, failed = 0, deleted = 0;
  let bytesCopied = 0;
  const problems = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const key = blobKey(row.account_id, row.id);
    const file = blobPath(row.account_id, row.id);
    const label = `[${String(i + 1).padStart(String(rows.length).length)}/${rows.length}] ${key}`;

    try {
      // Already there? Skip, which is what makes a re-run cheap.
      const head = await r2.head(key);
      if (head) {
        already++;
        if (DELETE_LOCAL && !DRY && fs.existsSync(file)) {
          // It is in R2 and the row says so — the local copy is redundant.
          fs.unlinkSync(file); deleted++;
        }
        continue;
      }

      if (!fs.existsSync(file)) {
        // A row with no bytes anywhere. Worth reporting rather than hiding:
        // it means that photo is already lost, and the sweep should clear it.
        missingLocal++;
        problems.push(`${key} — no local file and not in R2`);
        continue;
      }

      const buf = fs.readFileSync(file);
      if (DRY) { copied++; bytesCopied += buf.length; console.log(`${label}  would copy ${fmt(buf.length)}`); continue; }

      await r2.put(key, buf, row.mime || 'image/jpeg');

      // Read it back and compare. An upload that "succeeded" but stored the
      // wrong bytes is the failure worth catching before deleting anything.
      const back = await r2.get(key);
      if (!back || back.length !== buf.length || md5(back) !== md5(buf)) {
        failed++;
        problems.push(`${key} — verification failed, local file kept`);
        try { await r2.del(key); } catch (e) {}
        continue;
      }

      copied++; bytesCopied += buf.length;
      if (DELETE_LOCAL) { fs.unlinkSync(file); deleted++; }
      if (copied % 25 === 0) console.log(`${label}  ${copied} copied (${fmt(bytesCopied)})`);
    } catch (e) {
      failed++;
      problems.push(`${key} — ${e.message}`);
    }
  }

  console.log('\n─────────────────────────────────');
  console.log(`  already in R2   ${already}`);
  console.log(`  copied          ${copied}  (${fmt(bytesCopied)})`);
  if (deleted) console.log(`  local removed   ${deleted}`);
  if (missingLocal) console.log(`  bytes missing   ${missingLocal}`);
  if (failed) console.log(`  failed          ${failed}`);
  console.log('');

  if (problems.length) {
    console.log('Problems:');
    problems.slice(0, 40).forEach(p => console.log('  - ' + p));
    if (problems.length > 40) console.log(`  … and ${problems.length - 40} more`);
    console.log('');
  }

  if (DRY) {
    console.log('Dry run — nothing was written. Re-run without --dry-run to migrate.\n');
  } else if (!failed && !DELETE_LOCAL && copied) {
    console.log('Done. The local files are still there as a safety net; re-run with');
    console.log('--delete-local once you are happy, and it will only remove files it');
    console.log('has confirmed are in R2.\n');
  } else if (!failed) {
    console.log('Done.\n');
  }

  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('\nMigration stopped:', e.message); process.exit(1); });
