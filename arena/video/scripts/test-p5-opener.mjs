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
 *   6. Timeline pacing: Act 3 wave hold duration (>= 4.5s/wave) & opener countdown removed by default (`countdownFrames === 0`)
 *      so broadcast cuts straight into WebClient Replay Theater's native `3 -> 2 -> 1 -> GO!` countdown
 *   7. CLI argument parser (including `--record-replay` / `--record-ksvx` / `--sample-ksvx`) & preset resolution
 *   8. Unified 1..32 Battle & Tournament pipeline (`32强淘汰赛` fixed main title + dynamic `event.titleSub`,
 *      unified 4-card Battle rules, unified lineup/poster/podium UI without solo forks, `https://` URL prefix)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARENA_OFFICIAL_DRIVER_POOL } from "../../../WebClient/public/play/arena-appearance.js";

import {
  DEFAULT_TIME_TRIAL_BROADCAST_PROPS,
  DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS,
  computeTimeTrialCoverIntroTimeline,
  computeTimeTrialRulesOpenerTimeline,
} from "../src/arena/time-trial-types.ts";
import {
  DEFAULT_BROADCAST_OUTRO_PROPS,
  DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS,
  computeHeatIntroTimeline,
  computeOutroTimeline,
} from "../src/p5/tournament-types.ts";
import {
  DEFAULT_P5_OPENER_PROPS,
  P5_COUNTDOWN_BEAT_SEC,
  computeP5CountdownStepFrames,
  computeP5Timeline,
} from "../src/p5/types.ts";
import {
  encodeQrMatrix,
  verifyAndDecodeQrMatrix,
} from "../src/utils/qrCode.ts";
import {
  ensureArenaAudioAssets,
  synthesizeArenaCountdownSfx,
} from "./generate-arena-audio.mjs";
import {
  RIG_RENDER_HEIGHT,
  RIG_RENDER_WIDTH,
  assertRigRenderAssetsReady,
  collectRigSpecsFromOpenerProps,
  collectRigSpecsFromTournamentPlan,
} from "./generate-kart-driver-renders.mjs";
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
  buildBroadcastOutroProps,
  buildP5OpenerProps,
  buildP5OpenerPropsFromKsvx,
  buildTimeTrialBroadcastPropsFromKsvx,
  buildTimeTrialRulesOpenerProps,
  extractTimeTrialTelemetryFromKsvx,
  formatKartDisplayName,
  resolveTimeTrialBoardLabel,
  resolveTrackMetadata,
} from "./p5-opener-data.mjs";
import {
  buildP5TournamentPlan,
  buildP5TournamentPlanFromDirectory,
} from "./p5-tournament-data.mjs";
import {
  parseP5CliArgs,
  probeVideoSpec,
  resolveReusableOutroCachePath,
  resolveReusableTimeTrialRulesOpenerCachePath,
} from "./render-p5-opener.mjs";
import {
  concatTournamentSegments,
  ensureCachedBroadcastBundle,
  ensureEvergreenBroadcastOutroMp4,
  ensureEvergreenTimeTrialRulesOpenerMp4,
  packageArenaBattleBroadcast,
  packageArenaTimeTrialBroadcast,
  parseP5TournamentCliArgs,
} from "./render-p5-tournament.mjs";
import {
  resolveDefaultBattleBroadcastPackager,
  resolveDefaultTimeTrialBroadcastPackager,
} from "../../replays/render-worker-cli.mjs";
import {
  concatVideoSegmentsCanonical,
  encodeSegmentToCanonicalMp4,
  isSegmentStreamCopyCompatible,
  probeVideoStreamSpec,
  resolveMediaBin,
} from "../../replays/video-pipeline.mjs";
import { spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "..", "..");

function assertFluentChineseFormatRules(format, label = "format") {
  assert.ok(
    typeof format.leadSummary === "string" && format.leadSummary.length >= 20,
    `Expected non-empty leadSummary for ${label}`
  );
  assert.equal(format.rules.length, 4, `Expected 4 rules for ${label}`);
  for (const r of format.rules) {
    assert.ok(
      !r.detail.includes(" · "),
      `Expected fluent Chinese prose without choppy " · " fragments in ${label}, got: ${r.detail}`
    );
    assert.ok(
      r.detail.endsWith("。"),
      `Expected Chinese rule sentence ending with 。 in ${label}, got: ${r.detail}`
    );
  }
}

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
  assert.equal(resolved.event.brandName, "睿卡公开赛 · REKART ARENA");
  assert.equal(resolved.event.siteUrl, "https://arena.rekart.racing");
  assert.equal(resolved.event.title, "32强淘汰赛");
  assert.equal(resolved.event.titleSub, "本场 8 支车队同场竞速 · 单局决胜");
  assert.ok(!JSON.stringify(resolved).includes("PHANTOM GRAND PRIX"));
  assert.equal("racePreviewClipSrc" in resolved.video, false);
  assert.equal(resolved.track.minimapSrc, "minimaps/village_R01.svg");
  assert.equal(resolved.racers[0].kart, "光明骑士 迅 (whiteknightxun)");
  assert.equal(resolved.racers[1].kart, "棉花糖 迅 (cottonxun)");
  assert.equal(resolved.racers[3].kart, "等离子 X EXT (plasmax_ext)");
  assert.equal("gridHeading" in resolved.cta, false);
  assert.equal("launchTitle" in resolved.cta, false);
  assert.equal("launchSub" in resolved.cta, false);
  console.log("  [PASS] REKART ARENA unified 32强淘汰赛 title + dynamic subtitle & Chinese kart name formatting");
}

