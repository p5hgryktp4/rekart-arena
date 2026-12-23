#!/usr/bin/env node
/**
 * Procedural 48kHz Stereo Audio Synthesizer for the ReKart Arena Official Website Style
 * ("APEX Sunlit Ceramic Motorsport").
 *
 * Generates 100% original, copyright-clean WAV assets in `public/audio/arena/`:
 *   - `arena-telemetry-bgm.wav` : 128 BPM modern motorsport electronic / telemetry pulse loop (15.0s seamless)
 *   - `sfx-transition.wav`      : Clean aerodynamic whoosh + glass harmonic chime
 *   - `sfx-card.wav`            : Crisp tactile precision UI lock-in tick
 *   - `sfx-countdown.wav`       : Motorsport start-gantry telemetry tone
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = path.resolve(__dirname, "..", "public", "audio", "arena");

function clampSample(x) {
  return Math.max(-1, Math.min(1, x));
}

function encodeStereoWav(left, right, sampleRate = 48000) {
  const frames = Math.min(left.length, right.length);
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  let off = 44;
  for (let i = 0; i < frames; i += 1) {
    const l = Math.round(clampSample(left[i]) * 32767);
    const r = Math.round(clampSample(right[i]) * 32767);
    buf.writeInt16LE(l, off);
    buf.writeInt16LE(r, off + 2);
    off += 4;
  }
  return buf;
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * 128 BPM (32 beats = 15.0s exact loop) sleek motorsport synth-telemetry bed.
 */
export function synthesizeArenaTelemetryBgm(sampleRate = 48000) {
  const bpm = 128;
  const beatSec = 60 / bpm; // 0.46875s
  const totalBeats = 32; // 15.0s exact
  const durationSec = totalBeats * beatSec;
  const n = Math.round(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);

  // Uplifting modern tech/motorsport progression: Fmaj7 -> G6 -> Am9 -> C/E (8 beats each)
  const chords = [
    [53, 60, 64, 69], // F3, C4, E4, A4
    [55, 62, 64, 71], // G3, D4, E4, B4
    [57, 64, 67, 71], // A3, E4, G4, B4
    [52, 60, 67, 72], // E3, C4, G4, C5
  ];
  const arpPattern = [0, 1, 2, 3, 2, 1, 3, 2];

  let noiseSeed = 0x51a7c3d9;
  const nextNoise = () => {
    noiseSeed ^= noiseSeed << 13;
    noiseSeed ^= noiseSeed >>> 17;
    noiseSeed ^= noiseSeed << 5;
    return ((noiseSeed >>> 0) / 0xffffffff) * 2 - 1;
  };

  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const beatPos = t / beatSec;
    const barIdx = Math.floor(beatPos / 8) % 4;
    const chord = chords[barIdx];

    // 1. Warm sidechained sub-bass pulse (eighth-note drive)
    const eighthPos = (beatPos * 2) % 1;
    const bassEnv = Math.exp(-eighthPos * 4.2) * (1 - Math.exp(-eighthPos * 60));
    const bassHz = midiToHz(chord[0] - 12);
    const bass =
      (0.72 * Math.sin(2 * Math.PI * bassHz * t) +
        0.28 * Math.tanh(2.0 * Math.sin(2 * Math.PI * bassHz * 2 * t))) *
      bassEnv *
      0.26;

    // 2. Precision 16th-note crystalline stereo synth arpeggio
    const step16 = Math.floor(beatPos * 4);
    const pos16 = (beatPos * 4) % 1;
    const arpNote = chord[arpPattern[step16 % arpPattern.length]];
    const arpHz = midiToHz(arpNote + 12);
    const arpEnv = Math.exp(-pos16 * 5.8) * (1 - Math.exp(-pos16 * 90));
    const arpSig =
      (Math.sin(2 * Math.PI * arpHz * t) +
        0.35 * Math.sin(2 * Math.PI * arpHz * 2.0 * t)) *
      arpEnv *
      0.13;
    const pan = 0.5 + 0.34 * Math.sin(step16 * 0.9);

    // 3. Airy warm pad chord
    let padL = 0;
    let padR = 0;
    for (let c = 1; c < chord.length; c += 1) {
      const hz = midiToHz(chord[c]);
      padL += Math.sin(2 * Math.PI * (hz * 0.999) * t + c) * 0.045;
      padR += Math.sin(2 * Math.PI * (hz * 1.001) * t + c * 1.3) * 0.045;
    }

    // 4. Clean four-on-the-floor soft kick + offbeat hi-hat tick
    const beatFrac = beatPos % 1;
    const kickFreq = 52 + 115 * Math.exp(-beatFrac * 26);
    const kick =
      Math.sin(2 * Math.PI * kickFreq * beatFrac * beatSec) *
      Math.exp(-beatFrac * 11) *
      0.22;

    const hatPos = (beatPos * 2 + 1) % 1;
    const hat = nextNoise() * Math.exp(-hatPos * 34) * 0.045;

    left[i] = bass + kick + padL + arpSig * (1 - pan) * 1.35 + hat * 0.9;
    right[i] = bass + kick + padR + arpSig * pan * 1.35 + hat * 1.1;
  }

  // Smooth 20ms loop crossfade guard
  const fadeSamples = Math.min(960, Math.floor(n * 0.02));
  for (let k = 0; k < fadeSamples; k += 1) {
    const g = k / fadeSamples;
    left[k] *= g;
    right[k] *= g;
    left[n - 1 - k] *= g;
    right[n - 1 - k] *= g;
  }

  return encodeStereoWav(left, right, sampleRate);
}

