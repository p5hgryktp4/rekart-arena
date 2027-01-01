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
  matchLeaderboardFocusTarget,
  renderViewHtml,
  resolveRouteFromHash,
} from "./app.js";
import { createDrivingDemo3DRenderer } from "./driving-demo-3d.js";
import {
  detectBrowserLocale,
  getLocaleBundle,
  normalizeLocale,
  SUPPORTED_LOCALES,
} from "./i18n.js";
import {
  ARENA_PHYSICS_STEP_HZ,
  ARENA_PHYSICS_STEP_MS,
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
  MODEL_DECISION_STEP_MS,
  POPULAR_SPEED_TRACKS,
  PORTAL_ROUTES,
  RULES_EVENTS,
  SEASON_PHASES,
  SEASON_SCHEDULE_TIMELINE,
  TECH_HUB_ROUTES,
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
  DEFAULT_CLIENT_ARCHIVE_URL,
  DEFAULT_DISCORD_RECORDS_URL,
  DEFAULT_DISCORD_URL,
  DEFAULT_GITHUB_URL,
  DEFAULT_OFFICIAL_GAME_URL,
  DEFAULT_QQ_GROUP,
  DEFAULT_QQ_GROUP_URL,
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

  await test("1. Deleted replay & browser-lab files stay absent; site-config.js, driving-demo-3d.js and wrangler.toml are present", () => {
    const deletedPaths = [
      "browser-lab.js",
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
    assert.equal(fs.existsSync(path.join(__dirname, "driving-demo-3d.js")), true);
    const wranglerPath = path.join(__dirname, "wrangler.toml");
    assert.equal(fs.existsSync(wranglerPath), true);
    const wrangler = fs.readFileSync(wranglerPath, "utf8");
    assert.ok(wrangler.includes('name = "rekart-arena"'));
    assert.ok(wrangler.includes('pattern = "arena.rekart.racing"'));
    assert.ok(wrangler.includes('custom_domain = true'));
    assert.ok(wrangler.includes('compatibility_date = "2026-12-09"'));
  });

  await test("2. 5 top-level routes + 3 tech hub tabs resolve accurately and legacy/unknown routes redirect gracefully", () => {
    assert.equal(PORTAL_ROUTES.length, 5);
    assert.deepEqual(
      PORTAL_ROUTES.map((r) => r.id),
      ["overview", "leaderboard", "replays", "rules", "quickstart"],
      "top-level nav must be 5 crisp tabs with quickstart CTA last"
    );
    assert.deepEqual(
      TECH_HUB_ROUTES.map((r) => r.id),
      ["rules", "security", "engine"],
      "tech hub must house rules, security, and engine tabs"
    );
    const cases = [
      ["#/", "overview"],
      ["", "overview"],
      ["#/leaderboard", "leaderboard"],
      ["#/lab", "engine"],
      ["#/play", "engine"],
      ["#/sandbox", "engine"],
      ["#/replays", "replays"],
      ["#/rules", "rules"],
      ["#/quickstart", "quickstart"],
      ["#/guide", "quickstart"],
      ["#/tech", "rules"],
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
    assert.equal(
      DEFAULT_DISCORD_RECORDS_URL,
      "https://discord.com/channels/1580129799123370006/1581525307037450251"
    );
    assert.equal(SITE_CONFIG.discordRecordsUrl, DEFAULT_DISCORD_RECORDS_URL);
    assert.equal(
      resolveSiteConfig({ REKART_ARENA_DISCORD_RECORDS_URL: "javascript:alert(1)" }).discordRecordsUrl,
      ""
    );
    assert.equal(DEFAULT_OFFICIAL_GAME_URL, "https://popkart.tiancity.com");
    assert.equal(DEFAULT_CLIENT_ARCHIVE_URL, "https://github.com/brownsugar/popkart-client-archive");
    assert.equal(DEFAULT_TURNSTILE_SITE_KEY, "");
    assert.equal(DEFAULT_VIDEO_URL, "");
    assert.equal(DEFAULT_QQ_GROUP, "");
    assert.equal(DEFAULT_QQ_GROUP_URL, "");
    assert.equal(SITE_CONFIG.turnstileSiteKey, "");
    assert.equal(SITE_CONFIG.videoWatchUrl, "");
    assert.equal(SITE_CONFIG.qqGroup, "");
    assert.equal(SITE_CONFIG.qqGroupUrl, "");
    assert.equal(SITE_CONFIG.discordUrl, "https://discord.gg/drfAbpUkv2");
    assert.equal(SITE_CONFIG.officialGameUrl, "https://popkart.tiancity.com");
    assert.equal(SITE_CONFIG.clientArchiveUrl, "https://github.com/brownsugar/popkart-client-archive");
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
      REKART_ARENA_QQ_GROUP: " 123456789 ",
      REKART_ARENA_QQ_GROUP_URL: "https://qm.qq.com/q/testGroup",
    });
    assert.equal(customCfg.apiUrl, "https://api.custom.rekart.example");
    assert.equal(customCfg.turnstileSiteKey, "0x4AAAAAAA_custom_sitekey");
    assert.equal(customCfg.videoWatchUrl, "https://video.example.com/watch/rekart-8ai");
    assert.equal(customCfg.qqGroup, "123456789");
    assert.equal(customCfg.qqGroupUrl, "https://qm.qq.com/q/testGroup");
    // Non-numeric QQ group & unsafe QQ URLs must be rejected
    const badQqCfg = resolveSiteConfig({
      REKART_ARENA_QQ_GROUP: "not-a-qq-123",
      REKART_ARENA_QQ_GROUP_URL: "javascript:alert(1)",
    });
    assert.equal(badQqCfg.qqGroup, "");
    assert.equal(badQqCfg.qqGroupUrl, "");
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

  await test("4. All 7 views render 2-stage permanent schedule, 5 visible boards, 6 tiers, video showcase, popular tracks, 141 catalog & 2026-11-26 client callout", () => {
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
    assert.equal(ARENA_PHYSICS_STEP_MS, 8);
    assert.equal(ARENA_PHYSICS_STEP_HZ, 125);
    assert.deepEqual(MODEL_DECISION_STEP_MS, { min: 8, default: 16, max: 496 });
    assert.deepEqual(
      [...HIDDEN_PORTAL_BOARD_IDS].sort(),
      ["battle_classic_12", "battle_hard_19", "tt_classic_12", "tt_hard_19", "tt_weekly_3"],
      "HIDDEN_PORTAL_BOARD_IDS must hide weekly 3, classic 12, and hard 19 boards"
    );
    assert.deepEqual(
      TIME_TRIAL_BOARDS.map((b) => b.id),
      ["tt_single", "tt_popular", "tt_all_141"],
      "Visible Time Trial boards must be 3 (single, popular, all 141)"
    );
    assert.deepEqual(
      BATTLE_BOARDS.map((b) => b.id),
      ["battle_single", "battle_popular"],
      "Visible 8-Car Battle boards must be 2 (single, popular)"
    );
    assert.deepEqual(
      RULES_EVENTS.map((ev) => ev.id),
      ["tt_single", "tt_popular", "tt_all_141", "battle_single", "battle_popular"],
      "Visible rules events must be 5 matching the visible boards"
    );
    assert.deepEqual(
      POPULAR_SPEED_TRACKS.map((tr) => tr.id),
      trackPools.popularPool.tracks,
      "Portal POPULAR_SPEED_TRACKS must match arena/byoa/track-pools.json popularPool.tracks"
    );
    assert.deepEqual(
      HARD_SPEED_TRACKS.map((tr) => tr.id),
      trackPools.hardRandomPool.tracks,
      "Portal HARD_SPEED_TRACKS must remain intact and match track-pools.json hardRandomPool.tracks"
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
      "睿卡公开赛 · AI 竞速",
      "经典卡丁车赛道",
      "用普通电脑就能免费训练 AI 参赛",
      "立即报名参赛",
      "Discord",
      `href="${defaultCfg.discussionsUrl}"`,
      `href="${defaultCfg.discordUrl}"`,
      'target="_blank" rel="noopener noreferrer"',
      "hero-split",
      "hero-video-panel",
      "homeVideoSection",
      "homeShowcaseFrame",
      "homeShowcaseVideo",
      "homeShowcaseCaption",
      "从 8 车对抗、明星邀请赛到 10 分钟上手参赛",
      'src="./media/arena-intro-zh.mp4"',
      'poster="./media/arena-intro-zh-poster.jpg"',
      'preload="metadata"',
      "playsinline",
      "homeShowcaseFallback",
      "官方介绍视频",
      "homeTracksSplit",
      "homeTrackHumanCard",
      "homeTrackModelCard",
      "两大参赛组别",
      "明星邀请赛（人类 vs AI）",
      "模型赛（AI vs AI）",
      'data-preset-division="human"',
      'data-preset-guide-tab="model"',
      "模型隐私保护：连主办方也拿不走你的 AI",
      "物理引擎与 AI 驾驶原理",
      "赛程一览",
      "schedule-bar has-invitational",
      'data-phase-id="phase0"',
      'data-phase-id="phase1"',
      "阶段 0",
      "讨论与热身期",
      "阶段 1",
      "常驻开放赛季",
      "剩余 9 天 9 小时",
      "9 天 9 小时后开始",
      "scheduleInvitationalStrip",
      "明星邀请赛 · 人类 vs AI 线上实时赛",
      "02/19",
    ]) {
      assert.ok(overviewDefault.includes(token), `overview missing: ${token}`);
    }
    assert.equal(overviewDefault.includes("howItWorksDemo"), false, "3D driving demo belongs on #/engine, not homepage");
    assert.equal(overviewDefault.includes("homeLabPreview"), false, "removed 2D browser-lab preview must stay absent from homepage");
    // QQ group button stays hidden when REKART_ARENA_QQ_GROUP is empty, and appears when configured
    assert.equal(overviewDefault.includes("data-copy-qq="), false, "overview must not render QQ button when qqGroup is empty");
    const qqCfg = resolveSiteConfig({ REKART_ARENA_QQ_GROUP: "88886666" });
    const overviewWithQq = renderViewHtml("overview", { nowMs: testNowMs, siteConfig: qqCfg });
    assert.ok(
      overviewWithQq.includes('data-copy-qq="88886666"') && overviewWithQq.includes("QQ 群 88886666"),
      "overview must dynamically render QQ group button from env config"
    );
    const qqUrlCfg = resolveSiteConfig({
      REKART_ARENA_QQ_GROUP: "88886666",
      REKART_ARENA_QQ_GROUP_URL: "https://qm.qq.com/q/demo",
    });
    const overviewWithQqUrl = renderViewHtml("overview", { nowMs: testNowMs, siteConfig: qqUrlCfg });
    assert.ok(
      overviewWithQqUrl.includes('href="https://qm.qq.com/q/demo"') && overviewWithQqUrl.includes("QQ 群 88886666"),
      "overview must render direct external link when qqGroupUrl is provided"
    );
    // QQ group & Discord parity across all slots: same presence, QQ-before-Discord order, identical button/link classes
    {
      const heroStrip = overviewWithQq.match(/<div class="hero-comm-strip">[\s\S]*?<\/div>/)?.[0] || "";
      assert.ok(
        heroStrip.includes('class="hero-comm-pill" data-copy-qq="88886666"') &&
          heroStrip.includes(`class="hero-comm-pill" href="${qqCfg.discordUrl}"`) &&
          heroStrip.indexOf('data-copy-qq="88886666"') < heroStrip.indexOf(qqCfg.discordUrl),
        "hero-comm-strip must render QQ before Discord with identical .hero-comm-pill class"
      );
      const phase0Qq = overviewWithQq.match(/<div[^>]*data-phase-id="phase0"[\s\S]*?<div[^>]*data-phase-id="phase1"/)?.[0] || "";
      assert.ok(
        phase0Qq.includes('data-copy-qq="88886666"') &&
          phase0Qq.includes(qqCfg.discordUrl) &&
          phase0Qq.indexOf('data-copy-qq="88886666"') < phase0Qq.indexOf(qqCfg.discordUrl),
        "phase0 inline channel links must list QQ before Discord"
      );
      const rulesQq = renderViewHtml("rules", { nowMs: testNowMs, trackPools, weeklyTracks, siteConfig: qqCfg });
      const rulesNote = rulesQq.match(/<p class="schedule-rule-note">[\s\S]*?<\/p>/)?.[0] || "";
      assert.ok(
        rulesNote.includes('data-copy-qq="88886666"') &&
          rulesNote.includes(qqCfg.discordUrl) &&
          rulesNote.indexOf('data-copy-qq="88886666"') < rulesNote.indexOf(qqCfg.discordUrl),
        "rules schedule note must list QQ before Discord"
      );
      for (const [loc, expectedBody] of [
        ["zh", "来 QQ 群或 Discord 和其他参赛者交流"],
        ["en", "Join QQ Group or Discord to talk with other competitors"],
        ["ko", "QQ 그룹 또는 Discord에서 다른 참가자들과"],
      ]) {
        const qsQq = renderViewHtml("quickstart", { locale: loc, workbenchTemplate: "advanced", siteConfig: qqCfg });
        const ctaRow = qsQq.match(/<div class="community-cta-row">[\s\S]*?<\/div>/)?.[0] || "";
        assert.ok(
          qsQq.includes(expectedBody),
          `[${loc}] discordTechniquesSection body must mention both QQ and Discord when qqGroup is set`
        );
        assert.ok(
          ctaRow.includes('class="card-link" data-copy-qq="88886666"') &&
            ctaRow.includes(`class="card-link" href="${qqCfg.discordUrl}"`) &&
            ctaRow.indexOf('data-copy-qq="88886666"') < ctaRow.indexOf(qqCfg.discordUrl),
          `[${loc}] community-cta-row must pair QQ and Discord with identical .card-link class (no .community-qq-link override)`
        );
        assert.equal(ctaRow.includes("community-qq-link"), false, `[${loc}] must not emit legacy .community-qq-link`);
      }
      const cssSrc = fs.readFileSync(path.join(__dirname, "styles.css"), "utf8");
      assert.equal(cssSrc.includes(".btn-qq"), false, "styles.css must remove divergent .btn-qq rule");
      assert.equal(cssSrc.includes(".community-qq-link"), false, "styles.css must remove .community-qq-link override");
      assert.ok(
        cssSrc.includes("button.card-link") &&
          cssSrc.indexOf("button.card-link") < cssSrc.indexOf(".callout-card .card-link"),
        "button.card-link reset must precede .callout-card .card-link so callout pill styles apply identically"
      );
      assert.ok(
        cssSrc.includes(".schedule-seg-note a,\n.schedule-seg-note .inline-qq-link"),
        ".schedule-seg-note must apply the same font-weight to a and .inline-qq-link"
      );
    }
    const phase0BlockMatch = overviewDefault.match(/<div[^>]*data-phase-id="phase0"[\s\S]*?<div[^>]*data-phase-id="phase1"/);
    assert.ok(phase0BlockMatch, "phase0 block missing from overview");
    for (const tok of [
      "讨论与热身期",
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
      "homeLeaderboardLinkNote",
      "查看已报名队伍与榜单总览",
    ]) {
      assert.equal(overviewDefault.includes(token), false, `overview must not contain: ${token}`);
    }

    // Home hero & overview must NOT expose .ksv, technical ms/Hz jargon, or removed human-parity cap wording
    assert.equal(overviewDefault.includes(".ksv"), false, "homepage should not emphasize .ksv");
    for (const forbiddenHome of ["8ms", "16ms", "32ms", "8 毫秒", "16 毫秒", "32 毫秒", "手速", "观察频率", "每秒最多观察", "为了公平"]) {
      assert.equal(overviewDefault.includes(forbiddenHome), false, `homepage must not contain ${forbiddenHome}`);
    }
    assert.ok(overviewDefault.includes("从人类级到超人级"), "homepage must describe Invitational AI levels in plain language");

    // Verify deterministic 3D driving-demo loop frames across human & AI phases (rendered on #/engine)
    const demoFrames = Array.from({ length: 40 }, (_, i) => evaluateDrivingDemoFrame(i / 40));
    assert.ok(demoFrames.some((f) => f.autoDriver === "human"), "3D driving demo must include human driver phase");
    assert.ok(demoFrames.some((f) => f.autoDriver === "ai"), "3D driving demo must include AI driver phase");
    assert.ok(demoFrames.some((f) => f.keys && f.keys.shift), "3D driving demo must trigger SHIFT drift key");
    assert.ok(demoFrames.some((f) => f.keys && f.keys.ctrl), "3D driving demo must trigger CTRL nitro key");

    // Ongoing Stage 1 renders permanent status without finite countdown
    const overviewOngoing = renderViewHtml("overview", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: Date.parse("2026-12-22T10:00:00+08:00"),
      siteConfig: defaultCfg,
    });
    assert.ok(overviewOngoing.includes("常驻开放中 · 每月末结算并存档"), "ongoing Stage 1 label missing");
    assert.ok(overviewOngoing.includes("已结束（共 10 天）"), "ongoing Stage 0 ended label missing");
    assert.equal(overviewOngoing.includes("scheduleLiveSummary"), false, "ongoing overview must not render removed scheduleLiveSummary");
    assert.ok(overviewOngoing.includes('id="leaderboardSection"'), "ongoing Stage 1 overview must render embedded leaderboardSection by default");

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
    assert.ok(overviewWithVideoLink.includes('class="card-link video-watch-link"'));
    assert.ok(overviewWithVideoLink.includes('href="https://video.example.com/rekart-8ai"'));
    assert.ok(overviewWithVideoLink.includes("前往视频站观看高清完整版"));
    const unsafeVideoCfg = resolveSiteConfig({ REKART_ARENA_VIDEO_URL: "javascript:alert(1)" });
    const overviewUnsafeVideo = renderViewHtml("overview", { nowMs: testNowMs, siteConfig: unsafeVideoCfg });
    assert.equal(overviewUnsafeVideo.includes("javascript:alert(1)"), false, "unsafe videoWatchUrl scheme must be rejected");
    assert.equal(overviewUnsafeVideo.includes("video-watch-link"), false, "unsafe videoWatchUrl must not render watch link");

    // Home section ordering: Split Hero (with 8-AI Video) -> Compact Record Feed -> [Stage 1 Embedded Leaderboard] -> Full-Width 3-Column Schedule -> Two Divisions -> Obsidian Highlights
    assert.ok(
      overviewDefault.indexOf("heroStage") < overviewDefault.indexOf("homeVideoSection") &&
        overviewDefault.indexOf("homeVideoSection") < overviewDefault.indexOf("homeRecordFeed") &&
        overviewDefault.indexOf("homeRecordFeed") < overviewDefault.indexOf("scheduleSection") &&
        overviewDefault.indexOf("scheduleSection") < overviewDefault.indexOf("homeTracksSplit") &&
        overviewDefault.indexOf("homeTracksSplit") < overviewDefault.indexOf("homeHighlights"),
      "Home must follow Split Hero (with 8-AI Video) -> Compact Record Feed -> Full-Width Schedule -> Two Divisions -> Obsidian Highlights order"
    );
    assert.ok(
      overviewStage1.indexOf("homeRecordFeed") < overviewStage1.indexOf("homeLeaderboardSection") &&
        overviewStage1.indexOf("homeLeaderboardSection") < overviewStage1.indexOf("scheduleSection") &&
        overviewStage1.indexOf("scheduleSection") < overviewStage1.indexOf("homeTracksSplit") &&
        overviewStage1.indexOf("homeTracksSplit") < overviewStage1.indexOf("homeHighlights"),
      "Stage 1 Home must place Leaderboard first, Schedule second, then Two Divisions and Obsidian Highlights"
    );
    // Schedule places all 3 items (phase0, phase1, scheduleInvitationalStrip) inside the single-row desktop .schedule-bar grid
    {
      const schedBar = overviewOngoing.match(/<div class="schedule-bar has-invitational"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/)?.[0] || "";
      assert.ok(
        schedBar.includes('data-phase-id="phase0"') &&
          schedBar.includes('data-phase-id="phase1"') &&
          schedBar.includes('id="scheduleInvitationalStrip"'),
        "schedule-bar.has-invitational must house phase0, phase1, and scheduleInvitationalStrip in one row container"
      );
    }

    // Compact Objective Record Feed strip on BOTH #/ and #/leaderboard:
    //   - Empty standby state links to Discord records channel; #/ links to #/leaderboard while #/leaderboard omits redundant self-link
    //   - Warmup Strategy A strictly hides exact times even if finishTimeMs is passed
    //   - Stage 1 Live renders exact times, deltas, folded bonus track count, and caps items (<=3 home / <=4 leaderboard)
    {
      assert.ok(overviewDefault.includes('id="homeRecordFeed"'), "homepage must include compact #homeRecordFeed strip");
      assert.ok(
        overviewDefault.includes(DEFAULT_DISCORD_RECORDS_URL),
        "homepage record feed must link to Discord records channel"
      );
      const warmupSamples = [
        {
          id: "hl_w1",
          phase: "phase0_prep",
          warmupRankOnly: true,
          kind: "crown_change",
          board: "single_tt",
          portalBoard: "tt_single",
          trackId: "village_R01",
          team: "ZeroKong",
          previousLeaderTeam: "apenix",
          tasTag: "AI",
          rank: 1,
          tier: "challenger",
          finishTimeMs: 49812, // must STILL be suppressed because warmupRankOnly === true!
          improvementMs: 620,
          evaluatedAt: "2026-12-13T10:00:00.000Z",
        },
        {
          id: "hl_w2",
          phase: "phase0_prep",
          warmupRankOnly: true,
          kind: "podium_entry",
          board: "hard_tt",
          portalBoard: "tt_hard_19",
          trackId: null,
          team: "DriftLab",
          tasTag: "AI",
          rank: 2,
          tier: "diamond",
          evaluatedAt: "2026-12-13T09:40:00.000Z",
        },
        {
          id: "hl_w3",
          phase: "phase0_prep",
          warmupRankOnly: true,
          kind: "first_benchmark",
          board: "classic_tt",
          portalBoard: "tt_classic_12",
          trackId: null,
          team: "ApexAI",
          tasTag: "TAS",
          rank: 1,
          tier: "challenger",
          evaluatedAt: "2026-12-13T09:10:00.000Z",
        },
        {
          id: "hl_w4",
          phase: "phase0_prep",
          warmupRankOnly: true,
          kind: "record_broken",
          board: "single_tt",
          portalBoard: "tt_single",
          trackId: "forest_R02",
          team: "TrackBot4",
          tasTag: "AI",
          rank: 1,
          tier: "challenger",
          evaluatedAt: "2026-12-13T08:00:00.000Z",
        },
        {
          id: "hl_w5",
          phase: "phase0_prep",
          warmupRankOnly: true,
          kind: "tier_challenger",
          board: "hard_tt",
          portalBoard: "tt_hard_19",
          trackId: null,
          team: "HiddenFifth",
          tasTag: "AI",
          rank: 4,
          tier: "challenger",
          evaluatedAt: "2026-12-13T07:00:00.000Z",
        },
      ];

      for (const [loc, trackName, crownLabel] of [
        ["zh", "城镇 高速公路", "榜首易主"],
        ["en", "Village Expressway", "New #1"],
        ["ko", "빌리지 고가의 질주", "1위 교체"],
      ]) {
        const homeWarm = renderViewHtml("overview", {
          locale: loc,
          nowMs: testNowMs,
          trackPools,
          highlights: warmupSamples,
          siteConfig: defaultCfg,
        });
        const homeFeedBlock = homeWarm.match(/<section[^>]*id="homeRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
        assert.ok(homeFeedBlock.includes(crownLabel) && homeFeedBlock.includes(trackName), `[${loc}] home record feed missing localized crown/track`);
        assert.ok(homeFeedBlock.includes('href="#/replays?board=tt_single&amp;track=village_R01"'), `[${loc}] home record feed missing deep link`);
        assert.equal(homeFeedBlock.includes("0:49.812"), false, `[${loc}] Warmup Strategy A must NEVER render exact times`);
        assert.equal(homeFeedBlock.includes("-0.620s"), false, `[${loc}] Warmup Strategy A must NEVER render timing delta`);
        assert.equal((homeFeedBlock.match(/class="record-feed-item /g) || []).length, 3, `[${loc}] homepage record feed must cap at 3 compact items`);
        assert.equal(homeFeedBlock.includes("TrackBot4"), false, `[${loc}] 4th item must stay clipped on homepage`);

        const lbWarm = renderViewHtml("replays", {
          locale: loc,
          nowMs: testNowMs,
          trackPools,
          highlights: warmupSamples,
          siteConfig: defaultCfg,
        });
        const lbFeedBlock = lbWarm.match(/<section[^>]*id="leaderboardRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
        assert.equal((lbFeedBlock.match(/class="record-feed-item /g) || []).length, 4, `[${loc}] leaderboard record feed must cap at 4 compact items`);
        assert.equal(lbFeedBlock.includes("HiddenFifth"), false, `[${loc}] 5th item must stay clipped on leaderboard`);
        assert.equal(lbFeedBlock.includes('href="#/replays"'), false, `[${loc}] leaderboard record feed must omit redundant self-link to #/replays`);
      }

      const liveSamples = [
        {
          id: "hl_l1",
          phase: "phase1_live",
          warmupRankOnly: false,
          kind: "record_broken",
          board: "hard_tt",
          portalBoard: "tt_hard_19",
          trackId: null,
          team: "ZeroKong",
          tasTag: "AI",
          rank: 1,
          tier: "challenger",
          finishTimeMs: 49812,
          improvementMs: 620,
          syncedTrackRecords: [
            { trackId: "village_R01", kind: "crown_change", tasTag: "AI", finishTimeMs: 49812 },
            { trackId: "forest_R02", kind: "record_broken", tasTag: "AI", finishTimeMs: 64100 },
          ],
          evaluatedAt: "2026-12-22T12:00:00.000Z",
        },
      ];
      const homeLive = renderViewHtml("overview", {
        locale: "zh",
        nowMs: Date.parse("2026-12-22T12:05:00+08:00"),
        trackPools,
        highlights: liveSamples,
        siteConfig: defaultCfg,
      });
      const homeLiveFeed = homeLive.match(/<section[^>]*id="homeRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
      assert.ok(homeLiveFeed.includes("0:49.812") && homeLiveFeed.includes("-0.620s"), "Stage 1 live record feed must show exact time and delta");
      assert.ok(homeLiveFeed.includes("+2 单图纪录"), "Stage 1 live record feed must show folded bonus single-track count");

      // Battle highlights (`battle_entry` + battle `crown_change` with Elo rating) render cleanly
      const battleFeedSamples = [
        {
          id: "hl_b1",
          phase: "phase1_live",
          warmupRankOnly: false,
          kind: "crown_change",
          board: "battle_single",
          portalBoard: "battle_single",
          team: "GammaBot",
          previousLeaderTeam: "BetaTEE",
          tasTag: "AI",
          decisionStepDtMs: 8,
          rank: 1,
          tier: "challenger",
          totalEntries: 3,
          rating: 1560,
          ratingDelta: 60.2,
          evaluatedAt: "2026-12-22T12:00:00.000Z",
        },
        {
          id: "hl_b2",
          phase: "phase1_live",
          warmupRankOnly: false,
          kind: "battle_entry",
          board: "battle_single",
          portalBoard: "battle_single",
          team: "GammaBot",
          tasTag: "AI",
          decisionStepDtMs: 8,
          rank: 3,
          tier: "challenger",
          totalEntries: 3,
          evaluatedAt: "2026-12-22T01:00:00.000Z",
        },
      ];
      const homeBattleZh = renderViewHtml("overview", {
        locale: "zh",
        nowMs: Date.parse("2026-12-22T13:00:00+08:00"),
        trackPools,
        highlights: battleFeedSamples,
        siteConfig: defaultCfg,
      });
      const homeBattleFeed = homeBattleZh.match(/<section[^>]*id="homeRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
      assert.ok(homeBattleFeed.includes("对抗入池"), "home battle feed must show 对抗入池 badge");
      assert.ok(homeBattleFeed.includes("3 队待战"), "home battle feed must show active battle pool count");
      assert.ok(homeBattleFeed.includes("1560 分") && homeBattleFeed.includes("+60"), "home battle feed must show Elo rating and delta");
      assert.ok(homeBattleFeed.includes("超越 BetaTEE"), "home battle feed must show overtaken leader");
      assert.ok(homeBattleFeed.includes(">8ms<"), "home battle feed must show decision step interval pill");
      assert.ok(homeBattleFeed.includes("#/replays?board=battle_single"), "home battle feed must deep-link to battle_single");
    }
    assert.equal(overviewDefault.includes("50 倍"), false, "overview must not contain '50 倍'");
    assert.ok(
      SEASON_PHASES[1].note.includes("32 强") &&
        SEASON_PHASES[1].note.includes("当月榜单") &&
        SEASON_PHASES[1].note.includes("计时赛 3 项") &&
        SEASON_PHASES[1].note.includes("8 车对抗 2 项"),
      "SEASON_PHASES[1] note must state 32-slot pool, monthly snapshot, 3 TT boards, and 2 Battle boards"
    );
    assert.equal(SEASON_PHASES[1].note.includes("每周随机 3 图"), false, "SEASON_PHASES[1] note must not mention hidden weekly 3");

    // Standalone `#/replays` view ("榜单与回放") renders Record Feed + Leaderboard Overview + `.ksvx` workbench + Option B auxiliary `.ksv` notice (NO duplicate replaysShowcase or WIP card)
    const replaysZh = renderViewHtml("replays", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    for (const tok of [
      "榜单与回放",
      "leaderboardRecordFeed",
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
      "阶段 0 热身榜 · 点击展开查看排名与 5 项榜单",
      "展开榜单",
      "阶段 0 匿名热身计时榜已开放",
      "leaderboardWarmupNote",
      "阶段 0 热身计时榜已开放（不加密、提交即跑分）",
      "leaderboardKsvFootnote",
      'data-board-tab="tt_single"',
      'data-board-tab="tt_popular"',
      'data-board-tab="tt_all_141"',
      'data-board-tab="battle_single"',
      "城镇高速对抗",
      'data-board-tab="battle_popular"',
      "单图最速（主推城镇高速公路 · 支持全部 141 张竞速图）",
      "全部",
      "仅 AI",
      "仅 TAS",
      "replaysTracksSection",
      "赛道范围",
      "popularTracksDisclosure",
      "popularTracksGrid",
      "热门赛道",
      "beach_R04",
      "allSpeedTracksCatalog",
      "catalogDisclosure",
      "catalogThemeSelect",
      "catalogSearchInput",
      "显示 141 / 141 张竞速赛道",
      "replaysKsvxWorkbench",
      "portalKsvxSampleBtn",
      'class="ksvx-links"',
      ".ksvx",
      "采样频率不限",
      `href="${defaultCfg.repoBlob("arena/KSVX-SPEC.md")}"`,
      "不能用来评估物理效果",
      "replaysOriginalGameNotice",
      ".ksv",
      'href="https://popkart.tiancity.com/"',
      'rel="noopener noreferrer nofollow"',
      "中国大陆服",
      "非官方免责声明",
    ]) {
      assert.ok(replaysZh.includes(tok), `replays missing: ${tok}`);
    }
    assert.ok(
      replaysZh.indexOf('id="leaderboardRecordFeed"') < replaysZh.indexOf('id="leaderboardSection"') &&
        replaysZh.indexOf('id="leaderboardSection"') < replaysZh.indexOf('id="replaysTracksSection"') &&
        replaysZh.indexOf('id="popularTracksDisclosure"') < replaysZh.indexOf('id="allSpeedTracksCatalog"') &&
        replaysZh.indexOf('id="replaysTracksSection"') < replaysZh.indexOf('id="replaysKsvxWorkbench"') &&
        replaysZh.indexOf('id="replaysKsvxWorkbench"') < replaysZh.indexOf('id="replaysOriginalGameNotice"'),
      "replays page MUST place replaysTracksSection (popular + 141 catalog) directly below leaderboardSection and above replaysKsvxWorkbench"
    );
    assert.ok(
      replaysZh.includes('data-collapsed="true"') &&
        replaysZh.includes('id="leaderboardToggleBtn"') &&
        replaysZh.includes('aria-expanded="false"') &&
        replaysZh.includes('id="leaderboardCollapsibleBody" hidden'),
      "leaderboardSection on #/replays MUST be collapsed by default before Stage 1 starts"
    );
    assert.equal(
      replaysZh.includes("singleTrackSelectedBadge"),
      false,
      "singleTrackSelect must not render redundant duplicate code badge beside select (H9)"
    );
    for (const forbidden of ["replaysWipCard", "replaysShowcase", "replaysGrid", "portalKsvxDropZone", "portalKsvxImportBtn", "portalKsvxExportBtn", "rulesComplianceSection", "classicTracksDisclosure", "hardTracksDisclosure"]) {
      assert.equal(replaysZh.includes(forbidden), false, `replays must NOT show ${forbidden}`);
    }
    assert.equal(replaysZh.includes("replayModesSection"), false, "replays must not render removed replayModesSection");
    assert.equal(replaysZh.includes("两种在线观赛形态"), false, "replays must not render removed 两种在线观赛形态 section");

    // Top nav has 5 clean items with quickstart CTA last, plus footer community slot (no broken nav-secondary)
    const indexHtml = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    assert.equal(indexHtml.includes(".ksv"), false, "index.html meta must not over-emphasize .ksv");
    assert.equal(indexHtml.includes("nav-secondary"), false, "index.html must not use broken nav-secondary class");
    const navMatch = indexHtml.match(/<nav id="primaryNav"[\s\S]*?<\/nav>/);
    assert.ok(navMatch, "primaryNav missing from index.html");
    const navRoutes = [...navMatch[0].matchAll(/data-route="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(navRoutes, ["overview", "leaderboard", "replays", "rules", "quickstart"]);
    assert.ok(
      /<a[^>]*data-route="quickstart"[^>]*class="nav-cta"/.test(navMatch[0]),
      "quickstart nav link must carry prominent .nav-cta class at the end"
    );
    assert.ok(indexHtml.includes('id="footerCommunity"'), "index.html footer must include #footerCommunity slot");

    // Standalone `#/leaderboard` view ("报名/登录"): hosts ONLY registration, login, registered teams & My Submissions (no duplicate leaderboard tables)
    const leaderboardEmpty = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    assert.equal(leaderboardEmpty.includes('id="leaderboardSection"'), false, "#/leaderboard (报名/登录) must NOT duplicate #leaderboardSection");
    assert.equal(leaderboardEmpty.includes('id="leaderboardRecordFeed"'), false, "#/leaderboard (报名/登录) must NOT duplicate #leaderboardRecordFeed");
    assert.ok(
      leaderboardEmpty.indexOf('id="registeredTeamsEmpty"') < leaderboardEmpty.indexOf('id="teamRegisterCard"'),
      "Stage 0 signup page MUST place registered roster ABOVE teamRegisterCard"
    );
    assert.ok(
      leaderboardEmpty.includes('<details class="portal-disclosure register-disclosure" id="teamRegisterCard">'),
      "teamRegisterCard MUST render as a collapsed-by-default <details> disclosure for unauthenticated visitors"
    );
    const leaderboardSignedIn = renderViewHtml("leaderboard", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.demo",
      myTeams: [],
      registeredTeams: [],
      trackPools,
      weeklyTracks,
      siteConfig: defaultCfg,
    });
    assert.ok(
      leaderboardSignedIn.includes('<details class="portal-disclosure register-disclosure" id="teamRegisterCard" open>'),
      "teamRegisterCard MUST auto-open when an active session is present"
    );
    for (const token of [
      "报名/登录",
      "无论参加「明星邀请赛」还是「模型赛」",
      "registeredTeamsSection",
      "registeredTeamsEmpty",
      "还没有公开的报名记录",
      "teamRegisterCard",
      "报名参赛 / 选手登录",
      "regPrivacyNote",
      "你的邮箱地址与 GitHub 用户名绝不会保存在网站里",
      "匿名报名",
      "emailOtpStartForm",
      "emailOtpInput",
      "emailOtpSendBtn",
      "常用邮箱",
      "发送 6 位验证码",
      "auth-or-divider",
      'class="btn" id="githubOAuthLoginBtn"',
      "使用 GitHub 登录（可选）→",
      "/v1/auth/github/start",
      "模型赛的模型随时可以更新替换，也可以一键彻底销毁。",
      "leaderboardWarmupNote",
      "阶段 0 热身计时榜已开放（不加密、提交即跑分）",
      `href="${defaultCfg.repoBlob("arena/api/worker.mjs")}"`,
      `href="${defaultCfg.repoBlob("arena/cli/rekart-arena-register.mjs")}"`,
    ]) {
      assert.ok(leaderboardEmpty.includes(token), `signup/login page missing: ${token}`);
    }
    for (const token of [
      "tasRuleNote",
      "TAS 判定标准（仅标注不扣分）",
      "向右 0.45 米、车头偏 2.5°",
      "≥98% 一致",
      "高频微调的强化学习模型",
      "完整赛制与升降级规则 →",
    ]) {
      assert.ok(replaysZh.includes(token), `replays leaderboard missing: ${token}`);
    }
    // Hidden boards must NOT appear as tabs on the simplified 5-board portal
    for (const hiddenTab of [
      'data-board-tab="tt_weekly_3"',
      'data-board-tab="tt_classic_12"',
      'data-board-tab="tt_hard_19"',
      'data-board-tab="battle_classic_12"',
      'data-board-tab="battle_hard_19"',
    ]) {
      assert.equal(replaysZh.includes(hiddenTab), false, `replays leaderboard must hide ${hiddenTab}`);
    }
    assert.equal(replaysZh.includes("8 项榜单"), false, "replays leaderboard must not mention old 8 项榜单");
    assert.equal(replaysZh.includes("5 项计时赛"), false, "replays leaderboard must not mention old 5 项计时赛");
    assert.equal(
      replaysZh.includes("点/次") || replaysZh.includes("点 / 次"),
      false,
      "leaderboard board meta must not show per-run quota costs (moved to #/quickstart)"
    );
    assert.equal(replaysZh.includes("每日 100 点"), false, "leaderboard must not mention the daily 100-point quota (moved to #/quickstart)");
    // TT stage-head badge slot is fully replaced by the TAS filter control (user decision 2026-12-12)
    assert.equal(replaysZh.includes("lb-stage-badge"), false, "TT board must render TAS filter control instead of any stage badge");
    assert.equal(replaysZh.includes("lb-toolbar"), false, "TAS filter control must live inside the TT board, not in a toolbar above board nav");
    assert.equal(replaysZh.includes("筛选："), false, "TAS filter state must be shown by the control itself, never as badge text suffix");
    assert.ok(
      replaysZh.indexOf('class="lb-stage-head"') < replaysZh.indexOf('data-tas-filter="all"') &&
        replaysZh.indexOf('data-tas-filter="all"') < replaysZh.indexOf('class="lb-table-wrap"'),
      "TAS filter control must sit inside the active TT board stage head (between lb-stage-head and lb-table-wrap)"
    );
    assert.equal(replaysZh.includes("warmupRankingNotice"), false, "compact workbench must NOT render separate warmupRankingNotice banner");
    assert.equal(
      leaderboardEmpty.includes("leaderboardSubmitGuide"),
      false,
      "submitGuide was migrated to #/quickstart under submissionContractSection and must stay absent from #/leaderboard"
    );
    assert.equal(replaysZh.includes("leaderboardWeeklySpotlight"), false, "weekly 3 strip must stay hidden while tt_weekly_3 is hidden");

    // Requesting a hidden board falls back gracefully to tt_single and keeps weekly spotlight hidden
    for (const hiddenId of ["tt_weekly_3", "tt_classic_12", "tt_hard_19", "battle_classic_12", "battle_hard_19"]) {
      const lbHiddenFallback = renderViewHtml("replays", {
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

    // Reversibility check: clearing hiddenBoardIds re-enables all 10 boards & weekly spotlight in 1 line
    const leaderboardReenabledWeekly = renderViewHtml("replays", {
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
      'data-board-tab="tt_hard_19"',
      'data-board-tab="tt_popular"',
      'data-board-tab="battle_classic_12"',
      'data-board-tab="battle_hard_19"',
      'data-board-tab="battle_popular"',
      'data-active-board="tt_weekly_3"',
      "每周随机 3 图最速",
      "leaderboardWeeklySpotlight",
      weeklyTracks.currentWeek.weekId,
      weeklyTracks.currentWeek.tracks[0],
      "tasRuleNote",
    ]) {
      assert.ok(leaderboardReenabledWeekly.includes(token), `re-enabled weekly board missing: ${token}`);
    }
    assert.equal(
      leaderboardReenabledWeekly.includes("点/次") || leaderboardReenabledWeekly.includes("点 / 次"),
      false,
      "re-enabled leaderboard must stay quota-free (weekly spotlight cost copy removed)"
    );
    assert.equal(leaderboardReenabledWeekly.includes("singleTrackSelect"), false, "singleTrackSelect must stay hidden on tt_weekly_3");

    // Switching to `battle_single` shows 8-car battle columns & hides TAS filter/note
    const leaderboardBattle = renderViewHtml("replays", {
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
      "32 强常驻席位",
      "战力分",
      "battleRatingNote",
      "初始 1500 分",
      "阶段 1 正式开赛后开启",
    ]) {
      assert.ok(leaderboardBattle.includes(token), `battle board missing: ${token}`);
    }
    assert.equal(leaderboardBattle.includes("tasRuleNote"), false, "battle board must NOT show Time Trial TAS rule disclosure");
    assert.equal(replaysZh.includes("battleRatingNote"), false, "Time Trial board must NOT show battleRatingNote");
    assert.equal(leaderboardBattle.includes("data-tas-filter"), false, "battle board must NOT show Time Trial TAS filter");
    assert.equal(leaderboardEmpty.includes("前往 GitHub 提交报名表单"), false, "emptySub must not reference old GitHub form flow");
    assert.equal(replaysZh.includes("大师"), false, "6-tier ladder must not contain removed Master (大师) tier");
    assert.equal(replaysZh.includes(["trans", "Former", "_R01"].join("")), false, "excluded crossover track must never appear in singleTrackSelect");

    // Unscored tracks MUST stay hidden in `singleTrackSelect` (only default `village_R01` shown when 0 scores exist)
    const selectEmptyMatch = replaysZh.match(/<select id="singleTrackSelect"[\s\S]*?<\/select>/);
    assert.ok(selectEmptyMatch, "singleTrackSelect missing from tt_single");
    const emptyOptionIds = [...selectEmptyMatch[0].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(emptyOptionIds, ["village_R01"], "Unscored tracks must be hidden; village_R01 always stays visible");

    // Once other tracks receive scores, ONLY village_R01 + scored tracks appear in singleTrackSelect
    const leaderboardScored = renderViewHtml("replays", {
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

    // Unauthenticated registration/login card allows already-registered entrants to sign in directly via Email OTP or GitHub OAuth
    // without forcing a pre-auth division choice — division selection lives inside the post-auth `#oauthRegisterForm` for new entrants only.
    assert.equal(leaderboardEmpty.includes("preAuthDivisionGroup"), false, "unauthenticated card must NOT block login with preAuthDivisionGroup");
    assert.equal(leaderboardEmpty.includes("preAuthGateRegion"), false, "unauthenticated card must NOT render preAuthGateRegion lock");
    assert.equal(leaderboardEmpty.includes("preAuthEntryType"), false, "unauthenticated card must NOT render pre-auth division radios");
    assert.equal(leaderboardEmpty.includes("is-awaiting-division"), false, "unauthenticated card must NOT gate login controls behind division selection");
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

    // Post-auth missing division error highlights `#oauthDivisionGroup` inline without duplicating top banner
    const leaderboardPostAuthDivError = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.deadbeef.9999999999.sig",
      authMethod: "email",
      myTeams: [],
      authNotice: { kind: "error", key: "registerDivisionRequiredMsg" },
      siteConfig: defaultCfg,
    });
    assert.ok(
      leaderboardPostAuthDivError.includes('class="oauth-field oauth-choice-fieldset is-invalid" id="oauthDivisionGroup"') &&
        leaderboardPostAuthDivError.includes('id="oauthDivisionGroupError" role="alert">请先明确选择参赛组别'),
      "missing division error must highlight oauthDivisionGroup inline without duplicating top banner"
    );
    assert.equal(
      leaderboardPostAuthDivError.includes('id="oauthRegMessage"'),
      false,
      "division error should appear inline under oauthDivisionGroup instead of duplicated at top"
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
      "提交明星邀请赛报名",
      'data-edit-human="SpeedHuman"',
      '<span class="team-pill is-model">模型赛</span>',
      '<span class="team-pill is-human">明星邀请赛</span>',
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

    // Once Stage 1 begins (or user expands), leaderboard on #/replays renders expanded without pre-race collapse bar
    const leaderboardStage1 = renderViewHtml("replays", {
      activeEngine: "rekart",
      tasFilter: "all",
      nowMs: Date.parse("2026-12-22T06:00:00+08:00"),
      registeredTeams: [],
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardStage1.includes('data-collapsed="false"'), "Stage 1 leaderboard must be expanded by default");
    assert.equal(leaderboardStage1.includes("选择下方赛项查看对应榜单"), false, "Stage 1 leaderboard must not show removed boardsSub");
    const lbStage1Head = leaderboardStage1.match(/<section[^>]*id="leaderboardSection"[\s\S]*?<div class="lb-board-nav"/);
    assert.ok(lbStage1Head && !lbStage1Head[0].includes('class="section-sub"'), "Stage 1 leaderboard header must not render empty section-sub");
    assert.equal(leaderboardStage1.includes('id="leaderboardToggleBtn"'), false, "Stage 1 leaderboard should not render pre-race collapse bar");

    // Standalone `#/leaderboard` ("报名/登录") with registered teams (must NEVER display githubLogin!) + `#/replays` ("榜单与回放") with TAS filter
    const signupPopulated = renderViewHtml("leaderboard", {
      nowMs: testNowMs,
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
    assert.ok(signupPopulated.includes("registeredTeamsTable"), "populated signup page missing teams table");
    assert.ok(signupPopulated.includes("apex-01"));
    assert.ok(signupPopulated.includes("PPO baseline"));
    assert.equal(signupPopulated.includes("secret-racer-dev"), false, "website MUST NEVER display GitHub username");
    assert.equal(signupPopulated.includes("KartSim"), false, "signup page must NOT contain removed KartSim switch");

    const leaderboardPopulated = renderViewHtml("replays", {
      tasFilter: "tas",
      nowMs: testNowMs,
      leaderboardExpanded: true,
      siteConfig: defaultCfg,
    });
    assert.ok(leaderboardPopulated.includes('data-collapsed="false"'), "manually expanded pre-race leaderboard must open");
    const lbPopulatedBar = leaderboardPopulated.match(/<div class="leaderboard-collapse-bar">[\s\S]*?<\/button>/);
    assert.ok(lbPopulatedBar && !lbPopulatedBar[0].includes('class="section-sub"'), "expanded pre-race leaderboard bar must not render empty section-sub");
    assert.ok(leaderboardPopulated.includes("收起榜单"), "expanded pre-race leaderboard shows collapse button");
    assert.ok(
      /class="seg-btn is-active"\s+data-tas-filter="tas"\s+aria-selected="true"/.test(leaderboardPopulated),
      "TAS filter feedback missing (active segment button inside TT board)"
    );

    // Leaderboard rows display official kart display names from the committed catalog (never raw ids when known)
    const kartNamesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, "kart-names.json"), "utf8"));
    assert.equal(kartNamesDoc.schema, "rekart-arena-kart-names/v1", "kart-names.json schema drift");
    assert.ok(
      kartNamesDoc.names.demo_kart && kartNamesDoc.names.demo_kart.zh === "演示原型车 S1",
      "kart-names.json must carry the CC0 demo-pack name for the built-in demo_kart"
    );
    assert.ok(kartNamesDoc.names.saberv1 && kartNamesDoc.names.saberv1.zh === "尖锋 V1");
    for (const collabId of ["optimusprime", "hellokitty_z7", "minicooper5", "xyy1", "r8_1", "huolalaxun"]) {
      assert.equal(
        kartNamesDoc.names[collabId],
        undefined,
        `third-party collab kart "${collabId}" must stay out of the public name catalog (falls back to raw id)`
      );
    }
    const lbKartRows = renderViewHtml("replays", {
      tasFilter: "all",
      nowMs: testNowMs,
      leaderboardExpanded: true,
      kartNames: kartNamesDoc.names,
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-01", finishTimeMs: 91234, tasTag: "AI", kartId: "saberv1" },
        { rank: 2, tier: "diamond", team: "ghost-lab", finishTimeMs: 95111, tasTag: "TAS", kartId: "unheard_kart_99" },
        { rank: 3, tier: "gold", team: "legacy-row", finishTimeMs: 99500, tasTag: "AI" },
        { rank: 4, tier: "silver", team: "camel-case", finishTimeMs: 99700, tasTag: "AI", kartId: "whiteKnightXUN" },
      ],
      siteConfig: defaultCfg,
    });
    for (const kartTok of [
      '<th scope="col">车辆</th>',
      '<span class="lb-kart-name">尖锋 V1</span>',
      '<span class="lb-kart-name">光明骑士 迅</span>',
      '<span class="lb-kart-raw">unheard_kart_99</span>',
      '<span class="lb-kart-unknown">—</span>',
    ]) {
      assert.ok(lbKartRows.includes(kartTok), `leaderboard kart column missing: ${kartTok}`);
    }
    assert.equal(
      lbKartRows.includes("whiteKnightXUN"),
      false,
      "camelCase kartId from live submissions must resolve via the lowercase catalog, not fall back to raw id"
    );
    assert.ok(
      replaysZh.includes('colspan="7"'),
      "TT leaderboard empty-state row must span all 7 columns (rank/tier/team/kart/time/tag/replay)"
    );
    const battleLeaderboardEmpty = renderViewHtml("replays", {
      nowMs: testNowMs,
      leaderboardExpanded: true,
      activeBoardId: "battle_single",
      leaderboardEntries: [],
      siteConfig: defaultCfg,
    });
    assert.ok(
      battleLeaderboardEmpty.includes('colspan="6"'),
      "battle leaderboard empty-state row must span 6 columns (no KSV/KSVX download column)"
    );
    assert.equal(
      battleLeaderboardEmpty.includes("leaderboardKsvFootnote"),
      false,
      "battle leaderboard must not show KSV/KSVX download footnote"
    );
    assert.ok(
      battleLeaderboardEmpty.includes('id="battleReplaysCtaLink"') &&
        battleLeaderboardEmpty.includes('data-open-battle-replays="battle_single"'),
      "battle leaderboard must render a CTA button in the stage header that opens the battle replay modal"
    );
    assert.equal(
      battleLeaderboardEmpty.includes('id="battleReplaysCtaBanner"'),
      false,
      "battle leaderboard must not render the removed separate #battleReplaysCtaBanner"
    );

    // TT leaderboard rows show ONLY Watch Replay modal button (no inline KSVX/KSV buttons) in Stage 1 (and hide for non-owner in Stage 0 warmup)
    const ttLiveRowsHtml = renderViewHtml("replays", {
      locale: "zh",
      nowMs: Date.parse("2026-12-22T12:00:00+08:00"),
      competitionStarted: true,
      activeBoardId: "tt_single",
      selectedSingleTrackId: "village_R01",
      kartNames: kartNamesDoc.names,
      leaderboardEntries: [
        {
          rank: 1,
          tier: "challenger",
          team: "apex-01",
          finishTimeMs: 91234,
          tasTag: "AI",
          kartId: "whiteknightxun",
          replayId: "rpl_sub1_village_R01",
          ksvxUrl: "/v1/replays/rpl_sub1_village_R01/ksvx",
          ksvUrl: "/v1/replays/rpl_sub1_village_R01/ksv",
        },
      ],
      siteConfig: defaultCfg,
    });
    assert.ok(ttLiveRowsHtml.includes('<button type="button" class="lb-action-btn is-video" data-lb-watch-replay="rpl_sub1_village_R01"'));
    assert.ok(ttLiveRowsHtml.includes(">观看回放</button>"));
    assert.equal(ttLiveRowsHtml.includes("data-lb-download-ksvx"), false, "TT table rows must not render KSVX download buttons");
    assert.equal(ttLiveRowsHtml.includes("data-lb-download-ksv"), false, "TT table rows must not render KSV download buttons");

    const ttWarmupOtherHtml = renderViewHtml("replays", {
      locale: "zh",
      nowMs: testNowMs,
      competitionStarted: false,
      leaderboardExpanded: true,
      activeBoardId: "tt_single",
      leaderboardEntries: [
        {
          rank: 1,
          tier: "challenger",
          team: "other-team",
          finishTimeMs: 91234,
          tasTag: "AI",
          replayId: "rpl_secret_village_R01",
          ksvxUrl: "/v1/replays/rpl_secret_village_R01/ksvx",
        },
      ],
      siteConfig: defaultCfg,
    });
    assert.equal(ttWarmupOtherHtml.includes("rpl_secret_village_R01"), false, "Stage 0 warmup must hide other teams' replay links");
    const lbKartEn = renderViewHtml("replays", {
      locale: "en",
      tasFilter: "all",
      nowMs: testNowMs,
      leaderboardExpanded: true,
      kartNames: kartNamesDoc.names,
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-01", finishTimeMs: 91234, tasTag: "AI", kartId: "saberv1" },
      ],
      siteConfig: defaultCfg,
    });
    assert.ok(
      lbKartEn.includes('<span class="lb-kart-name">Saber V1</span>'),
      "en leaderboard must use the latin official kart name"
    );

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
      "techHubTabs",
      "赛制与赛道",
      "模型安全",
      "物理引擎",
      "赛程",
      "12/11 – 12/21 (UTC+8)",
      "12/21 起长期常驻 (UTC+8) · 每月末结算并存档",
      "剩余 9 天 9 小时",
      "rulesEventsSection",
      "5 个常驻赛项",
      "rulesEventsTable",
      'data-event-id="tt_single"',
      'data-event-id="tt_popular"',
      'data-event-id="tt_all_141"',
      'data-event-id="battle_single"',
      'data-event-id="battle_popular"',
      "热门赛道最速",
      "热门赛道 8 车对抗",
      "rulesTierLadder",
      "rulesCoreSection",
      "核心规则",
      "16 毫秒",
      "氮气超载",
      "官方默认的速度档位",
      "合法车型随便选",
      "6 档段位",
      "32 强对抗升降级",
      "先免费跑一次计时赛摸底",
      "rulesStarInvitationalCard",
      "明星邀请赛 · 人类 vs AI 线上实时赛",
      "目前最短 8 毫秒",
      "32 毫秒",
      "榜单的「标记」列会写明每辆车的间隔",
      "分享给你喜欢的职业选手",
      "每日 20:00 (UTC+8)",
      "rulesTracksSection",
      "赛道范围",
      "popularTracksDisclosure",
      "popularTracksGrid",
      "热门赛道",
      "beach_R04",
      "forest_R04",
      "abyss_R01",
      "allSpeedTracksCatalog",
      "catalogDisclosure",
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
      "不提供任何原版美术、音频或密钥",
    ]) {
      assert.ok(rules.includes(token), `rules missing: ${token}`);
    }
    // Hidden events, weekly spotlight, classic 12-track section & redundant pool summary cards stay absent by default
    assert.equal((rules.match(/data-event-id="/g) || []).length, 5, "rules events table must render exactly 5 rows");
    assert.equal(rules.includes("rulesPoolCards"), false, "rules must not render redundant rulesPoolCards summary grid");
    for (const hiddenToken of [
      'data-event-id="tt_weekly_3"',
      'data-event-id="tt_classic_12"',
      'data-event-id="tt_hard_19"',
      'data-event-id="battle_classic_12"',
      'data-event-id="battle_hard_19"',
      "rulesWeeklySpotlight",
      "classicTracksGrid",
      "classicTracksCatalogNote",
      "hardTracksDisclosure",
      "hardTracksGrid",
      "weekly-tracks.json",
      "每周随机 3 图最速",
      "经典 12 图 8 车对抗",
      "困难 19 图 8 车对抗",
      "8 个常驻赛项",
      "四大核心赛道池",
    ]) {
      assert.equal(rules.includes(hiddenToken), false, `rules must hide ${hiddenToken}`);
    }
    assert.equal(rules.includes("event-cost"), false, "rules page must not render the removed per-event quota cost column");
    assert.equal(rules.includes("每队每日 100 点"), false, "rules page must not mention the daily 100-point submission quota");
    assert.equal(rules.includes("点/次") || rules.includes("点 / 次"), false, "rules page must not show per-submission quota costs (moved to #/quickstart)");
    assert.equal(rules.includes("KartSim"), false, "rules page must not mention KartSim");
    assert.equal(rules.includes("--board"), false, "rules page must not clutter human-facing tables/copy with CLI --board flags");
    assert.equal(rules.includes('class="track-id"'), false, "rules track lists must not clutter cards with visible internal track IDs");
    assert.equal(rules.includes('class="catalog-track-id"'), false, "rules 141 catalog must not clutter cards with visible internal track IDs");

    // Reversibility check: clearing hiddenBoardIds restores all 10 events, weekly spotlight, classic 12, hard 19 & popular tracks
    const rulesAll10 = renderViewHtml("rules", {
      nowMs: testNowMs,
      trackPools,
      weeklyTracks,
      hiddenBoardIds: new Set(),
      siteConfig: defaultCfg,
    });
    assert.equal((rulesAll10.match(/data-event-id="/g) || []).length, 10, "re-enabled rules must render all 10 events");
    for (const restoredToken of [
      "rulesWeeklySpotlight",
      "classicTracksGrid",
      "classicTracksCatalogNote",
      "hardTracksGrid",
      "popularTracksGrid",
      "desert_I02",
      "ice_I01",
      "village_I02",
      "mabi_R02",
      `href="${defaultCfg.repoBlob("arena/registry/weekly-tracks.json")}"`,
    ]) {
      assert.ok(rulesAll10.includes(restoredToken), `re-enabled rules missing ${restoredToken}`);
    }

    // Default #/quickstart opens the leftmost Model tab (`model` first, matching cobalt CTA); `human` tab opens zero-code Human guide cleanly
    const quickstart = renderViewHtml("quickstart", { siteConfig: defaultCfg });
    const quickstartHuman = renderViewHtml("quickstart", { guideTab: "human", siteConfig: defaultCfg });
    assert.ok(
      quickstart.indexOf('data-guide-tab="model"') < quickstart.indexOf('data-guide-tab="human"'),
      "quickstart tabs must place Model tab leftmost before Human tab"
    );
    assert.ok(
      quickstart.includes('data-guide-tab="model" aria-selected="true"') &&
        quickstart.includes('data-guide-tab="human" aria-selected="false"'),
      "quickstart must default to leftmost model tab"
    );
    for (const htok of [
      "参赛指南",
      'id="quickstartHeroSignupBtn"',
      'data-preset-division="human"',
      "报名明星邀请赛",
      'data-guide-tab="model" aria-selected="false"',
      'data-guide-tab="human" aria-selected="true"',
      "humanGuideSection",
      "零代码参与：明星邀请赛与观赛",
      "10 秒匿名报名并关注开赛通知",
      "从人类级到超人级",
    ]) {
      assert.ok(quickstartHuman.includes(htok), `quickstart human tab missing: ${htok}`);
    }
    const humanBodyOnly = quickstartHuman.slice(quickstartHuman.indexOf("humanGuideSection"));
    assert.equal(humanBodyOnly.includes("human-guide-actions"), false, "humanGuideSection must not render bottom action buttons");
    assert.equal(humanBodyOnly.includes('data-preset-division="human"'), false, "signup CTA belongs in quickstart page hero, not at the bottom of human sub-tab");
    assert.equal(quickstartHuman.includes("aiPromptSection"), false, "human guide tab must not clutter non-coders with AI CLI prompt");
    assert.equal(quickstartHuman.includes("quotaCostNote"), false, "human guide tab must not show model-submission quota note");
    for (const token of [
      "参赛指南",
      'id="quickstartHeroSignupBtn"',
      'data-preset-division="model"',
      "报名模型赛",
      "quickstartFlowSvg",
      "steps-3",
      "clientSupportCallout",
      "client-version-callout",
      "2026-11-26",
      "官方客户端",
      "城镇高速公路",
      "141 张竞速图",
      "aiPromptSection",
      "submissionContractSection",
      "deliverableFilesGrid",
      "limitsSpecDisclosure",
      "最终提交什么？",
      "quotaCostNote",
      "提交额度（每队每日 100 点）",
      "单图最速 1 点/次",
      "全竞速图最速 20 点/次",
      "城镇高速 8 车对抗 5 点/次",
      "sampler.mjs",
      "model.onnx",
      "manifest.json",
      "<h3>采样程序</h3>",
      "<h3>决策模型</h3>",
      "<h3>提交清单</h3>",
      '<div class="deliverable-file"><code>sampler.mjs / .wasm</code></div>',
      '<div class="deliverable-file"><code>model.onnx</code></div>',
      '<div class="deliverable-file"><code>manifest.json</code></div>',
      "quickstartSubmitGuide",
      "如何提交成绩？直接交给本地 AI 助手代劳",
      "前往报名并获取上传凭证 →",
      'href="#/security"',
      `href="${defaultCfg.repoBlob("arena/SUBMISSION-GUIDE.md")}"`,
      "workbenchPreviewSection",
      "wb-template-strip",
      "has-four-tabs",
      "starterTemplatesSection",
      'data-wb-template-btn="advanced"',
      "进阶 · 技巧与 KartSim 迁移",
      "本地工作台",
      "可在社区讨论区求助",
      "本地控制面板 + 3D 回放工坊",
      "训练控制面板",
      "3D 回放工坊",
      "基础车态",
      "一维测距",
      "前方路点",
      "俯视网格",
      "一键复制提示词",
      "data-copy-code",
      "https://github.com/p5hgryktp4/rekart-arena",
      "https://github.com/p5hgryktp4/rekart-arena/issues",
      "https://github.com/brownsugar/popkart-client-archive",
      "遇到任何阻碍或报错，请先前往 GitHub Issues",
      "init / prepare / verify / pack / upload",
      "arena/SUBMISSION-GUIDE.md",
      "准备本地赛道数据",
      "本地写规则或训 AI",
      "③ 提交评测",
      "标准提交（不加密，立即出分）",
      "硬件加密提交（包括主办方在内的任何人都无法查看或挪用模型，每 24 小时于每日 20:00 UTC+8 统一批处理出分）",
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
      "模型输出与循环状态",
      "按键间隔",
      "但也越难训练",
      "算力与体积上限",
      "明星邀请赛",
      "只满足上一行的耗时上限还不够",
      "256 KB",
      "64 KB",
      "99% 不超过 5 毫秒",
      "50 亿次乘加",
      "128 MB",
      "ONNX",
      "1 亿次乘加",
      "60 毫秒",
      "64 MB",
      "precompute.onnx",
      "模板 02 · 模仿学习入门",
      "01_rule_bot",
      "02_bc_imitation",
      "03_rl_vecenv",
      `href="${defaultCfg.repoBlob("arena/README.md")}"`,
      `href="${defaultCfg.repoBlob("arena/byoa/BYOA-SCHEMA.md")}"`,
    ]) {
      assert.ok(quickstart.includes(token), `quickstart missing: ${token}`);
    }
    assert.equal(quickstart.includes("workbenchPreviewDisclosure"), false, "visual workbench preview must stay directly open instead of collapsed");
    assert.equal(quickstart.includes("workbench-dots"), false, "fake macOS 3-dot window chrome must stay removed");
    assert.equal(quickstart.includes("LOCAL WORKBENCH"), false, "workbench topbar must be localized instead of hardcoded English");
    assert.equal(quickstart.includes("modelFriendlyBanner"), false, "redundant modelFriendlyBanner above prompt must stay removed");
    assert.equal(quickstart.includes("engineSpeedCallout"), false, "off-topic engineSpeedCallout wall must stay removed from quickstart");
    assert.equal(quickstart.includes("quickstartSubmitLinks"), false, "5-link bar beneath prompt box must stay removed");
    assert.equal(quickstart.includes("modelGuideActions"), false, "signup CTA belongs in quickstart page hero, not at the bottom of model sub-tab");
    assert.equal(quickstart.includes("本地一键检查"), false, "quickstart 3-step flowchart must omit 本地一键检查");
    // Quota note follows the same reversible board-hide source as the rules events table
    assert.ok(
      quickstart.includes("热门赛道最速 5 点/次") && quickstart.includes("热门赛道 8 车对抗 5 点/次"),
      "quickstart quota note must show popular tracks event costs by default"
    );
    assert.equal(
      quickstart.includes("每周随机 3 图最速 2 点/次") || quickstart.includes("困难图随机最速 5 点/次"),
      false,
      "quickstart quota note must hide hidden-board costs by default"
    );
    const quickstartAll10 = renderViewHtml("quickstart", { hiddenBoardIds: new Set(), siteConfig: defaultCfg });
    assert.ok(
      quickstartAll10.includes("每周随机 3 图最速 2 点/次") &&
        quickstartAll10.includes("经典竞速随机最速 5 点/次") &&
        quickstartAll10.includes("困难图随机最速 5 点/次") &&
        quickstartAll10.includes("热门赛道最速 5 点/次"),
      "re-enabled quickstart quota note must show all 10 event costs"
    );
    // Dynamic Workbench + 3 Starter Templates integration across rule / bc / rl + sampler & camera switches
    const qsRule = renderViewHtml("quickstart", { guideTab: "model", workbenchTemplate: "rule", siteConfig: defaultCfg });
    assert.ok(qsRule.includes('data-active-template="rule"') && qsRule.includes("196 km/h") && qsRule.includes("纯规则版"), "rule template must dynamically drive workbench KPIs and replay");
    const qsBc = renderViewHtml("quickstart", { guideTab: "model", workbenchTemplate: "bc", workbenchCam: "top", siteConfig: defaultCfg });
    assert.ok(qsBc.includes('data-active-template="bc"') && qsBc.includes('data-active-cam="top"') && qsBc.includes("94.2%") && qsBc.includes("221 km/h"), "bc template + top camera must dynamically drive workbench preview");
    const qsRlGrid = renderViewHtml("quickstart", { guideTab: "model", workbenchTemplate: "rl", workbenchSamplerIdx: 3, workbenchCam: "free", siteConfig: defaultCfg });
    assert.ok(qsRlGrid.includes('data-active-sampler="3"') && qsRlGrid.includes('data-active-cam="free"') && qsRlGrid.includes("+412.6"), "rl template + grid sampler + free camera must render dynamically");
    assert.equal(quickstart.includes("quickstartMigrationDisclosure"), false, "standalone KartSim disclosure must stay folded into workbench 4th tab");
    const qsAdv = renderViewHtml("quickstart", { guideTab: "model", workbenchTemplate: "advanced", siteConfig: defaultCfg });
    assert.ok(
      qsAdv.includes('data-active-template="advanced"') &&
        qsAdv.includes('id="workbenchAdvancedPanel"') &&
        qsAdv.includes('id="discordTechniquesSection"') &&
        qsAdv.includes("进阶交流：漂移、连喷与氮气衔接技巧") &&
        qsAdv.includes("来 Discord 和其他参赛者交流") &&
        qsAdv.includes(`href="${defaultCfg.discordUrl}"`) &&
        qsAdv.includes("接口与按键空间一致") &&
        qsAdv.includes("核心物理机制高度一致") &&
        qsAdv.includes("高速并行仿真，短时微调即可适应"),
      "4th workbench tab (advanced) must house both discordTechniquesSection and KartSim migration content"
    );
    const flowStepsMatch = quickstart.match(/id="quickstartFlowSvg"[\s\S]*?<\/section>/);
    assert.ok(flowStepsMatch && (flowStepsMatch[0].match(/class="flow-step(?:\s|")/g) || []).length === 3, "quickstart flowchart must render exactly 3 steps");
    const quickstartWithoutPre = quickstart.replace(/<pre[\s\S]*?<\/pre>/g, "");
    for (const leaked of ["init --demo", "minimal_state", "lidar_1d", "waypoints_ego", "grid_2d", "node arena/cli/rekart-arena.mjs dashboard", "127.0.0.1:4180"]) {
      assert.equal(quickstartWithoutPre.includes(leaked), false, `quickstart human UI must not expose internal ID/CLI/port ${leaked} outside AI prompt`);
    }
    assert.equal(quickstart.includes("quickstartSpeedChart"), false, "quickstart must not render removed KartSim speed chart");
    const qsMigrationMatch = qsAdv.match(/<section[^>]*id="quickstartMigrationSection"[\s\S]*?<\/section>/);
    assert.ok(qsMigrationMatch, "quickstartMigrationSection missing inside 4th workbench tab");
    assert.ok(
      qsMigrationMatch[0].includes(`href="${defaultCfg.repoBlob("arena/starter-kit/KARTSIM-BYOE.md")}"`),
      "quickstartMigrationSection must link to arena/starter-kit/KARTSIM-BYOE.md"
    );
    assert.equal(
      qsMigrationMatch[0].includes('href="#/engine"'),
      false,
      "quickstartMigrationSection must not duplicate #/engine CTA"
    );
    assert.ok(
      quickstart.includes('class="client-official-link"') &&
        quickstart.includes('href="https://popkart.tiancity.com/"') &&
        quickstart.includes('class="client-official-link client-archive-link"') &&
        quickstart.includes('href="https://github.com/brownsugar/popkart-client-archive"') &&
        quickstart.includes('rel="noopener noreferrer nofollow"') &&
        quickstart.includes(getLocaleBundle("zh").quickstart.clientVersionCallout.titleLinkLabel) &&
        quickstart.includes(getLocaleBundle("zh").quickstart.clientVersionCallout.archiveLinkLabel),
      "#/quickstart clientSupportCallout must link compatible official classic PC client and brownsugar/popkart-client-archive with rel=nofollow and non-affiliation disclaimer"
    );
    for (const loc of SUPPORTED_LOCALES) {
      const locPrompt = getLocaleBundle(loc).quickstart.buildAiPrompt(defaultCfg);
      assert.ok(
        locPrompt.includes(defaultCfg.issuesUrl) && locPrompt.includes(defaultCfg.clientArchiveUrl),
        `quickstart AI prompt (${loc}) must include GitHub Issues URL and client archive URL`
      );
      const locQuickstart = renderViewHtml("quickstart", { locale: loc, siteConfig: defaultCfg });
      assert.ok(
        locQuickstart.includes('href="https://github.com/brownsugar/popkart-client-archive"'),
        `quickstart (${loc}) clientSupportCallout must link to brownsugar/popkart-client-archive`
      );
    }
    assert.equal(/colab/i.test(quickstart), false, "quickstart must contain zero Colab references anywhere (including links)");
    assert.equal(fs.existsSync(path.resolve(__dirname, "..", "starter-kit", "02_bc_colab")), false, "platform-specific 02_bc_colab directory must stay removed");
    assert.equal(fs.existsSync(path.resolve(__dirname, "..", "starter-kit", "02_bc_imitation", "colab_quickstart.ipynb")), false, "Colab notebook must stay removed");
    const promptBoxMatch = quickstart.match(/<div class="code-box prompt-box">[\s\S]*?<\/div>/);
    assert.ok(promptBoxMatch && promptBoxMatch[0].includes("copy-prompt-btn"), "copy-prompt-btn must live inside .prompt-box top-right corner");
    assert.ok(
      quickstart.indexOf("quickstartHeroSignupBtn") < quickstart.indexOf("quickstartFlowSvg") &&
        quickstart.indexOf("quickstartFlowSvg") < quickstart.indexOf("clientSupportCallout") &&
        quickstart.indexOf("clientSupportCallout") < quickstart.indexOf("workbenchPreviewSection") &&
        quickstart.indexOf("workbenchPreviewSection") < quickstart.indexOf("starterTemplatesSection") &&
        quickstart.indexOf("starterTemplatesSection") < quickstart.indexOf("aiPromptSection") &&
        quickstart.indexOf("aiPromptSection") < quickstart.indexOf("submissionContractSection") &&
        quickstart.indexOf("deliverableFilesGrid") < quickstart.indexOf("limitsSpecDisclosure") &&
        quickstart.indexOf("limitsSpecDisclosure") < quickstart.indexOf("quickstartSubmitGuide"),
      "Quickstart sections must follow hero signup CTA -> 3-step flow -> prominent clientSupportCallout -> unified 4-tab workbench -> scrollable aiPrompt -> submissionContract (with submitGuide)"
    );

    // Custom siteConfig interpolates into quickstart prompt, Discord callout & doc links
    const customCfg = resolveSiteConfig({
      REKART_ARENA_GITHUB_URL: "https://github.com/demo-team/my-rekart",
      REKART_ARENA_SITE_URL: "https://demo.rekart.example",
      REKART_ARENA_DISCORD_URL: "https://discord.gg/customTechTalk",
    });
    const customQuickstart = renderViewHtml("quickstart", { guideTab: "model", workbenchTemplate: "advanced", siteConfig: customCfg });
    assert.ok(customQuickstart.includes("https://github.com/demo-team/my-rekart"));
    assert.ok(customQuickstart.includes("https://github.com/demo-team/my-rekart/issues"));
    assert.ok(customQuickstart.includes("https://github.com/demo-team/my-rekart/blob/main/arena/README.md"));
    assert.ok(customQuickstart.includes('href="https://discord.gg/customTechTalk"'));

    const security = renderViewHtml("security", { nowMs: testNowMs, siteConfig: defaultCfg });
    for (const token of [
      "techHubTabs",
      "securityStage0Notice",
      "阶段 0 提交方式提示：",
      "securityFlowSvg",
      "选择是否加密",
      "仅在开源评测机跑分",
      "仅输出成绩与回放",
      "长期保存 · 随时销毁",
      "包括主办方在内，任何人都无法挪用你的模型",
      "开源评测程序只做一件事：评测打分，不保存模型",
      "每辆车在独立沙盒里运行，全程断网",
      "两种提交方式使用同一套开源评测程序和同一个物理引擎",
      "每日 20:00 (UTC+8)",
      "securityVerifySteps",
      "怎么确认连主办方都挪用不了？3 步自行验证",
      "检查开源代码，算出程序指纹",
      "密钥的使用条件已经永久锁定、不能再修改",
      "完全吻合后才在本地加密上传",
      "每天定时评测一次：32 强对抗赛常驻开放，模型照样拿不走",
      "硬件安全模块",
      "硬件签名验证",
      "开源原版镜像",
      "纯密文包",
      "4 轮",
      "8 车对抗",
      "一键彻底销毁",
      `href="${defaultCfg.repoBlob("arena/judge/SECURITY-PROOF.md")}"`,
      `href="${defaultCfg.repoBlob("arena/judge/Dockerfile.judge")}"`,
    ]) {
      assert.ok(security.includes(token), `security missing: ${token}`);
    }
    const securityStage1 = renderViewHtml("security", { nowMs: Date.parse("2026-12-22T10:00:00+08:00"), siteConfig: defaultCfg });
    assert.equal(securityStage1.includes("securityStage0Notice"), false, "Stage 1 security view must hide Stage 0 notice");
    for (const stale of ["同榜同分", "共用同一开源评测机", "两条通道共用同一套公开透明的评测程序", "可选硬件级加密托管", "只有开启硬件加密的提交，才由每日 20:00 UTC+8 定时启动的开源评测机评测"]) {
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
      "techHubTabs",
      "howItWorksDemo",
      "drivingDemoStage",
      'data-demo-canvas="main"',
      "AI 怎么像人一样开车？",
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
      "engineBenchChart",
      "实机模拟速度对比",
      "1×",
      "CPU 多核并行",
      "~20,000×",
      "GPU 超级并行",
      "~200,000×",
      "全部 141 张竞速赛道上通过严格的逐帧核验",
      "复刻度极高、结果稳定",
      "物理效果仍以官方原版客户端为准",
      "engineKsvxVerifySection",
      "如何对比物理引擎",
      "ksvx/v1.0",
      "24 列全量数据 · 任意频率",
      "中立对拍 · 零源码零挂钩",
      "3D 幽灵车对比 · 欢迎提交差异报告",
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
    const benchBlock = engine.match(/<div class="engine-bench-box" id="engineBenchBox"[\s\S]*?<\/article>/)?.[0] || "";
    assert.ok(benchBlock.includes('id="engineBenchChart"'), "engineBenchBox must render #engineBenchChart bar chart");
    assert.equal((benchBlock.match(/class="engine-bench-row /g) || []).length, 3, "engineBenchChart must render 3 order-of-magnitude bars");
    for (const removedBench of ["2 ms (500 Hz)", "ReKart 单核实测", "ReKart 8 核并行", "NVIDIA L4", "~2,702×", "子步/秒", "Apple M4 Pro", "B=22,272", "实测环境：", "对数刻度", "Log₁₀"]) {
      assert.equal(benchBlock.includes(removedBench), false, `engineBenchBox must omit removed verbose token: ${removedBench}`);
    }
    assert.ok(benchBlock.includes("width: 10.0000%;") && benchBlock.includes("width: 100.0000%;"), "engineBenchChart must use linear proportion (10% and 100%)");
    assert.ok(
      engine.indexOf("howItWorksDemo") < engine.indexOf("engineRekartSection") &&
        engine.indexOf("engineRekartSection") < engine.indexOf("engineKsvxVerifySection") &&
        engine.indexOf("engineKsvxVerifySection") < engine.indexOf("engineReleasesSection") &&
        engine.indexOf("engineReleasesSection") < engine.indexOf("engineMigrationPointer"),
      "engine page must order 3D Driving Demo -> ReKart High-Speed Engine -> How to Compare Physics Engines -> Engine Version & Hash -> KartSim Migration Pointer"
    );
    assert.equal(
      engine.includes("engineMigrationSection"),
      false,
      "engine page must not duplicate the full KartSim migration section (single source on #/quickstart)"
    );
    assert.ok(
      engine.includes('id="engineKsvxSampleBtn" data-export-sample-ksvx') &&
        engine.includes('id="engineKsvxStatus"'),
      "engine page must provide direct sample .ksvx export button with visible status feedback"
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
      "engineMigrationPointer",
      "已有 KartSim 模型？",
      "查看模型赛迁移说明 →",
    ]) {
      assert.ok(engine.includes(migrationToken), `engine missing migration pointer: ${migrationToken}`);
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
      "`weekly_tt`、`classic_tt`、`hard_tt`、`battle_classic` 与 `battle_hard`",
      "`popular_tt`",
      "`battle_popular`",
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

    const allViewIds = [...new Set([...PORTAL_ROUTES.map((r) => r.id), ...TECH_HUB_ROUTES.map((r) => r.id)])];
    const renderedViews = SUPPORTED_LOCALES.flatMap((locale) =>
      allViewIds.flatMap((id) =>
        id === "quickstart"
          ? [
              { key: "quickstart:model", locale, html: renderViewHtml(id, { locale, guideTab: "model" }) },
              { key: "quickstart:human", locale, html: renderViewHtml(id, { locale, guideTab: "human" }) },
            ]
          : [{ key: id, locale, html: renderViewHtml(id, { locale }) }]
      )
    );
    const renderedAll = renderedViews.map((view) => view.html).join("\n");
    const proseWithoutDocFilenames = renderedAll
      .replaceAll("BYOA-SCHEMA.md", "")
      .replaceAll("KARTSIM-BYOE.md", "");

    const forbiddenEverywhere = [
      "15 点/次",
      "15 点 / 次",
      "15 pts / run",
      "15포인트",
      "100 点提交额度",
      "每日 100 点额度",
      "100 pts/day",
      "100 daily compute points",
      "매일 100포인트를 받으며",
      "매일 100포인트,",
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
      "手速",
      "观察频率",
      "观察与手速",
      "每秒最多观察",
      "key-rate",
      "Key-Rate",
      "observations per second",
      "observation and key",
      "is capped too",
      "the AI is capped",
      "입력 속도",
      "입력 상한",
      "입력 빈도 제한",
      "관측",
      "공정한 인간",
      "공정성을 위해",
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

    // Quota-cost copy must stay on #/quickstart model tab only — guard every other zh surface for both slash
    // spacings (replaces the four bare unspaced pins removed from forbiddenEverywhere after the cost-format
    // normalization, and covers the gap left by the en/ko-only quotaLeakPatterns loop in test 8)
    for (const view of renderedViews) {
      if (view.locale === "zh" && view.key !== "quickstart:model") {
        assert.equal(
          view.html.includes("点/次") || view.html.includes("点 / 次"),
          false,
          `[zh/${view.key}] quota cost copy must stay on #/quickstart model tab`
        );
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
      assert.ok(defaultSiteCfg.includes("https://github.com/brownsugar/popkart-client-archive"));
      assert.ok(defaultSiteCfg.includes("DEFAULT_CLIENT_ARCHIVE_URL"));
      assert.ok(defaultSiteCfg.includes("clientArchiveUrl"));

      const servedPools = JSON.parse((await httpGet(defaultPort, "/track-pools.json")).body.toString("utf8"));
      assert.equal(servedPools.allNormalRaceTracks.count, 141);
      assert.equal(servedPools.hardRandomPool.count, 19);
      assert.equal(servedPools.popularPool.count, 22);
      assert.equal(servedPools.clientSupport.highestVerifiedReleaseDate, "2026-11-26");

      const servedWeekly = JSON.parse((await httpGet(defaultPort, "/weekly-tracks.json")).body.toString("utf8"));
      assert.equal(servedWeekly.tracksPerWeek, 3);
      assert.equal(servedWeekly.currentWeek.tracks.length, 3);

      const blockedPaths = [
        "/browser-lab.js",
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
    const customQqGroup = "987654321";
    const customServer = createPortalServer({
      env: {
        REKART_ARENA_GITHUB_URL: `${customGithub}/`,
        REKART_ARENA_SITE_URL: `${customSite}/`,
        REKART_ARENA_DISCORD_URL: `${customDiscord}/`,
        REKART_ARENA_TURNSTILE_SITE_KEY: customTurnstileKey,
        REKART_ARENA_QQ_GROUP: customQqGroup,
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
      assert.ok(customSiteCfg.includes(customQqGroup), "custom /site-config.js missing custom qqGroup");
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

      // CLI --export-static with --github-url, --site-url, --discord-url, --turnstile-site-key & --qq-group overrides
      const cliGithub = "https://github.com/cli-org/arena-cli";
      const cliSite = "https://cli.rekart.racing";
      const cliDiscord = "https://discord.gg/cliChat";
      const cliTurnstileKey = "0x4AAAAAAA_cli_turnstile_key";
      const cliQqGroup = "555666777";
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
          "--qq-group",
          cliQqGroup,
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
      assert.ok(cliCfg.includes(cliQqGroup));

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
    // Quota/point-cost copy must exist ONLY on #/quickstart model tab (D-REKART-ARENA-QUOTA-NOTE-TO-GUIDE)
    const quotaLeakPatterns = {
      zh: ["点/次", "点 / 次", "每日 100 点", "额度"],
      en: ["pt / run", "pts /", "pts/day", "100 pts", "compute points"],
      ko: ["포인트"],
    };
    // Every locale renders all 7 views with distinct localized headings, hour-accurate countdowns, 6 tiers, 141 catalog & 2026-11-26 callout
    for (const [locale, expectedByRoute] of [
      [
        "en",
        {
          overview: ["ReKart Arena AI Racing Open", "Sign Up Now", "homeShowcaseVideo", "homeShowcaseCaption", 'src="./media/arena-intro-en.mp4"', 'poster="./media/arena-intro-en-poster.jpg"', "8-kart battles, Day 60 Human vs AI", "Official Intro Video", "homeTracksSplit", "Two Competition Divisions", "Celebrity Invitational (Human vs AI)", "human-level to superhuman", "Model Division (AI vs AI)", "Discuss and share feedback in", "GitHub Discussions", "Discord", "https://discord.gg/drfAbpUkv2", "Season Schedule", "Ongoing Open Season", "9d 9h left", "Starts in 9d 9h", "scheduleInvitationalStrip", "Celebrity Invitational", "Model Privacy: Nobody", "Physics Engine &amp; How AI Drives"],
          leaderboard: ["Sign Up / Sign In", "Stage 0 warmup Time Trials accept anonymous submissions", "cleared when Stage 1 begins", "replace your model anytime, or destroy it with one click", "Register / Sign In", "Send 6-Digit Code", "Sign in with GitHub (Optional) →", "We never store or display your email address or GitHub username on this site"],
          replays: ["Leaderboards &amp; Replays", "3 Time Trials &amp; 2 8-Car Battles", "5 Boards", "tasRuleNote", "How TAS Is Tagged", "+0.45 m lateral, +2.5° yaw", "Show Boards", "Challenger", "Popular Tracks", "All 141", "Expressway Battle", "Full rules &amp; tiers →", "leaderboardKsvFootnote", "<code>.ksvx</code>", "<code>.ksv</code>", "replaysTracksSection", "Track Pools", "popularTracksDisclosure", "catalogDisclosure", "Showing 141 / 141 speed tracks", "replaysKsvxWorkbench", "Export Sample .ksvx", 'class="ksvx-links"', "at any sampling frequency", "KSVX-SPEC.md", "replaysOriginalGameNotice", ".ksv", 'href="https://popkart.tiancity.com/"', 'rel="noopener noreferrer nofollow"', "China mainland", "Non-Affiliation Notice"],
          rules: ["Rules &amp; Track Pools", "techHubTabs", "popularTracksDisclosure", "catalogDisclosure", "Schedule", "rulesStarInvitationalCard", "Celebrity Invitational", "The race advances in 8 ms steps", "from human-level to superhuman", "5 Permanent Events", "Track Pools", "UTC+8", "32-Slot Battle Promotion", "Popular Tracks", "Village Expressway", "Showing 141 / 141 speed tracks", "with both .ksvx and .ksv downloads", "rulesComplianceSection", "Copyright &amp; Compliance Boundaries"],
          quickstart: ["How to Join", "client-version-callout", "steps-3", "2026-11-26", "Official Client", "One-Click Prompt for Your Local AI Assistant", "Standard upload (unencrypted, scored immediately)", "Hardware-encrypted upload", "do not choose a default for me", "submissionContractSection", "limitsSpecDisclosure", "What Do You Actually Submit?", "Key Interval", "harder training", "cannot keep up in real time cannot enter", "quotaCostNote", "Submission quota (100 pts/team/day)", "Single Track Best 1 pt / run", "All Speed Tracks 20 pts / run", "Village Expressway 8-Car Battle 5 pts / submit", "sampler.mjs", "model.onnx", "manifest.json", "quickstartSubmitGuide", "How to Submit Scores? Let Your Local AI Assistant Handle It", "Register &amp; Get Upload Token →", "workbenchPreviewSection", "Training Control Panel", "3D Replay Studio", "Compact State", "Advanced · Skills &amp; KartSim Migration"],
          security: ["Model Security", "techHubTabs", "securityStage0Notice", "Nobody—Not Even Organizers—Can Repurpose Your Model", "20:00 (UTC+8)", "How to Verify Even Organizers Cannot Misuse Your Model in 3 Steps", "One Scoring Batch a Day: 32-Slot Battles Stay Open and Your Model Still Can't Be Misused", ".ksvx / .ksv"],
          engine: ["Physics Engine", "techHubTabs", "howItWorksDemo", "How Does AI Drive Like a Human?", "engineRekartSection", "ReKart High-Speed Training Engine", "High-Speed Compiled Headless Core", "engineBenchChart", "CPU Multi-Core", "~20,000×", "GPU Massive Parallel", "~200,000×", "engineKsvxVerifySection", "How to Compare Physics Engines", ".ksvx", "Full command usage and parameter reference", "engineMigrationPointer"],
        },
      ],
      [
        "ko",
        {
          overview: ["ReKart Arena AI 레이싱 오픈 대회", "지금 참가 신청", "homeShowcaseVideo", "homeShowcaseCaption", 'src="./media/arena-intro-ko.mp4"', 'poster="./media/arena-intro-ko-poster.jpg"', "8인 대결, 개막 60일차 인간 대 AI", "공식 소개 영상", "homeTracksSplit", "두 가지 참가 부문", "스타 인비테이셔널 (인간 vs AI)", "인간급부터 초인급", "모델 부문 (AI vs AI)", "GitHub 토론 게시판", "의견을 나누고 제안을 남겨주세요.", "Discord", "https://discord.gg/drfAbpUkv2", "대회 일정", "상시 오픈 시즌", "9일 9시간 남음", "9일 9시간 후 시작", "scheduleInvitationalStrip", "스타 인비테이셔널", "모델 프라이버시 보호", "물리 엔진 &amp; AI 주행 원리"],
          leaderboard: ["참가 신청 / 로그인", "단계 0 워밍업 타임어택은 암호화 없이 제출 즉시 채점되는 방식으로 익명 제출할 수 있으며", "단계 1 시작 시 기록이 초기화됩니다", "영구 파기할 수 있습니다", "6자리 인증 코드 보내기", "GitHub으로 로그인 (선택) →", "저장되거나 웹사이트에 공개되지 않으며"],
          replays: ["순위표 및 리플레이", "타임어택 3종 · 8인 대결 2종 실시간 순위표", "5개 순위표", "tasRuleNote", "TAS 판정 기준", "우측 0.45m 이동, 2.5° 회전", "순위표 펼치기", "챌린저", "인기 트랙", "전체 141", "고가 대결", "전체 규정 · 티어 보기 →", "leaderboardKsvFootnote", "<code>.ksvx</code>", "<code>.ksv</code>", "replaysTracksSection", "트랙 목록", "popularTracksDisclosure", "catalogDisclosure", "141 / 141개 스피드 트랙 표시 중", "replaysKsvxWorkbench", "샘플 .ksvx 내보내기", 'class="ksvx-links"', "임의 샘플링 주파수", "KSVX-SPEC.md", "replaysOriginalGameNotice", ".ksv", 'href="https://popkart.tiancity.com/"', 'rel="noopener noreferrer nofollow"', "중국 본토", "비공식 면책 안내"],
          rules: ["규정 및 트랙 풀", "techHubTabs", "popularTracksDisclosure", "catalogDisclosure", "일정", "rulesStarInvitationalCard", "스타 인비테이셔널", "8밀리초마다 한 걸음씩 진행", "인간급부터 초인급", "5개 상시 종목", "트랙 목록", "UTC+8", "32강 대결 승강전", "인기 트랙", "빌리지 고가의 질주", "141 / 141개 스피드 트랙 표시 중", ".ksvx / .ksv 리플레이 다운로드", "rulesComplianceSection", "저작권 및 컴플라이언스 경계"],
          quickstart: ["참가 안내", "client-version-callout", "steps-3", "2026-11-26", "클래식 PC 공식 클라이언트", "로컬 AI 도우미용 원클릭 프롬프트", "표준 제출(암호화 없음, 즉시 채점)", "하드웨어 암호화 제출", "임의로 기본값을 선택하지 마세요", "submissionContractSection", "limitsSpecDisclosure", "무엇을 제출하나요?", "키 결정 주기", "훈련은 더 어려워짐", "실시간 속도를 따라오지 못하는 모델은 출전할 수 없습니다", "quotaCostNote", "제출 한도(팀당 매일 100포인트)", "단일 트랙 최속 1포인트 / 회", "전체 스피드 트랙 최속 20포인트 / 회", "빌리지 고가 8인 대결 5포인트 / 회", "sampler.mjs", "model.onnx", "manifest.json", "quickstartSubmitGuide", "로컬 AI 도우미에게 맡기세요", "참가 신청 및 업로드 토큰 발급 →", "workbenchPreviewSection", "훈련 제어판", "3D 리플레이 스튜디오", "기본 차체 상태", "심화 · 주행 기법 · KartSim 이식"],
          security: ["모델 보안", "techHubTabs", "securityStage0Notice", "주최측을 포함한 누구도 모델을 전용할 수 없습니다", "20:00 (UTC+8)", "주최측도 전용할 수 없음을 참가자가 직접 3단계로 검증하는 방법", "매일 1회 일괄 채점: 32강 대결이 상시 열려도 모델은 가져갈 수 없습니다", ".ksvx / .ksv"],
          engine: ["물리 엔진", "techHubTabs", "howItWorksDemo", "AI는 어떻게 사람처럼 운전할까요?", "engineRekartSection", "ReKart 초고속 훈련 엔진", "고속 컴파일형 헤드리스 훈련 코어", "engineBenchChart", "CPU 멀티코어 병렬", "~20,000×", "GPU 대규모 병렬", "~200,000×", "engineKsvxVerifySection", "물리 엔진 비교 방법", ".ksvx", "전체 명령 사용법과 옵션 설명", "engineMigrationPointer"],
        },
      ],
    ]) {
      const bundle = getLocaleBundle(locale);
      assert.equal(bundle.routes.length, 5);
      assert.equal(bundle.techTabs.length, 3);
      assert.equal(bundle.rules.classicTracks.length, 12);
      assert.equal(bundle.rules.hardTracks.length, 19);
      assert.equal(bundle.rules.popularTracks.length, 22);
      assert.equal(bundle.tiers.length, 6);
      for (const [routeId, tokens] of Object.entries(expectedByRoute)) {
        const html = renderViewHtml(routeId, {
          locale,
          nowMs: fixedNowMs,
          siteConfig: cfg,
          registeredTeams: [],
          trackPools,
          weeklyTracks,
          guideTab: routeId === "quickstart" ? "model" : undefined,
        });
        for (const tok of tokens) {
          assert.ok(html.includes(tok), `[${locale}/${routeId}] missing expected text: ${tok}`);
        }
        if (routeId === "overview") {
          for (const badHome of ["8ms", "16ms", "32ms", "8 ms", "16 ms", "32 ms", "8밀리초", "16밀리초", "32밀리초"]) {
            assert.equal(html.includes(badHome), false, `[${locale}/overview] homepage must not contain technical timing jargon: ${badHome}`);
          }
        }
        if (routeId !== "replays" && routeId !== "quickstart") {
          assert.equal(
            html.includes("popkart.tiancity.com"),
            false,
            `[${locale}/${routeId}] official game URL must appear only on #/replays and #/quickstart`
          );
        }
        if (routeId === "quickstart") {
          const advHtml = renderViewHtml("quickstart", { locale, guideTab: "model", workbenchTemplate: "advanced", siteConfig: cfg });
          const advExpected =
            locale === "en"
              ? ["discordTechniquesSection", "Master Drifting", "Join Discord to talk with other competitors", "https://discord.gg/drfAbpUkv2", "quickstartMigrationSection", "Already Have a KartSim Model?"]
              : ["discordTechniquesSection", "드리프트", "Discord에서 다른 참가자들과 AI에게 드리프트·연속 부스터 기술을 가르치는 방법을 함께 나눠 보세요", "https://discord.gg/drfAbpUkv2", "quickstartMigrationSection", "기존 KartSim 모델이 있나요?"];
          for (const tok of advExpected) {
            assert.ok(advHtml.includes(tok), `[${locale}/quickstart:advanced] missing expected text: ${tok}`);
          }
          const humanHtml = renderViewHtml("quickstart", { locale, guideTab: "human", siteConfig: cfg });
          const humanLeak = quotaLeakPatterns[locale].filter((p) => humanHtml.includes(p));
          assert.equal(
            humanLeak.length,
            0,
            `[${locale}/quickstart:human] quota copy must stay on the model tab only: ${humanLeak.join(", ")}`
          );
        } else {
          const leak = quotaLeakPatterns[locale].filter((p) => html.includes(p));
          assert.equal(
            leak.length,
            0,
            `[${locale}/${routeId}] quota copy must stay on #/quickstart model tab: ${leak.join(", ")}`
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

    // P0.2: leaderboard 3-state machine (beforeAll / phase0 / phase1) across all 5 visible boards & 3 locales
    // TT boards: the TAS filter control fully replaces the stage-head badge in EVERY stage
    // (user decision 2026-12-12); battle boards keep waitingPrefix -> liveSeasonTag badges.
    for (const [locale, expectLiveBadge, expectWaitBadge, expectLiveEmptyTitle] of [
      ["zh", "常驻打榜中 · 每月末结算并存档", "阶段 1 正式开赛后开启", "常驻赛季开放报名中 · 暂未有公开报名记录"],
      ["en", "Live · Monthly Standings", "Opens at Stage 1 launch", "Ongoing Season Open · No Public Entrants Yet"],
      ["ko", "상시 운영 중 · 월간 확정", "단계 1 정식 개막 후 오픈", "상시 시즌 참가 접수 중 · 등록된 참가자가 아직 없습니다"],
    ]) {
      // TT boards across all 3 stages: filter control present, stage badge absent
      for (const [stageName, nowMs] of [["beforeAll", beforeAll9h], ["phase0", phase0Ms], ["phase1", phase1Ms]]) {
        for (const boardId of ["tt_single", "tt_popular", "tt_all_141"]) {
          const lbTt = renderViewHtml("replays", { locale, nowMs, activeBoardId: boardId, trackPools, weeklyTracks, siteConfig: cfg });
          assert.ok(lbTt.includes('data-tas-filter="all"'), `[${locale}/${boardId}/${stageName}] TT board missing TAS filter control`);
          assert.equal(lbTt.includes("lb-stage-badge"), false, `[${locale}/${boardId}/${stageName}] TT board must never render a stage badge`);
        }
      }

      // beforeAll battle: top-right CTA button replaces legacy stage badge
      const lbPreBat = renderViewHtml("replays", { locale, nowMs: beforeAll9h, activeBoardId: "battle_single", trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(lbPreBat.includes('id="battleReplaysCtaLink"'), `[${locale}] beforeAll battle stage-head CTA missing`);
      assert.equal(lbPreBat.includes("lb-stage-badge"), false, `[${locale}] battle stage-head must replace legacy badge with CTA button`);

      // phase0 battle: top-right CTA button; removed TAS toolbar must never come back
      const lbP0Bat = renderViewHtml("replays", { locale, nowMs: phase0Ms, activeBoardId: "battle_single", trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(lbP0Bat.includes('id="battleReplaysCtaLink"'), `[${locale}] phase0 battle stage-head CTA missing`);
      assert.equal(lbP0Bat.includes("lb-toolbar"), false, `[${locale}] battle board must not render removed TAS toolbar`);

      // phase1: ALL 5 visible boards never show waitingPrefix + Stage 1 empty teams title on #/leaderboard;
      // battle boards keep top-right CTA button in stage-head
      const signupP1 = renderViewHtml("leaderboard", { locale, nowMs: phase1Ms, trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(signupP1.includes(expectLiveEmptyTitle), `[${locale}] phase1 empty teams title missing on #/leaderboard`);
      for (const boardId of [
        "tt_single",
        "tt_popular",
        "tt_all_141",
        "battle_single",
        "battle_popular",
      ]) {
        const lbP1 = renderViewHtml("replays", { locale, nowMs: phase1Ms, activeBoardId: boardId, trackPools, weeklyTracks, siteConfig: cfg });
        assert.equal(lbP1.includes(expectWaitBadge), false, `[${locale}/${boardId}] phase1 must never show waitingPrefix`);
        if (boardId.startsWith("battle_")) {
          assert.ok(lbP1.includes('id="battleReplaysCtaLink"'), `[${locale}/${boardId}] phase1 battle CTA button missing`);
          assert.equal(lbP1.includes("lb-stage-badge"), false, `[${locale}/${boardId}] battle board must not render legacy stage badge`);
        }
      }

      // Explicit competitionStarted override still works
      const lbOverride = renderViewHtml("replays", {
        locale,
        nowMs: beforeAll9h,
        competitionStarted: true,
        activeBoardId: "battle_popular",
        siteConfig: cfg,
      });
      assert.ok(lbOverride.includes('id="battleReplaysCtaLink"') && lbOverride.includes('data-open-battle-replays="battle_popular"'), `[${locale}] explicit competitionStarted=true override failed`);
    }

    // P0.6 + P0.7 + P1 + P2 on #/rules across locales
    for (const locale of SUPPORTED_LOCALES) {
      const rulesP0 = renderViewHtml("rules", { locale, nowMs: phase0Ms, trackPools, weeklyTracks, siteConfig: cfg });
      const rulesP1 = renderViewHtml("rules", { locale, nowMs: phase1Ms, trackPools, weeklyTracks, siteConfig: cfg });
      assert.ok(rulesP0.includes("1–4") && rulesP0.includes("5–8") && rulesP0.includes("25–32"), `[${locale}] rules gauntlet missing clear 1–4 / 5–8 / 25–32 promotion rules`);
      assert.equal(rulesP0.includes("8−K"), false, `[${locale}] rules gauntlet should use plain language instead of algebra variable 8−K`);
      assert.equal(rulesP0.includes('id="classicTracksCatalogNote"'), false, `[${locale}] hidden classic 12 note must stay hidden`);
      assert.equal(rulesP0.includes('id="rulesWeeklySpotlight"'), false, `[${locale}] hidden weekly spotlight must stay hidden`);
      assert.equal((rulesP0.match(/data-event-id="/g) || []).length, 5, `[${locale}] rules must render 5 visible events`);
      assert.equal(rulesP0.includes("rulesPoolCards"), false, `[${locale}] rules must omit redundant rulesPoolCards`);
      assert.ok(rulesP0.includes('id="popularTracksDisclosure"') && rulesP0.includes('id="catalogDisclosure"'), `[${locale}] rules track lists must be neatly collapsible`);
      assert.equal(rulesP0.includes('id="hardTracksDisclosure"'), false, `[${locale}] hidden hard 19 disclosure must stay hidden by default`);
      const rulesReenabled = renderViewHtml("rules", { locale, nowMs: phase0Ms, trackPools, weeklyTracks, hiddenBoardIds: new Set(), siteConfig: cfg });
      assert.ok(rulesReenabled.includes('id="hardTracksDisclosure"') && rulesReenabled.includes('id="popularTracksDisclosure"'), `[${locale}] re-enabled rules must show both hard 19 and popular track disclosures`);
      assert.ok(rulesReenabled.includes(`href="${cfg.repoBlob("arena/registry/weekly-tracks.json")}"`), `[${locale}] re-enabled rules missing weekly-tracks.json`);
      assert.ok(rulesReenabled.includes('id="classicTracksCatalogNote"'), `[${locale}] re-enabled rules missing classic 12 vs 141 note`);
      assert.ok(rulesReenabled.includes("desert_I02") && rulesReenabled.includes("ice_I01") && rulesReenabled.includes("village_I02"));
      assert.equal(rulesP0.includes("16 进 8") || rulesP0.includes("16-to-8") || rulesP0.includes("16강→8강"), false);
      assert.equal((rulesP0.match(/class="card core-rule-card"/g) || []).length, 4, `[${locale}] coreRules must have 4 deduplicated cards`);
      assert.ok(rulesP0.includes('id="catalogSearchInput"') && rulesP0.includes('aria-label="'), `[${locale}] catalogSearchInput missing aria-label`);
      if (locale === "zh") {
        assert.equal(rulesP1.includes("讨论期改规则自动顺延"), false, "phase1 rules must hide Stage 0 extension notice");
        assert.ok(rulesP0.includes("每日 20:00 (UTC+8) 连打 4 轮"));
      }
      if (locale !== "en") {
        assert.equal(rulesP0.includes('aria-label="difficulty '), false, `[${locale}] difficulty aria-label must be localized`);
      }
    }

    // P1 + P2: quickstart clean platform-agnostic template 2 path, engine scroll target & trimmed banner, replays localized mode & dynamic notices
    const qsZh = renderViewHtml("quickstart", { locale: "zh", guideTab: "model", siteConfig: cfg });
    assert.equal(/colab/i.test(qsZh), false, "quickstart must contain zero Colab references");
    assert.ok(qsZh.includes(`href="${cfg.repoTree("arena/starter-kit/02_bc_imitation")}"`), "template 2 must link generic 02_bc_imitation path");

    const engZh = renderViewHtml("engine", { locale: "zh", siteConfig: cfg });
    assert.ok(engZh.includes('id="engineKsvxSampleBtn" data-export-sample-ksvx'), "engine sample button must export sample .ksvx directly");
    const engDocBanner = engZh.match(/<div class="doc-banner">[\s\S]*?<\/div>/);
    assert.ok(engDocBanner && engDocBanner[0].includes("arena/verify-physics/README.md"));
    assert.equal(engDocBanner[0].includes("KSVX-SPEC.md"), false, "engine bottom doc-banner must not duplicate KSVX-SPEC.md");

    for (const [locale, expectedMode, expectedStatus, expectedAuth] of [
      ["zh", "计时赛", "已加载并导出示例录像 sample-demo.ksvx", "报名成功！"],
      ["en", "Time Trial", "Loaded and downloaded sample-demo.ksvx", "Registered!"],
      ["ko", "타임어택", "샘플 리플레이 sample-demo.ksvx를 로드하고 다운로드했습니다", "등록 완료!"],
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
    assert.equal(appSrc.includes("singleTrackSelectedBadge"), false, "dead singleTrackSelectedBadge lookup must be absent from app.js");
    assert.ok(
      appSrc.includes("renderScheduleSection(state, SITE_CONFIG, t);"),
      "rerenderSchedule must render full-width scheduleSection on overview"
    );
    for (const deadCss of [".speed-chart", ".is-kartsim", ".engine-note", ".engine-card", ".card-actions", ".col-kartsim", ".col-rekart", ".callout-card-stacked", ".video-showcase-tag", ".video-showcase-title-group", ".home-featured-grid", ".workbench-dots", ".event-cli-key", ".single-track-id-badge", ".workbench-cmd", ".workbench-url", ".track-id", ".catalog-track-id", ".pool-badge", ".tier-ladder-monthly", ".model-friendly-banner", ".client-inline-note", ".prompt-actions-row", ".model-guide-actions", ".human-guide-actions"]) {
      assert.equal(cssSrc.includes(deadCss), false, `styles.css must remove dead selector ${deadCss}`);
    }
    // Guard against leaked raw Markdown backticks outside <pre> prompt blocks and directional copy contradictions across all 3 locales
    for (const loc of SUPPORTED_LOCALES) {
      for (const r of ["overview", "leaderboard", "replays", "rules", "quickstart", "security", "engine"]) {
        for (const tab of r === "quickstart" ? ["model", "human"] : [undefined]) {
          const html = renderViewHtml(r, { locale: loc, nowMs: phase0Ms, siteConfig: cfg, trackPools, weeklyTracks, guideTab: tab });
          const withoutPre = html.replace(/<pre[\s\S]*?<\/pre>/g, "");
          assert.equal(/`[^`]+`/.test(withoutPre), false, `[${loc}/${r}] raw Markdown backticks must not leak into HTML outside <pre>`);
        }
      }
      const lb0 = renderViewHtml("replays", { locale: loc, nowMs: phase0Ms, leaderboardExpanded: true, siteConfig: cfg, trackPools, weeklyTracks });
      assert.equal(lb0.includes("(village_R01)"), false, `[${loc}/replays] singleTrackSelect must not append raw (village_R01) ID to visible option label`);
      assert.equal(/在下方完成|下方报名|signup below|register below|아래에서/.test(lb0), false, `[${loc}/replays] Stage 0 copy must not say "below" when signup sits on separate page`);
    }
    assert.ok(cssSrc.includes("--amber:") && cssSrc.includes("--band-py:"), "styles.css must define unified --amber and --band-py design tokens");
    assert.ok(/\.prompt-pre\s*\{[\s\S]*?max-height:\s*\d+px;[\s\S]*?overflow-y:\s*auto;/.test(cssSrc), "styles.css must cap .prompt-pre max-height with vertical scroll");
    // P2.7: en buildAiPrompt no backticks around (white-box) & meta.description parity
    const zhPrompt = getLocaleBundle("zh").quickstart.buildAiPrompt(cfg);
    const enPrompt = getLocaleBundle("en").quickstart.buildAiPrompt(cfg);
    const koPrompt = getLocaleBundle("ko").quickstart.buildAiPrompt(cfg);
    assert.equal(enPrompt.includes("`(white-box)`"), false, "en buildAiPrompt must not wrap (white-box) in backticks");
    assert.equal(zhPrompt.includes("阶段 0 热身期仅开放标准提交"), false, "zh prompt must not retain obsolete Stage 0 restriction");
    assert.equal(enPrompt.includes("Stage 0 warmup accepts Standard uploads only"), false, "en prompt must not retain obsolete Stage 0 restriction");
    assert.equal(koPrompt.includes("단계 0 워밍업 기간에는 표준 제출만 열려 있으며"), false, "ko prompt must not retain obsolete Stage 0 restriction");
    assert.ok(zhPrompt.includes("标准提交") && zhPrompt.includes("硬件加密提交"), "zh prompt must offer both upload channels");
    assert.ok(enPrompt.includes("Standard upload") && enPrompt.includes("Hardware-encrypted upload"), "en prompt must offer both upload channels");
    assert.ok(koPrompt.includes("표준 제출") && koPrompt.includes("하드웨어 암호화 제출"), "ko prompt must offer both upload channels");
    assert.ok(enPrompt.includes("initialize my own starter sampler") && enPrompt.includes("Village Expressway `village_R01`") && enPrompt.includes("do not proactively push me onto multiple tracks") && enPrompt.includes("--track village_R01") && enPrompt.includes("actionable improvement suggestions"));
    assert.ok(koPrompt.includes("나만의 초기 샘플러") && koPrompt.includes("빌리지 고가의 질주 `village_R01`") && koPrompt.includes("여러 트랙 주행을 먼저 권하지") && koPrompt.includes("--track village_R01") && koPrompt.includes("개선 제안"));
    assert.ok(getLocaleBundle("en").meta.description.includes("8-Car Battles"));
    assert.ok(getLocaleBundle("ko").meta.description.includes("8인 대결"));
    assert.ok(getLocaleBundle("zh").rules.coreRules[0].body.includes("每个赛项、每张赛道都可以单独参加") && getLocaleBundle("zh").rules.coreRules[0].body.includes("不同的模型和车型") && getLocaleBundle("zh").rules.coreRules[0].body.includes("AI 和 TAS 分开记录"));
    assert.ok(getLocaleBundle("en").rules.coreRules[0].body.includes("Enter any event or track you like") && getLocaleBundle("en").rules.coreRules[0].body.includes("a different model or kart") && getLocaleBundle("en").rules.coreRules[0].body.includes("AI and TAS are recorded separately"));
    assert.ok(getLocaleBundle("ko").rules.coreRules[0].body.includes("서로 다른 모델과 카트를 자유롭게 선택") && getLocaleBundle("ko").rules.coreRules[0].body.includes("AI와 TAS는 분리 기록"));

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

    // Live leaderboard row rendering: before Stage 1 hides others' times while showing own submitted time;
    // Stage 1 renders mm:ss.mmm for everyone without warmup-only badges
    const lbStage0Rows = renderViewHtml("replays", {
      locale: "zh",
      nowMs: Date.parse("2026-12-12T12:00:00+08:00"),
      leaderboardExpanded: true,
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-zero", finishTimeMs: 92450, tasTag: "AI" },
        { rank: 2, tier: "diamond", team: "drift-tensor", tasTag: "TAS" },
      ],
      siteConfig: cfg,
    });
    assert.ok(lbStage0Rows.includes("apex-zero") && lbStage0Rows.includes("#1") && lbStage0Rows.includes("热身期不公开"));
    assert.equal(lbStage0Rows.includes("1:32.450"), false, "Stage 0 non-owned row must hide time even if finishTimeMs is present");
    assert.ok(lbStage0Rows.includes("drift-tensor") && lbStage0Rows.includes("is-tas"));
    assert.equal(lbStage0Rows.includes("leaderboardEmptyState"), false);

    // Stage 0 & beforeAll logged-in owner view across all 3 locales: own row shows time + own-visibility tag, other rows stay hidden
    for (const [locale, expectHidden, expectOwnTag, expectColHidden] of [
      ["zh", "热身期不公开", "仅自己可见", "用时（热身期互相不公开）"],
      ["en", "Hidden during warmup", "Only you", "Time (hidden during warmup)"],
      ["ko", "비공개", "본인만 공개", "기록 (비공개)"],
    ]) {
      for (const testNow of [beforeAll9h, Date.parse("2026-12-12T12:00:00+08:00")]) {
        const lbOwnPreStage1 = renderViewHtml("replays", {
          locale,
          nowMs: testNow,
          leaderboardExpanded: true,
          leaderboardEntries: [
            { rank: 1, tier: "challenger", team: "rival-bot", tasTag: "TAS" },
            { rank: 2, tier: "diamond", team: "my-racer", finishTimeMs: 102400, isMine: true, tasTag: "AI" },
          ],
          siteConfig: cfg,
        });
        assert.ok(lbOwnPreStage1.includes(expectColHidden), `[${locale}] pre-Stage-1 header must indicate hidden times`);
        assert.ok(lbOwnPreStage1.includes(expectHidden), `[${locale}] other teams must remain hidden before Stage 1`);
        assert.ok(lbOwnPreStage1.includes("1:42.400"), `[${locale}] logged-in owner must see own formatted time before Stage 1`);
        assert.ok(lbOwnPreStage1.includes(expectOwnTag), `[${locale}] own warmup time must display self-only tag`);
        assert.ok(lbOwnPreStage1.includes('data-lb-mine="true"'), `[${locale}] own row must be marked with data-lb-mine="true"`);
      }
    }

    const lbStage1Rows = renderViewHtml("replays", {
      locale: "en",
      nowMs: Date.parse("2026-12-25T12:00:00+08:00"),
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "apex-zero", finishTimeMs: 92450, isMine: true, tasTag: "AI" },
        { rank: null, tier: "diamond", team: "drift-tensor", finishTimeMs: null, tasTag: "AI" },
      ],
      siteConfig: cfg,
    });
    assert.ok(lbStage1Rows.includes("1:32.450") && lbStage1Rows.includes("Challenger"));
    assert.ok(lbStage1Rows.includes('data-lb-mine="true"'), "Stage 1 own row keeps highlight marker");
    assert.equal(lbStage1Rows.includes("Only you"), false, "Stage 1 public time must NOT show warmup-only 'Only you' tag");
    assert.ok(lbStage1Rows.includes("#2") && lbStage1Rows.includes("—"), "Stage 1 missing time must render '—' and sanitize rank");
    assert.equal(lbStage1Rows.includes("#0"), false);
    const lbStage1Table = lbStage1Rows.match(/<table[^>]*id="activeLeaderboardTable"[\s\S]*?<\/table>/)?.[0] || "";
    assert.ok(lbStage1Table.length > 0, "Stage 1 replays view missing #activeLeaderboardTable");
    assert.equal(lbStage1Table.includes("Hidden"), false, "Stage 1 missing time must not render warmup Hidden badge in leaderboard table");
    assert.equal(lbStage1Rows.includes("Hidden during warmup"), false, "Stage 1 missing time must not render warmup Hidden badge");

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

    // Live HTTP test for /media/arena-intro-{zh,en,ko}.mp4 suffix range + symlink rejection
    const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-media-range-"));
    const tmpOutside = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-media-outside-"));
    const payload = Buffer.alloc(1000);
    for (let i = 0; i < 1000; i += 1) payload[i] = i % 251;
    fs.writeFileSync(path.join(tmpMedia, "arena-intro-zh.mp4"), payload);
    fs.writeFileSync(path.join(tmpMedia, "arena-intro-en.mp4"), payload);
    fs.writeFileSync(path.join(tmpMedia, "arena-intro-ko.mp4"), payload);
    const outsideSecret = path.join(tmpOutside, "secret.jpg");
    fs.writeFileSync(outsideSecret, "SECRET");
    fs.symlinkSync(outsideSecret, path.join(tmpMedia, "arena-intro-zh-poster.jpg"));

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

      const r1 = await reqRange("/media/arena-intro-zh.mp4", "bytes=-100");
      assert.equal(r1.status, 206);
      assert.equal(r1.headers["content-range"], "bytes 900-999/1000");
      assert.equal(r1.body.length, 100);
      assert.ok(r1.body.equals(payload.subarray(900, 1000)));

      const r2 = await reqRange("/media/arena-intro-en.mp4", "bytes=-800");
      assert.equal(r2.status, 206);
      assert.equal(r2.headers["content-range"], "bytes 200-999/1000");
      assert.equal(r2.body.length, 800);
      assert.ok(r2.body.equals(payload.subarray(200, 1000)));

      const r3 = await reqRange("/media/arena-intro-ko.mp4", "bytes=-");
      assert.equal(r3.status, 200);
      assert.equal(r3.body.length, 1000);

      const r4 = await reqRange("/media/arena-intro-zh.mp4", "bytes=1500-2000");
      assert.equal(r4.status, 416);

      // Symlink escaping mediaDir must be rejected with 404
      const rSym = await reqRange("/media/arena-intro-zh-poster.jpg");
      assert.equal(rSym.status, 404);

      // Empty CLI `mediaDir: ""` must fall back to `REKART_ARENA_MEDIA_DIR` env var
      const tmpExport = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-media-env-export-"));
      try {
        exportStaticBundle(tmpExport, { mediaDir: "", env: { REKART_ARENA_MEDIA_DIR: tmpMedia } });
        for (const loc of ["zh", "en", "ko"]) {
          assert.equal(
            fs.existsSync(path.join(tmpExport, "media", `arena-intro-${loc}.mp4`)),
            true,
            `exportStaticBundle must export arena-intro-${loc}.mp4 when REKART_ARENA_MEDIA_DIR is set`
          );
        }
      } finally {
        fs.rmSync(tmpExport, { recursive: true, force: true });
      }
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

  await test("10. Leaderboard displays TAS timing metadata (fixed Hz & variable-dt) on TAS pills", async () => {
    const html = renderViewHtml("replays", {
      locale: "zh",
      competitionStage: "phase1",
      activeBoardId: "tt_single",
      selectedSingleTrackId: "village_R01",
      leaderboardEntries: [
        {
          rank: 1,
          tier: "challenger",
          team: "EnixCoda",
          kartId: "whiteknightxun",
          finishTimeMs: 90968,
          tasTag: "TAS",
          tasTiming: { timingMode: "fixed", stepDtMs: 8, sampleRateHz: 125, hasActionEvents: true },
        },
        {
          rank: 2,
          tier: "grandmaster",
          team: "var-tas",
          kartId: "whiteknightxun",
          finishTimeMs: 91200,
          tasTag: "TAS",
          tasTiming: { timingMode: "variable", stepDtMs: null, effectiveSampleRateHz: 200, hasActionEvents: false },
        },
        {
          rank: 3,
          tier: "master",
          team: "pure-ai-8ms",
          kartId: "whiteknightxun",
          finishTimeMs: 94000,
          tasTag: "AI",
          decisionStepDtMs: 8,
        },
        {
          rank: 4,
          tier: "master",
          team: "pure-ai-16ms",
          kartId: "whiteknightxun",
          finishTimeMs: 95000,
          tasTag: "AI",
          decisionStepDtMs: 16,
        },
        {
          rank: 5,
          tier: "master",
          team: "pure-ai-legacy",
          kartId: "whiteknightxun",
          finishTimeMs: 96000,
          tasTag: "AI",
        },
      ],
    });
    assert.ok(html.includes("TAS · 125Hz"), "Expected fixed-frequency TAS pill label");
    assert.ok(html.includes("TAS · var (~200Hz)"), "Expected variable-dt TAS pill label");
    assert.ok(html.includes('<span class="lb-tag-pill">AI · 8ms</span>'), "Expected 8ms AI interval pill on TT board");
    assert.ok(html.includes('<span class="lb-tag-pill">AI · 16ms</span>'), "Expected 16ms AI interval pill on TT board");
    assert.ok(html.includes('<span class="lb-tag-pill">AI</span>'), "Expected legacy AI pill fallback without interval");

    // Battle board uses colTag header (标记 / Tag / 태그) and displays per-car interval pills (8ms / 16ms / 32ms)
    for (const [loc, expectedHeader] of [["zh", "标记"], ["en", "Tag"], ["ko", "태그"]]) {
      const bHtml = renderViewHtml("replays", {
        locale: loc,
        competitionStage: "phase1",
        activeBoardId: "battle_single",
        leaderboardEntries: [
          { rank: 1, tier: "challenger", team: "bot-8", kartId: "whiteknightxun", rating: 1720, tasTag: "AI", decisionStepDtMs: 8 },
          { rank: 2, tier: "diamond", team: "bot-16", kartId: "whiteknightxun", rating: 1650, tasTag: "AI", decisionStepDtMs: 16 },
          { rank: 3, tier: "platinum", team: "bot-32", kartId: "whiteknightxun", rating: 1580, tasTag: "AI", decisionStepDtMs: 32 },
        ],
      });
      assert.ok(bHtml.includes(`<th scope="col">${expectedHeader}</th>`), `[${loc}] battle board must use colTag header`);
      assert.ok(bHtml.includes('<span class="lb-tag-pill">8ms</span>'), `[${loc}] battle row must display 8ms pill`);
      assert.ok(bHtml.includes('<span class="lb-tag-pill">16ms</span>'), `[${loc}] battle row must display 16ms pill`);
      assert.ok(bHtml.includes('<span class="lb-tag-pill">32ms</span>'), `[${loc}] battle row must display 32ms pill`);
    }
  });

  await test("11. #/replays consolidated Leaderboards & Replays view + Video Playback Modal across zh/en/ko", () => {
    const defaultCfg = resolveSiteConfig({});
    const kartNamesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, "kart-names.json"), "utf8"));
    const trackPools = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "byoa", "track-pools.json"), "utf8"));
    const sampleReplays = [
      {
        replayId: "rpl_alpha_village_R01",
        board: "single_tt",
        trackId: "village_R01",
        team: "apex-zero",
        kartId: "whiteknightxun",
        engineId: "rekart_phys",
        finishTimeMs: 50432,
        durationMs: 50432,
        tasTag: "AI",
        videoUrl: "/v1/replays/rpl_alpha_village_R01/video",
        posterUrl: "/v1/replays/rpl_alpha_village_R01/poster",
        ksvxUrl: "/v1/replays/rpl_alpha_village_R01/ksvx",
        ksvUrl: "/v1/replays/rpl_alpha_village_R01/ksv",
      },
      {
        replayId: "rpl_beta_tomb_R01",
        board: "classic_tt",
        trackId: "tomb_R01",
        team: "tas-lab",
        kartId: "saberv1",
        engineId: "kartsim",
        finishTimeMs: 28704,
        durationMs: 28704,
        tasTag: "TAS",
        videoUrl: "https://media.arena.rekart.racing/public/replays/rpl_beta_tomb_R01/abc.mp4",
        posterUrl: "https://media.arena.rekart.racing/public/replays/rpl_beta_tomb_R01/abc.jpg",
        ksvxUrl: "https://media.arena.rekart.racing/public/replays/rpl_beta_tomb_R01/abc.ksvx.gz",
        ksvUrl: null,
      },
    ];

    // Modal is closed by default when no replay is selected
    const closedHtml = renderViewHtml("replays", {
      locale: "zh",
      siteConfig: defaultCfg,
      replaysItems: sampleReplays,
      trackPools,
      kartNames: kartNamesDoc.names,
    });
    assert.equal(closedHtml.includes('id="replayVideoModal"'), false, "video modal must stay closed when no replay is selected");
    assert.equal(closedHtml.includes('id="replaysShowcase"'), false, "duplicate standalone replaysShowcase must be removed");
    assert.ok(closedHtml.includes('id="leaderboardRecordFeed"') && closedHtml.includes('id="leaderboardSection"'));

    // Opening modal via selectedReplayId (TT row Watch button or ?id= deep link) across zh/en/ko
    const expectedTtTitles = {
      zh: "计时赛 - 城镇 高速公路 - 0:50.432 - 光明骑士 迅 - apex-zero",
      en: "Time Trial - Village Expressway - 0:50.432 - White Knight XUN - apex-zero",
      ko: "타임어택 - 빌리지 고가의 질주 - 0:50.432 - White Knight XUN - apex-zero",
    };
    for (const locale of ["zh", "en", "ko"]) {
      const modalHtml = renderViewHtml("replays", {
        locale,
        siteConfig: defaultCfg,
        replaysItems: sampleReplays,
        replayModalOpen: true,
        selectedReplayId: "rpl_alpha_village_R01",
        trackPools,
        kartNames: kartNamesDoc.names,
      });
      assert.ok(modalHtml.includes('id="replayVideoModal"'), `${locale}: missing #replayVideoModal`);
      assert.ok(modalHtml.includes('id="replayModalCloseBtn"'), `${locale}: missing modal close button`);
      assert.ok(modalHtml.includes(`<h2 class="replays-player-title" id="replaysPlayerTitle">${expectedTtTitles[locale]}</h2>`), `${locale}: TT modal title format mismatch`);
      assert.equal(modalHtml.includes(">rekart_phys<"), false, `${locale}: modal must not render rekart_phys engine chip`);
      assert.equal(modalHtml.includes('id="replaysPlayerKart"'), false, `${locale}: modal must remove bottom kart/time sub-row`);
      assert.equal(modalHtml.includes('class="replays-player-sub"'), false, `${locale}: modal must remove .replays-player-sub`);
      assert.ok(modalHtml.includes('id="replaysVideoPlayer"'), `${locale}: missing native HTML5 <video>`);
      assert.ok(modalHtml.includes("controls") && modalHtml.includes("playsinline") && modalHtml.includes('preload="metadata"'));
      assert.ok(modalHtml.includes(`${defaultCfg.apiUrl}/v1/replays/rpl_alpha_village_R01/video`), `${locale}: relative video URL must resolve against apiUrl`);
      assert.ok(modalHtml.includes('class="btn btn-ghost" id="replayDownloadKsvxBtn"'), `${locale}: .ksvx button must use plain .btn-ghost style`);
      assert.ok(modalHtml.includes('class="btn btn-ghost" id="replayDownloadKsvBtn"'), `${locale}: .ksv button must use plain .btn-ghost style`);
      assert.ok(modalHtml.includes('class="btn btn-ghost" id="replayCopyLinkBtn"'), `${locale}: share button must use plain .btn-ghost style`);
      const actionsBlock = modalHtml.match(/<div class="replays-player-actions"[\s\S]*?<\/div>/)?.[0] || "";
      assert.equal(actionsBlock.includes("btn-primary"), false, `${locale}: modal bottom buttons must not use emphasized .btn-primary`);
      assert.ok(modalHtml.includes('data-copy-replay-link="#/replays?id=rpl_alpha_village_R01"'), `${locale}: missing deep-link share button`);
      assert.equal(modalHtml.includes("[object Object]"), false, `${locale}: kart name must NOT render [object Object]`);
      assert.ok(modalHtml.includes("lb-tag-pill"), `${locale}: badges must use defined .lb-tag-pill class`);
      assert.equal(modalHtml.includes("btn-secondary"), false, `${locale}: must not use undefined .btn-secondary class`);
      assert.equal(modalHtml.includes("replayVideoVariantSwitch"), false, `${locale}: single-video TT replay must not render dual-video switcher`);
    }

    // Unsafe javascript:, credential-bearing, and path-traversal media URLs must be stripped (P1-4)
    const xssHtml = renderViewHtml("replays", {
      locale: "en",
      siteConfig: defaultCfg,
      replayModalOpen: true,
      selectedReplayId: sampleReplays[0].replayId,
      replaysItems: [
        {
          ...sampleReplays[0],
          videoUrl: "javascript:alert(1)",
          posterUrl: "https://user:pass@evil.example/p.jpg",
          ksvxUrl: "/v1/replays/../../etc/passwd",
          ksvUrl: "javascript:alert(2)",
        },
      ],
    });
    assert.equal(xssHtml.includes("javascript:"), false, "must reject javascript: URLs in replay modal");
    assert.equal(xssHtml.includes("user:pass@"), false, "must reject credential-bearing URLs");
    assert.equal(xssHtml.includes("/etc/passwd"), false, "must reject path-traversal relative URLs");

    // X-109 battle replays modal: single #replayItemSelect above <video> + Chase Auto-Follow / Champion Rear Chase switcher
    const battleReplay = {
      replayId: "rpl_gamma_battle_village_R01",
      board: "battle_single",
      trackId: "village_R01",
      team: "apex-zero",
      kartId: "whiteknightxun",
      engineId: "rekart_phys",
      finishTimeMs: 95907,
      durationMs: 97124,
      tasTag: "AI",
      cameraMode: "chase_near",
      chaseCameraMode: "chase_near",
      champion: { carIndex: 3, slotIndex: 3, label: "胖墩", finishMs: 95907 },
      videoUrl: "/v1/replays/rpl_gamma_battle_village_R01/video",
      videoChaseUrl: "/v1/replays/rpl_gamma_battle_village_R01/video_chase",
      posterUrl: "/v1/replays/rpl_gamma_battle_village_R01/poster",
      ksvxUrl: null,
      ksvUrl: null,
      recordedAt: "2026-12-21T07:10:00.000Z",
    };
    const battleLabels = { zh: ["追尾自动跟拍", "冠军车尾追拍"], en: ["Chase Auto-Follow", "Champion Rear Chase"], ko: ["근접 자동 추적", "우승자 후방 추적"] };
    const expectedBattleTitles = {
      zh: "对抗赛 - 城镇 高速公路 - 1:35.907 - 2026-12-21",
      en: "Battle - Village Expressway - 1:35.907 - 2026-12-21",
      ko: "대결 - 빌리지 고가의 질주 - 1:35.907 - 2026-12-21",
    };
    for (const locale of ["zh", "en", "ko"]) {
      const battleHtml = renderViewHtml("replays", {
        locale,
        siteConfig: defaultCfg,
        replaysItems: [sampleReplays[0], battleReplay],
        replayModalOpen: true,
        replayModalBoard: "battle_single",
        trackPools,
        kartNames: kartNamesDoc.names,
      });
      assert.ok(battleHtml.includes('id="replayVideoModal"'), `${locale}: battle modal missing`);
      assert.ok(battleHtml.includes(`<h2 class="replays-player-title" id="replaysPlayerTitle">${expectedBattleTitles[locale]}</h2>`), `${locale}: battle modal title format mismatch`);
      assert.ok(battleHtml.includes('id="replayModalToolbar"'), `${locale}: battle modal missing top toolbar`);
      assert.ok(battleHtml.includes('id="replayItemSelect"'), `${locale}: battle modal missing compact #replayItemSelect`);
      assert.ok(
        battleHtml.indexOf('id="replayItemSelect"') < battleHtml.indexOf('id="replaysVideoPlayer"') &&
          battleHtml.indexOf('id="replayVideoVariantSwitch"') < battleHtml.indexOf('id="replaysVideoPlayer"'),
        `${locale}: both #replayItemSelect and #replayVideoVariantSwitch must appear in the toolbar ABOVE #replaysVideoPlayer`
      );
      assert.equal(battleHtml.includes('data-replay-option-id="rpl_alpha_village_R01"'), false, `${locale}: battle modal selector must exclude TT replays`);
      assert.ok(battleHtml.includes('id="replayVideoVariantSwitch"'), `${locale}: battle replay missing smart/chase_far video switcher`);
      assert.ok(battleHtml.includes(`data-replay-video-variant="smart"`), `${locale}: missing smart variant toggle`);
      assert.ok(battleHtml.includes(`data-replay-video-variant="chase_far"`), `${locale}: missing chase_far variant toggle`);
      assert.ok(battleHtml.includes(`${defaultCfg.apiUrl}/v1/replays/rpl_gamma_battle_village_R01/video`), `${locale}: missing smart video URL`);
      assert.ok(battleHtml.includes(`${defaultCfg.apiUrl}/v1/replays/rpl_gamma_battle_village_R01/video_chase`), `${locale}: missing champion chase_far video URL`);
      assert.ok(battleHtml.includes(battleLabels[locale][0]) && battleHtml.includes(battleLabels[locale][1]), `${locale}: missing localized dual-video labels`);
      assert.ok(
        battleHtml.includes('class="seg-btn is-active" data-replay-video-variant="chase_far"') &&
          battleHtml.includes('data-replay-video-variant="chase_far" data-replay-video-label="chase_far" data-replay-video-src="' + `${defaultCfg.apiUrl}/v1/replays/rpl_gamma_battle_village_R01/video_chase` + '" aria-pressed="true"'),
        `${locale}: battle replay must default-select champion chase_far variant`
      );
      assert.ok(
        battleHtml.includes('data-replay-video-variant="smart" data-replay-video-label="smart" data-replay-video-src="' + `${defaultCfg.apiUrl}/v1/replays/rpl_gamma_battle_village_R01/video` + '" aria-pressed="false"'),
        `${locale}: smart variant must start unselected when champion chase_far exists`
      );
      const battleVideoTag = battleHtml.match(/<video[\s\S]*?<\/video>/)?.[0] || "";
      assert.ok(
        battleVideoTag.includes(`src="${defaultCfg.apiUrl}/v1/replays/rpl_gamma_battle_village_R01/video_chase"`),
        `${locale}: battle replay <video> src must default to champion chase_far video`
      );
    }

    // Staged/rendering replay modal shows rendering notice while keeping .ksvx/.ksv downloads
    const renderingReplayHtml = renderViewHtml("replays", {
      locale: "zh",
      siteConfig: defaultCfg,
      replayModalOpen: true,
      replaysItems: [
        {
          ...sampleReplays[0],
          status: "rendering",
          videoUrl: null,
        },
      ],
      selectedReplayId: sampleReplays[0].replayId,
      trackPools,
      kartNames: kartNamesDoc.names,
    });
    assert.ok(renderingReplayHtml.includes('id="replaysRenderingNotice"'), "rendering replay must show rendering notice");
    assert.equal(renderingReplayHtml.includes('id="replaysVideoPlayer"'), false, "rendering replay must not render empty <video>");
    assert.ok(renderingReplayHtml.includes('id="replayDownloadKsvxBtn"'), "rendering replay must keep .ksvx download");
    assert.ok(renderingReplayHtml.includes('id="replayDownloadKsvBtn"'), "rendering replay must keep .ksv download");

    // Even if outer API status was omitted on replay object, missing videoUrl must still show rendering notice instead of broken <video>
    const noStatusRenderingHtml = renderViewHtml("replays", {
      locale: "zh",
      siteConfig: defaultCfg,
      replayModalOpen: true,
      replaysItems: [{ ...sampleReplays[0], videoUrl: null }],
      selectedReplayId: sampleReplays[0].replayId,
      trackPools,
      kartNames: kartNamesDoc.names,
    });
    assert.ok(noStatusRenderingHtml.includes('id="replaysRenderingNotice"'), "null videoUrl replay must show rendering notice");
    assert.equal(noStatusRenderingHtml.includes('id="replaysVideoPlayer"'), false, "null videoUrl replay must not render empty <video>");

    // Archived non-PB / superseded `replay_only` entry shows replay-only notice (NOT rendering notice) while keeping .ksvx/.ksv downloads
    for (const loc of ["zh", "en", "ko"]) {
      const replayOnlyHtml = renderViewHtml("replays", {
        locale: loc,
        siteConfig: defaultCfg,
        replayModalOpen: true,
        replaysItems: [
          {
            ...sampleReplays[0],
            status: "replay_only",
            videoUrl: null,
            hlsUrl: null,
          },
        ],
        selectedReplayId: sampleReplays[0].replayId,
        trackPools,
        kartNames: kartNamesDoc.names,
      });
      assert.ok(replayOnlyHtml.includes('id="replaysReplayOnlyNotice"'), `[${loc}] replay_only must show replay-only notice`);
      assert.equal(replayOnlyHtml.includes('id="replaysRenderingNotice"'), false, `[${loc}] replay_only must not show rendering notice`);
      assert.equal(replayOnlyHtml.includes('id="replaysVideoPlayer"'), false, `[${loc}] replay_only must not render <video>`);
      assert.ok(replayOnlyHtml.includes('id="replayDownloadKsvxBtn"'), `[${loc}] replay_only must keep .ksvx download`);
      assert.ok(replayOnlyHtml.includes('id="replayDownloadKsvBtn"'), `[${loc}] replay_only must keep .ksv download`);
    }

    // Empty battle modal renders empty state cleanly
    const emptyBattleModal = renderViewHtml("replays", {
      locale: "en",
      siteConfig: defaultCfg,
      replayModalOpen: true,
      replayModalBoard: "battle_single",
      replaysItems: [sampleReplays[0]],
    });
    assert.ok(emptyBattleModal.includes('id="replayVideoModal"') && emptyBattleModal.includes('id="replaysEmptyState"'));

    const battleXssHtml = renderViewHtml("replays", {
      locale: "en",
      siteConfig: defaultCfg,
      replayModalOpen: true,
      replaysItems: [{ ...battleReplay, videoChaseUrl: "javascript:alert(3)" }],
      selectedReplayId: battleReplay.replayId,
    });
    assert.equal(battleXssHtml.includes("javascript:"), false, "must reject unsafe videoChaseUrl");
    assert.equal(battleXssHtml.includes("replayVideoVariantSwitch"), false, "unresolvable chase URL must hide variant switcher");

    // Multi-track Time Trial modal (`popular_tt` / `all_tt`): renders `#replayItemSelect` track switcher across all tracks of the submission
    const multiTrackSubId = "sub_20261227_a1c5242312070c99";
    const multiTrackItems = [
      {
        replayId: "rpl_20261227_a1c5242312070c99_village_R01",
        submissionId: multiTrackSubId,
        board: "popular_tt",
        trackId: "village_R01",
        team: "Rollerlau",
        kartId: "whiteknightxun",
        engineId: "rekart_phys",
        finishTimeMs: 103448,
        durationMs: 103448,
        tasTag: "AI",
        status: "rendering",
        videoUrl: null,
        ksvxUrl: "/v1/replays/rpl_20261227_a1c5242312070c99_village_R01/ksvx",
        ksvUrl: "/v1/replays/rpl_20261227_a1c5242312070c99_village_R01/ksv",
      },
      {
        replayId: "rpl_20261227_a1c5242312070c99_abyss_R01",
        submissionId: multiTrackSubId,
        board: "popular_tt",
        trackId: "abyss_R01",
        team: "Rollerlau",
        kartId: "whiteknightxun",
        engineId: "rekart_phys",
        finishTimeMs: 120680,
        durationMs: 120680,
        tasTag: "AI",
        videoUrl: "/v1/replays/rpl_20261227_a1c5242312070c99_abyss_R01/video",
        hlsUrl: "https://media.arena.rekart.racing/public/replays/rpl_20261227_a1c5242312070c99_abyss_R01/hls/primary/0123456789abcdef/master.m3u8",
        ksvxUrl: "/v1/replays/rpl_20261227_a1c5242312070c99_abyss_R01/ksvx",
        ksvUrl: "/v1/replays/rpl_20261227_a1c5242312070c99_abyss_R01/ksv",
      },
    ];
    const renderingShortByLocale = { zh: "渲染中", en: "Rendering", ko: "렌더링 중" };
    for (const locale of ["zh", "en", "ko"]) {
      const mtHtml = renderViewHtml("replays", {
        locale,
        siteConfig: defaultCfg,
        competitionStarted: true,
        leaderboardExpanded: true,
        activeBoardId: "tt_popular",
        leaderboardEntries: [
          {
            rank: 1,
            tier: "challenger",
            team: "Rollerlau",
            finishTimeMs: 2555128,
            tasTag: "AI",
            decisionStepDtMs: 16,
            kartId: "whiteknightxun",
            submissionId: multiTrackSubId,
            replayId: "rpl_20261227_a1c5242312070c99_abyss_R01",
            replayCount: 22,
          },
        ],
        replayModalOpen: true,
        selectedReplayId: "rpl_20261227_a1c5242312070c99_abyss_R01",
        replayModalSubmissionId: multiTrackSubId,
        replayModalSubmissionItems: multiTrackItems,
        trackPools,
        kartNames: kartNamesDoc.names,
      });
      assert.ok(
        mtHtml.includes(`data-lb-watch-submission="${multiTrackSubId}"`),
        `${locale}: leaderboard watch button must carry data-lb-watch-submission`
      );
      assert.ok(mtHtml.includes('id="replayItemSelect"'), `${locale}: multi-track TT modal must render #replayItemSelect`);
      assert.ok(
        mtHtml.indexOf('data-replay-option-id="rpl_20261227_a1c5242312070c99_abyss_R01"') <
          mtHtml.indexOf('data-replay-option-id="rpl_20261227_a1c5242312070c99_village_R01"'),
        `${locale}: multi-track TT selector options must sort deterministically by trackId`
      );
      assert.ok(mtHtml.includes("[1/2]"), `${locale}: multi-track TT selector must show [1/N] index`);
      assert.ok(mtHtml.includes(renderingShortByLocale[locale]), `${locale}: rendering track option must indicate rendering state`);
    }
  });

  await test('12. Logged-in "My Submissions" section renders only when authenticated, across zh/en/ko, states & XSS escaping', () => {
    const defaultCfg = resolveSiteConfig({});
    const testNowMs = Date.parse("2026-12-14T15:00:00+08:00");
    const trackPools = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "..", "byoa", "track-pools.json"), "utf8")
    );
    const kartNamesDoc = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "kart-names.json"), "utf8")
    );

    // 1. Logged-out visitor MUST NOT see #mySubmissionsSection
    const anonHtml = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: testNowMs,
      oauthSession: "",
      siteConfig: defaultCfg,
    });
    assert.equal(
      anonHtml.includes('id="mySubmissionsSection"'),
      false,
      "logged-out visitors must NOT render #mySubmissionsSection"
    );

    // 2. Logged-in session loading state
    const loadingHtml = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.demo",
      oauthSessionLoading: true,
      siteConfig: defaultCfg,
    });
    assert.ok(loadingHtml.includes('id="mySubmissionsSection"'));
    assert.ok(loadingHtml.includes('id="mySubmissionsLoading"'));
    assert.ok(
      loadingHtml.indexOf('id="registeredTeamsSection"') < loadingHtml.indexOf('id="mySubmissionsSection"'),
      "#mySubmissionsSection must appear right after #registeredTeamsSection"
    );

    // 3. Logged-in without any team vs human-only vs empty model team
    const noTeamHtml = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.demo",
      myTeams: [],
      siteConfig: defaultCfg,
    });
    assert.ok(noTeamHtml.includes('id="mySubmissionsNoTeam"'));

    const humanOnlyHtml = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.demo",
      myTeams: [{ teamSlug: "StarRacer", entryType: "human", skillLevel: "pro" }],
      siteConfig: defaultCfg,
    });
    assert.ok(humanOnlyHtml.includes('id="mySubmissionsHumanOnly"'));

    const emptySubsHtml = renderViewHtml("leaderboard", {
      locale: "zh",
      nowMs: testNowMs,
      oauthSession: "rekart_sess_v1.demo",
      myTeams: [{ teamSlug: "ApexAI", entryType: "model" }],
      mySubmissions: [],
      mySubmissionsQuota: { utc8Day: "2026-12-14", limit: 100, used: 0, remaining: 100 },
      siteConfig: defaultCfg,
    });
    assert.ok(emptySubsHtml.includes('id="mySubmissionsEmpty"'));
    assert.ok(emptySubsHtml.includes('id="mySubmissionsQuota"') && emptySubsHtml.includes("100/100"));
    assert.ok(emptySubsHtml.includes('href="#/quickstart?tab=model"'));

    // 4. Populated submissions with multiple teams, statuses, inline delete confirmation & XSS escaping across zh/en/ko
    const sampleSubmissions = [
      {
        submissionId: "sub_20261214_ai8ms001",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "whiteknightxun",
        privacyMode: "standard",
        status: "scored",
        receivedAt: "2026-12-14T06:30:00.000Z",
        evaluation: {
          passed: true,
          finishTimeMs: 49812,
          tasTag: "AI",
          decisionStepDtMs: 8,
        },
      },
      {
        submissionId: "sub_20261214_tas00002",
        board: "hard_tt",
        kartId: "whiteknightxun",
        privacyMode: "standard",
        status: "scored",
        sourceSubmissionId: "sub_20261214_ai8ms001",
        receivedAt: "2026-12-14T06:20:00.000Z",
        evaluation: {
          passed: true,
          finishTimeMs: 912345,
          tasTag: "TAS",
          metrics: { timingMode: "fixed", stepDtMs: 16, sampleRateHz: 62.5 },
        },
      },
      {
        submissionId: "sub_20261214_battle03",
        board: "battle_single",
        kartId: "whiteknightxun",
        privacyMode: "confidential",
        status: "scored",
        isActiveBattle: true,
        receivedAt: "2026-12-14T06:10:00.000Z",
        evaluation: {
          passed: true,
          finishTimeMs: 51000,
          tasTag: "AI",
          decisionStepDtMs: 16,
        },
      },
      {
        submissionId: "sub_20261214_fail0004",
        board: "single_tt",
        trackId: "village_R01",
        kartId: "whiteknightxun",
        privacyMode: "standard",
        status: "failed",
        receivedAt: "2026-12-14T06:00:00.000Z",
        evaluation: {
          passed: false,
          failureCode: "DNF",
          failureReason: "<script>alert(1)</script> timeout on lap 2",
        },
      },
      {
        submissionId: "sub_20261214_queue005",
        board: "all_tt",
        kartId: "whiteknightxun",
        privacyMode: "confidential",
        status: "queued_ciphertext",
        nextBatchAtUtc8: "2026-12-14T20:00:00+08:00",
        receivedAt: "2026-12-14T05:50:00.000Z",
      },
    ];

    const expectations = [
      ["zh", "我的提交", "城镇 高速公路", "光明骑士 迅", "已出分", "未通过", "等待加密批次", "对抗出战中", "确认删除"],
      ["en", "My Submissions", "Village Expressway", "White Knight XUN", "Scored", "Failed", "24h Batch Queued", "Active Battle", "Confirm"],
      ["ko", "내 제출 내역", "빌리지 고가의 질주", "White Knight XUN", "채점 완료", "실패", "암호화 배치 대기", "대결 출전 중", "삭제 확인"],
    ];

    for (const [locale, title, trackName, kartName, scoredLbl, failedLbl, batchLbl, battleLbl, confirmLbl] of expectations) {
      const html = renderViewHtml("leaderboard", {
        locale,
        nowMs: testNowMs,
        oauthSession: "rekart_sess_v1.demo",
        myTeams: [
          { teamSlug: "ApexAI", entryType: "model" },
          { teamSlug: "BetaBot", entryType: "model" },
        ],
        mySubmissionsTeam: "ApexAI",
        mySubmissions: sampleSubmissions,
        mySubmissionsQuota: { utc8Day: "2026-12-14", limit: 100, used: 15, remaining: 85 },
        confirmDeleteSubId: "sub_20261214_fail0004",
        trackPools,
        kartNames: kartNamesDoc.names,
        siteConfig: defaultCfg,
      });
      const secMatch = html.match(/<section[^>]*id="mySubmissionsSection"[\s\S]*?<\/section>/);
      assert.ok(secMatch, `[${locale}] missing #mySubmissionsSection`);
      const sec = secMatch[0];
      for (const tok of [
        title,
        trackName,
        kartName,
        scoredLbl,
        failedLbl,
        batchLbl,
        battleLbl,
        confirmLbl,
        "85/100",
        'data-my-sub-team="ApexAI"',
        'data-my-sub-team="BetaBot"',
        "sub_20261214_ai8ms001",
        "0:49.812",
        "AI · 8ms",
        "TAS · 62.5Hz",
        'data-record-board="tt_single"',
        'data-record-track="village_R01"',
        'data-copy-sub-id="sub_20261214_ai8ms001"',
        'data-delete-sub-confirm="sub_20261214_fail0004"',
        "data-delete-sub-cancel",
        'data-delete-sub-ask="sub_20261214_ai8ms001"',
      ]) {
        assert.ok(sec.includes(tok), `[${locale}] #mySubmissionsSection missing: ${tok}`);
      }
      assert.equal(sec.includes("<script>alert(1)</script>"), false, `[${locale}] must escape raw HTML in failureReason`);
      assert.ok(sec.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), `[${locale}] must render escaped failureReason`);
    }
  });

  await test("13. Public Battle Model Pool renders across zh/en/ko, strictly hides qualifierTimeMs in Stage 0, and isolates board switches", () => {
    const defaultCfg = resolveSiteConfig({});
    const kartNamesDoc = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "kart-names.json"), "utf8")
    );
    const samplePoolEntries = [
      {
        team: "ApexAI",
        kartId: "whiteknightxun",
        privacyMode: "confidential",
        tasTag: "AI",
        decisionStepDtMs: 8,
        qualifierTimeMs: 88120,
        activatedAt: "2026-12-18T08:30:00.000Z",
      },
      {
        team: "Beta<img src=x onerror=alert(1)>",
        kartId: "custom_kart_raw",
        privacyMode: "standard",
        tasTag: "TAS",
        decisionStepDtMs: 16,
        qualifierTimeMs: 92400,
        activatedAt: "2026-12-18T09:45:00.000Z",
      },
    ];

    // Time Trial boards must NOT render #battlePoolSection
    const ttHtml = renderViewHtml("replays", {
      locale: "zh",
      nowMs: Date.parse("2026-12-18T12:00:00+08:00"),
      leaderboardExpanded: true,
      activeBoardId: "tt_single",
      battlePoolBoardId: "battle_single",
      battlePoolEntries: samplePoolEntries,
      kartNames: kartNamesDoc.names,
      siteConfig: defaultCfg,
    });
    assert.equal(ttHtml.includes('id="battlePoolSection"'), false, "TT board must not render #battlePoolSection");

    const localeExpectations = [
      ["zh", "即将加入的对抗赛模型", "2 待入场", "队伍标识", "车辆", "入池时间 (UTC+8)", "标记", "光明骑士 迅"],
      ["en", "Upcoming Battle Models", "2 pending", "Team", "Kart", "Entered (UTC+8)", "Tag", "White Knight XUN"],
      ["ko", "합류 예정 배틀 모델", "2개 대기", "팀 식별자", "카트", "등록 시각 (UTC+8)", "태그", "White Knight XUN"],
    ];

    for (const [locale, title, slotBadge, teamCol, kartCol, timeCol, tagCol, kartLabel] of localeExpectations) {
      const html = renderViewHtml("replays", {
        locale,
        nowMs: Date.parse("2026-12-18T12:00:00+08:00"),
        competitionStarted: false,
        leaderboardExpanded: true,
        activeBoardId: "battle_single",
        battlePoolBoardId: "battle_single",
        battlePoolEntries: samplePoolEntries,
        myTeams: [{ teamSlug: "apexai", entryType: "model" }],
        kartNames: kartNamesDoc.names,
        siteConfig: defaultCfg,
      });
      const bpMatch = html.match(/<div class="bp-section" id="battlePoolSection"[\s\S]*?<\/table>\s*<\/div>\s*<\/div>/);
      assert.ok(bpMatch, `[${locale}] Stage 0 missing #battlePoolSection`);
      const bp = bpMatch[0];
      const thList = [...bp.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
      assert.deepEqual(thList, [teamCol, kartCol, timeCol, tagCol], `[${locale}] 4-column header mismatch`);
      for (const tok of [title, slotBadge, kartLabel, '<span class="lb-tag-pill">8ms</span>', '<span class="lb-tag-pill">16ms</span>', 'data-bp-mine="true"']) {
        assert.ok(bp.includes(tok), `[${locale}] #battlePoolSection missing: ${tok}`);
      }
      assert.equal(bp.includes("TAS"), false, `[${locale}] battle pool must never render TAS badges`);
      assert.equal(bp.includes("1:28.120"), false, `[${locale}] 4-column table must never render qualifier times`);
      assert.equal(bp.includes("<img src=x"), false, `[${locale}] must escape XSS in battle pool team`);
      assert.ok(bp.includes("Beta&lt;img src=x onerror=alert(1)&gt;"), `[${locale}] must render escaped team`);
    }

    // Already-raced models on the battle leaderboard are excluded from Upcoming Battle Models,
    // while new un-raced challengers and newer replacement submissions remain visible
    const dedupHtml = renderViewHtml("replays", {
      locale: "zh",
      competitionStarted: true,
      activeBoardId: "battle_single",
      battlePoolBoardId: "battle_single",
      leaderboardEntries: [
        {
          rank: 1,
          tier: "challenger",
          team: "ApexAI",
          kartId: "whiteknightxun",
          rating: 1532,
          decisionStepDtMs: 8,
          submissionId: "sub_raced_1",
          evaluatedAt: "2026-12-18T12:00:00.000Z",
        },
      ],
      battlePoolEntries: [
        {
          team: "ApexAI",
          submissionId: "sub_raced_1",
          kartId: "whiteknightxun",
          privacyMode: "confidential",
          decisionStepDtMs: 8,
          qualifierTimeMs: 88120,
          activatedAt: "2026-12-18T08:30:00.000Z",
        },
        {
          team: "FreshChallenger",
          submissionId: "sub_fresh_2",
          kartId: "wildbatxun",
          privacyMode: "standard",
          decisionStepDtMs: 16,
          qualifierTimeMs: 91000,
          activatedAt: "2026-12-18T13:00:00.000Z",
        },
      ],
      battlePoolQualifierTimesHidden: false,
      kartNames: kartNamesDoc.names,
      siteConfig: defaultCfg,
    });
    const dedupBp = dedupHtml.match(/<div class="bp-section" id="battlePoolSection"[\s\S]*?<\/table>\s*<\/div>\s*<\/div>/)[0];
    assert.ok(dedupBp.includes("1 待入场"), "Only 1 un-raced model should remain in Upcoming Battle Models");
    assert.equal(dedupBp.includes("ApexAI"), false, "Already-raced ApexAI model must not duplicate in Upcoming Battle Models");
    assert.ok(dedupBp.includes("FreshChallenger"), "Un-raced FreshChallenger must appear in Upcoming Battle Models");

    // Cross-board isolation: switching activeBoardId to battle_popular while battlePoolBoardId is still battle_single renders empty
    const crossBoardHtml = renderViewHtml("replays", {
      locale: "zh",
      nowMs: Date.parse("2026-12-18T12:00:00+08:00"),
      leaderboardExpanded: true,
      activeBoardId: "battle_popular",
      battlePoolBoardId: "battle_single",
      battlePoolEntries: samplePoolEntries,
      kartNames: kartNamesDoc.names,
      siteConfig: defaultCfg,
    });
    const crossMatch = crossBoardHtml.match(/<div class="bp-section" id="battlePoolSection"[\s\S]*?<\/table>\s*<\/div>\s*<\/div>/);
    assert.ok(crossMatch, "battle_popular missing #battlePoolSection");
    assert.ok(crossMatch[0].includes('id="battlePoolEmptyState"'), "Cross-board mismatch must show empty state instead of stale entries");
    assert.equal(crossMatch[0].includes("ApexAI"), false, "Cross-board mismatch must not leak battle_single entries into battle_popular");
  });

  await test("14. Lossless GPU optimizations: low-power 0.5x WebGL + viewport pause, diff-only 3D demo + gradient cache, compositor scroll/button CSS", () => {
    const appJsSrc = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
    const cssSrc = fs.readFileSync(path.join(__dirname, "styles.css"), "utf8");

    // 1. Hero WebGL (#glStage): low-power context, 0.5x Nyquist render scale, algebraic shader, static grain, IntersectionObserver
    assert.equal(appJsSrc.includes('powerPreference: "high-performance"'), false, "must not force high-performance dGPU for background lightfield");
    assert.ok(appJsSrc.includes('powerPreference: "low-power"'), "must request low-power WebGL context");
    assert.ok(appJsSrc.includes("const RENDER_SCALE = 0.5;"), "must render smooth FBM lightfield at 0.5x Nyquist scale");
    assert.ok(appJsSrc.includes("--hero-grain-image"), "must mount cached native-resolution static ceramic grain");
    assert.equal(appJsSrc.includes("pow((diag -"), false, "fragment shader must avoid transcendental pow(..., 2.0)");
    assert.equal(appJsSrc.includes("fract(u_time)"), false, "fragment shader must not compute per-frame full-screen white noise");
    assert.ok(appJsSrc.includes("exp(-d1 * d1)") && appJsSrc.includes("dot(mdv, mdv)"), "fragment shader must use exact algebraic squares");

    // Both animated canvases must register IntersectionObserver pause hooks
    const ioMatches = appJsSrc.match(/new window\.IntersectionObserver\(/g) || [];
    assert.equal(ioMatches.length, 2, "both mountHeroLightfield and mountDrivingDemo must pause via IntersectionObserver");

    // 2. #/engine 3D Driving Demo: opaque 2D context, diff-only DOM sync, gradient cache & deterministic polygon stream
    assert.ok(appJsSrc.includes('getContext("2d", { alpha: false })'), "3D driving canvas must disable alpha channel compositing");
    assert.equal(appJsSrc.includes('setAttribute("data-demo-tick"'), false, "must not dirty-write data-demo-tick on every animation frame");

    let gradCreates = 0;
    let fills = 0;
    let strokes = 0;
    let nanCoords = 0;
    const checkNum = (...vals) => {
      for (const v of vals) {
        if (!Number.isFinite(v)) nanCoords += 1;
      }
    };
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineJoin: "miter",
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      moveTo(x, y) { checkNum(x, y); },
      lineTo(x, y) { checkNum(x, y); },
      rect(x, y, w, h) { checkNum(x, y, w, h); },
      clip() {},
      fillRect(x, y, w, h) { checkNum(x, y, w, h); fills += 1; },
      arc(x, y, r) { checkNum(x, y, r); },
      ellipse(x, y, rx, ry) { checkNum(x, y, rx, ry); },
      fill() { fills += 1; },
      stroke() { strokes += 1; },
      measureText(t) { return { width: String(t).length * 7.8 }; },
      fillText(t, x, y) { checkNum(x, y); },
      createLinearGradient(x0, y0, x1, y1) {
        checkNum(x0, y0, x1, y1);
        gradCreates += 1;
        return { addColorStop() {} };
      },
    };
    const renderer = createDrivingDemo3DRenderer();
    for (let i = 0; i < 144; i += 1) {
      const u = i / 144;
      const f = evaluateDrivingDemoFrame(u);
      const wipe = u < 0.5 ? 0 : Math.min(1, (u - 0.5) * 8);
      renderer.render(mockCtx, 480, 300, f, 0.016, wipe, { speedUnit: "km/h" });
    }
    assert.equal(nanCoords, 0, "3D driving renderer must emit zero NaN/Infinity coordinates");
    assert.equal(fills, 96388, "3D driving renderer fill count must remain lossless across 144-frame loop");
    assert.equal(strokes, 75831, "3D driving renderer stroke count must remain lossless across 144-frame loop");
    assert.ok(gradCreates <= 80, `sky/ground gradients must be cached across steady frames (got ${gradCreates})`);

    // 3. CSS compositor & backdrop-filter invariants
    assert.equal(appJsSrc.includes("scrollLaserEl.style.width"), false, "scroll laser must not mutate layout width on scroll");
    assert.ok(appJsSrc.includes("scrollLaserEl.style.transform = `scaleX("), "scroll laser must animate via compositor scaleX");
    assert.ok(cssSrc.includes(".hero-stage::after"), "CSS must define native-resolution hero grain overlay");

    const btnBlock = cssSrc.match(/\.btn\s*\{[\s\S]*?\}/)?.[0] || "";
    assert.equal(btnBlock.includes("will-change: transform"), false, "base .btn must not promote all buttons into permanent GPU layers");
    const btnPrimaryBlock = cssSrc.match(/\.btn-primary\s*\{[\s\S]*?\}/)?.[0] || "";
    assert.ok(btnPrimaryBlock.includes("backdrop-filter: none"), "opaque .btn-primary must disable redundant backdrop-filter");
    const btnHumanBlock = cssSrc.match(/\.btn-human\s*\{[\s\S]*?\}/)?.[0] || "";
    assert.ok(btnHumanBlock.includes("backdrop-filter: none"), "opaque .btn-human must disable redundant backdrop-filter");

    const yforkBaseBlock = cssSrc.match(/\.yfork-flow\s*\{[\s\S]*?\}/)?.[0] || "";
    assert.equal(yforkBaseBlock.includes("animation:"), false, "hidden .yfork-flow arm must not run infinite stroke-dashoffset animation");
    assert.ok(cssSrc.includes(".driving-demo-shell.is-offscreen .yfork-flow"), "offscreen driving demo must pause SVG yfork animation");
  });

  await test("15. Adaptive CMAF HLS player controller, live level monitor, manual switcher & R2 intro video support", async () => {
    const {
      createArenaVideoController,
      formatAutoQualityLabel,
      formatHlsLevelLabel,
      normalizeHlsLevels,
    } = await import("./hls-player.js");

    // 1. Level label & sorting helpers
    assert.equal(formatHlsLevelLabel({ height: 1080, frameRate: 60 }), "1080p60");
    assert.equal(formatHlsLevelLabel({ height: 720, frameRate: 60 }), "720p60");
    assert.equal(formatHlsLevelLabel({ height: 720, attrs: { "FRAME-RATE": "30.000" } }), "720p30");
    assert.equal(formatHlsLevelLabel({ height: 1080, frameRate: 30 }), "1080p30");
    assert.equal(formatAutoQualityLabel("自动", "1080p60"), "自动 · 1080p60");
    assert.equal(formatAutoQualityLabel("自动", "720p60"), "自动 · 720p60");
    assert.equal(formatAutoQualityLabel("Auto", "720p30"), "Auto · 720p30");
    assert.equal(formatAutoQualityLabel("자동", ""), "자동");

    const sorted = normalizeHlsLevels([
      { height: 720, width: 1280, frameRate: 30, bitrate: 2000000 },
      { height: 1080, width: 1920, frameRate: 60, bitrate: 9000000 },
      { height: 720, width: 1280, frameRate: 60, bitrate: 4800000 },
    ]);
    assert.deepEqual(sorted.map((l) => [l.label, l.index]), [["1080p60", 1], ["720p60", 2], ["720p30", 0]]);

    // 2. Controller lifecycle with mock Hls: MANIFEST_PARSED -> LEVEL_SWITCHED -> manual nextLevel -> auto -> camera switch zero-leak -> fatal fallback
    const instances = [];
    class MockHls {
      static Events = {
        MANIFEST_PARSED: "hlsManifestParsed",
        LEVEL_SWITCHED: "hlsLevelSwitched",
        ERROR: "hlsError",
      };
      static ErrorTypes = {
        NETWORK_ERROR: "networkError",
        MEDIA_ERROR: "mediaError",
      };
      static isSupported() {
        return true;
      }
      constructor(cfg) {
        this.cfg = cfg;
        this.handlers = new Map();
        this.levels = [
          { height: 720, width: 1280, frameRate: 60, bitrate: 4800000 },
          { height: 720, width: 1280, frameRate: 30, bitrate: 2000000 },
        ];
        this.currentLevel = 0;
        this.nextLevel = -1;
        this.loadedSrc = "";
        this.detached = false;
        this.destroyed = false;
        this.startLoadCalls = 0;
        instances.push(this);
      }
      on(ev, fn) {
        this.handlers.set(ev, fn);
      }
      emit(ev, data) {
        const fn = this.handlers.get(ev);
        if (fn) fn(ev, data);
      }
      loadSource(url) {
        this.loadedSrc = url;
      }
      attachMedia(el) {
        this.media = el;
      }
      startLoad() {
        this.startLoadCalls += 1;
      }
      recoverMediaError() {}
      detachMedia() {
        this.detached = true;
      }
      destroy() {
        this.destroyed = true;
      }
    }

    const makeMockVideo = () => {
      const attrs = new Map();
      return {
        attrs,
        pausedCount: 0,
        loadCount: 0,
        pause() { this.pausedCount += 1; },
        load() { this.loadCount += 1; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        removeAttribute(k) { attrs.delete(k); },
      };
    };

    const mockVideo = makeMockVideo();
    let lastSwitched = null;
    let fallbackReason = "";
    const ctrl = createArenaVideoController({
      videoEl: mockVideo,
      HlsCtor: MockHls,
      onLevelSwitched: (ev) => { lastSwitched = ev; },
      onFallbackMp4: (ev) => { fallbackReason = ev.reason; },
    });

    const r1 = ctrl.attachSource({
      hlsUrl: "https://media.arena.rekart.racing/public/replays/r1/hls/primary/0123456789abcdef/master.m3u8",
      mp4Url: "https://media.arena.rekart.racing/public/replays/r1/v1.mp4",
    });
    assert.equal(r1.mode, "hls");
    assert.equal(instances.length, 1);
    assert.equal(instances[0].cfg.capLevelToPlayerSize, false, "must allow 720p60 even inside narrower modal width");
    instances[0].emit(MockHls.Events.MANIFEST_PARSED, {});
    instances[0].emit(MockHls.Events.LEVEL_SWITCHED, { level: 0 });
    assert.equal(ctrl.getState().activeLevelLabel, "720p60");
    assert.equal(mockVideo.getAttribute("data-hls-active-level"), "720p60");

    // Manual switch to 720p30 (index 1) -> uses smooth hls.nextLevel = 1
    assert.equal(ctrl.setQuality(1), true);
    assert.equal(instances[0].nextLevel, 1);
    instances[0].emit(MockHls.Events.LEVEL_SWITCHED, { level: 1 });
    assert.equal(lastSwitched.levelLabel, "720p30");
    assert.equal(lastSwitched.isAuto, false);

    // Back to Auto -> hls.nextLevel = -1
    assert.equal(ctrl.setQuality("auto"), true);
    assert.equal(instances[0].nextLevel, -1);
    assert.equal(lastSwitched.isAuto, true);

    // Battle camera switch -> strictly detaches & destroys old Hls instance before mounting chase angle
    ctrl.attachSource({
      hlsUrl: "https://media.arena.rekart.racing/public/replays/r1/hls/chase/fedcba9876543210/master.m3u8",
      mp4Url: "https://media.arena.rekart.racing/public/replays/r1/v1_chase.mp4",
    });
    assert.equal(instances[0].detached, true);
    assert.equal(instances[0].destroyed, true);
    assert.equal(instances.length, 2);

    // Fatal network error: 1 retry then smooth MP4 fallback
    instances[1].emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.NETWORK_ERROR, details: "fragLoadError" });
    assert.equal(instances[1].startLoadCalls, 1);
    assert.equal(ctrl.getState().mode, "hls");
    instances[1].emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.NETWORK_ERROR, details: "manifestLoadError" });
    assert.equal(ctrl.getState().mode, "mp4");
    assert.equal(fallbackReason, "manifestLoadError");
    assert.equal(mockVideo.getAttribute("src"), "https://media.arena.rekart.racing/public/replays/r1/v1_chase.mp4");
    assert.equal(instances[1].destroyed, true);

    // Legacy replay without hlsUrl -> direct MP4 mode without creating Hls instance
    const prevCount = instances.length;
    const rLegacy = ctrl.attachSource({
      hlsUrl: "",
      mp4Url: "https://media.arena.rekart.racing/public/replays/old/old.mp4",
    });
    assert.equal(rLegacy.mode, "mp4");
    assert.equal(instances.length, prevCount);
    ctrl.destroy();

    // 3. Portal HTML rendering with HLS + Battle dual-camera + R2 introMediaBaseUrl across zh/en/ko
    for (const [locale, autoLabel] of [["zh", "自动"], ["en", "Auto"], ["ko", "자동"]]) {
      const battleHlsHtml = renderViewHtml("replays", {
        locale,
        replayModalOpen: true,
        replayModalBoard: "battle_single",
        selectedReplayId: "rpl_btl_hls_demo",
        replaysItems: [
          {
            replayId: "rpl_btl_hls_demo",
            board: "battle_single",
            trackId: "village_R01",
            team: "DemoAI",
            finishTimeMs: 95120,
            videoUrl: "https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/primary.mp4",
            videoChaseUrl: "https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/chase.mp4",
            hlsUrl: "https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/hls/primary/0123456789abcdef/master.m3u8",
            hlsChaseUrl: "https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/hls/chase/fedcba9876543210/master.m3u8",
            posterUrl: "https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/poster.jpg",
          },
        ],
      });
      assert.ok(battleHlsHtml.includes('<select') && battleHlsHtml.includes('id="replayQualitySwitch"'), `${locale}: HLS modal must render compact <select id="replayQualitySwitch">`);
      assert.ok(battleHlsHtml.includes(`value="auto" selected>${autoLabel}</option>`), `${locale}: quality selector must render localized auto option`);
      assert.ok(battleHlsHtml.includes('data-hls-src="https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/hls/chase/fedcba9876543210/master.m3u8"'));
      assert.ok(battleHlsHtml.includes('data-replay-hls-src="https://media.arena.rekart.racing/public/replays/rpl_btl_hls_demo/hls/primary/0123456789abcdef/master.m3u8"'));

      // Legacy replay without hlsUrl must NOT render #replayQualitySwitch
      const legacyHtml = renderViewHtml("replays", {
        locale,
        replayModalOpen: true,
        selectedReplayId: "rpl_legacy_only",
        replaysItems: [
          {
            replayId: "rpl_legacy_only",
            board: "single_tt",
            trackId: "village_R01",
            team: "LegacyBot",
            finishTimeMs: 99000,
            videoUrl: "https://media.arena.rekart.racing/public/replays/rpl_legacy_only/v.mp4",
          },
        ],
      });
      assert.equal(legacyHtml.includes('id="replayQualitySwitch"'), false, `${locale}: non-HLS replay must hide quality switcher`);
      assert.ok(legacyHtml.includes('src="https://media.arena.rekart.racing/public/replays/rpl_legacy_only/v.mp4"'));

      // Homepage intro with R2 introMediaBaseUrl uses HLS + R2 MP4 fallback + R2 poster
      const introCfg = resolveSiteConfig({
        REKART_ARENA_INTRO_MEDIA_BASE_URL: "https://media.arena.rekart.racing/public/intro/0123456789abcdef",
      });
      const homeR2Html = renderViewHtml("overview", { locale, siteConfig: introCfg });
      assert.ok(homeR2Html.includes(`data-hls-src="https://media.arena.rekart.racing/public/intro/0123456789abcdef/arena-intro-${locale}/master.m3u8"`));
      assert.ok(homeR2Html.includes(`data-mp4-src="https://media.arena.rekart.racing/public/intro/0123456789abcdef/arena-intro-${locale}.mp4"`));
      assert.ok(homeR2Html.includes(`poster="https://media.arena.rekart.racing/public/intro/0123456789abcdef/arena-intro-${locale}-poster.jpg"`));
      assert.ok(homeR2Html.includes('id="homeQualitySwitch"'));
    }

    // 4. Static bundle includes full hls.min.js (with AudioStreamController/AudioTrackController for demuxed EXT-X-MEDIA audio!) & hls-player.js
    assert.ok(PORTAL_STATIC_FILES.includes("hls.min.js"));
    assert.ok(PORTAL_STATIC_FILES.includes("hls-player.js"));
    const indexSrc = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    assert.ok(indexSrc.includes('<script src="./hls.min.js" defer></script>'));

    const vm = await import("node:vm");
    const hlsBundleCode = fs.readFileSync(path.join(__dirname, "hls.min.js"), "utf8");
    const hlsSandbox = { window: {}, self: {}, navigator: { userAgent: "" }, console };
    hlsSandbox.window = hlsSandbox;
    hlsSandbox.self = hlsSandbox;
    hlsSandbox.globalThis = hlsSandbox;
    vm.runInNewContext(hlsBundleCode, hlsSandbox);
    assert.equal(
      typeof hlsSandbox.Hls?.DefaultConfig?.audioStreamController,
      "function",
      "vendored hls.min.js must include AudioStreamController for shared EXT-X-MEDIA AAC audio",
    );
    assert.equal(
      typeof hlsSandbox.Hls?.DefaultConfig?.audioTrackController,
      "function",
      "vendored hls.min.js must include AudioTrackController for shared EXT-X-MEDIA AAC audio",
    );

    // 5. lazyLoad: true (homepage preload="metadata") uses autoStartLoad: false until play event
    const listeners = new Map();
    const lazyVideo = {
      ...makeMockVideo(),
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      removeEventListener(ev) { listeners.delete(ev); },
    };
    const lazyCtrl = createArenaVideoController({
      videoEl: lazyVideo,
      HlsCtor: MockHls,
      lazyLoad: true,
    });
    lazyCtrl.attachSource({
      hlsUrl: "https://media.arena.rekart.racing/public/intro/0123456789abcdef/arena-intro-zh/master.m3u8",
      mp4Url: "https://media.arena.rekart.racing/public/intro/0123456789abcdef/arena-intro-zh.mp4",
    });
    const lazyInst = instances[instances.length - 1];
    assert.equal(lazyInst.cfg.autoStartLoad, false, "lazyLoad controller must disable eager segment fetching");
    assert.equal(lazyInst.startLoadCalls, 0);
    assert.equal(typeof listeners.get("play"), "function");
    listeners.get("play")();
    assert.equal(lazyInst.startLoadCalls, 1, "play event must trigger lazy startLoad() once");
    lazyCtrl.destroy();
  });

  await test("16. Record Feed row-jump links, independent replay buttons, Warmup redaction & cascade row matcher", () => {
    const defaultCfg = resolveSiteConfig({});
    const trackPools = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "byoa", "track-pools.json"), "utf8"));
    const stage1NowMs = Date.parse("2027-01-01T12:00:00+08:00");

    // 1. Tri-locale live record feed: sibling stretched jump link + independent watch button (zero <button> nested inside <a>)
    const liveFeedItems = [
      {
        id: "hl_abyss_1",
        phase: "phase1_live",
        warmupRankOnly: false,
        kind: "first_benchmark",
        board: "single_tt",
        portalBoard: "tt_single",
        trackId: "abyss_R01",
        team: "BlackLotusLab",
        tasTag: "TAS",
        rank: 1,
        tier: "challenger",
        finishTimeMs: 78368,
        replayId: "rpl_20270101_3a7dd4535a63f7f0_abyss_R01",
        hasKsv: true,
        evaluatedAt: "2027-01-01T03:00:00.000Z",
      },
      {
        id: "hl_btl_pool",
        phase: "phase1_live",
        warmupRankOnly: false,
        kind: "battle_entry",
        board: "battle_popular",
        portalBoard: "battle_popular",
        team: "Rollerlau",
        tasTag: "AI",
        decisionStepDtMs: 16,
        rank: 2,
        tier: "master",
        totalEntries: 4,
        evaluatedAt: "2027-01-01T02:00:00.000Z",
      },
    ];
    const expectedWatchLabels = { zh: "▶ 回放", en: "▶ Replay", ko: "▶ 리플레이" };
    for (const loc of ["zh", "en", "ko"]) {
      const html = renderViewHtml("replays", {
        locale: loc,
        nowMs: stage1NowMs,
        trackPools,
        highlights: liveFeedItems,
        activeBoardId: "tt_single",
        selectedSingleTrackId: "abyss_R01",
        leaderboardWarmupRankOnly: false,
        leaderboardEntries: [
          {
            rank: 1,
            tier: "challenger",
            team: "BlackLotusLab",
            kartId: "plasmav1",
            finishTimeMs: 78368,
            tasTag: "TAS",
            replayId: "rpl_20270101_3a7dd4535a63f7f0_abyss_R01",
            submissionId: "sub_20270101_3a7dd4535a63f7f0",
          },
        ],
        siteConfig: defaultCfg,
      });
      const feedBlock = html.match(/<section[^>]*id="leaderboardRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
      assert.ok(feedBlock.includes(expectedWatchLabels[loc]), `[${loc}] missing record-feed watch button label`);
      assert.ok(
        feedBlock.includes('class="record-feed-jump"') &&
          feedBlock.includes('data-record-team="blacklotuslab"') &&
          feedBlock.includes('data-record-tag="TAS"') &&
          feedBlock.includes('data-record-replay="rpl_20270101_3a7dd4535a63f7f0_abyss_R01"') &&
          feedBlock.includes('href="#/replays?board=tt_single&amp;track=abyss_R01&amp;team=BlackLotusLab&amp;tag=TAS"'),
        `[${loc}] record-feed jump link missing row-targeting attributes`
      );
      assert.ok(
        feedBlock.includes('href="#/replays?board=battle_popular&amp;team=Rollerlau&amp;focus=pool"'),
        `[${loc}] battle_entry card must include focus=pool deep link`
      );
      assert.ok(
        feedBlock.includes('class="record-feed-watch-btn"') &&
          feedBlock.includes('data-lb-watch-replay="rpl_20270101_3a7dd4535a63f7f0_abyss_R01"'),
        `[${loc}] record-feed card with replayId must render independent modal watch button`
      );
      assert.equal(
        /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<button\b/.test(feedBlock),
        false,
        `[${loc}] HTML5 validity: <button> must NEVER be nested inside <a>`
      );
      assert.ok(
        html.includes(
          'data-lb-row-rank="1" data-lb-team="blacklotuslab" data-lb-tag="TAS" data-lb-replay="rpl_20270101_3a7dd4535a63f7f0_abyss_R01" data-lb-sub="sub_20270101_3a7dd4535a63f7f0"'
        ),
        `[${loc}] Stage 1 leaderboard <tr> must expose row-targeting attributes`
      );
    }

    // 2. Warmup Strategy A strictly strips data-record-team, data-record-replay, watch button, and non-owned row data-lb-team
    const warmupHtml = renderViewHtml("replays", {
      locale: "zh",
      nowMs: Date.parse("2026-12-15T12:00:00+08:00"),
      leaderboardExpanded: true,
      trackPools,
      highlights: [
        {
          id: "hl_w1",
          phase: "phase0_warmup",
          warmupRankOnly: true,
          kind: "crown_change",
          board: "single_tt",
          portalBoard: "tt_single",
          trackId: "village_R01",
          team: "Team #1",
          tasTag: "AI",
          rank: 1,
          tier: "challenger",
          replayId: "rpl_should_never_render",
          evaluatedAt: "2026-12-15T03:00:00.000Z",
        },
      ],
      leaderboardWarmupRankOnly: true,
      myTeams: [{ teamSlug: "MyOwnBot" }],
      leaderboardEntries: [
        { rank: 1, tier: "challenger", team: "Team #1", finishTimeMs: 49000, tasTag: "AI", replayId: "rpl_anon_1" },
        { rank: 2, tier: "master", team: "MyOwnBot", isMine: true, finishTimeMs: 50500, tasTag: "AI", replayId: "rpl_mine_2" },
      ],
      siteConfig: defaultCfg,
    });
    const warmFeed = warmupHtml.match(/<section[^>]*id="leaderboardRecordFeed"[\s\S]*?<\/section>/)?.[0] || "";
    assert.equal(warmFeed.includes("record-feed-watch-btn"), false, "Warmup record feed must omit replay button");
    assert.equal(warmFeed.includes("data-record-team"), false, "Warmup record feed must omit data-record-team");
    assert.equal(warmFeed.includes("rpl_should_never_render"), false, "Warmup record feed must omit data-record-replay");
    assert.equal(warmupHtml.includes("rpl_anon_1"), false, "Warmup non-owned row must omit data-lb-replay");
    assert.ok(warmupHtml.includes('data-lb-team="myownbot"') && warmupHtml.includes('data-lb-replay="rpl_mine_2"'), "Warmup owned row keeps own attributes");

    // 3. Cascade row matcher (`matchLeaderboardFocusTarget`): replayId -> subId -> (team, tag, dt) -> (team, tag) -> team, plus battle_entry pool-first fallback
    const lbRows = [
      { index: 0, teamKey: "alphabot", tag: "TAS", dtMs: 0, replayId: "rpl_alpha_tas", subId: "sub_alpha_tas" },
      { index: 1, teamKey: "alphabot", tag: "AI", dtMs: 8, replayId: "rpl_alpha_ai8_v2", subId: "sub_alpha_ai8_v2" },
      { index: 2, teamKey: "alphabot", tag: "AI", dtMs: 16, replayId: "rpl_alpha_ai16", subId: "sub_alpha_ai16" },
      { index: 3, teamKey: "gammaracer", tag: "AI", dtMs: 16, replayId: "rpl_gamma_btl", subId: "sub_gamma_1" },
    ];
    const bpRows = [
      { index: 0, teamKey: "freshpoolteam", subId: "sub_fresh_pool_1" },
    ];

    // Exact replayId wins
    const exactHit = matchLeaderboardFocusTarget(
      { teamKey: "alphabot", tag: "AI", dtMs: 8, replayId: "rpl_alpha_ai16" },
      { leaderboardRows: lbRows }
    );
    assert.equal(exactHit?.table, "leaderboard");
    assert.equal(exactHit?.row?.index, 2);

    // Stale replayId (team improved own 8ms AI slot from v1 -> v2) falls back to exact (teamKey, "AI", 8) slot, NOT TAS row 0!
    const slotFallbackHit = matchLeaderboardFocusTarget(
      { teamKey: "alphabot", tag: "AI", dtMs: 8, replayId: "rpl_alpha_ai8_old_v1" },
      { leaderboardRows: lbRows }
    );
    assert.equal(slotFallbackHit?.table, "leaderboard");
    assert.equal(slotFallbackHit?.row?.index, 1);

    // Battle entry: prefers battlePoolRows when still waiting in pool, falls back to leaderboardRows once raced
    const poolHit = matchLeaderboardFocusTarget(
      { teamKey: "freshpoolteam", kind: "battle_entry" },
      { leaderboardRows: lbRows, battlePoolRows: bpRows, isBattleBoard: true }
    );
    assert.equal(poolHit?.table, "battlePool");
    assert.equal(poolHit?.row?.teamKey, "freshpoolteam");

    const racedBattleEntryHit = matchLeaderboardFocusTarget(
      { teamKey: "gammaracer", kind: "battle_entry" },
      { leaderboardRows: lbRows, battlePoolRows: bpRows, isBattleBoard: true }
    );
    assert.equal(racedBattleEntryHit?.table, "leaderboard");
    assert.equal(racedBattleEntryHit?.row?.index, 3);
  });

  await test("17. Pinned pending leaderboard rows, inline rendering status progress & native client video switcher across zh/en/ko", () => {
    const defaultCfg = resolveSiteConfig({});
    const stage1NowMs = Date.parse("2027-01-01T14:00:00+08:00");
    const expectedPendingRunning = { zh: "评测中", en: "Running", ko: "채점 중" };
    const expectedRenderingProg = { zh: "渲染中 (5/22)", en: "Rendering (5/22)", ko: "렌더링 중 (5/22)" };
    const expectedNativeTab = { zh: "原版实机回放", en: "Original Client", ko: "오리지널 클라이언트" };
    const expectedWebTab = { zh: "ReKart 客户端回放", en: "ReKart Client", ko: "ReKart 클라이언트" };

    for (const loc of ["zh", "en", "ko"]) {
      const html = renderViewHtml("replays", {
        locale: loc,
        nowMs: stage1NowMs,
        activeBoardId: "tt_popular",
        leaderboardWarmupRankOnly: false,
        leaderboardPendingEntries: [
          {
            status: "running",
            team: "ChallengerOne",
            tasTag: "AI",
            privacyMode: "standard",
            kartId: "whiteknightxun",
            pendingCount: 2,
          },
          {
            status: "queued_ciphertext",
            team: "CipherRacer",
            tasTag: "TAS",
            privacyMode: "confidential",
            kartId: null,
          },
        ],
        leaderboardEntries: [
          {
            rank: 1,
            tier: "challenger",
            team: "Rollerlau",
            kartId: "plasmav1",
            finishTimeMs: 2544432,
            tasTag: "AI",
            decisionStepDtMs: 16,
            replayId: "rpl_pop_1",
            replayStatus: "rendering",
            replayReadyCount: 5,
            replayCount: 22,
            hasNativeVideo: true,
            nativeVerified: true,
          },
        ],
        replayModalOpen: true,
        selectedReplayId: "rpl_pop_1",
        replaysItems: [
          {
            replayId: "rpl_pop_1",
            board: "popular_tt",
            trackId: "abyss_R01",
            team: "Rollerlau",
            kartId: "plasmav1",
            tasTag: "AI",
            finishTimeMs: 112000,
            videoUrl: "https://media.arena.rekart.racing/public/replays/rpl_pop_1/web.mp4",
            videoNativeUrl: "https://media.arena.rekart.racing/public/replays/rpl_pop_1/native_1234.mp4",
            nativeVerified: true,
            ksvxUrl: "/v1/replays/rpl_pop_1/ksvx",
            ksvUrl: "/v1/replays/rpl_pop_1/ksv",
          },
        ],
        siteConfig: defaultCfg,
      });

      // Pending rows appear BEFORE Rank #1 without shifting Rank #1
      const pendingIdx = html.indexOf('data-lb-pending-row="1"');
      const rank1Idx = html.indexOf('data-lb-row-rank="1"');
      assert.ok(pendingIdx > 0 && rank1Idx > pendingIdx, `[${loc}] pending rows must render above #1 row`);
      assert.ok(html.includes(expectedPendingRunning[loc]), `[${loc}] missing running pill label`);
      assert.ok(html.includes(">×2<"), `[${loc}] missing collapsed pendingCount ×2 badge`);
      assert.ok(html.includes(expectedRenderingProg[loc]), `[${loc}] missing inline rendering progress label`);
      assert.ok(html.includes("lb-action-btn is-video is-rendering"), `[${loc}] missing .is-rendering class`);
      assert.ok(html.includes("lb-native-pill"), `[${loc}] missing inline native video badge`);

      // Modal dual-source switcher (`Web Theater` vs `Original Client`) + verified chip
      assert.ok(
        html.includes('data-replay-video-variant="web_theater"') &&
          html.includes('data-replay-video-variant="native_client"') &&
          html.includes(expectedWebTab[loc]) &&
          html.includes(expectedNativeTab[loc]) &&
          html.includes("is-native-verified"),
        `[${loc}] replay modal missing Web vs Original Client dual video switcher`
      );
    }
  });

  console.log(`\nALL ${passed} PORTAL TESTS PASSED.`);
}

run().catch((err) => {
  console.error("\nPORTAL TEST FAILED:", err);
  process.exit(1);
});
