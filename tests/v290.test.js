'use strict';
// 2.9.0 review fixes: the watch's waiting files, cut FLAC, odd WAV headers, settings backups, out-of-phase colours.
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
