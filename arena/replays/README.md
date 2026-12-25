# ReKart Arena Replay Render Worker & Battle Pipeline Ops Runbook (`X-124`)

## 1. Prerequisites

- **Node.js 20+**
- **Chrome / Chromium** (GPU / Apple Silicon host recommended for 720p60 WebGL capture)
- **ffmpeg + ffprobe** on `PATH`
- **WebClient assets** accessible via `--webclient-url http://127.0.0.1:3000` (or local auto-spawned server)

## 2. Cloudflare Gateway Setup (Manual One-Time Prerequisites)

1. Enable **Cloudflare R2** in the Cloudflare Dashboard for the `rekart-arena-api` account.
2. Create the dedicated **public** replay media bucket (strictly isolated from private `rekart-arena-ciphertexts`):
   ```sh
   cd arena/api
   npx wrangler r2 bucket create rekart-arena-media
   ```
3. Uncomment the `ARENA_MEDIA_R2` `[[r2_buckets]]` block in `arena/api/wrangler.toml` (and optionally set `MEDIA_PUBLIC_BASE_URL = "https://media.arena.rekart.racing"` if a custom domain is attached).
4. Configure strictly distinct secrets (>= 16 chars, no two secrets equal):
   ```sh
   npx wrangler secret put JUDGE_RUNNER_SECRET
   npx wrangler secret put CONFIDENTIAL_JUDGE_SECRET
   npx wrangler secret put REPLAY_PUBLISHER_SECRET
   npx wrangler deploy
   ```
