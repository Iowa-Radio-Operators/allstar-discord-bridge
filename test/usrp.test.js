import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsrp, buildVoicePacket, HEADER_LEN } from '../src/usrp.js';

test('voice packet round-trips', () => {
  const s = Int16Array.from({ length: 160 }, (_, i) => (i - 80) * 300);
  const p = parseUsrp(buildVoicePacket(7, s));
  assert.equal(p.seq, 7); assert.equal(p.keyup, true); assert.deepEqual(p.samples, s);
});
test('unkey packet has no samples', () => {
  const p = parseUsrp(buildVoicePacket(9, null, { keyup: false }));
  assert.equal(p.keyup, false); assert.equal(p.samples, null);
});
test('rejects junk', () => {
  assert.equal(parseUsrp(Buffer.alloc(10)), null);
  assert.equal(parseUsrp(Buffer.alloc(HEADER_LEN + 320)), null); // no "USRP" magic
});
test('wrong-size voice payload is not treated as audio', () => {
  const b = buildVoicePacket(1, new Int16Array(160)).subarray(0, HEADER_LEN + 100);
  assert.equal(parseUsrp(b).samples, null);
});