function testTimelinePacing() {
  const tl8 = computeP5Timeline(DEFAULT_P5_OPENER_PROPS);
  // Act 3: 8 racers -> 2 waves, each wave >= 4.5s (270 frames @ 60fps) for comfortable reading
  assert.equal(tl8.waveCount, 2);
  assert.ok(
    tl8.rosterWaveFrames >= 270,
    `Expected Act 3 wave >= 270 frames (4.5s @ 60fps), got ${tl8.rosterWaveFrames}`
  );

  // Opener countdown is removed by default (`countdownFrames === 0`) so opener cuts directly into Replay Theater's 3-2-1-GO!
  assert.equal(tl8.countdownFrames, 0);
  assert.equal(
    tl8.totalFrames,
    tl8.callingCardFrames + tl8.rulesFrames + tl8.rosterCutInFrames
  );

  // Heat intro countdown is also removed by default (`countdownFrames === 0`)
  const heatTl = computeHeatIntroTimeline(DEFAULT_TOURNAMENT_HEAT_INTRO_PROPS);
  assert.equal(heatTl.countdownFrames, 0);
  assert.equal(heatTl.totalFrames, heatTl.bannerFrames + heatTl.rosterTotalFrames);

  // Optional legacy countdown override remains supported when `actDurationsSec.countdown > 0`
  assert.ok(P5_COUNTDOWN_BEAT_SEC >= 0.85 && P5_COUNTDOWN_BEAT_SEC <= 1.1);
  const tlWithOptCountdown = computeP5Timeline({
    ...DEFAULT_P5_OPENER_PROPS,
    video: {
      ...DEFAULT_P5_OPENER_PROPS.video,
      actDurationsSec: {
        countdown: P5_COUNTDOWN_BEAT_SEC * 3,
      },
    },
  });
  const stepFrames = computeP5CountdownStepFrames(
    tlWithOptCountdown.fps,
    tlWithOptCountdown.countdownFrames
  );
  assert.equal(stepFrames, 54);
  assert.equal(tlWithOptCountdown.countdownFrames, stepFrames * 3);

  console.log(
    `  [PASS] Timeline pacing: Act 3 wave=${(tl8.rosterWaveFrames / tl8.fps).toFixed(2)}s/wave, opener countdownFrames=${tl8.countdownFrames} (delegated to Replay Theater 3-2-1-GO!), total=${tl8.totalSec}s`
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
  assert.equal(koProps.event.title, "32강 토너먼트");
  assert.equal(koProps.event.titleSub, "2개 팀 동시 출전 · 단판 승부");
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
    assert.equal(props.event.title, "极限计时赛");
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
  assert.equal(battleProps.event.title, "32强淘汰赛");
  assert.equal(battleProps.event.titleSub, "本场 8 支车队同场竞速 · 单局决胜");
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
    "--record-ksvx",
    "demo.ksvx",
    "--replay-mode",
    "chase_far",
    "--replay-countdown-ms",
    "3000",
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
  assert.equal(parsed.recordReplay, true);
  assert.equal(parsed.recordKsvxPath, "demo.ksvx");
  assert.equal(parsed.replayMode, "chase_far");
  assert.equal(parsed.replayCountdownMs, 3000);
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
  console.log("  [PASS] CLI flag parsing, Replay Theater recording flags, date/weekday auto-derivation & --poster-only override");
}

function testAdaptiveTournamentPipeline() {
  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );

  // 1. N = 6 (<= 8): direct `single_final` while preserving fixed `32强淘汰赛` title + dynamic subtitle
  const plan6 = buildP5TournamentPlan({
    ...preset32,
    entrants: preset32.entrants.slice(0, 6),
  });
  assert.equal(plan6.structureMode, "single_final");
  assert.equal(plan6.totalEntrants, 6);
  assert.equal(plan6.groupCount, 1);
  assert.equal(plan6.totalMatches, 1);
  assert.equal(plan6.posterProps.event.title, "32强淘汰赛");
  assert.equal(plan6.posterProps.event.titleSub, "本场 6 支车队同场竞速 · 单局决胜");
  assert.equal(plan6.chapters[0].compositionId, "P5RaceOpener");
  assert.equal(plan6.chapters[1].compositionId, "P5TournamentPodium");
  assert.equal(
    plan6.chapters.filter((c) => c.compositionId === "P5TournamentAdvancement").length,
    0
  );
  assertFluentChineseFormatRules(plan6.posterProps.format, "plan6");

  // 2. N = 16: auto-adapts to `two_round_2group` with fixed `32强淘汰赛` title + dynamic subtitle
  const plan16 = buildP5TournamentPlan({
    ...preset32,
    entrants: preset32.entrants.slice(0, 16),
  });
  assert.equal(plan16.structureMode, "two_round_2group");
  assert.equal(plan16.groupCount, 2);
  assert.equal(plan16.finalistCount, 8);
  assert.equal(plan16.totalMatches, 3);
  assert.equal(plan16.posterProps.event.title, "32强淘汰赛");
  assert.equal(plan16.posterProps.event.titleSub, "当前 16 支车队集结 · 2 组初赛决出 8 强总决赛");
  assert.equal(
    plan16.chapters.filter((c) => c.compositionId === "P5TournamentAdvancement").length,
    2
  );
  assertFluentChineseFormatRules(plan16.posterProps.format, "plan16");

  // 3. N = 24: auto-adapts to `two_round_3group`
  const plan24 = buildP5TournamentPlan({
    ...preset32,
    entrants: preset32.entrants.slice(0, 24),
  });
  assert.equal(plan24.structureMode, "two_round_3group");
  assert.equal(plan24.groupCount, 3);
  assert.equal(plan24.finalistCount, 8);
  assert.equal(plan24.totalMatches, 4);
  assert.equal(plan24.posterProps.event.title, "32强淘汰赛");
  assert.equal(plan24.posterProps.event.titleSub, "当前 24 支车队集结 · 3 组初赛决出 8 强总决赛");

  // 4. N = 32: `two_round_4group`
  const plan32 = buildP5TournamentPlan(preset32);
  assert.equal(plan32.structureMode, "two_round_4group");
  assert.equal(plan32.totalEntrants, 32);
  assert.equal(plan32.groupCount, 4);
  assert.equal(plan32.finalistCount, 8);
  assert.equal(plan32.totalMatches, 5);
  assert.equal(plan32.posterProps.event.title, "32强淘汰赛");
  assert.equal(plan32.posterProps.event.titleSub, "32 强满席集结 · 4 组初赛决出 8 强总决赛");
  assert.equal(plan32.posterProps.tournamentGroups.length, 4);
  assertFluentChineseFormatRules(plan32.posterProps.format, "plan32");
  // Rules 02..04 remain 100% unified across 6-car and 32-car tournaments
  assert.deepEqual(
    plan6.posterProps.format.rules.slice(1),
    plan32.posterProps.format.rules.slice(1)
  );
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

  // 5. Direct directory scan of 5 `.ksvx` files (WITHOUT pre-existing `.mp4`, using `recordReplay: true`!)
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

    const scannedPlan = buildP5TournamentPlanFromDirectory(tmpDir, {
      date: "2026-12-22",
      recordReplay: true,
    });
    assert.equal(scannedPlan.structureMode, "two_round_4group");
    assert.equal(scannedPlan.totalEntrants, 32);
    assert.equal(scannedPlan.totalMatches, 5);
    assert.equal(scannedPlan.posterProps.event.title, "32强淘汰赛");
    const raceChapters = scannedPlan.chapters.filter((c) => c.kind === "race_video");
    assert.equal(raceChapters.length, 5);
    assert.ok(raceChapters.every((c) => c.ksvxPath && c.ksvxPath.endsWith(".ksvx")));
    const podium = scannedPlan.chapters[scannedPlan.chapters.length - 2];
    assert.equal(podium.compositionId, "P5TournamentPodium");
    assert.equal(podium.props.standings[0].name, finalOrder[0].name);
    assert.equal(podium.props.standings[0].originBadge, "D组 #2");
    const outro = scannedPlan.chapters[scannedPlan.chapters.length - 1];
    assert.equal(outro.compositionId, "P5BroadcastOutro");
    assert.equal("heroRacer" in outro.props, false);
    assert.equal("event" in outro.props, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const tCli = parseP5TournamentCliArgs([
    "--from-dir",
    "./replays",
    "--record-replay",
    "--sample-ksvx",
    "./demo.ksvx",
    "--replay-mode",
    "smart",
    "--date",
    "2026-12-28",
    "--out",
    "./out/top32.mp4",
  ]);
  assert.equal(tCli.fromDir, "./replays");
  assert.equal(tCli.recordReplay, true);
  assert.equal(tCli.sampleKsvx, "./demo.ksvx");
  assert.equal(tCli.replayMode, "smart");
  assert.equal(tCli.date, "2026-12-28");
  assert.equal(tCli.outPath, "./out/top32.mp4");
  console.log(
    "  [PASS] Adaptive 2..32 tournament topology (6/16/24/32 entrants), unified 32强淘汰赛 title + dynamic subtitle & direct .ksvx chapter wiring"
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
  assert.equal(arenaOpener.event.title, "32强淘汰赛");
  assert.equal(arenaOpener.event.titleSub, "本场 8 支车队同场竞速 · 单局决胜");
  assert.equal(arenaOpener.track.minimapSrc, "minimaps/arena/village_R01.svg");
  assert.equal(arenaOpener.audio.bgmSrc, "audio/arena/arena-telemetry-bgm.wav");

  // Act 2 fluent Chinese prose & leadSummary verification
  assertFluentChineseFormatRules(arenaOpener.format, "arenaOpener");

  // Act 3 Arena single-page 8-contender merge (`waveCount === 1`, `waves[0].length === 8`)
  const arenaTl8 = computeP5Timeline(arenaOpener, { maxPerWave: 8 });
  assert.equal(arenaTl8.waveCount, 1);
  assert.equal(arenaTl8.waves[0].length, 8);
  assert.ok(arenaTl8.rosterWaveFrames >= 330);

  // Deterministic 3D Character + Painted-Kart appearance enrichment (matches Replay Theater 1:1)
  assert.equal(arenaOpener.racers[0].driverId, "uni");
  assert.equal(arenaOpener.racers[0].driverName, "小乖");
  assert.equal(arenaOpener.racers[0].officialColorId, 2);
  assert.equal(
    arenaOpener.racers[0].rigImageSrc,
    "renders/rigs/whiteknightxun__uni__c2.png"
  );
  assert.equal(arenaOpener.racers[0].tierColor, "#f59e0b");
  assert.equal(arenaOpener.racers[2].tierColor, "#38bdf8");
  assert.equal(arenaOpener.racers[4].tierColor, "#2dd4bf");
  assert.equal(arenaOpener.racers[6].tierColor, "#eab308");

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
  assert.equal(arenaPlan6.posterProps.event.title, "32强淘汰赛");
  assert.equal(arenaPlan6.posterProps.event.titleSub, "本场 6 支车队同场竞速 · 单局决胜");
  assert.equal(arenaPlan6.chapters[0].compositionId, "ArenaRaceOpener");
  assert.equal(arenaPlan6.chapters[1].compositionId, "ArenaTournamentPodium");

  const arenaPlan32 = buildP5TournamentPlan(preset32, { style: "arena" });
  assert.equal(arenaPlan32.style, "arena");
  assert.equal(arenaPlan32.posterCompositionId, "ArenaRacePoster");
  assert.equal(arenaPlan32.posterProps.event.title, "32强淘汰赛");
  assert.equal(arenaPlan32.posterProps.event.titleSub, "32 强满席集结 · 4 组初赛决出 8 强总决赛");
  assert.equal(arenaPlan32.trackIds.length, 5);
  const masterCh = arenaPlan32.chapters[0];
  assert.equal(masterCh.compositionId, "ArenaTournamentMasterOpener");
  assert.ok(masterCh.props.format.leadSummary.length >= 20);
  // Scheme B verification: 5-match circuit schedule + 6-tier strength distribution + 4 top seeds with 3D rigs
  assert.equal(masterCh.props.matchSchedule.length, 5);
  assert.deepEqual(
    masterCh.props.matchSchedule.map((m) => m.track.id),
    ["village_R01", "desert_R01", "forest_R02", "pirate_R01", "northeu_R01"]
  );
  assert.equal(masterCh.props.matchSchedule[4].isFinal, true);
  assert.equal(masterCh.props.tierDistribution.length, 6);
  assert.equal(
    masterCh.props.tierDistribution.reduce((acc, t) => acc + t.count, 0),
    32
  );
  assert.ok(masterCh.props.avgRating >= 1550 && masterCh.props.avgRating <= 1620);
  assert.equal(masterCh.props.topSeeds.length, 4);
  assert.deepEqual(
    masterCh.props.topSeeds.map((s) => s.seed),
    [1, 2, 3, 4]
  );
  assert.ok(masterCh.props.topSeeds.every((s) => s.rigImageSrc && s.driverName));

  // Scheme C verification: single-page heat/final intro (`bannerFrames === 0`, `waveCount === 1`, `totalFrames === 348` = `5.8s`)
  const arenaHeatIntros = arenaPlan32.chapters.filter(
    (c) => c.compositionId === "ArenaTournamentHeatIntro"
  );
  assert.equal(arenaHeatIntros.length, 5);
  for (const hCh of arenaHeatIntros) {
    const hTl = computeHeatIntroTimeline(hCh.props, {
      maxPerWave: 8,
      singlePage: true,
    });
    assert.equal(hTl.bannerFrames, 0);
    assert.equal(hTl.waveCount, 1);
    assert.equal(hTl.waves[0].length, 8);
    assert.equal(hTl.totalFrames, 348);
    assert.ok(hCh.props.racers.every((r) => r.rigImageSrc && r.driverName));
  }
  assert.equal(
    arenaPlan32.chapters.filter((c) => c.compositionId === "ArenaTournamentAdvancement").length,
    4
  );
  assert.equal(
    arenaPlan32.chapters[arenaPlan32.chapters.length - 2].compositionId,
    "ArenaTournamentPodium"
  );
  assert.equal(
    arenaPlan32.chapters[arenaPlan32.chapters.length - 1].compositionId,
    "ArenaBroadcastOutro"
  );

  const cliArenaDefault = parseP5CliArgs([], { defaultStyle: "arena" });
  assert.equal(cliArenaDefault.style, "arena");
  const tCliArenaDefault = parseP5TournamentCliArgs(["--style", "arena"]);
  assert.equal(tCliArenaDefault.style, "arena");

  // Verify zero `https://` stripping, zero unrequested technical filler, zero opener countdown,
  // and zero bespoke `soloRacer` forks across `src/arena/*.tsx`
  const arenaDir = path.join(VIDEO_ROOT, "src", "arena");
  const arenaFiles = fs
    .readdirSync(arenaDir)
    .filter((name) => name.endsWith(".tsx"));
  assert.ok(arenaFiles.length >= 6);
  const forbiddenFillerTokens = [
    "7-KEY ACTION SPACE",
    "TELEMETRY STREAM",
    "SANDBOX LOCKSTEP MATRIX",
    "PROPULSION & BOOST TELEMETRY",
    "200,000×",
    "TEE 硬件加密",
    "SPLINE ΔS",
    "1D-LiDAR",
    "ArenaCountdownScene",
    "soloRacer",
  ];
  for (const fname of arenaFiles) {
    const src = fs.readFileSync(path.join(arenaDir, fname), "utf8");
    assert.ok(
      !src.includes("replace(/^https?:\\/\\//"),
      `Unexpected https:// stripping in ${fname}`
    );
    for (const token of forbiddenFillerTokens) {
      assert.ok(
        !src.includes(token),
        `Forbidden filler or superseded fork token "${token}" still present in ${fname}`
      );
    }
  }
  const primitivesSrc = fs.readFileSync(
    path.join(arenaDir, "ArenaPrimitives.tsx"),
    "utf8"
  );
  assert.ok(primitivesSrc.includes("export function ensureHttpsUrl"));
  assert.ok(primitivesSrc.includes("export const ArenaTierPill"));
  for (const hex of ["#f59e0b", "#38bdf8", "#2dd4bf", "#eab308", "#94a3b8", "#b45309"]) {
    assert.ok(
      primitivesSrc.toLowerCase().includes(hex),
      `Expected official tier hex ${hex} in ArenaPrimitives.tsx`
    );
  }
  const sharedActsSrc = fs.readFileSync(
    path.join(arenaDir, "ArenaSharedActs.tsx"),
    "utf8"
  );
  assert.ok(sharedActsSrc.includes("fontSize: 162"));
  assert.ok(sharedActsSrc.includes("showTitleSub"));
  assert.ok(sharedActsSrc.includes("ensureHttpsUrl("));
  assert.ok(sharedActsSrc.includes("ArenaTierPill"));
  assert.ok(sharedActsSrc.includes("rigImageSrc"));
  console.log(
    "  [PASS] Official ReKart Arena Website pipeline (audio WAVs, cobalt 2D track SVG, https:// URL prefix, dynamic subtitle, zero soloRacer UI forks & official 6-tier colors)"
  );
}

function testSoloEntrantPipeline() {
  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );
  const preset8 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-battle-8car.zh.json"), "utf8")
  );
  const refBattleOpener = buildP5OpenerProps(preset8, { style: "arena" });

  // 1. 1-entrant 8-car self-play `.ksvx` (`battle-runner-cli.mjs` output when `activeTeamEntries.length === 1`)
  const selfPlayDoc = {
    schema: "ksvx/v1.0",
    mode: "battle",
    replayId: "selfplay_solo_01",
    trackId: "village_R01",
    engineId: "rekart_phys",
    laps: 2,
    stepDtMs: 16,
    frameFields: ["tMs", "x", "y", "z"],
    cars: Array.from({ length: 8 }, (_, idx) => ({
      slotIndex: idx,
      team: "Apex_Omega",
      label: `Apex_Omega_c${idx + 1}`,
      kartId: "whiteknightxun",
      decisionStepDtMs: 8,
      ratingBefore: 1790,
      finished: true,
      finishMs: 104200 + ((idx * 310 + 500) % 1900),
      frames: [[0, 0, 0, 0]],
    })),
  };

  const selfPlayOpener = buildP5OpenerPropsFromKsvx(
    Buffer.from(JSON.stringify(selfPlayDoc), "utf8"),
    { locale: "zh", style: "arena" }
  );
  assert.equal(selfPlayOpener.racers.length, 8);
  assert.equal(selfPlayOpener.totalEntrants, 1);
  assert.equal(selfPlayOpener.selfPlayCars, 8);
  assert.equal(selfPlayOpener.racers[0].slot, 1);
  assert.equal(selfPlayOpener.racers[0].name, "Apex_Omega (P1)");
  assert.equal(selfPlayOpener.racers[0].originBadge, "P1 发车位");
  assert.equal(selfPlayOpener.racers[7].slot, 8);
  assert.equal(selfPlayOpener.racers[7].name, "Apex_Omega (P8)");
  assert.equal(selfPlayOpener.racers[7].originBadge, "P8 发车位");
  // Unified main title `32强淘汰赛` + dynamic subtitle (no bespoke `单人自博弈赛` main-title fork)
  assert.equal(selfPlayOpener.event.title, "32强淘汰赛");
  assert.equal(selfPlayOpener.event.titleSub, "当前 1 支车队在池 · P1–P8 八车克隆同场实战");
  for (const r of selfPlayOpener.racers) {
    assert.ok(r.rigImageSrc && r.driverName, `Expected rig & driver for slot ${r.slot}`);
  }
  assertFluentChineseFormatRules(selfPlayOpener.format, "selfPlayOpener");
  assert.deepEqual(
    selfPlayOpener.format.rules.slice(1),
    refBattleOpener.format.rules.slice(1),
    "Rules 02..04 must stay 100% unified between 1-entrant self-play and 8-team battle"
  );

  // 2. Directory scan of 1-entrant 8-car self-play `.ksvx` (both single-track and 2-track board)
  const tmpSoloDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-solo-selfplay-"));
  try {
    const f1 = path.join(tmpSoloDir, "01_village_selfplay.ksvx");
    fs.writeFileSync(f1, JSON.stringify(selfPlayDoc), "utf8");

    const singleTrackSoloPlan = buildP5TournamentPlanFromDirectory(tmpSoloDir, {
      style: "arena",
      recordReplay: true,
    });
    assert.equal(singleTrackSoloPlan.structureMode, "single_final");
    assert.equal(singleTrackSoloPlan.totalEntrants, 1);
    assert.equal(singleTrackSoloPlan.totalMatches, 1);
    assert.equal(singleTrackSoloPlan.posterProps.event.title, "32强淘汰赛");
    assert.equal(
      singleTrackSoloPlan.posterProps.event.titleSub,
      "当前 1 支车队在池 · P1–P8 八车克隆同场实战"
    );
    assert.equal(singleTrackSoloPlan.chapters[0].compositionId, "ArenaRaceOpener");
    assert.equal(singleTrackSoloPlan.chapters[0].props.racers.length, 8);
    assert.equal(singleTrackSoloPlan.chapters[0].props.racers[0].name, "Apex_Omega (P1)");
    assert.equal(singleTrackSoloPlan.chapters[0].props.racers[7].name, "Apex_Omega (P8)");
    assert.equal(singleTrackSoloPlan.chapters[0].props.selfPlayCars, 8);
    assert.equal(singleTrackSoloPlan.chapters[1].kind, "race_video");
    const soloPodium = singleTrackSoloPlan.chapters[2];
    assert.equal(soloPodium.compositionId, "ArenaTournamentPodium");
    assert.equal(soloPodium.props.totalEntrants, 1);
    assert.equal(soloPodium.props.selfPlayCars, 8);
    assert.equal(soloPodium.props.standings.length, 8);
    assert.ok(soloPodium.props.standings[0].name.startsWith("Apex_Omega (P"));
    assert.ok(soloPodium.props.standings[0].originBadge?.endsWith("发车位"));

    // Add a second track `.ksvx` for the same 1 entrant -> unified `direct_series` (zero `solo_series` fork!)
    const f2 = path.join(tmpSoloDir, "02_forest_selfplay.ksvx");
    fs.writeFileSync(
      f2,
      JSON.stringify({ ...selfPlayDoc, replayId: "selfplay_solo_02", trackId: "forest_R02" }),
      "utf8"
    );
    const multiTrackSoloPlan = buildP5TournamentPlanFromDirectory(tmpSoloDir, {
      style: "arena",
      recordReplay: true,
    });
    assert.equal(multiTrackSoloPlan.structureMode, "direct_series");
    assert.equal(multiTrackSoloPlan.totalEntrants, 1);
    assert.equal(multiTrackSoloPlan.totalMatches, 2);
    assert.equal(multiTrackSoloPlan.posterProps.event.title, "32强淘汰赛");
    assert.equal(multiTrackSoloPlan.chapters[0].props.racers.length, 8);
    assert.equal(
      multiTrackSoloPlan.chapters.filter((c) => c.kind === "race_video").length,
      2
    );
  } finally {
    fs.rmSync(tmpSoloDir, { recursive: true, force: true });
  }

  // 3. Pure 1-car `--count 1` solo benchmark plan (unified `32强淘汰赛` + dynamic subtitle)
  const pureSoloArena = buildP5TournamentPlan(
    {
      ...preset32,
      entrants: preset32.entrants.slice(0, 1),
    },
    { style: "arena" }
  );
  assert.equal(pureSoloArena.structureMode, "single_final");
  assert.equal(pureSoloArena.totalEntrants, 1);
  assert.equal(pureSoloArena.posterProps.racers.length, 1);
  assert.equal(pureSoloArena.posterProps.event.title, "32强淘汰赛");
  assert.equal(
    pureSoloArena.posterProps.event.titleSub,
    "当前 1 支车队在池 · 单车赛道基准实测"
  );
  assertFluentChineseFormatRules(pureSoloArena.posterProps.format, "pureSoloArena");
  assert.equal(pureSoloArena.chapters[0].props.racers.length, 1);
  assert.equal(pureSoloArena.chapters[1].props.standings.length, 1);

  const cliCount1 = parseP5TournamentCliArgs(["--count", "1", "--style", "arena"]);
  assert.equal(cliCount1.count, 1);
  assert.equal(cliCount1.replayMode, "chase_near");
  assert.equal(cliCount1.replayAutoFollow, true);

  const openerDefaultCli = parseP5CliArgs(["--style", "arena"]);
  assert.equal(openerDefaultCli.replayMode, "chase_near");
  assert.equal(openerDefaultCli.replayAutoFollow, true);

  const noFollowCli = parseP5TournamentCliArgs(["--no-replay-auto-follow"]);
  assert.equal(noFollowCli.replayAutoFollow, false);

  // Verify 16ms decision cadence is inferred accurately even when physics stepDtMs=8ms and decisionStepDtMs is omitted
  const cadenceDoc = {
    schema: "ksvx/v1.0",
    replayId: "cadence_16ms_in_8ms_phys",
    mode: "battle",
    trackId: "village_R01",
    laps: 2,
    stepDtMs: 8,
    frameFields: ["tMs", "x", "y", "z", "mask"],
    cars: [
      {
        carIndex: 0,
        team: "apenix",
        label: "apenix_c1",
        kartId: "whiteknightxun",
        finished: true,
        finishMs: 95000,
        frames: [
          [0, 0, 0, 0, 0],
          [8, 0, 1, 0, 1],
          [16, 0, 2, 0, 1],
          [24, 0, 3, 0, 3],
          [32, 0, 4, 0, 3],
          [40, 0, 5, 0, 1],
          [48, 0, 6, 0, 1],
          [72, 0, 7, 0, 5],
        ],
      },
    ],
  };
  const cadenceOpener = buildP5OpenerPropsFromKsvx(
    Buffer.from(JSON.stringify(cadenceDoc), "utf8"),
    { locale: "zh", style: "arena" }
  );
  assert.equal(
    cadenceOpener.racers[0].stepLabel,
    "16ms",
    "must infer 16ms decision cadence from mask transitions instead of using 8ms physics stepDtMs"
  );

  console.log(
    "  [PASS] Unified 1-Entrant Battle support (fixed 32强淘汰赛 title + dynamic subtitle, unified 4-card rules, P1..P8 self-play grid & direct_series multi-track flow)"
  );
}

