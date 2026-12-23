'use strict';
// node scripts/copy-media.js <app folder> <backup of its wa.db> <destination folder>
//
// The files customers sent, where they are kept for good (WA_MEDIA_RETENTION_DAYS=forever). With a window nothing is copied: a restore would
// bring files back after their own end. A saved file is named for its bytes and never changes, so each is copied once.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [app, backup, dest] = process.argv.slice(2).map(a => path.resolve(a));
if (!dest) {
  console.error('usage: node copy-media.js <app folder> <backup of wa.db> <destination folder>');
  process.exit(2);
}

// The app's own .env has the setting: beside its data, or in this checkout where the data lives elsewhere (WA_DATA_DIR).
process.chdir(fs.existsSync(path.join(app, '.env')) ? app : path.join(__dirname, '..'));
const { retentionDays, minFreeBytes } = require('../src/config').MEDIA_LIMITS;
if (Number.isFinite(retentionDays)) process.exit(0);

const rows = new DatabaseSync(backup, { readOnly: true })
  .prepare('SELECT DISTINCT path AS name FROM media WHERE path IS NOT NULL AND provisional = 0').all();
let copied = 0, missing = 0;
if (rows.length) fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
for (const { name } of rows) {
  if (name !== path.basename(name)) continue;   // a column is data: the app stores bare names only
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
console.log(`customer files: ${copied} new in ${dest}${missing ? `, ${missing} missing from the app's own folder` : ''}`);
