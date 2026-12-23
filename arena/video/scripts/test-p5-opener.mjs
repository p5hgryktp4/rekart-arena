#!/usr/bin/env node
/**
 * Unit & integration verification suite for Persona 5 & Official Arena Race Opener / Tournament.
 *
 * Covers:
 *   1. Procedural WAV synthesizer header & non-silent RMS signal integrity
 *   2. Single-Source-of-Truth track enrichment & `REKART ARENA` tournament branding (zero `PHANTOM GRAND PRIX`)
 *   3. Authoritative `arena/portal/kart-names.json` Chinese kart name + raw ID formatting (`<中文名> (<kartId>)`)
 *   4. `.ksvx` replay auto-extraction (real golden single-car & synthetic 8-car battle)
 *   5. Pure-vector 2D top-down `.1s` spline track map generation across all 22 popular speed tracks
 *   6. Timeline pacing: Act 3 wave hold duration (>= 4.5s/wave) & Act 4 countdown beat (>= 0.85s/digit)
 *   7. CLI argument parser & preset resolution
 *   8. Adaptive 2..32 tournament topology & Official Arena Website pipeline (`https://` URL prefix, rich Act 1, HUD countdown)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_P5_OPENER_PROPS,
  P5_COUNTDOWN_BEAT_SEC,
  computeP5CountdownStepFrames,
  computeP5Timeline,
} from "../src/p5/types.ts";
import {
  ensureArenaAudioAssets,
  synthesizeArenaCountdownSfx,
} from "./generate-arena-audio.mjs";
import {
  ensureP5AudioAssets,
  synthesizeSlashSfx,
} from "./generate-p5-audio.mjs";
import {
  P5_MINIMAP_HEIGHT,
  P5_MINIMAP_WIDTH,
  renderP5TrackMinimap,
} from "./generate-p5-track-minimaps.mjs";
import {
  buildP5OpenerProps,
  buildP5OpenerPropsFromKsvx,
  formatKartDisplayName,
  resolveTrackMetadata,
} from "./p5-opener-data.mjs";
import {
  buildP5TournamentPlan,
  buildP5TournamentPlanFromDirectory,
} from "./p5-tournament-data.mjs";
import { parseP5CliArgs } from "./render-p5-opener.mjs";
import { parseP5TournamentCliArgs } from "./render-p5-tournament.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "..", "..");

function testWavSynthesis() {
  const slashWav = synthesizeSlashSfx(48000);
  assert.equal(slashWav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(slashWav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(slashWav.readUInt16LE(22), 2); // stereo
  assert.equal(slashWav.readUInt32LE(24), 48000);

  let energy = 0;
  for (let off = 44; off < slashWav.length; off += 2) {
    const s = slashWav.readInt16LE(off) / 32768;
    energy += s * s;
  }
  const rms = Math.sqrt(energy / ((slashWav.length - 44) / 2));
  assert.ok(rms > 0.03, `Expected non-silent SFX RMS > 0.03, got ${rms}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-p5-audio-test-"));
  try {
    const files = ensureP5AudioAssets(tmpDir, { force: true });
    assert.equal(files.length, 4);
    for (const f of files) {
      assert.ok(fs.existsSync(f.file) && f.bytes > 10000);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("  [PASS] Persona 5 procedural WAV synthesis & 48kHz stereo PCM validation");
}

function testKartNamesAndTournamentBrand() {
  assert.equal(formatKartDisplayName("whiteknightxun"), "光明骑士 迅 (whiteknightxun)");
  assert.equal(formatKartDisplayName("cottonxun"), "棉花糖 迅 (cottonxun)");
  assert.equal(formatKartDisplayName("saberv1"), "尖锋 V1 (saberv1)");
  assert.equal(formatKartDisplayName("plasmax_ext"), "等离子 X EXT (plasmax_ext)");
  assert.equal(formatKartDisplayName("burstxun"), "爆烈 迅 (burstxun)");
  assert.equal(formatKartDisplayName("marathonxun"), "马拉松 迅 (marathonxun)");
  assert.equal(formatKartDisplayName("paragonx"), "游侠 X (paragonx)");
  assert.equal(formatKartDisplayName("solidv1"), "合金 V1 (solidv1)");
  assert.equal(formatKartDisplayName("demo_kart"), "演示原型车 S1 (demo_kart)");
  assert.equal(formatKartDisplayName("bumblebee"), "bumblebee");
  assert.equal(
    formatKartDisplayName("光明骑士 迅 (whiteknightxun)"),
    "光明骑士 迅 (whiteknightxun)"
  );

  const presetJson = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-battle-8car.zh.json"), "utf8")
  );
  const resolved = buildP5OpenerProps(presetJson);
  assert.equal(resolved.event.brandName, "REKART ARENA");
  assert.equal(resolved.event.siteUrl, "https://arena.rekart.racing");
  assert.equal(resolved.event.titleSub, "REKART ARENA");
  assert.ok(!JSON.stringify(resolved).includes("PHANTOM GRAND PRIX"));
  assert.equal("racePreviewClipSrc" in resolved.video, false);
  assert.equal(resolved.track.minimapSrc, "minimaps/village_R01.svg");
  assert.equal(resolved.racers[0].kart, "光明骑士 迅 (whiteknightxun)");
  assert.equal(resolved.racers[1].kart, "棉花糖 迅 (cottonxun)");
  assert.equal(resolved.racers[3].kart, "等离子 X EXT (plasmax_ext)");
  assert.equal("gridHeading" in resolved.cta, false);
  assert.equal("launchTitle" in resolved.cta, false);
  assert.equal("launchSub" in resolved.cta, false);
  console.log("  [PASS] REKART ARENA tournament branding & Chinese kart name (with raw ID) formatting");
}

function testTimelinePacing() {
  const tl8 = computeP5Timeline(DEFAULT_P5_OPENER_PROPS);
  // Act 3: 8 racers -> 2 waves, each wave >= 4.5s (270 frames @ 60fps) for comfortable reading
  assert.equal(tl8.waveCount, 2);
  assert.ok(
    tl8.rosterWaveFrames >= 270,
    `Expected Act 3 wave >= 270 frames (4.5s @ 60fps), got ${tl8.rosterWaveFrames}`
  );

  // Act 4: pure 3-2-1 countdown (~0.9s/digit = 54 frames @ 60fps, 162 frames total, ends immediately after "1")
  assert.ok(P5_COUNTDOWN_BEAT_SEC >= 0.85 && P5_COUNTDOWN_BEAT_SEC <= 1.1);
  const stepFrames = computeP5CountdownStepFrames(tl8.fps, tl8.countdownFrames);
  assert.equal(stepFrames, 54);
  assert.equal(tl8.countdownFrames, stepFrames * 3);
  console.log(
    `  [PASS] Timeline pacing: Act 3 wave=${(tl8.rosterWaveFrames / tl8.fps).toFixed(2)}s/wave, Act 4 pure 3-2-1=${(tl8.countdownFrames / tl8.fps).toFixed(2)}s (${(stepFrames / tl8.fps).toFixed(2)}s/digit), total=${tl8.totalSec}s`
  );
}

function testTrackAndFormatEnrichment() {
  const zhTrack = resolveTrackMetadata("forest_R02", "zh");
  assert.equal(zhTrack.id, "forest_R02");
  assert.equal(zhTrack.name, "森林 发夹");
  assert.equal(zhTrack.laps, 2);
  assert.equal(zhTrack.difficulty, 4);
  assert.equal(zhTrack.minimapSrc, "minimaps/forest_R02.svg");

  const koProps = buildP5OpenerProps(
    {
      track: { id: "northeu_R01" },
      racers: [
        { name: "TeamAlpha", kartId: "whiteknightxun", stepDtMs: 8 },
        { name: "TeamBeta", kartId: "cottonxun", stepDtMs: 16 },
      ],
    },
    { locale: "ko", mode: "battle" }
  );
  assert.equal(koProps.locale, "ko");
  assert.equal(koProps.track.name, "노르테유 익스프레스");
  assert.equal(koProps.format.rules.length, 4);
  assert.equal(koProps.racers.length, 2);
  assert.equal(koProps.racers[0].kart, "光明骑士 迅 (whiteknightxun)");
  console.log("  [PASS] Track catalog & trilingual format rule enrichment (zh/en/ko)");
}

function testKsvxExtraction() {
  const goldenPath = path.join(
    REPO_ROOT,
    "arena",
    "verify-physics",
    "golden",
    "village_R01.ksvx"
  );
  if (fs.existsSync(goldenPath)) {
    const props = buildP5OpenerPropsFromKsvx(goldenPath, { locale: "zh" });
    assert.equal(props.track.id, "village_R01");
    assert.equal(props.track.name, "城镇 高速公路");
    assert.ok(props.racers.length >= 1);
  }

  const syntheticBattleDoc = {
    schema: "ksvx/v1.0",
    mode: "battle",
    trackId: "pirate_R01",
    engineId: "rekart_phys",
    laps: 2,
    stepDtMs: 16,
    frameFields: ["tMs", "x", "y", "z", "vx", "vy", "vz"],
    cars: Array.from({ length: 8 }, (_, idx) => ({
      slotIndex: idx,
      team: `PhantomTeam_${idx + 1}`,
      kartId: idx % 2 === 0 ? "cottonxun" : "whiteknightxun",
      decisionStepDtMs: idx < 2 ? 8 : 16,
      ratingBefore: 1720 - idx * 25,
      finishMs: 95000 + idx * 410,
      frames: [
        [0, 0, 0, 0, 0, 0, 0],
        [1000, 10, 20, 0, 68, 12, 0],
      ],
    })),
  };
  const battleProps = buildP5OpenerPropsFromKsvx(
    Buffer.from(JSON.stringify(syntheticBattleDoc), "utf8"),
    { locale: "zh" }
  );
  assert.equal(battleProps.track.name, "海盗 绝壁海湾");
  assert.equal(battleProps.racers.length, 8);
  assert.equal(battleProps.racers[0].kart, "棉花糖 迅 (cottonxun)");
  assert.equal(battleProps.racers[1].kart, "光明骑士 迅 (whiteknightxun)");
  assert.equal(battleProps.racers[0].statPrimary, "1720 PTS");
  assert.ok(!JSON.stringify(battleProps.racers).includes("95000"));
  console.log("  [PASS] .ksvx replay auto-extraction with Chinese kart names + spoiler-free stats");
}

function testPopular22Minimaps() {
  const sampleRendered = renderP5TrackMinimap("village_R01");
  assert.equal(sampleRendered.width, P5_MINIMAP_WIDTH);
  assert.equal(sampleRendered.height, P5_MINIMAP_HEIGHT);
  assert.equal(sampleRendered.sourceKind, "1s-course-spline");
  assert.ok(sampleRendered.lapLengthM > 3000 && sampleRendered.lapLengthM < 4500);
  assert.ok(sampleRendered.startMarkerScreen);
  assert.ok(sampleRendered.transparentSvg.includes("<svg"));
  assert.ok(sampleRendered.transparentSvg.includes("#FAFAFA"));

  const desertRendered = renderP5TrackMinimap("desert_R01");
  assert.ok(desertRendered.overpassCount >= 4, "Expected desert_R01 spiral ramp overpasses");

  const factoryRendered = renderP5TrackMinimap("factory_R01");
  assert.equal(factoryRendered.shortcutCount, 2, "Expected 2 shortcuts on factory_R01");

  const manifestPath = path.join(
    VIDEO_ROOT,
    "out",
    "popular-22-minimaps",
    "manifest.json"
  );
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.count, 22);
    assert.equal(manifest.schema, "rekart-p5-popular-minimaps/v2-vector-2d");
    for (const item of manifest.tracks) {
      assert.ok(fs.existsSync(item.framedAbsPath), `Missing framed SVG ${item.framedAbsPath}`);
      assert.ok(fs.existsSync(item.publicSvgPath), `Missing public SVG ${item.publicSvgPath}`);
      assert.ok(item.lapLengthM > 2500);
      assert.equal(item.hasStartLine, true);
    }
  }
  console.log("  [PASS] Pure-vector 2D top-down .1s spline track map renderer & 22 popular tracks audit");
}

function testCliParser() {
  const parsed = parseP5CliArgs([
    "--preset",
    "star-invitational",
    "--locale",
    "en",
    "--track",
    "village_R01",
    "--date",
    "2026-12-26",
    "--time",
    "21:00 UTC+8",
    "--poster-only",
    "--race-video",
    "race.mp4",
    "--concat-out",
    "full.mp4",
    "--with-popular-sheet",
    "--fps",
    "60",
  ]);
  assert.equal(parsed.preset, "star-invitational");
  assert.equal(parsed.locale, "en");
  assert.equal(parsed.track, "village_R01");
  assert.equal(parsed.date, "2026-12-26");
  assert.equal(parsed.time, "21:00 UTC+8");
  assert.equal(parsed.posterOnly, true);
  assert.equal(parsed.raceVideoPath, "race.mp4");
  assert.equal(parsed.concatOutPath, "full.mp4");
  assert.equal(parsed.alsoPopularSheet, true);
  assert.equal(parsed.fps, 60);

  const dateOverrideProps = buildP5OpenerProps(
    {},
    { date: "2026-12-26", time: "21:00 UTC+8" }
  );
  assert.equal(dateOverrideProps.event.dateStamp, "2026-12-26");
  assert.equal(dateOverrideProps.event.dayOfWeek, "SAT");
  assert.equal(dateOverrideProps.event.timeOfDay, "21:00 UTC+8");
  console.log("  [PASS] CLI flag parsing, date/weekday auto-derivation & --poster-only override");
}

function testAdaptiveTournamentPipeline() {
  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );

  // 1. N = 6 (<= 8): auto-collapses into `single_final` (P5RaceOpener -> P5TournamentPodium, 0 qualifier advancement scenes)
  const plan6 = buildP5TournamentPlan({
    ...preset32,
    event: { ...preset32.event, title: undefined, roundLabel: undefined },
    entrants: preset32.entrants.slice(0, 6),
  });
  assert.equal(plan6.structureMode, "single_final");
  assert.equal(plan6.totalEntrants, 6);
  assert.equal(plan6.groupCount, 1);
  assert.equal(plan6.totalMatches, 1);
  assert.equal(plan6.chapters[0].compositionId, "P5RaceOpener");
  assert.equal(plan6.chapters[1].compositionId, "P5TournamentPodium");
  assert.equal(
    plan6.chapters.filter((c) => c.compositionId === "P5TournamentAdvancement").length,
    0
  );

  // 2. N = 16: auto-adapts to `two_round_2group` (2 groups x top 4 -> 8-car Final = 3 matches, 2 advancement scenes)
  const plan16 = buildP5TournamentPlan({
    ...preset32,
    event: { ...preset32.event, title: undefined, roundLabel: undefined },
    entrants: preset32.entrants.slice(0, 16),
  });
  assert.equal(plan16.structureMode, "two_round_2group");
  assert.equal(plan16.groupCount, 2);
  assert.equal(plan16.finalistCount, 8);
  assert.equal(plan16.totalMatches, 3);
  assert.equal(
    plan16.chapters.filter((c) => c.compositionId === "P5TournamentAdvancement").length,
    2
  );

  // 3. N = 24: auto-adapts to `two_round_3group` (3 groups x top 3/3/2 -> 8-car Final = 4 matches, 3 advancement scenes)
  const plan24 = buildP5TournamentPlan({
    ...preset32,
    event: { ...preset32.event, title: undefined, roundLabel: undefined },
    entrants: preset32.entrants.slice(0, 24),
  });
  assert.equal(plan24.structureMode, "two_round_3group");
  assert.equal(plan24.groupCount, 3);
  assert.equal(plan24.finalistCount, 8);
  assert.equal(plan24.totalMatches, 4);

  // 4. N = 32: `two_round_4group` (4 groups x top 2 -> 8-car Final = 5 matches, cumulative locked finalists 2->4->6->8)
  const plan32 = buildP5TournamentPlan(preset32);
  assert.equal(plan32.structureMode, "two_round_4group");
  assert.equal(plan32.totalEntrants, 32);
  assert.equal(plan32.groupCount, 4);
  assert.equal(plan32.finalistCount, 8);
  assert.equal(plan32.totalMatches, 5);
  assert.equal(plan32.posterProps.tournamentGroups.length, 4);
  const adv32 = plan32.chapters.filter(
    (c) => c.compositionId === "P5TournamentAdvancement"
  );
  assert.equal(adv32.length, 4);
  assert.deepEqual(
    adv32.map((c) => c.props.lockedFinalistCount),
    [2, 4, 6, 8]
  );
  const finalIntro32 = plan32.chapters.find(
    (c) => c.id.endsWith("grand-final-intro")
  );
  assert.equal(finalIntro32.props.racers.length, 8);
  assert.equal(finalIntro32.props.racers[0].originBadge, "A组 #1");
  assert.equal(finalIntro32.props.racers[7].originBadge, "D组 #2");

  // 5. Direct directory scan of 5 `.ksvx` + `.mp4` files (32-car tournament: 4 qualifiers + 1 final)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-p5-tourney-dir-"));
  try {
    const groups = [
      preset32.entrants.slice(0, 8),
      preset32.entrants.slice(8, 16),
      preset32.entrants.slice(16, 24),
      preset32.entrants.slice(24, 32),
    ];
    const finalists = [];
    groups.forEach((grp, gIdx) => {
      const stem = `0${gIdx + 1}_group_${["a", "b", "c", "d"][gIdx]}`;
      const doc = {
        schema: "ksvx/v1.0",
        mode: "battle",
        trackId: gIdx % 2 === 0 ? "village_R01" : "forest_R02",
        engineId: "rekart_phys",
        laps: 2,
        stepDtMs: 16,
        frameFields: ["tMs", "x", "y", "z"],
        cars: grp.map((e, cIdx) => ({
          slotIndex: cIdx,
          team: e.name,
          kartId: e.kartId,
          decisionStepDtMs: e.stepDtMs,
          finished: cIdx < 7,
          finishMs: cIdx < 7 ? 108000 + cIdx * 380 : null,
          frames: [[0, 0, 0, 0]],
        })),
      };
      finalists.push(grp[0], grp[1]);
      fs.writeFileSync(
        path.join(tmpDir, `${stem}.ksvx`),
        JSON.stringify(doc),
        "utf8"
      );
      fs.writeFileSync(path.join(tmpDir, `${stem}.mp4`), "dummy", "utf8");
    });

    const finalOrder = [...finalists].reverse();
    const finalDoc = {
      schema: "ksvx/v1.0",
      mode: "battle",
      trackId: "northeu_R01",
      engineId: "rekart_phys",
      laps: 2,
      stepDtMs: 16,
      frameFields: ["tMs", "x", "y", "z"],
      cars: finalOrder.map((e, cIdx) => ({
        slotIndex: cIdx,
        team: e.name,
        kartId: e.kartId,
        decisionStepDtMs: e.stepDtMs,
        finished: true,
        finishMs: 112000 + cIdx * 290,
        frames: [[0, 0, 0, 0]],
      })),
    };
    fs.writeFileSync(
      path.join(tmpDir, "05_grand_final.ksvx"),
      JSON.stringify(finalDoc),
      "utf8"
    );
    fs.writeFileSync(path.join(tmpDir, "05_grand_final.mp4"), "dummy", "utf8");

    const scannedPlan = buildP5TournamentPlanFromDirectory(tmpDir, {
      date: "2026-12-22",
    });
    assert.equal(scannedPlan.structureMode, "two_round_4group");
    assert.equal(scannedPlan.totalEntrants, 32);
    assert.equal(scannedPlan.totalMatches, 5);
    assert.equal(
      scannedPlan.chapters.filter((c) => c.kind === "race_video").length,
      5
    );
    const podium = scannedPlan.chapters[scannedPlan.chapters.length - 1];
    assert.equal(podium.compositionId, "P5TournamentPodium");
    assert.equal(podium.props.standings[0].name, finalOrder[0].name);
    assert.equal(podium.props.standings[0].originBadge, "D组 #2");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const tCli = parseP5TournamentCliArgs([
    "--from-dir",
    "./replays",
    "--date",
    "2026-12-28",
    "--out",
    "./out/top32.mp4",
  ]);
  assert.equal(tCli.fromDir, "./replays");
  assert.equal(tCli.date, "2026-12-28");
  assert.equal(tCli.outPath, "./out/top32.mp4");
  console.log(
    "  [PASS] Adaptive 2..32 tournament topology (6/16/24/32 entrants), advancement bracket state & .ksvx+.mp4 directory scan"
  );
}

function testArenaOfficialPipeline() {
  const cntWav = synthesizeArenaCountdownSfx(48000);
  assert.equal(cntWav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(cntWav.readUInt16LE(22), 2);
  assert.equal(cntWav.readUInt32LE(24), 48000);

  const tmpAudioDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-arena-audio-test-"));
  try {
    const arenaWavs = ensureArenaAudioAssets(tmpAudioDir, { force: true });
    assert.equal(arenaWavs.length, 4);
    for (const f of arenaWavs) {
      assert.ok(fs.existsSync(f.file) && f.bytes > 8000);
    }
  } finally {
    fs.rmSync(tmpAudioDir, { recursive: true, force: true });
  }

  // Official Arena Website 2D Track SVG palette check (`#0044FF` cobalt shadow + `#00C47A` emerald chevron)
  const arenaMap = renderP5TrackMinimap("village_R01", { style: "arena" });
  assert.ok(arenaMap.transparentSvg.includes("#0044FF"));
  assert.ok(arenaMap.transparentSvg.includes("#00C47A"));
  assert.ok(!arenaMap.transparentSvg.includes("#D90416"));

  // Single-match opener props reuse with `style: "arena"`
  const preset8 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-battle-8car.zh.json"), "utf8")
  );
  const arenaOpener = buildP5OpenerProps(preset8, { style: "arena" });
  assert.equal(arenaOpener.schema, "rekart-arena-race-opener/v1");
  assert.equal(arenaOpener.track.minimapSrc, "minimaps/arena/village_R01.svg");
  assert.equal(arenaOpener.audio.bgmSrc, "audio/arena/arena-telemetry-bgm.wav");

  // Adaptive 6-car & 32-car tournament routing with `style: "arena"`
  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );
  const arenaPlan6 = buildP5TournamentPlan(
    {
      ...preset32,
      entrants: preset32.entrants.slice(0, 6),
    },
    { style: "arena" }
  );
  assert.equal(arenaPlan6.style, "arena");
  assert.equal(arenaPlan6.posterCompositionId, "ArenaRacePoster");
  assert.equal(arenaPlan6.chapters[0].compositionId, "ArenaRaceOpener");
  assert.equal(arenaPlan6.chapters[1].compositionId, "ArenaTournamentPodium");

  const arenaPlan32 = buildP5TournamentPlan(preset32, { style: "arena" });
  assert.equal(arenaPlan32.style, "arena");
  assert.equal(arenaPlan32.posterCompositionId, "ArenaRacePoster");
  assert.equal(arenaPlan32.chapters[0].compositionId, "ArenaTournamentMasterOpener");
  assert.equal(
    arenaPlan32.chapters.filter((c) => c.compositionId === "ArenaTournamentHeatIntro").length,
    5
  );
  assert.equal(
    arenaPlan32.chapters.filter((c) => c.compositionId === "ArenaTournamentAdvancement").length,
    4
  );
  assert.equal(
    arenaPlan32.chapters[arenaPlan32.chapters.length - 1].compositionId,
    "ArenaTournamentPodium"
  );

  const cliArenaDefault = parseP5CliArgs([], { defaultStyle: "arena" });
  assert.equal(cliArenaDefault.style, "arena");
  const tCliArenaDefault = parseP5TournamentCliArgs(["--style", "arena"]);
  assert.equal(tCliArenaDefault.style, "arena");

  // Verify zero `https://` stripping across all `src/arena/*.tsx` components and verify rich Act 1 + HUD Countdown structures
  const arenaDir = path.join(VIDEO_ROOT, "src", "arena");
  const arenaFiles = fs
    .readdirSync(arenaDir)
    .filter((name) => name.endsWith(".tsx"));
  assert.ok(arenaFiles.length >= 6);
  for (const fname of arenaFiles) {
    const src = fs.readFileSync(path.join(arenaDir, fname), "utf8");
    assert.ok(
      !src.includes("replace(/^https?:\\/\\//"),
      `Unexpected https:// stripping in ${fname}`
    );
  }
  const primitivesSrc = fs.readFileSync(
    path.join(arenaDir, "ArenaPrimitives.tsx"),
    "utf8"
  );
  assert.ok(primitivesSrc.includes("export function ensureHttpsUrl"));
  const sharedActsSrc = fs.readFileSync(
    path.join(arenaDir, "ArenaSharedActs.tsx"),
    "utf8"
  );
  assert.ok(sharedActsSrc.includes("7-KEY ACTION SPACE"));
  assert.ok(sharedActsSrc.includes("TELEMETRY STREAM"));
  assert.ok(sharedActsSrc.includes("SANDBOX LOCKSTEP MATRIX"));
  assert.ok(sharedActsSrc.includes("PROPULSION & BOOST TELEMETRY"));
  console.log(
    "  [PASS] Official ReKart Arena Website pipeline (audio WAVs, cobalt 2D track SVG, https:// URL prefix, rich Act 1 & HUD countdown)"
  );
}

function main() {
  console.log("Running Persona 5 & Official Arena Race Opener / Tournament test suite...");
  testWavSynthesis();
  testKartNamesAndTournamentBrand();
  testTimelinePacing();
  testTrackAndFormatEnrichment();
  testKsvxExtraction();
  testPopular22Minimaps();
  testCliParser();
  testAdaptiveTournamentPipeline();
  testArenaOfficialPipeline();
  console.log("PASS p5 + arena opener & tournament tests");
}

main();