function testBroadcastOutroAndQrCode() {
  // 1. ISO/IEC 18004 QR Code Matrix Encoder + Reed-Solomon GF(256) syndrome & BCH verifier
  const siteUrl = "https://arena.rekart.racing";
  const qrMat = encodeQrMatrix(siteUrl);
  assert.equal(qrMat.length, 29, "Expected Version 3 (29x29) QR matrix for official site URL");
  const decoded = verifyAndDecodeQrMatrix(qrMat);
  assert.equal(decoded.version, 3);
  assert.equal(decoded.ecIndicator, 0); // Level M = 0b00
  assert.equal(decoded.text, siteUrl);

  const repoUrl = "https://github.com/p5hgryktp4/rekart-arena";
  const decodedRepo = verifyAndDecodeQrMatrix(encodeQrMatrix(repoUrl));
  assert.equal(decodedRepo.text, repoUrl);
  assert.ok(decodedRepo.version >= 3);

  // 2. Evergreen match-agnostic outro timeline, trilingual props & cross-match cache invariance
  const outroTl = computeOutroTimeline(DEFAULT_BROADCAST_OUTRO_PROPS);
  assert.equal(outroTl.fps, 60);
  assert.equal(outroTl.totalFrames, 330);
  assert.equal(outroTl.totalSec, 5.5);

  const zhOutro = buildBroadcastOutroProps(
    {
      event: { siteUrl: "arena.rekart.racing", dateStamp: "2026-12-23", dayOfWeek: "WED" },
      track: { id: "village_R01" },
      racers: [{ name: "veloce_rl", kartId: "whiteknightxun" }],
    },
    { locale: "zh", style: "arena" }
  );
  assert.equal(zhOutro.siteUrl, "https://arena.rekart.racing");
  assert.equal(zhOutro.brandName, "睿卡公开赛 · REKART ARENA");
  assert.equal("event" in zhOutro, false, "Evergreen outro props must not carry dynamic event dates");
  assert.equal("heroRacer" in zhOutro, false, "Evergreen outro props must not carry dynamic character/kart rigs");
  assert.equal("track" in zhOutro, false, "Evergreen outro props must not carry match track");
  assert.equal(zhOutro.cards.length, 3);
  assert.ok(zhOutro.lead.endsWith("。"));
  for (const card of zhOutro.cards) {
    assert.ok(
      !card.detail.includes(" · "),
      `Expected fluent Chinese sentence in outro card detail: ${card.detail}`
    );
    assert.ok(
      card.detail.endsWith("。"),
      `Expected Chinese period in outro card detail: ${card.detail}`
    );
  }

  // Cross-match invariance: a different date, weekday, track, and roster produces identical outro props & cache path!
  const zhOutroNextMonth = buildBroadcastOutroProps(
    {
      event: { siteUrl: "https://arena.rekart.racing", dateStamp: "2027-02-14", dayOfWeek: "SUN", timeOfDay: "21:30 UTC+8" },
      track: { id: "northeu_R01" },
      racers: [{ name: "OtherTeam", kartId: "plasmax_ext" }],
    },
    { locale: "zh", style: "arena" }
  );
  assert.deepEqual(zhOutro, zhOutroNextMonth);
  assert.equal(
    resolveReusableOutroCachePath("ArenaBroadcastOutro", zhOutro),
    resolveReusableOutroCachePath("ArenaBroadcastOutro", zhOutroNextMonth)
  );

  // Verify ArenaBroadcastOutro.tsx & P5BroadcastOutro.tsx pass hideDateChip, omit heroRacer/rigImageSrc,
  // preserve original card outer widths (`588` / `548`) so Left Hero text never wraps,
  // and shrink ONLY the QR code itself (`size={176}` / `size={162}`) + `whiteSpace: "nowrap"`
  const arenaOutroSrc = fs.readFileSync(path.join(VIDEO_ROOT, "src", "arena", "ArenaBroadcastOutro.tsx"), "utf8");
  const p5OutroSrc = fs.readFileSync(path.join(VIDEO_ROOT, "src", "p5", "P5BroadcastOutro.tsx"), "utf8");
  assert.ok(arenaOutroSrc.includes("hideDateChip"));
  assert.ok(p5OutroSrc.includes("hideDateChip"));
  assert.ok(!arenaOutroSrc.includes("heroRacer"));
  assert.ok(!arenaOutroSrc.includes("rigImageSrc"));
  assert.ok(arenaOutroSrc.includes("width: 588"), "Must preserve original 588px QR card width so Left Hero block is never squeezed");
  assert.ok(p5OutroSrc.includes("width: 548"), "Must preserve original 548px P5 QR card width so Left Hero block is never squeezed");
  assert.ok(arenaOutroSrc.includes("size={176}"), "Expected compact 176px QR code in ArenaBroadcastOutro");
  assert.ok(p5OutroSrc.includes("size={162}"), "Expected compact 162px QR code in P5BroadcastOutro");
  assert.ok(
    (arenaOutroSrc.match(/whiteSpace:\s*"nowrap"/g) || []).length >= 5,
    "Expected nowrap protection on ArenaBroadcastOutro QR right-hand text lines"
  );
  assert.ok(
    (p5OutroSrc.match(/whiteSpace:\s*"nowrap"/g) || []).length >= 3,
    "Expected nowrap protection on P5BroadcastOutro QR right-hand text lines"
  );

  const enOutro = buildBroadcastOutroProps({}, { locale: "en", style: "arena" });
  assert.equal(enOutro.locale, "en");
  assert.equal(enOutro.siteUrl, "https://arena.rekart.racing");
  assert.equal(enOutro.cards.length, 3);

  const koOutro = buildBroadcastOutroProps({}, { locale: "ko", style: "p5" });
  assert.equal(koOutro.locale, "ko");
  assert.equal(koOutro.cards.length, 3);

  // 3. Tournament outro toggle (`includeOutro: false` / `--no-outro` / `--refresh-outro`) & opener `--outro-only`
  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );
  const noOutroPlan = buildP5TournamentPlan(
    { ...preset32, entrants: preset32.entrants.slice(0, 6) },
    { style: "arena", includeOutro: false }
  );
  assert.equal(
    noOutroPlan.chapters[noOutroPlan.chapters.length - 1].compositionId,
    "ArenaTournamentPodium"
  );

  const openerOutroCli = parseP5CliArgs([
    "--outro-only",
    "--refresh-outro",
    "--out",
    "./out/arena-outro.mp4",
    "--poster-out",
    "./out/arena-outro-preview.png",
  ], { defaultStyle: "arena" });
  assert.equal(openerOutroCli.outroOnly, true);
  assert.equal(openerOutroCli.refreshOutro, true);
  assert.equal(openerOutroCli.includeOutro, true);
  assert.equal(openerOutroCli.outPath, "./out/arena-outro.mp4");
  assert.equal(openerOutroCli.posterOutPath, "./out/arena-outro-preview.png");

  const noOutroTourneyCli = parseP5TournamentCliArgs(["--no-outro", "--refresh-outro", "--style", "arena"]);
  assert.equal(noOutroTourneyCli.includeOutro, false);
  assert.equal(noOutroTourneyCli.refreshOutro, true);

  // 4. Resolution-keyed evergreen cache paths for 720p60 render-worker vs 1080p60 tournament
  const worker720Outro = buildBroadcastOutroProps({}, { locale: "zh", style: "arena", width: 1280, height: 720, fps: 60 });
  const tourney1080Outro = buildBroadcastOutroProps({}, { locale: "zh", style: "arena", width: 1920, height: 1080, fps: 60 });
  const cache720 = resolveReusableOutroCachePath("ArenaBroadcastOutro", worker720Outro);
  const cache1080 = resolveReusableOutroCachePath("ArenaBroadcastOutro", tourney1080Outro);
  assert.ok(cache720.includes("arenabroadcastoutro-zh-1280x720-60fps-"));
  assert.ok(cache1080.includes("arenabroadcastoutro-zh-1920x1080-60fps-"));
  assert.notEqual(cache720, cache1080);

  console.log(
    "  [PASS] Evergreen reusable 5.5s Broadcast Outro (zero date/character fields, cross-match cache invariance) & ISO/IEC 18004 QR verification"
  );
}

