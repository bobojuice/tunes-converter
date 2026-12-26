'use strict';
// RGB waveform colours (pure maths, no DOM). 150 columns per second, 3 bits each of red (low), green (mid) and blue
// (high) per column. Each channel is a zero-phase FIR filter whose windowed level is divided by a reference level and
// quantised with fixed thresholds.
const fs = require('fs');
const { readWavInfo, MAX_COLOUR_SECONDS: MAX_SECONDS } = require('./playback');

const COLS_PER_SEC = 150;
const SUB = 6; // sub-blocks per column
const MAX_FRAMES = 100 * 1000 * 1000; // bounds memory for high sample rates (4 bytes per frame)
const FREQS = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
// Colour curves (W_COL), reference curves (N_NORM) and quantiser thresholds (RGB_T) per channel, on the FREQS grid.
const W_COL = [[1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.02, 0], [1, 0.226, 0], [0.857, 0.462, 0], [0.429, 0.619, 0], [0.143, 0.885, 0], [0.036, 1, 0], [0, 1, 0.034], [0, 1, 0.155], [0, 1, 0.177], [0, 0.88, 0.259], [0, 0.88, 0.494], [0, 0.651, 0.597], [0, 0.651, 1], [0, 0.748, 1], [0, 0.619, 1], [0, 0.556, 1], [0, 0.456, 1], [0, 0.226, 1], [0, 0.226, 1], [0, 0.06, 1], [0, 0.06, 1], [0, 0.06, 1], [0, 0.06, 1], [0, 0.06, 1]];
const N_NORM = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0.25, 0], [1, 1, 0], [1, 1, 0], [1, 1, 0], [0, 1, 0], [0, 1, 0], [0, 1, 0], [0, 1, 1], [0, 1, 1], [0, 1, 1], [0, 1, 1], [0, 0.875, 1], [0, 1, 1], [0, 1, 1], [0, 0.75, 0.75], [0, 1, 0.5625], [0, 0.625, 1], [0, 1, 0.625], [0, 1, 0.625], [0, 1, 0.625], [0, 1, 0.625], [0, 1, 0.625], [0, 1, 0.625]];
const RGB_T = [[0.123, 0.27, 0.3923, 0.5192, 0.6002, 0.6722, 0.9], [0.201, 0.37, 0.53, 0.6, 0.638, 0.861, 0.909], [0.114, 0.2088, 0.3234, 0.4348, 0.5418, 0.6318, 0.7297]];

const LF = FREQS.map((f) => Math.log2(f));
function interp(table, j, f) { // np.interp on log2 frequency, clamped at both ends
  const lf = Math.log2(Math.max(f, 1e-6));
  if (lf <= LF[0]) return table[0][j];
  if (lf >= LF[LF.length - 1]) return table[table.length - 1][j];
  let i = 1;
  while (LF[i] < lf) i++;
  const t = (lf - LF[i - 1]) / (LF[i] - LF[i - 1]);
  return table[i - 1][j] + t * (table[i][j] - table[i - 1][j]);
}

const kernelLength = (sr) => Math.round(2048 * sr / 44100);

// Zero-phase FIR with magnitude response `table[.][j]`: irfft of the real response, rolled by n/2 (centred).
const kernelCache = new Map();
function kernels(sr, table, tag) {
  const key = `${tag}:${sr}`;
  if (kernelCache.has(key)) return kernelCache.get(key);
  const n = kernelLength(sr);
  const half = Math.floor(n / 2);
  const cosT = new Float64Array(n);
  for (let i = 0; i < n; i++) cosT[i] = Math.cos(2 * Math.PI * i / n);
  const out = [];
  for (let j = 0; j < 3; j++) {
    const Wk = new Float64Array(half + 1);
    for (let k = 0; k <= half; k++) Wk[k] = interp(table, j, k * sr / n);
    const h = new Float64Array(n);
    for (let t = 0; t < n; t++) {
      let s = Wk[0];
      const kmax = n % 2 === 0 ? half - 1 : half;
      for (let k = 1; k <= kmax; k++) s += 2 * Wk[k] * cosT[(k * t) % n];
      if (n % 2 === 0) s += Wk[half] * cosT[(half * t) % n];
      h[t] = s / n;
    }
    const r = new Float64Array(n); // np.roll(h, n // 2)
    for (let i = 0; i < n; i++) r[(i + half) % n] = h[i];
    out.push(r);
  }
  kernelCache.set(key, out);
  return out;
}

