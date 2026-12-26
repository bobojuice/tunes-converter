'use strict';
// 2.9.0 review fixes: the watch's waiting files, cut FLAC, odd WAV headers, settings backups, out-of-phase colours,
// checks around each watch input, stubborn probes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findTools } = require('../src/engine/tools');
const settings = require('../src/engine/settings');
const { createWatcher } = require('../src/engine/watcher');
const { looksComplete } = require('../src/engine/complete');
const { readWavInfo, waveformPeaks } = require('../src/engine/playback');
const { colourWav } = require('../src/engine/waveColour');
const { convertOne } = require('../src/engine/convert');
const { runBatch } = require('../src/engine/batch');
const { NameAllocator } = require('../src/engine/naming');
const { run } = require('../src/engine/proc');

const tools = findTools({ appDir: path.join(__dirname, '..') });
const skip = tools ? false : 'ffmpeg/ffprobe not found';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-v290-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 20000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await sleep(30); }
  return true;
}
let dirs = 0;
const newDir = () => { const d = path.join(tmp, `d${++dirs}`); fs.mkdirSync(d); return d; };

// A 16-bit PCM WAV of `data`.
function wav(data, channels = 2, rate = 44100) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE((rate * channels * 2) >>> 0, 28);
  h.writeUInt16LE((channels * 2) & 0xffff, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test('watcher: a file that goes on while it waits for a run has to settle again', async () => {
  const dir = newDir();
  const got = [];
  let busy = true;
  const stableMs = 600;
  const w = createWatcher({ dir, isBusy: () => busy, onFiles: (files) => got.push(...files.map((f) => ({ name: path.basename(f), at: Date.now() }))), stableMs, unsureMs: stableMs, pollMs: 100, tickMs: 50 });
  try {
    const [grows, goes, stays] = ['grows.mp3', 'goes.mp3', 'stays.mp3'].map((n) => path.join(dir, n));
    for (const f of [grows, goes, stays]) fs.writeFileSync(f, 'a'.repeat(100000));
    await sleep(1500); // all three are ready by now
    fs.appendFileSync(grows, 'b'.repeat(20000)); // less than the watch takes for a continued copy
    fs.rmSync(goes);
    const t0 = Date.now();
    busy = false;
    assert.ok(await until(() => got.length === 2));
    assert.deepEqual(got.map((g) => g.name), ['stays.mp3', 'grows.mp3']);
    assert.ok(got[1].at - t0 >= stableMs, 'handed over before it settled');
    fs.writeFileSync(goes, 'a'.repeat(100000)); // it was never handed over, so it is still new
    assert.ok(await until(() => got.length === 3));
    assert.equal(got[2].name, 'goes.mp3');
  } finally { w.stop(); }
});

test('watcher: an empty file is reported once and never handed over', async () => {
  const dir = newDir();
  const got = [];
  const waiting = [];
  const w = createWatcher({ dir, onFiles: (files) => got.push(...files), onWaiting: (f, reason) => waiting.push(reason), stableMs: 200, giveUpMs: 400, pollMs: 100, tickMs: 50 });
  try {
    fs.writeFileSync(path.join(dir, 'empty.wav'), '');
    assert.ok(await until(() => waiting.length === 1));
    await sleep(800);
    assert.deepEqual([waiting, got], [['cut'], []]);
  } finally { w.stop(); }
});

test('complete: a FLAC without its last frame is cut short', { skip }, () => {
  const dir = newDir();
  for (const [name, args] of [['16.flac', []], ['24.flac', ['-sample_fmt', 's32']]]) {
    const file = path.join(dir, name);
    const made = spawnSync(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.3:r=44100', '-ac', '2', ...args, file], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const probed = spawnSync(tools.ffprobe, ['-v', 'error', '-show_entries', 'packet=pos', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    const frames = probed.stdout.split(/\s+/).filter(Boolean).map((l) => parseInt(l, 10));
    assert.ok(frames.length > 10, probed.stdout);
    const bytes = fs.readFileSync(file);
    assert.equal(looksComplete(file, bytes.length), true, name);
    const cut = path.join(dir, `cut-${name}`);
    const n = frames[frames.length - 1];
    fs.writeFileSync(cut, bytes.subarray(0, n));
    assert.equal(looksComplete(cut, n), false, name);
  }
});

test('playback and colours: an absurd WAV header is refused', async () => {
  const dir = newDir();
  const read = (channels, rate) => {
    const file = path.join(dir, `${channels}-${rate}.wav`);
    fs.writeFileSync(file, wav(Buffer.alloc(4000), channels, rate));
    const fd = fs.openSync(file, 'r');
    try { return { file, info: readWavInfo(fd) }; } finally { fs.closeSync(fd); }
  };
  for (const [channels, rate] of [[2, 4294967295], [2, 768001], [33, 44100]]) {
    const r = read(channels, rate);
    assert.equal(r.info, null, `${channels} ${rate}`);
    assert.equal(colourWav(r.file), null);
    assert.equal((await waveformPeaks(r.file)).peaks.length, 0);
  }
  for (const rate of [999, 192001]) {
    const r = read(2, rate); // still playable, with the plain waveform
    assert.ok(r.info);
    assert.equal(colourWav(r.file), null, String(rate));
  }
});

test('settings: two broken files in the same second are both kept', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 3, 4, 5) });
  const dir = newDir();
  const file = path.join(dir, 'settings.json');
  const base = settings.defaults(tmp);
  for (const broken of ['{"a', '{"b', '{"c']) {
    fs.writeFileSync(file, broken);
    settings.save(file, base, {});
  }
  const names = ['', '-2', '-3'].map((s) => `settings.json.broken-20260102-030405${s}`);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['settings.json', ...names]);
  assert.deepEqual(names.map((n) => fs.readFileSync(path.join(dir, n), 'utf8')), ['{"a', '{"b', '{"c']);
});

