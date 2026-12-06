// Feeds Opus packets from the pipeline into a Discord AudioPlayer.
//
// One audio resource per transmission. A small pre-roll absorbs the jitter in
// when Asterisk emits frames, so the player (which pulls on a steady 20 ms
// clock) doesn't starve and make the audio choppy.

import { Readable } from 'node:stream';
import { createAudioResource, StreamType } from '@discordjs/voice';

export class DiscordSink {
  /**
   * @param {import('@discordjs/voice').AudioPlayer} player
   * @param {object} [o]
   * @param {number} [o.prebufferFrames=10]  frames (20 ms each) to collect before starting playout
   * @param {number} [o.maxQueueFrames=150]  if playout falls this far behind, drop to catch up
   */
  constructor(player, { prebufferFrames = 10, maxQueueFrames = 150, log = () => {} } = {}) {
    this.player = player;
    this.prebufferFrames = prebufferFrames;
    this.maxQueueFrames = maxQueueFrames;
    this.log = log;
    this.stream = null;
    this.pending = null;
    this.started = false;
    this.dropped = 0;
  }

  /**
   * Play ~100 ms of Opus silence once, right after joining. This walks the
   * Discord player and voice connection through their first-use path (state
   * changes, speaking flag, first UDP packets) before a real transmission
   * needs it.
   */
  prime(frames = 5) {
    const stream = new Readable({ objectMode: true, read() {} });
    const silence = Buffer.from([0xf8, 0xff, 0xfe]); // Opus silence frame
    for (let i = 0; i < frames; i++) stream.push(silence);
    stream.push(null);
    this.player.play(createAudioResource(stream, { inputType: StreamType.Opus }));
  }

  start() {
    this.stream = new Readable({ objectMode: true, read() {} });
    this.resource = createAudioResource(this.stream, { inputType: StreamType.Opus });
    this.pending = [];
    this.started = false;
    this.dropped = 0;
  }

  frame(opus) {
    if (!this.stream) return;
    if (!this.started) {
      this.pending.push(opus);
      if (this.pending.length >= this.prebufferFrames) this._go();
      return;
    }
    if (this.stream.readableLength > this.maxQueueFrames) {
      this.dropped++;
      return;
    }
    this.stream.push(opus);
  }

  end() {
    if (!this.stream) return;
    if (!this.started) this._go(); // short blip: play whatever we have
    this.stream.push(null);
    if (this.dropped) this.log(`dropped ${this.dropped} frame(s) to catch up`);
    this.stream = null;
  }

  _go() {
    for (const p of this.pending) this.stream.push(p);
    this.pending = [];
    this.started = true;
    this.player.play(this.resource);
  }
}