async function testAutomatedRenderWorkerPackagers() {
  const battlePackager = await resolveDefaultBattleBroadcastPackager();
  const ttPackager = await resolveDefaultTimeTrialBroadcastPackager();
  assert.equal(battlePackager, packageArenaBattleBroadcast);
  assert.equal(ttPackager, packageArenaTimeTrialBroadcast);
  assert.equal(typeof ensureEvergreenBroadcastOutroMp4, "function");
  assert.equal(typeof ensureEvergreenTimeTrialRulesOpenerMp4, "function");
  assert.equal(typeof ensureCachedBroadcastBundle, "function");
  assert.equal(typeof concatTournamentSegments, "function");
  assert.equal(typeof probeVideoSpec, "function");

  // Verify single-match battle plan used by `packageArenaBattleBroadcast` includes 01-opener + 03-podium + 04-outro
  // for BOTH multi-car battle AND 1-entrant 8-car self-play battle
  const battlePlan = buildP5TournamentPlan(
    {
      track: { id: "village_R01" },
      entrants: [
        { name: "Bot_A", kartId: "whiteknightxun", stepDtMs: 8 },
        { name: "Bot_B", kartId: "cottonxun", stepDtMs: 16 },
      ],
    },
    { style: "arena", width: 1280, height: 720, fps: 60 }
  );
  assert.equal(battlePlan.posterProps.event.title, "32强淘汰赛");
  assert.equal(battlePlan.posterProps.event.titleSub, "本场 2 支车队同场竞速 · 单局决胜");
  assert.deepEqual(
    battlePlan.chapters.map((c) => c.compositionId),
    ["ArenaRaceOpener", "ArenaTournamentPodium", "ArenaBroadcastOutro"]
  );
  assert.deepEqual(battlePlan.chapters[2].props.video, {
    width: 1280,
    height: 720,
    fps: 60,
  });

  console.log(
    "  [PASS] Automated render-worker packager bindings (Time Trial + dual-pipeline Battle 720p60 ArenaBroadcastOutro)"
  );
}

