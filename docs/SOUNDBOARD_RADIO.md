# Soundboard and radio: the bridge half

The spec is hyperagent/specs/soundboard-radio.md. This file records what the bridge owns and the decisions taken for it. The zellous peer owns the event schema in wireweave, the clip bus and the admin UI.

## Stage 3: soft limiter (done)

- src/voice/limiter.ts sits in OpusMixer.tick in both mixers (Discord to Zellous and Zellous to Discord). It replaces the hard clamp.
- Below 24000 per sample and with unity gain the mix is bit-identical, so speech alone is untouched. A mix whose frame peak exceeds 28000 gets a gain that falls to the target across that frame (no step at the frame edge) and releases over roughly 150 ms. A tanh knee from 24000 caps what remains at 30800, which leaves headroom for Opus decoder overshoot.
- A clip reaches the Discord side as part of the player's own audio stream (spec, Play path), so it adds no mixer source. The witness therefore sums the clip into one player stream and checks that the source count stays at the number of speakers.
- Counters: mixer counters().limiter (frames, limitedFrames, overSamples, peakIn, peakOut, minGain) in /health voiceAudio, and Prometheus voice_limiter_limited_frames_* and voice_limiter_over_samples_*.
- Witness: npm run clip:witness (offline, in the manifest, with --self-test). It drives the real OpusMixer through real Opus encode and decode: a 440 Hz speaker and a second speaker, and a 1320 Hz clip summed into the first stream for 40 frames at amplitude 24000 (a hard clamp would clip 10986 samples; peak before limiting 46112). It requires zero samples at full scale, a decoded peak under 31500, the speech amplitude during the clip at least 60 percent of before it (measured 0.62), the clip tone present during and gone after, speech recovered to 90 percent after, and source count unchanged. A quiet case (9000 plus 9000) must leave the limiter untouched. The self-test feeds eight broken results and requires each to be rejected.
- Not yet witnessed: a clip played from a real Zellous client heard on Discord. That needs the zellous clip bus (stage 1); the live variant of voice:witness for it waits for that.

## Stage 4: decoder decision (ffmpeg-static)

- ffmpeg-static 5.3.0 (ffmpeg 7.0.2, binary release b6.1.1, johnvansickle static build) is an exact-pinned optionalDependency. Its install script downloads the platform binary; the bridge's npm ci --ignore-scripts does not run it, so the binary is fetched on the host with node node_modules/ffmpeg-static/install.js. CI and the Docker image build do not carry it, so radio reports ffmpeg unavailable there instead of failing the build.
- Confirmed on this host (aarch64): ELF 64-bit ARM aarch64, statically linked, runs, sha256 6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce. An MP3 served over local HTTP decoded with -rw_timeout 5000000 -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5 -f s16le -ac 2 -ar 48000 produced exactly 576000 bytes for 3 seconds, which is 3 x 48000 x 4. AAC encodes and the build lists libmp3lame, libopus, libvorbis and the HTTP, HLS and TLS inputs.
- The binary is GPL-3.0-or-later (the build enables GPL libraries). The bridge only spawns it as a separate process and does not link it. The owner should know this before the image ships it.
- ffmpeg decodes faster than real time, so the stage 4 reader paces 20 ms frames itself and applies backpressure (pause the child's stdout) instead of using -re.
- Stage 4 will verify the binary's sha256 against the pinned value per platform and report any mismatch in health, not run it.

## Waiting on the zellous peer

- Kinds and d-tags for the radio event and the soundboard event, the hide list and the roles event shape. The bridge reader does not start until they are reported; nothing is guessed.

## Stage 5

Not started: it needs the zellous play path (stage 1).
