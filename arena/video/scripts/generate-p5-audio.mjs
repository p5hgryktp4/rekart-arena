#!/usr/bin/env node
/**
 * Zero-dependency 48 kHz stereo PCM WAV generator for Persona 5 style Acid-Jazz / Funk BGM & UI SFX.
 *
 * Produces 100% original, copyright-free procedural audio in `public/audio/p5/`:
 *   - `p5-acid-jazz-bgm.wav` : 128 BPM Tokyo Acid-Jazz / Phantom Funk groove (slap bass + Rhodes 9th chords + syncopated drums + lead stabs)
 *   - `sfx-slash.wav`        : Metallic comic blade whip-slash
 *   - `sfx-slam.wav`         : Heavy dossier / stamp impact thud
 *   - `sfx-cutin.wav`        : All-Out-Attack visor gleam chime + sweep
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUT_DIR = path.join(VIDEO_ROOT, "public", "audio", "p5");
const SAMPLE_RATE = 48000;

function clampSample(x) {
  return Math.max(-1, Math.min(1, x));
}

function softClip(x) {
  return Math.tanh(x);
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Deterministic PRNG for repeatable noise percussion (identical SHA across runs).
 */
function createRng(seed = 0x5035524b) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0xffffffff) * 2 - 1;
  };
}

export function encodeStereoWav(leftFloat32, rightFloat32, sampleRate = SAMPLE_RATE) {
  const frames = Math.min(leftFloat32.length, rightFloat32.length);
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataBytes = frames * numChannels * bytesPerSample;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < frames; i += 1) {
    const l = Math.round(clampSample(leftFloat32[i]) * 32767);
    const r = Math.round(clampSample(rightFloat32[i]) * 32767);
    buf.writeInt16LE(l, offset);
    buf.writeInt16LE(r, offset + 2);
    offset += 4;
  }
  return buf;
}

/**
 * Generate 128 BPM Tokyo Acid-Jazz / Funk-Rock instrumental loop (16 bars = 30.0s, seamless loop).
 */