function testPosterAndAdvancement3DRigCompleteness() {
  // 1. Static source verification: Poster & Advancement components MUST wire 3D `rigImageSrc` + `driverName`
  const posterSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "src", "arena", "ArenaPosterStill.tsx"),
    "utf8"
  );
  assert.ok(
    posterSrc.includes("resolveAssetSrc(r.rigImageSrc)") &&
      posterSrc.includes("resolveAssetSrc(m.rigImageSrc)"),
    "ArenaPosterStill.tsx must render 3D rigImageSrc in both 1..8 cards and 9..32 group cells"
  );
  assert.ok(
    posterSrc.includes("r.driverName") && posterSrc.includes("ArenaTierPill"),
    "ArenaPosterStill.tsx must render driverName pills and official ArenaTierPill"
  );

  const advSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "src", "arena", "ArenaTournamentAdvancement.tsx"),
    "utf8"
  );
  assert.ok(
    advSrc.includes("resolveAssetSrc(row.rigImageSrc)") &&
      advSrc.includes("resolveAssetSrc(slot.rigImageSrc)") &&
      advSrc.includes("row.driverName"),
    "ArenaTournamentAdvancement.tsx must render 3D rigImageSrc and driverName in standings & finalist slots"
  );

  // 2. CLI/packager verification: `--poster-only` must NEVER skip `ensureKartDriverRenders` or `assertRigRenderAssetsReady`
  const openerCliSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "scripts", "render-p5-opener.mjs"),
    "utf8"
  );
  const tourneyCliSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "scripts", "render-p5-tournament.mjs"),
    "utf8"
  );
  assert.ok(
    !openerCliSrc.includes("isArena && !args.posterOnly"),
    "render-p5-opener.mjs must not skip ensureKartDriverRenders when --poster-only is set"
  );
  assert.ok(
    !tourneyCliSrc.includes("isArena && !args.posterOnly"),
    "render-p5-tournament.mjs must not skip ensureKartDriverRenders when --poster-only is set"
  );
  assert.ok(
    openerCliSrc.includes("assertRigRenderAssetsReady") &&
      tourneyCliSrc.includes("assertRigRenderAssetsReady"),
    "Both opener and tournament renderers must enforce assertRigRenderAssetsReady before bundle()"
  );

  // 3. Data propagation & rig spec collector verification across 8-car and 32-car presets
  const preset8 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-battle-8car.zh.json"), "utf8")
  );
  const opener8 = buildP5OpenerProps(preset8, { style: "arena" });
  const specs8 = collectRigSpecsFromOpenerProps(opener8);
  assert.equal(specs8.length, 8);
  assert.ok(specs8.every((s) => s.rigImageSrc && s.driverId && s.driverName));
  const catalogMetaPath = path.resolve(VIDEO_ROOT, "..", "..", "WebClient", "public", "assets", "catalog-metadata.json");
  const allowedMainDrivers = new Set(
    fs.existsSync(catalogMetaPath)
      ? (JSON.parse(fs.readFileSync(catalogMetaPath, "utf8")).classicDriverIds || ARENA_OFFICIAL_DRIVER_POOL)
      : ARENA_OFFICIAL_DRIVER_POOL
  );
  assert.ok(
    specs8.every((s) => allowedMainDrivers.has(s.driverId)),
    `Expected all 8 auto-filled battle opener racers to use official main characters, got ${specs8.map((s) => s.driverId).join(",")}`
  );
  assert.equal(
    new Set(specs8.map((s) => s.driverId)).size,
    Math.min(8, allowedMainDrivers.size),
    "Expected 8-car battle opener racers to maximize distinct main characters"
  );

  const preset32 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"), "utf8")
  );
  const plan32 = buildP5TournamentPlan(preset32, { style: "arena" });
  assert.equal(plan32.posterProps.tournamentGroups.length, 4);
  for (const grp of plan32.posterProps.tournamentGroups) {
    assert.equal(grp.members.length, 8);
    assert.ok(
      grp.members.every((m) => m.rigImageSrc && m.driverId && m.driverName),
      `Expected 3D rigImageSrc on every member of ${grp.groupTitle}`
    );
  }
  const specs32 = collectRigSpecsFromTournamentPlan(plan32);
  assert.ok(specs32.length >= 32 && specs32.every((s) => s.rigImageSrc && s.driverName));
  const uniqueNames32 = new Set(specs32.map((s) => s.name));
  assert.equal(uniqueNames32.size, 32, "Expected all 32 entrants covered in 32-car tournament rig collector");
  const posterMemberRigByName = new Map(
    plan32.posterProps.tournamentGroups.flatMap((g) => g.members.map((m) => [m.name, m.rigImageSrc]))
  );
  for (const r of plan32.posterProps.racers) {
    assert.equal(
      r.rigImageSrc,
      posterMemberRigByName.get(r.name),
      `Expected posterProps.racers[${r.name}] rigImageSrc to match its qualifier group rigImageSrc`
    );
  }

  // 4. `assertRigRenderAssetsReady` fail-closed PNG header & dimension validation + tight square portrait ratio
  assert.equal(RIG_RENDER_WIDTH, 600, "3D rig PNG width must match tight 1:1 studio framing (no horizontal transparent waste)");
  assert.equal(RIG_RENDER_HEIGHT, 600, "3D rig PNG height must match tight 1:1 studio framing");
  const tmpPublic = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-rig-gate-test-"));
  try {
    const relPath = "renders/rigs/test_kart__dao__c1.png";
    const absPath = path.join(tmpPublic, relPath);
    assert.throws(
      () => assertRigRenderAssetsReady([{ name: "MissingRig", rigImageSrc: relPath }], { publicDir: tmpPublic }),
      /missing 3D rig PNG on disk/
    );
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const validPngHdr = Buffer.alloc(9000);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(validPngHdr, 0);
    validPngHdr.writeUInt32BE(13, 8);
    Buffer.from("IHDR").copy(validPngHdr, 12);
    validPngHdr.writeUInt32BE(RIG_RENDER_WIDTH, 16);
    validPngHdr.writeUInt32BE(RIG_RENDER_HEIGHT, 20);
    fs.writeFileSync(absPath, validPngHdr);
    const checked = assertRigRenderAssetsReady([{ name: "ValidRig", rigImageSrc: relPath }], {
      publicDir: tmpPublic,
    });
    assert.deepEqual(checked, [relPath]);

    validPngHdr.writeUInt32BE(320, 16);
    fs.writeFileSync(absPath, validPngHdr);
    assert.throws(
      () => assertRigRenderAssetsReady([{ name: "WrongSizeRig", rigImageSrc: relPath }], { publicDir: tmpPublic }),
      /invalid 3D rig PNG/
    );
  } finally {
    fs.rmSync(tmpPublic, { recursive: true, force: true });
  }

  // 5. End-of-race single odd 8ms `raceover` lock transition must NOT skew a 16ms car to 8ms
  const framesWithOutlier = [];
  let mask = 0;
  for (let i = 0; i < 40; i += 1) {
    const tMs = i * 8;
    if (i > 0 && i % 2 === 0) mask = (mask + 1) % 7 + 1;
    framesWithOutlier.push([tMs, 0, i, 0, mask]);
  }
  // Inject 1 single odd-8ms end-of-race lock transition at t=328ms (i=41)
  framesWithOutlier.push([328, 0, 41, 0, 0]);
  const outlierDoc = {
    schema: "ksvx/v1.0",
    replayId: "cadence_outlier_16ms",
    mode: "battle",
    trackId: "village_R01",
    laps: 2,
    stepDtMs: 8,
    frameFields: ["tMs", "x", "y", "z", "mask"],
    cars: [
      {
        carIndex: 0,
        team: "apenix",
        label: "apenix_c1",
        kartId: "whiteknightxun",
        finished: true,
        finishMs: 95952,
        frames: framesWithOutlier,
      },
    ],
  };
  const outlierOpener = buildP5OpenerPropsFromKsvx(
    Buffer.from(JSON.stringify(outlierDoc), "utf8"),
    { locale: "zh", style: "arena" }
  );
  assert.equal(
    outlierOpener.racers[0].stepLabel,
    "16ms",
    "Single end-of-race odd 8ms transition must not skew 16ms decision cadence to 8ms"
  );

  console.log(
    "  [PASS] Poster & Advancement 3D character+kart preview completeness, --poster-only gate & 16ms outlier resilience"
  );
}

