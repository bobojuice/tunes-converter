'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EXTENSIONS, canon, sameFolder } = require('./batch');
const { looksComplete } = require('./complete');

const MAX_DEPTH = 20;
const PRINT_BYTES = 4 * 1024; // small: thousands of files may arrive at once
const CHECK_BUDGET = 100; // ms per tick spent on looking into new files
const MIN_GROWTH = 64 * 1024; // less than this is a tag edit, not a copy that went on

// sha1 of the last up-to-4 KB before byte `end`; null when it cannot be read.
function fingerprint(file, end) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(end, PRINT_BYTES));
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, end - buf.length + got);
      if (!n) return null;
      got += n;
    }
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// Watches the songs folder for NEW music files. Files that already exist when watching starts are never converted
// (they belong to a normal START run); only files that appear afterwards are, once their size and modified time have
// stopped changing for `stableMs` and they look complete. When that cannot be told they wait `unsureMs`; a file that
// looks cut short is never handed over by itself. It keeps waiting, as does a file that cannot be opened;
// `onWaiting(file, reason)` ('cut' or 'locked') is called once per reason after `giveUpMs`. Each file is
// handled once per watch session, unless it later grows a lot with its old bytes unchanged (a stalled copy that went
// on): then it is handed over again and named in the `again` set of
// `onFiles(files, again)`. While `isBusy()` is true, ready files wait and are handed over afterwards in one list; one that
// changed meanwhile has to settle again first. The running batch asks `stillReady(file)` about its files: one that
// changed or cannot be opened any more goes back to waiting. fs.watch is only a hint to look sooner; if it fails (or is
// not supported for the folder) a scan every `pollMs` finds the files instead.
function createWatcher({ dir, recurse = false, outDir = '', isBusy = () => false, onFiles, onLog = () => {}, onMissing = () => {}, onWaiting = () => {}, stableMs = 2000, unsureMs = stableMs * 3, giveUpMs = 120000, pollMs = 3000, tickMs = 500 }) {
  // Canonical keys (symlinks, junctions and 8.3 names resolved) so another spelling of the same place compares equal.
  const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
  const key = (p) => fold(canon(p).replace(/[\\/]+$/, ''));
  // `outDir` is one output folder or a list of them (main output and second output); none of them is ever watched.
  const outAbs = [].concat(outDir || []).filter(Boolean).map(key);
  // An output folder that contains the songs folder excludes nothing (our own files there are passed to ignore()).
  const dirKey = key(dir);
  for (let i = outAbs.length - 1; i >= 0; i--) if (dirKey === outAbs[i] || dirKey.startsWith(outAbs[i] + path.sep)) outAbs.splice(i, 1);
  const inOut = (p) => { if (!outAbs.length) return false; const k = key(p); return outAbs.some((o) => k === o || k.startsWith(o + path.sep)); };

  const known = new Set(); // handled, or present before the watch started
  const pending = new Map(); // path -> { size, mtimeMs, since, whole }
  const ready = new Map(); // path -> { size, mtimeMs } as it became ready
  const handled = new Map(); // key -> { size, print, sent }: files that became ready in this session
  const repeats = new Set(); // paths waiting to be handed over a second time
  let dispatched = new Map(); // path -> { size, mtimeMs }: the files of the last handover
  let fsw = null;
  let timer = null;
  let stopped = false;
  let lastScan = 0;
  let hint = false;
  let missing = false;

  function walk(current, depth, out) {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isFile() && EXTENSIONS.has(path.extname(e.name).toLowerCase())) { if (!inOut(full)) out.push(full); }
      else if (recurse && e.isDirectory() && depth < MAX_DEPTH && !inOut(full)) walk(full, depth + 1, out);
    }
    return out;
  }

  for (const f of walk(dir, 0, [])) known.add(key(f));

  const dirExists = () => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
  const opens = (f) => { try { fs.closeSync(fs.openSync(f, 'r')); return true; } catch { return false; } };

  function closeFsw() { if (fsw) { try { fsw.close(); } catch { /* already closed */ } fsw = null; } }

  function startFsw() {
    try {
      // Recursive watching is native on Windows and macOS (and recent Node on Linux); if it throws, polling still covers it.
      fsw = fs.watch(dir, { recursive: Boolean(recurse) }, () => { hint = true; });
      fsw.on('error', () => {
        closeFsw();
        if (!dirExists()) { goMissing(); return; }
        onLog('Folder watching fell back to checking every few seconds.');
      });
    } catch {
      fsw = null;
      if (dirExists()) onLog('Folder watching fell back to checking every few seconds.');
    }
  }

  // The songs folder disappeared (deleted, drive unmounted): stop quietly, tell the owner once, resume if it returns.
  function goMissing() {
    if (missing) return;
    missing = true;
    closeFsw();
    pending.clear();
    ready.clear();
    handled.clear();
    repeats.clear();
    onMissing(true);
  }

  function comeBack() {
    missing = false;
    known.clear(); // whatever is in the returning folder is old, not new
    for (const f of walk(dir, 0, [])) known.add(key(f));
    startFsw();
    onMissing(false);
  }

  function scan() {
    lastScan = Date.now();
    if (!dirExists()) { goMissing(); return; }
    if (missing) comeBack();
    for (const f of walk(dir, 0, [])) {
      const k = key(f);
      if (handled.has(k)) resume(f, k);
      else if (!known.has(k) && !pending.has(f)) pending.set(f, { size: -1, mtimeMs: 0, since: 0 });
    }
  }

  // A handled file that has grown: a continued copy goes back to pending, a rewritten file (tag editor) is left alone.
  function resume(f, k) {
    const h = handled.get(k);
    let size;
    try { size = fs.statSync(f).size; } catch { return; }
    if (size - h.size <= MIN_GROWTH) return;
    const print = fingerprint(f, h.size);
    if (print === null) return;
    handled.delete(k);
    if (print !== h.print) return;
    ready.delete(f);
    if (h.sent) repeats.add(f);
    pending.set(f, { size: -1, mtimeMs: 0, since: 0 });
  }

  function check() {
    const now = Date.now();
    for (const [f, p] of pending) {
      let st;
      try { st = fs.statSync(f); } catch { pending.delete(f); repeats.delete(f); known.delete(key(f)); continue; } // vanished (temporary file)
      if (st.size !== p.size || st.mtimeMs !== p.mtimeMs) { p.size = st.size; p.mtimeMs = st.mtimeMs; p.since = now; p.whole = undefined; continue; }
      const still = now - p.since;
      if (still < stableMs) continue;
      if (!opens(f)) { // Windows locks a file that is still being copied; never given up: it goes as soon as it can be read
        if (still >= giveUpMs && !p.told) { p.told = true; onWaiting(f, 'locked'); }
        continue;
      }
      if (p.whole === undefined) {
        if (Date.now() - now > CHECK_BUDGET) continue; // thousands of files at once: the rest on the next tick
        p.whole = st.size ? looksComplete(f, st.size) : false; // once per unchanged file
      }
      if (p.whole === false) { // a cut track must not be saved as if it were whole
        if (still >= giveUpMs && !p.toldCut) { p.toldCut = true; onWaiting(f, 'cut'); }
        continue;
      }
      if (p.whole === null && still < Math.min(unsureMs, giveUpMs)) continue;
      const k = key(f);
      const print = fingerprint(f, st.size);
      if (print !== null) handled.set(k, { size: st.size, print, sent: repeats.has(f) });
      pending.delete(f);
      known.add(k);
      ready.set(f, { size: st.size, mtimeMs: st.mtimeMs });
    }
  }

  // True when `f` is still as it was (`was`) and opens. Otherwise it is taken back: it settles again in `pending`, or is
  // forgotten when it has vanished.
  function keepsReady(f, was) {
    let st = null;
    try { st = fs.statSync(f); } catch { /* vanished */ }
    if (st && st.size === was.size && st.mtimeMs === was.mtimeMs && opens(f)) return true;
    const k = key(f);
    ready.delete(f);
    handled.delete(k);
    if (!st || !repeats.has(f)) known.delete(k); // vanished or never handed over, so it can be found again
    if (st) pending.set(f, { size: -1, mtimeMs: 0, since: 0 });
    else repeats.delete(f);
    return false;
  }

  // A file can wait in `ready` for a whole run: one that changed, vanished or got locked meanwhile is not handed over.
  function recheck() {
    for (const [f, was] of ready) keepsReady(f, was);
  }

  function tick() {
    if (stopped) return;
    try {
      if (hint || Date.now() - lastScan >= pollMs) { hint = false; scan(); }
      check();
      if (ready.size && !isBusy()) {
        recheck();
        if (!ready.size) return;
        const files = [...ready.keys()];
        dispatched = new Map(ready);
        ready.clear();
        const again = new Set(files.filter((f) => repeats.delete(f)));
        for (const f of files) { const h = handled.get(key(f)); if (h) h.sent = true; }
        onFiles(files, again);
      }
    } catch (err) {
      onLog(`Watch problem: ${err.message}`);
    }
  }

  startFsw();
  timer = setInterval(tick, tickMs);
  if (timer.unref) timer.unref();

  return {
    // For the running batch: false when a handed-over file is no longer what it was (it then waits to settle again).
    stillReady(file) {
      if (pending.has(file)) return false;
      const was = dispatched.get(file);
      return !was || keepsReady(file, was);
    },
    // A file we wrote ourselves: never a new song.
    ignore(file) {
      const k = key(file);
      known.add(k);
      handled.delete(k);
      for (const f of pending.keys()) if (key(f) === k) { pending.delete(f); repeats.delete(f); }
      for (const f of ready.keys()) if (key(f) === k) { ready.delete(f); repeats.delete(f); }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      closeFsw();
      pending.clear();
      ready.clear();
    }
  };
}