export function synthesizeAcidJazzBgm(durationSec = 22.5, sampleRate = SAMPLE_RATE) {
  const frames = Math.round(durationSec * sampleRate);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  const rand = createRng(0x50354247);

  const bpm = 128;
  const beatSec = 60 / bpm;
  const sixteenthSec = beatSec / 4;

  // 4-bar Acid-Jazz chord progression: Em9 -> A13 -> F#m9 -> B7(#9)
  const chordProg = [
    [52, 55, 59, 62, 66], // Em9
    [57, 61, 64, 67, 71], // A13 voicing
    [54, 57, 61, 64, 68], // F#m9
    [59, 63, 66, 69, 74], // B7(#9) Hendrix/Persona dominant!
  ];

  // Syncopated 16-step funk bassline offsets (relative to bar root midi)
  const bassRoots = [40, 45, 42, 47]; // E2, A2, F#2, B2
  const bassSteps = [
    { step: 0, semi: 0, len: 1.6 },
    { step: 2, semi: 0, len: 0.8 },
    { step: 3, semi: 10, len: 0.9 },
    { step: 4, semi: 12, len: 1.2 },
    { step: 6, semi: 7, len: 1.1 },
    { step: 8, semi: 0, len: 1.6 },
    { step: 10, semi: 3, len: 0.9 },
    { step: 11, semi: 5, len: 0.9 },
    { step: 12, semi: 7, len: 1.3 },
    { step: 14, semi: 10, len: 0.9 },
    { step: 15, semi: 12, len: 0.8 },
  ];

  // Syncopated Rhodes / Brass comping hits (in 16th steps within each bar)
  const compSteps = [
    { step: 0, dur: 2.2, vel: 0.95 },
    { step: 3, dur: 1.4, vel: 0.82 },
    { step: 6, dur: 2.0, vel: 0.9 },
    { step: 10, dur: 1.5, vel: 0.85 },
    { step: 12, dur: 1.2, vel: 0.78 },
    { step: 14, dur: 1.8, vel: 0.92 },
  ];

  // Acid-jazz pentatonic lead motif on bars 2 & 4
  const leadNotes = [
    { barMod: 1, step: 8, midi: 76, dur: 1.5 },
    { barMod: 1, step: 10, midi: 79, dur: 1.5 },
    { barMod: 1, step: 12, midi: 81, dur: 1.5 },
    { barMod: 1, step: 14, midi: 83, dur: 2.0 },
    { barMod: 3, step: 8, midi: 83, dur: 1.0 },
    { barMod: 3, step: 9, midi: 82, dur: 1.0 },
    { barMod: 3, step: 10, midi: 79, dur: 1.5 },
    { barMod: 3, step: 12, midi: 76, dur: 2.5 },
  ];

  const totalBars = Math.ceil(durationSec / (beatSec * 4));

  for (let bar = 0; bar < totalBars; bar += 1) {
    const barStartSec = bar * 4 * beatSec;
    const chord = chordProg[bar % chordProg.length];
    const bassRoot = bassRoots[bar % bassRoots.length];

    // 1. Drums (16 steps per bar)
    for (let st = 0; st < 16; st += 1) {
      const t0 = barStartSec + st * sixteenthSec;
      const i0 = Math.round(t0 * sampleRate);
      if (i0 >= frames) break;

      // Punchy Kick on 0, 7, 8, 10
      if (st === 0 || st === 7 || st === 8 || st === 10) {
        const kickDur = Math.round(0.22 * sampleRate);
        let phase = 0;
        for (let k = 0; k < kickDur && i0 + k < frames; k += 1) {
          const dt = k / sampleRate;
          const freq = 48 + 130 * Math.exp(-dt * 34);
          phase += (2 * Math.PI * freq) / sampleRate;
          const env = Math.exp(-dt * 13);
          const click = Math.exp(-dt * 140) * 0.35;
          const sig = (Math.sin(phase) * env + click) * 0.58;
          L[i0 + k] += sig;
          R[i0 + k] += sig;
        }
      }

      // Crisp Funk Snare on 4 & 12 (+ ghost note on 15)
      if (st === 4 || st === 12 || st === 15) {
        const isGhost = st === 15;
        const snDur = Math.round((isGhost ? 0.09 : 0.19) * sampleRate);
        const gain = isGhost ? 0.16 : 0.44;
        for (let k = 0; k < snDur && i0 + k < frames; k += 1) {
          const dt = k / sampleRate;
          const body = Math.sin(2 * Math.PI * 195 * dt) * Math.exp(-dt * 28);
          const snap = rand() * Math.exp(-dt * (isGhost ? 38 : 19));
          const sig = (body * 0.45 + snap * 0.75) * gain;
          L[i0 + k] += sig * 0.96;
          R[i0 + k] += sig * 1.04;
        }
      }

      // 16th-note Jazz Hi-Hat (open hat on step 2 & 14)
      const isOpenHat = st === 2 || st === 14;
      const hatDur = Math.round((isOpenHat ? 0.13 : 0.045) * sampleRate);
      const hatVel = isOpenHat ? 0.18 : st % 2 === 0 ? 0.13 : 0.075;
      let prevN = 0;
      for (let k = 0; k < hatDur && i0 + k < frames; k += 1) {
        const dt = k / sampleRate;
        const n = rand();
        const hp = n - prevN; // simple high-pass
        prevN = n;
        const env = Math.exp(-dt * (isOpenHat ? 22 : 75));
        const sig = hp * env * hatVel;
        L[i0 + k] += sig * 1.12;
        R[i0 + k] += sig * 0.88;
      }
    }

    // 2. Slap Funk Bass
    for (const b of bassSteps) {
      const t0 = barStartSec + b.step * sixteenthSec;
      const i0 = Math.round(t0 * sampleRate);
      const durSamples = Math.round(b.len * sixteenthSec * sampleRate);
      const freq = midiToHz(bassRoot + b.semi);
      for (let k = 0; k < durSamples && i0 + k < frames; k += 1) {
        const dt = k / sampleRate;
        const att = Math.min(1, dt / 0.004);
        const env = att * Math.exp(-dt * 6.5);
        // FM slap transient + warm sawtooth/fundamental
        const fm = Math.sin(2 * Math.PI * freq * 3 * dt) * Math.exp(-dt * 28) * 1.7;
        const sig =
          (Math.sin(2 * Math.PI * freq * dt + fm) * 0.72 +
            Math.sin(2 * Math.PI * freq * 2 * dt) * 0.28) *
          env *
          0.36;
        L[i0 + k] += sig;
        R[i0 + k] += sig;
      }
    }

    // 3. Rhodes Electric Piano + Brass Stab Voicings
    for (const c of compSteps) {
      const t0 = barStartSec + c.step * sixteenthSec;
      const i0 = Math.round(t0 * sampleRate);
      const durSamples = Math.round(c.dur * sixteenthSec * sampleRate);
      for (let nIdx = 0; nIdx < chord.length; nIdx += 1) {
        const freq = midiToHz(chord[nIdx]);
        const panL = 0.75 + (nIdx / chord.length) * 0.45;
        const panR = 1.2 - (nIdx / chord.length) * 0.45;
        for (let k = 0; k < durSamples && i0 + k < frames; k += 1) {
          const dt = k / sampleRate;
          const att = Math.min(1, dt / 0.006);
          const env = att * Math.exp(-dt * 4.2) * c.vel;
          const tine = Math.sin(2 * Math.PI * freq * 7 * dt) * Math.exp(-dt * 32) * 0.28;
          const tone =
            Math.sin(2 * Math.PI * freq * dt + tine) +
            0.25 * Math.sin(2 * Math.PI * freq * 2 * dt);
          const sig = tone * env * 0.075;
          L[i0 + k] += sig * panL;
          R[i0 + k] += sig * panR;
        }
      }
    }

    // 4. Stylish Acid-Synth / Violin-style Lead Riff
    for (const ln of leadNotes) {
      if (bar % 4 !== ln.barMod) continue;
      const t0 = barStartSec + ln.step * sixteenthSec;
      const i0 = Math.round(t0 * sampleRate);
      const durSamples = Math.round(ln.dur * sixteenthSec * sampleRate);
      const freq = midiToHz(ln.midi);
      for (let k = 0; k < durSamples && i0 + k < frames; k += 1) {
        const dt = k / sampleRate;
        const vib = Math.sin(2 * Math.PI * 5.8 * dt) * 0.004;
        const f = freq * (1 + vib);
        const att = Math.min(1, dt / 0.012);
        const rel = Math.min(1, (durSamples - k) / (0.02 * sampleRate));
        const env = att * rel * Math.exp(-dt * 2.2);
        // Band-limited rich harmonic wave
        const wave =
          Math.sin(2 * Math.PI * f * dt) * 0.6 +
          Math.sin(2 * Math.PI * f * 2 * dt) * 0.28 +
          Math.sin(2 * Math.PI * f * 3 * dt) * 0.14;
        const sig = wave * env * 0.17;
        L[i0 + k] += sig * 0.92;
        R[i0 + k] += sig * 1.08;
      }
    }
  }

  for (let i = 0; i < frames; i += 1) {
    L[i] = softClip(L[i] * 0.92) * 0.88;
    R[i] = softClip(R[i] * 0.92) * 0.88;
  }
  return encodeStereoWav(L, R, sampleRate);
}

