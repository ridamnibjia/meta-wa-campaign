'use strict';
// node scripts/copy-media.js <app folder> <tonight's backup of its wa.db> <destination folder, beside the dated backups>
//
// The files customers sent, where they are kept for good (WA_MEDIA_RETENTION_DAYS=forever). With a window none is copied: a restore would
// bring files back after their own end.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [app, tonight, dest] = process.argv.slice(2).map(a => path.resolve(a));
if (!dest) {
  console.error('usage: node copy-media.js <app folder> <backup of wa.db> <destination folder>');
  process.exit(2);
}

// The app's own .env has the setting: beside its data, or in this checkout where the data lives elsewhere (WA_DATA_DIR).
process.chdir(fs.existsSync(path.join(app, '.env')) ? app : path.join(__dirname, '..'));
const { retentionDays, minFreeBytes } = require('../src/config').MEDIA_LIMITS;
const forGood = !Number.isFinite(retentionDays);
if (!forGood && !fs.existsSync(dest)) process.exit(0);

// A saved file is named for its bytes (services/media.js), so it never changes and is copied once. Nothing else here is copied or deleted.
const OURS = /^[0-9a-f]{64}(\.[a-z0-9]+)?$/;
const namesIn = file => new DatabaseSync(file, { readOnly: true })
  .prepare('SELECT DISTINCT path AS name FROM media WHERE path IS NOT NULL AND provisional = 0').all().map(r => r.name).filter(n => OURS.test(n));

let copied = 0, missing = 0, gone = 0;
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
for (const name of forGood ? namesIn(tonight) : []) {
  const from = path.join(app, 'media', name), to = path.join(dest, name);
  if (fs.existsSync(to)) continue;
  if (!fs.existsSync(from)) { missing++; continue; }
  // The same reserve the app keeps: these copies are most often on its own disk, and SQLite refuses writes on a full one.
  const disk = fs.statfsSync(dest);
  if (disk.bavail * disk.bsize - fs.statSync(from).size < minFreeBytes) {
    console.error(`customer files: not enough disk space, so copying stopped after ${copied} new. Free some space, or lower WA_MEDIA_MIN_FREE_BYTES.`);
    process.exit(1);
  }
  // Under another name until it is whole, or a copy cut short would pass for the file from then on.
  fs.copyFileSync(from, `${to}.partial`);
  fs.chmodSync(`${to}.partial`, 0o600);
  fs.renameSync(`${to}.partial`, to);
  copied++;
}

// A copy stays for as long as one of the backups beside it has the file: each of them can be restored whole, and a file deleted in the app is
// deleted here with the last backup that knew it.
const backups = fs.readdirSync(path.dirname(dest)).filter(d => !d.startsWith('.')).map(d => path.join(path.dirname(dest), d, 'wa.db'));
const needed = new Set(backups.filter(f => fs.existsSync(f)).flatMap(namesIn));
for (const name of fs.readdirSync(dest)) {
  if (needed.has(name) || !OURS.test(name.replace(/\.partial$/, ''))) continue;
  fs.rmSync(path.join(dest, name));
  gone++;
}
console.log(`customer files in ${dest}: ${copied} new${gone ? `, ${gone} deleted as no backup has them any more` : ''}${missing ? `, ${missing} missing from the app's own folder` : ''}`);
