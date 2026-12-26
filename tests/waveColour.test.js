'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { colourMono, colourWav } = require('../src/engine/waveColour');

const SR = 44100;
const sine = (hz, seconds = 1) => Float32Array.from({ length: Math.round(SR * seconds) }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / SR));
// mean r, g, b over the middle of the track (the edges ring)
function mean(rgb) {
  const n = rgb.length / 3;
  const out = [0, 0, 0];
  for (let i = 20; i < n - 20; i++) for (let k = 0; k < 3; k++) out[k] += rgb[i * 3 + k] / (n - 40);
  return out;
}

test('a low sine is mainly red, a mid sine green, a high sine blue', () => {
  for (const [hz, main] of [[60, 0], [500, 1], [10000, 2]]) {
    const m = mean(colourMono(sine(hz), SR));
    assert.ok(m[main] > 6, `${hz} Hz: ${m}`);
    for (let k = 0; k < 3; k++) if (k !== main) assert.ok(m[k] < 2, `${hz} Hz: ${m}`);
  }
});

test('silence has no colour', () => {
  const rgb = colourMono(new Float32Array(SR), SR);
  assert.strictEqual(rgb.length, 150 * 3);
  assert.ok(rgb.every((v) => v === 0));
});

test('the worker gives the same colours as the direct call, and an unreadable file gives none', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-colour-'));
  try {
    const mono = sine(60, 0.5);
    const data = Buffer.alloc(mono.length * 4);
    mono.forEach((v, i) => { const s = Math.round(v * 32767); data.writeInt16LE(s, i * 4); data.writeInt16LE(s, i * 4 + 2); });
    const head = Buffer.alloc(44);
    head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 4, 28);
    head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, Buffer.concat([head, data]));
    const direct = colourWav(file);
    assert.ok(mean(direct)[0] > 6);
    const viaWorker = await new Promise((resolve, reject) => {
      const w = new Worker(path.join(__dirname, '..', 'src', 'engine', 'waveColourWorker.js'), { workerData: { file } });
      w.once('message', resolve);
      w.once('error', reject);
    });
    assert.deepStrictEqual(viaWorker, direct);
    assert.strictEqual(colourWav(path.join(dir, 'missing.wav')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
