// AllStarLink (chan_usrp) -> Discord voice channel. LISTEN ONLY.
//
// This process opens a UDP socket that only *receives*. It has no code path
// that sends anything to the node, and the Discord connection is self-deafened,
// so nothing said in Discord can reach the radio side.

import dgram from 'node:dgram';
import OpusScript from 'opusscript';
import { Pipeline, warmUp } from './pipeline.js';
import { writeWav } from './wav.js';

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
const log = (...a) => console.log(new Date().toISOString(), ...a);

const cfg = {
  token: env.DISCORD_TOKEN,
  guildId: env.GUILD_ID,
  channelId: env.VOICE_CHANNEL_ID,
  host: env.USRP_LISTEN_HOST || '127.0.0.1',
  port: num('USRP_LISTEN_PORT', 34001),
  gainDb: num('GAIN_DB', 0),
  hangMs: num('HANG_MS', 400),
  prebufferFrames: num('PREBUFFER_FRAMES', 10),
  maxQueueFrames: num('MAX_QUEUE_FRAMES', 150), // listen-only: latency is cheap, dropped audio is not
  bitrate: num('OPUS_BITRATE', 64000),
  bigEndian: env.USRP_BIG_ENDIAN === '1',
  dryRunWav: env.DRY_RUN_WAV || '', // if set: no Discord, decode to this WAV file instead
};

log(`audio warm-up: ${warmUp()} ms`);
const pipeline = new Pipeline({
  gainDb: cfg.gainDb, hangMs: cfg.hangMs, bitrate: cfg.bitrate, bigEndianSamples: cfg.bigEndian,
});

pipeline.on('start', () => log('TX start'));
pipeline.on('end', (s) => {
  const peak = Number.isFinite(s.peakDbfs) ? s.peakDbfs.toFixed(1) : '-inf';
  log(`TX end: ${(s.durationMs / 1000).toFixed(1)}s, ${s.frames} frames, lost ${s.lost}, max gap ${Math.round(s.maxGapMs)} ms, max burst ${s.maxBurst}, peak ${peak} dBFS, clipped ${s.clipped}`);
  if (s.clipped > 0) log('  ^ clipping: lower GAIN_DB or the node\'s TX audio level');
  else if (s.peak > 0 && s.peakDbfs < -30) log('  ^ very quiet: consider raising GAIN_DB');
});

let client = null;

if (cfg.dryRunWav) {
  // Dry run: Opus-decode what we would have sent and write it to a WAV.
  const dec = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const chunks = [];
  pipeline.on('opus', (p) => chunks.push(Buffer.from(dec.decode(p))));
  const flush = () => { if (chunks.length) { writeWav(cfg.dryRunWav, Buffer.concat(chunks), 48000, 2); log(`wrote ${cfg.dryRunWav}`); } };
  pipeline.on('end', flush);
  log('DRY RUN: not connecting to Discord');
} else {
  for (const k of ['token', 'guildId', 'channelId']) {
    if (!cfg[k]) { console.error(`Missing config: set DISCORD_TOKEN, GUILD_ID and VOICE_CHANNEL_ID (see .env.example)`); process.exit(1); }
  }
  // Loaded lazily so dry-run mode (and the tests) don't need the Discord stack.
  const { Client, GatewayIntentBits } = await import('discord.js');
  const {
    joinVoiceChannel, createAudioPlayer, NoSubscriberBehavior, VoiceConnectionStatus, entersState,
  } = await import('@discordjs/voice');
  const { DiscordSink } = await import('./sink.js');
  client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 30 } });
  player.on('error', (e) => log('player error:', e.message));
  player.on('stateChange', (o, n) => log('player: ' + o.status + ' -> ' + n.status));
  const sink = new DiscordSink(player, { prebufferFrames: cfg.prebufferFrames, maxQueueFrames: cfg.maxQueueFrames, log });
  pipeline.on('start', () => sink.start());
  pipeline.on('opus', (p) => sink.frame(p));
  pipeline.on('end', () => sink.end());

  async function connect() {
    const guild = await client.guilds.fetch(cfg.guildId);
    const connection = joinVoiceChannel({
      channelId: cfg.channelId, guildId: cfg.guildId, adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true, selfMute: false, // deaf: we never receive Discord audio
    });
    connection.on('stateChange', (o, n) => log(`voice: ${o.status} -> ${n.status}`));
    connection.on('error', (e) => log('voice error:', e.message));
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]); // moved/reconnecting by Discord itself
      } catch {
        connection.destroy();
        log('disconnected; rejoining in 5s');
        setTimeout(() => connect().catch((e) => log('rejoin failed:', e.message)), 5_000);
      }
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    connection.subscribe(player);
    sink.prime();
    log('in voice channel, listening for USRP audio');
  }

  client.once('clientReady', async () => {
    log(`logged in as ${client.user.tag}`);
    try { await connect(); } catch (e) { log('could not join voice channel:', e.message); process.exit(1); }
  });
  await client.login(cfg.token);
}

// ---- UDP: receive only ----
const sock = dgram.createSocket('udp4');
sock.on('message', (msg) => pipeline.handlePacket(msg));
sock.on('error', (e) => { console.error('UDP error:', e.message); process.exit(1); });
sock.bind(cfg.port, cfg.host, () => log(`listening for USRP on udp://${cfg.host}:${cfg.port}`));

function shutdown() {
  log('shutting down');
  try { pipeline.close(); } catch {}
  try { sock.close(); } catch {}
  try { client?.destroy(); } catch {}
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
