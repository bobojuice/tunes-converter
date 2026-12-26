'use strict';
// 2.8.2: Ogg/Opus tags, stalled copies, songs folder inside the output, clean quit, empty folders, broken settings.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');
const { findTools, hasEncoder } = require('../src/engine/tools');
const { runBatch } = require('../src/engine/batch');
const { createSlot, createQuitGuard } = require('../src/engine/guards');
const { run } = require('../src/engine/proc');
const settings = require('../src/engine/settings');
const watcherModule = require('../src/engine/watcher');
const { looksComplete } = require('../src/engine/complete');

const { createWatcher } = watcherModule;
const tools = findTools({ appDir: path.join(__dirname, '..') });
const skip = tools ? false : 'ffmpeg/ffprobe not found';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-v282-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await sleep(30); }
  return true;
}
function ff(args) {
  const r = spawnSync(tools.ffmpeg, ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
const probe = (file) => JSON.parse(spawnSync(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }).stdout);
// container and audio-stream tags together, keys in lower case
function tagsOf(file) {
  const info = probe(file);
  const out = {};
  for (const set of [info.streams.find((s) => s.codec_type === 'audio').tags, info.format.tags]) {
    for (const [k, v] of Object.entries(set || {})) out[k.toLowerCase()] = v;
  }
  return out;
}

// ---- Ogg / Opus tags ----
const TAGS = { title: 'Ti', artist: 'A;B', album: 'Al', date: '2001', genre: 'House', track: '7', comment: 'Co' };
const meta = Object.entries(TAGS).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]);

