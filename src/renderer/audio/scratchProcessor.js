'use strict';
// The scratch reader (an audio worklet): holds a window of the track and plays it wherever the servo is, forwards or
// backwards, as fast as the hand goes. Silent while the hand is still and outside the window. scratch.js is loaded first.
/* global AudioWorkletProcessor, registerProcessor, sampleRate, currentFrame */
const { ScratchServo, hermite } = globalThis.Scratch;

const QUIET = 0.01; // speeds (1 = normal) up to this are silent
const FULL = 0.1; // and from this one up are at full level
const FADE_SECONDS = 0.003; // the quickest the level changes, so nothing clicks
const JUMP_SECONDS = 2; // a target further off than this is jumped to, not raced to
const NEAR_SECONDS = 0.05; // where the servo restarts, short of such a target

class ScratchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.servo = null; // null while nothing is held
    this.pcm = null; // interleaved stereo floats
    this.from = 0; // source frame of pcm[0]
    this.frames = 0;
    this.gain = 0;
    this.slew = 1 / (FADE_SECONDS * sampleRate);
    this.ending = false;
    this.last = 0; // context frame of the newest target
    this.tailPos = 0; // what a jump left behind, fading out
    this.tailStep = 0;
    this.tailGain = 0;
    this.port.onmessage = (e) => this.message(e.data);
  }

  message(m) {
    if (m.type === 'begin') {
      this.servo = new ScratchServo(m.rate, sampleRate);
      this.servo.begin(m.pos, currentFrame);
      this.pcm = null;
      this.gain = 0;
      this.tailGain = 0;
      this.ending = false;
      this.last = currentFrame;
      return;
    }
    const sv = this.servo;
    if (!sv || this.ending) return;
    if (m.type === 'end') {
      this.ending = true;
    } else if (m.type === 'window') {
      this.pcm = m.data;
      this.from = m.start;
      this.frames = m.data.length / 2;
    } else if (m.type === 'target' && Number.isFinite(m.pos)) {
      let t = Number.isFinite(m.time) ? Math.max(m.time, this.last) : this.last;
      const off = m.pos - sv.pos;
      if (Math.abs(off) > JUMP_SECONDS * sv.srcRate) {
        this.tailPos = sv.pos;
        this.tailStep = sv.speed * sv.ratio;
        this.tailGain = this.gain;
        this.gain = 0;
        sv.begin(m.pos - Math.sign(off) * NEAR_SECONDS * sv.srcRate, currentFrame);
        t = Math.max(t, currentFrame);
      }
      if (sv.target(m.pos, t)) this.last = t;
    }
  }

  read(pos, ch) {
    const at = Math.min(this.frames - 1, Math.max(0, pos - this.from));
    return hermite(this.pcm, at, ch, this.frames);
  }

  process(inputs, outputs) {
    const sv = this.servo;
    if (!sv) return true; // the output is already silent
    const left = outputs[0][0];
    const right = outputs[0][1] || left;
    for (let i = 0; i < left.length; i++) {
      sv.process();
      const inside = this.pcm !== null && sv.pos >= this.from && sv.pos <= this.from + this.frames - 1;
      const want = inside && !this.ending ? Math.min(1, Math.max(0, (Math.abs(sv.speed) - QUIET) / (FULL - QUIET))) : 0;
      if (this.gain < want) this.gain = Math.min(want, this.gain + this.slew);
      else if (this.gain > want) this.gain = Math.max(want, this.gain - this.slew);
      let l = 0;
      let r = 0;
      if (this.pcm !== null) {
        if (this.gain > 0) {
          l = this.read(sv.pos, 0) * this.gain;
          r = this.read(sv.pos, 1) * this.gain;
        }
        if (this.tailGain > 0) {
          l += this.read(this.tailPos, 0) * this.tailGain;
          r += this.read(this.tailPos, 1) * this.tailGain;
          this.tailPos += this.tailStep;
          this.tailGain = Math.max(0, this.tailGain - this.slew);
        }
      }
      left[i] = l;
      right[i] = r;
    }
    if (this.ending && this.gain === 0 && this.tailGain === 0) {
      this.servo = null;
      this.pcm = null;
    }
    return true;
  }
}

registerProcessor('tc-scratch', ScratchProcessor);
