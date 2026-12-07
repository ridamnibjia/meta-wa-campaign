'use strict';
// ponytail: flat JSON files, whole-file rewrites. This app tracks hundreds of
// contacts and thousands of message IDs, not millions — a database would be more
// machinery than the problem needs. Move to SQLite only when a single write
// becomes measurably slow.
const fs = require('fs');
const path = require('path');

// A missing or corrupt file is not fatal: the app boots with the fallback and
// says so. Throwing here would mean one bad byte in opt-outs.json bricks the
// whole server.
function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.warn(`[WARN] Could not read ${file}: ${e.message} — starting from empty`);
    return fallback;
  }
}

// tmp, fsync, rename, fsync the directory: without both fsyncs a power cut can keep an empty file or lose the rename.
function writeJSON(file, data) {
  try {
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    syncDir(path.dirname(file));
  } catch (e) {
    console.error(`[ERROR] Could not write ${file}: ${e.message}`);
  }
}

// Some filesystems refuse to open a directory for fsync; the file itself is already durable then.
function syncDir(dir) {
  let fd;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch { /* best effort */ } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Collapses a burst of writes into one. The send loop touches state on every
// message; without this a 1000-contact campaign would mean 1000 full rewrites.
function debouncedWriter(file, ms = 2000) {
  let timer = null;
  const flush = getData => { clearTimeout(timer); timer = null; writeJSON(file, getData()); };
  return {
    schedule(getData) {
      clearTimeout(timer);
      timer = setTimeout(() => writeJSON(file, getData()), ms);
    },
    flush,
  };
}

module.exports = { readJSON, writeJSON, debouncedWriter };