export function synthesizeArenaTransitionSfx(sampleRate = 48000) {
  const dur = 0.42;
  const n = Math.round(dur * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let seed = 0x13579bdf;

  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const env = Math.sin(Math.PI * Math.pow(t / dur, 0.72)) * Math.exp(-t * 3.8);
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const wn = ((seed >>> 0) / 0xffffffff) * 2 - 1;
    // Filtered aerodynamic sweep + cobalt glass fifth (C5 + G5)
    const sweepHz = 340 + 1400 * (t / dur);
    const chime =
      (Math.sin(2 * Math.PI * 523.25 * t) * 0.55 +
        Math.sin(2 * Math.PI * 783.99 * t) * 0.45) *
      Math.exp(-t * 9.5);
    const whoosh = Math.sin(2 * Math.PI * sweepHz * t * 0.25) * wn * env * 0.28;
    const pan = t / dur;
    left[i] = whoosh * (1.1 - pan * 0.5) + chime * 0.24;
    right[i] = whoosh * (0.6 + pan * 0.5) + chime * 0.26;
  }
  return encodeStereoWav(left, right, sampleRate);
}

export function synthesizeArenaCardSfx(sampleRate = 48000) {
  const dur = 0.24;
  const n = Math.round(dur * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const click = Math.sin(2 * Math.PI * (1200 - t * 2800) * t) * Math.exp(-t * 48) * 0.34;
    const body = Math.sin(2 * Math.PI * 196 * t) * Math.exp(-t * 24) * 0.28;
    const ping = Math.sin(2 * Math.PI * 1046.5 * t) * Math.exp(-t * 18) * 0.14;
    left[i] = click + body + ping * 0.9;
    right[i] = click + body + ping * 1.1;
  }
  return encodeStereoWav(left, right, sampleRate);
}

export function synthesizeArenaCountdownSfx(sampleRate = 48000) {
  const dur = 0.34;
  const n = Math.round(dur * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const attack = 1 - Math.exp(-t * 220);
    const decay = Math.exp(-t * 9.2);
    // Clean F1 / FIA gantry telemetry tone (880 Hz + subtle octave overtone)
    const sig =
      (0.76 * Math.sin(2 * Math.PI * 880 * t) +
        0.24 * Math.sin(2 * Math.PI * 1760 * t)) *
      attack *
      decay *
      0.38;
    left[i] = sig;
    right[i] = sig;
  }
  return encodeStereoWav(left, right, sampleRate);
}

export function ensureArenaAudioAssets(outDir = DEFAULT_OUT_DIR, { force = false } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const specs = [
    { name: "arena-telemetry-bgm.wav", fn: synthesizeArenaTelemetryBgm },
    { name: "sfx-transition.wav", fn: synthesizeArenaTransitionSfx },
    { name: "sfx-card.wav", fn: synthesizeArenaCardSfx },
    { name: "sfx-countdown.wav", fn: synthesizeArenaCountdownSfx },
  ];
  const written = [];
  for (const sp of specs) {
    const file = path.join(outDir, sp.name);
    if (force || !fs.existsSync(file)) {
      const buf = sp.fn(48000);
      fs.writeFileSync(file, buf);
    }
    written.push({
      name: sp.name,
      file,
      bytes: fs.statSync(file).size,
    });
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = ensureArenaAudioAssets(DEFAULT_OUT_DIR, { force: true });
  for (const f of files) {
    console.log(`[ARENA AUDIO] ${f.name} (${(f.bytes / 1024).toFixed(1)} KiB) -> ${f.file}`);
  }
}
