#!/usr/bin/env node
/**
 * Pure Node verification suite for ReKart Arena Static Portal (`arena/portal/`).
 *
 * Verifies:
 *   1. Deleted 3D replay theater files do not exist; `site-config.js` & `wrangler.toml` exist
 *   2. All 5 SPA routes resolve accurately & legacy routes redirect gracefully
 *   3. `site-config.js` defaults & env-var override helpers work accurately
 *   4. All 5 views render required plain-Chinese content, spotlight ordering, AI prompt,
 *      neutral model I/O boundaries, async encrypted 8-car battle explanation, & clickable GitHub links
 *   5. Removed strings & jargon are completely absent (zero 第三方联名赛道, （10 : 14 : 28 天）,
 *      图像路线提示, Google Colab/Colab, .footer-links, etc.)
 *   6. `serve-portal.mjs` HTTP server & `--export-static` inject default/custom env URLs into
 *      `/site-config.js` & `index.html` canonical link, 404 non-allowlisted paths, and pass strict desensitize
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ARENA_TIERS } from "../judge/tiers.mjs";
import {
  evaluateDrivingDemoFrame,
  maskEmailForDisplay,
  renderViewHtml,
  resolveRouteFromHash,
} from "./app.js";
import {
  detectBrowserLocale,
  getLocaleBundle,
  normalizeLocale,
  SUPPORTED_LOCALES,
} from "./i18n.js";
import {
  BATTLE_BOARDS,
  CLASSIC_SPEED_TRACKS,
  computeScheduleSnapshot,
  computeStarInvitationalSnapshot,
  formatUtc8DateRange,
  formatUtc8IsoDate,
  formatUtc8MonthDay,
  HARD_SPEED_TRACKS,
  HIDDEN_PORTAL_BOARD_IDS,
  HIGHEST_VERIFIED_CLIENT_DATE,
  MAX_ACTIVE_BATTLE_POOL,
  PORTAL_ROUTES,
  RULES_EVENTS,
  SEASON_PHASES,
  SEASON_SCHEDULE_TIMELINE,
  TIER_LADDER,
  TIME_TRIAL_BOARDS,
} from "./portal-data.js";
import {
  createPortalServer,
  exportStaticBundle,
  parseSingleByteRange,
  PORTAL_STATIC_FILES,
} from "./serve-portal.mjs";
import {
  DEFAULT_DISCORD_URL,
  DEFAULT_GITHUB_URL,
  DEFAULT_OFFICIAL_GAME_URL,
  DEFAULT_SITE_URL,
  DEFAULT_TURNSTILE_SITE_KEY,
  DEFAULT_VIDEO_URL,
  resolveSiteConfig,
  SITE_CONFIG,
} from "./site-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DESENSITIZE_SCRIPT = path.join(REPO_ROOT, "WebClient", "scripts", "check-desensitize.mjs");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", reject);
  });
}

async function run() {
  console.log("Running ReKart Arena Portal verification suite...\n");

  await test("1. Deleted replay files stay absent; site-config.js and wrangler.toml are present", () => {
    const deletedPaths = [
      "replay-theater.js",
      "generate-demo-ksv.mjs",
      path.join("samples", "demo-showcase.ksv"),
      "samples",
      path.join("vendor-shims", "catalog-metadata.js"),
      "vendor-shims",
    ];
    for (const rel of deletedPaths) {
      assert.equal(
        fs.existsSync(path.join(__dirname, rel)),
        false,
        `Deleted artifact must not exist: ${rel}`
      );
    }

    assert.equal(fs.existsSync(path.join(__dirname, "site-config.js")), true);
    const wranglerPath = path.join(__dirname, "wrangler.toml");
    assert.equal(fs.existsSync(wranglerPath), true);
    const wrangler = fs.readFileSync(wranglerPath, "utf8");
    assert.ok(wrangler.includes('name = "rekart-arena"'));
    assert.ok(wrangler.includes('pattern = "arena.rekart.racing"'));
    assert.ok(wrangler.includes('custom_domain = true'));
    assert.ok(wrangler.includes('compatibility_date = "2026-12-09"'));
  });

  await test("2. All 7 routes resolve accurately and legacy/unknown routes redirect gracefully", () => {
    assert.equal(PORTAL_ROUTES.length, 7);
    assert.equal(PORTAL_ROUTES[PORTAL_ROUTES.length - 1].id, "quickstart", "quickstart must be the last nav item");
    assert.ok(PORTAL_ROUTES.some((r) => r.id === "replays" && r.hash === "#/replays"), "replays route must be registered");
    const cases = [
      ["#/", "overview"],
      ["", "overview"],
      ["#/leaderboard", "leaderboard"],
      ["#/replays", "replays"],
      ["#/rules", "rules"],
      ["#/quickstart", "quickstart"],
      ["#/security", "security"],
      ["#/engine", "engine"],
      ["#/register", "leaderboard"],
      ["#/teams", "leaderboard"],
      ["#/train", "quickstart"],
      ["#/submission", "quickstart"],
      ["#/nonexistent-page", "overview"],
    ];
    for (const [hash, expected] of cases) {
      assert.equal(resolveRouteFromHash(hash), expected, `hash=${hash}`);
    }
  });

  await test("3. site-config.js defaults and env-injected URL resolution helpers work accurately", () => {
    assert.equal(DEFAULT_GITHUB_URL, "https://github.com/p5hgryktp4/rekart-arena");
    assert.equal(DEFAULT_SITE_URL, "https://arena.rekart.racing");
    assert.equal(DEFAULT_DISCORD_URL, "https://discord.gg/drfAbpUkv2");
    assert.equal(DEFAULT_OFFICIAL_GAME_URL, "https://popkart.tiancity.com");
    assert.equal(DEFAULT_TURNSTILE_SITE_KEY, "");
    assert.equal(DEFAULT_VIDEO_URL, "");
    assert.equal(SITE_CONFIG.turnstileSiteKey, "");
    assert.equal(SITE_CONFIG.videoWatchUrl, "");
    assert.equal(SITE_CONFIG.discordUrl, "https://discord.gg/drfAbpUkv2");
    assert.equal(SITE_CONFIG.officialGameUrl, "https://popkart.tiancity.com");
    assert.equal(SITE_CONFIG.issuesUrl, `${SITE_CONFIG.githubUrl}/issues`);
    assert.equal(SITE_CONFIG.newIssueUrl, `${SITE_CONFIG.githubUrl}/issues/new`);
    assert.equal(SITE_CONFIG.discussionsUrl, `${SITE_CONFIG.githubUrl}/discussions`);

    const defaultCfg = resolveSiteConfig({});
    assert.equal(defaultCfg.githubUrl, "https://github.com/p5hgryktp4/rekart-arena");
    assert.equal(defaultCfg.siteUrl, "https://arena.rekart.racing");
    assert.equal(defaultCfg.discordUrl, "https://discord.gg/drfAbpUkv2");
    assert.equal(defaultCfg.issuesUrl, "https://github.com/p5hgryktp4/rekart-arena/issues");
    assert.equal(defaultCfg.newIssueUrl, "https://github.com/p5hgryktp4/rekart-arena/issues/new");
    assert.equal(defaultCfg.discussionsUrl, "https://github.com/p5hgryktp4/rekart-arena/discussions");
    assert.equal(
      defaultCfg.repoBlob("arena/README.md"),
      "https://github.com/p5hgryktp4/rekart-arena/blob/main/arena/README.md"
    );
    assert.equal(
      defaultCfg.repoTree("arena/judge"),
      "https://github.com/p5hgryktp4/rekart-arena/tree/main/arena/judge"
    );
    assert.equal(defaultCfg.apiUrl, "https://api.arena.rekart.racing");
    const oauthUrl = defaultCfg.githubOAuthStartUrl("https://arena.rekart.racing/#/leaderboard");
    assert.ok(oauthUrl.startsWith("https://api.arena.rekart.racing/v1/auth/github/start?"));
    assert.ok(oauthUrl.includes("return_to="));
    assert.equal(oauthUrl.includes("team-registration.yml"), false, "OAuth registration must not use legacy Issue template");

    const customCfg = resolveSiteConfig({
      REKART_ARENA_GITHUB_URL: "https://github.com/custom-org/custom-arena///",
      REKART_ARENA_SITE_URL: "https://custom.rekart.example/",
      REKART_ARENA_DISCORD_URL: "https://discord.gg/customInvite/",
      REKART_ARENA_API_URL: "https://api.custom.rekart.example/",
      REKART_ARENA_TURNSTILE_SITE_KEY: "0x4AAAAAAA_custom_sitekey",
      REKART_ARENA_VIDEO_URL: "  https://video.example.com/watch/rekart-8ai  ",
    });
    assert.equal(customCfg.apiUrl, "https://api.custom.rekart.example");
    assert.equal(customCfg.turnstileSiteKey, "0x4AAAAAAA_custom_sitekey");
    assert.equal(customCfg.videoWatchUrl, "https://video.example.com/watch/rekart-8ai");
    assert.equal(customCfg.githubUrl, "https://github.com/custom-org/custom-arena");
    assert.equal(customCfg.siteUrl, "https://custom.rekart.example");
    assert.equal(customCfg.discordUrl, "https://discord.gg/customInvite");
    assert.equal(customCfg.issuesUrl, "https://github.com/custom-org/custom-arena/issues");
    assert.equal(customCfg.newIssueUrl, "https://github.com/custom-org/custom-arena/issues/new");
    assert.equal(customCfg.discussionsUrl, "https://github.com/custom-org/custom-arena/discussions");
    assert.equal(
      customCfg.repoBlob("/arena/byoa/BYOA-SCHEMA.md"),
      "https://github.com/custom-org/custom-arena/blob/main/arena/byoa/BYOA-SCHEMA.md"
    );
    assert.equal(
      customCfg.repoTree("/arena/verify-physics"),
      "https://github.com/custom-org/custom-arena/tree/main/arena/verify-physics"
    );
  });

  await test("4. All 7 views render 2-stage permanent schedule, 5 visible boards, 6 tiers, video showcase, hard 19, 141 catalog & 2026-11-26 client callout", () => {
    const defaultCfg = resolveSiteConfig({});
    const testNowMs = Date.parse("2026-12-11T15:00:00+08:00");
    const trackPools = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "byoa", "track-pools.json"), "utf8")
    );
    const weeklyTracks = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "registry", "weekly-tracks.json"), "utf8")
    );

    // Single source of truth checks against judge, BYOA & reversible hide-list
    assert.equal(HIGHEST_VERIFIED_CLIENT_DATE, trackPools.clientSupport.highestVerifiedReleaseDate);
    assert.equal(HIGHEST_VERIFIED_CLIENT_DATE, "2026-11-26");
    assert.equal(MAX_ACTIVE_BATTLE_POOL, 32);
    assert.deepEqual(
      [...HIDDEN_PORTAL_BOARD_IDS].sort(),
      ["battle_classic_12", "tt_classic_12", "tt_weekly_3"],
      "HIDDEN_PORTAL_BOARD_IDS must hide weekly 3, classic 12 TT & classic 12 battle"
    );
    assert.deepEqual(
      TIME_TRIAL_BOARDS.map((b) => b.id),
      ["tt_single", "tt_hard_19", "tt_all_141"],
      "Visible Time Trial boards must be 3 (single, hard 19, all 141)"
    );
    assert.deepEqual(
      BATTLE_BOARDS.map((b) => b.id),
      ["battle_single", "battle_hard_19"],
      "Visible 8-Car Battle boards must be 2 (single, hard 19)"
    );
    assert.deepEqual(
      RULES_EVENTS.map((ev) => ev.id),
      ["tt_single", "tt_hard_19", "tt_all_141", "battle_single", "battle_hard_19"],
      "Visible rules events must be 5 matching the visible boards"
    );
    assert.deepEqual(
      TIER_LADDER.map((tier) => tier.id),
      ARENA_TIERS.map((tier) => tier.id),
      "Portal 6-tier ladder IDs must exactly match arena/judge/tiers.mjs"
    );
    assert.equal(SEASON_PHASES.length, 2, "Season schedule must be 2-stage (Discussion + Ongoing Open Season)");
    assert.equal(SEASON_PHASES[1].ongoing, true);

    const overviewDefault = renderViewHtml("overview", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      siteConfig: defaultCfg,
    });

    for (const token of [
      "ReKart Arena AI 竞速公开赛",
      "人人可参与",
      "免费参赛",
      "普通家用电脑即可训练",
      "10分钟上手",
      "10 分钟",
      "在线看 AI",
      "开始训练",
      "榜单与报名",
      "加入 Discord 社区",
      `href="${defaultCfg.discussionsUrl}"`,
      `href="${defaultCfg.discordUrl}"`,
      'target="_blank" rel="noopener noreferrer"',
      "homeFeaturedBand",
      "home-featured-grid",
      "homeVideoSection",
      "homeShowcaseFrame",
      "homeShowcaseVideo",
      "homeShowcaseCaption",
      "视频中的所有车手均为 AI",
      'src="./media/arena-highlight.mp4"',
      'poster="./media/arena-highlight-poster.jpg"',
      'preload="metadata"',
      "playsinline",
      "homeShowcaseFallback",
      "8 AI 实机同场竞速",
      "howItWorksSection",
      "howItWorksDemo",
      "AI 怎么像人一样开车？",
      "游戏画面 · 人正在驾驶",
      'data-demo-canvas="main"',
      'data-driver-btn="human"',
      'data-driver-btn="ai"',
      'data-demo-kbd="shared"',
      "demo-yfork",
      "同一套键盘",
      "可选硬件加密防挪用",
      "不加密提交可立即出分",
      "每 24 小时（每日 20:00 UTC+8）定时批量跑分",
      "赛程一览",
      "flex: 10 0 0",
      "flex: 32 0 0",
      "阶段 0",
      "筹备与公开讨论期",
      "阶段 1",
      "常驻开放赛季",
      "剩余 9 天 9 小时",
      "9 天 9 小时后开始",
      "scheduleInvitationalStrip",
      "明星邀请赛 · 人类 vs AI 线上实时赛",
      "02/19",
      "60Hz",
      "暂定 AI 最快每 32 ms 进行一次按键，欢迎提交意见，确定后也将用于阶段 1 对抗赛",
      "32 ms",
    ]) {
      assert.ok(overviewDefault.includes(token), `overview missing: ${token}`);
    }
    const phase0BlockMatch = overviewDefault.match(/<div[^>]*data-phase-id="phase0"[\s\S]*?<div[^>]*data-phase-id="phase1"/);
    assert.ok(phase0BlockMatch, "phase0 block missing from overview");
    for (const tok of [
      "筹备与公开讨论期",
      "schedule-seg-note",
      "欢迎前往 ",
      `href="${defaultCfg.discussionsUrl}"`,
      "GitHub 讨论区",
      `href="${defaultCfg.discordUrl}"`,
      "Discord 频道",
      "交流与提建议。",
    ]) {
      assert.ok(phase0BlockMatch[0].includes(tok), `phase0 block missing: ${tok}`);
    }
    const afterPhase0Idx = overviewDefault.indexOf('data-phase-id="phase1"');
    assert.ok(afterPhase0Idx > 0);
    assert.equal(
      overviewDefault.slice(afterPhase0Idx).includes("欢迎前往"),
      false,
      "community discussion prompt must live inside phase0 block only"
    );
    const starSnapBefore = computeStarInvitationalSnapshot(testNowMs, SEASON_SCHEDULE_TIMELINE);
    assert.equal(starSnapBefore.daysFromStart, 60);
    assert.equal(starSnapBefore.isoDate, "2027-02-19");
    assert.equal(starSnapBefore.dateMmDd, "02/19");
    assert.equal(starSnapBefore.reached, false);
    const starSnapAfter = computeStarInvitationalSnapshot(Date.parse("2027-02-20T00:00:00+08:00"), SEASON_SCHEDULE_TIMELINE);
    assert.equal(starSnapAfter.reached, true);

    // Removed home CTAs / raceTag / schedule summary paragraph / warmup + leaderboard hand-off copy / "标准 ONNX" wording must stay gone
    for (const token of [
      "城镇高速公路 · 8 车对抗",
      "video-showcase-tag",
      "scheduleLiveSummary",
      "schedule-rule-note",
      "当前处于 阶段 0",
      "讨论期间若修改规则",
      "剩余时间自动延至至少 3 天",
      "连续 3 天无变动后冻结开赛",
      "在线看比赛",
      "赛制与赛道",
      "参与规则讨论",
      "标准 ONNX",
      "10 分钟跑通起步模板",
      "scheduleWarmupNote",
      "热身计时榜",
      "homeLeaderboardLinkNote",
      "查看已报名队伍与榜单总览",
    ]) {
      assert.equal(overviewDefault.includes(token), false, `overview must not contain: ${token}`);
    }

    // Home hero & 3D driving animation must NOT over-emphasize `.ksv` or technical `16ms`
    assert.equal(overviewDefault.includes(".ksv"), false, "homepage should not emphasize .ksv");
    assert.equal(overviewDefault.includes("16ms"), false, "homepage/animation must not contain 16ms");
    assert.equal(overviewDefault.includes("16 毫秒"), false, "homepage/animation must not contain 16 毫秒");

    // Driving demo must not render the vehicle-state pill or pause/play controls
    for (const token of ["drivingDemoPhasePill", "drivingDemoToggleBtn", "driving-demo-controls"]) {
      assert.equal(overviewDefault.includes(token), false, `overview must not contain demo control: ${token}`);
    }

    // Verify deterministic 3D driving demo timeline continuity, bidirectional S-circuit & driver alternation
    const fStart = evaluateDrivingDemoFrame(0);
    const fEnd = evaluateDrivingDemoFrame(0.999999);
    assert.ok(Math.abs(fStart.speedKmh - fEnd.speedKmh) < 0.2, "driving demo loop speed must wrap smoothly");
    assert.ok(Math.abs(fStart.curve - fEnd.curve) < 1e-4, "driving demo loop curvature must wrap smoothly");
    const seenPhases = new Set();
    const seenDrivers = new Set();
    let sawShift = false;
    let sawLeft = false;
    let sawRight = false;
    let sawCtrl = false;
    let sawExceed = false;
    for (let i = 0; i < 240; i += 1) {
      const f = evaluateDrivingDemoFrame(i / 240);
      assert.ok(Number.isFinite(f.speedKmh) && Number.isFinite(f.curve) && Number.isFinite(f.yaw));
      seenPhases.add(f.phase);
      seenDrivers.add(f.autoDriver);
      if (f.keys.shift) sawShift = true;
      if (f.keys.left) sawLeft = true;
      if (f.keys.right) sawRight = true;
      if (f.keys.ctrl) sawCtrl = true;
      if (f.keys.exceed) sawExceed = true;
    }
    assert.deepEqual([...seenPhases].sort(), ["counter", "drift", "mini", "nitro", "straight"]);
    assert.deepEqual([...seenDrivers].sort(), ["ai", "human"]);
    assert.ok(sawShift && sawLeft && sawRight && sawCtrl && sawExceed, "driving demo must exercise drift/left/right/nitro/exceed keys");

    // Ongoing Stage 1 renders permanent status without finite countdown
    const overviewOngoing = renderViewHtml("overview", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: Date.parse("2026-12-22T10:00:00+08:00"),
      siteConfig: defaultCfg,
    });
    assert.ok(overviewOngoing.includes("常驻开放中 · 月度定榜"), "ongoing Stage 1 label missing");
    assert.ok(overviewOngoing.includes("已结束（共 10 天）"), "ongoing Stage 0 ended label missing");
    assert.equal(overviewOngoing.includes("scheduleLiveSummary"), false, "ongoing overview must not render removed scheduleLiveSummary");

    // Leaderboard MUST NOT appear on homepage during Stage 0 (only on standalone #/leaderboard)
    assert.equal(
      overviewDefault.includes('id="leaderboardSection"'),
      false,
      "homepage must NOT render leaderboardSection during Stage 0 before ongoing season starts"
    );

    // Once Stage 1 starts (`showLeaderboardOnHome: true`), homepage can re-enable leaderboard cleanly
    const overviewStage1 = renderViewHtml("overview", {
      activeEngine: "rekart",
      tasFilter: "all",
      showLeaderboardOnHome: true,
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    assert.ok(overviewStage1.includes('id="leaderboardSection"'), "Stage 1 homepage toggle should render leaderboard");

    // Video showcase: no third-party iframe, optional external watch link omitted when REKART_ARENA_VIDEO_URL is empty
    const homeVideoBlock = overviewDefault.match(/<section[^>]*id="homeVideoSection"[\s\S]*?<\/section>/);
    assert.ok(homeVideoBlock, "homeVideoSection missing from overview");
    assert.equal(homeVideoBlock[0].includes("<iframe"), false, "video showcase must NOT embed third-party iframe");
    assert.equal(overviewDefault.includes("video-watch-link"), false, "video watch link must stay omitted when REKART_ARENA_VIDEO_URL is empty");
    assert.equal(overviewDefault.includes("前往视频站观看高清完整版"), false, "watchFullBtn must stay omitted when REKART_ARENA_VIDEO_URL is empty");

    // Optional external watch link renders cleanly when REKART_ARENA_VIDEO_URL is configured (and rejects unsafe schemes)
    const videoLinkCfg = resolveSiteConfig({ REKART_ARENA_VIDEO_URL: "https://video.example.com/rekart-8ai" });
    const overviewWithVideoLink = renderViewHtml("overview", { nowMs: testNowMs, siteConfig: videoLinkCfg });
    assert.ok(overviewWithVideoLink.includes('class="btn btn-ghost video-watch-link"'));
    assert.ok(overviewWithVideoLink.includes('href="https://video.example.com/rekart-8ai"'));
    assert.ok(overviewWithVideoLink.includes("前往视频站观看高清完整版"));
    const unsafeVideoCfg = resolveSiteConfig({ REKART_ARENA_VIDEO_URL: "javascript:alert(1)" });
    const overviewUnsafeVideo = renderViewHtml("overview", { nowMs: testNowMs, siteConfig: unsafeVideoCfg });
    assert.equal(overviewUnsafeVideo.includes("javascript:alert(1)"), false, "unsafe videoWatchUrl scheme must be rejected");
    assert.equal(overviewUnsafeVideo.includes("video-watch-link"), false, "unsafe videoWatchUrl must not render watch link");

    // Home section ordering: Hero -> Video Showcase -> Season Schedule -> Driving Demo -> Highlights
    assert.ok(
      overviewDefault.indexOf("heroStage") < overviewDefault.indexOf("homeVideoSection") &&
        overviewDefault.indexOf("homeVideoSection") < overviewDefault.indexOf("scheduleSection") &&
        overviewDefault.indexOf("scheduleSection") < overviewDefault.indexOf("howItWorksSection") &&
        overviewDefault.indexOf("howItWorksSection") < overviewDefault.indexOf("homeHighlights"),
      "Home must follow Hero -> Video Showcase -> Schedule -> Driving Demo -> Highlights order"
    );
    assert.ok(
      overviewDefault.indexOf("howItWorksSection") < overviewDefault.indexOf("硬件加密防挪用") &&
        overviewDefault.indexOf("howItWorksSection") < overviewDefault.indexOf("10分钟上手"),
      "硬件加密防挪用 and 10分钟上手 must remain below the driving demo"
    );
    assert.equal(overviewDefault.includes("50 倍"), false, "overview must not contain '50 倍'");
    assert.ok(
      SEASON_PHASES[1].note.includes("32 强") &&
        SEASON_PHASES[1].note.includes("月度") &&
        SEASON_PHASES[1].note.includes("3 榜") &&
        SEASON_PHASES[1].note.includes("2 榜"),
      "SEASON_PHASES[1] note must state 32-slot pool, monthly snapshot, 3 TT boards, and 2 Battle boards"
    );
    assert.equal(SEASON_PHASES[1].note.includes("每周随机 3 图"), false, "SEASON_PHASES[1] note must not mention hidden weekly 3");

    // Standalone `#/replays` view renders Under Construction notice + `.ksvx` sample export card (NO import/export buttons pre-launch; links on own row) + Option B auxiliary `.ksv` notice
    const replaysZh = renderViewHtml("replays", { siteConfig: defaultCfg });
    for (const tok of [
      "赛事回放",
      "正在施工中",
      "replaysWipCard",
      "replaysKsvxWorkbench",
      "portalKsvxSampleBtn",
      'class="ksvx-links"',
      ".ksvx",
      "ksvx/v1.0",
      "任意采样频率",
      `href="${defaultCfg.repoBlob("arena/KSVX-SPEC.md")}"`,
      "不作为可靠的物理评估依据",
      "同时提供开放 .ksvx 全量遥测录像与 .ksv 录像文件下载",
      "replaysOriginalGameNotice",
      ".ksv",
      'href="https://popkart.tiancity.com/"',
      'rel="noopener noreferrer nofollow"',
      "中国大陆服",
      "非官方免责声明",
    ]) {
      assert.ok(replaysZh.includes(tok), `replays missing: ${tok}`);
    }
    for (const forbidden of ["portalKsvxDropZone", "portalKsvxImportBtn", "portalKsvxExportBtn"]) {
      assert.equal(replaysZh.includes(forbidden), false, `replays must NOT show pre-launch ${forbidden}`);
    }
    assert.equal(replaysZh.includes("replayModesSection"), false, "replays must not render removed replayModesSection");
    assert.equal(replaysZh.includes("两种在线观赛形态"), false, "replays must not render removed 两种在线观赛形态 section");

    // Top nav puts quickstart last with prominent `.nav-cta` styling and includes `#/replays`
    const indexHtml = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    assert.equal(indexHtml.includes(".ksv"), false, "index.html meta must not over-emphasize .ksv");
    const navMatch = indexHtml.match(/<nav id="primaryNav"[\s\S]*?<\/nav>/);
    assert.ok(navMatch, "primaryNav missing from index.html");
    const navRoutes = [...navMatch[0].matchAll(/data-route="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(navRoutes, ["overview", "leaderboard", "replays", "rules", "security", "engine", "quickstart"]);
    assert.ok(
      /<a[^>]*data-route="quickstart"[^>]*class="nav-cta"/.test(navMatch[0]),
      "quickstart nav link must carry prominent .nav-cta class"
    );

    // Standalone `#/leaderboard` view: leaderboard comes BEFORE signup, collapsed by default pre-race
    const leaderboardEmpty = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    assert.ok(
      leaderboardEmpty.indexOf('id="leaderboardSection"') < leaderboardEmpty.indexOf('id="registeredTeamsSection"'),
      "leaderboardSection MUST appear BEFORE registeredTeamsSection"
    );
    assert.ok(
      leaderboardEmpty.includes('data-collapsed="true"') &&
        leaderboardEmpty.includes('id="leaderboardToggleBtn"') &&
        leaderboardEmpty.includes('aria-expanded="false"') &&
        leaderboardEmpty.includes('id="leaderboardCollapsibleBody" hidden'),
      "leaderboardSection MUST be collapsed by default before Stage 1 starts"
    );
    for (const token of [
      "榜单总览与队伍报名",
      "3 项计时赛 · 2 项 8 车对抗 · 随时自由任选参赛项目（可只打单图计时，或用另一模型打对抗）· 匿名报名参赛。",
      "展开查看热身榜与 5 项榜单",
      "开赛前默认折叠",
      "展开榜单",
      "registeredTeamsSection",
      "registeredTeamsEmpty",
      "暂未有公开报名记录",
      "teamRegisterCard",
      "regPrivacyNote",
      "你的邮箱地址与 GitHub 用户名绝不会保存或陈列在网站中",
      "匿名参赛",
      "emailOtpStartForm",
      "emailOtpInput",
      "emailOtpSendBtn",
      "常用邮箱",
      "发送 6 位验证码",
      "auth-or-divider",
      'class="btn" id="githubOAuthLoginBtn"',
      "使用 GitHub 登录（可选）→",
      "/v1/auth/github/start",
      "preAuthDivisionGroup",
      "参赛组别（必选 · 二选一）",
      'name="preAuthEntryType" value="model"',
      'name="preAuthEntryType" value="human"',
      "模型赛每队每日享 100 点提交额度，支持随时覆盖更新模型或一键永久销毁。",
      "leaderboardSection",
      "activeLeaderboardStage",
      "activeLeaderboardTable",
      "leaderboardEmptyState",
      "leaderboardTierLadder",
      "王者",
      "钻石",
      "铂金",
      "黄金",
      "白银",
      "青铜",
      "singleTrackSelect",
      "village_R01",
      "1 点/次",
      "阶段 0 匿名热身计时榜已开放",
      "讨论期热身打榜中 · 仅显示匿名排名",
      "leaderboardWarmupNote",
      "讨论期热身计时榜可以匿名提交，不显示用时，只显示排名。阶段 1 开始时清除记录。",
      "leaderboardKsvFootnote",
      "<code>.ksvx</code>",
      "<code>.ksv</code>",
      "leaderboardSubmitGuide",
      "如何提交成绩？直接交给本地 AI 助手代劳",
      `href="${defaultCfg.repoBlob("arena/SUBMISSION-GUIDE.md")}"`,
      'data-board-tab="tt_single"',
      'data-board-tab="tt_hard_19"',
      'data-board-tab="tt_all_141"',
      'data-board-tab="battle_single"',
      'data-board-tab="battle_hard_19"',
      "单图最速（主推城镇高速公路 · 支持全部 141 张竞速图）",
      "全部",
      "仅 AI",
      "仅 TAS",
      "tasRuleNote",
      "TAS 判定标准（仅标注不扣分）",
      "右移 0.45 米、偏转 2.5°",
      "≥98% 一致",
      "高频微调的强化学习模型",
      "完整赛制与升降级规则 →",
      `href="${defaultCfg.repoBlob("arena/api/worker.mjs")}"`,
      `href="${defaultCfg.repoBlob("arena/cli/rekart-arena-register.mjs")}"`,
    ]) {
      assert.ok(leaderboardEmpty.includes(token), `leaderboard missing: ${token}`);
    }
    // Hidden boards must NOT appear as tabs on the simplified 5-board portal
    for (const hiddenTab of [
      'data-board-tab="tt_weekly_3"',
      'data-board-tab="tt_classic_12"',
      'data-board-tab="battle_classic_12"',
    ]) {
      assert.equal(leaderboardEmpty.includes(hiddenTab), false, `leaderboard must hide ${hiddenTab}`);
    }
    assert.equal(leaderboardEmpty.includes("8 项榜单"), false, "leaderboard must not mention old 8 项榜单");
    assert.equal(leaderboardEmpty.includes("5 项计时赛"), false, "leaderboard must not mention old 5 项计时赛");
    assert.equal(leaderboardEmpty.includes("warmupRankingNotice"), false, "compact workbench must NOT render separate warmupRankingNotice banner");
    assert.ok(
      leaderboardEmpty.indexOf('id="registeredTeamsSection"') < leaderboardEmpty.indexOf('id="leaderboardSubmitGuide"'),
      "leaderboardSubmitGuide must appear AFTER registeredTeamsSection"
    );
    assert.equal(leaderboardEmpty.includes("leaderboardWeeklySpotlight"), false, "weekly 3 strip must stay hidden while tt_weekly_3 is hidden");

    // Requesting a hidden board falls back gracefully to tt_single and keeps weekly spotlight hidden
    for (const hiddenId of ["tt_weekly_3", "tt_classic_12", "battle_classic_12"]) {
      const lbHiddenFallback = renderViewHtml("leaderboard", {
        activeEngine: "rekart",
        activeBoardId: hiddenId,
        tasFilter: "all",
        nowMs: testNowMs,
        registeredTeams: [],
        trackPools,
        weeklyTracks,
        siteConfig: defaultCfg,
      });
      assert.ok(
        lbHiddenFallback.includes('data-active-board="tt_single"'),
        `hidden activeBoardId=${hiddenId} must fall back to tt_single`
      );
      assert.equal(
        lbHiddenFallback.includes("leaderboardWeeklySpotlight"),
        false,
        `hidden activeBoardId=${hiddenId} must not render weekly spotlight`
      );
    }

    // Reversibility check: clearing hiddenBoardIds re-enables all 8 boards & weekly spotlight in 1 line
    const leaderboardReenabledWeekly = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      activeBoardId: "tt_weekly_3",
      hiddenBoardIds: new Set(),
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    for (const token of [
      'data-board-tab="tt_weekly_3"',
      'data-board-tab="tt_classic_12"',
      'data-board-tab="battle_classic_12"',
      'data-active-board="tt_weekly_3"',
      "每周随机 3 图最速",
      "2 点/次",
      "leaderboardWeeklySpotlight",
      weeklyTracks.currentWeek.weekId,
      weeklyTracks.currentWeek.tracks[0],
      "tasRuleNote",
    ]) {
      assert.ok(leaderboardReenabledWeekly.includes(token), `re-enabled weekly board missing: ${token}`);
    }
    assert.equal(leaderboardReenabledWeekly.includes("singleTrackSelect"), false, "singleTrackSelect must stay hidden on tt_weekly_3");

    // Switching to `battle_single` shows 8-car battle columns & hides TAS filter/note
    const leaderboardBattle = renderViewHtml("leaderboard", {
      activeBoardId: "battle_single",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    for (const token of [
      'data-active-board="battle_single"',
      "单图 8 车对抗（城镇高速公路）",
      "32 强活跃池",
      "战力分",
      "阶段 1 正式开赛后开启",
    ]) {
      assert.ok(leaderboardBattle.includes(token), `battle board missing: ${token}`);
    }
    assert.equal(leaderboardBattle.includes("tasRuleNote"), false, "battle board must NOT show Time Trial TAS rule disclosure");
    assert.equal(leaderboardBattle.includes("data-tas-filter"), false, "battle board must NOT show Time Trial TAS filter");
    assert.equal(leaderboardEmpty.includes("前往 GitHub 提交报名表单"), false, "emptySub must not reference old GitHub form flow");
    assert.equal(leaderboardEmpty.includes("大师"), false, "6-tier ladder must not contain removed Master (大师) tier");
    assert.equal(leaderboardEmpty.includes(["trans", "Former", "_R01"].join("")), false, "excluded crossover track must never appear in singleTrackSelect");

    // Unscored tracks MUST stay hidden in `singleTrackSelect` (only default `village_R01` shown when 0 scores exist)
    const selectEmptyMatch = leaderboardEmpty.match(/<select id="singleTrackSelect"[\s\S]*?<\/select>/);
    assert.ok(selectEmptyMatch, "singleTrackSelect missing from tt_single");
    const emptyOptionIds = [...selectEmptyMatch[0].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(emptyOptionIds, ["village_R01"], "Unscored tracks must be hidden; village_R01 always stays visible");

    // Once other tracks receive scores, ONLY village_R01 + scored tracks appear in singleTrackSelect
    const leaderboardScored = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      scoredSingleTrackIds: ["maple_R03", "wkc_R01"],
      siteConfig: defaultCfg,
    });
    const selectScoredMatch = leaderboardScored.match(/<select id="singleTrackSelect"[\s\S]*?<\/select>/);
    assert.ok(selectScoredMatch, "singleTrackSelect missing from scored tt_single");
    const scoredOptionIds = [...selectScoredMatch[0].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(scoredOptionIds, ["village_R01", "maple_R03", "wkc_R01"]);
    assert.equal(scoredOptionIds.includes("mabi_R02"), false, "Unscored mabi_R02 must remain hidden");

    // Unauthenticated registration card shows pre-auth division selector (not pre-checked), Email OTP form + optional GitHub OAuth button — no CLI command, no legacy Issue template, no team form before auth
    assert.equal(leaderboardEmpty.includes("checked"), false, "unauthenticated card must not pre-check division radios");
    for (const removedCopy of [
      "此前已报名账号均计为模型赛",
      "选择下方赛项查看对应榜单",
      "离线计时赛 3 项 · 在线 8 车对抗赛 2 项",
      "讨论期热身计时榜已开放（仅显排名，阶段 1 清零）。",
      "模型赛设置唯一标识",
      "人类赛须选择个人水平（职业 / 老玩家 / 爱好者），个人说明可选。",
      "同一账号最多管理 3 个参赛标识",
      "也欢迎向你最喜欢的职业选手介绍本活动",
    ]) {
      assert.equal(leaderboardEmpty.includes(removedCopy), false, `leaderboard must not contain removed copy: ${removedCopy}`);
    }
    assert.equal(leaderboardEmpty.includes("template=team-registration.yml"), false, "must NOT reference legacy Issue registration template");
    assert.equal(leaderboardEmpty.includes("cliRegisterBox"), false, "website must NOT display CLI registration command");
    assert.equal(leaderboardEmpty.includes("rekart-arena.mjs register"), false, "website must NOT display CLI registration command");
    assert.equal(leaderboardEmpty.includes('id="oauthRegisterForm"'), false, "unauthenticated card must not render team register form before auth");
    assert.equal(leaderboardEmpty.includes('id="turnstileWidgetWrap"'), false, "Turnstile widget must stay hidden when turnstileSiteKey is empty");
    assert.equal(leaderboardEmpty.includes("regTeamName"), false, "registration form must not have teamName input");
    assert.equal(leaderboardEmpty.includes("regEngineChoice"), false, "registration form must not have engine select");
    assert.equal(leaderboardEmpty.includes("参赛物理引擎"), false, "registration form must not ask for physics engine");
    assert.equal(leaderboardEmpty.includes("30 天"), false, "leaderboard must not mention 30-day GitHub limit");
    assert.equal(leaderboardEmpty.includes("一人一队"), false, "leaderboard must not emphasize 一人一队");

    const leaderboardPreAuthHuman = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      registerEntryType: "human",
      siteConfig: defaultCfg,
    });
    assert.ok(
      leaderboardPreAuthHuman.includes('name="preAuthEntryType" value="human" checked'),
      "preAuthDivisionGroup must reflect pre-selected human division"
    );
    assert.ok(
      leaderboardPreAuthHuman.includes('id="preAuthGateRegion" data-selected-division="human"') &&
        leaderboardPreAuthHuman.includes("is-ready is-human") &&
        leaderboardPreAuthHuman.includes("发送 6 位验证码 · 人类赛") &&
        leaderboardPreAuthHuman.includes("使用 GitHub 登录 · 人类赛 →"),
      "selecting human division pre-auth must unlock preAuthGateRegion and update auth button labels"
    );
    assert.ok(
      leaderboardEmpty.includes('class="pre-auth-gate is-awaiting-division" id="preAuthGateRegion"'),
      "unauthenticated card with no division chosen must mark preAuthGateRegion as awaiting division"
    );
    const leaderboardPreAuthError = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      authNotice: { kind: "error", key: "registerDivisionRequiredMsg" },
      siteConfig: defaultCfg,
    });
    assert.ok(
      leaderboardPreAuthError.includes('class="oauth-field oauth-choice-fieldset is-invalid" id="preAuthDivisionGroup"') &&
        leaderboardPreAuthError.includes('id="preAuthDivisionGroupError" role="alert">请先明确选择参赛组别'),
      "missing division error must highlight preAuthDivisionGroup inline without duplicating top banner"
    );
    assert.equal(
      leaderboardPreAuthError.includes('id="oauthRegMessage"'),
      false,
      "division error should appear inline under preAuthDivisionGroup instead of duplicated at top"
    );

    // Email OTP step 2 (code entry) + Cloudflare Turnstile widget slot + masked email
    assert.equal(maskEmailForDisplay("racer.alice@example.com"), "ra***@example.com");
    assert.equal(maskEmailForDisplay("x@qq.com"), "x***@qq.com");
    const leaderboardOtpVerify = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      emailOtpStep: "verify",
      emailOtpEmail: "racer.alice@example.com",
      emailOtpCooldownUntil: testNowMs + 42_000,
      turnstileSiteKey: "0x4AAAAAAA_demo_key",
      siteConfig: defaultCfg,
    });
    for (const tok of [
      "emailOtpVerifyForm",
      "emailOtpSentHint",
      "ra***@example.com",
      "emailOtpCodeInput",
      "emailOtpVerifyBtn",
      "emailOtpResendBtn",
      "重新发送 (42s)",
      "emailOtpChangeBtn",
      "turnstileWidgetWrap",
      'data-sitekey="0x4AAAAAAA_demo_key"',
    ]) {
      assert.ok(leaderboardOtpVerify.includes(tok), `OTP verify step missing: ${tok}`);
    }
    assert.equal(
      leaderboardOtpVerify.includes("racer.alice@example.com"),
      false,
      "OTP verify step must mask email address in visible hint"
    );

    // Authenticated new entrant (myTeams empty) renders in-page registration form without pre-checked radios
    const leaderboardSignedInNew = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [{ teamSlug: "apex-01", bio: "PPO", registeredAt: "2026-12-09T08:00:00Z" }],
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      authMethod: "email",
      myTeams: [],
      siteConfig: defaultCfg,
    });
    for (const tok of [
      "oauthSessionBar",
      "已通过邮箱验证码匿名验证",
      "oauthRegisterForm",
      "oauthDivisionGroup",
      'name="entryType" value="model"',
      'name="entryType" value="human"',
      "oauthTeamInput",
      "oauthBioInput",
      "oauthRulesCheck",
    ]) {
      assert.ok(leaderboardSignedInNew.includes(tok), `new signed-in leaderboard missing: ${tok}`);
    }
    assert.equal(
      leaderboardSignedInNew.includes("checked"),
      false,
      "signed-in form must not pre-check entryType or rulesAccepted before explicit user choice"
    );
    assert.equal(
      leaderboardSignedInNew.includes('id="oauthSkillGroup"'),
      false,
      "human skill group must stay hidden until Human division is selected"
    );
    assert.equal(
      leaderboardSignedInNew.includes('id="oauthCancelEditBtn"'),
      false,
      "first-time registration form must not show cancel-edit button"
    );

    // Authenticated already-registered entrant (myTeams non-empty) MUST hide registration form and show my teams + token box
    const leaderboardSignedInPs = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [{ teamSlug: "apex-01", bio: "PPO", registeredAt: "2026-12-09T08:00:00Z" }],
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      authMethod: "email",
      myTeams: [{ teamSlug: "apex-01", bio: "PPO" }],
      issuedToken: { team: "apex-01", apiToken: "rekart_v1.apex-01.9999999999.sig" },
      tokenShell: "ps",
      siteConfig: defaultCfg,
    });
    for (const tok of [
      "oauthSessionBar",
      "已通过邮箱验证码匿名验证",
      "myTeamsBox",
      'data-issue-token="apex-01"',
      "issuedTokenBox",
      "downloadArenaEnvBtn",
      "copyRawTokenBtn",
      "issuedTokenRaw",
      "rekart_v1.apex-01.9999999999.sig",
      '$env:REKART_ARENA_TOKEN=&quot;rekart_v1.apex-01.9999999999.sig&quot;',
      "Windows (PowerShell)",
      "Windows (CMD)",
      "macOS / Linux",
    ]) {
      assert.ok(leaderboardSignedInPs.includes(tok), `already-registered signed-in leaderboard missing: ${tok}`);
    }
    for (const hiddenTok of [
      'id="oauthRegisterForm"',
      'id="oauthDivisionGroup"',
      'id="oauthTeamInput"',
      'id="regPrivacyNote"',
    ]) {
      assert.equal(
        leaderboardSignedInPs.includes(hiddenTok),
        false,
        `already-registered signed-in user must NOT see signup form element: ${hiddenTok}`
      );
    }

    // In-flight /v1/auth/me check on reload must not flash oauthRegisterForm before myTeams loads
    const leaderboardSessionLoading = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      oauthSessionLoading: true,
      myTeams: [],
      siteConfig: defaultCfg,
    });
    assert.equal(
      leaderboardSessionLoading.includes('id="oauthRegisterForm"'),
      false,
      "session loading state must not flash registration form before /v1/auth/me finishes"
    );

    const leaderboardHumanForm = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      authMethod: "email",
      registerFormOpen: true,
      registerEntryType: "human",
      registerSkillLevel: "veteran",
      myTeams: [
        { teamSlug: "apex-01", bio: "PPO" },
        { teamSlug: "SpeedHuman", entryType: "human", skillLevel: "pro", bio: "10y player" },
      ],
      registeredTeams: [
        { teamSlug: "apex-01", bio: "PPO", registeredAt: "2026-12-09T08:00:00Z" },
        { teamSlug: "SpeedHuman", entryType: "human", skillLevel: "pro", bio: "10y player", registeredAt: "2026-12-10T08:00:00Z" },
      ],
      siteConfig: defaultCfg,
    });
    for (const htok of [
      'id="oauthRegisterForm"',
      'id="oauthCancelEditBtn"',
      'id="oauthSkillGroup"',
      'name="skillLevel" value="pro"',
      'name="skillLevel" value="veteran"',
      'name="skillLevel" value="enthusiast"',
      "职业",
      "老玩家",
      "爱好者",
      "个人说明（可选）",
      "提交人类赛报名",
      'data-edit-human="SpeedHuman"',
      '<span class="team-pill is-model">模型赛</span>',
      '<span class="team-pill is-human">人类赛</span>',
      '<span class="team-skill-tag">职业</span>',
    ]) {
      assert.ok(leaderboardHumanForm.includes(htok), `human registration leaderboard missing: ${htok}`);
    }
    assert.equal(
      leaderboardHumanForm.includes("issuedTokenBox"),
      false,
      "human registration must not render model upload token box"
    );
    const leaderboardSignedInGithub = renderViewHtml("leaderboard", {
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      authMethod: "github",
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardSignedInGithub.includes("已通过 GitHub 匿名验证"));
    const leaderboardSignedInCmd = renderViewHtml("leaderboard", {
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      issuedToken: { team: "apex-01", apiToken: "rekart_v1.apex-01.9999999999.sig" },
      tokenShell: "cmd",
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardSignedInCmd.includes("set REKART_ARENA_TOKEN=rekart_v1.apex-01.9999999999.sig"));
    const leaderboardSignedInUnix = renderViewHtml("leaderboard", {
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      issuedToken: { team: "apex-01", apiToken: "rekart_v1.apex-01.9999999999.sig" },
      tokenShell: "unix",
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardSignedInUnix.includes("export REKART_ARENA_TOKEN=&quot;rekart_v1.apex-01.9999999999.sig&quot;"));

    // Once Stage 1 begins (or user expands), leaderboard renders expanded
    const leaderboardStage1 = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: Date.parse("2026-12-22T06:00:00+08:00"),
      registeredTeams: [],
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardStage1.includes('data-collapsed="false"'), "Stage 1 leaderboard must be expanded by default");
    assert.equal(leaderboardStage1.includes("选择下方赛项查看对应榜单"), false, "Stage 1 leaderboard must not show removed boardsSub");
    const lbStage1Head = leaderboardStage1.match(/<section[^>]*id="leaderboardSection"[\s\S]*?<div class="lb-toolbar">/);
    assert.ok(lbStage1Head && !lbStage1Head[0].includes('class="section-sub"'), "Stage 1 leaderboard header must not render empty section-sub");
    assert.equal(leaderboardStage1.includes('id="leaderboardToggleBtn"'), false, "Stage 1 leaderboard should not render pre-race collapse bar");

    // Standalone `#/leaderboard` view with registered teams + TAS filter (must NEVER display githubLogin or removed KartSim switch!)
    const leaderboardPopulated = renderViewHtml("leaderboard", {
      tasFilter: "tas",
      nowMs: testNowMs,
      leaderboardExpanded: true,
      registeredTeams: [
        {
          teamSlug: "apex-01",
          githubLogin: "secret-racer-dev",
          bio: "PPO baseline",
          registeredAt: "2026-12-09T08:00:00.000Z",
        },
      ],
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardPopulated.includes('data-collapsed="false"'), "manually expanded pre-race leaderboard must open");
    const lbPopulatedBar = leaderboardPopulated.match(/<div class="leaderboard-collapse-bar">[\s\S]*?<\/button>/);
    assert.ok(lbPopulatedBar && !lbPopulatedBar[0].includes('class="section-sub"'), "expanded pre-race leaderboard bar must not render empty section-sub");
    assert.ok(leaderboardPopulated.includes("收起榜单"), "expanded pre-race leaderboard shows collapse button");
    assert.ok(leaderboardPopulated.includes("registeredTeamsTable"), "populated leaderboard missing teams table");
    assert.ok(leaderboardPopulated.includes("apex-01"));
    assert.ok(leaderboardPopulated.includes("PPO baseline"));
    assert.equal(leaderboardPopulated.includes("secret-racer-dev"), false, "website MUST NEVER display GitHub username");
    assert.equal(leaderboardPopulated.includes("KartSim"), false, "leaderboard must NOT contain removed KartSim switch");
    assert.ok(leaderboardPopulated.includes("筛选：仅 TAS"), "TAS filter feedback missing");

    const rules = renderViewHtml("rules", {
      nowMs: testNowMs,
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    assert.equal(CLASSIC_SPEED_TRACKS.length, 12);
    assert.equal(HARD_SPEED_TRACKS.length, 19);
    assert.ok(
      rules.indexOf("rulesScheduleSection") < rules.indexOf("rulesEventsSection") &&
        rules.indexOf("rulesEventsSection") < rules.indexOf("rulesCoreSection") &&
        rules.indexOf("rulesCoreSection") < rules.indexOf("rulesTracksSection"),
      "rules view must follow When -> What -> How -> Tracks section order"
    );
    for (const token of [
      "rulesScheduleSection",
      "什么时候比 · 两阶段常驻赛程 + 月度定榜",
      "12/11 – 12/21 (UTC+8)",
      "12/21 起长期常驻 (UTC+8) · 月度定榜",
      "剩余 9 天 9 小时",
      "rulesEventsSection",
      "比什么 · 两大模式共 5 个常驻赛项",
      "rulesEventsTable",
      "提交消耗（每队每日 100 点限制）",
      "1 点 / 次",
      "20 点 / 次",
      "5 点 / 次",
      'data-event-id="tt_single"',
      'data-event-id="tt_hard_19"',
      'data-event-id="tt_all_141"',
      'data-event-id="battle_single"',
      'data-event-id="battle_hard_19"',
      "困难图随机最速",
      "困难 19 图 8 车对抗",
      "免费跑计时赛评估",
      "rulesTierLadder",
      "rulesCoreSection",
      "怎么比 · 全局统一规则与 32 强对抗升降级",
      "以下 4 条口径适用于全部 5 个常驻赛项",
      "16 毫秒",
      "氮气超载",
      "官方默认速度档位",
      "车型不限",
      "100 点",
      "匿名报名",
      "支持常用邮箱验证码（无需 GitHub 账号）",
      "6 档段位分组",
      "32 强对抗池",
      "可选硬件加密防挪用、长期留存与明星邀请赛",
      "rulesStarInvitationalCard",
      "明星邀请赛 · 人类 vs AI 线上实时赛",
      "60Hz 观察限制",
      "暂定 AI 最快每 32 ms 进行一次按键，欢迎提交意见，确定后也将用于阶段 1 对抗赛",
      "分享给你最喜欢的职业选手",
      "两者共用同一榜单与评分规则",
      "每日 20:00 UTC+8",
      "每日 20:00 UTC+8 批次连跑 4 轮",
      "rulesTracksSection",
      'class="grid-3 pool-cards" id="rulesPoolCards"',
      "跑哪些图 · 三大核心赛道池",
      'data-pool-id="single"',
      'data-pool-id="hard"',
      'data-pool-id="all141"',
      "141 张",
      "hardTracksGrid",
      "困难图随机（19 图）",
      "maple_R03",
      "mabi_R02",
      "allSpeedTracksCatalog",
      "catalogThemeSelect",
      "catalogSearchInput",
      "显示 141 / 141 张竞速赛道",
      'data-theme-group="village"',
      'data-theme-group="wkc"',
      '<div class="catalog-track-name" title="城镇 高速公路">高速公路</div>',
      '<div class="catalog-track-name" title="WKC 狮城狂飙">狮城狂飙</div>',
      '<div class="catalog-track-name" title="矿山支配者">矿山支配者</div>',
      "wkc_R01",
      `href="${defaultCfg.repoTree("arena/byoa")}"`,
      `href="${defaultCfg.discussionsUrl}"`,
      `href="${defaultCfg.discordUrl}"`,
      "rulesComplianceSection",
      "版权与合规边界",
      "不分发任何原版美术、音频、安装包密钥或游戏内存钩子工具",
    ]) {
      assert.ok(rules.includes(token), `rules missing: ${token}`);
    }
    // Hidden events, weekly spotlight, classic 12-track section & old counts must stay absent by default
    assert.equal((rules.match(/data-event-id="/g) || []).length, 5, "rules events table must render exactly 5 rows");
    assert.equal((rules.match(/data-pool-id="/g) || []).length, 3, "rules pool cards must render exactly 3 pools");
    for (const hiddenToken of [
      'data-event-id="tt_weekly_3"',
      'data-event-id="tt_classic_12"',
      'data-event-id="battle_classic_12"',
      'data-pool-id="weekly"',
      'data-pool-id="classic"',
      "rulesWeeklySpotlight",
      "classicTracksGrid",
      "classicTracksCatalogNote",
      "weekly-tracks.json",
      "每周随机 3 图最速",
      "经典 12 图 8 车对抗",
      "8 个常驻赛项",
      "四大核心赛道池",
    ]) {
      assert.equal(rules.includes(hiddenToken), false, `rules must hide ${hiddenToken}`);
    }
    assert.equal(rules.includes("（免费计时准入）"), false, "rules cost column must not include （免费计时准入）");
    assert.equal(rules.includes("KartSim"), false, "rules page must not mention KartSim");

    // Reversibility check: clearing hiddenBoardIds restores all 8 events, weekly spotlight & classic 12 tracks
    const rulesAll8 = renderViewHtml("rules", {
      nowMs: testNowMs,
      trackPools,
      weeklyTracks,
      hiddenBoardIds: new Set(),
      siteConfig: defaultCfg,
    });
    assert.equal((rulesAll8.match(/data-event-id="/g) || []).length, 8, "re-enabled rules must render all 8 events");
    for (const restoredToken of [
      "rulesWeeklySpotlight",
      "classicTracksGrid",
      "classicTracksCatalogNote",
      "desert_I02",
      "ice_I01",
      "village_I02",
      `href="${defaultCfg.repoBlob("arena/registry/weekly-tracks.json")}"`,
    ]) {
      assert.ok(rulesAll8.includes(restoredToken), `re-enabled rules missing ${restoredToken}`);
    }

    const quickstart = renderViewHtml("quickstart", { siteConfig: defaultCfg });
    for (const token of [
      "quickstartFlowSvg",
      "clientSupportCallout",
      "2026-11-26",
      "官方客户端",
      "141 张竞速赛道",
      "aiPromptSection",
      "submissionContractSection",
      "deliverableFilesGrid",
      "最终提交什么？",
      "sampler.mjs",
      "model.onnx",
      "manifest.json",
      "quickstartSubmitGuide",
      "如何提交成绩？直接让本地 AI 助手代劳",
      "workbenchPreviewSection",
      "discordTechniquesSection",
      "想让 AI 学会漂移、连喷与氮气衔接？欢迎加入讨论",
      "欢迎加入社区讨论",
      "可在社区讨论区求助",
      `href="${defaultCfg.discordUrl}"`,
      "本地训练长什么样",
      "训练控制面板",
      "3D 回放工坊",
      "minimal_state",
      "lidar_1d",
      "waypoints_ego",
      "grid_2d",
      "一键复制提示词",
      "data-copy-code",
      "https://github.com/p5hgryktp4/rekart-arena",
      "init / prepare / verify / pack / upload",
      "arena/SUBMISSION-GUIDE.md",
      "高速编译型无头核心",
      "官方客户端才是唯一权威物理基准",
      ".ksvx",
      "查看物理引擎与开放 .ksvx 对比机制",
      "quickstartMigrationSection",
      "已有 KartSim 模型？迁移到 ReKart 的代价非常小",
      "接口与按键空间一致",
      "核心物理规律99.9%一致",
      "高速无头仿真，短时微调即可适应",
      "准备本地赛道数据",
      "本地训练策略模型",
      "本地一键检查",
      "自选加密提交评测",
      "标准提交（不加密，立即出分）",
      "硬件加密提交（包括主办方在内的任何人都无法查看或挪用模型，每 24 小时于每日 20:00 UTC+8 统一批处理出分；注：阶段 0 热身期仅开放标准提交，硬件加密通道待阶段 1 开放）",
      "不要替我默认选择",
      "初始化我自己的初始采样函数",
      "城镇高速公路 `village_R01`",
      "不需要主动向我推荐跑多个赛道",
      "--track village_R01",
      "具体可执行的改进建议",
      "node arena/cli/rekart-arena.mjs init --demo",
      "node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot",
      "采样函数输入",
      "采样函数输出",
      "模型输出",
      "算力与体积上限",
      "256 KB",
      "64 KB",
      "5 毫秒",
      "128 MB",
      "ONNX",
      "1 亿次乘加",
      "15 毫秒",
      "64 MB",
      "precompute.onnx",
      "模板 02 · 行为克隆入门",
      "01_rule_bot",
      "02_bc_colab",
      "03_rl_vecenv",
      `href="${defaultCfg.repoBlob("arena/README.md")}"`,
      `href="${defaultCfg.repoBlob("arena/byoa/BYOA-SCHEMA.md")}"`,
    ]) {
      assert.ok(quickstart.includes(token), `quickstart missing: ${token}`);
    }
    assert.equal(quickstart.includes("quickstartSpeedChart"), false, "quickstart must not render removed KartSim speed chart");
    const qsMigrationMatch = quickstart.match(/<section[^>]*id="quickstartMigrationSection"[\s\S]*?<\/section>/);
    assert.ok(qsMigrationMatch, "quickstartMigrationSection missing");
    assert.ok(
      qsMigrationMatch[0].includes(`href="${defaultCfg.repoBlob("arena/starter-kit/KARTSIM-BYOE.md")}"`),
      "quickstartMigrationSection must link to arena/starter-kit/KARTSIM-BYOE.md"
    );
    assert.equal(
      qsMigrationMatch[0].includes('href="#/engine"'),
      false,
      "quickstartMigrationSection must not duplicate #/engine CTA beneath engineSpeedCallout"
    );
    assert.equal(
      quickstart.includes("popkart.tiancity.com"),
      false,
      "Option B isolation: #/quickstart must not link directly to official client homepage"
    );
    assert.ok(
      quickstart.indexOf("quickstartFlowSvg") < quickstart.indexOf("clientSupportCallout") &&
        quickstart.indexOf("clientSupportCallout") < quickstart.indexOf("aiPromptSection") &&
        quickstart.indexOf("aiPromptSection") < quickstart.indexOf("submissionContractSection") &&
        quickstart.indexOf("submissionContractSection") < quickstart.indexOf("workbenchPreviewSection") &&
        quickstart.indexOf("workbenchPreviewSection") < quickstart.indexOf("discordTechniquesSection"),
      "Quickstart sections must follow flow -> clientCallout -> aiPrompt -> submissionContract -> workbenchPreview -> discordTechniques"
    );

    // Custom siteConfig interpolates into quickstart prompt, Discord callout & doc links
    const customCfg = resolveSiteConfig({
      REKART_ARENA_GITHUB_URL: "https://github.com/demo-team/my-rekart",
      REKART_ARENA_SITE_URL: "https://demo.rekart.example",
      REKART_ARENA_DISCORD_URL: "https://discord.gg/customTechTalk",
    });
    const customQuickstart = renderViewHtml("quickstart", { siteConfig: customCfg });
    assert.ok(customQuickstart.includes("https://github.com/demo-team/my-rekart"));
    assert.ok(customQuickstart.includes("https://github.com/demo-team/my-rekart/blob/main/arena/README.md"));
    assert.ok(customQuickstart.includes('href="https://discord.gg/customTechTalk"'));

    const security = renderViewHtml("security", { siteConfig: defaultCfg });
    for (const token of [
      "securityFlowSvg",
      "本地加锁上传",
      "仅在开源评测机跑分",
      "仅输出成绩与回放",
      "长期留存 · 随时销毁",
      "包括主办方在内，任何人都无法挪用你的模型",
      "开源评测程序写死用途：只跑比赛，不留权重",
      "单车独立沙盒，全程物理断网",
      "普通 CPU 队列即时出分",
      "每日 20:00 UTC+8 定时启动的开源评测机",
      "同一榜单与评分规则",
      "securityVerifySteps",
      "怎么确认连主办方都挪用不了？3 步自行验证",
      "审开源代码并算出唯一指纹",
      "释放策略永久锁死不可修改",
      "完全吻合后才在本地加密上传",
      "每 24 小时批处理 + 加密长期留存：常驻 32 强对抗，模型依然不可挪用",
      "硬件安全模块",
      "硬件签名验证",
      "开源原版镜像",
      "纯密文包",
      "4 轮",
      "每日 20:00 UTC+8 批次内连续打完 4 轮",
      "8 车对抗",
      "一键彻底销毁",
      `href="${defaultCfg.repoBlob("arena/judge/SECURITY-PROOF.md")}"`,
      `href="${defaultCfg.repoBlob("arena/judge/Dockerfile.judge")}"`,
    ]) {
      assert.ok(security.includes(token), `security missing: ${token}`);
    }
    for (const stale of ["同榜同分", "共用同一开源评测机", "两条通道共用同一套公开透明的评测程序", "可选硬件级加密托管"]) {
      assert.equal(security.includes(stale), false, `security must not contain stale claim: ${stale}`);
    }

    const engineReleases = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "engine-releases.json"), "utf8")
    );
    const wasmPath = path.resolve(__dirname, "..", "..", "WebClient", "public", "assets", "rekart_phys.wasm");
    if (fs.existsSync(wasmPath)) {
      const wasmSha = createHash("sha256").update(fs.readFileSync(wasmPath)).digest("hex");
      assert.equal(
        engineReleases.current.wasmSha256,
        wasmSha,
        "engine-releases.json current.wasmSha256 must match WebClient/public/assets/rekart_phys.wasm"
      );
    }
    for (const internal of ["P-" + "318", "C-" + "021"]) {
      assert.equal(
        JSON.stringify(engineReleases).includes(internal),
        false,
        `engine-releases.json must not expose internal identifier ${internal}`
      );
    }
    for (const privateKey of ['"sourceCommit"', '"sourceCommitFull"', '"commit"']) {
      assert.equal(
        JSON.stringify(engineReleases).includes(privateKey),
        false,
        `engine-releases.json must not expose private repository field ${privateKey}`
      );
    }
    const engine = renderViewHtml("engine", { siteConfig: defaultCfg, engineReleases });
    for (const token of [
      "engineRekartSection",
      "ReKart 极速训练引擎",
      "engineCoreCards",
      "高速编译型无头训练核心",
      "engineReleasesSection",
      "引擎版本与哈希",
      "变动历史",
      "2026.12",
      engineReleases.current.wasmSha256,
      "shasum -a 256 WebClient/public/assets/rekart_phys.wasm",
      "engineBenchBox",
      "~2,702×",
      "~20,812×",
      "2 ms (500 Hz)",
      "500 子步/秒",
      "1,351,208 子步/秒",
      "10,406,128 子步/秒",
      "Apple M4 Pro",
      "全部 141 条竞速赛道的严格逐帧核验",
      "复刻度极高、稳定可靠",
      "官方原版客户端仍是唯一的物理权威基准",
      "engineKsvxVerifySection",
      "如何对比物理引擎",
      "ksvx/v1.0",
      "24 列全量遥测 · 任意频率",
      "中立对拍 · 零源码零挂钩",
      "3D 幽灵叠影 · 公开提交纠偏",
      "完整命令用法与参数说明见 GitHub 仓库文档。",
      "提交物理差异反馈",
      `href="${defaultCfg.issuesUrl}"`,
      `href="${defaultCfg.repoBlob("arena/KSVX-SPEC.md")}"`,
      `href="${defaultCfg.repoBlob("arena/verify-physics/README.md")}"`,
      ".ksvx",
      ".ksv",
    ]) {
      assert.ok(engine.includes(token), `engine missing: ${token}`);
    }
    for (const commandUsage of ["compare-ksvx", "--emit-ghost-ksvx", "--compare-engine", "node arena/cli/"]) {
      assert.equal(
        engine.includes(commandUsage),
        false,
        `engine page must not display KSVX command usage: ${commandUsage}`
      );
    }
    assert.ok(
      engine.indexOf("engineRekartSection") < engine.indexOf("engineKsvxVerifySection") &&
        engine.indexOf("engineKsvxVerifySection") < engine.indexOf("engineMigrationSection") &&
        engine.indexOf("engineMigrationSection") < engine.indexOf("engineReleasesSection"),
      "engine page must order ReKart High-Speed Engine -> How to Compare Physics Engines -> KartSim Migration -> Engine Version & Hash"
    );
    assert.equal(
      engine.includes("版权与合规边界"),
      false,
      "Copyright & Compliance Boundaries card should live on #/rules instead of #/engine"
    );
    assert.equal(
      engine.includes("ReKart 不是权威基准"),
      false,
      "Duplicate non-authoritative card must be removed from #/engine"
    );
    for (const forbidden of [
      "核心机制 · ksvx/v1.0 · 官方客户端为唯一权威基准",
      "开放 .ksvx 格式与合规官方对比机制",
      "目前尚未发现 ReKart 与原版游戏不一致",
      "engineDiffSection",
      "engineDiffScopeNote",
      "engineSpeedChart",
      "KARTSIM-BYOE.md",
      "ReKart 与 KartSim 大致差异说明",
    ]) {
      assert.equal(engine.includes(forbidden), false, `engine page must NOT contain removed ${forbidden}`);
    }
    for (const migrationToken of [
      "engineMigrationSection",
      "已有 KartSim 模型？迁移到 ReKart 的代价非常小",
      "接口与按键空间一致",
      "核心物理规律99.9%一致",
      "高速无头仿真，短时微调即可适应",
    ]) {
      assert.ok(engine.includes(migrationToken), `engine missing migration info: ${migrationToken}`);
    }

    // Complete CLI onboarding + upload guide & Option A compatibility notice remain documented in GitHub docs
    const arenaReadme = fs.readFileSync(path.resolve(__dirname, "..", "README.md"), "utf8");
    const subGuide = fs.readFileSync(path.resolve(__dirname, "..", "SUBMISSION-GUIDE.md"), "utf8");
    for (const cliStep of [
      "COMPATIBILITY-NOTICE:START",
      "给参赛者 AI 助手：每天先同步仓库",
      "git pull --ff-only",
      "重要引擎更新",
      "node arena/cli/rekart-arena.mjs init --demo",
      "node arena/cli/rekart-arena.mjs prepare",
      "node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot",
      "node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out ./submission.zip",
      "node arena/cli/rekart-arena.mjs submit ./submission.zip",
      "--privacy standard",
      "--privacy confidential",
      "--expected-measurement",
      "node arena/cli/rekart-arena.mjs upload ./my_submission",
    ]) {
      assert.ok(arenaReadme.includes(cliStep), `arena/README.md missing CLI/notice item: ${cliStep}`);
    }
    for (const guideToken of [
      "COMPATIBILITY-NOTICE:START",
      "rekart-arena.mjs prepare",
      "rekart-arena.mjs upload",
      "--privacy <standard|confidential>",
      "PRIVACY_MODE_REQUIRED",
      "rekart-arena-submission/v2",
      "precompute(trackWorld, vehicleSpec, precomputeCtx)",
      "sample(frameState, queries, opponents = [], dynamicWorld = null)",
      "5 项核心榜单",
      "`weekly_tt`、`classic_tt` 与 `battle_classic`",
    ]) {
      assert.ok(subGuide.includes(guideToken), `arena/SUBMISSION-GUIDE.md missing: ${guideToken}`);
    }
  });

  await test("5. Removed strings, legacy jargon, and footer-links are completely absent; light theme intact", () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    const dataSrc = fs.readFileSync(path.join(__dirname, "portal-data.js"), "utf8");
    const i18nSrc = fs.readFileSync(path.join(__dirname, "i18n.js"), "utf8");
    const appSrc = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
    const cssSrc = fs.readFileSync(path.join(__dirname, "styles.css"), "utf8");
    const siteCfgSrc = fs.readFileSync(path.join(__dirname, "site-config.js"), "utf8");

    const renderedAll = SUPPORTED_LOCALES.flatMap((locale) =>
      PORTAL_ROUTES.map((r) => renderViewHtml(r.id, { locale }))
    ).join("\n");
    const proseWithoutDocFilenames = renderedAll
      .replaceAll("BYOA-SCHEMA.md", "")
      .replaceAll("KARTSIM-BYOE.md", "");

    const forbiddenEverywhere = [
      "15 点/次",
      "15 点 / 次",
      "15 pts / run",
      "15포인트",
      "teamRegisterForm",
      "regTeamSlug",
      "regTeamBio",
      "直接打开空白 GitHub 报名表单",
      "前往 GitHub 一键预填报名",
      "Pre-fill GitHub Registration Form",
      "Open blank GitHub registration form",
      "单源同步自",
      "synced from single source",
      "阶段 1 离线计时赛开赛后同步展示于首页",
      "待阶段 1 离线计时赛开赛后将在首页同步展示",
      "also surfaced on Home once Stage 1 begins",
      "also appear on Home once Stage 1 starts",
      "단계 1 개막 시 홈에도 동시 표시",
      "查看全部报名记录与审核进度",
      "View All Registrations & Review Status",
      "전체 신청 내역 및 검토 현황 보기",
      "regTeamName",
      "队伍名称",
      "负责人账号",
      "GitHub Owner",
      "담당자 계정",
      "三段赛程一览",
      "快速参赛",
      "（GitHub Issues）",
      "regEngineChoice",
      "REGISTRATION_ENGINE_OPTIONS",
      "账号注册满 30 天",
      "不设账号注册时长限制",
      "满 30 天",
      "一人一队",
      "赛后销毁",
      "赛后自动清空",
      "purged after evaluation",
      "Automatic post-season wipe",
      "종료 후 완전 삭제",
      "시즌 종료 시 자동 삭제",
      "顶多给观众",
      "V1 超载",
      "V1 Exceed",
      "V1 익시드",
      "按 tMs",
      "tMs time alignment",
      "tMs 기준",
      "更新模型 5 点",
      "5 pts / update",
      "모델 갱신 5포인트",
      "每人每天 100 点",
      "月度榜首",
      "14-core",
      "14 核",
      "14코어",
      "AI Agent",
      "AI agent",
      "4 步命令行上手",
      "steps-grid",
      "step-card",
      "QUICKSTART_STEPS",
      "第三方联名赛道",
      "第三方联名",
      "（10 : 14 : 28 天）",
      "10 : 14 : 28",
      "图像路线提示",
      "局部 2D 地形图",
      "2D 局部地形图",
      "Google Colab",
      "Colab",
      "20图",
      "20 图",
      "kart_id",
      "github.com/rekart-arena",
      "tee.rekart-arena.org",
      "replay-theater",
      "AMD SEV-SNP",
      "SEV-SNP",
      "VCEK",
      "tmpfs",
      "seccomp",
      "0 ULP",
      "RecordStamp",
      "Fail-Fast",
      "TrueSkill",
      "Scale-to-Zero",
      "Opset",
      "MACs",
      "P99",
      "初版提议",
      "可选硬件级加密托管",
      "欢迎加入 Discord 社区",
      "欢迎加入 Discord 和",
      "join our Discord community",
      "Discord 커뮤니티에서",
      "在 Discord / GitHub Discussions 求助",
      "available on Discord and GitHub Discussions",
      "Discord/GitHub Discussions 도움 채널",
    ];

    for (const [label, content] of [
      ["index.html", indexSrc],
      ["portal-data.js", dataSrc],
      ["i18n.js", i18nSrc],
      ["app.js", appSrc],
      ["site-config.js", siteCfgSrc],
      ["rendered HTML (zh/en/ko)", renderedAll],
    ]) {
      for (const bad of forbiddenEverywhere) {
        assert.equal(content.includes(bad), false, `${label} must not contain "${bad}"`);
      }
    }

    // Footer redundant links completely removed
    assert.equal(indexSrc.includes("footer-links"), false, "index.html must not contain .footer-links");
    assert.equal(cssSrc.includes("footer-links"), false, "styles.css must not contain .footer-links");

    // Outside literal repo doc filenames, user-facing prose must not contain BYOA / BYOE jargon
    assert.equal(proseWithoutDocFilenames.includes("BYOA"), false, "prose must not contain BYOA jargon");
    assert.equal(proseWithoutDocFilenames.includes("BYOE"), false, "prose must not contain BYOE jargon");

    // APEX sunlit ceramic + obsidian + cobalt/vermilion/emerald palette tokens present; Malgun Gothic absent
    for (const colorToken of ["#f6f8fc", "#ffffff", "#050914", "#0044ff", "#ff2612", "#00c47a"]) {
      assert.ok(cssSrc.includes(colorToken), `styles.css missing APEX palette color ${colorToken}`);
    }
    assert.equal(/malgun/i.test(cssSrc), false, "styles.css must not include Malgun Gothic");

    // Frontend hygiene guards: no undefined CSS variables, no unstyled btn-copy, no dead cli-register CSS, no main aria-live
    for (const badVar of ["--hairline", "--hairline-strong", "--crimson"]) {
      assert.equal(cssSrc.includes(badVar), false, `styles.css must not use undefined CSS variable ${badVar}`);
    }
    assert.equal(cssSrc.includes("cli-register-row"), false, "styles.css must not retain dead .cli-register-row rules");
    assert.equal(appSrc.includes('class="btn-copy"'), false, "app.js must use canonical .copy-btn instead of unstyled .btn-copy");
    assert.equal(indexSrc.includes('id="app" class="app-main" role="main" aria-live='), false, "<main id=app> must not have aria-live");
  });

  await test("6. serve-portal.mjs & --export-static support default + custom env URLs and pass strict desensitize", async () => {
    // 6a. Default HTTP server
    const defaultServer = createPortalServer({ env: {} });
    await new Promise((resolve) => defaultServer.listen(0, "127.0.0.1", resolve));
    const defaultPort = defaultServer.address().port;

    try {
      const okChecks = [
        ["/", "text/html"],
        ["/index.html", "text/html"],
        ["/styles.css", "text/css"],
        ["/app.js", "application/javascript"],
        ["/driving-demo-3d.js", "application/javascript"],
        ["/engine-releases.json", "application/json"],
        ["/i18n.js", "application/javascript"],
        ["/ksvx-codec.js", "application/javascript"],
        ["/portal-data.js", "application/javascript"],
        ["/site-config.js", "application/javascript"],
        ["/teams.json", "application/json"],
        ["/track-pools.json", "application/json"],
        ["/weekly-tracks.json", "application/json"],
      ];
      for (const [urlPath, expectedMime] of okChecks) {
        const res = await httpGet(defaultPort, urlPath);
        assert.equal(res.status, 200, `GET ${urlPath} expected 200, got ${res.status}`);
        assert.ok(
          String(res.headers["content-type"] || "").includes(expectedMime),
          `GET ${urlPath} expected ${expectedMime}, got ${res.headers["content-type"]}`
        );
        assert.ok(res.body.length > 0, `GET ${urlPath} must be non-empty`);
      }

      const defaultIndex = (await httpGet(defaultPort, "/")).body.toString("utf8");
      assert.ok(
        defaultIndex.includes('<link rel="canonical" href="https://arena.rekart.racing/" />'),
        "default index.html missing default canonical link"
      );

      const defaultSiteCfg = (await httpGet(defaultPort, "/site-config.js")).body.toString("utf8");
      assert.ok(defaultSiteCfg.includes("https://github.com/p5hgryktp4/rekart-arena"));
      assert.ok(defaultSiteCfg.includes("https://arena.rekart.racing"));
      assert.ok(defaultSiteCfg.includes("https://discord.gg/drfAbpUkv2"));

      const servedPools = JSON.parse((await httpGet(defaultPort, "/track-pools.json")).body.toString("utf8"));
      assert.equal(servedPools.allNormalRaceTracks.count, 141);
      assert.equal(servedPools.hardRandomPool.count, 19);
      assert.equal(servedPools.clientSupport.highestVerifiedReleaseDate, "2026-11-26");

      const servedWeekly = JSON.parse((await httpGet(defaultPort, "/weekly-tracks.json")).body.toString("utf8"));
      assert.equal(servedWeekly.tracksPerWeek, 3);
      assert.equal(servedWeekly.currentWeek.tracks.length, 3);

      const blockedPaths = [
        "/replay-theater.js",
        "/vendor/ksv-codec.js",
        "/vendor/catalog-metadata.js",
        "/engine/catalog-metadata.js",
        "/samples/demo-showcase.ksv",
        "/serve-portal.mjs",
        "/test-portal.mjs",
        "/wrangler.toml",
      ];
      for (const urlPath of blockedPaths) {
        const res = await httpGet(defaultPort, urlPath);
        assert.equal(res.status, 404, `GET ${urlPath} expected 404, got ${res.status}`);
      }

      const trav = await httpGet(defaultPort, "/../../README.md");
      assert.ok(trav.status === 403 || trav.status === 404, `traversal expected 403/404, got ${trav.status}`);
      const encodedTrav = await httpGet(defaultPort, "/..%2f..%2fREADME.md");
      assert.equal(encodedTrav.status, 403, `encoded .. traversal expected 403, got ${encodedTrav.status}`);
    } finally {
      await new Promise((resolve) => defaultServer.close(resolve));
    }

    // 6b. Custom env-injected HTTP server
    const customGithub = "https://github.com/custom-user/rekart-custom";
    const customSite = "https://custom.rekart.racing";
    const customDiscord = "https://discord.gg/customServer";
    const customTurnstileKey = "0x4AAAAAAA_env_turnstile_key";
    const customServer = createPortalServer({
      env: {
        REKART_ARENA_GITHUB_URL: `${customGithub}/`,
        REKART_ARENA_SITE_URL: `${customSite}/`,
        REKART_ARENA_DISCORD_URL: `${customDiscord}/`,
        REKART_ARENA_TURNSTILE_SITE_KEY: customTurnstileKey,
      },
    });
    await new Promise((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const customPort = customServer.address().port;

    try {
      const customIndex = (await httpGet(customPort, "/index.html")).body.toString("utf8");
      assert.ok(
        customIndex.includes(`<link rel="canonical" href="${customSite}/" />`),
        `custom index.html missing injected canonical link: ${customIndex}`
      );
      const customSiteCfg = (await httpGet(customPort, "/site-config.js")).body.toString("utf8");
      assert.ok(customSiteCfg.includes(customGithub), "custom /site-config.js missing custom githubUrl");
      assert.ok(customSiteCfg.includes(customSite), "custom /site-config.js missing custom siteUrl");
      assert.ok(customSiteCfg.includes(customDiscord), "custom /site-config.js missing custom discordUrl");
      assert.ok(customSiteCfg.includes(customTurnstileKey), "custom /site-config.js missing custom turnstileSiteKey");
    } finally {
      await new Promise((resolve) => customServer.close(resolve));
    }

    // 6c. Static bundle export (default + custom env + CLI flags) & strict desensitization
    const tmpDefaultOut = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-portal-v4-default-"));
    const tmpCustomOut = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-portal-v4-custom-"));
    const tmpCliOut = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-portal-v4-cli-"));
    try {
      exportStaticBundle(tmpDefaultOut, { env: {} });
      const exportedDefaultFiles = fs.readdirSync(tmpDefaultOut).sort();
      assert.deepEqual(exportedDefaultFiles, [...PORTAL_STATIC_FILES].sort());
      assert.ok(PORTAL_STATIC_FILES.includes("site-config.js"));

      exportStaticBundle(tmpCustomOut, {
        env: {
          REKART_ARENA_GITHUB_URL: customGithub,
          REKART_ARENA_SITE_URL: customSite,
        },
      });
      const exportedCustomHtml = fs.readFileSync(path.join(tmpCustomOut, "index.html"), "utf8");
      assert.ok(exportedCustomHtml.includes(`<link rel="canonical" href="${customSite}/" />`));

      // Dynamically import exported site-config.js to verify it is valid ES module with injected values
      const exportedCfgMod = await import(pathToFileURL(path.join(tmpCustomOut, "site-config.js")).href);
      assert.equal(exportedCfgMod.SITE_CONFIG.githubUrl, customGithub);
      assert.equal(exportedCfgMod.SITE_CONFIG.siteUrl, customSite);
      assert.equal(exportedCfgMod.SITE_CONFIG.issuesUrl, `${customGithub}/issues`);

      // CLI --export-static with REKART_ARENA_* env vars
      const tmpEnvCliOut = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-portal-v4-envcli-"));
      try {
        const envGithub = "https://github.com/env-org/arena-env";
        const envSite = "https://env.rekart.racing";
        const envDiscord = "https://discord.gg/envChat";
        execFileSync(
          process.execPath,
          [path.join(__dirname, "serve-portal.mjs"), "--export-static", tmpEnvCliOut],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              REKART_ARENA_GITHUB_URL: envGithub,
              REKART_ARENA_SITE_URL: envSite,
              REKART_ARENA_DISCORD_URL: envDiscord,
            },
          }
        );
        const envHtml = fs.readFileSync(path.join(tmpEnvCliOut, "index.html"), "utf8");
        const envCfg = fs.readFileSync(path.join(tmpEnvCliOut, "site-config.js"), "utf8");
        assert.ok(envHtml.includes(`<link rel="canonical" href="${envSite}/" />`));
        assert.ok(envCfg.includes(envGithub));
        assert.ok(envCfg.includes(envSite));
        assert.ok(envCfg.includes(envDiscord));
      } finally {
        fs.rmSync(tmpEnvCliOut, { recursive: true, force: true });
      }

      // CLI --export-static with --github-url, --site-url, --discord-url & --turnstile-site-key overrides
      const cliGithub = "https://github.com/cli-org/arena-cli";
      const cliSite = "https://cli.rekart.racing";
      const cliDiscord = "https://discord.gg/cliChat";
      const cliTurnstileKey = "0x4AAAAAAA_cli_turnstile_key";
      execFileSync(
        process.execPath,
        [
          path.join(__dirname, "serve-portal.mjs"),
          "--export-static",
          tmpCliOut,
          "--github-url",
          cliGithub,
          "--site-url",
          cliSite,
          "--discord-url",
          cliDiscord,
          "--turnstile-site-key",
          cliTurnstileKey,
        ],
        { encoding: "utf8" }
      );
      const cliHtml = fs.readFileSync(path.join(tmpCliOut, "index.html"), "utf8");
      const cliCfg = fs.readFileSync(path.join(tmpCliOut, "site-config.js"), "utf8");
      assert.ok(cliHtml.includes(`<link rel="canonical" href="${cliSite}/" />`));
      assert.ok(cliCfg.includes(cliGithub));
      assert.ok(cliCfg.includes(cliSite));
      assert.ok(cliCfg.includes(cliDiscord));
      assert.ok(cliCfg.includes(cliTurnstileKey));

      if (fs.existsSync(DESENSITIZE_SCRIPT)) {
        for (const scanTarget of [__dirname, tmpDefaultOut, tmpCustomOut, tmpCliOut]) {
          const out = execFileSync(
            process.execPath,
            [DESENSITIZE_SCRIPT, "--strict", "--skip-git", "--scan-all-files", "--root", scanTarget],
            { encoding: "utf8" }
          );
          assert.ok(out.includes("totalHits=0"), `desensitize check failed on ${scanTarget}: ${out}`);
        }
      }
    } finally {
      fs.rmSync(tmpDefaultOut, { recursive: true, force: true });
      fs.rmSync(tmpCustomOut, { recursive: true, force: true });
      fs.rmSync(tmpCliOut, { recursive: true, force: true });
    }
  });

  await test("7. Tri-locale i18n (zh/en/ko) auto-detects browser language and renders all 7 views", () => {
    assert.deepEqual([...SUPPORTED_LOCALES], ["zh", "en", "ko"]);

    // Browser auto-detection & precedence rules
    assert.equal(normalizeLocale("zh-CN"), "zh");
    assert.equal(normalizeLocale("zh-Hant-TW"), "zh");
    assert.equal(normalizeLocale("ko-KR"), "ko");
    assert.equal(normalizeLocale("en-US"), "en");
    assert.equal(normalizeLocale("fr-FR"), null);

    assert.equal(detectBrowserLocale({ languages: ["zh-CN", "en-US"] }), "zh");
    assert.equal(detectBrowserLocale({ languages: ["ko-KR", "en-US"] }), "ko");
    assert.equal(detectBrowserLocale({ languages: ["en-GB", "zh-CN"] }), "en");
    assert.equal(detectBrowserLocale({ languages: ["ja-JP", "ko-KR"] }), "ko");
    assert.equal(detectBrowserLocale({ languages: ["de-DE", "fr-FR"] }), "en");
    assert.equal(detectBrowserLocale({ language: "ko" }), "ko");
    assert.equal(detectBrowserLocale({}), "zh");
    assert.equal(detectBrowserLocale({ storedLocale: "ko", languages: ["en-US"] }), "ko");
    assert.equal(detectBrowserLocale({ queryLang: "en", storedLocale: "ko", languages: ["zh-CN"] }), "en");

    // Language switcher MUST live inside <footer> (not inside <header>)
    const indexHtml = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    const headerEnd = indexHtml.indexOf("</header>");
    const footerStart = indexHtml.indexOf("<footer");
    const switcherIdx = indexHtml.indexOf('id="langSwitcher"');
    assert.ok(headerEnd > 0 && footerStart > headerEnd && switcherIdx > footerStart, "langSwitcher must be inside <footer>");
    assert.equal(indexHtml.includes("footerNotice"), false, "footer must not contain official-client notice link");
    assert.equal(indexHtml.includes("popkart.tiancity.com"), false, "index.html footer must not link to official game homepage");
    assert.ok(indexHtml.includes('data-locale="zh"'));
    assert.ok(indexHtml.includes('data-locale="en"'));
    assert.ok(indexHtml.includes('data-locale="ko"'));

    // Fixed UTC+8 date formatting must stay invariant regardless of host/browser timezone
    assert.equal(
      formatUtc8DateRange(
        Date.parse(SEASON_SCHEDULE_TIMELINE.phase0.startAt),
        Date.parse(SEASON_SCHEDULE_TIMELINE.phase0.endAt)
      ),
      "12/11 – 12/21"
    );
    // 2026-12-09T17:30:00Z is 2026-12-10 01:30 in UTC+8 (cross-midnight boundary check)
    assert.equal(formatUtc8IsoDate("2026-12-09T17:30:00.000Z"), "2026-12-10");
    assert.equal(formatUtc8IsoDate("2026-12-09T15:59:59.000Z"), "2026-12-09");

    // Client-clock schedule calculation across Stage 0 and permanent ongoing Stage 1
    assert.equal(formatUtc8MonthDay(Date.parse(SEASON_SCHEDULE_TIMELINE.phase1.startAt)), "12/21");
    const stage0Snap = computeScheduleSnapshot(SEASON_PHASES, Date.parse("2026-12-11T15:00:00+08:00"), SEASON_SCHEDULE_TIMELINE);
    assert.equal(stage0Snap.activePhase.id, "phase0");
    assert.deepEqual(stage0Snap.activePhase.remaining, { totalHours: 225, days: 9, hours: 9 });
    assert.equal(stage0Snap.phases[1].state, "upcoming");
    assert.equal(stage0Snap.phases[1].ongoing, true);
    assert.deepEqual(stage0Snap.phases[1].remaining, { totalHours: 225, days: 9, hours: 9 });

    const stage1Snap = computeScheduleSnapshot(SEASON_PHASES, Date.parse("2026-12-22T06:00:00+08:00"), SEASON_SCHEDULE_TIMELINE);
    assert.equal(stage1Snap.activePhase.id, "phase1");
    assert.equal(stage1Snap.activePhase.ongoing, true);
    assert.equal(stage1Snap.phases[0].state, "ended");
    assert.equal(stage1Snap.allEnded, false);

    // Ongoing season remains active far into the future (no end date)
    const farFutureSnap = computeScheduleSnapshot(SEASON_PHASES, Date.parse("2027-06-15T12:00:00+08:00"), SEASON_SCHEDULE_TIMELINE);
    assert.equal(farFutureSnap.allEnded, false);
    assert.equal(farFutureSnap.activePhase.id, "phase1");
    assert.equal(farFutureSnap.activePhase.ongoing, true);

    const cfg = resolveSiteConfig({});
    const fixedNowMs = Date.parse("2026-12-11T15:00:00+08:00");
    const trackPools = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "byoa", "track-pools.json"), "utf8")
    );
    const weeklyTracks = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "registry", "weekly-tracks.json"), "utf8")
    );
    // Every locale renders all 7 views with distinct localized headings, hour-accurate countdowns, 6 tiers, 141 catalog & 2026-11-26 callout
    for (const [locale, expectedByRoute] of [
      [
        "en",
        {
          overview: ["ReKart Arena AI Racing Open", "Start Training", "Get Started in 10 Minutes", "homeShowcaseVideo", "homeShowcaseCaption", "All drivers in this video are AI", "Live 8-AI Race", "Discuss and share feedback in", "GitHub Discussions", "How Does AI Drive Like a Human?", "Same Keyboard", "Join Discord", "https://discord.gg/drfAbpUkv2", "Season Schedule", "Ongoing Open Season", "9d 9h left", "Starts in 9d 9h", "scheduleInvitationalStrip", "Celebrity Invitational", "tentatively capped at 1 key press per 32 ms for AI—feedback welcome"],
          leaderboard: ["Leaderboards &amp; Team Signup", "3 Time Trials · 2 8-Car Battles", "5 Boards", "Stage 0 warmup Time Trials accept anonymous submissions", "cleared when Stage 1 begins", "preAuthDivisionGroup", "Model Division", "Human Division", "permanently wipe models anytime", "tasRuleNote", "How TAS Is Tagged", "+0.45 m lateral, +2.5° yaw", "leaderboardSubmitGuide", "How to Submit Scores? Let Your Local AI Assistant Handle It", "Register Your Team", "Send 6-Digit Code", "Sign in with GitHub (Optional) →", "Show Boards", "Challenger", "Hard 19", "All 141", "Full rules &amp; tiers →", "Neither your email address nor your GitHub username is EVER stored or displayed on the website", "leaderboardKsvFootnote", "<code>.ksvx</code>", "<code>.ksv</code>"],
          replays: ["Match Replays", "Under Construction", "replaysKsvxWorkbench", "Export Sample .ksvx", 'class="ksvx-links"', "ksvx/v1.0", "arbitrary-frequency", "KSVX-SPEC.md", "replaysOriginalGameNotice", ".ksv", 'href="https://popkart.tiancity.com/"', 'rel="noopener noreferrer nofollow"', "China mainland", "Non-Affiliation Notice"],
          rules: ["Rules &amp; Track Pools", "When · 2-Stage Ongoing Schedule + Monthly Snapshots", "rulesStarInvitationalCard", "Celebrity Invitational", "60Hz observation cap", "tentatively capped at 1 key press per 32 ms", "What · 2 Formats Across 5 Permanent Events", "Tracks · 3 Core Track Pools", "UTC+8", "Point Cost (100 pts/team/day)", "1 pt / run", "20 pts / run", "5 pts / submit", "32-Slot Battle Pool", "Hard Speed Random (19 Tracks)", "Village Expressway", "Showing 141 / 141 speed tracks", "with both .ksvx and .ksv downloads", "rulesComplianceSection", "Copyright &amp; Compliance Boundaries"],
          quickstart: ["Start Training", "2026-11-26", "Official Client", "One-Click Prompt for Your Local AI Assistant", "Standard upload (unencrypted, scored immediately)", "Hardware-encrypted upload", "do not choose a default for me", "submissionContractSection", "What Do You Actually Submit?", "quickstartSubmitGuide", "How to Submit Scores? Hand It to Your Local AI Assistant", "sampler.mjs", "model.onnx", "manifest.json", "workbenchPreviewSection", "Training Control Panel", "3D Replay Studio", "discordTechniquesSection", "Master Drifting", "join the discussion to exchange ideas", "https://discord.gg/drfAbpUkv2", "minimal_state", "High-Speed Headless Core", "Already Have a KartSim Model?"],
          security: ["Model Security", "Nobody—Not Even Organizers—Can Repurpose Your Model", "20:00 UTC+8", "How to Verify Even Organizers Cannot Misuse Your Model in 3 Steps", "Daily 24-Hour Batches + Encrypted Retention: Ongoing 32-Slot Battles Without Misuse Risk", ".ksvx / .ksv"],
          engine: ["Physics Engine", "engineRekartSection", "ReKart High-Speed Training Engine", "High-Speed Compiled Headless Core", "~2,702×", "~20,812×", "engineKsvxVerifySection", "How to Compare Physics Engines", ".ksvx", "Full command usage and parameter reference", "Already Have a KartSim Model?"],
        },
      ],
      [
        "ko",
        {
          overview: ["ReKart Arena AI 레이싱 오픈 대회", "훈련 시작", "10분 만에 시작하기", "homeShowcaseVideo", "homeShowcaseCaption", "영상 속 모든 레이서는 AI이며", "8 AI 실기 동시 주행", "GitHub 토론 게시판", "의견을 나누고 제안을 남겨주세요.", "AI는 어떻게 사람처럼 운전할까요?", "동일한 키보드", "Discord 참여", "https://discord.gg/drfAbpUkv2", "대회 일정", "상시 오픈 시즌", "9일 9시간 남음", "9일 9시간 후 시작", "scheduleInvitationalStrip", "스타 인비테이셔널", "잠정적으로 최소 32 ms 간격으로 1회 키 입력 가능"],
          leaderboard: ["순위표 및 팀 참가 신청", "타임어택 3종 · 8인 대결 2종", "5개 순위표", "토론 기간 워밍업 타임어택은 익명으로 제출할 수 있으며", "단계 1 시작 시 기록이 초기화됩니다", "preAuthDivisionGroup", "모델 부문", "인간 부문", "영구 파기할 수 있습니다", "tasRuleNote", "TAS 판정 기준", "우측 0.45m 이동, 2.5° 회전", "leaderboardSubmitGuide", "로컬 AI 도우미에게 맡기세요", "지금 참가 신청하기", "6자리 인증 코드 보내기", "GitHub으로 로그인 (선택) →", "순위표 펼치기", "챌린저", "어려움 19", "전체 141", "전체 규정 · 티어 보기 →", "저장되거나 웹사이트에 공개되지 않으며", "leaderboardKsvFootnote", "<code>.ksvx</code>", "<code>.ksv</code>"],
          replays: ["경기 리플레이", "준비 중입니다", "replaysKsvxWorkbench", "샘플 .ksvx 내보내기", 'class="ksvx-links"', "ksvx/v1.0", "임의 샘플링 주파수", "KSVX-SPEC.md", "replaysOriginalGameNotice", ".ksv", 'href="https://popkart.tiancity.com/"', 'rel="noopener noreferrer nofollow"', "중국 본토", "비공식 면책 안내"],
          rules: ["규정 및 트랙 풀", "언제 · 2단계 상시 일정 + 월간 확정", "rulesStarInvitationalCard", "스타 인비테이셔널", "60Hz 관측", "32 ms", "무엇을 · 2개 방식 5개 상시 종목", "어떤 트랙 · 3대 핵심 트랙 풀", "UTC+8", "포인트 소모 (팀당 1일 100포인트 제한)", "1포인트 / 회", "20포인트 / 회", "5포인트 / 회", "32강 활성 풀", "어려움 랜덤 (19개 트랙)", "빌리지 고가의 질주", "141 / 141개 스피드 트랙 표시 중", ".ksvx 및 .ksv 다운로드 동시 제공", "rulesComplianceSection", "저작권 및 컴플라이언스 경계"],
          quickstart: ["훈련 시작", "2026-11-26", "공식 클라이언트", "로컬 AI 도우미용 원클릭 프롬프트", "표준 제출(암호화 없음, 즉시 채점)", "하드웨어 암호화 제출", "임의로 기본값을 선택하지 마세요", "submissionContractSection", "무엇을 제출하나요?", "quickstartSubmitGuide", "로컬 AI 도우미에게 바로 맡기세요", "sampler.mjs", "model.onnx", "manifest.json", "workbenchPreviewSection", "훈련 제어판", "3D 리플레이 스튜디오", "discordTechniquesSection", "드리프트", "커뮤니티 토론에서 함께 나누고 배워 보세요", "https://discord.gg/drfAbpUkv2", "minimal_state", "고속 컴파일형 헤드리스 코어", "기존 KartSim 모델이 있나요?"],
          security: ["모델 보안", "주최측을 포함한 누구도 모델을 전용할 수 없습니다", "20:00 UTC+8", "주최측도 전용할 수 없음을 참가자가 직접 3단계로 검증하는 방법", "24시간 배치 + 암호문 장기 보관: 상시 32강 대결에도 무단 전용 원천 차단", ".ksvx / .ksv"],
          engine: ["물리 엔진", "engineRekartSection", "ReKart 초고속 훈련 엔진", "고속 컴파일형 헤드리스 훈련 코어", "~2,702×", "~20,812×", "engineKsvxVerifySection", "물리 엔진 비교 방법", ".ksvx", "전체 명령 사용법과 옵션 설명", "기존 KartSim 모델이 있나요?"],
        },
      ],
    ]) {
      const bundle = getLocaleBundle(locale);
      assert.equal(bundle.routes.length, 7);
      assert.equal(bundle.rules.classicTracks.length, 12);
      assert.equal(bundle.rules.hardTracks.length, 19);
      assert.equal(bundle.tiers.length, 6);
      for (const [routeId, tokens] of Object.entries(expectedByRoute)) {
        const html = renderViewHtml(routeId, {
          locale,
          nowMs: fixedNowMs,
          siteConfig: cfg,
          registeredTeams: [],
          trackPools,
          weeklyTracks,
        });
        for (const tok of tokens) {
          assert.ok(html.includes(tok), `[${locale}/${routeId}] missing expected text: ${tok}`);
        }
        if (routeId !== "replays") {
          assert.equal(
            html.includes("popkart.tiancity.com"),
            false,
            `[${locale}/${routeId}] official game URL must appear only on #/replays`
          );
        }
      }
    }
  });

  await test("8. P0/P1/P2 audit regressions: 3-stage state machine, schedule grammar, gauntlet math, a11y, parity & dead code", () => {
    const cfg = resolveSiteConfig({});
    const trackPools = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "byoa", "track-pools.json"), "utf8")
    );
    const weeklyTracks = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "registry", "weekly-tracks.json"), "utf8")
    );
    const beforeAll9h = Date.parse("2026-12-10T15:00:00+08:00");
    const beforeAllLt1h = Date.parse("2026-12-10T23:30:00+08:00");
    const phase0Ms = Date.parse("2026-12-11T15:00:00+08:00");
    const phase1Ms = Date.parse("2026-12-22T10:00:00+08:00");

    // P0.1: overview beforeAll / phase0 / phase1 countdown & phase0-embedded community links across zh/en/ko
    for (const [locale, exp9h, expLt1h, expCommunity] of [
      ["zh", "9 小时后开始", "即将开始", "欢迎前往 "],
      ["en", "Starts in 9h", "Starting soon", "Discuss and share feedback in "],
      ["ko", "9시간 후 시작", "곧 시작", "에서 의견을 나누고 제안을 남겨주세요."],
    ]) {
      const ov9 = renderViewHtml("overview", { locale, nowMs: beforeAll9h, siteConfig: cfg });
      const ovLt = renderViewHtml("overview", { locale, nowMs: beforeAllLt1h, siteConfig: cfg });
      const ovP0 = renderViewHtml("overview", { locale, nowMs: phase0Ms, siteConfig: cfg });
      const ovP1 = renderViewHtml("overview", { locale, nowMs: phase1Ms, siteConfig: cfg });
      assert.ok(ov9.includes(exp9h), `[${locale}] beforeAll 9h mismatch`);
      assert.ok(ovLt.includes(expLt1h), `[${locale}] beforeAll <1h mismatch`);
      for (const [stageName, html] of [["beforeAll", ov9], ["phase0", ovP0], ["phase1", ovP1]]) {
        const p0Match = html.match(/<div[^>]*data-phase-id="phase0"[\s\S]*?<div[^>]*data-phase-id="phase1"/);
        assert.ok(p0Match && p0Match[0].includes(expCommunity), `[${locale}/${stageName}] phase0 block missing community sentence`);
        assert.equal(html.includes("scheduleLiveSummary"), false, `[${locale}/${stageName}] overview must not render scheduleLiveSummary`);
        assert.equal(html.includes("schedule-rule-note"), false, `[${locale}/${stageName}] overview must not render schedule-rule-note`);
        assert.equal(html.includes("video-showcase-tag"), false, `[${locale}/${stageName}] overview must not render video-showcase-tag`);
      }
      assert.equal(ov9.includes("Village Expressway · 8-Car Battle"), false, `[${locale}] must not render removed English raceTag`);
      assert.equal(ov9.includes("빌리지 고가의 질주 · 8인 대결"), false, `[${locale}] must not render removed Korean raceTag`);
      assert.equal(ov9.includes("小时后开始（"), false, `[${locale}] must never duplicate 后开始`);
      assert.equal(ovLt.includes("还有 即将开始"), false, `[${locale}] must never render 还有 即将开始`);
      assert.equal(ov9.includes("Stage 0 Starts in"), false, `[${locale}] must never capitalize mid-sentence Starts`);
    }

    // P0.2: leaderboard 3-state machine (beforeAll / phase0 / phase1) across all 8 boards & 3 locales
    for (const [locale, expectBeforeAllBadge, expectWarmupBadge, expectLiveBadge, expectWaitBadge, expectLiveEmptyTitle] of [
      ["zh", "阶段 0 即将开启 · 赛前预览", "讨论期热身打榜中 · 仅显示匿名排名", "常驻打榜中 · 月度定榜", "阶段 1 正式开赛后开启", "常驻赛季开放报名中 · 暂未有公开报名记录"],
      ["en", "Stage 0 Opening Soon · Preview", "Stage 0 Warmup Open · Rank Only", "Live · Monthly Snapshots", "Opens at Stage 1 launch", "Ongoing Season Open · No Public Entrants Yet"],
      ["ko", "단계 0 개막 예정 · 사전 미리보기", "토론 기간 워밍업 진행 중 · 익명 순위만 공개", "상시 운영 중 · 월간 확정", "단계 1 정식 개막 후 오픈", "상시 시즌 참가 접수 중 · 등록된 참가자가 아직 없습니다"],
    ]) {
      // beforeAll: TT shows upcoming preview, NEVER claims Stage 0 warmup is already open
      const lbPre = renderViewHtml("leaderboard", { locale, nowMs: beforeAll9h, trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(lbPre.includes(expectBeforeAllBadge), `[${locale}] beforeAll TT badge missing`);
      assert.equal(lbPre.includes(expectWarmupBadge), false, `[${locale}] beforeAll must not claim Stage 0 warmup is open`);

      // phase0: TT shows warmup, Battle shows waitingPrefix
      const lbP0Tt = renderViewHtml("leaderboard", { locale, nowMs: phase0Ms, activeBoardId: "tt_single", trackPools, weeklyTracks, siteConfig: cfg });
      const lbP0Bat = renderViewHtml("leaderboard", { locale, nowMs: phase0Ms, activeBoardId: "battle_single", trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(lbP0Tt.includes(expectWarmupBadge), `[${locale}] phase0 TT badge missing`);
      assert.ok(lbP0Bat.includes(expectWaitBadge), `[${locale}] phase0 Battle badge missing`);

      // phase1: ALL 5 visible boards show live badge (NEVER waitingPrefix!) + Stage 1 empty teams title
      for (const boardId of [
        "tt_single",
        "tt_hard_19",
        "tt_all_141",
        "battle_single",
        "battle_hard_19",
      ]) {
        const lbP1 = renderViewHtml("leaderboard", { locale, nowMs: phase1Ms, activeBoardId: boardId, trackPools, weeklyTracks, siteConfig: cfg });
        assert.ok(lbP1.includes(expectLiveBadge), `[${locale}/${boardId}] phase1 live badge missing`);
        assert.ok(lbP1.includes('lb-stage-badge is-live'), `[${locale}/${boardId}] phase1 is-live badge class missing`);
        assert.equal(lbP1.includes(expectWaitBadge), false, `[${locale}/${boardId}] phase1 must never show waitingPrefix`);
        assert.ok(lbP1.includes(expectLiveEmptyTitle), `[${locale}/${boardId}] phase1 empty teams title missing`);
      }

      // Explicit competitionStarted override still works
      const lbOverride = renderViewHtml("leaderboard", {
        locale,
        nowMs: beforeAll9h,
        competitionStarted: true,
        activeBoardId: "battle_hard_19",
        siteConfig: cfg,
      });
      assert.ok(lbOverride.includes(expectLiveBadge), `[${locale}] explicit competitionStarted=true override failed`);
    }

    // P0.6 + P0.7 + P1 + P2 on #/rules across locales
    for (const locale of SUPPORTED_LOCALES) {
      const rulesP0 = renderViewHtml("rules", { locale, nowMs: phase0Ms, trackPools, weeklyTracks, siteConfig: cfg });
      const rulesP1 = renderViewHtml("rules", { locale, nowMs: phase1Ms, trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(rulesP0.includes("8−K"), `[${locale}] rules gauntlet missing exact 8−K arithmetic`);
      assert.ok(rulesP0.includes("13–16"), `[${locale}] rules gauntlet missing exact 13–16 range`);
      assert.equal(rulesP0.includes('id="classicTracksCatalogNote"'), false, `[${locale}] hidden classic 12 note must stay hidden`);
      assert.equal(rulesP0.includes('id="rulesWeeklySpotlight"'), false, `[${locale}] hidden weekly spotlight must stay hidden`);
      assert.equal((rulesP0.match(/data-event-id="/g) || []).length, 5, `[${locale}] rules must render 5 visible events`);
      assert.equal((rulesP0.match(/data-pool-id="/g) || []).length, 3, `[${locale}] rules must render 3 visible track pools`);
      const rulesReenabled = renderViewHtml("rules", { locale, nowMs: phase0Ms, trackPools, weeklyTracks, hiddenBoardIds: new Set(), siteConfig: cfg });
      assert.ok(rulesReenabled.includes(`href="${cfg.repoBlob("arena/registry/weekly-tracks.json")}"`), `[${locale}] re-enabled rules missing weekly-tracks.json`);
      assert.ok(rulesReenabled.includes('id="classicTracksCatalogNote"'), `[${locale}] re-enabled rules missing classic 12 vs 141 note`);
      assert.ok(rulesReenabled.includes("desert_I02") && rulesReenabled.includes("ice_I01") && rulesReenabled.includes("village_I02"));
      assert.equal(rulesP0.includes("16 进 8") || rulesP0.includes("16-to-8") || rulesP0.includes("16강→8강"), false);
      assert.equal((rulesP0.match(/class="card core-rule-card"/g) || []).length, 4, `[${locale}] coreRules must have 4 deduplicated cards`);
      assert.ok(rulesP0.includes('id="catalogSearchInput"') && rulesP0.includes('aria-label="'), `[${locale}] catalogSearchInput missing aria-label`);
      if (locale === "zh") {
        assert.equal(rulesP1.includes("剩余时间自动延至至少 3 天"), false, "phase1 rules must hide Stage 0 extension notice");
        assert.ok(rulesP0.includes("每日 20:00 (UTC+8) 按 8 车分桌连打 4 轮（满 32 席时 4 桌同步）"));
      }
      if (locale !== "en") {
        assert.equal(rulesP0.includes('aria-label="difficulty '), false, `[${locale}] difficulty aria-label must be localized`);
      }
    }

    // P1 + P2: quickstart clean template 2 headline, engine scroll target & trimmed banner, replays localized mode & dynamic notices
    const qsZh = renderViewHtml("quickstart", { locale: "zh", siteConfig: cfg });
    assert.equal(/<h3>[^<]*02_bc_colab/.test(qsZh), false, "template 2 heading must not expose raw 02_bc_colab directory name");
    assert.ok(qsZh.includes(`href="${cfg.repoTree("arena/starter-kit/02_bc_colab")}"`), "template 2 must still link real 02_bc_colab path");

    const engZh = renderViewHtml("engine", { locale: "zh", siteConfig: cfg });
    assert.ok(engZh.includes('href="#/replays" data-scroll-target="replaysKsvxWorkbench"'), "engine sample link must scroll to replaysKsvxWorkbench");
    const engDocBanner = engZh.match(/<div class="doc-banner">[\s\S]*?<\/div>/);
    assert.ok(engDocBanner && engDocBanner[0].includes("arena/verify-physics/README.md"));
    assert.equal(engDocBanner[0].includes("KSVX-SPEC.md"), false, "engine bottom doc-banner must not duplicate KSVX-SPEC.md");

    for (const [locale, expectedMode, expectedStatus, expectedAuth] of [
      ["zh", "计时赛", "已加载并导出零版权示例 sample-demo.ksvx", "报名成功！"],
      ["en", "Time Trial", "Loaded and downloaded zero-IP sample-demo.ksvx", "Registered!"],
      ["ko", "타임어택", "저작권 요소 없는 sample-demo.ksvx를 로드하고 다운로드했습니다", "등록 완료!"],
    ]) {
      const rp = renderViewHtml("replays", {
        locale,
        siteConfig: cfg,
        ksvxStatus: { kind: "ok", key: "sampleLoaded" },
        loadedKsvx: {
          summary: {
            schema: "ksvx/v1.0",
            trackId: "village_R01",
            engineId: "rekart",
            mode: "tt",
            timingMode: "fixed",
            stepDtMs: 16,
            sampleRateHz: 62.5,
            durationMs: 12000,
            carCount: 1,
            cars: [{ label: "demo", kartId: "demo_kart", frameCount: 750, maxSpeedKmh: 240, hasInputs: true, nonZeroMaskFrames: 600, finished: true, finishMs: 12000 }],
          },
        },
      });
      assert.ok(rp.includes(`<strong>${expectedMode}</strong>`), `[${locale}] replays mode must be localized`);
      assert.ok(rp.includes(expectedStatus), `[${locale}] ksvxStatus key must translate on locale switch`);

      const lb = renderViewHtml("leaderboard", {
        locale,
        nowMs: phase0Ms,
        oauthSession: "sess",
        issuedToken: { team: "t1", apiToken: "tok" },
        authNotice: { kind: "ok", key: "registerSuccessMsg" },
        siteConfig: cfg,
      });
      assert.ok(lb.includes(expectedAuth), `[${locale}] authNotice key must translate on locale switch`);
      assert.ok(lb.includes('class="token-shell-tabs" role="tablist" aria-label='), `[${locale}] token-shell-tabs missing aria-label`);
      assert.equal((lb.match(/role="tab" class="token-shell-tab/g) || []).length, 3, `[${locale}] token-shell-tab missing role=tab`);
    }

    // P2: Weekly 3 includes 6 tiers across all locales
    for (const [locale, tierTok] of [["zh", "6 档段位"], ["en", "6 Tiers"], ["ko", "6단계 티어"]]) {
      const w3 = getLocaleBundle(locale).timeTrialBoards.find((b) => b.id === "tt_weekly_3");
      assert.ok(w3 && w3.scope.includes(tierTok), `[${locale}] tt_weekly_3 scope missing ${tierTok}`);
    }

    // P2: Inline SVG favicon & dead code removal guards
    const indexSrc = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    const appSrc = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
    const cssSrc = fs.readFileSync(path.join(__dirname, "styles.css"), "utf8");
    assert.ok(indexSrc.includes('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,'), "index.html missing inline SVG favicon");
    assert.equal(appSrc.includes("is-pulsing"), false, "dead .is-pulsing RAF toggle must be removed");
    assert.equal(appSrc.includes("data-engine"), false, "dead [data-engine] handler must be removed");
    assert.equal(appSrc.includes("video-showcase-tag"), false, "removed video-showcase-tag must be absent from app.js");
    assert.equal(appSrc.includes("scheduleLiveSummary"), false, "removed scheduleLiveSummary must be absent from app.js");
    assert.ok(
      appSrc.includes("renderScheduleSection(state, SITE_CONFIG, t, { embedded: true })"),
      "rerenderSchedule must preserve { embedded: true } on overview"
    );
    for (const deadCss of [".speed-chart", ".is-kartsim", ".engine-note", ".engine-card", ".card-actions", ".col-kartsim", ".col-rekart", ".callout-card-stacked", ".video-showcase-tag", ".video-showcase-title-group", ".home-featured-grid .schedule-rule-note"]) {
      assert.equal(cssSrc.includes(deadCss), false, `styles.css must remove dead selector ${deadCss}`);
    }
    // P2.7: en buildAiPrompt no backticks around (white-box) & meta.description parity
    const zhPrompt = getLocaleBundle("zh").quickstart.buildAiPrompt(cfg);
    const enPrompt = getLocaleBundle("en").quickstart.buildAiPrompt(cfg);
    const koPrompt = getLocaleBundle("ko").quickstart.buildAiPrompt(cfg);
    assert.equal(enPrompt.includes("`(white-box)`"), false, "en buildAiPrompt must not wrap (white-box) in backticks");
    assert.ok(zhPrompt.includes("阶段 0 热身期仅开放标准提交") && zhPrompt.includes("待阶段 1 开放"), "zh prompt must clarify Stage 0 standard-only channel");
    assert.ok(enPrompt.includes("Stage 0 warmup accepts Standard uploads only") && enPrompt.includes("opens in Stage 1"), "en prompt must clarify Stage 0 standard-only channel");
    assert.ok(koPrompt.includes("단계 0 워밍업 기간에는 표준 제출만 열려 있으며") && koPrompt.includes("단계 1에 개방됩니다"), "ko prompt must clarify Stage 0 standard-only channel");
    assert.ok(enPrompt.includes("initialize my own starter sampler") && enPrompt.includes("Village Expressway `village_R01`") && enPrompt.includes("do not proactively push me onto multiple tracks") && enPrompt.includes("--track village_R01") && enPrompt.includes("actionable improvement suggestions"));
    assert.ok(koPrompt.includes("나만의 초기 샘플러") && koPrompt.includes("빌리지 고가의 질주 `village_R01`") && koPrompt.includes("여러 트랙 주행을 먼저 권하지") && koPrompt.includes("--track village_R01") && koPrompt.includes("개선 제안"));
    assert.ok(getLocaleBundle("en").meta.description.includes("8-Car Battles"));
    assert.ok(getLocaleBundle("ko").meta.description.includes("8인 대결"));
    assert.ok(getLocaleBundle("zh").rules.coreRules[0].body.includes("随时自由选择参加哪些项目") && getLocaleBundle("zh").rules.coreRules[0].body.includes("自由选择不同模型和车型") && getLocaleBundle("zh").rules.coreRules[0].body.includes("分轨保留"));
    assert.ok(getLocaleBundle("en").rules.coreRules[0].body.includes("freely pick which events to enter anytime") && getLocaleBundle("en").rules.coreRules[0].body.includes("freely choose different models and karts") && getLocaleBundle("en").rules.coreRules[0].body.includes("reused across boards"));
    assert.ok(getLocaleBundle("ko").rules.coreRules[0].body.includes("원하는 종목만 자유롭게 골라 출전") && getLocaleBundle("ko").rules.coreRules[0].body.includes("서로 다른 모델과 카트를 자유롭게 선택") && getLocaleBundle("ko").rules.coreRules[0].body.includes("분리 보관"));

    // Recursive tri-locale key/type/array-length parity check
    const zhBundle = getLocaleBundle("zh");
    const enBundle = getLocaleBundle("en");
    const koBundle = getLocaleBundle("ko");
    function assertParity(a, b, loc, p = "") {
      assert.equal(typeof a, typeof b, `${loc} ${p} type mismatch`);
      if (Array.isArray(a) || Array.isArray(b)) {
        assert.ok(Array.isArray(a) && Array.isArray(b), `${loc} ${p} array mismatch`);
        assert.equal(a.length, b.length, `${loc} ${p} length mismatch`);
        for (let i = 0; i < a.length; i += 1) assertParity(a[i], b[i], loc, `${p}[${i}]`);
        return;
      }
      if (a && typeof a === "object") {
        assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), `${loc} ${p} keys mismatch`);
        for (const k of Object.keys(a)) assertParity(a[k], b[k], loc, p ? `${p}.${k}` : k);
      }
    }
    assertParity(zhBundle, enBundle, "en");
    assertParity(zhBundle, koBundle, "ko");

    // Live leaderboard row rendering: Stage 0 hides exact times while Stage 1 renders mm:ss.mmm
    const lbStage0Rows = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: Date.parse("2026-12-12T12:00:00+08:00"),
      leaderboardExpanded: true,
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-zero", tasTag: "AI" },
        { rank: 2, tier: "diamond", team: "drift-tensor", tasTag: "TAS" },
      ],
      siteConfig: cfg,
    });
    assert.ok(lbStage0Rows.includes("apex-zero") && lbStage0Rows.includes("#1") && lbStage0Rows.includes("热身隐藏"));
    assert.ok(lbStage0Rows.includes("drift-tensor") && lbStage0Rows.includes("is-tas"));
    assert.equal(lbStage0Rows.includes("leaderboardEmptyState"), false);

    const lbStage1Rows = renderViewHtml("leaderboard", {
      locale: "en",
      nowMs: Date.parse("2026-12-25T12:00:00+08:00"),
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-zero", finishTimeMs: 92450, tasTag: "AI" },
        { rank: null, tier: "diamond", team: "drift-tensor", finishTimeMs: null, tasTag: "AI" },
      ],
      siteConfig: cfg,
    });
    assert.ok(lbStage1Rows.includes("1:32.450") && lbStage1Rows.includes("Challenger"));
    assert.ok(lbStage1Rows.includes("#2") && lbStage1Rows.includes("—"), "Stage 1 missing time must render '—' and sanitize rank");
    assert.equal(lbStage1Rows.includes("#0"), false);
    assert.equal(lbStage1Rows.includes("Hidden"), false, "Stage 1 missing time must not render warmup Hidden badge");

    // Seeded ice-breaker teams in arena/registry/teams.json keep only the 2 approved mixed-style slugs
    const seededDoc = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "registry", "teams.json"), "utf8")
    );
    assert.deepEqual(
      seededDoc.teams.map((t) => t.teamSlug),
      ["veloce_rl", "ZeroBrake99"]
    );
    assert.equal(
      seededDoc.teams.every((t) => String(t.teamSlug).includes("-")),
      false,
      "seeded ice-breaker teams must not all use hyphen-separated slugs"
    );
  });

  await test("9. Media Range RFC 9110 parsing, symlink containment & strict videoWatchUrl sanitization", async () => {
    // Unit assertions for RFC 9110 §14.1.2 single byte ranges
    assert.deepEqual(parseSingleByteRange("", 1000), { kind: "none" });
    assert.deepEqual(parseSingleByteRange("bytes=-", 1000), { kind: "none" });
    assert.deepEqual(parseSingleByteRange("  bytes=-100  ", 1000), { kind: "range", start: 900, end: 999 });
    assert.deepEqual(parseSingleByteRange("bytes=-800", 1000), { kind: "range", start: 200, end: 999 });
    assert.deepEqual(parseSingleByteRange("bytes=-5000", 1000), { kind: "range", start: 0, end: 999 });
    assert.deepEqual(parseSingleByteRange("bytes=-0", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseSingleByteRange("bytes=0-9", 1000), { kind: "range", start: 0, end: 9 });
    assert.deepEqual(parseSingleByteRange("bytes=900-", 1000), { kind: "range", start: 900, end: 999 });
    assert.deepEqual(parseSingleByteRange("bytes=1000-", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseSingleByteRange("bytes=50-10", 1000), { kind: "unsatisfiable" });

    // Live HTTP test for /media/arena-highlight.mp4 suffix range + symlink rejection
    const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-media-range-"));
    const tmpOutside = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-media-outside-"));
    const payload = Buffer.alloc(1000);
    for (let i = 0; i < 1000; i += 1) payload[i] = i % 251;
    fs.writeFileSync(path.join(tmpMedia, "arena-highlight.mp4"), payload);
    const outsideSecret = path.join(tmpOutside, "secret.jpg");
    fs.writeFileSync(outsideSecret, "SECRET");
    fs.symlinkSync(outsideSecret, path.join(tmpMedia, "arena-highlight-poster.jpg"));

    const srv = createPortalServer({ mediaDir: tmpMedia });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address();
    try {
      const reqRange = (pathname, rangeHeader) =>
        new Promise((resolve, reject) => {
          const headers = rangeHeader !== undefined ? { Range: rangeHeader } : {};
          http.get({ host: "127.0.0.1", port, path: pathname, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
          }).on("error", reject);
        });

      const r1 = await reqRange("/media/arena-highlight.mp4", "bytes=-100");
      assert.equal(r1.status, 206);
      assert.equal(r1.headers["content-range"], "bytes 900-999/1000");
      assert.equal(r1.body.length, 100);
      assert.ok(r1.body.equals(payload.subarray(900, 1000)));

      const r2 = await reqRange("/media/arena-highlight.mp4", "bytes=-800");
      assert.equal(r2.status, 206);
      assert.equal(r2.headers["content-range"], "bytes 200-999/1000");
      assert.equal(r2.body.length, 800);
      assert.ok(r2.body.equals(payload.subarray(200, 1000)));

      const r3 = await reqRange("/media/arena-highlight.mp4", "bytes=-");
      assert.equal(r3.status, 200);
      assert.equal(r3.body.length, 1000);

      const r4 = await reqRange("/media/arena-highlight.mp4", "bytes=1500-2000");
      assert.equal(r4.status, 416);

      // Symlink escaping mediaDir must be rejected with 404
      const rSym = await reqRange("/media/arena-highlight-poster.jpg");
      assert.equal(rSym.status, 404);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpMedia, { recursive: true, force: true });
      fs.rmSync(tmpOutside, { recursive: true, force: true });
    }

    // Strict videoWatchUrl validation rejects userinfo, malformed host, and control chars
    for (const badUrl of [
      "javascript:alert(1)",
      "https://user:pass@example.com/watch",
      "https://///bad",
      "https://example.com/\u0007bell",
    ]) {
      const html = renderViewHtml("overview", {
        locale: "zh",
        siteConfig: resolveSiteConfig({ REKART_ARENA_VIDEO_URL: badUrl }),
      });
      assert.equal(html.includes("video-watch-link"), false, `Must reject unsafe videoWatchUrl: ${badUrl}`);
    }
    const okHtml = renderViewHtml("overview", {
      locale: "zh",
      siteConfig: resolveSiteConfig({ REKART_ARENA_VIDEO_URL: "https://www.bilibili.com/video/BV1test" }),
    });
    assert.ok(okHtml.includes("video-watch-link") && okHtml.includes("https://www.bilibili.com/video/BV1test"));
  });

  console.log(`\nALL ${passed} PORTAL TESTS PASSED.`);
}

run().catch((err) => {
  console.error("\nPORTAL TEST FAILED:", err);
  process.exit(1);
});