function testCanonicalHardwareEncodeAndStreamCopyConcat() {
  const openerFlags = parseP5CliArgs(["--bitrate", "90", "--encoder", "libx264", "--tmp-dir", "/tmp/rk-test"], { defaultStyle: "arena" });
  assert.equal(openerFlags.bitrateMbps, 90);
  assert.equal(openerFlags.encoder, "libx264");
  assert.equal(openerFlags.tmpDir, path.resolve("/tmp/rk-test"));

  const tourneyFlags = parseP5TournamentCliArgs(["--bitrate", "100", "--encoder", "auto", "--tmp-dir", "/tmp/rk-test2"], { defaultStyle: "arena" });
  assert.equal(tourneyFlags.bitrateMbps, 100);
  assert.equal(tourneyFlags.encoder, "auto");
  assert.equal(tourneyFlags.tmpDir, path.resolve("/tmp/rk-test2"));

  const ffmpegBin = resolveMediaBin("ffmpeg");
  const ver = spawnSync(ffmpegBin, ["-version"], { encoding: "utf8", timeout: 5000 });
  if (ver.status !== 0) {
    console.log("  [SKIP] ffmpeg unavailable; skipping canonical stream-copy concat E2E");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-concat-e2e-"));
  try {
    const rawA = path.join(tmpDir, "raw_a.mp4");
    const rawB = path.join(tmpDir, "raw_b.mp4");
    const makeRaw = (out, color, freq) => {
      const r = spawnSync(
        ffmpegBin,
        [
          "-y", "-hide_banner", "-loglevel", "error",
          "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=60:d=0.5`,
          "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=0.5`,
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-ar", "48000", "-ac", "2",
          out,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(r.status, 0, `synthetic clip failed: ${r.stderr}`);
    };
    makeRaw(rawA, "blue", 440);
    makeRaw(rawB, "red", 660);

    const canA = path.join(tmpDir, "can_a.mp4");
    const canB = path.join(tmpDir, "can_b.mp4");
    const encA = encodeSegmentToCanonicalMp4({
      inputPath: rawA,
      outPath: canA,
      width: 640,
      height: 360,
      fps: 60,
      bitrateMbps: 5,
      encoder: "auto",
    });
    const encB = encodeSegmentToCanonicalMp4({
      inputPath: rawB,
      outPath: canB,
      width: 640,
      height: 360,
      fps: 60,
      bitrateMbps: 5,
      encoder: encA.encoder,
    });
    assert.equal(encA.encoder, encB.encoder);

    const specA = probeVideoStreamSpec(canA);
    assert.equal(
      isSegmentStreamCopyCompatible(specA, { width: 640, height: 360, fps: 60, encoder: encA.encoder }),
      true,
      `canonical clip must satisfy stream-copy compatibility: ${JSON.stringify(specA)}`,
    );

    // 1) Two canonical clips -> pure stream-copy with 0 re-encodes
    const mergedZero = path.join(tmpDir, "merged_zero.mp4");
    const resZero = concatVideoSegmentsCanonical({
      segments: [
        { videoPath: canA, chapterTitle: "Race" },
        { videoPath: canB, chapterTitle: "Outro" },
      ],
      outMp4Path: mergedZero,
      width: 640,
      height: 360,
      fps: 60,
      bitrateMbps: 5,
      encoder: "auto",
      tmpDir,
    });
    assert.equal(resZero.mode, "stream-copy");
    assert.equal(resZero.normalizedCount, 0);
    const dec0 = spawnSync(ffmpegBin, ["-v", "error", "-i", mergedZero, "-f", "null", "-"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(dec0.status, 0, `stream-copy merged video decode failed: ${dec0.stderr}`);
    assert.equal(dec0.stderr.trim(), "", `stream-copy merged video emitted decode errors: ${dec0.stderr}`);
    const mergedSpec = probeVideoSpec(mergedZero);
    assert.equal(mergedSpec.width, 640);
    assert.equal(mergedSpec.height, 360);
    assert.equal(mergedSpec.fps, 60);
    assert.equal(mergedSpec.timeBase, "1/15360");
    assert.ok(mergedSpec.durationSec >= 0.9 && mergedSpec.durationSec <= 1.2, `unexpected duration ${mergedSpec.durationSec}`);

    // 2) One canonical clip + one non-canonical clip -> only the mismatched clip is normalized
    const mergedMixed = path.join(tmpDir, "merged_mixed.mp4");
    const resMixed = concatVideoSegmentsCanonical({
      segments: [
        { videoPath: canA, chapterTitle: "Race" },
        { videoPath: rawB, chapterTitle: "RawOutro" },
      ],
      outMp4Path: mergedMixed,
      width: 640,
      height: 360,
      fps: 60,
      bitrateMbps: 5,
      encoder: "auto",
      tmpDir,
    });
    assert.equal(resMixed.mode, "stream-copy");
    assert.equal(resMixed.normalizedCount, 1);
    const dec1 = spawnSync(ffmpegBin, ["-v", "error", "-i", mergedMixed, "-f", "null", "-"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(dec1.status, 0, `mixed stream-copy merged video decode failed: ${dec1.stderr}`);
    assert.equal(dec1.stderr.trim(), "", `mixed stream-copy merged video emitted decode errors: ${dec1.stderr}`);

    console.log(
      `  [PASS] Canonical encode (${encA.encoder}) & lossless stream-copy concat E2E (0 re-encodes when matched, 1 when mixed, 0 decode errors)`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testTimeTrialBroadcastPipeline() {
  // 1. Official board labels resolved from arena/portal/i18n.js across zh/en/ko
  assert.equal(resolveTimeTrialBoardLabel("single_tt", "zh"), "单图计时");
  assert.equal(resolveTimeTrialBoardLabel("hard_tt", "zh"), "困难 19 图");
  assert.equal(resolveTimeTrialBoardLabel("all_tt", "zh"), "全图 141 图");
  assert.equal(resolveTimeTrialBoardLabel("hard_tt", "en"), "Hard 19");
  assert.equal(resolveTimeTrialBoardLabel("hard_tt", "ko"), "고난도 19");

  // 2. Exact 2-lap telemetry + lap splits + appearance sync + zero fake tier
  const twoLapDoc = {
    schema: "ksvx/v1.0",
    replayId: "rpl_tt_test_2lap",
    mode: "tt",
    createdAt: "2026-12-25T11:30:00+08:00",
    trackId: "village_R01",
    laps: 2,
    stepDtMs: 16,
    durationMs: 104824,
    frameFields: ["tMs", "speedKmh", "lap", "lapProgress"],
    cars: [
      {
        carIndex: 0,
        team: "veloce_rl",
        kartId: "demo_kart",
        finished: true,
        finishMs: 104824,
        frames: [
          [0, 0, 1, 0],
          [53412, 240, 2, 0],
          [104824, 265, 3, 1],
        ],
      },
    ],
  };

  const ttProps = buildTimeTrialBroadcastPropsFromKsvx(twoLapDoc, {
    board: "classic_tt",
    kartId: "whiteknightxun",
    driverId: "uni",
    officialColorId: 2,
    tasTag: "AI",
    locale: "zh",
    width: 1280,
    height: 720,
    fps: 60,
  });
  assert.equal(ttProps.schema, "rekart-arena-time-trial/v1");
  assert.equal(ttProps.board, "classic_tt");
  assert.equal(ttProps.boardLabel, "经典 12 图");
  assert.equal(ttProps.division, "AI");
  assert.equal(ttProps.event.title, "极限计时赛");
  assert.equal(ttProps.event.titleSub, "经典 12 图 · AI 实时闭环 · 16ms 决策");
  assert.equal(ttProps.event.timeOfDay, "");
  assert.equal(ttProps.racer.kartId, "whiteknightxun");
  assert.equal(ttProps.racer.kart, "光明骑士 迅 (whiteknightxun)");
  assert.equal(ttProps.racer.driverId, "uni");
  assert.equal(ttProps.racer.officialColorId, 2);
  assert.equal(ttProps.racer.rigImageSrc, "renders/rigs/whiteknightxun__uni__c2.png");
  assert.equal(ttProps.racer.tier, undefined, "Must not invent a fake tier badge when real tier is absent");
  assert.equal(ttProps.telemetry.finishTimeText, "01:44.824");
  assert.equal(ttProps.telemetry.dnf, false);
  assert.equal(ttProps.telemetry.lapSplits.length, 2);
  assert.equal(
    ttProps.telemetry.lapSplits[0].durationMs + ttProps.telemetry.lapSplits[1].durationMs,
    104824
  );
  assert.equal(ttProps.telemetry.lapSplits[1].isFastest, true);
  assert.equal(ttProps.telemetry.lapSplits[0].deltaToFastestMs, 2000);
  const ttRigSpecs = collectRigSpecsFromOpenerProps(ttProps);
  assert.equal(ttRigSpecs.length, 1);
  assert.equal(ttRigSpecs[0].rigImageSrc, "renders/rigs/whiteknightxun__uni__c2.png");

  // 3. Real golden hashed-kart TT .ksvx preserves desensitization & falls back cleanly to demo_kart rig
  const goldenPath = path.join(REPO_ROOT, "arena", "verify-physics", "golden", "village_R01.ksvx");
  if (fs.existsSync(goldenPath)) {
    const goldenProps = buildTimeTrialBroadcastPropsFromKsvx(goldenPath, { board: "single_tt", locale: "zh" });
    assert.equal(goldenProps.racer.kartId, "demo_kart");
    assert.ok(goldenProps.racer.kart.startsWith("VERIFIED #"));
    assert.equal(goldenProps.telemetry.finishTimeMs, 63520);
    assert.equal(goldenProps.telemetry.lapSplits.length, 1);
  }

  // 4. DNF telemetry handling
  const dnfTel = extractTimeTrialTelemetryFromKsvx({
    laps: 2,
    durationMs: 30000,
    stepDtMs: 16,
    frameFields: ["tMs", "lap"],
    cars: [{ finished: false, status: "retired", frames: [[0, 1], [30000, 1]] }],
  });
  assert.equal(dnfTel.dnf, true);
  assert.equal(dnfTel.finishTimeText, "DNF");
  assert.equal(dnfTel.lapSplits.length, 0);

  // 5. Short 2.0s Cover Splash Intro + Evergreen reusable 4.8s Time Trial Rules Opener props & cache invariance (B+C)
  const coverIntroTl = computeTimeTrialCoverIntroTimeline(DEFAULT_TIME_TRIAL_BROADCAST_PROPS);
  assert.equal(coverIntroTl.fps, 60);
  assert.equal(coverIntroTl.totalFrames, 120);
  assert.equal(coverIntroTl.totalSec, 2.0);

  const rulesTl = computeTimeTrialRulesOpenerTimeline(DEFAULT_TIME_TRIAL_RULES_OPENER_PROPS);
  assert.equal(rulesTl.fps, 60);
  assert.equal(rulesTl.totalFrames, 288);
  assert.equal(rulesTl.totalSec, 4.8);

  const rules720A = buildTimeTrialRulesOpenerProps({ locale: "zh", width: 1280, height: 720, fps: 60 });
  const rules720B = buildTimeTrialRulesOpenerProps({ locale: "zh", width: 1280, height: 720, fps: 60 });
  const rules1080 = buildTimeTrialRulesOpenerProps({ locale: "zh", width: 1920, height: 1080, fps: 60 });
  assert.equal("event" in rules720A, false, "Evergreen TT rules opener must not carry dynamic event dates");
  assert.equal("track" in rules720A, false, "Evergreen TT rules opener must not carry match track");
  assert.equal("racer" in rules720A, false, "Evergreen TT rules opener must not carry dynamic racer");
  assertFluentChineseFormatRules(rules720A.format, "ttRulesOpener");
  const cache720A = resolveReusableTimeTrialRulesOpenerCachePath(rules720A);
  const cache720B = resolveReusableTimeTrialRulesOpenerCachePath(rules720B);
  const cache1080 = resolveReusableTimeTrialRulesOpenerCachePath(rules1080);
  assert.equal(cache720A, cache720B);
  assert.notEqual(cache720A, cache1080);
  assert.ok(cache720A.includes("arenatimetrialrulesopener-zh-1280x720-60fps-"));

  // 6. Static layout guards on ArenaTimeTrialPoster & ArenaTimeTrialRulesOpener (user-approved design)
  const ttPosterSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "src", "arena", "ArenaTimeTrialPoster.tsx"),
    "utf8"
  );
  assert.ok(ttPosterSrc.includes("width: 1016"), "Top-left track console must be strictly bounded to left column (1016px)");
  assert.ok(ttPosterSrc.includes('textOverflow: "ellipsis"'), "Long track names must truncate cleanly with ellipsis");
  assert.ok(!ttPosterSrc.includes("LOCKSTEP"), "Time Trial poster must omit 125Hz LOCKSTEP clutter");
  assert.ok(!ttPosterSrc.includes("AVG"), "Time Trial poster must omit average speed clutter");
  assert.ok(!ttPosterSrc.includes("PEAK"), "Time Trial poster must omit peak speed next to finish time");

  const ttCoverIntroSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "src", "arena", "ArenaTimeTrialCoverIntro.tsx"),
    "utf8"
  );
  assert.ok(
    ttCoverIntroSrc.includes("<ArenaTimeTrialPoster") &&
      ttCoverIntroSrc.includes("ArenaLaserWipeOverlay"),
    "ArenaTimeTrialCoverIntro must wrap ArenaTimeTrialPoster directly (H7 Single truth) with optical laser wipe"
  );

  const ttRulesSrc = fs.readFileSync(
    path.join(VIDEO_ROOT, "src", "arena", "ArenaTimeTrialRulesOpener.tsx"),
    "utf8"
  );
  assert.ok(ttRulesSrc.includes("hideDateChip") && ttRulesSrc.includes('sectionCode="02"'));
  assert.equal(
    fs.existsSync(path.join(VIDEO_ROOT, "src", "arena", "ArenaTimeTrialOpener.tsx")),
    false,
    "Superseded redundant ArenaTimeTrialOpener.tsx must stay deleted"
  );
  assert.equal(
    fs.existsSync(path.join(VIDEO_ROOT, "src", "arena", "ArenaTimeTrialSummary.tsx")),
    false,
    "Superseded redundant ArenaTimeTrialSummary.tsx must stay deleted"
  );

  console.log(
    "  [PASS] Time Trial broadcast pipeline (16:9 Cover Poster, 4.8s Evergreen Rules Opener cache, exact lap splits & zero fake tiers)"
  );
}

async function testExhibition32ModeAndRoster() {
  const {
    DEFAULT_EXHIBITION_MODELS,
    buildCandidateStartingGrids,
    buildExhibition32Roster,
    evaluateExhibitionQualityGate,
  } = await import("./run-exhibition-32.mjs");
  assert.deepEqual(
    DEFAULT_EXHIBITION_MODELS,
    [
      "v8a_vs_village_R01_s1b_u120",
      "v8a_vs_village_R01_s2v2_u060",
      "v8a_vs_village_R01",
    ],
    "Default exhibition model pool must include top-3 V8A-VS models (s1b_u120, s2v2_u060, gen1d_u160)",
  );
  const r = buildExhibition32Roster({ seed: 20261229, kartPoolLimit: 16 });
  assert.equal(r.stats.totalEntrants, 32);
  assert.equal(r.stats.uniqueDrivers, 32, "32 entrants must have 32 unique official characters");
  assert.equal(r.stats.uniqueColors, 32, "32 entrants must have 32 unique official paint colors");
  assert.equal(r.stats.uniqueKarts, 16, "32 entrants must span 16 unique Xun speed karts");

  const globalKartCounts = new Map();
  const heatKartSetKeys = new Set();
  for (const code of ["A", "B", "C", "D"]) {
    const grp = r.groups[code];
    assert.equal(grp.length, 8);
    const uniqKarts = new Set(grp.map((e) => e.kartId));
    assert.equal(uniqKarts.size, 8, `Group ${code} must have 8 unique karts`);
    heatKartSetKeys.add([...uniqKarts].sort().join(","));
    for (const e of grp) {
      globalKartCounts.set(e.kartId, (globalKartCounts.get(e.kartId) || 0) + 1);
    }
    // Verify default 4x #1 + 2x #2 + 2x #3 model quota in every heat
    const modelCounts = new Map();
    for (const e of grp) modelCounts.set(e.modelId, (modelCounts.get(e.modelId) || 0) + 1);
    assert.equal(modelCounts.get("v8a_vs_village_R01_s1b_u120"), 4, `Group ${code} must have 4x #1 model`);
    assert.equal(modelCounts.get("v8a_vs_village_R01_s2v2_u060"), 2, `Group ${code} must have 2x #2 model`);
    assert.equal(modelCounts.get("v8a_vs_village_R01"), 2, `Group ${code} must have 2x #3 model`);
  }
  assert.equal(heatKartSetKeys.size, 4, "All 4 heats must have distinct 8-kart lineups (no A===C or B===D)");
  for (const [kartId, count] of globalKartCounts.entries()) {
    assert.equal(count, 2, `Each of the 16 karts must appear exactly twice globally (${kartId}=${count})`);
  }

  // Verify per-candidate starting grid shuffles are unique & preserve exact entrant identities
  const candGrids = buildCandidateStartingGrids(r.groups.A, 20271236, 6);
  assert.equal(candGrids.length, 6);
  const gridSigs = new Set(candGrids.map((g) => g.roster.map((e) => e.teamId).join("|")));
  assert.equal(gridSigs.size, 6, "All 6 candidates must receive distinct starting-grid permutations");
  const expectedTeams = new Set(r.groups.A.map((e) => e.teamId));
  for (const g of candGrids) {
    assert.equal(g.roster.length, 8);
    assert.deepEqual(new Set(g.roster.map((e) => e.teamId)), expectedTeams);
  }

  // Verify adaptive excitement quality gate accepts tight 8/8 clean races and rejects mediocre/DNF/respawn races
  const passHeat = evaluateExhibitionQualityGate(
    { finishCount: 8, respawns: 0, score: 180.08, p1p2GapMs: 64, p2p3CutlineGapMs: 192, p1p8GapMs: 2376 },
    { isFinal: false },
  );
  assert.equal(passHeat.passed, true, "Tight 8/8 heat with score >= 175 must pass quality gate");
  const failMediocreHeat = evaluateExhibitionQualityGate(
    { finishCount: 8, respawns: 0, score: 153.62, p1p2GapMs: 56, p2p3CutlineGapMs: 240, p1p8GapMs: 1984 },
    { isFinal: false },
  );
  assert.equal(failMediocreHeat.passed, false, "Heat with score < 175 must trigger retry");
  const failRespawnFinal = evaluateExhibitionQualityGate(
    { finishCount: 8, respawns: 1, score: 205.0, p1p2GapMs: 40, p2p3CutlineGapMs: 80, p1p8GapMs: 1200 },
    { isFinal: true },
  );
  assert.equal(failRespawnFinal.passed, false, "Final with respawn must fail quality gate");
  const passFinal = evaluateExhibitionQualityGate(
    { finishCount: 8, respawns: 0, score: 204.59, p1p2GapMs: 48, p2p3CutlineGapMs: 128, p1p8GapMs: 992 },
    { isFinal: true },
  );
  assert.equal(passFinal.passed, true, "Tight 8/8 Grand Final with score >= 190 & gap12 <= 150ms must pass");

  const plan = buildP5TournamentPlan(
    {
      eventMode: "exhibition",
      track: { id: "village_R01" },
      entrants: r.entrants.map((e) => ({
        name: e.driverNameCn,
        teamId: e.teamId,
        kartId: e.kartId,
        driverId: e.driverId,
        officialColorId: e.officialColorId,
        rating: 1650,
      })),
    },
    { style: "arena", eventMode: "exhibition", locale: "zh" },
  );
  const opener = plan.chapters[0].props;
  assert.equal(opener.event.title, "32车娱乐赛", "Exhibition mode hero title must be 32车娱乐赛");
  assert.ok(opener.event.titleSub.includes("不记分"), "Exhibition subtitle must note unranked exhibition");
  assert.equal(opener.avgRating, undefined, "Exhibition mode must omit ranked avgRating");
  assert.equal(opener.skipBracketAct, true, "Exhibition mode must skip redundant Act 3 schedule screen");
  assert.equal(
    plan.posterCompositionId,
    "ArenaTournamentMasterOpener",
    "Exhibition poster must directly use the MasterOpener Act 1 hero screen",
  );
  assert.equal(plan.posterFrame, 120, "Exhibition poster frame must capture settled hero frame at 2.0s (60fps)");
  assert.equal(
    plan.chapters.some((c) => /grand-final-intro/i.test(c.id)),
    false,
    "Exhibition mode must skip redundant 8-car Final Intro card after 8/8 full Advancement bracket lock",
  );
  assert.equal(opener.matchSchedule.length, 5, "32-car exhibition must have 5 rounds (4 heats + 1 final)");
  assert.ok(opener.format.boardBadge.includes("不记分"), "Exhibition format rules must be unranked");
  console.log(
    "  [PASS] 32-car Exhibition mode (32车娱乐赛 title, unranked rules, zero avgRating, 32 drivers / 32 colors / 16 karts / 5 rounds)",
  );
}

async function main() {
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
  testSoloEntrantPipeline();
  testBroadcastOutroAndQrCode();
  testTimeTrialBroadcastPipeline();
  testPosterAndAdvancement3DRigCompleteness();
  testCanonicalHardwareEncodeAndStreamCopyConcat();
  await testAutomatedRenderWorkerPackagers();
  await testExhibition32ModeAndRoster();
  console.log("PASS p5 + arena opener & tournament tests");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