/**
 * Persona 5 Comic Blade Slash SFX (~0.42s)
 */
export function synthesizeSlashSfx(sampleRate = SAMPLE_RATE) {
  const frames = Math.round(0.42 * sampleRate);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  const rand = createRng(0x534c5348);
  let phase = 0;
  let lp = 0;

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const sweepFreq = 2600 * Math.exp(-t * 8.5) + 180;
    phase += (2 * Math.PI * sweepFreq) / sampleRate;
    const n = rand();
    lp += 0.35 * (n - lp);
    const hpNoise = n - lp;
    const env = Math.min(1, t / 0.005) * Math.exp(-t * 11.5);
    const metalRing =
      (Math.sin(2 * Math.PI * 1420 * t) + 0.6 * Math.sin(2 * Math.PI * 2190 * t)) *
      Math.exp(-t * 16) *
      0.28;
    const sig = softClip((hpNoise * 0.85 + Math.sin(phase) * 0.45) * env + metalRing) * 0.82;
    const pan = Math.min(1, t / 0.25);
    L[i] = sig * (1.15 - pan * 0.4);
    R[i] = sig * (0.75 + pan * 0.4);
  }
  return encodeStereoWav(L, R, sampleRate);
}

/**
 * Persona 5 Heavy Dossier / Stamp Slam SFX (~0.34s)
 */
