#!/usr/bin/env python3
"""
Batch local Apple Silicon neural TTS synthesizer powered by mlx-audio + Qwen3-TTS 1.7B CustomVoice.

Loads the model ONCE into unified Metal memory and synthesizes all cues in a single pass
with consistent speaker identity, natural Chinese conversational delivery, and China HF mirror support.

Usage:
  HF_ENDPOINT=https://hf-mirror.com .venv-tts/bin/python scripts/qwen3_tts_batch.py \
    --manifest /tmp/cues.json \
    --model mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit \
    --speaker Dylan \
    --language Chinese \
    --instruct "用自然松弛、语速明快、有节奏感的科技区博主口吻讲述，清晰有力，像聊天一样自然。"
"""

import argparse
import json
import os
import sys
import time
import numpy as np
import soundfile as sf

# Default to China HuggingFace mirror & disable Xet (Xet bypasses HF_ENDPOINT in China)
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

import mlx.core as mx
from mlx_audio.tts.utils import load_model


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True, help="Path to JSON array of {beatId, text, outWav}")
    parser.add_argument(
        "--model",
        default="mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit",
        help="MLX Qwen3-TTS CustomVoice model repo ID",
    )
    parser.add_argument("--speaker", default="Dylan", help="Built-in Qwen3-TTS CustomVoice speaker")
    parser.add_argument("--language", default="Chinese", help="Language tag (Chinese / English / Korean / auto)")
    parser.add_argument(
        "--instruct",
        default="用自然松弛、语速明快、有节奏感的科技评测博主口吻讲述，清晰有力，像和朋友聊天一样自然。",
        help="Style/prosody instruction",
    )
    parser.add_argument("--temperature", type=float, default=0.65)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    with open(args.manifest, "r", encoding="utf-8") as f:
        items = json.load(f)

    t0 = time.time()
    model_source = args.model
    if not os.path.isdir(model_source) and os.environ.get("USE_MODELSCOPE", "1") == "1":
        try:
            from modelscope.hub.snapshot_download import snapshot_download as ms_download
            print(f"[Qwen3-TTS] Downloading/loading {model_source} via ModelScope China CDN...", flush=True)
            model_source = ms_download(model_source)
        except Exception as e:
            print(f"[Qwen3-TTS] ModelScope unavailable ({e}), falling back to HF_ENDPOINT={os.environ.get('HF_ENDPOINT')}", flush=True)

    print(f"[Qwen3-TTS] Loading model from {model_source}...", flush=True)
    model = load_model(model_source)
    print(f"[Qwen3-TTS] Model loaded in {time.time() - t0:.1f}s (sample_rate={model.sample_rate} Hz)", flush=True)

    # Verify speaker against model config if available
    supported = []
    if hasattr(model, "get_supported_speakers"):
        try:
            supported = list(model.get_supported_speakers() or [])
        except Exception:
            supported = []
    if supported:
        print(f"[Qwen3-TTS] Supported speakers: {', '.join(supported)}", flush=True)
        # Match case-insensitively
        speaker_lookup = {s.lower(): s for s in supported}
        chosen = speaker_lookup.get(args.speaker.lower())
        if not chosen:
            # Prefer crisp Chinese male/female narrators in order
            for pref in ("dylan", "uncle_fu", "eric", "vivian", "serena", "ryan"):
                if pref in speaker_lookup:
                    chosen = speaker_lookup[pref]
                    break
            chosen = chosen or supported[0]
            print(f"[Qwen3-TTS] Speaker '{args.speaker}' not found, using '{chosen}'", flush=True)
        speaker = chosen
    else:
        speaker = args.speaker

    print(f"[Qwen3-TTS] Synthesizing {len(items)} beats with speaker='{speaker}'...", flush=True)

    for idx, item in enumerate(items):
        beat_id = item["beatId"]
        text = item["text"]
        out_wav = item["outWav"]

        mx.random.seed(args.seed + idx)
        t_item = time.time()

        chunks = []
        sr = int(getattr(model, "sample_rate", 24000))

        if hasattr(model, "generate_custom_voice"):
            gen = model.generate_custom_voice(
                text=text,
                speaker=speaker,
                language=args.language,
                instruct=args.instruct,
                temperature=args.temperature,
                verbose=False,
            )
        else:
            gen = model.generate(
                text=text,
                voice=speaker,
                instruct=args.instruct,
                lang_code=args.language,
                temperature=args.temperature,
                verbose=False,
            )

        for result in gen:
            audio = np.array(result.audio, dtype=np.float32).reshape(-1)
            if audio.size > 0:
                chunks.append(audio)
            if getattr(result, "sample_rate", None):
                sr = int(result.sample_rate)

        if not chunks:
            raise RuntimeError(f"Qwen3-TTS returned empty audio for beat {beat_id}: {text}")

        full_audio = np.concatenate(chunks)
        os.makedirs(os.path.dirname(os.path.abspath(out_wav)), exist_ok=True)
        sf.write(out_wav, full_audio, sr, subtype="PCM_16")
        dur = len(full_audio) / float(sr)
        print(
            f"  [{idx + 1:02d}/{len(items):02d}] beat {beat_id}: {dur:.2f}s audio in {time.time() - t_item:.2f}s",
            flush=True,
        )

    print(f"[Qwen3-TTS] Completed {len(items)} beats in {time.time() - t0:.1f}s total.", flush=True)


if __name__ == "__main__":
    main()