test('colours: out-of-phase stereo is coloured like the left channel', () => {
  const dir = newDir();
  const colours = (name, right) => {
    const data = Buffer.alloc(44100 * 4);
    for (let i = 0; i < 44100; i++) {
      const s = Math.round(16000 * Math.sin(2 * Math.PI * 500 * i / 44100));
      data.writeInt16LE(s, i * 4);
      data.writeInt16LE(right * s, i * 4 + 2);
    }
    const file = path.join(dir, name);
    fs.writeFileSync(file, wav(data));
    return colourWav(file);
  };
  const inverted = colours('inverted.wav', -1);
  assert.ok(inverted.some((v) => v > 0), 'no colour');
  assert.deepEqual(inverted, colours('same.wav', 1));
});

// chmod stands in for a Windows copy lock: it leaves size and mtime alone.
const noLock = process.platform === 'win32' || (process.getuid && process.getuid() === 0) ? 'cannot make a file unreadable here' : false;

// A watch over a new folder that collects the handed-over names; `busy` starts true.
function watch() {
  const w = { dir: newDir(), got: [], busy: true };
  Object.assign(w, createWatcher({ dir: w.dir, isBusy: () => w.busy, onFiles: (files) => { w.got.push(...files.map((f) => path.basename(f))); }, stableMs: 600, unsureMs: 600, pollMs: 100, tickMs: 50 }));
  return w;
}

test('watcher: a queued file that got locked waits until it opens', { skip: noLock }, async () => {
  const w = watch();
  try {
    const file = path.join(w.dir, 'locked.mp3');
    fs.writeFileSync(file, 'a'.repeat(100000));
    await sleep(1500); // ready by now
    fs.chmodSync(file, 0);
    w.busy = false;
    await sleep(1000);
    assert.deepEqual(w.got, []);
    fs.chmodSync(file, 0o644);
    assert.ok(await until(() => w.got.length === 1));
  } finally { w.stop(); }
});

test('watcher: a queued file that grows, vanishes and comes back is handed over', async () => {
  const w = watch();
  try {
    const file = path.join(w.dir, 'back.mp3');
    fs.writeFileSync(file, 'a'.repeat(100000));
    await sleep(1500);
    fs.appendFileSync(file, 'a'.repeat(70000));
    await sleep(300); // noticed, not settled yet
    fs.rmSync(file);
    await sleep(300);
    fs.writeFileSync(file, 'a'.repeat(100000));
    w.busy = false;
    assert.ok(await until(() => w.got.length === 1, 5000));
  } finally { w.stop(); }
});

test('watcher: stillReady takes a changed or vanished file back', async () => {
  const w = watch();
  try {
    const [changes, goes] = ['changes.mp3', 'goes.mp3'].map((n) => path.join(w.dir, n));
    for (const f of [changes, goes]) fs.writeFileSync(f, 'a'.repeat(100000));
    await sleep(1500);
    w.busy = false;
    assert.ok(await until(() => w.got.length === 2));
    w.busy = true; // the run
    assert.equal(w.stillReady(changes), true);
    assert.equal(w.stillReady(path.join(w.dir, 'never-seen.mp3')), true);
    fs.truncateSync(changes, 50000);
    fs.rmSync(goes);
    assert.equal(w.stillReady(changes), false);
    assert.equal(w.stillReady(changes), false); // now waiting
    assert.equal(w.stillReady(goes), false);
    fs.writeFileSync(goes, 'a'.repeat(100000));
    w.busy = false;
    assert.ok(await until(() => w.got.length === 4));
    assert.deepEqual(w.got.slice(2).sort(), ['changes.mp3', 'goes.mp3']);
  } finally { w.stop(); }
});