export function synthesizeSlamSfx(sampleRate = SAMPLE_RATE) {
  const frames = Math.round(0.34 * sampleRate);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  const rand = createRng(0x534c414d);
  let phase = 0;

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const freq = 52 + 190 * Math.exp(-t * 42);
    phase += (2 * Math.PI * freq) / sampleRate;
    const sub = Math.sin(phase) * Math.exp(-t * 12);
    const crunch = rand() * Math.exp(-t * 36) * 0.48;
    const sig = softClip((sub * 0.95 + crunch) * 1.15) * 0.85;
    L[i] = sig;
    R[i] = sig;
  }
  return encodeStereoWav(L, R, sampleRate);
}

/**
 * Persona 5 All-Out-Attack Visor Cut-In Chime (~0.38s)
 */
export function synthesizeCutInSfx(sampleRate = SAMPLE_RATE) {
  const frames = Math.round(0.38 * sampleRate);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  const rand = createRng(0x43555449);

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const att = Math.min(1, t / 0.003);
    const chime =
      (Math.sin(2 * Math.PI * 1318.5 * t) * 0.55 +
        Math.sin(2 * Math.PI * 1975.5 * t) * 0.4 +
        Math.sin(2 * Math.PI * 2637.0 * t) * 0.28) *
      att *
      Math.exp(-t * 13);
    const whoosh = rand() * Math.min(1, t / 0.02) * Math.exp(-t * 22) * 0.35;
    const sig = softClip(chime + whoosh) * 0.78;
    L[i] = sig * 1.06;
    R[i] = sig * 0.94;
  }
  return encodeStereoWav(L, R, sampleRate);
}

export function ensureP5AudioAssets(outDir = DEFAULT_OUT_DIR, { force = false } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const staleGoPath = path.join(outDir, "sfx-go.wav");
  if (fs.existsSync(staleGoPath)) {
    fs.rmSync(staleGoPath, { force: true });
  }
  const files = [
    { name: "p5-acid-jazz-bgm.wav", build: () => synthesizeAcidJazzBgm(22.5) },
    { name: "sfx-slash.wav", build: () => synthesizeSlashSfx() },
    { name: "sfx-slam.wav", build: () => synthesizeSlamSfx() },
    { name: "sfx-cutin.wav", build: () => synthesizeCutInSfx() },
  ];

  const generated = [];
  for (const item of files) {
    const fullPath = path.join(outDir, item.name);
    if (force || !fs.existsSync(fullPath)) {
      const buf = item.build();
      fs.writeFileSync(fullPath, buf);
      generated.push({ file: fullPath, bytes: buf.byteLength, cached: false });
    } else {
      const stat = fs.statSync(fullPath);
      generated.push({ file: fullPath, bytes: stat.size, cached: true });
    }
  }
  return generated;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const force = process.argv.includes("--force");
  const results = ensureP5AudioAssets(DEFAULT_OUT_DIR, { force });
  for (const r of results) {
    console.log(
      `[P5 AUDIO] ${r.cached ? "OK (cached)" : "GENERATED"} ${path.relative(VIDEO_ROOT, r.file)} (${(r.bytes / 1024).toFixed(1)} KiB)`
    );
  }
}
