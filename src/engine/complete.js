'use strict';
// Does a music file look whole? true | false (cut short) | null (cannot tell). Reads the headers and at most the last
// 256 KB, and never throws. Used by the folder watch to tell a finished copy from one that has only paused.
const fs = require('fs');
const path = require('path');

const TAIL = 72 * 1024; // holds any Ogg page and a normal FLAC frame
const MAX_TAIL = 256 * 1024;

function read(fd, pos, len) {
  const buf = Buffer.alloc(Math.max(0, len));
  let got = 0;
  while (got < buf.length) {
    const n = fs.readSync(fd, buf, got, buf.length - got, pos + got);
    if (!n) break;
    got += n;
  }
  return buf.subarray(0, got);
}

// Where the audio ends: before an ID3v1 and/or APE tag at the end of the file.
function tagStart(fd, size) {
  let end = size;
  if (end >= 128 && read(fd, end - 128, 3).toString('latin1') === 'TAG') end -= 128;
  const f = end >= 32 ? read(fd, end - 32, 32) : null;
  if (f && f.toString('latin1', 0, 8) === 'APETAGEX') {
    const len = f.readUInt32LE(12) + (f.readUInt32LE(20) >= 0x80000000 ? 32 : 0);
    if (len >= 32 && len <= end) end -= len;
  }
  return end;
}

// Length of a leading ID3v2 tag, 0 without one.
function id3Length(fd) {
  const h = read(fd, 0, 10);
  if (h.length < 10 || h.toString('latin1', 0, 3) !== 'ID3') return 0;
  return 10 + (h[5] & 0x10 ? 10 : 0) + ((h[6] & 127) << 21 | (h[7] & 127) << 14 | (h[8] & 127) << 7 | (h[9] & 127));
}

// WAV and AIFF declare their own length.
function riff(fd, size) {
  const h = read(fd, 0, 12);
  if (h.length < 12) return null;
  const id = h.toString('latin1', 0, 4);
  const type = h.toString('latin1', 8, 12);
  let n;
  if (id === 'RIFF' && type === 'WAVE') n = h.readUInt32LE(4);
  else if (id === 'FORM' && (type === 'AIFF' || type === 'AIFC')) n = h.readUInt32BE(4);
  else return null; // RF64 keeps its size elsewhere
  if (n === 0 || n === 0xffffffff) return null;
  return n + 8 <= size + 1024;
}

// M4A: every top-level box fits in the file, and the index (moov) is there.
function mp4(fd, size) {
  if (read(fd, 4, 4).toString('latin1') !== 'ftyp') return null;
  const end = tagStart(fd, size);
  let moov = false;
  for (let pos = 0; pos + 8 <= end;) {
    const h = read(fd, pos, 16);
    let len = h.readUInt32BE(0);
    let min = 8;
    if (len === 1) {
      if (h.length < 16) return false;
      len = h.readUInt32BE(8) * 2 ** 32 + h.readUInt32BE(12);
      min = 16;
    } else if (len === 0) len = end - pos;
    if (len < min) break; // padding or junk
    if (pos + len > end) return false;
    if (h.toString('latin1', 4, 8) === 'moov') moov = true;
    pos += len;
  }
  return moov;
}

function crc(buf, poly, bits) {
  const top = 1 << (bits - 1);
  const mask = (1 << bits) - 1;
  let c = 0;
  for (const b of buf) {
    c ^= b << (bits - 8);
    for (let i = 0; i < 8; i++) c = (c & top ? (c << 1) ^ poly : c << 1) & mask;
  }
  return c;
}

// The FLAC frame header at `i` -> { first, samples } (first sample and length), or null when it is not one.
function frameAt(buf, i, info) {
  if (buf[i] !== 0xff || buf[i + 1] !== info.sync || i + 6 > buf.length) return null;
  const bs = buf[i + 2] >> 4;
  const sr = buf[i + 2] & 15;
  const ch = buf[i + 3] >> 4;
  if (!bs || sr === 15 || ch > 10 || (ch < 8 ? ch + 1 : 2) !== info.channels || (buf[i + 3] & 1)) return null;
  let p = i + 4;
  let ones = 0;
  while (ones < 8 && buf[p] & (0x80 >> ones)) ones++;
  if (ones === 1 || ones === 8) return null;
  let number = buf[p] & (0x7f >> ones);
  for (let k = 1; k < ones; k++) {
    if ((buf[p + k] & 0xc0) !== 0x80) return null;
    number = number * 64 + (buf[p + k] & 63);
  }
  p += ones || 1;
  let samples = bs === 1 ? 192 : bs < 6 ? 576 << (bs - 2) : 256 << (bs - 8);
  if (bs === 6) samples = buf[p++] + 1;
  else if (bs === 7) { samples = (buf[p] << 8 | buf[p + 1]) + 1; p += 2; }
  p += sr === 12 ? 1 : sr === 13 || sr === 14 ? 2 : 0;
  if (p >= buf.length || samples > info.block || crc(buf.subarray(i, p), 0x07, 8) !== buf[p]) return null;
  return { first: info.sync & 1 ? number : number * info.block, samples };
}

