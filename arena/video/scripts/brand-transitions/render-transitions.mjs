#!/usr/bin/env node
/**
 * Deterministic 1920x1080 @ 60.000 fps Motion Graphics Renderer for
 * ReKart Arena Intro & Outro Video Transitions.
 *
 * Uses the exact official SVG Logo, Brand Wordmark, Title, and Apex Ceramic /
 * Obsidian Motorsport palette from `arena/portal/{index.html,styles.css,i18n.js}`.
 *
 * Renders frame-by-frame via headless Chrome CDP (`Page.captureScreenshot`) piped
 * directly into `ffmpeg` so every curve is mathematically exact at 60 fps with
 * zero dropped frames. Produces:
 *   1. `rekart-arena-intro-light-1080p60.mp4`  (3.6s, ceramic studio -> diagonal wipe out)
 *   2. `rekart-arena-outro-light-1080p60.mp4`  (4.8s, diagonal wipe in -> ceramic studio CTA -> fade)
 *   3. `rekart-arena-intro-dark-1080p60.mp4`   (3.6s, obsidian dark variant)
 *   4. `rekart-arena-outro-dark-1080p60.mp4`   (4.8s, obsidian dark variant)
 *   5. `rekart-arena-intro-light-alpha.mov`    (ProRes 4444 with true alpha wipe-out for NLE overlay)
 *   6. `rekart-arena-outro-light-alpha.mov`    (ProRes 4444 with true alpha wipe-in for NLE overlay)
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const require = createRequire(import.meta.url);
const { launchBrowser, cleanupBrowser, openPage, evaluate } = require(
  path.join(REPO_ROOT, "WebClient", "tests", "harness.js")
);

const OUT_DIR = path.resolve(
  process.env.REKART_BRAND_TRANSITIONS_OUT ||
    path.join(os.homedir(), ".cache", "rekart-arena-video-assets", "brand-transitions")
);
const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 60;

function findMacBrowser() {
  const cands = [
    process.env.EDGE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);
  for (const p of cands) if (fs.existsSync(p)) return p;
  throw new Error("No Chrome/Edge binary found");
}

function buildMotionHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --studio: #f6f8fc;
    --ceramic: #ffffff;
    --obsidian: #050914;
    --obsidian-2: #0a1224;
    --ink: #050914;
    --ink-muted: #52627f;
    --cobalt: #0044ff;
    --vermilion: #ff2612;
    --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background: transparent;
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
  }
  #stage {
    position: relative;
    width: 1920px;
    height: 1080px;
    overflow: hidden;
  }
  #bgLayer {
    position: absolute;
    inset: 0;
  }
  #gridCanvas, #wipeCanvas {
    position: absolute;
    inset: 0;
    width: 1920px;
    height: 1080px;
    pointer-events: none;
  }
  #contentLayer {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    will-change: transform, opacity;
  }
  .logo-lockup {
    display: flex;
    align-items: center;
    gap: 34px;
    margin-bottom: 30px;
  }
  .logo-svg-wrap {
    width: 136px;
    height: 107px;
    position: relative;
    filter: drop-shadow(0 16px 34px rgba(0, 68, 255, 0.22));
  }
  .logo-svg-wrap svg {
    width: 100%;
    height: 100%;
    overflow: visible;
  }
  .wordmark-mask {
    overflow: hidden;
    padding: 4px 6px;
  }
  .brand-wordmark {
    font-size: 92px;
    line-height: 1.02;
    font-weight: 500;
    letter-spacing: -0.03em;
    white-space: nowrap;
  }
  .brand-wordmark strong {
    font-weight: 900;
    letter-spacing: -0.025em;
  }
  .accent-rule {
    height: 4px;
    width: 560px;
    border-radius: 999px;
    margin: 6px 0 30px;
    position: relative;
    overflow: hidden;
  }
  .accent-rule-cobalt {
    position: absolute;
    left: 0; top: 0; bottom: 0;
    width: 78%;
    background: var(--cobalt);
  }
  .accent-rule-red {
    position: absolute;
    right: 0; top: 0; bottom: 0;
    width: 22%;
    background: var(--vermilion);
  }
  .title-mask {
    overflow: hidden;
    padding: 4px 12px;
  }
  .main-title {
    font-size: 56px;
    font-weight: 800;
    letter-spacing: 0.06em;
    line-height: 1.16;
    text-align: center;
    white-space: nowrap;
  }
  .en-title-mask {
    overflow: hidden;
    margin-top: 8px;
    padding: 2px 12px;
  }
  .en-title {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: 0.28em;
    line-height: 1.25;
    text-align: center;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .sub-mask {
    overflow: hidden;
    margin-top: 26px;
    padding: 4px 12px;
  }
  .sub-line {
    display: inline-flex;
    align-items: center;
    gap: 18px;
    font-size: 25px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  .sub-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--vermilion);
    display: inline-block;
    flex-shrink: 0;
  }
  .intro-url-mask {
    overflow: hidden;
    margin-top: 16px;
    padding: 4px 12px;
  }
  .intro-url {
    font-family: var(--font-mono);
    font-size: 25px;
    font-weight: 700;
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
  .cta-wrap {
    margin-top: 34px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 20px;
  }
  .cta-pill {
    position: relative;
    overflow: hidden;
    display: inline-flex;
    align-items: center;
    gap: 16px;
    padding: 18px 46px;
    border-radius: 999px;
    background: var(--cobalt);
    color: #ffffff;
    font-family: var(--font-mono);
    font-size: 32px;
    font-weight: 800;
    letter-spacing: 0.03em;
    box-shadow: 0 18px 42px rgba(0, 68, 255, 0.34);
  }
  .cta-pill-sheen {
    position: absolute;
    top: -20%;
    bottom: -20%;
    width: 140px;
    background: linear-gradient(90deg, transparent, rgba(255,255,255,0.42), transparent);
    transform: skewX(-22deg);
  }
  .cta-foot {
    display: inline-flex;
    align-items: center;
    gap: 16px;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  #fadeCover {
    position: absolute;
    inset: 0;
    background: #050914;
    pointer-events: none;
    opacity: 0;
  }
</style>
</head>
<body>
<div id="stage">
  <div id="bgLayer"></div>
  <canvas id="gridCanvas" width="1920" height="1080"></canvas>
  <div id="contentLayer">
    <div class="logo-lockup" id="logoLockup">
      <div class="logo-svg-wrap" id="logoWrap">
        <svg viewBox="0 0 28 22" fill="none">
          <path id="logoBlue" d="M5.5 20L12.5 2H26.5L19.5 20H5.5Z" fill="#0044FF" />
          <path id="logoRed" d="M1 20L6.8 5.2H11L5.2 20H1Z" fill="#FF2612" />
          <path id="logoSlash" d="M13.8 20L18.8 7.2" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="square" stroke-dasharray="18" stroke-dashoffset="18" />
        </svg>
      </div>
      <div class="wordmark-mask">
        <div class="brand-wordmark" id="brandWordmark">ReKart <strong>Arena</strong></div>
      </div>
    </div>
    <div class="accent-rule" id="accentRule">
      <div class="accent-rule-cobalt"></div>
      <div class="accent-rule-red"></div>
    </div>
    <div class="title-mask">
      <div class="main-title" id="mainTitle">AI 竞速公开赛</div>
    </div>
    <div class="en-title-mask">
      <div class="en-title" id="enTitle">AI RACING OPEN</div>
    </div>
    <div class="sub-mask">
      <div class="sub-line" id="subLine">
        <span id="subA">8 AI 实机同场竞速</span>
        <span class="sub-dot" id="subDot"></span>
        <span id="subB">Live 8-AI Race</span>
      </div>
    </div>
    <div class="intro-url-mask" id="introUrlMask">
      <div class="intro-url" id="introUrl">https://arena.rekart.racing</div>
    </div>
    <div class="cta-wrap" id="ctaWrap" style="display:none">
      <div class="cta-pill" id="ctaPill">
        <div class="cta-pill-sheen" id="ctaSheen"></div>
        <span>https://arena.rekart.racing</span>
      </div>
      <div class="cta-foot" id="ctaFoot">
        <span>10 分钟上手 · 任意框架</span>
        <span class="sub-dot"></span>
        <span>Start in ~10 Min · Any Framework</span>
      </div>
    </div>
  </div>
  <canvas id="wipeCanvas" width="1920" height="1080"></canvas>
  <div id="fadeCover"></div>
</div>
<script>
(() => {
  const clamp01 = (v) => (v <= 0 ? 0 : v >= 1 ? 1 : v);
  const seg = (t, a, b) => clamp01((t - a) / Math.max(1e-6, b - a));
  const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));
  const easeInOutCubic = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const easeOutQuart = (x) => 1 - Math.pow(1 - x, 4);

  const bgLayer = document.getElementById("bgLayer");
  const gridCanvas = document.getElementById("gridCanvas");
  const gctx = gridCanvas.getContext("2d");
  const wipeCanvas = document.getElementById("wipeCanvas");
  const wctx = wipeCanvas.getContext("2d");
  const contentLayer = document.getElementById("contentLayer");
  const logoBlue = document.getElementById("logoBlue");
  const logoRed = document.getElementById("logoRed");
  const logoSlash = document.getElementById("logoSlash");
  const brandWordmark = document.getElementById("brandWordmark");
  const accentRule = document.getElementById("accentRule");
  const mainTitle = document.getElementById("mainTitle");
  const enTitle = document.getElementById("enTitle");
  const subLine = document.getElementById("subLine");
  const subA = document.getElementById("subA");
  const subDot = document.getElementById("subDot");
  const subB = document.getElementById("subB");
  const introUrlMask = document.getElementById("introUrlMask");
  const introUrl = document.getElementById("introUrl");
  const ctaWrap = document.getElementById("ctaWrap");
  const ctaPill = document.getElementById("ctaPill");
  const ctaSheen = document.getElementById("ctaSheen");
  const ctaFoot = document.getElementById("ctaFoot");
  const fadeCover = document.getElementById("fadeCover");

  let CFG = { kind: "intro", theme: "light", alpha: false, duration: 3.6 };

  window.__configure = (cfg) => {
    CFG = { ...CFG, ...cfg };
    const dark = CFG.theme === "dark";
    const bgStyle = dark
      ? "radial-gradient(1200px 760px at 50% 38%, #0f1c3a 0%, #070d1d 55%, #050914 100%)"
      : "radial-gradient(1250px 760px at 50% 38%, #ffffff 0%, #f5f7fc 58%, #e9eff9 100%)";
    bgLayer.style.background = bgStyle;
    brandWordmark.style.color = dark ? "#f8fafc" : "#050914";
    mainTitle.style.color = dark ? "#f8fafc" : "#050914";
    enTitle.style.color = dark ? "#6ea8ff" : "#0044ff";
    subLine.style.color = dark ? "#9fb3d9" : "#4a5b7c";
    introUrl.style.color = dark ? "#dbe8ff" : "#0f1e3d";
    ctaFoot.style.color = dark ? "#9fb3d9" : "#4a5b7c";
    if (CFG.kind === "outro") {
      subA.textContent = "免费参赛 · 开源公平";
      subDot.style.display = "inline-block";
      subB.textContent = "Free to Enter · Open & Fair";
      introUrlMask.style.display = "none";
      ctaWrap.style.display = "flex";
    } else {
      subA.textContent = "8 AI 实机同场竞速";
      subDot.style.display = "inline-block";
      subB.textContent = "Live 8-AI Race";
      introUrlMask.style.display = "block";
      ctaWrap.style.display = "none";
    }
  };

  function drawGrid(t, dark, alphaScale) {
    gctx.clearRect(0, 0, 1920, 1080);
    if (alphaScale <= 0.001) return;
    gctx.save();
    gctx.globalAlpha = alphaScale;

    // Subtle precision engineering grid
    const step = 96;
    const driftX = (t * 24) % step;
    gctx.strokeStyle = dark ? "rgba(148, 184, 255, 0.055)" : "rgba(5, 9, 20, 0.045)";
    gctx.lineWidth = 1;
    gctx.beginPath();
    for (let x = -step + driftX; x < 1920 + step; x += step) {
      gctx.moveTo(x, 0);
      gctx.lineTo(x, 1080);
    }
    for (let y = 0; y < 1080; y += step) {
      gctx.moveTo(0, y);
      gctx.lineTo(1920, y);
    }
    gctx.stroke();

    // Subtle motorsport corner diagonal speed accents matching the logo slant (~21.8 deg)
    const slant = 380;
    const gx = gctx.createLinearGradient(0, 0, 1920, 0);
    gx.addColorStop(0, dark ? "rgba(0, 68, 255, 0.16)" : "rgba(0, 68, 255, 0.07)");
    gx.addColorStop(0.5, "rgba(0, 68, 255, 0)");
    gx.addColorStop(1, dark ? "rgba(255, 38, 18, 0.14)" : "rgba(255, 38, 18, 0.065)");
    gctx.fillStyle = gx;
    gctx.fillRect(0, 0, 1920, 1080);

    // Racing lane telemetry strips (subtle background diagonals)
    const bandShift = t * 48;
    gctx.fillStyle = dark ? "rgba(0, 68, 255, 0.08)" : "rgba(0, 68, 255, 0.045)";
    gctx.beginPath();
    gctx.moveTo(1560 - bandShift * 0.4, 0);
    gctx.lineTo(1710 - bandShift * 0.4, 0);
    gctx.lineTo(1710 - slant - bandShift * 0.4, 1080);
    gctx.lineTo(1560 - slant - bandShift * 0.4, 1080);
    gctx.closePath();
    gctx.fill();

    gctx.fillStyle = dark ? "rgba(255, 38, 18, 0.09)" : "rgba(255, 38, 18, 0.05)";
    gctx.beginPath();
    gctx.moveTo(1735 - bandShift * 0.4, 0);
    gctx.lineTo(1775 - bandShift * 0.4, 0);
    gctx.lineTo(1775 - slant - bandShift * 0.4, 1080);
    gctx.lineTo(1735 - slant - bandShift * 0.4, 1080);
    gctx.closePath();
    gctx.fill();

    gctx.restore();
  }

  // Draws diagonal racing-blade wipe across screen for transitions
  function drawDiagonalBlades(p) {
    wctx.clearRect(0, 0, 1920, 1080);
    if (p <= 0.001 || p >= 0.999) return;
    const slant = 420;
    const totalTravel = 1920 + slant + 760;
    const leadX = -520 + easeInOutCubic(p) * totalTravel;

    const drawBlade = (xLeft, width, color) => {
      wctx.fillStyle = color;
      wctx.beginPath();
      wctx.moveTo(xLeft + slant, 0);
      wctx.lineTo(xLeft + slant + width, 0);
      wctx.lineTo(xLeft + width, 1080);
      wctx.lineTo(xLeft, 1080);
      wctx.closePath();
      wctx.fill();
    };
    drawBlade(leadX - 180, 260, "#0044FF");
    drawBlade(leadX - 280, 96, "#FF2612");
    drawBlade(leadX - 42, 26, "#FFFFFF");
  }

  window.__setTime = (t) => {
    const dark = CFG.theme === "dark";
    const isIntro = CFG.kind === "intro";
    const dur = CFG.duration;

    // Reset clip paths
    let bgMaskClip = "none";
    let stageAlpha = 1;
    let fadeOutToBlack = 0;

    if (isIntro) {
      // Intro: opening slash reveal (0..0.55s) -> lockup & title (0.35..1.55s) -> hold -> diagonal wipe-out (2.80..3.55s)
      const openP = seg(t, 0.0, 0.52);
      const wipeOutP = seg(t, dur - 0.80, dur - 0.05);

      // Background & content clip out cleanly behind the diagonal blade during wipeOut
      if (wipeOutP > 0) {
        const slantPct = (420 / 1920) * 100;
        const cut = easeInOutCubic(wipeOutP) * (100 + slantPct + 25) - 10;
        // Keep region to the RIGHT of the sweeping diagonal blade
        const topX = Math.max(0, Math.min(100, cut));
        const botX = Math.max(0, Math.min(100, cut - slantPct));
        bgMaskClip = \`polygon(\${topX}% 0%, 100% 0%, 100% 100%, \${botX}% 100%)\`;
      }

      bgLayer.style.clipPath = bgMaskClip;
      gridCanvas.style.clipPath = bgMaskClip;
      contentLayer.style.clipPath = bgMaskClip;

      // In non-alpha MP4 mode, reveal clean obsidian behind the wipe-out so cutting into gameplay is seamless
      document.body.style.background = CFG.alpha ? "transparent" : "#050914";

      // Entrance choreography
      const redP = easeOutExpo(seg(t, 0.16, 0.72));
      const blueP = easeOutExpo(seg(t, 0.26, 0.88));
      const slashP = easeOutQuart(seg(t, 0.56, 1.04));
      const wordP = easeOutExpo(seg(t, 0.46, 1.12));
      const ruleP = easeOutExpo(seg(t, 0.64, 1.24));
      const titleP = easeOutExpo(seg(t, 0.72, 1.38));
      const enP = easeOutExpo(seg(t, 0.82, 1.46));
      const subP = easeOutExpo(seg(t, 0.96, 1.56));
      const urlP = easeOutExpo(seg(t, 1.06, 1.66));

      logoRed.style.transform = \`translate(\${(1 - redP) * -10}px, \${(1 - redP) * 12}px)\`;
      logoRed.style.opacity = String(redP);
      logoBlue.style.transform = \`translate(\${(1 - blueP) * -12}px, \${(1 - blueP) * 14}px)\`;
      logoBlue.style.opacity = String(blueP);
      logoSlash.style.strokeDashoffset = String(18 * (1 - slashP));

      brandWordmark.style.transform = \`translateY(\${(1 - wordP) * 105}%)\`;
      brandWordmark.style.opacity = String(wordP);

      accentRule.style.transform = \`scaleX(\${ruleP})\`;
      accentRule.style.opacity = String(ruleP);

      mainTitle.style.transform = \`translateY(\${(1 - titleP) * 115}%)\`;
      mainTitle.style.opacity = String(titleP);

      enTitle.style.transform = \`translateY(\${(1 - enP) * 115}%)\`;
      enTitle.style.opacity = String(enP);

      subLine.style.transform = \`translateY(\${(1 - subP) * 120}%)\`;
      subLine.style.opacity = String(subP);

      introUrl.style.transform = \`translateY(\${(1 - urlP) * 120}%)\`;
      introUrl.style.opacity = String(urlP);

      // Subtle living zoom-in drift during hero hold
      const scale = 0.985 + 0.025 * clamp01(t / dur);
      contentLayer.style.transform = \`scale(\${scale.toFixed(4)})\`;

      drawGrid(t, dark, easeOutQuart(openP));
      if (openP < 1 && openP > 0) {
        drawDiagonalBlades(openP);
      } else if (wipeOutP > 0) {
        drawDiagonalBlades(wipeOutP);
      } else {
        wctx.clearRect(0, 0, 1920, 1080);
      }

      if (!CFG.alpha) {
        // Gentle fade-in on very first 0.18s
        const fadeIn = 1 - easeOutQuart(seg(t, 0.0, 0.18));
        fadeCover.style.opacity = String(fadeIn);
      } else {
        fadeCover.style.opacity = "0";
      }
    } else {
      // Outro: diagonal wipe-in (0.00..0.72s) -> logo + title + CTA pill reveal -> sheen -> fade out (4.20..4.80s)
      const wipeInP = seg(t, 0.02, 0.74);
      const fadeOutP = seg(t, dur - 0.60, dur);

      if (wipeInP < 1) {
        const slantPct = (420 / 1920) * 100;
        const cut = easeInOutCubic(wipeInP) * (100 + slantPct + 25) - 10;
        const topX = Math.max(0, Math.min(100, cut));
        const botX = Math.max(0, Math.min(100, cut - slantPct));
        // Reveal region to the LEFT of the sweeping diagonal blade
        bgMaskClip = \`polygon(0% 0%, \${topX}% 0%, \${botX}% 100%, 0% 100%)\`;
      }

      bgLayer.style.clipPath = bgMaskClip;
      gridCanvas.style.clipPath = bgMaskClip;
      contentLayer.style.clipPath = bgMaskClip;

      document.body.style.background = CFG.alpha ? "transparent" : "#050914";

      const redP = easeOutExpo(seg(t, 0.42, 0.96));
      const blueP = easeOutExpo(seg(t, 0.52, 1.12));
      const slashP = easeOutQuart(seg(t, 0.80, 1.28));
      const wordP = easeOutExpo(seg(t, 0.68, 1.32));
      const ruleP = easeOutExpo(seg(t, 0.88, 1.44));
      const titleP = easeOutExpo(seg(t, 0.96, 1.56));
      const enP = easeOutExpo(seg(t, 1.06, 1.64));
      const subP = easeOutExpo(seg(t, 1.18, 1.74));
      const ctaP = easeOutExpo(seg(t, 1.34, 1.98));

      logoRed.style.transform = \`translate(\${(1 - redP) * -10}px, \${(1 - redP) * 12}px)\`;
      logoRed.style.opacity = String(redP);
      logoBlue.style.transform = \`translate(\${(1 - blueP) * -12}px, \${(1 - blueP) * 14}px)\`;
      logoBlue.style.opacity = String(blueP);
      logoSlash.style.strokeDashoffset = String(18 * (1 - slashP));

      brandWordmark.style.transform = \`translateY(\${(1 - wordP) * 105}%)\`;
      brandWordmark.style.opacity = String(wordP);

      accentRule.style.transform = \`scaleX(\${ruleP})\`;
      accentRule.style.opacity = String(ruleP);

      mainTitle.style.transform = \`translateY(\${(1 - titleP) * 115}%)\`;
      mainTitle.style.opacity = String(titleP);

      enTitle.style.transform = \`translateY(\${(1 - enP) * 115}%)\`;
      enTitle.style.opacity = String(enP);

      subLine.style.transform = \`translateY(\${(1 - subP) * 120}%)\`;
      subLine.style.opacity = String(subP);

      ctaWrap.style.transform = \`translateY(\${(1 - ctaP) * 34}px)\`;
      ctaWrap.style.opacity = String(ctaP);

      const sheenP = seg(t, 2.15, 3.15);
      ctaSheen.style.left = \`\${-180 + sheenP * 780}px\`;

      const scale = 1.015 - 0.02 * clamp01(t / dur);
      contentLayer.style.transform = \`scale(\${scale.toFixed(4)})\`;

      drawGrid(t, dark, 1);
      if (wipeInP > 0 && wipeInP < 1) {
        drawDiagonalBlades(wipeInP);
      } else {
        wctx.clearRect(0, 0, 1920, 1080);
      }

      if (!CFG.alpha) {
        fadeCover.style.opacity = String(easeInOutCubic(fadeOutP));
      } else {
        // In alpha mode, fade stage opacity cleanly to 0 at end
        stageAlpha = 1 - easeInOutCubic(fadeOutP);
        document.getElementById("stage").style.opacity = String(stageAlpha);
        fadeCover.style.opacity = "0";
      }
    }
  };
})();
</script>
</body>
</html>`;
}

async function renderClip(cdp, spec) {
  const totalFrames = Math.round(spec.duration * FPS);
  const outPath = path.join(OUT_DIR, spec.fileName);

  await evaluate(cdp, `window.__configure(${JSON.stringify(spec)})`);
  if (spec.alpha) {
    await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });
  } else {
    await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 5, g: 9, b: 20, a: 1 },
    });
  }

  const ffArgs = spec.alpha
    ? [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-framerate",
        String(FPS),
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-i",
        "-",
        "-c:v",
        "prores_ks",
        "-profile:v",
        "4444",
        "-pix_fmt",
        "yuva444p10le",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        outPath,
      ]
    : [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-framerate",
        String(FPS),
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-profile:v",
        "high",
        "-level",
        "4.2",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "16",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-color_range",
        "tv",
        "-movflags",
        "+faststart",
        outPath,
      ];

  const ff = spawn("ffmpeg", ffArgs, { stdio: ["pipe", "inherit", "pipe"] });
  let ffStderr = "";
  ff.stderr.on("data", (d) => {
    ffStderr += String(d);
  });
  const ffDone = new Promise((resolve, reject) => {
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${ffStderr}`));
    });
  });

  for (let f = 0; f < totalFrames; f += 1) {
    const t = f / FPS;
    await evaluate(cdp, `window.__setTime(${t.toFixed(6)})`);
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    });
    const buf = Buffer.from(shot.data, "base64");
    if (!ff.stdin.write(buf)) {
      await new Promise((res) => ff.stdin.once("drain", res));
    }
  }
  ff.stdin.end();
  await ffDone;

  // Objective ffprobe audit (H2)
  const probe = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt,width,height,avg_frame_rate,nb_frames:format=duration,size",
      "-of",
      "json",
      outPath,
    ],
    { encoding: "utf8" }
  );
  const parsed = JSON.parse(probe.stdout || "{}");
  const st = parsed.streams?.[0] || {};
  const fmt = parsed.format || {};
  return {
    fileName: spec.fileName,
    path: outPath,
    kind: spec.kind,
    theme: spec.theme,
    alpha: spec.alpha,
    codec: st.codec_name,
    pixFmt: st.pix_fmt,
    width: Number(st.width),
    height: Number(st.height),
    fps: st.avg_frame_rate,
    frames: Number(st.nb_frames) || totalFrames,
    durationSec: Number(Number(fmt.duration || spec.duration).toFixed(2)),
    sizeMB: Number((fs.statSync(outPath).size / (1024 * 1024)).toFixed(2)),
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const htmlPath = path.join(OUT_DIR, "motion-template.html");
  fs.writeFileSync(htmlPath, buildMotionHtml(), "utf8");

  const browser = await launchBrowser({
    autoStartRace: false,
    edgePath: findMacBrowser(),
    gpu: "enable",
    windowSize: [WIDTH, HEIGHT],
    tag: "brand-motion",
    extraArgs: ["--use-gl=angle", "--use-angle=metal"],
  });

  const specs = [
    { fileName: "rekart-arena-intro-light-1080p60.mp4", kind: "intro", theme: "light", alpha: false, duration: 3.6 },
    { fileName: "rekart-arena-outro-light-1080p60.mp4", kind: "outro", theme: "light", alpha: false, duration: 4.8 },
    { fileName: "rekart-arena-intro-dark-1080p60.mp4",  kind: "intro", theme: "dark",  alpha: false, duration: 3.6 },
    { fileName: "rekart-arena-outro-dark-1080p60.mp4",  kind: "outro", theme: "dark",  alpha: false, duration: 4.8 },
    { fileName: "rekart-arena-intro-light-alpha.mov",   kind: "intro", theme: "light", alpha: true,  duration: 3.6 },
    { fileName: "rekart-arena-outro-light-alpha.mov",   kind: "outro", theme: "light", alpha: true,  duration: 4.8 },
  ];

  const results = [];
  try {
    const page = await openPage(browser, `file://${htmlPath}`);
    const { cdp } = page;
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: WIDTH,
      screenHeight: HEIGHT,
    });
    for (const s of specs) {
      const r = await renderClip(cdp, s);
      results.push(r);
      console.log(
        `OK ${r.fileName.padEnd(40)} ${r.width}x${r.height}@${r.fps} ${r.codec}/${r.pixFmt} ${r.durationSec}s (${r.frames}f) ${r.sizeMB}MB`
      );
    }
  } finally {
    cleanupBrowser(browser);
  }

  fs.writeFileSync(path.join(OUT_DIR, "transitions-summary.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`\nALL ${results.length} BRAND TRANSITIONS READY -> ${OUT_DIR}`);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