// Can the folder watch actually run with these settings? -> { ok, reason } (reason '' when ok or when watching is off)
function watchPlan(s) {
  if (!s.WatchFolder) return { ok: false, reason: '' };
  if (!s.In) return { ok: false, reason: 'songs folder not set' };
  let isDir = false;
  try { isDir = fs.statSync(s.In).isDirectory(); } catch { isDir = false; }
  if (!isDir) return { ok: false, reason: 'songs folder missing' };
  if (!s.Out) return { ok: false, reason: 'output folder not set' };
  if (sameFolder(s.In, s.Out)) return { ok: false, reason: 'songs and output folder are the same' };
  return { ok: true, reason: '' };
}

// Output folders the watch must ignore: the main output, plus the second output only while the second copy is on.
// A retained SecondOut value with SecondFormat 'off' is not an output, so it must not hide new songs.
function watchOutDirs(s) {
  // Same eligibility as the batch: a second copy folder equal to the songs or output folder is switched off there.
  const second = s.SecondFormat && s.SecondFormat !== 'off' && typeof s.SecondOut === 'string' && s.SecondOut.trim()
    && !(s.In && sameFolder(s.SecondOut, s.In)) && !(s.Out && sameFolder(s.SecondOut, s.Out)) ? [s.SecondOut] : [];
  return [s.Out, ...second].filter(Boolean);
}

// What a settings sync should do with the watcher. `cur` = { hasWatcher, key, missing } of the running one.
// -> { action: 'stop' | 'keep' | 'start', key, info: { active, reason } }
// While the songs folder is missing (and the rest is valid) a recovery watcher is kept or started, so the watch
// resumes by itself when the folder comes back, also after settings changes in that state.
function watchAction(s, cur = {}) {
  const plan = watchPlan(s);
  const recover = !plan.ok && plan.reason === 'songs folder missing' && Boolean(s.Out) && !sameFolder(s.In, s.Out);
  if (!plan.ok && !recover) return { action: 'stop', key: '', info: { active: false, reason: plan.reason } };
  const key = JSON.stringify([s.In, s.Out, watchOutDirs(s), Boolean(s.Recurse)]);
  const gone = recover || Boolean(cur.missing);
  const info = gone ? { active: false, reason: 'songs folder missing' } : { active: true, reason: '' };
  if (cur.hasWatcher && cur.key === key) return { action: 'keep', key, info };
  return { action: 'start', key, info: recover ? info : { active: true, reason: '' } };
}

module.exports = { createWatcher, watchPlan, watchOutDirs, watchAction };
