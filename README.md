# allstar-discord-bridge

Listen-only bridge from an AllStarLink (ASL3) node to a Discord voice channel.

```
other nodes ──► your private node ──chan_usrp──► UDP 127.0.0.1:34001 ──► this bridge ──► Discord voice
                                                  (one direction only)
```

**Listen-only by design.** The bridge opens a UDP socket that only *receives*, has no code that
sends anything to Asterisk, and joins Discord self-deafened. Nothing said in Discord can reach the node.

## Why the audio should sound good

| Problem in a typical quick bridge | What this does instead |
|---|---|
| 48 kHz stereo ↔ 8 kHz mono converted by dropping/averaging samples (aliasing = harsh, distorted) | Polyphase Kaiser-windowed-sinc 8k→48k interpolator, filter state kept across frames (`src/resampler.js`) |
| Sleep-based pacing drifts, frames bunch up (choppy) | Asterisk's frames go into a short jitter buffer; Discord's player pulls on a steady 20 ms clock (`src/sink.js`) |
| Extra codec hops (Analog_Bridge/AMBE) | None: USRP PCM → resample → Opus. One lossy step, 64 kbps |
| Wrong sample format/endianness (static) | Format taken from `chan_usrp.c`: 32-byte header (big-endian fields), 160 × s16le samples |
| Lost packets desync audio | Small gaps are filled with silence so timing stays continuous |
| Guessing at levels | Each transmission logs peak dBFS and clipped samples so you can tune `GAIN_DB` |

## Install (Debian 13)

Debian 13's packaged Node is too old (the Discord voice library needs **Node ≥ 22.12**):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v22.x
```

```bash
sudo useradd --system --home /opt/allstar-discord-bridge asdbridge
sudo git clone https://github.com/Iowa-Radio-Operators/allstar-discord-bridge.git /opt/allstar-discord-bridge
cd /opt/allstar-discord-bridge && sudo npm ci --omit=dev
sudo cp .env.example .env && sudo chmod 600 .env && sudo chown asdbridge .env
```

No compilers needed: Opus is pure JS. (`@discordjs/opus` is deliberately stubbed out; see `stubs/`.)
Do not install with `--omit=optional`: the Discord voice library's native encryption binding is an
optional dependency and the bot will not start without it.

## Discord setup

1. <https://discord.com/developers/applications> → **New Application** → **Bot** → **Reset Token**, put it in `.env` as `DISCORD_TOKEN`. No privileged intents needed. Never share or commit the token.
2. Invite with scope `bot` and permissions **View Channel + Connect + Speak** (permissions integer `3146752`):
   `https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot&permissions=3146752`
3. Turn on Developer Mode (User Settings → Advanced), right-click the server → *Copy Server ID* (`GUILD_ID`) and the voice channel → *Copy Channel ID* (`VOICE_CHANNEL_ID`).
4. On the voice channel, deny **Speak** for `@everyone` and allow it for the bot. Humans then can't talk in it either.

## Node setup

Add a private node using `deploy/rpt.conf.snippet` (the key line is `rxchannel = USRP/127.0.0.1:34001:32001`),
make sure `chan_usrp` is loaded (`asterisk -rx "module show like usrp"`), restart Asterisk, then link
your normal node to the private one however you usually do. Anything the private node would transmit goes to Discord.

## On-demand mode (join Discord only when the node is linked)

Set `JOIN_MODE=on-demand` in `.env`. The bot then joins when something connects to your bridge
node (DTMF `*3<node>`, Supermon/AllMon, another node) and leaves after `LEAVE_GRACE_SEC` once
the last link drops.

```bash
sudo install -m 755 scripts/asd-bridge-hook /usr/local/bin/asd-bridge-hook
```

In the bridge node's stanza in `/etc/asterisk/rpt.conf` (comments use `;`, not `#`):

```
connpgm = /usr/local/bin/asd-bridge-hook join
discpgm = /usr/local/bin/asd-bridge-hook leave
```

The node you link *from* needs the bridge node in its `[nodes]` stanza. If your IAX2 `bindport`
is not the default 4569, put the port in the line:

```
1999 = radio@127.0.0.1:4572/1999,NONE
```

Restart Asterisk after editing `rpt.conf`. Check the bridge with
`echo status > /dev/udp/127.0.0.1/34002` and the service log.

## Firewall

The bot only makes outbound connections. Allow, from the bridge host:

- TCP 443 and **TCP 2087** to Discord/Cloudflare (voice signalling; if 2087 is blocked the log
  shows `ETIMEDOUT ...:2087` and the bot never joins)
- UDP 50000-65535 (voice audio)

IPv6 `ENETUNREACH` lines in the log are harmless on an IPv4-only network.

## Amateur radio use

This bridge is listen-only, but you are responsible for what you rebroadcast. Make sure your use
complies with the rules where you operate (e.g. FCC Part 97) and with the policies of the nets
and nodes you link.

## Run

```bash
npm start                         # foreground, with .env
sudo cp deploy/allstar-discord-bridge.service /etc/systemd/system/
sudo systemctl enable --now allstar-discord-bridge
journalctl -u allstar-discord-bridge -f
```

Log lines look like: `TX end: 6.2s, 310 frames, lost 0, peak -9.4 dBFS, clipped 0`.
Aim for peaks around −12 to −6 dBFS. Clipping → lower `GAIN_DB` (or the node's TX level). Very quiet → raise it.

## Testing without Discord or a radio

```bash
npm test                                            # 14 tests: parser, resampler quality, UDP end-to-end, Discord player timing
DRY_RUN_WAV=/tmp/out.wav npm start &                # decode what would go to Discord into a WAV
npm run sim -- --tone 1000 --seconds 5 --jitter 8   # fake chan_usrp; also --loss 2, or --wav speech8k.wav
```

On the real box, confirm packets are arriving: `sudo tcpdump -i lo -n udp port 34001 -c 5`.

## Troubleshooting

- **Nothing in the log when the node transmits:** check `tcpdump` above; the ports in `rxchannel` must match `USRP_LISTEN_PORT`.
- **Static/noise instead of audio:** try `USRP_BIG_ENDIAN=1` (shouldn't be needed).
- **Still choppy:** raise `PREBUFFER_FRAMES` (default 10 = 200 ms). Also check CPU: the Pi/hotspot must not be starving.
- **Bot never joins, log shows `ETIMEDOUT ... :2087`:** outbound TCP 2087 is blocked. See Firewall.
- **Bot joins but is muted:** give the bot an explicit *Speak* allow on the voice channel.
- **Linking the bridge node hangs on "connecting":** the `[nodes]` line is missing or uses the wrong IAX port (see On-demand mode).
- **`Cannot find native binding` (`davey`):** `rm -rf node_modules && npm ci`, without `--omit=optional`.

## License

MIT, see `LICENSE`.