async function convertAll(inDir, format, tagMode) {
  const outDir = path.join(tmp, `${path.basename(inDir)}-${format}-${tagMode}`);
  const r = await runBatch({ inDir, outDir, settings: { ...settings.defaults(tmp), Format: format, TagMode: tagMode, QualityCheck: 'off' }, tools, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(r.counts.OK, 1, `${format} ${tagMode}`);
  return path.join(outDir, fs.readdirSync(outDir)[0]);
}

for (const [ext, encoder] of [['opus', 'libopus'], ['ogg', 'libvorbis']]) {
  test(`tags: a .${ext} source keeps its tags in every format, and strip removes them`, { skip }, async () => {
    if (!(await hasEncoder(tools.ffmpeg, encoder))) return;
    const inDir = path.join(tmp, `tags-${ext}`);
    fs.mkdirSync(inDir);
    ff(['-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:a', encoder, ...meta, path.join(inDir, `s.${ext}`)]);
    for (const format of ['mp3', 'flac', 'opus', 'm4a', 'wav', 'aiff']) {
      const kept = tagsOf(await convertAll(inDir, format, 'keep'));
      // wav and aiff are written with ID3v2, which names some fields its own way
      const all = JSON.stringify(kept);
      assert.equal(kept.title, 'Ti', `${format} ${all}`);
      assert.equal(kept.artist, 'A, B', `${format} ${all}`);
      for (const v of ['Al', '2001', 'House', '7', 'Co']) assert.ok(Object.values(kept).includes(v), `${format} lost ${v}: ${all}`);
      const bare = tagsOf(await convertAll(inDir, format, 'strip'));
      for (const k of ['title', 'artist', 'album', 'date', 'genre', 'track', 'comment']) assert.equal(bare[k], undefined, `${format} strip ${k}`);
    }
  });
}

test('tags: an Opus source with cover art keeps the art as Opus', { skip }, async () => {
  if (!(await hasEncoder(tools.ffmpeg, 'libopus'))) return;
  const art = path.join(tmp, 'cover.png');
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', art]);
  const first = path.join(tmp, 'art-first');
  fs.mkdirSync(first);
  ff(['-f', 'lavfi', '-i', 'sine=f=440:d=2', '-i', art, '-map', '0:a', '-map', '1:v', '-c:a', 'libmp3lame', '-c:v', 'copy', ...meta, path.join(first, 's.mp3')]);
  const second = path.join(tmp, 'art-second');
  fs.mkdirSync(second);
  fs.copyFileSync(await convertAll(first, 'opus', 'keep'), path.join(second, 's.opus'));
  const out = await convertAll(second, 'opus', 'keep');
  assert.ok(probe(out).streams.some((s) => s.codec_type === 'video'), 'cover art lost');
  assert.equal(tagsOf(out).title, 'Ti');
});

// ---- watcher ----
const fast = { stableMs: 300, pollMs: 100, tickMs: 50 };
let dirs = 0;
const newDir = () => { const d = path.join(tmp, `w${++dirs}`); fs.mkdirSync(d); return d; };
function watch(dir, more = {}) {
  const got = [];
  const w = createWatcher({ dir, onFiles: (files, again) => got.push(...files.map((f) => ({ f, again: again.has(f) }))), ...fast, ...more });
  return { w, got };
}

test('watcher: a stalled copy that goes on is handed over again; small or rewritten changes and old files are not', async () => {
  const dir = newDir();
  fs.writeFileSync(path.join(dir, 'old.mp3'), 'old');
  const { w, got } = watch(dir);
  try {
    const [copy, edited, tagged] = ['copy.mp3', 'edited.mp3', 'tagged.mp3'].map((n) => path.join(dir, n));
    for (const f of [copy, edited, tagged]) fs.writeFileSync(f, 'a'.repeat(100000));
    assert.ok(await until(() => got.length === 3));
    assert.ok(got.every((g) => !g.again));
    fs.writeFileSync(edited, 'c'.repeat(300000)); // much larger, but the old bytes changed
    fs.appendFileSync(tagged, 'TAG'.padEnd(128, 'x')); // a tag added at the end
    fs.appendFileSync(path.join(dir, 'old.mp3'), 'm'.repeat(100000));
    fs.appendFileSync(copy, 'r'.repeat(100000));
    assert.ok(await until(() => got.length === 4));
    assert.deepEqual(got[3], { f: copy, again: true });
    fs.appendFileSync(edited, 'e'.repeat(100000)); // forgotten after the rewrite
    await sleep(1500);
    assert.equal(got.length, 4);
  } finally { w.stop(); }
});

// ---- does a file look complete ----
const made = path.join(tmp, 'made');
const noise = ['-f', 'lavfi', '-i', 'anoisesrc=d=20:a=0.3:r=44100', '-ac', '2'];
const long = ['-metadata', `comment=${'long '.repeat(3000)}`, '-metadata', 'title=T'];
const VARIANTS = [
  ['plain.wav', []], ['16.aiff', ['-c:a', 'pcm_s16be']], ['long.wav', long], ['long.aiff', [...long, '-write_id3v2', '1']],
  ['plain.flac', []], ['24.flac', ['-sample_fmt', 's32']], ['long.flac', long], ['art.flac', long, true],
  ['moov-end.m4a', ['-c:a', 'aac']], ['fast.m4a', ['-c:a', 'aac', '-movflags', '+faststart', ...long]], ['art.m4a', ['-c:a', 'aac'], true],
  ['cbr.mp3', ['-c:a', 'libmp3lame', '-b:a', '320k']], ['vbr.mp3', ['-c:a', 'libmp3lame', '-q:a', '4', ...long]],
  ['low.mp3', ['-c:a', 'libmp3lame', '-b:a', '64k', '-ar', '22050', '-ac', '1']], ['art.mp3', ['-c:a', 'libmp3lame', ...long], true],
  ['vorbis.ogg', ['-c:a', 'libvorbis', ...long]], ['flac.ogg', ['-c:a', 'flac']], ['plain.opus', ['-c:a', 'libopus']], ['long.opus', ['-c:a', 'libopus', ...long]]
];

test('complete: whole files are never called cut, and cut ones are', { skip }, async () => {
  fs.mkdirSync(made);
  const art = path.join(made, 'art.png');
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=600x600', '-frames:v', '1', art]);
  const cut = path.join(made, 'cut');
  fs.mkdirSync(cut);
  for (const [name, args, picture] of VARIANTS) {
    const encoder = args[args.indexOf('-c:a') + 1];
    if (args.includes('-c:a') && !(await hasEncoder(tools.ffmpeg, encoder))) continue;
    const file = path.join(made, name);
    ff([...noise, ...(picture ? ['-i', art, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic'] : []), ...args, file]);
    const bytes = fs.readFileSync(file);
    assert.equal(looksComplete(file, bytes.length), true, name);
    const tagged = path.join(cut, `tagged-${name}`);
    fs.writeFileSync(tagged, Buffer.concat([bytes, Buffer.from('TAG'.padEnd(128, 'x'))]));
    assert.equal(looksComplete(tagged, bytes.length + 128), true, `${name} with ID3v1`);
    for (const part of [0.25, 0.5, 0.9, 0.99]) {
      const half = path.join(cut, `${part}-${name}`);
      const n = Math.floor(bytes.length * part);
      if (name.endsWith('.mp3') && bytes.length - n <= 2048) continue; // inside the MP3 tolerance
      fs.writeFileSync(half, bytes.subarray(0, n));
      assert.equal(looksComplete(half, n), false, `${name} cut at ${part}`);
    }
  }
  // WAV with an id3 chunk added afterwards, the RIFF size updated
  const wav = fs.readFileSync(path.join(made, 'plain.wav'));
  const chunk = Buffer.alloc(8 + 4096);
  chunk.write('id3 ');
  chunk.writeUInt32LE(4096, 4);
  const more = Buffer.concat([wav, chunk]);
  more.writeUInt32LE(more.length - 8, 4);
  const file = path.join(cut, 'id3chunk.wav');
  fs.writeFileSync(file, more);
  assert.equal(looksComplete(file, more.length), true);
});

test('complete: unknown, odd and unreadable files are "cannot tell"', () => {
  const dir = newDir();
  for (const name of ['a.wma', 'a.wav', 'a.flac', 'a.m4a', 'a.ogg', 'a.mp3']) {
    fs.writeFileSync(path.join(dir, name), 'not really music');
    assert.equal(looksComplete(path.join(dir, name), 16), null, name);
  }
  assert.equal(looksComplete(path.join(dir, 'missing.flac'), 10), null);
});

test('complete: a FLAC that is mostly zeros is given up on at once', () => {
  const file = path.join(newDir(), 'zeros.flac');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(8 * 1024 * 1024)]));
  const t0 = Date.now();
  assert.equal(looksComplete(file, 8 * 1024 * 1024 + 4), null);
  assert.ok(Date.now() - t0 < 1500, 'took too long');
});

// A WAV header that promises `length` bytes of sound, and the sound.
function wav(length) {
  const h = Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(36 + length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.write('data', 36); h.writeUInt32LE(length, 40);
  return Buffer.concat([h, Buffer.alloc(length)]);
}

test('watcher: a half WAV waits and is handed over once when it is complete; a cut one is reported and waits', async () => {
  const dir = newDir();
  const waiting = [];
  const { w, got } = watch(dir, { giveUpMs: 1000, onWaiting: (f, reason) => waiting.push([path.basename(f), reason]) });
  try {
    const bytes = wav(200000);
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, bytes.subarray(0, 100000));
    await sleep(800);
    assert.equal(got.length, 0, 'handed over half written');
    fs.appendFileSync(file, bytes.subarray(100000));
    assert.ok(await until(() => got.length === 1));
    const cut = path.join(dir, 'cut.wav');
    fs.writeFileSync(cut, bytes.subarray(0, 100000));
    assert.ok(await until(() => waiting.length === 1));
    await sleep(1500);
    assert.deepEqual([waiting, got.length], [[['cut.wav', 'cut']], 1]);
    fs.appendFileSync(cut, bytes.subarray(100000));
    assert.ok(await until(() => got.length === 2));
    await sleep(600);
    assert.deepEqual(got.map((g) => [path.basename(g.f), g.again]), [['a.wav', false], ['cut.wav', false]]);
  } finally { w.stop(); }
});

test('watcher: a file that stays locked is reported once and handed over as soon as it opens', async () => {
  const dir = newDir();
  const file = path.join(dir, 'locked.mp3');
  const realOpen = fs.openSync;
  let locked = true;
  fs.openSync = (p, ...rest) => {
    if (locked && p === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realOpen(p, ...rest);
  };
  const waiting = [];
  const { w, got } = watch(dir, { giveUpMs: 500, onWaiting: (f) => waiting.push(f) });
  try {
    fs.writeFileSync(file, 'audio');
    assert.ok(await until(() => waiting.length === 1));
    await sleep(700);
    assert.deepEqual([waiting, got.length], [[file], 0]);
    locked = false;
    assert.ok(await until(() => got.length === 1));
  } finally { fs.openSync = realOpen; w.stop(); }
});

test('watcher: waits while the modified time changes or the file cannot be opened', async () => {
  const dir = newDir();
  const file = path.join(dir, 'locked.mp3');
  const realOpen = fs.openSync;
  let locked = true;
  fs.openSync = (p, ...rest) => {
    if (locked && p === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realOpen(p, ...rest);
  };
  const { w, got } = watch(dir);
  try {
    fs.writeFileSync(file, 'audio');
    await sleep(800);
    assert.equal(got.length, 0, 'handed over while locked');
    locked = false;
    assert.ok(await until(() => got.length === 1));
    const touched = path.join(dir, 'touched.mp3');
    fs.writeFileSync(touched, 'audio');
    for (let i = 0; i < 12; i++) { fs.utimesSync(touched, 1000 + i, 1000 + i); await sleep(80); }
    assert.equal(got.length, 1, 'handed over while still being written');
    assert.ok(await until(() => got.length === 2));
  } finally { fs.openSync = realOpen; w.stop(); }
});

for (const [label, out] of [['inside', (d) => path.dirname(d)], ['equal to', (d) => d]]) {
  test(`watcher: a songs folder ${label} an output folder is still watched; ignore() keeps our files out`, async () => {
    const dir = path.join(newDir(), 'songs');
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    let busy = true;
    const { w, got } = watch(dir, { recurse: true, outDir: [out(dir), path.join(dir, 'out')], isBusy: () => busy });
    try {
      fs.writeFileSync(path.join(dir, 'new.mp3'), 'audio');
      fs.writeFileSync(path.join(dir, 'ours.mp3'), 'audio'); // seen and ready during the run, ignored after
      fs.writeFileSync(path.join(dir, 'out', 'below.mp3'), 'audio');
      await sleep(800);
      w.ignore(path.join(dir, 'ours.mp3'));
      busy = false;
      assert.ok(await until(() => got.length >= 1));
      await sleep(600);
      assert.deepEqual(got.map((g) => path.basename(g.f)), ['new.mp3']);
    } finally { w.stop(); }
  });
}

// ---- quitting during a run ----
test('slot: idle() resolves only when the slot is free', async () => {
  const slot = createSlot();
  await slot.idle();
  const ctrl = slot.take();
  let free = false;
  const p = slot.idle().then(() => { free = true; });
  slot.release(null);
  await sleep(10);
  assert.equal(free, false);
  slot.release(ctrl);
  await p;
  assert.equal(free, true);
});

test('quit guard: passes when idle, holds once while busy, gives up after the timeout', async () => {
  const fake = (busy, idle, timeoutMs) => {
    const log = { prevented: 0, aborted: 0, quit: 0 };
    const guard = createQuitGuard({ isBusy: () => busy, abort: () => { log.aborted++; }, idle: () => idle, quit: () => { log.quit++; }, timeoutMs });
    return { log, ask: () => guard({ preventDefault: () => { log.prevented++; } }) };
  };
  const free = fake(false, Promise.resolve(), 4000);
  assert.equal(free.ask(), false);
  assert.deepEqual(free.log, { prevented: 0, aborted: 0, quit: 0 });

  let finish;
  const busy = fake(true, new Promise((r) => { finish = r; }), 60000);
  assert.equal(busy.ask(), true);
  assert.equal(busy.ask(), true);
  await sleep(20);
  assert.deepEqual(busy.log, { prevented: 2, aborted: 1, quit: 0 });
  finish();
  assert.ok(await until(() => busy.log.quit === 1));
  assert.equal(busy.ask(), false, 'our own quit passes');

  const stuck = fake(true, new Promise(() => {}), 50);
  stuck.ask();
  assert.ok(await until(() => stuck.log.quit === 1));
  assert.equal(stuck.ask(), false);
});

test('proc: a process that ignores the polite kill is ended', { skip: process.platform === 'win32' && 'kill is always forceful on Windows' }, async () => {
  const mark = path.join(tmp, 'stubborn');
  const ctrl = new AbortController();
  const code = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(mark)}, ''); setTimeout(() => {}, 30000);`;
  const running = run(process.execPath, ['-e', code], { signal: ctrl.signal });
  assert.ok(await until(() => fs.existsSync(mark)));
  const t0 = Date.now();
  ctrl.abort();
  const r = await running;
  assert.equal(r.aborted, true);
  assert.ok(Date.now() - t0 < 15000, 'was left running');
});

// ---- broken settings file ----
test('settings: a broken file is copied aside before it is overwritten', () => {
  const dir = newDir();
  const file = path.join(dir, 'settings.json');
  const base = settings.defaults(tmp);
  const backups = () => fs.readdirSync(dir).filter((n) => /^settings\.json\.broken-\d{8}-\d{6}$/.test(n));
  settings.save(file, base, {});
  fs.writeFileSync(file, '  \n');
  settings.save(file, base, {});
  assert.deepEqual(backups(), []);
  for (const broken of ['{"Presets": [', '[1]']) {
    for (const b of backups()) fs.rmSync(path.join(dir, b));
    fs.writeFileSync(file, broken);
    settings.save(file, base, { Format: 'flac' });
    settings.save(file, base, {});
    assert.equal(backups().length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups()[0]), 'utf8'), broken);
    assert.equal(settings.load(file, base).Format, 'flac');
  }
});

// ---- main.js with a stand-in for Electron ----
const handlers = {};
const appEvents = {};
const sent = [];
let quits = 0;
let mainWindow = null;
function loadMain() {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir);
  process.env.TC_DATA_DIR = dataDir;
  process.env.TC_NO_AUTOSTART = '1';
  const noop = () => {};
  class BrowserWindow {
    constructor() { mainWindow = this; this.webContents = { send: (channel, p) => sent.push({ channel, ...p }), setWindowOpenHandler: noop, on: noop }; }
    once() {}
    on() {}
    loadFile() {}
    isDestroyed() { return false; }
    static getAllWindows() { return [mainWindow]; }
  }
  const electron = {
    app: { isPackaged: false, getName: () => 'tc', getPath: () => tmp, getAppPath: () => path.join(__dirname, '..'), on: (n, fn) => { appEvents[n] = fn; }, whenReady: () => Promise.resolve(), quit: () => { quits++; } },
    BrowserWindow,
    ipcMain: { handle: (n, fn) => { handlers[n] = fn; } },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    Menu: { setApplicationMenu: noop, buildFromTemplate: noop },
    nativeTheme: {},
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    dialog: {}, shell: {}, clipboard: {}
  };
  const load = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? electron : load.call(this, request, ...rest); };
  watcherModule.createWatcher = (opts) => createWatcher({ ...opts, ...fast, giveUpMs: 1500 });
  try { return require('../main.js'); } finally { Module._load = load; }
}
const invoke = (name, arg) => handlers[name]({ sender: mainWindow.webContents }, arg);
const results = () => sent.filter((e) => e.type === 'result');

test('main: empty folders are refused, a grown file never replaces an output, our files are not songs, quit waits', { skip }, async () => {
  const main = loadMain();
  await main.start();
  try {
    const out = path.join(tmp, 'm-out');
    const songs = path.join(out, 'songs'); // inside the output folder, and the folder template writes back into it
    fs.mkdirSync(songs, { recursive: true });
    await invoke('settings:update', { In: songs, Out: out, WatchFolder: true, QualityCheck: 'off', FolderTemplate: '{genre}' });

    for (const [arg, text] of [[{ inDir: '  ', outDir: out }, 'ERROR: pick a songs folder.'], [{ inDir: songs, outDir: '' }, 'ERROR: pick an output folder.']]) {
      sent.length = 0;
      assert.deepEqual(await invoke('batch:start', arg), { ok: false });
      assert.deepEqual(sent.filter((e) => e.type === 'message').map((e) => [e.level, e.text]), [['error', text]]);
    }

    sent.length = 0;
    const done = () => sent.filter((e) => e.type === 'done').length;
    const texts = () => sent.filter((e) => e.type === 'message').map((e) => e.text);
    const whole = (name, args = []) => {
      const file = path.join(tmp, name);
      ff(['-f', 'lavfi', '-i', 'anoisesrc=d=10:a=0.3', '-ac', '2', '-metadata', 'genre=songs', '-metadata', 'title=Same', '-metadata', 'artist=M', ...args, file]);
      return fs.readFileSync(file);
    };
    // two sources with the same artist and title, arriving together
    const bytes = whole('pair.wav');
    for (const n of ['a.wav', 'b.wav']) fs.writeFileSync(path.join(songs, n), bytes);
    const outputs = ['M - Same.mp3', 'M - Same (2).mp3'].map((n) => path.join(songs, n));
    assert.ok(await until(() => done() === 1), JSON.stringify(sent));
    const before = outputs.map((f) => fs.readFileSync(f));
    sent.length = 0;
    fs.appendFileSync(path.join(songs, 'b.wav'), Buffer.alloc(200000, 1)); // a written source grows a lot
    const notice = 'b.wav grew after it was converted. If it was still being copied, delete the converted file and press START.';
    assert.ok(await until(() => texts().includes(notice)), JSON.stringify(sent));
    await sleep(1500);
    assert.deepEqual(texts(), [notice], 'no run and no "Watching: new file"');
    assert.equal(results().length + done(), 0);
    outputs.forEach((f, i) => assert.ok(fs.readFileSync(f).equals(before[i]), f));

    // a copy stalled past the give-up time is reported, not converted; it is converted when it went on
    for (const f of [...outputs, path.join(songs, 'a.wav'), path.join(songs, 'b.wav')]) fs.rmSync(f);
    sent.length = 0;
    const m4a = whole('late.m4a', ['-c:a', 'aac', '-b:a', '256k']);
    const late = path.join(songs, 'late.m4a');
    fs.writeFileSync(late, m4a.subarray(0, m4a.length - 150000));
    const partly = 'late.m4a looks only partly copied, so it was not converted. If the file is fine as it is, press START to convert it.';
    assert.ok(await until(() => texts().includes(partly)), JSON.stringify(sent));
    await sleep(500);
    assert.equal(results().length + done(), 0);
    fs.appendFileSync(late, m4a.subarray(m4a.length - 150000));
    assert.ok(await until(() => done() === 1), JSON.stringify(sent));
    await sleep(1500);
    assert.deepEqual(results().map((e) => e.status), ['OK']);
    assert.ok(results().every((e) => e.file === undefined), 'the window gets no paths');
    assert.deepEqual(fs.readdirSync(songs).sort(), ['M - Same.mp3', 'late.m4a']);

    // quit during a run: held back until the run has cleaned up
    const running = invoke('batch:start', { inDir: songs, outDir: path.join(tmp, 'm-quit') });
    let prevented = 0;
    appEvents['before-quit']({ preventDefault: () => { prevented++; } });
    assert.equal(prevented, 1);
    await running;
    assert.ok(await until(() => quits === 1));
    appEvents['before-quit']({ preventDefault: () => { prevented++; } });
    assert.equal(prevented, 1);
  } finally {
    appEvents['before-quit']({ preventDefault: () => {} });
  }
});
