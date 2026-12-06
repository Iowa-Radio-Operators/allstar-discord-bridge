// USRP packet parsing for chan_usrp (AllStarLink app_rpt).
//
// Layout (verified against app_rpt channels/chan_usrp.c):
//   bytes  0-3   "USRP"
//   bytes  4-7   sequence number        (uint32, big-endian)
//   bytes  8-11  memory                 (uint32, big-endian)
//   bytes 12-15  keyup / PTT flag       (uint32, big-endian)  1 = transmitting
//   bytes 16-19  talkgroup              (uint32, big-endian)
//   bytes 20-23  type                   (uint32, big-endian)  0 voice, 1 DTMF, 2 text
//   bytes 24-27  mpxid                  (uint32, big-endian)
//   bytes 28-31  reserved
//   bytes 32-..  payload: voice = 160 signed 16-bit samples @ 8 kHz (20 ms), mono
//
// Header fields are network order, but the samples are a raw memcpy of
// Asterisk's slin buffer, i.e. host order (little-endian on x86/ARM).

export const HEADER_LEN = 32;
export const SAMPLES_PER_FRAME = 160;
export const VOICE_PAYLOAD_LEN = SAMPLES_PER_FRAME * 2;

export const TYPE_VOICE = 0;
export const TYPE_DTMF = 1;
export const TYPE_TEXT = 2;

/**
 * @param {Buffer} buf  one UDP datagram
 * @param {{bigEndianSamples?: boolean}} [opts]
 * @returns {null | {seq:number, keyup:boolean, type:number, talkgroup:number, samples:Int16Array|null}}
 *   null for anything that is not a valid USRP packet.
 */
export function parseUsrp(buf, opts = {}) {
  if (buf.length < HEADER_LEN) return null;
  if (buf[0] !== 0x55 || buf[1] !== 0x53 || buf[2] !== 0x52 || buf[3] !== 0x50) return null; // "USRP"

  const type = buf.readUInt32BE(20);
  const pkt = {
    seq: buf.readUInt32BE(4),
    keyup: buf.readUInt32BE(12) !== 0,
    type,
    talkgroup: buf.readUInt32BE(16),
    samples: null,
  };

  if (type === TYPE_VOICE && buf.length - HEADER_LEN === VOICE_PAYLOAD_LEN) {
    const out = new Int16Array(SAMPLES_PER_FRAME);
    const be = !!opts.bigEndianSamples;
    for (let i = 0; i < SAMPLES_PER_FRAME; i++) {
      const o = HEADER_LEN + i * 2;
      out[i] = be ? buf.readInt16BE(o) : buf.readInt16LE(o);
    }
    pkt.samples = out;
  }
  return pkt;
}

/** Build a USRP voice packet (used by the simulator and tests). */
export function buildVoicePacket(seq, samples, { keyup = true, talkgroup = 0 } = {}) {
  const buf = Buffer.alloc(HEADER_LEN + (samples ? VOICE_PAYLOAD_LEN : 0));
  buf.write('USRP', 0, 'ascii');
  buf.writeUInt32BE(seq >>> 0, 4);
  buf.writeUInt32BE(keyup ? 1 : 0, 12);
  buf.writeUInt32BE(talkgroup, 16);
  buf.writeUInt32BE(TYPE_VOICE, 20);
  if (samples) for (let i = 0; i < SAMPLES_PER_FRAME; i++) buf.writeInt16LE(samples[i], HEADER_LEN + i * 2);
  return buf;
}