function flac(fd, size) {
  let pos = id3Length(fd);
  if (pos >= size) return pos ? false : null;
  if (read(fd, pos, 4).toString('latin1') !== 'fLaC') return null;
  pos += 4;
  let info = null;
  for (let last = false; !last;) {
    const h = read(fd, pos, 4);
    if (h.length < 4) return false;
    const len = h.readUIntBE(1, 3);
    if (pos + 4 + len > size) return false;
    if (((h[0] & 127) === 0) !== !info || (!info && len !== 34)) return null; // the first block, and only that one, is STREAMINFO
    if (!info) {
      const s = read(fd, pos + 4, 34);
      if (s.length < 34) return null;
      info = { block: s.readUInt16BE(2), channels: ((s[12] >> 1) & 7) + 1, total: (s[13] & 15) * 2 ** 32 + s.readUInt32BE(14) };
    }
    last = Boolean(h[0] & 0x80);
    pos += 4 + len;
  }
  if (!info || !info.total) return null;
  const first = read(fd, pos, 2);
  if (first.length < 2) return null;
  info.sync = first[1] === 0xf9 ? 0xf9 : 0xf8; // fixed or variable blocks, the same all through
  const end = tagStart(fd, size);
  for (const span of [TAIL, MAX_TAIL]) {
    const from = Math.max(pos, end - span);
    const buf = read(fd, from, end - from);
    for (let i = buf.length - 6; i >= 0; i--) {
      const f = frameAt(buf, i, info);
      if (!f || f.first >= info.total) continue;
      if (f.first + f.samples + info.block < info.total) return false;
      return crc(buf.subarray(i), 0x8005, 16) === 0; // the last frame carries its own checksum: it may be cut
    }
    if (from === pos) break;
  }
  return null;
}

// Ogg and Opus: the last page is whole and marked as the end of the stream.
function ogg(fd, size) {
  if (read(fd, 0, 4).toString('latin1') !== 'OggS') return null;
  const end = tagStart(fd, size);
  const from = Math.max(0, end - TAIL);
  const buf = read(fd, from, end - from);
  for (let i = buf.lastIndexOf('OggS'); i >= 0; i = i ? buf.lastIndexOf('OggS', i - 1) : -1) {
    if (i + 4 < buf.length && buf[i + 4] !== 0) continue; // not a page header
    if (i + 27 > buf.length || i + 27 + buf[i + 26] > buf.length) return false;
    let len = 27 + buf[i + 26];
    for (let k = 0; k < buf[i + 26]; k++) len += buf[i + 27 + k];
    return i + len <= buf.length && Boolean(buf[i + 5] & 4);
  }
  return null;
}

// MP3: the ID3v2 tag fits, and the Xing/Info header (when there is one) says how many bytes of audio to expect.
function mp3(fd, size) {
  const start = id3Length(fd);
  if (start > size) return false;
  const buf = read(fd, start, 8192);
  for (let i = 0; i + 4 <= buf.length; i++) {
    const [a, b, c, d] = [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
    const version = (b >> 3) & 3; // 3 = MPEG1, 2 and 0 = MPEG2 and 2.5
    if (a !== 0xff || (b & 0xe0) !== 0xe0 || version === 1 || ((b >> 1) & 3) !== 1 || c >> 4 === 15 || c >> 4 === 0 || ((c >> 2) & 3) === 3) continue;
    const mono = d >> 6 === 3;
    const x = i + 4 + (version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
    if (x + 16 > buf.length || !['Xing', 'Info'].includes(buf.toString('latin1', x, x + 4))) return null;
    const flags = buf.readUInt32BE(x + 4);
    if (!(flags & 2)) return null;
    const bytes = buf.readUInt32BE(x + 8 + (flags & 1 ? 4 : 0));
    return bytes ? start + i + bytes <= size + 2048 : null;
  }
  return null;
}

const CHECKS = { '.wav': riff, '.aiff': riff, '.aif': riff, '.m4a': mp4, '.flac': flac, '.ogg': ogg, '.opus': ogg, '.mp3': mp3 };

function looksComplete(file, size) {
  const check = CHECKS[path.extname(file).toLowerCase()];
  if (!check) return null;
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    return check(fd, size);
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* nothing to do */ }
  }
}

module.exports = { looksComplete };
