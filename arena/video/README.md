# ReKart Arena — Programmatic Tri-Locale Intro Video Studio

Programmatic **zh / en / ko** official intro video generator for **ReKart Arena** (`https://arena.rekart.racing`), built with **Remotion + Local Apple Silicon Qwen3-TTS 1.7B (`mlx-audio`) + Original `title.mp3` BGM**.

## Directory & Asset Layout

| Path | Tracked in Git | Purpose |
|---|---|---|
| `scripts/glm-scripts.json` | Yes | Authoritative 5-act, 34-beat tri-locale (`zh` / `en` / `ko`) narration & visual card copy |
| `scripts/script-data.mjs` | Yes | Maps each beat to visual slots (`clip-1..6`, `bumper_*`, ceramic cards, `2.8` AI demo) & per-locale voice profiles (`Dylan` / `ryan` / `sohee`) |
| `scripts/footage-manifest.json` | Yes | Exact byte sizes & SHA-256 checksums for the 8 source video clips |
| `scripts/brand-transitions/` | Yes | Source HTML & deterministic 60fps CDP renderer (`render-transitions.mjs`) for `intro-light.mp4` / `outro-light.mp4` |
| `~/.cache/rekart-arena-video-assets/` | No (shared local archive) | Archived `clip-1..6.mp4` + `intro-light.mp4` + `outro-light.mp4` (~173 MiB, survives `~/Downloads` & worktree cleanup) |
| `WebClient/public/assets/sounds/bgm/title.mp3` | Yes (repo) | Original game BGM source mastered into `public/audio/title-bgm.mp3` |
| `~/.cache/modelscope/models/mlx-community--Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit` | No (auto-cached) | Local Qwen3-TTS 1.7B weights (~2.9 GB, auto-downloaded via ModelScope China CDN on first run) |
| `../../.rekart-arena-media/` | No (gitignored) | Web-compressed (`<25 MiB` Cloudflare Workers limit) `arena-intro-{zh,en,ko}.mp4` + `-poster.jpg` consumed by `arena/portal/serve-portal.mjs --export-static` |

## First-Time Machine Setup

```sh
cd arena/video
npm ci
npm run setup:assets   # Verifies SHA-256 from ~/.cache/rekart-arena-video-assets/ -> public/footage/ + cover-bg.jpg
npm run bgm            # Masters WebClient/public/assets/sounds/bgm/title.mp3 -> public/audio/title-bgm.mp3
npm run setup:tts      # Creates Python 3.12 .venv-tts with mlx-audio + modelscope (Tsinghua PyPI mirror)
```

## Day-to-Day Editing & Re-Generation

1. **Edit narration or card copy**: update `scripts/glm-scripts.json` (or layout/styling in `src/components/BeatVisuals.tsx`, `src/scenes/CoverStill.tsx`, `src/ArenaIntroVideo.tsx`).
2. **Typecheck & preview interactively**:
   ```sh
   npm run typecheck
   npm run studio
   ```
3. **Cloud TTS via Fish Audio S3 Pro (recommended)**:
   Put your key (and optional voice ID) in gitignored `arena/video/.env.local`:
   ```sh
   FISH_API_KEY="your_fish_audio_api_key"
   FISH_AUDIO_MODEL="s3-pro"      # or s3-pro-free ($0 dev tier)
   FISH_VOICE_ID_ZH=""            # pick via npm run fish:voices below
   ```
   Browse Chinese voices, audition 3 key beats (`0.1, 1.4, 2.9`), then build the full Chinese video:
   ```sh
   npm run fish:voices -- --locale zh --limit 15
   npm run fish:sample:zh -- --voice <reference_id>
   npm run build:zh:fish          # beats are cached in .cache/fish-audio/
   ```
4. **Local TTS fallback (Qwen3-TTS) & multi-locale render**:
   ```sh
   # Single locale (e.g. zh)
   npm run build:zh

   # Or all 3 locales (zh: Dylan 1.14x, en: ryan 1.12x, ko: sohee 1.22x)
   npm run tts:all
   npm run render:all
   ```
5. **Compress & export to portal (strictly `< 25 MiB` for Cloudflare Workers Assets)**:
   ```sh
   npm run export:portal
   ```
6. **Rebuild & deploy portal** (from repo root, per `docs/agents/HOSTS.md` §1.2):
   ```sh
   rm -rf arena/portal/dist/media
   REKART_ARENA_MEDIA_DIR=.rekart-arena-media \
   REKART_ARENA_TURNSTILE_SITE_KEY=0x4AAAAAAGorKk2fSSv5_rk4 \
   REKART_ARENA_QQ_GROUP=1128591936 \
   node arena/portal/serve-portal.mjs --export-static arena/portal/dist
   cd arena/portal && npx wrangler deploy
   ```

## Regenerating Brand Intro / Outro Bumpers (Optional)

If you ever update the logo/domain animation in `scripts/brand-transitions/render-transitions.mjs`:

```sh
node ./scripts/brand-transitions/render-transitions.mjs
cp ~/.cache/rekart-arena-video-assets/brand-transitions/rekart-arena-intro-light-1080p60.mp4 ~/.cache/rekart-arena-video-assets/intro-light.mp4
cp ~/.cache/rekart-arena-video-assets/brand-transitions/rekart-arena-outro-light-1080p60.mp4 ~/.cache/rekart-arena-video-assets/outro-light.mp4
```

## Programmatic Persona 5 Race Opener (`P5RaceOpener` & `P5RacePoster`)

Reusable **Persona 5** style **REKART ARENA** match opener (Calling Card & 2D Vector Top-Down Track Circuit Dossier → Match Format Rules → All-Out-Attack Contender Cut-Ins with `中文名 (kartId)` → 3-2-1 Countdown direct cut-to-race) with zero copyrighted external assets, deterministic `.1s` spline 2D vector top-down track thumbnails (`minimaps/<trackId>.svg`), procedural 48 kHz Acid-Jazz BGM & SFX, `.ksvx` auto-extraction, and automatic `ffmpeg` stitching onto any existing race MP4:

```sh
cd arena/video

# 1. Generate all 22 popular speed track top-down thumbnails + HTML visual inspection gallery
npm run p5:minimaps

# 2. Interactive GUI preview & live prop editing in Remotion Studio (select `P5RaceOpener` or `P5RacePoster`)
npm run studio

# 3. Render default 8-car battle opener (1080p60) + 16:9 poster PNG
npm run p5:render

# 4. Render from custom match JSON (or `--preset star-invitational`)
node ./scripts/render-p5-opener.mjs --props ./presets/p5-battle-8car.zh.json --out ./out/p5-opener.mp4

# 5. Auto-generate opener directly from any `.ksvx` / `.ksvx.gz` replay (auto-enriches track, minimap & kart names)
node ./scripts/render-p5-opener.mjs --from-ksvx ../verify-physics/golden/village_R01.ksvx --locale zh --out ./out/p5-from-ksvx.mp4

# 6. Auto-match an existing race video's resolution/FPS and stitch [Opener + Race] into one complete MP4
node ./scripts/render-p5-opener.mjs \
  --props ./presets/p5-battle-8car.zh.json \
  --race-video ../../.rekart-arena-media/arena-highlight.mp4 \
  --concat-out ./out/full-race-with-p5-opener.mp4
```