// ---- FFT (radix-2, in place, split re/im) ----
const twCache = new Map();
function twiddles(N) {
  let t = twCache.get(N);
  if (!t) {
    const c = new Float64Array(N / 2), s = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) { c[i] = Math.cos(2 * Math.PI * i / N); s[i] = -Math.sin(2 * Math.PI * i / N); }
    t = { c, s };
    twCache.set(N, t);
  }
  return t;
}
function fft(re, im, inverse) {
  const N = re.length;
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  const { c, s } = twiddles(N);
  const sg = inverse ? -1 : 1;
  for (let len = 2; len <= N; len <<= 1) {
    const h = len >> 1, step = N / len;
    for (let i = 0; i < N; i += len) {
      for (let k = 0, w = 0; k < h; k++, w += step) {
        const wr = c[w], wi = sg * s[w];
        const a = i + k, b = a + h;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}

// "same"-mode convolution of x with each kernel (FFT overlap-save), reduced on the fly to the peak of |y| in every
// block [bounds[c], bounds[c + 1]). `energy` of the result = mean of y^2 per block for the first kernel.
function filteredPeaks(x, ks, bounds) {
  const n = ks[0].length;
  const cols = bounds.length - 1;
  const off = (n - 1) >> 1;
  let N = 1;
  while (N < Math.max(4 * n, 8192)) N <<= 1;
  const hop = N - (n - 1);
  const K = ks.map((k) => { const re = new Float64Array(N), im = new Float64Array(N); re.set(k); fft(re, im, false); return { re, im }; });
  const peaks = ks.map(() => new Float32Array(cols));
  const en = new Float64Array(cols);
  const len = x.length;
  const re = new Float64Array(N), im = new Float64Array(N), yr = new Float64Array(N), yi = new Float64Array(N);
  let col = 0;
  // Output sample i = o - off of the full convolution; full[o] needs x[o - n + 1 .. o]. Blocks cover full[o0 .. o0 + hop).
  const oEnd = off + len;
  for (let o0 = off; o0 < oEnd; o0 += hop) {
    const s0 = o0 - (n - 1);
    for (let i = 0; i < N; i++) { const p = s0 + i; re[i] = p >= 0 && p < len ? x[p] : 0; im[i] = 0; }
    fft(re, im, false);
    const outEnd = Math.min(o0 + hop, oEnd);
    for (let k = 0; k < ks.length; k++) {
      const Kr = K[k].re, Ki = K[k].im;
      for (let i = 0; i < N; i++) { yr[i] = re[i] * Kr[i] - im[i] * Ki[i]; yi[i] = re[i] * Ki[i] + im[i] * Kr[i]; }
      fft(yr, yi, true);
      const pk = peaks[k];
      let c = col;
      for (let o = o0; o < outEnd; o++) {
        const i = o - off;
        while (c < cols - 1 && i >= bounds[c + 1]) c++;
        const a = Math.abs(yr[o - s0]);
        if (a > pk[c]) pk[c] = a;
        if (k === 0) en[c] += a * a;
      }
    }
    // advance the shared block cursor to the first block that can still receive samples
    while (col < cols - 1 && outEnd - off >= bounds[col + 1]) col++;
  }
  for (let c = 0; c < cols; c++) { const w = bounds[c + 1] - bounds[c]; en[c] = w > 0 ? en[c] / w : 0; }
  peaks.energy = en;
  return peaks;
}

// Per-column signals F: sR = low band RMS*sqrt2 over the long window, mG = mid peak over its window, pR / pG / pB =
// single-column peaks of the colour filters, nR / nG / nB = normaliser peaks.
//   R = Q(sR / max(sR, mG, pB, nR)),  G = Q(pG / max(pR, pB, nG)),  B = Q(pB / max(sR, mG, pB, nB))   (Q: #{ j : T[k][j] <= x })
function rgbOf(F, T = RGB_T) {
  const n = F.sR.length;
  const out = new Uint8Array(n * 3);
  const q = (x, t) => { let r = 0; for (let j = 0; j < 7; j++) if (x >= t[j]) r++; return r; };
  for (let i = 0; i < n; i++) {
    const sR = F.sR[i], mG = F.mG[i], pR = F.pR[i], pG = F.pG[i], pB = F.pB[i];
    const dR = Math.max(sR, mG, pB, F.nR[i], 1e-12);
    const dG = Math.max(pR, pB, F.nG[i], 1e-12);
    const dB = Math.max(sR, mG, pB, F.nB[i], 1e-12);
    out[i * 3] = q(sR / dR, T[0]);
    out[i * 3 + 1] = q(pG / dG, T[1]);
    out[i * 3 + 2] = q(pB / dB, T[2]);
  }
  return out;
}
// Windowed reductions over sub-block series s (6 per column): peak or RMS*sqrt2 of the per-sub-block mean squares, over
// sub-blocks [6c - a, 6c + 6 + b) clamped to the track.
function winPeak(s, cols, a, b) {
  const o = new Float32Array(cols), ns = s.length;
  for (let c = 0; c < cols; c++) {
    const lo = Math.max(0, c * SUB - a), hi = Math.min(ns, c * SUB + SUB + b);
    let m = 0;
    for (let i = lo; i < hi; i++) if (s[i] > m) m = s[i];
    o[c] = m;
  }
  return o;
}
function winRms(s, cols, a, b) {
  const o = new Float32Array(cols), ns = s.length;
  for (let c = 0; c < cols; c++) {
    const lo = Math.max(0, c * SUB - a), hi = Math.min(ns, c * SUB + SUB + b);
    let m = 0;
    for (let i = lo; i < hi; i++) m += s[i];
    o[c] = Math.sqrt(2 * m / Math.max(1, hi - lo));
  }
  return o;
}
// Column signals for rgbOf from the sub-block outputs of the six filters (P: peaks of [cR cG cB nR nG nB], en = mean y_R^2).
function colourSignals(P, en, cols) {
  return {
    sR: winRms(en, cols, 15, 12), mG: winPeak(P[1], cols, 2, 1),
    pR: winPeak(P[0], cols, 0, 0), pG: winPeak(P[1], cols, 0, 0), pB: winPeak(P[2], cols, 0, 0),
    nR: winPeak(P[3], cols, 3, 2), nG: winPeak(P[4], cols, 0, 0), nB: winPeak(P[5], cols, 0, 0),
  };
}

// mono: (L+R)/2 samples. Returns Uint8Array(cols * 3), each value 0..7.
function colourMono(mono, sr) {
  const cols = Math.ceil(mono.length / (sr / COLS_PER_SEC) - 1e-9);
  const sb = new Int32Array(cols * SUB + 1);
  for (let i = 0; i <= cols * SUB; i++) sb[i] = Math.min(mono.length, Math.round(i * sr / (COLS_PER_SEC * SUB)));
  sb[cols * SUB] = mono.length;
  const P = filteredPeaks(mono, [...kernels(sr, W_COL, 'col'), ...kernels(sr, N_NORM, 'norm')], sb);
  return rgbOf(colourSignals(P, P.energy, cols));
}

// Mono mix (first two channels) of a 16-bit PCM WAV, or null when unreadable, too long or at an implausible sample
// rate. Where the two channels cancel each other (out of phase) the left one is used. The file is closed again before
// the samples are returned.
function readMono(wavFile) {
  const fd = fs.openSync(wavFile, 'r');
  try {
    const info = readWavInfo(fd);
    if (!info) return null;
    const { channels, rate, dataStart, frames } = info;
    if (rate > 192000 || rate < 1000) return null; // the filter kernels grow with the rate
    if (frames > MAX_FRAMES || frames / rate > MAX_SECONDS) return null;
    const frameBytes = channels * 2;
    const mono = new Float32Array(frames);
    const buf = Buffer.alloc(65536 * frameBytes);
    const second = channels > 1 ? 2 : 0;
    let mixE = 0;
    let chE = 0;
    // Fills `mono` from the left channel and the one `right` bytes after it (0: the left alone); false on a short read.
    const fill = (right) => {
      for (let f = 0; f < frames;) {
        const got = Math.floor(fs.readSync(fd, buf, 0, Math.min(buf.length, (frames - f) * frameBytes), dataStart + f * frameBytes) / frameBytes);
        if (got <= 0) return false;
        for (let i = 0; i < got; i++, f++) {
          const at = i * frameBytes;
          const l = buf.readInt16LE(at);
          const r = right ? buf.readInt16LE(at + right) : l;
          mono[f] = (l + r) / 65536;
          mixE += (l + r) * (l + r);
          chE += l * l + r * r;
        }
      }
      return true;
    };
    if (!fill(second)) return null;
    // mix energy (mixE / 4) under 1% of the average channel energy (chE / 2)
    if (second && chE > 0 && mixE < 0.02 * chE && !fill(0)) return null;
    return { mono, rate };
  } finally {
    fs.closeSync(fd);
  }
}

// Returns the colours of a WAV file, or null. Never throws.
function colourWav(wavFile) {
  try {
    const w = readMono(wavFile);
    return w && w.mono.length ? colourMono(w.mono, w.rate) : null;
  } catch {
    return null;
  }
}

module.exports = { COLS_PER_SEC, MAX_SECONDS, colourMono, colourWav };
