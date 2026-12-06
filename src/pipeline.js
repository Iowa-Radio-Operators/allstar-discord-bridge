// USRP voice frames -> 48 kHz stereo -> Opus packets.
// No Discord code in here, so it can be tested offline.

import { EventEmitter } from 'node:events';
import OpusScript from 'opusscript';
import { parseUsrp, SAMPLES_PER_FRAME } from './usrp.js';
import { Upsampler8to48 } from './resampler.js';

const OUT_FRAME = SAMPLES_PER_FRAME * 6; // 960 samples @ 48k = 20 ms
const MAX_CONCEAL_FRAMES = 5;

/**
 * Events:
 *   'start'              a new transmission began
 *   'opus' (Buffer)      one 20 ms Opus packet (stereo, 48 kHz)
 *   'end'  (stats)       transmission finished
 */
export class Pipeline extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {number} [o.gainDb=0]          gain applied after resampling
   * @param {number} [o.hangMs=400]        keep a transmission open this long after unkey / silence
   * @param {number} [o.bitrate=64000]     Opus bitrate (bits/s)
   * @param {boolean} [o.bigEndianSamples=false]
   */
  constructor({ gainDb = 0, hangMs = 400, bitrate = 64000, bigEndianSamples = false } = {}) {
    super();
    this.gain = Math.pow(10, gainDb / 20);
    this.hangMs = hangMs;
    this.bigEndianSamples = bigEndianSamples;
    this.encoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
    this.encoder.encoderCTL(4002, bitrate); // OPUS_SET_BITRATE
    this.up = new Upsampler8to48();
    this.active = false;
    this.lastSeq = null;
    this.lastArrival = null;
    this.burstRun = 0;
    this.hangTimer = null;
    this.stats = null;
  }

  /** Feed one UDP datagram from chan_usrp. */
  handlePacket(buf) {
    const pkt = parseUsrp(buf, { bigEndianSamples: this.bigEndianSamples });
    if (!pkt) return;

    if (!pkt.keyup) {
      // Unkey. Don't end immediately: a short hang bridges gaps between
      // over-the-air transmissions so Discord isn't stop/started constantly.
      if (this.active) this._armHang();
      return;
    }
    if (!pkt.samples) return; // DTMF / text / malformed: ignore

    if (!this.active) this._begin();
    this._armHang();

    // Conceal small sequence gaps with silence so timing and filter state stay continuous.
    if (this.lastSeq !== null) {
      const gap = ((pkt.seq - this.lastSeq - 1) >>> 0);
      if (gap > 0 && gap <= MAX_CONCEAL_FRAMES) {
        this.stats.lost += gap;
        for (let i = 0; i < gap; i++) this._encodeFrame(new Int16Array(SAMPLES_PER_FRAME));
      } else if (gap > MAX_CONCEAL_FRAMES) {
        this.stats.lost += gap;
      }
    }
    this.lastSeq = pkt.seq;
    this.stats.frames++;
    // Arrival timing: tells us whether Asterisk delivers frames evenly (20 ms),
    // in bursts, or with gaps. Useful for tuning the buffer.
    const now = performance.now();
    if (this.lastArrival !== null) {
      const gap = now - this.lastArrival;
      if (gap > this.stats.maxGapMs) this.stats.maxGapMs = gap;
      this.burstRun = gap < 5 ? this.burstRun + 1 : 1;
    } else this.burstRun = 1;
    if (this.burstRun > this.stats.maxBurst) this.stats.maxBurst = this.burstRun;
    this.lastArrival = now;
    this._encodeFrame(pkt.samples);
  }

  _begin() {
    this.active = true;
    this.lastSeq = null;
    this.lastArrival = null;
    this.burstRun = 0;
    this.up.reset();
    this.stats = { frames: 0, lost: 0, peak: 0, clipped: 0, maxGapMs: 0, maxBurst: 0, startedAt: Date.now() };
    this.emit('start');
  }

  _armHang() {
    clearTimeout(this.hangTimer);
    this.hangTimer = setTimeout(() => this.end(), this.hangMs);
  }

  /** End the current transmission (also called on shutdown). */
  end() {
    clearTimeout(this.hangTimer);
    if (!this.active) return;
    this.active = false;
    const s = this.stats;
    s.durationMs = Date.now() - s.startedAt;
    s.peakDbfs = s.peak > 0 ? 20 * Math.log10(s.peak / 32768) : -Infinity;
    this.emit('end', s);
  }

  _encodeFrame(samples8k) {
    const f = this.up.process(samples8k); // 960 floats
    const pcm = Buffer.allocUnsafe(OUT_FRAME * 4); // stereo s16le
    const g = this.gain;
    const st = this.stats;
    for (let i = 0; i < OUT_FRAME; i++) {
      let v = f[i] * g;
      if (v > 32767) { v = 32767; st.clipped++; }
      else if (v < -32768) { v = -32768; st.clipped++; }
      const a = Math.abs(v);
      if (a > st.peak) st.peak = a;
      const s = Math.round(v);
      pcm.writeInt16LE(s, i * 4);
      pcm.writeInt16LE(s, i * 4 + 2);
    }
    const opus = Buffer.from(this.encoder.encode(pcm, OUT_FRAME));
    this.emit('opus', opus);
  }

  close() {
    this.end();
    this.encoder.delete();
  }
}

/**
 * Run a burst of throwaway audio through a scratch resampler + Opus encoder so
 * the JS engine has compiled the hot paths before the first real transmission.
 * Uses its own instances, so the live pipeline's state is untouched.
 * @returns {number} milliseconds spent
 */
export function warmUp(frames = 250) {
  const t0 = Date.now();
  const up = new Upsampler8to48();
  const enc = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  enc.encoderCTL(4002, 64000);
  const x = new Int16Array(SAMPLES_PER_FRAME);
  const pcm = Buffer.alloc(OUT_FRAME * 4);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < SAMPLES_PER_FRAME; i++) x[i] = Math.round(8000 * Math.sin((2 * Math.PI * (300 + (f % 7) * 400) * (f * SAMPLES_PER_FRAME + i)) / 8000));
    const y = up.process(x);
    for (let i = 0; i < OUT_FRAME; i++) { const s = Math.max(-32768, Math.min(32767, Math.round(y[i]))); pcm.writeInt16LE(s, i * 4); pcm.writeInt16LE(s, i * 4 + 2); }
    enc.encode(pcm, OUT_FRAME);
  }
  enc.delete();
  return Date.now() - t0;
}
