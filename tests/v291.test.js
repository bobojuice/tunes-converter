'use strict';
// Scratching in the playback preview: the slice of decoded audio the window may ask for, and the servo that follows the hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findTools } = require('../src/engine/tools');
const { createPlayer } = require('../src/engine/playback');
const { ScratchServo, hermite, pointerToCtxFrame, MAX_SPEED } = require('../src/renderer/audio/scratch');

const tools = findTools({ appDir: path.join(__dirname, '..') });
const skip = tools ? false : 'ffmpeg/ffprobe not found';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-v291-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A source file whose channel c holds the sample value (c + 1) * 1000 + frame % 100.
const RATE = 8000;
function source(name, channels, frames) {
  const data = Buffer.alloc(frames * channels * 2);
  for (let f = 0; f < frames; f++) for (let c = 0; c < channels; c++) data.writeInt16LE((c + 1) * 1000 + (f % 100), (f * channels + c) * 2);
  const raw = path.join(tmp, `${name}.raw`);
  const out = path.join(tmp, `${name}.wav`);
  fs.writeFileSync(raw, data);
  const r = spawnSync(tools.ffmpeg, ['-v', 'error', '-f', 's16le', '-ar', String(RATE), '-ac', String(channels), '-i', raw, '-c:a', 'pcm_s16le', '-y', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return out;
}
async function prepared(t, channels, frames) {
  const player = createPlayer({ tempBase: tmp });
  t.after(() => player.dispose());
  const r = await player.prepare(tools.ffmpeg, source(`c${channels}-${frames}`, channels, frames));
  assert.equal(r.ok, true, r.error);
  return { player, token: r.token };
}
const samples = (r) => Array.from(new Int16Array(r.data));

test('pcm slice: stereo values, bounds and clipping at the end', { skip }, async (t) => {
  const { player, token } = await prepared(t, 2, 1000);
  const r = player.pcm(token, 10, 3);
  assert.deepEqual([r.rate, r.channels, r.totalFrames, r.start], [RATE, 2, 1000, 10]);
  assert.ok(r.data instanceof ArrayBuffer);
  assert.deepEqual(samples(r), [1010, 2010, 1011, 2011, 1012, 2012]);
  assert.equal(samples(player.pcm(token, 998, 50)).length, 4);
  assert.equal(player.pcm(token, -500, 2).start, 0);
  assert.equal(player.pcm(token, 10.9, 2.9).data.byteLength, 8);
});

test('pcm slice: at most 60 seconds', { skip }, async (t) => {
  const { player, token } = await prepared(t, 1, 61 * RATE);
  const r = player.pcm(token, 0, 1e12);
  assert.equal(r.channels, 1);
  assert.equal(r.data.byteLength, 60 * RATE * 2);
  assert.deepEqual(samples(player.pcm(token, 100, 2)), [1000, 1001]);
});

test('pcm slice: more than two channels gives the first two', { skip }, async (t) => {
  const { player, token } = await prepared(t, 6, 500);
  const r = player.pcm(token, 1, 2);
  assert.equal(r.channels, 2);
  assert.deepEqual(samples(r), [1001, 2001, 1002, 2002]);
});

test('pcm slice: bad token and junk numbers give null', { skip }, async (t) => {
  const { player, token } = await prepared(t, 2, 200);
  for (const bad of ['', 'x', '0'.repeat(24), null, undefined, 5, {}]) assert.equal(player.pcm(bad, 0, 10), null);
  for (const [start, frames] of [[NaN, 10], [0, NaN], [Infinity, 10], [0, Infinity], ['0', 10], [0, '10'], [null, 10], [0, undefined],
    [0, 0], [0, -5], [0, 0.5], [200, 10], [1e12, 10]]) assert.equal(player.pcm(token, start, frames), null, `${start}, ${frames}`);
  player.stop();
  assert.equal(player.pcm(token, 0, 10), null);
});

const CTX = 48000;
const SRC = 44100;
const run = (servo, frames) => { for (let i = 0; i < frames; i++) servo.process(); };

test('servo: follows a target forwards and backwards, then settles', () => {
  const s = new ScratchServo(SRC, CTX);
  s.begin(100000, 0);
  let time = 0;
  const sweep = (from, to) => { // the hand moves for half a second, one event every 16 ms
    let fastest = 0;
    for (let k = 1; k <= 30; k++) {
      assert.equal(s.target(from + (to - from) * k / 30, time + 768), true);
      for (let i = 0; i < 768; i++) { s.process(); if (Math.abs(s.speed) > Math.abs(fastest)) fastest = s.speed; }
      time += 768;
    }
    return fastest;
  };
  assert.ok(sweep(100000, 122050) > 0.8);
  assert.ok(Math.abs(s.pos - 122050) < 0.05 * SRC, `forwards: ${s.pos}`);
  assert.ok(sweep(122050, 80000) < -1.5);
  assert.ok(Math.abs(s.pos - 80000) < 0.1 * SRC, `backwards: ${s.pos}`);
  run(s, CTX / 4);
  assert.ok(Math.abs(s.pos - 80000) < 0.5, `settled: ${s.pos}`);
  assert.ok(Math.abs(s.speed) < 1e-6, `still: ${s.speed}`);
});

test('servo: a steady hand gives a steady speed when events arrive late, one screen frame apart', () => {
  const s = new ScratchServo(SRC, CTX);
  s.begin(0, 0);
  const gap = 800; // 16.7 ms
  const late = 240; // each event reaches the servo 5 ms after its own time stamp
  let slowest = Infinity; let fastest = -Infinity; let k = 1;
  for (let now = 0; now < CTX; now++) {
    if (now >= k * gap + late) { s.target(k * gap * (SRC / CTX), k * gap); k++; }
    s.process();
    if (now > CTX / 4) { slowest = Math.min(slowest, s.speed); fastest = Math.max(fastest, s.speed); }
  }
  assert.ok(slowest > 0.95 && fastest < 1.05, `speed ${slowest} to ${fastest}`);
});

test('servo: never faster than its limit, and refuses an older time', () => {
  const s = new ScratchServo(SRC, CTX);
  s.begin(0, 1000);
  assert.equal(s.target(1e7, 1100), true);
  assert.equal(s.target(5, 900), false);
  for (let i = 0; i < 4000; i++) { s.process(); assert.ok(Math.abs(s.speed) <= MAX_SPEED + 1e-9); }
});

test('hermite reads between samples; pointer times land on the audio clock', () => {
  const pcm = Float32Array.from([0, 0, 1, -1, 2, -2, 3, -3]);
  assert.equal(hermite(pcm, 1.5, 0, 4), 1.5);
  assert.equal(hermite(pcm, 1.5, 1, 4), -1.5);
  assert.equal(hermite(pcm, -10, 0, 4), 0);
  assert.equal(pointerToCtxFrame(900, 1000, 2, 1000), 1900);
  assert.equal(pointerToCtxFrame(undefined, 1000, 2, 1000), 2000);
  assert.equal(pointerToCtxFrame(0, 10000, 1, 1000), 0);
});
