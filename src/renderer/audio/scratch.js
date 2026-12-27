'use strict';
// The maths of scratching, shared by the window, the audio worklet and the tests: where the reader should be, what the
// track sounds like there, and when a pointer event happened on the audio clock.
// Scratch targets use context-frame timestamps and source-frame positions. The reader runs SCRATCH_DELAY behind the
// hand, which must be longer than the gap between pointer events (17 ms at 60 Hz) or the sound warbles.
(function (root) {
  const SCRATCH_DELAY = 0.030, SPIN_UP = 0.120, STOP = 0.060, MAX_SPEED = 32;
  class ScratchServo {
    constructor(srcRate, ctxRate, capacity = 2048) {
      this.srcRate = srcRate; this.ctxRate = ctxRate; this.ratio = srcRate / ctxRate;
      this.delay = Math.round(SCRATCH_DELAY * ctxRate);
      this.times = new Float64Array(capacity); this.targets = new Float64Array(capacity); this.capacity = capacity;
      this.decay = Math.exp(-250 / ctxRate); this.omega = 250 / ctxRate;
      this.begin(0, 0);
    }
    begin(pos, time) {
      this.pos = pos; this.speed = 0; this.time = time; this.head = 0; this.count = 1;
      this.times[0] = time - this.delay; this.targets[0] = pos;
      this.releasing = false; this.releaseLeft = 0;
    }
    // Timestamps must be monotonic. Returns false when the bounded queue is full.
    target(pos, time) {
      const last = (this.head + this.count - 1) % this.capacity;
      if (time < this.times[last]) return false;
      if (time === this.times[last]) { this.targets[last] = pos; return true; }
      if (this.count === this.capacity) return false;
      const i = (last + 1) % this.capacity;
      this.times[i] = time; this.targets[i] = pos; this.count++; return true;
    }
    end(resume, tempo) {
      this.releasing = true; this.releaseLeft = Math.max(1, Math.round((resume ? SPIN_UP : STOP) * this.ctxRate));
      this.releaseTarget = resume ? tempo : 0;
      this.releaseStep = (this.releaseTarget - this.speed) / this.releaseLeft;
    }
    process() {
      if (this.releasing) {
        if (this.releaseLeft > 0) { this.speed += this.releaseStep; if (--this.releaseLeft === 0) this.speed = this.releaseTarget; }
        this.pos += this.speed * this.ratio; this.time++; return this.pos;
      }
      const t = this.time - this.delay;
      while (this.count > 1 && this.times[(this.head + 1) % this.capacity] <= t) {
        this.head = (this.head + 1) % this.capacity; this.count--;
      }
      let target = this.targets[this.head];
      if (this.count > 1 && t > this.times[this.head]) {
        const next = (this.head + 1) % this.capacity;
        target += (this.targets[next] - target) * (t - this.times[this.head]) / (this.times[next] - this.times[this.head]);
      }
      // Exact critically damped update for a held target, then clamp source speed.
      const err = this.pos - target, v = this.speed * this.ratio;
      const k = v + this.omega * err;
      const nextErr = (err + k) * this.decay;
      let step = target + nextErr - this.pos;
      const limit = MAX_SPEED * this.ratio;
      if (step > limit) step = limit; else if (step < -limit) step = -limit;
      this.pos += step;
      let nextV = (v - this.omega * k) * this.decay;
      if (nextV > limit) nextV = limit; else if (nextV < -limit) nextV = -limit;
      this.speed = nextV / this.ratio;
      this.time++; return this.pos;
    }
  }

  // Hermite4 (4-point, 3rd-order Catmull-Rom) on interleaved stereo. Exact for constants and straight lines. Returns one
  // channel's value at `pos` (a source frame); frames outside 0..frames-1 are clamped to the edge sample.
  function hermite(pcm, pos, ch, frames) {
    const i1 = Math.floor(pos);
    const f = pos - i1;
    const last = frames - 1;
    let i0 = i1 - 1, i2 = i1 + 1, i3 = i1 + 2, ic = i1;
    if (i0 < 0) i0 = 0; else if (i0 > last) i0 = last;
    if (ic < 0) ic = 0; else if (ic > last) ic = last;
    if (i2 < 0) i2 = 0; else if (i2 > last) i2 = last;
    if (i3 < 0) i3 = 0; else if (i3 > last) i3 = last;
    const ym1 = pcm[2 * i0 + ch], y0 = pcm[2 * ic + ch], y1 = pcm[2 * i2 + ch], y2 = pcm[2 * i3 + ch];
    const c1 = 0.5 * (y1 - ym1);
    const c2 = ym1 - 2.5 * y0 + 2 * y1 - 0.5 * y2;
    const c3 = 0.5 * (y2 - ym1) + 1.5 * (y0 - y1);
    return ((c3 * f + c2) * f + c1) * f + y0;
  }

  // Pointer time -> context frame for a servo target. pointerMs is the event's timeStamp and nowMs performance.now(), both
  // on the page clock; ctxTimeSec is ctx.currentTime sampled together with nowMs.
  function pointerToCtxFrame(pointerMs, nowMs, ctxTimeSec, ctxRate) {
    const p = Number.isFinite(pointerMs) ? pointerMs : nowMs;
    const f = (ctxTimeSec + (p - nowMs) / 1000) * ctxRate;
    return f > 0 ? f : 0;
  }

  const api = { ScratchServo, hermite, pointerToCtxFrame, SCRATCH_DELAY, SPIN_UP, STOP, MAX_SPEED };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Scratch = api;
})(typeof window !== 'undefined' ? window : globalThis);
