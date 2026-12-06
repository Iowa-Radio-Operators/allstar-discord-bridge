import test from 'node:test';
import assert from 'node:assert/strict';
import OpusScript from 'opusscript';
import { createAudioPlayer, NoSubscriberBehavior, AudioPlayerStatus } from '@discordjs/voice';
import { DiscordSink } from '../src/sink.js';

test('Discord player pulls frames on a steady 20 ms clock without starving, then goes idle', async () => {
  const enc = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const silence = Buffer.from(enc.encode(Buffer.alloc(3840), 960));
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 30 } });
  const sink = new DiscordSink(player, { prebufferFrames: 4 });

  sink.start();
  const stream = sink.stream;
  const reads = []; const origRead = stream.read.bind(stream);
  stream.read = (...a) => { const r = origRead(...a); if (r) reads.push(performance.now()); return r; };

  // Feed 100 frames (2 s) with +-8 ms arrival jitter, as Asterisk would.
  const N = 100; const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const at = i * 20 + (Math.random() * 16 - 8);
    setTimeout(() => sink.frame(silence), Math.max(0, at - (performance.now() - t0)));
  }
  setTimeout(() => sink.end(), N * 20 + 20);

  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('player never went idle')), 6000);
    player.on('stateChange', (o, n) => { if (o.status === AudioPlayerStatus.Playing && n.status === AudioPlayerStatus.Idle) { clearTimeout(to); resolve(); } });
  });

  assert.ok(reads.length >= N, `player consumed ${reads.length}/${N} frames`);
  const gaps = reads.slice(1, N).map((t, i) => t - reads[i]);
  const bad = gaps.filter((g) => g > 40).length; // a gap >40 ms = an audible dropout
  assert.equal(bad, 0, `${bad} dropouts; max gap ${Math.max(...gaps).toFixed(1)} ms`);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  assert.ok(Math.abs(mean - 20) < 2, `mean interval ${mean.toFixed(2)} ms`);
});

test('prime() plays a short silent burst and returns the player to idle', async () => {
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  const sink = new DiscordSink(player);
  const seen = [];
  player.on('stateChange', (o, n) => seen.push(n.status));
  sink.prime();
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('never idle: ' + seen.join(','))), 3000);
    player.on('stateChange', (o, n) => { if (n.status === AudioPlayerStatus.Idle) { clearTimeout(to); resolve(); } });
  });
  assert.ok(seen.includes(AudioPlayerStatus.Playing), seen.join(','));
});