5. Verify `/health` reports `"mediaR2Connected": true` and `"replayPublisherConfigured": true`.
   - R2 replay videos support up to **1 GiB** per video (`> 64 MiB` files automatically use 16 MiB chunked R2 multipart upload to stay under Cloudflare Edge's 100 MiB per-request body limit).

## 3. Daily 8-Car Battle Batch Runner (`X-122`)

Run after daily 20:00 UTC+8 qualification cutoff (skips automatically if no new/updated models entered the pool):

```sh
JUDGE_RUNNER_SECRET=<judge_secret> node arena/judge/battle-runner-cli.mjs \
  --all-boards \
  --endpoint https://api.arena.rekart.racing \
  --pack-dir /path/to/rekart-physics-pack \
  --rounds 4 \
  --max-replays 16 \
  --json
```

Each multi-car match exports `.ksvx` (`mode: "battle"`, authoritative `rank` per car), uploads out-of-band to `/v1/judge/battle-replays/:board`, and publishes ratings + `replayArtifacts` to `/v1/judge/battle-results/:board`, which auto-enqueues dual-video rendering at 720p60 (`chase_near` + auto-follow, and champion fixed `chase_near`).

## 4. Render Worker CLI Commands

- **Check queue depth & failed replays**:
  ```sh
  REPLAY_PUBLISHER_SECRET=<pub_secret> node arena/replays/render-worker-cli.mjs \
    --status --endpoint https://api.arena.rekart.racing
  ```
- **Drain queue once**:
  ```sh
  REPLAY_PUBLISHER_SECRET=<pub_secret> node arena/replays/render-worker-cli.mjs \
    --once --endpoint https://api.arena.rekart.racing --json
  ```
- **Run continuous daemon** (handles `SIGINT`/`SIGTERM` cleanly by finishing the active job before exiting):
  ```sh
  REPLAY_PUBLISHER_SECRET=<pub_secret> node arena/replays/render-worker-cli.mjs \
    --loop --poll-ms 10000 --endpoint https://api.arena.rekart.racing
  ```
- **Batch retry failed replays**:
  ```sh
  REPLAY_PUBLISHER_SECRET=<pub_secret> node arena/replays/render-worker-cli.mjs \
    --retry-failed --limit 20 --endpoint https://api.arena.rekart.racing
  ```
- **Local direct render & publish** (720p60: TT → `chase_near` packaged with 16:9 `ArenaTimeTrialPoster` + 2.0s `ArenaTimeTrialCoverIntro` + evergreen 4.8s `ArenaTimeTrialRulesOpener` + evergreen 5.5s `ArenaBroadcastOutro`; multi-car battle → `chase_near` + auto-follow, and champion fixed `chase_near` with full Battle broadcast packaging):
  ```sh
  REPLAY_PUBLISHER_SECRET=<pub_secret> node arena/replays/render-worker-cli.mjs \
    --publish-local <file.ksvx> --endpoint https://api.arena.rekart.racing --team <team>
  ```
- **Local one-shot broadcast recording** (add `--broadcast` to `record-replay-video.mjs` for standalone Time Trial Cover + Rules Opener + Race + Evergreen Outro packaging without publishing):
  ```sh
  node WebClient/scripts/record-replay-video.mjs \
    --ksvx <file.ksvx> --out <out-tt-broadcast.mp4> \
    --mode chase_near --broadcast --board single_tt
  ```
- **High-bitrate 4K60 export & external scratch disk** (online worker defaults stay `1280x720@60` / `5 Mbps`; passing `--width 3840 --height 2160` auto-scales bitrate to `80 Mbps`, overridable via `--bitrate <Mbps>`):
  ```sh
  # Optional: point large temp captures & concat intermediates to external SSD
  # (on macOS, grant Removable Volumes / Full Disk Access if targeting /Volumes/<SSD>;
  #  unwritable paths automatically warn and fall back to os.tmpdir()).
  REKART_RENDER_TMP_DIR=/Volumes/SD512GSSD/rekart-render-tmp \
    node WebClient/scripts/record-replay-video.mjs \
      --ksvx <file.ksvx> --out <out-4k60.mp4> \
      --width 3840 --height 2160 --fps 60 --bitrate 80 --mode chase_near
  ```
  Encoding auto-selects hardware `h264_videotoolbox` (`-hwaccel videotoolbox`) on macOS with automatic `libx264` fallback (`--encoder auto|videotoolbox|libx264` or `REKART_VIDEO_ENCODER`), and broadcast packaging splices canonical segments via lossless `-c:v copy`.

## 5. Daemon Supervision Templates

### macOS `launchd` (`~/Library/LaunchAgents/racing.rekart.arena-render-worker.plist`)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>racing.rekart.arena-render-worker</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/repo/arena/replays/render-worker-cli.mjs</string>
    <string>--loop</string>
    <string>--poll-ms</string><string>10000</string>
    <string>--endpoint</string><string>https://api.arena.rekart.racing</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>REPLAY_PUBLISHER_SECRET</key><string>REPLACE_ME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/rekart-render-worker.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/rekart-render-worker.err.log</string>
</dict>
</plist>
```

### Linux `systemd` (`/etc/systemd/system/rekart-arena-render-worker.service`)

```ini
[Unit]
Description=ReKart Arena Replay Render Worker
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/rekart-arena
EnvironmentFile=/etc/rekart-arena/render-worker.env
ExecStart=/usr/bin/node arena/replays/render-worker-cli.mjs --loop --poll-ms 10000 --endpoint https://api.arena.rekart.racing
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=900

[Install]
WantedBy=multi-user.target
```

## 6. Production Smoke Checklist

1. Submit 1 standard TT model and 1 TAS run → confirm `passed` & `queuedReplays` populated.
2. Run `--status` → confirm `pendingBatchCount` or `queueDepth` increments.
3. Run `--once` → confirm TT renders in `chase_near` (`cameraMode: "chase_near"`, `overlayStyle: "client-replay-theater"`), uploads to `ARENA_MEDIA_R2`, and publishes.
4. Run `battle-runner-cli.mjs` on a 2+ model `battle_single` pool → confirm multi-car `.ksvx` stages via `/battle-replays/battle_single`, publishes via `/battle-results/battle_single`, and renders dual 720p60 videos (`chase_near` + auto-follow, and champion fixed `chase_near`).
5. Verify on `https://arena.rekart.racing/#/replays`: playback, HTTP `Range: bytes=0-1023` (`206`), `.ksvx`/`.ksv` downloads, battle dual-video switcher, and `ARENA_R2` isolation.
