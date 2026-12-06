#!/usr/bin/env node
/* ===========================================================================
   sync.js — keep the four BuildLogger deliverables consistent.

   BuildLogger ships as four things, and two of them are generated:

     1. construction-photo-organizer_<v>.html   the owner app, THE SOURCE
     2. buildlog-server/                        backend + both web copies
     3. buildlog-app/                           Capacitor owner app
     4. buildlog-field-app/                     Capacitor crew app

   The owner app source is one file that feeds three places, and the crew app
   source feeds two. Editing one copy and forgetting the others is the failure
   this script exists to prevent — it is far easier to notice a red line here
   than to work out later why the phone build is a version behind.

     node tools/sync.js            copy sources into every destination
     node tools/sync.js --check    report drift and exit non-zero, for CI

   Layout assumed (siblings):
     <root>/buildlog-server/
     <root>/buildlog-app/
     <root>/buildlog-field-app/
   Override the owner source with OWNER_SRC=/path/to/main.html.
   =========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHECK = process.argv.includes('--check');
const SERVER = path.resolve(__dirname, '..');
const ROOT = path.resolve(SERVER, '..');
const APP = path.join(ROOT, 'buildlog-app');
const FIELD_APP = path.join(ROOT, 'buildlog-field-app');

// The owner app source. In this repo it lives in the server's public dir; a
// working copy elsewhere can point at it with OWNER_SRC.
const OWNER_SRC = process.env.OWNER_SRC || path.join(SERVER, 'public', 'index.html');
const FIELD_SRC = path.join(SERVER, 'public', 'field.html');

const digest = s => crypto.createHash('md5').update(s).digest('hex').slice(0, 12);
const read = p => fs.readFileSync(p, 'utf8');

let problems = 0;
let changed = 0;
const ok   = m => console.log('  ✓ ' + m);
const bad  = m => { problems++; console.log('  ✗ ' + m); };
const wrote= m => { changed++; console.log('  → ' + m); };
const skip = m => console.log('  · ' + m);

// The crew app's packaged copy is the served page plus a server address at the
// top and a local manifest path. Generating it here is what keeps the two from
// drifting apart by hand.
function fieldPackaged(src) {
  let out = src.replace('<link rel="manifest" href="/field-manifest.json">',
                        '<link rel="manifest" href="manifest.json">');
  out = out.replace('<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">',
`<!DOCTYPE html>
<html lang="en">
<head>
<script>
  // ===== SET THIS BEFORE BUILDING =====
  // The address of your BuildLogger server, e.g. 'https://app.yourcompany.com'.
  // Leave it empty only for the copy served at /field by the server itself.
  window.BUILDLOG_API = window.BUILDLOG_API || '';
</script>
<meta charset="utf-8">`);
  if (out === src) {
    throw new Error('field.html no longer matches the shape sync.js rewrites — ' +
                    'check the <head> and the manifest link before trusting this copy.');
  }
  return out;
}

function place(label, destPath, content, optional) {
  if (!fs.existsSync(path.dirname(destPath))) {
    if (optional) { skip(label + ' — not in this checkout'); return; }
    bad(label + ' — destination directory missing: ' + destPath);
    return;
  }
  const current = fs.existsSync(destPath) ? read(destPath) : null;
  if (current === content) { ok(label + '  [' + digest(content) + ']'); return; }
  if (CHECK) {
    bad(label + ' is out of date  (has ' + (current === null ? 'nothing' : digest(current)) +
        ', expected ' + digest(content) + ')');
    return;
  }
  fs.writeFileSync(destPath, content);
  wrote(label + '  [' + digest(content) + ']');
}

console.log(CHECK ? '\nChecking the five deliverables\n' : '\nSyncing the five deliverables\n');

if (!fs.existsSync(OWNER_SRC)) {
  console.error('Owner app source not found: ' + OWNER_SRC);
  process.exit(2);
}
if (!fs.existsSync(FIELD_SRC)) {
  console.error('Crew app source not found: ' + FIELD_SRC);
  process.exit(2);
}

const owner = read(OWNER_SRC);
const field = read(FIELD_SRC);

console.log('Owner app  (source: ' + path.relative(ROOT, OWNER_SRC) + ')');
place('buildlog-server/public/index.html', path.join(SERVER, 'public', 'index.html'), owner);
place('buildlog-app/www/index.html',       path.join(APP, 'www', 'index.html'), owner, true);

console.log('\nCrew app  (source: buildlog-server/public/field.html)');
place('buildlog-field-app/www/index.html', path.join(FIELD_APP, 'www', 'index.html'),
      fieldPackaged(field), true);

// Things that are easy to forget and annoying to debug later.
console.log('\nSupporting files');
[['buildlog-server/public/field-manifest.json', path.join(SERVER, 'public', 'field-manifest.json')],
 ['buildlog-field-app/www/manifest.json',       path.join(FIELD_APP, 'www', 'manifest.json')],
 ['buildlog-field-app/www/icons/',              path.join(FIELD_APP, 'www', 'icons')],
 ['buildlog-server/public/field-icons/',        path.join(SERVER, 'public', 'field-icons')],
].forEach(([label, p]) => {
  if (fs.existsSync(p)) ok(label);
  else if (p.includes('field-app')) skip(label + ' — not in this checkout');
  else bad(label + ' is missing');
});

console.log('');
if (CHECK) {
  if (problems) {
    console.log(problems + ' file' + (problems === 1 ? '' : 's') +
                ' out of date. Run `node tools/sync.js` and rebuild the app packages.\n');
    process.exit(1);
  }
  console.log('All five deliverables are in step.\n');
} else {
  console.log(changed
    ? changed + ' file' + (changed === 1 ? '' : 's') + ' updated. Run `npx cap sync` in each app folder.\n'
    : 'Everything was already in step.\n');
  if (problems) process.exit(1);
}
