// Feeds Opus packets from the pipeline into a Discord AudioPlayer.
//
// One audio resource per transmission. A small pre-roll absorbs the jitter in
// when Asterisk emits frames, so the player (which pulls on a steady 20 ms
// clock) doesn't starve and make the audio choppy.
//
// Readiness gate: in on-demand mode the first audio can arrive while the bot is
// still joining the voice channel (a few seconds). While not ready, audio is
// held in one continuous stream and starts playing the moment the bot is in the
// channel, so nothing at the start of the transmission is lost.

import { Readable } from 'node:stream';
import { createAudioResource, StreamType } from '@discordjs/voice';

export class DiscordSink {
  /**
   * @param {import('@discordjs/voice').AudioPlayer} player
   * @param {object} [o]
   * @param {number} [o.prebufferFrames=10]  frames (20 ms each) to collect before starting playout
   * @param {number} [o.maxQueueFrames=150]  if playout falls this far behind, drop to catch up
   * @param {boolean} [o.ready=true]         false until the bot is in the voice channel (see setReady)
   */
  constructor(player, { prebufferFrames = 10, maxQueueFrames = 150, ready = true, log = () => {} } = {}) {
    this.player = player;
    this.prebufferFrames = prebufferFrames;
    this.maxQueueFrames = maxQueueFrames;
    this.ready = ready;
    this.log = log;
    this.stream = null;
    this.resource = null;
    this.pending = [];
    this.started = false;
    this.waiting = false; // data is queued, waiting for the bot to be ready before play()
    this.active = false; // a transmission is in progress
    this.dropped = 0;
  }

  /**
   * Play ~100 ms of Opus silence once, right after joining. This walks the
   * Discord player and voice connection through their first-use path before a
   * real transmission needs it. Skipped if real audio is already queued.
   */
  prime(frames = 5) {
    if (this.stream || this.waiting || this.active) return;
    const stream = new Readable({ objectMode: true, read() {} });
    const silence = Buffer.from([0xf8, 0xff, 0xfe]); // Opus silence frame
    for (let i = 0; i < frames; i++) stream.push(silence);
    stream.push(null);
    this.player.play(createAudioResource(stream, { inputType: StreamType.Opus }));
  }

  /** Tell the sink whether the bot is in the voice channel and able to play. */
  setReady(ready) {
    this.ready = ready;
    if (!ready) return;
    if (this.waiting) {
      this.waiting = false;
      this.player.play(this.resource);
    }
    if (this.stream && !this.active) this._close(); // transmission already over: finish the stream
  }

  /** Forget everything in flight (used when leaving the channel). */
  reset() {
    this.stream?.destroy();
    this.stream = null;
    this.resource = null;
    this.pending = [];
    this.started = false;
    this.waiting = false;
    this.active = false;
    this.ready = false;
  }

  start() {
    this.active = true;
    if (this.stream && !this.ready) return; // still joining: keep appending to the same stream
    this._newStream();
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
    this.active = false;
    if (!this.stream) return;
    if (!this.started) this._go(); // short blip: play whatever we have
    if (!this.ready) return; // keep the stream open; setReady() will play and close it
    this._close();
  }

  _newStream() {
    this.stream = new Readable({ objectMode: true, read() {} });
    this.resource = createAudioResource(this.stream, { inputType: StreamType.Opus });
    this.pending = [];
    this.started = false;
    this.waiting = false;
    this.dropped = 0;
  }

  _close() {
    this.stream.push(null);
    if (this.dropped) this.log(`dropped ${this.dropped} frame(s) to catch up`);
    this.stream = null;
  }

  _go() {
    for (const p of this.pending) this.stream.push(p);
    this.pending = [];
    this.started = true;
    if (this.ready) this.player.play(this.resource);
    else this.waiting = true;
  }
}