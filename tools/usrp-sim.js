#!/usr/bin/env node
// Pretend to be chan_usrp: send a 20 ms-paced USRP voice stream over UDP.
//
//   node tools/usrp-sim.js --tone 1000 --seconds 5
//   node tools/usrp-sim.js --wav speech8k.wav        (must be 8000 Hz, mono, 16-bit)
//   options: --host 127.0.0.1 --port 34001 --jitter 6 --loss 0 --level 0.5
//
// --jitter N adds up to +-N ms of random send-time error per packet (like a busy Asterisk).
// --loss P drops P percent of packets.

import dgram from 'node:dgram';
import { buildVoicePacket, SAMPLES_PER_FRAME } from '../src/usrp.js';
import { readWav } from '../src/wav.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']] : a), []));
const host = args.host || '127.0.0.1', port = Number(args.port || 34001);
const jitter = Number(args.jitter || 0), loss = Number(args.loss || 0);
const level = Number(args.level || 0.5);

let samples;
if (args.wav) {
  const w = readWav(args.wav);
  if (w.sampleRate !== 8000 || w.channels !== 1) { console.error('WAV must be 8000 Hz mono 16-bit (try: ffmpeg -i in.wav -ar 8000 -ac 1 out.wav)'); process.exit(1); }
  samples = w.samples;
} else {
  const hz = Number(args.tone || 1000), secs = Number(args.seconds || 5);
  samples = new Int16Array(Math.round(secs * 8000));
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(level * 32767 * Math.sin((2 * Math.PI * hz * i) / 8000));
}

const sock = dgram.createSocket('udp4');
const frames = Math.floor(samples.length / SAMPLES_PER_FRAME);
const t0 = process.hrtime.bigint();
const nowMs = () => Number(process.hrtime.bigint() - t0) / 1e6;
let seq = 0, sent = 0;
const send = (b) => sock.send(b, port, host);

(function tick(i) {
  if (i >= frames) {
    send(buildVoicePacket(seq++, null, { keyup: false })); // unkey
    setTimeout(() => { sock.close(); console.log(`sent ${sent}/${frames} voice packets`); }, 50);
    return;
  }
  const due = i * 20, wait = Math.max(0, due - nowMs());
  setTimeout(() => {
    const s = seq++;
    if (!(loss > 0 && Math.random() * 100 < loss)) {
      const pkt = buildVoicePacket(s, samples.subarray(i * SAMPLES_PER_FRAME, (i + 1) * SAMPLES_PER_FRAME));
      const j = jitter ? Math.max(0, Math.round((Math.random() * 2 - 1) * jitter)) : 0;
      j ? setTimeout(() => send(pkt), j) : send(pkt);
      sent++;
    }
    tick(i + 1);
  }, wait);
})(0);
