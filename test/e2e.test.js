import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWav } from '../src/wav.js';
import { toneStats } from './helpers.js';

const run = (cmd, args, env = {}) => new Promise((res) => {
  const p = spawn(cmd, args, { env: { ...process.env, ...env } });
  let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => res({ code, out, p }));
});

async function bridgeRun(simArgs, port) {
  const dir = mkdtempSync(join(tmpdir(), 'asb-'));
  const wav = join(dir, 'out.wav');
  const bridge = spawn('node', ['src/index.js'], { env: { ...process.env, DRY_RUN_WAV: wav, USRP_LISTEN_PORT: String(port), HANG_MS: '300' } });
  let log = ''; bridge.stdout.on('data', (d) => (log += d)); bridge.stderr.on('data', (d) => (log += d));
  await new Promise((r, j) => {
    const iv = setInterval(() => { if (log.includes('listening')) { clearInterval(iv); r(); } }, 20);
    bridge.on('close', () => { clearInterval(iv); j(new Error('bridge exited early:\n' + log)); });
  });
  const sim = await run('node', ['tools/usrp-sim.js', '--port', String(port), ...simArgs]);
  await new Promise((r) => setTimeout(r, 800)); // hang time + flush
  bridge.kill('SIGTERM'); await new Promise((r) => bridge.on('close', r));
  return { wav, log, sim };
}

function leftChannel(w) { const n = w.samples.length >> 1; const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = w.samples[i * 2]; return x; }

test('clean stream: 1 kHz tone arrives intact through UDP -> resample -> Opus -> decode', async () => {
  const { wav, log } = await bridgeRun(['--tone', '1000', '--seconds', '3', '--level', '0.4'], 34101);
  assert.ok(existsSync(wav), log);
  const w = readWav(wav); assert.equal(w.sampleRate, 48000);
  const x = leftChannel(w);
  assert.ok(x.length > 48000 * 2.8, `only ${(x.length / 48000).toFixed(2)}s decoded`);
  const st = toneStats(x, 48000, 1000, 48000 * 0.3, x.length - 48000 * 0.3);
  const expected = 0.4 * 32767;
  assert.ok(Math.abs(20 * Math.log10(st.amp / expected)) < 1.5, `amp ${st.amp}`);
  assert.ok(st.snrDb > 30, `SNR ${st.snrDb.toFixed(1)} dB`);
  assert.match(log, /TX start/); assert.match(log, /TX end: .* lost 0/);
});

test('jittery sender (+-8 ms) and 2% packet loss still produces a continuous, unclipped stream', async () => {
  const { wav, log } = await bridgeRun(['--tone', '800', '--seconds', '4', '--level', '0.4', '--jitter', '8', '--loss', '2'], 34102);
  const x = leftChannel(readWav(wav));
  assert.ok(x.length > 48000 * 3.8, `only ${(x.length / 48000).toFixed(2)}s decoded`); // lost frames are concealed with silence, length preserved
  assert.match(log, /clipped 0/);
});
