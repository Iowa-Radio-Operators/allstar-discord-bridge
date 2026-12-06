import test from 'node:test';
import assert from 'node:assert/strict';
import { Upsampler8to48 } from '../src/resampler.js';
import { toneStats, tone } from './helpers.js';

function run(x8, chunk = 160) {
  const u = new Upsampler8to48(); const out = [];
  for (let i = 0; i + chunk <= x8.length; i += chunk) out.push(u.process(x8.subarray(i, i + chunk)));
  const all = new Float32Array(out.reduce((a, o) => a + o.length, 0)); let o = 0;
  for (const c of out) { all.set(c, o); o += c.length; }
  return all;
}

for (const hz of [300, 1000, 2500, 3400]) {
  test(`${hz} Hz tone: right frequency, flat level, no distortion/images`, () => {
    const y = run(tone(hz, 2, 8000));
    const st = toneStats(y, 48000, hz, 48000 * 0.2, y.length - 48000 * 0.2);
    const expected = 0.5 * 32767;
    const ampErrDb = 20 * Math.log10(st.amp / expected);
    assert.ok(Math.abs(ampErrDb) < 0.5, `level error ${ampErrDb.toFixed(2)} dB`);
    assert.ok(st.snrDb > 60, `SNR ${st.snrDb.toFixed(1)} dB`);
  });
}

test('chunked processing == one-shot (no seams at 20 ms frame edges)', () => {
  const x = tone(1234, 1, 8000);
  const a = run(x, 160), b = run(x, 8000);
  let maxDiff = 0;
  for (let i = 0; i < a.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
  assert.ok(maxDiff < 1e-2, `max diff ${maxDiff}`);
});

import { warmUp } from '../src/pipeline.js';
test('warmUp runs and is quick', () => { const ms = warmUp(50); assert.ok(ms < 5000, `${ms} ms`); });