const quiet = () => ({ ...settings.defaults(tmp), Format: 'wav', QualityCheck: 'off', HealthCheck: false });
const tone = (dir) => { const f = path.join(dir, 'tone.wav'); fs.writeFileSync(f, wav(Buffer.alloc(44100 * 4, 1))); return f; };
// True for the first `n` questions.
const holds = (n) => { let asked = 0; return () => ++asked <= n; };

test('convertOne: a source that no longer verifies gets no output', { skip }, async () => {
  const file = tone(newDir());
  const convert = (outDir, verify) => convertOne({ file, outDir, tools, settings: quiet(), allocator: new NameAllocator(), signal: new AbortController().signal, verify });
  for (const n of [0, 1]) { // before converting, and before the output is put in place
    const out = newDir();
    const res = await convert(out, holds(n));
    assert.deepEqual([res.status, res.changed, res.file], ['SKIP', true, undefined]);
    assert.deepEqual(fs.readdirSync(out), []);
  }
  const failed = await convert(path.join(tmp, 'no-such-folder'), holds(1)); // ffmpeg cannot write there
  assert.deepEqual([failed.status, failed.changed], ['SKIP', true]);
  const out = newDir();
  assert.equal((await convert(out, () => true)).status, 'OK');
  assert.deepEqual(fs.readdirSync(out), ['tone.wav']);
});

test('runBatch: a changed source gets no output and no second copy', { skip }, async () => {
  const file = tone(newDir());
  const go = async (verify) => {
    const [out, second] = [newDir(), newDir()];
    const events = [];
    const written = [];
    const r = await runBatch({ outDir: out, inputs: [file], settings: { ...quiet(), SecondFormat: 'flac', SecondOut: second }, tools, signal: new AbortController().signal, verify, onEvent: (e) => events.push(e), onWritten: (w) => written.push(w) });
    return { r, out: fs.readdirSync(out), second: fs.readdirSync(second), results: events.filter((e) => e.type === 'result'), written };
  };
  const bad = await go(holds(1));
  assert.deepEqual([bad.out, bad.second, bad.written, bad.results.length], [[], [], [], 1]);
  assert.deepEqual([bad.results[0].status, bad.results[0].play, bad.r.counts.SKIP], ['SKIP', '', 1]);
  const late = await go(holds(2)); // changes between the two copies
  assert.deepEqual([late.out, late.second], [['tone.wav'], []]);
  const asked = [];
  const good = await go((f) => { asked.push(f); return true; });
  assert.deepEqual([good.out, good.second], [['tone.wav'], ['tone.flac']]);
  assert.deepEqual(asked, [file, file, file, file]);
});

test('run: killSignal ends a process that ignores the polite kill at once', async () => {
  const c = new AbortController();
  const ready = path.join(newDir(), 'ready');
  const code = `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`;
  const done = run(process.execPath, ['-e', code], { signal: c.signal, killSignal: 'SIGKILL' });
  assert.ok(await until(() => fs.existsSync(ready)));
  const t0 = Date.now();
  c.abort();
  assert.equal((await done).aborted, true);
  assert.ok(Date.now() - t0 < 1500, 'waited for the forced kill');
});

test('colours: an out-of-phase passage keeps its colours', () => {
  const data = Buffer.alloc(4 * 44100 * 4);
  for (let i = 0; i < 4 * 44100; i++) {
    const s = Math.round(16000 * Math.sin(2 * Math.PI * 500 * i / 44100));
    data.writeInt16LE(s, i * 4);
    data.writeInt16LE(i < 2 * 44100 ? s : -s, i * 4 + 2);
  }
  const file = path.join(newDir(), 'half.wav');
  fs.writeFileSync(file, wav(data));
  const c = colourWav(file);
  assert.equal(c.length, 4 * 150 * 3);
  for (const [from, to] of [[10, 290], [310, 590]]) {
    for (let col = from; col < to; col++) assert.ok(c[col * 3] || c[col * 3 + 1] || c[col * 3 + 2], `no colour at column ${col}`);
  }
});
