// AllStarLink (chan_usrp) -> Discord voice channel. LISTEN ONLY.
//
// This process opens a UDP socket that only *receives* node audio. It has no
// code path that sends anything to Asterisk, and the Discord connection is
// self-deafened, so nothing said in Discord can reach the radio side.
//
// A second local UDP socket (CONTROL_PORT, 127.0.0.1 only) accepts the plain
// text commands "join" / "leave" / "status". The Asterisk connpgm/discpgm hook
// (scripts/asd-bridge-hook) uses it to bring the bot into the voice channel
// when something connects to the bridge node, and out again when it disconnects.

import dgram from 'node:dgram';
import OpusScript from 'opusscript';
import { Pipeline, warmUp } from './pipeline.js';
import { Presence } from './presence.js';
import { writeWav } from './wav.js';

const env = process.env;
const num = (k, d) => {
  const raw = env[k];
  if (raw === undefined || raw === '') return d;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.error(`${k}="${raw}" is not a number, using default ${d}. In .env, nothing may follow the value on the line.`);
    return d;
  }
  return n;
};
const log = (...a) => console.log(new Date().toISOString(), ...a);
// Some network errors have an empty message; this pulls out the name, code, cause and
// per-address failures (AggregateError) so the log says what actually went wrong.
const describeErr = (e) => [
  e?.name, e?.message, e?.code,
  e?.cause && `cause=${e.cause.code || e.cause.message}`,
  ...(e?.errors || []).map((x) => `${x.code || x.message} ${x.address || ''}:${x.port || ''}`),
].filter(Boolean).join(' | ');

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
  joinMode: (env.JOIN_MODE || 'always').toLowerCase(), // 'always' | 'on-demand'
  controlHost: env.CONTROL_HOST || '127.0.0.1',
  controlPort: num('CONTROL_PORT', 34002),
  leaveGraceSec: num('LEAVE_GRACE_SEC', 15),
  idleLeaveMin: num('IDLE_LEAVE_MIN', 30),
};
if (!['always', 'on-demand'].includes(cfg.joinMode)) {
  console.error(`JOIN_MODE must be "always" or "on-demand" (got "${cfg.joinMode}")`);
  process.exit(1);
}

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
let joinFn; // set below: how to join / leave (real Discord, or a logging stub for dry runs)
let leaveFn;

if (cfg.dryRunWav) {
  // Dry run: Opus-decode what we would have sent and write it to a WAV. Join/leave are only logged.
  const dec = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const chunks = [];
  pipeline.on('opus', (p) => chunks.push(Buffer.from(dec.decode(p))));
  const flush = () => { if (chunks.length) { writeWav(cfg.dryRunWav, Buffer.concat(chunks), 48000, 2); log(`wrote ${cfg.dryRunWav}`); } };
  pipeline.on('end', flush);
  log('DRY RUN: not connecting to Discord');
  joinFn = async () => log('[dry-run] would be in the voice channel now');
  leaveFn = async () => log('[dry-run] would have left the voice channel');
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
  const sink = new DiscordSink(player, {
    prebufferFrames: cfg.prebufferFrames, maxQueueFrames: cfg.maxQueueFrames, ready: false, log,
  });
  pipeline.on('start', () => sink.start());
  pipeline.on('opus', (p) => sink.frame(p));
  pipeline.on('end', () => sink.end());

  let connection = null; // the live voice connection, if any
  let joining = false;

  joinFn = async function join() {
    if (connection || joining) return; // idempotent
    joining = true;
    let mine = null;
    try {
      const guild = await client.guilds.fetch(cfg.guildId);
      mine = joinVoiceChannel({
        channelId: cfg.channelId, guildId: cfg.guildId, adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true, selfMute: false, // deaf: we never receive Discord audio
      });
      connection = mine;
      mine.on('stateChange', (o, n) => log(`voice: ${o.status} -> ${n.status}`));
      mine.on('error', (e) => log('voice error:', describeErr(e)));
      mine.on('debug', (m) => log('voice debug:', m)); // temporary: remove once joining is reliable
      mine.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          await Promise.race([
            entersState(mine, VoiceConnectionStatus.Signalling, 5_000),
            entersState(mine, VoiceConnectionStatus.Connecting, 5_000),
          ]); // moved/reconnecting by Discord itself
        } catch {
          if (connection !== mine) return; // we left on purpose
          connection = null;
          sink.setReady(false);
          try { mine.destroy(); } catch {}
          if (presence.wanted) {
            log('disconnected; rejoining in 5s');
            setTimeout(() => presence.wanted && joinFn().catch((e) => log('rejoin failed:', describeErr(e))), 5_000);
          }
        }
      });
      await entersState(mine, VoiceConnectionStatus.Ready, 30_000);
      if (connection !== mine) return; // asked to leave while we were joining
      mine.subscribe(player);
      sink.setReady(true); // plays anything that arrived while we were joining
      sink.prime();
      log('in voice channel, listening for USRP audio');
    } catch (e) {
      log('could not join voice channel:', describeErr(e));
      if (mine && connection === mine) { connection = null; try { mine.destroy(); } catch {} }
      if (presence.wanted) setTimeout(() => presence.wanted && joinFn().catch(() => {}), 10_000);
    } finally {
      joining = false;
    }
  };

  leaveFn = async function leave() {
    const c = connection;
    connection = null;
    sink.reset();
    player.stop(true);
    if (c) { try { c.destroy(); } catch {} }
    log('left voice channel');
  };

  await new Promise((resolve, reject) => {
    client.once('clientReady', () => { log(`logged in as ${client.user.tag}`); resolve(); });
    client.login(cfg.token).catch(reject);
  });
}

const presence = new Presence({
  mode: cfg.joinMode,
  join: joinFn,
  leave: leaveFn,
  isBusy: () => pipeline.active,
  graceMs: cfg.leaveGraceSec * 1000,
  idleMs: cfg.idleLeaveMin * 60_000,
  log,
});
pipeline.on('start', () => presence.noteAudio());
log(`mode: ${cfg.joinMode}${cfg.joinMode === 'on-demand' ? ' (bot joins when the node gets a connection or audio)' : ''}`);
presence.start();

// ---- UDP in: node audio (receive only) ----
const sock = dgram.createSocket('udp4');
sock.on('message', (msg) => pipeline.handlePacket(msg));
sock.on('error', (e) => { console.error('UDP error:', e.message); process.exit(1); });
sock.bind(cfg.port, cfg.host, () => log(`listening for USRP on udp://${cfg.host}:${cfg.port}`));

// ---- UDP in: local control commands ("join" / "leave" / "status") ----
const ctl = dgram.createSocket('udp4');
ctl.on('message', (msg) => {
  const cmd = msg.toString().trim().toLowerCase().split(/\s+/)[0];
  if (cmd === 'join') presence.requestJoin('node link connected');
  else if (cmd === 'leave') presence.requestLeave('node link disconnected');
  else if (cmd === 'status') log('status:', JSON.stringify(presence.status()));
  else log(`control: ignoring unknown command "${cmd}"`);
});
ctl.on('error', (e) => { console.error('Control socket error:', e.message); process.exit(1); });
ctl.bind(cfg.controlPort, cfg.controlHost, () => log(`control port udp://${cfg.controlHost}:${cfg.controlPort} (join | leave | status)`));

function shutdown() {
  log('shutting down');
  try { presence.close(); } catch {}
  try { pipeline.close(); } catch {}
  try { sock.close(); ctl.close(); } catch {}
  try { client?.destroy(); } catch {}
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
