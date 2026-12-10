/**
 * ReKart Arena Dashboard — Local 3D Replay Workbench Controller
 *
 * Manages the "3D Replay" tab inside `serve-dashboard.mjs`:
 *   - Local official art / BYOA pack configuration (`GET/POST /api/config`)
 *   - On-demand replay recording (`tt`, `battle`, `ghost`) & `.ksv` drag-and-drop import
 *   - Replay library & `.ksv` download
 *   - `ArenaReplayViewer` lifecycle, live HUD (7-key matrix, gauges, boost windows,
 *     standings/ghost split), playback controls, keyboard shortcuts, and Phase 1+2
 *     sampler-agnostic 3D inspection toggles.
 *
 * Zero external npm dependencies; imports only `./replay-viewer.js`.
 */

import { ArenaReplayViewer } from "./replay-viewer.js";
import { parseDebugQueryParams } from "./geometry-normals.js";

const REPLAY_I18N = {
  zh: {
    artTitle: "本地官方美术与赛道包",
    artReady: "官方美术已就绪",
    artProcedural: "程序白模回退",
    artSourceLabel: "来源",
    packLabel: "BYOA 赛道包目录",
    artDirLabel: "本地已解包美术目录",
    applyConfigBtn: "应用路径",
    applyingBtn: "应用中…",
    saveDefaultConfigBtn: "保存为默认",
    savingDefaultBtn: "保存中…",
    configSaved: "已应用本地路径配置",
    configPersisted: "已保存到 .rekart-arena.local.json（重启后生效）",
    launcherTitle: "录制 AI 回放 / 对抗赛",
    modeLabel: "比赛模式",
    modeTt: "单车计时 (1 AI)",
    modeBattle: "多人对抗 (2–8 AI)",
    modeGhost: "多车幽灵对比 (2–8 AI)",
    trackLabel: "赛道",
    kartLabel: "默认车型",
    stepsLabel: "最大步数 (16ms/步)",
    racersLabel: "参赛模型（目录或 .zip）",
    addRacerBtn: "+ 添加 AI 车手",
    recordBtn: "录制并播放",
    recordingBtn: "录制中…",
    customPathOpt: "自定义路径…",
    builtinRuleBot: "内置模板 · 01_rule_bot",
    builtinStraight: "基准测试 · 直线加速",
    importTitle: "导入 .ksvx / .ksv 回放",
    importDropText: "拖放 .ksvx（开放全量格式）或 .ksv 文件到此处，或点击选择",
    importingText: "正在解析回放…",
    libraryTitle: "回放列表",
    noReplays: "暂无回放。训练会自动保存最佳回放，也可在上方录制或导入 .ksvx / .ksv。",
    downloadKsvx: "导出 .ksvx",
    downloadKsv: ".ksv（观赛辅助）",
    stageEmpty: "从左侧选择一个回放，或录制新回放开始 3D 观看。",
    loadingReplay: "正在加载 3D 场景…",
    play: "播放",
    pause: "暂停",
    restart: "重头",
    camChase: "追尾视角",
    camTopdown: "俯视视角",
    camOrbit: "自由环绕",
    camReset: "重置视角",
    togArt: "官方贴图",
    togSky: "天空盒",
    togObs: "动态障碍",
    togTraj: "速度轨迹",
    togCenter: "中心线/门",
    togWire: "碰撞线框",
    togDebug: "采样调试",
    diagStandard: "标准",
    diagNormals: "法线调试",
    diagLitWhite: "亮度诊断",
    togFrontSide: "FrontSide",
    labelExposure: "曝光",
    labelHemi: "半球光",
    hudSpeed: "km/h",
    hudLap: "圈",
    hudDrift: "集气",
    hudExceed: "超载",
    hudMini: "小喷",
    hudDual: "双喷",
    hudAir: "腾空",
    hudBoost: "氮气",
    artBadgeOfficial: "官方美术",
    artBadgePartial: "部分白模回退",
    artBadgeProcedural: "白模模式",
    fbTrackGeom: "赛道几何缺失 (.ktkz) → 程序网格路面",
    fbArtDir: "未配置本地解包美术目录 → 全部贴图与车型使用白模",
    fbTrackTex: "赛道贴图缺失",
    fbTrackTexSuffix: "→ 对应网格显示灰白模",
    fbSkydome: "缺少 skydome.1s → 渐变天空",
    fbKartModels: "车型模型缺失 (kart_/<id>/model.1s)",
    fbKartModelsSuffix: "→ 占位车模",
    kartNoModelTag: "白模",
    texUnit: "贴图",
    kartUnit: "车型",
    skyTag: "天空盒",
    obsTag: "障碍",
    ksvImported: "已导入 .ksv 回放",
    ksvxImported: "已导入 .ksvx 回放",
    recordedOk: "回放录制完成",
    errPrefix: "操作失败：",
  },
  en: {
    artTitle: "Local Official Art & Pack",
    artReady: "Official Art Ready",
    artProcedural: "Procedural White-Box",
    artSourceLabel: "Source",
    packLabel: "BYOA Pack Directory",
    artDirLabel: "Local Unpacked Art Dir",
    applyConfigBtn: "Apply Paths",
    applyingBtn: "Applying…",
    saveDefaultConfigBtn: "Save as Default",
    savingDefaultBtn: "Saving…",
    configSaved: "Local paths updated",
    configPersisted: "Saved to .rekart-arena.local.json (persists across restarts)",
    launcherTitle: "Record AI Replay / Battle",
    modeLabel: "Mode",
    modeTt: "Time Trial (1 AI)",
    modeBattle: "Multi-Car Battle (2–8 AI)",
    modeGhost: "Ghost Compare (2–8 AI)",
    trackLabel: "Track",
    kartLabel: "Default Kart",
    stepsLabel: "Max Steps (16ms/step)",
    racersLabel: "AI Submissions (dir or .zip)",
    addRacerBtn: "+ Add AI Racer",
    recordBtn: "Record & Watch",
    recordingBtn: "Recording…",
    customPathOpt: "Custom path…",
    builtinRuleBot: "Starter · 01_rule_bot",
    builtinStraight: "Baseline · Full Throttle",
    importTitle: "Import .ksvx / .ksv Replay",
    importDropText: "Drop a .ksvx (open full telemetry) or .ksv file here, or click to browse",
    importingText: "Parsing replay…",
    libraryTitle: "Replay Library",
    noReplays: "No replays yet. Training auto-saves best replays, or record / import .ksvx above.",
    downloadKsvx: "Export .ksvx",
    downloadKsv: ".ksv (Viewer)",
    stageEmpty: "Select a replay from the library or record a new one to launch the 3D viewer.",
    loadingReplay: "Loading 3D replay…",
    play: "Play",
    pause: "Pause",
    restart: "Restart",
    camChase: "Chase",
    camTopdown: "Top-Down",
    camOrbit: "Free Orbit",
    camReset: "Reset",
    togArt: "Official Art",
    togSky: "Skydome",
    togObs: "Obstacles",
    togTraj: "Trajectory",
    togCenter: "Centerline",
    togWire: "Wireframe",
    togDebug: "Sampler Debug",
    diagStandard: "Standard",
    diagNormals: "Normals",
    diagLitWhite: "Brightness Diag",
    togFrontSide: "FrontSide",
    labelExposure: "Exposure",
    labelHemi: "Hemi",
    hudSpeed: "km/h",
    hudLap: "LAP",
    hudDrift: "DRIFT",
    hudExceed: "EXCEED",
    hudMini: "MINI",
    hudDual: "DUAL",
    hudAir: "AIR",
    hudBoost: "NITRO",
    artBadgeOfficial: "Official Art",
    artBadgePartial: "Partial White-Box",
    artBadgeProcedural: "White-Box",
    fbTrackGeom: "Track geometry missing (.ktkz) → procedural road ribbon",
    fbArtDir: "Unpacked local art dir not configured → untextured white-box",
    fbTrackTex: "Missing track textures",
    fbTrackTexSuffix: "→ affected meshes show untextured gray",
    fbSkydome: "skydome.1s missing → gradient sky",
    fbKartModels: "Kart model missing (kart_/<id>/model.1s)",
    fbKartModelsSuffix: "→ stylized placeholder kart",
    kartNoModelTag: "white-box",
    texUnit: "tex",
    kartUnit: "karts",
    skyTag: "Sky",
    obsTag: "Obs",
    ksvImported: "Imported .ksv replay",
    ksvxImported: "Imported .ksvx replay",
    recordedOk: "Replay recorded",
    errPrefix: "Error: ",
  },
  ko: {
    artTitle: "로컬 공식 아트 및 트랙 팩",
    artReady: "공식 아트 준비됨",
    artProcedural: "화이트박스 폴백",
    artSourceLabel: "소스",
    packLabel: "BYOA 트랙 팩 경로",
    artDirLabel: "언팩된 로컬 아트 경로",
    applyConfigBtn: "경로 적용",
    applyingBtn: "적용 중…",
    saveDefaultConfigBtn: "기본값으로 저장",
    savingDefaultBtn: "저장 중…",
    configSaved: "로컬 경로가 적용되었습니다",
    configPersisted: ".rekart-arena.local.json에 저장됨 (재시작 후 유지)",
    launcherTitle: "AI 리플레이 / 대전 녹화",
    modeLabel: "모드",
    modeTt: "타임어택 (1 AI)",
    modeBattle: "멀티 대전 (2–8 AI)",
    modeGhost: "고스트 비교 (2–8 AI)",
    trackLabel: "트랙",
    kartLabel: "기본 카트",
    stepsLabel: "최대 스텝 (16ms/스텝)",
    racersLabel: "AI 제출물 (폴더 또는 .zip)",
    addRacerBtn: "+ AI 레이서 추가",
    recordBtn: "녹화 및 재생",
    recordingBtn: "녹화 중…",
    customPathOpt: "직접 경로 입력…",
    builtinRuleBot: "스타터 · 01_rule_bot",
    builtinStraight: "기준선 · 직진 가속",
    importTitle: ".ksvx / .ksv 리플레이 가져오기",
    importDropText: ".ksvx(개방형 전체 텔레메트리) 또는 .ksv 파일을 여기에 놓거나 클릭하여 선택",
    importingText: "리플레이 분석 중…",
    libraryTitle: "리플레이 목록",
    noReplays: "리플레이가 없습니다. 학습 시 자동 저장되거나 위에서 녹화 / .ksvx 가져오기를 실행하세요.",
    downloadKsvx: ".ksvx 내보내기",
    downloadKsv: ".ksv (관전 보조)",
    stageEmpty: "왼쪽에서 리플레이를 선택하거나 새로 녹화하여 3D 뷰어를 시작하세요.",
    loadingReplay: "3D 리플레이 불러오는 중…",
    play: "재생",
    pause: "일시정지",
    restart: "처음으로",
    camChase: "추적 시점",
    camTopdown: "탑다운",
    camOrbit: "자유 회전",
    camReset: "초기화",
    togArt: "공식 텍스처",
    togSky: "스카이돔",
    togObs: "동적 장애물",
    togTraj: "속도 궤적",
    togCenter: "중심선/게이트",
    togWire: "충돌 와이어",
    togDebug: "샘플러 디버그",
    diagStandard: "표준",
    diagNormals: "노멀 디버그",
    diagLitWhite: "밝기 진단",
    togFrontSide: "FrontSide",
    labelExposure: "노출",
    labelHemi: "반구광",
    hudSpeed: "km/h",
    hudLap: "LAP",
    hudDrift: "드리프트",
    hudExceed: "익시드",
    hudMini: "순간부스터",
    hudDual: "듀얼부스터",
    hudAir: "공중",
    hudBoost: "부스터",
    artBadgeOfficial: "공식 아트",
    artBadgePartial: "부분 화이트박스",
    artBadgeProcedural: "화이트박스",
    fbTrackGeom: "트랙 지오메트리 없음 (.ktkz) → 절차적 노면",
    fbArtDir: "로컬 언팩 아트 폴더 미설정 → 전체 화이트박스",
    fbTrackTex: "누락된 트랙 텍스처",
    fbTrackTexSuffix: "→ 해당 메시 회색 화이트박스 표시",
    fbSkydome: "skydome.1s 없음 → 그라데이션 하늘",
    fbKartModels: "카트 모델 없음 (kart_/<id>/model.1s)",
    fbKartModelsSuffix: "→ 기본 카트 모델",
    kartNoModelTag: "화이트박스",
    texUnit: "텍스처",
    kartUnit: "카트",
    skyTag: "스카이",
    obsTag: "장애물",
    ksvImported: ".ksv 리플레이를 가져왔습니다",
    ksvxImported: ".ksvx 리플레이를 가져왔습니다",
    recordedOk: "리플레이 녹화 완료",
    errPrefix: "오류: ",
  },
};

const KEY_BITS = [
  { bit: 1 << 0, id: "keyUp" },
  { bit: 1 << 1, id: "keyDown" },
  { bit: 1 << 2, id: "keyLeft" },
  { bit: 1 << 3, id: "keyRight" },
  { bit: 1 << 4, id: "keyShift" },
  { bit: 1 << 5, id: "keyCtrl" },
  { bit: 1 << 6, id: "keyExceed" },
];

function fmtClock(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const mins = Math.floor(safe / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const rem = safe % 1000;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(rem).padStart(3, "0")}`;
}

function fmtSplit(deltaMs) {
  if (deltaMs === null || deltaMs === undefined || !Number.isFinite(deltaMs)) return "";
  const sign = deltaMs > 0 ? "+" : deltaMs < 0 ? "-" : "±";
  return `${sign}${(Math.abs(deltaMs) / 1000).toFixed(3)}s`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createReplayWorkbench({ getLocale = () => "en" } = {}) {
  const $ = (id) => document.getElementById(id);

  let viewer = null;
  let initialized = false;
  let isActiveTab = false;
  let configData = null;
  let replaysList = [];
  let activeReplayId = null;
  let activeReplayMeta = null;
  let lastHudSnapshot = null;
  let isScrubbing = false;
  let racerRows = [];

  function tr() {
    const loc = getLocale();
    return REPLAY_I18N[loc] || REPLAY_I18N.en;
  }

  function showBanner(el, msg, kind = "") {
    if (!el) return;
    if (!msg) {
      el.style.display = "none";
      el.textContent = "";
      return;
    }
    el.style.display = "block";
    el.className = "verify-box" + (kind ? ` ${kind}` : "");
    el.textContent = msg;
  }

  function applyLocale() {
    const d = tr();
    document.querySelectorAll("[data-ri18n]").forEach((el) => {
      const key = el.getAttribute("data-ri18n");
      if (key && typeof d[key] === "string") {
        el.textContent = d[key];
      }
    });
    renderArtConfigStatus();
    populateAssetSelectors();
    renderRacerRows();
    renderReplaysList();
    if (lastHudSnapshot) {
      updateHud(lastHudSnapshot);
    } else if (!activeReplayId) {
      const empty = $("replayEmptyOverlay");
      if (empty) empty.textContent = d.stageEmpty;
    }
  }

  function syncDiagControlsFromState(diag) {
    if (!diag) return;
    document.querySelectorAll("#replayDebugModeGroup .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-debug-mode") === diag.mode);
    });
    const fsCb = $("togFrontSide");
    if (fsCb) fsCb.checked = Boolean(diag.forceFrontSide);
    const expSlider = $("sliderExposure");
    const expVal = $("exposureValText");
    if (expSlider && document.activeElement !== expSlider) {
      expSlider.value = Number(diag.exposure).toFixed(2);
    }
    if (expVal) expVal.textContent = Number(diag.exposure).toFixed(2);
    const hemiSlider = $("sliderHemi");
    const hemiVal = $("hemiValText");
    if (hemiSlider && document.activeElement !== hemiSlider) {
      hemiSlider.value = Number(diag.hemiIntensity).toFixed(2);
    }
    if (hemiVal) hemiVal.textContent = Number(diag.hemiIntensity).toFixed(2);
  }

  function ensureViewer() {
    if (viewer) return viewer;
    const container = $("replayViewportCanvas");
    if (!container) return null;
    const queryDebug = typeof window !== "undefined" && window.location
      ? parseDebugQueryParams(window.location.search)
      : { mode: "standard", forceFrontSide: false };
    const activeModeBtn = document.querySelector("#replayDebugModeGroup .seg-btn.active");
    const uiMode = activeModeBtn ? activeModeBtn.getAttribute("data-debug-mode") : "";
    const fsCb = $("togFrontSide");
    const expSlider = $("sliderExposure");
    const hemiSlider = $("sliderHemi");
    viewer = new ArenaReplayViewer(container, {
      apiBase: "",
      packDir: configData && configData.packDir ? configData.packDir : "",
      debugRenderMode: uiMode || queryDebug.mode,
      forceFrontSide: fsCb ? fsCb.checked : queryDebug.forceFrontSide,
      exposure: expSlider ? Number(expSlider.value) : undefined,
      hemiIntensity: hemiSlider ? Number(hemiSlider.value) : undefined,
      onUpdate: (snap) => updateHud(snap),
    });
    syncDiagControlsFromState(viewer.getDebugRenderState());
    // Expose viewer hook for programmatic diagnostics & automated E2E tests
    window.__rekartReplayViewer = viewer;
    return viewer;
  }

  function renderArtConfigStatus() {
    const d = tr();
    const pill = $("artStatusPill");
    const detail = $("artStatusDetail");
    if (!pill || !detail) return;
    if (configData && configData.artAvailable) {
      pill.textContent = d.artReady;
      pill.className = "pill pill-completed";
      detail.textContent = `${d.artSourceLabel}: ${configData.artSource} · ${configData.artDir || ""}`;
    } else {
      pill.textContent = d.artProcedural;
      pill.className = "pill pill-stopped";
      detail.textContent = (configData && configData.artReason) || d.artProcedural;
    }
  }

  function populateAssetSelectors() {
    if (!configData || !configData.assets) return;
    const trackSel = $("replayTrackSelect");
    const kartSel = $("replayKartSelect");
    if (trackSel) {
      const prev = trackSel.value;
      const tracks = configData.assets.tracks || [];
      trackSel.innerHTML = "";
      for (const t of tracks) {
        const opt = document.createElement("option");
        opt.value = t.id;
        opt.textContent = `${t.id}${t.procedural ? " (demo)" : ""}`;
        trackSel.appendChild(opt);
      }
      if (prev && tracks.some((t) => t.id === prev)) {
        trackSel.value = prev;
      } else if (tracks.some((t) => t.id === "village_R01")) {
        trackSel.value = "village_R01";
      }
    }
    if (kartSel) {
      const d = tr();
      const prev = kartSel.value;
      const karts = configData.assets.karts || ["demo_kart"];
      const modelSet = Array.isArray(configData.assets.kartsWithModel)
        ? new Set(configData.assets.kartsWithModel)
        : null;
      kartSel.innerHTML = "";
      for (const k of karts) {
        const opt = document.createElement("option");
        opt.value = k;
        opt.textContent = modelSet && !modelSet.has(k) ? `${k} (${d.kartNoModelTag})` : k;
        kartSel.appendChild(opt);
      }
      if (prev && karts.includes(prev)) {
        kartSel.value = prev;
      } else if (karts.includes("demo_kart")) {
        kartSel.value = "demo_kart";
      } else if (karts.length > 0) {
        kartSel.value = karts[0];
      }
    }
  }

  function getSubmissionPresets() {
    const d = tr();
    const presets = [];
    const discovered = (configData && Array.isArray(configData.submissions)) ? configData.submissions : [];
    for (const s of discovered) {
      presets.push({
        value: s.path,
        label: s.kind === "starter" ? d.builtinRuleBot : s.label,
        kartId: s.kartId || "",
      });
    }
    presets.push({ value: "__builtin_straight__", label: d.builtinStraight, kartId: "" });
    presets.push({ value: "__custom__", label: d.customPathOpt, kartId: "" });
    return presets;
  }

  function ensureMinRacerRows() {
    const modeSel = $("replayModeSelect");
    const mode = modeSel ? modeSel.value : "tt";
    const presets = getSubmissionPresets();
    const defaultVal = presets.length > 0 ? presets[0].value : "__builtin_straight__";
    const secondVal = presets.length > 1 && presets[1].value !== "__custom__"
      ? presets[1].value
      : defaultVal;

    if (racerRows.length === 0) {
      racerRows.push({ choice: defaultVal, customPath: "", label: "", kartId: "" });
    }
    if (mode === "tt" && racerRows.length > 1) {
      racerRows = [racerRows[0]];
    } else if ((mode === "battle" || mode === "ghost") && racerRows.length < 2) {
      racerRows.push({ choice: secondVal, customPath: "", label: "", kartId: "" });
    }
    const addBtn = $("addRacerBtn");
    if (addBtn) {
      addBtn.style.display = mode === "tt" ? "none" : "inline-flex";
      addBtn.disabled = racerRows.length >= 8;
    }
  }

  function renderRacerRows() {
    const host = $("replayEntriesList");
    if (!host) return;
    ensureMinRacerRows();
    const mode = ($("replayModeSelect") && $("replayModeSelect").value) || "tt";
    const presets = getSubmissionPresets();

    host.innerHTML = "";
    racerRows.forEach((row, idx) => {
      const wrap = document.createElement("div");
      wrap.className = "racer-row";

      const top = document.createElement("div");
      top.className = "racer-row-top";

      const badge = document.createElement("span");
      badge.className = "racer-slot";
      badge.textContent = `#${idx + 1}`;
      top.appendChild(badge);

      const sel = document.createElement("select");
      sel.className = "racer-select";
      for (const p of presets) {
        const opt = document.createElement("option");
        opt.value = p.value;
        opt.textContent = p.label;
        sel.appendChild(opt);
      }
      if (presets.some((p) => p.value === row.choice)) {
        sel.value = row.choice;
      } else {
        sel.value = "__custom__";
      }
      sel.addEventListener("change", () => {
        row.choice = sel.value;
        renderRacerRows();
      });
      top.appendChild(sel);

      if (mode !== "tt" && racerRows.length > 2) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "btn btn-sm";
        rm.textContent = "×";
        rm.addEventListener("click", () => {
          racerRows.splice(idx, 1);
          renderRacerRows();
        });
        top.appendChild(rm);
      }

      wrap.appendChild(top);

      if (row.choice === "__custom__") {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.placeholder = "./my_submission or ./bot.zip";
        inp.value = row.customPath || "";
        inp.className = "racer-custom-input";
        inp.addEventListener("input", () => {
          row.customPath = inp.value;
        });
        wrap.appendChild(inp);
      }

      host.appendChild(wrap);
    });
  }

  function renderReplaysList() {
    const d = tr();
    const listEl = $("replaysList");
    const countEl = $("replaysCount");
    if (countEl) countEl.textContent = String(replaysList.length);
    if (!listEl) return;
    if (replaysList.length === 0) {
      listEl.innerHTML = `<div class="empty">${escapeHtml(d.noReplays)}</div>`;
      return;
    }
    listEl.innerHTML = "";
    for (const item of replaysList) {
      const row = document.createElement("div");
      row.className = "run-item replay-item" + (item.replayId === activeReplayId ? " active" : "");
      row.setAttribute("role", "button");
      row.tabIndex = 0;

      const modeCls = item.mode === "battle" ? "pill-running" : item.mode === "ghost" ? "pill-completed" : "pill-stopped";
      const carsCount = Array.isArray(item.cars) ? item.cars.length : 0;
      const topHtml =
        `<div class="run-item-top">` +
        `<span class="replay-id-text">${escapeHtml(item.replayId)}</span>` +
        `<span class="pill ${modeCls}">${escapeHtml(String(item.mode || "tt").toUpperCase())}</span>` +
        `</div>` +
        `<div class="run-item-sub">` +
        `<span>${escapeHtml(item.trackId)} · ${carsCount}P · ${fmtClock(item.durationMs)}</span>` +
        `<span style="display:inline-flex;gap:8px;align-items:center;">` +
        `<a class="ksv-link" href="/api/replays/${encodeURIComponent(item.replayId)}/ksvx" download="${escapeHtml(item.replayId)}.ksvx" onclick="event.stopPropagation()">.ksvx</a>` +
        (item.hasKsv
          ? `<a class="ksv-link" href="/api/replays/${encodeURIComponent(item.replayId)}/ksv" download="${escapeHtml(item.replayId)}.ksv" onclick="event.stopPropagation()">.ksv</a>`
          : "") +
        `</span>` +
        `</div>`;
      row.innerHTML = topHtml;

      const activate = () => openReplay(item.replayId);
      row.addEventListener("click", activate);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          activate();
        }
      });
      listEl.appendChild(row);
    }
  }

  function updateHud(snap) {
    lastHudSnapshot = snap;
    const d = tr();

    const playBtn = $("replayPlayBtn");
    if (playBtn) playBtn.textContent = snap.playing ? d.pause : d.play;

    const scrubber = $("replayScrubber");
    if (scrubber && !isScrubbing) {
      scrubber.max = String(Math.max(1, Math.round(snap.durationMs || 0)));
      scrubber.value = String(Math.round(snap.tMs || 0));
    }

    const clockEl = $("replayClockText");
    if (clockEl) {
      clockEl.textContent = `${fmtClock(snap.tMs)} / ${fmtClock(snap.durationMs)} · F${snap.frameIndex}/${Math.max(0, snap.totalFrames - 1)}`;
    }

    // Active speed & camera buttons
    document.querySelectorAll("#replaySpeedGroup .seg-btn").forEach((btn) => {
      const sp = Number(btn.getAttribute("data-speed"));
      btn.classList.toggle("active", Math.abs(sp - snap.speed) < 1e-3);
    });
    document.querySelectorAll("#replayCamGroup .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-cam") === snap.cameraMode);
    });
    if (snap.debugRender) {
      syncDiagControlsFromState(snap.debugRender);
    }

    // Art status badge & per-layer partial fallback notice
    const artBadge = $("replayArtStageBadge");
    const fbNotice = $("replayFallbackNotice");
    if (artBadge && snap.artStatus) {
      const a = snap.artStatus;
      const fbLayers = Array.isArray(a.fallbackLayers) ? a.fallbackLayers : [];
      if (a.mode === "official") {
        const isPartial = fbLayers.length > 0;
        const parts = [isPartial ? d.artBadgePartial : d.artBadgeOfficial];
        if (a.texturesTotal > 0) parts.push(`${a.texturesLoaded}/${a.texturesTotal} ${d.texUnit}`);
        if (a.skydomeLoaded) parts.push(d.skyTag);
        if (a.obstacleCount > 0) parts.push(`${a.obstacleCount} ${d.obsTag}`);
        if (a.kartsTotal > 0) parts.push(`${a.kartsOfficialLoaded}/${a.kartsTotal} ${d.kartUnit}`);
        artBadge.textContent = parts.join(" · ");
        artBadge.className = isPartial ? "pill pill-running" : "pill pill-completed";
      } else if (a.mode === "procedural") {
        artBadge.textContent = `${d.artBadgeProcedural} · ${a.trackId || ""}`;
        artBadge.className = "pill pill-stopped";
      } else {
        artBadge.textContent = d.loadingReplay;
        artBadge.className = "pill pill-running";
      }

      if (fbNotice) {
        if (a.mode === "idle" || a.mode === "loading" || fbLayers.length === 0) {
          fbNotice.style.display = "none";
          fbNotice.textContent = "";
        } else {
          const items = [];
          if (fbLayers.includes("track_geometry")) {
            items.push(d.fbTrackGeom);
          }
          if (fbLayers.includes("art_dir")) {
            items.push(d.fbArtDir);
          } else {
            if (fbLayers.includes("track_textures")) {
              const sample = Array.isArray(a.texturesMissingNames) && a.texturesMissingNames.length > 0
                ? ` [${a.texturesMissingNames.slice(0, 3).join(", ")}${a.texturesMissingNames.length > 3 ? "…" : ""}]`
                : "";
              items.push(`${d.fbTrackTex} (${a.texturesFailed}/${a.texturesTotal}${sample}) ${d.fbTrackTexSuffix}`);
            }
            if (fbLayers.includes("skydome")) {
              items.push(d.fbSkydome);
            }
            if (fbLayers.includes("kart_models")) {
              const missingKarts = Array.isArray(a.fallbackKartIds) && a.fallbackKartIds.length > 0
                ? ` [${a.fallbackKartIds.slice(0, 3).join(", ")}]`
                : "";
              items.push(`${d.fbKartModels} (${a.kartsFallbackCount}/${a.kartsTotal}${missingKarts}) ${d.fbKartModelsSuffix}`);
            }
          }
          fbNotice.textContent = items.join(" · ");
          fbNotice.style.display = items.length > 0 ? "block" : "none";
        }
      }
    }

    // Focused car telemetry
    const car = snap.focusedCar;
    const speedVal = $("hudSpeedVal");
    const lapVal = $("hudLapVal");
    const driftFill = $("hudDriftFill");
    const exceedFill = $("hudExceedFill");
    const nitroWrap = $("hudNitroSlots");
    if (car) {
      if (speedVal) speedVal.textContent = String(Math.round(Math.max(0, car.speedKmh || 0)));
      if (lapVal) {
        const rawLap = Number(car.lap) || 0;
        const totalLaps = activeReplayMeta && Number(activeReplayMeta.laps) > 0 ? Number(activeReplayMeta.laps) : 0;
        const displayLap = car.finished && totalLaps > 0
          ? totalLaps
          : Math.max(1, rawLap > 0 ? rawLap : 1);
        const pct = car.finished
          ? 100
          : Math.max(0, Math.min(100, Math.round((car.lapProgress || 0) * 100)));
        const lapSuffix = totalLaps > 0 ? `/${totalLaps}` : "";
        lapVal.textContent = `${d.hudLap} ${displayLap}${lapSuffix} · ${pct}%`;
      }
      if (driftFill) {
        const pct = Math.max(0, Math.min(100, (car.driftGauge || 0) * 100));
        driftFill.style.width = `${pct.toFixed(1)}%`;
      }
      if (exceedFill) {
        const pct = Math.max(0, Math.min(100, (car.exceedGauge || 0) * 100));
        exceedFill.style.width = `${pct.toFixed(1)}%`;
      }
      if (nitroWrap) {
        const slots = Math.max(0, Math.min(3, Math.round(car.nitroSlots || 0)));
        nitroWrap.innerHTML = [0, 1].map((i) =>
          `<span class="nitro-pip${i < slots ? " filled" : ""}">N</span>`
        ).join("");
      }

      const setLamp = (id, on) => {
        const el = $(id);
        if (el) el.classList.toggle("on", Boolean(on));
      };
      setLamp("hudMiniLamp", car.miniBoostReady);
      setLamp("hudDualLamp", car.dualBoostReady);
      setLamp("hudBoostLamp", car.boostActive || car.exceedActive);
      setLamp("hudAirLamp", !car.grounded);

      const mask = car.mask | 0;
      for (const k of KEY_BITS) {
        const keyEl = $(k.id);
        if (keyEl) keyEl.classList.toggle("pressed", (mask & k.bit) !== 0);
      }
    }

    // Standings & Ghost split overlay
    const standEl = $("hudStandings");
    if (standEl) {
      const lb = Array.isArray(snap.leaderboard) ? snap.leaderboard : [];
      if (lb.length === 0) {
        standEl.innerHTML = "";
      } else {
        const splitHtml =
          snap.splitDeltaMs !== null && snap.splitDeltaMs !== undefined
            ? `<div class="hud-split ${snap.splitDeltaMs <= 0 ? "ahead" : "behind"}">Δ ${fmtSplit(snap.splitDeltaMs)}</div>`
            : "";
        standEl.innerHTML =
          splitHtml +
          lb.map((row) => {
            const focused = row.slot === snap.focusedSlot;
            return (
              `<button type="button" class="hud-car-row${focused ? " focused" : ""}" data-slot="${row.slot}">` +
              `<span class="hud-rank">#${row.rank}</span>` +
              `<span class="hud-car-name">${escapeHtml(row.label)}</span>` +
              `<span class="hud-car-spd">${Math.round(row.speedKmh || 0)}</span>` +
              `</button>`
            );
          }).join("");
        standEl.querySelectorAll(".hud-car-row").forEach((btn) => {
          btn.addEventListener("click", () => {
            const slot = Number(btn.getAttribute("data-slot"));
            if (viewer && Number.isInteger(slot)) viewer.setFocusedSlot(slot);
          });
        });
      }
    }
  }

  async function refreshConfig() {
    const res = await fetch("/api/config");
    if (!res.ok) return;
    configData = await res.json();
    const packInp = $("replayPackInput");
    const artInp = $("replayArtInput");
    if (packInp && document.activeElement !== packInp) {
      packInp.value = configData.packDir || "";
    }
    if (artInp && document.activeElement !== artInp) {
      artInp.value = configData.configuredArtDir || configData.artDir || "";
    }
    renderArtConfigStatus();
    populateAssetSelectors();
    renderRacerRows();
  }

  async function refreshReplays() {
    const res = await fetch("/api/replays");
    if (!res.ok) return;
    const data = await res.json();
    replaysList = Array.isArray(data.replays) ? data.replays : [];
    renderReplaysList();
  }

  async function openReplay(replayId, { autoplay = true } = {}) {
    if (!replayId) return;
    const d = tr();
    activeReplayId = replayId;
    renderReplaysList();

    const empty = $("replayEmptyOverlay");
    if (empty) {
      empty.style.display = "flex";
      empty.textContent = d.loadingReplay;
    }
    showBanner($("replayStageError"), "");

    try {
      const res = await fetch(`/api/replays/${encodeURIComponent(replayId)}`);
      if (!res.ok) {
        const errDoc = await res.json().catch(() => ({}));
        throw new Error(errDoc.error || `HTTP ${res.status}`);
      }
      const doc = await res.json();
      activeReplayMeta = doc;

      const titleEl = $("replayStageTitle");
      if (titleEl) {
        const schemaTag = doc.schema ? ` ${doc.schema}` : "";
        const rateTag =
          doc.timingMode === "variable" || doc.stepDtMs === null
            ? " · VAR Hz"
            : doc.stepDtMs
              ? ` · ${Number((1000 / Number(doc.stepDtMs)).toFixed(2))}Hz`
              : "";
        titleEl.textContent = `${doc.replayId || replayId} · ${doc.trackId || ""} (${String(doc.mode || "tt").toUpperCase()}${schemaTag}${rateTag})`;
      }
      const stepHint =
        doc.timingMode === "variable" || doc.stepDtMs === null
          ? "variable"
          : `${doc.stepDtMs}ms / ${Number((1000 / Number(doc.stepDtMs)).toFixed(2))}Hz`;
      const stepBackBtn = $("replayStepBackBtn");
      const stepFwdBtn = $("replayStepFwdBtn");
      if (stepBackBtn) stepBackBtn.title = `-1 frame (${stepHint})`;
      if (stepFwdBtn) stepFwdBtn.title = `+1 frame (${stepHint})`;
      const dlKsvxBtn = $("replayDownloadKsvxBtn");
      if (dlKsvxBtn) {
        dlKsvxBtn.style.display = "inline-flex";
        dlKsvxBtn.href = `/api/replays/${encodeURIComponent(replayId)}/ksvx`;
        dlKsvxBtn.setAttribute("download", `${replayId}.ksvx`);
      }
      const dlBtn = $("replayDownloadKsvBtn");
      if (dlBtn) {
        const listed = replaysList.find((r) => r.replayId === replayId);
        const hasKsv = listed ? listed.hasKsv : Boolean(doc.meta && doc.meta.ksvFile);
        dlBtn.style.display = hasKsv ? "inline-flex" : "none";
        dlBtn.href = `/api/replays/${encodeURIComponent(replayId)}/ksv`;
        dlBtn.setAttribute("download", `${replayId}.ksv`);
      }

      const v = ensureViewer();
      if (!v) throw new Error("WebGL viewport container missing");
      v.resize();
      await v.loadReplay(doc, {
        packDir: (configData && configData.packDir) || "",
        autoplay,
      });
      if (empty) empty.style.display = "none";
      v.resize();
    } catch (err) {
      if (empty) empty.style.display = "none";
      showBanner($("replayStageError"), d.errPrefix + (err.message || err), "fail");
    }
  }

  async function submitConfig({ persist = false } = {}) {
    const d = tr();
    const applyBtn = $("applyConfigBtn");
    const saveBtn = $("saveDefaultConfigBtn");
    const statusBox = $("artConfigMessage");
    if (applyBtn) {
      applyBtn.disabled = true;
      if (!persist) applyBtn.textContent = d.applyingBtn;
    }
    if (saveBtn) {
      saveBtn.disabled = true;
      if (persist) saveBtn.textContent = d.savingDefaultBtn;
    }
    showBanner(statusBox, "");
    try {
      const packDir = ($("replayPackInput") && $("replayPackInput").value.trim()) || "";
      const artDir = ($("replayArtInput") && $("replayArtInput").value.trim()) || "";
      const payload = { packDir, artDir, persist: Boolean(persist) };
      if (persist) {
        const teamEl = $("teamInput");
        const samplerEl = $("samplerSelect");
        const stepsEl = $("stepsInput");
        const envsEl = $("envsInput");
        const kartEl = $("kartInput");
        const trackEl = $("trackInput");
        if (teamEl || samplerEl || stepsEl || envsEl || kartEl || trackEl) {
          payload.defaults = {
            team: teamEl ? teamEl.value.trim() : undefined,
            sampler: samplerEl ? samplerEl.value : undefined,
            steps: stepsEl ? Number(stepsEl.value) : undefined,
            envs: envsEl ? Number(envsEl.value) : undefined,
            kartId: kartEl ? kartEl.value.trim() : undefined,
            trackId: trackEl ? trackEl.value.trim() : undefined,
          };
        }
      }
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      configData = data;
      if (typeof window.__rekartApplyTrainDefaults === "function") {
        window.__rekartApplyTrainDefaults(data);
      }
      renderArtConfigStatus();
      populateAssetSelectors();
      renderRacerRows();
      showBanner(statusBox, persist ? d.configPersisted : d.configSaved, "ok");
      if (activeReplayId) {
        await openReplay(activeReplayId, { autoplay: false });
      }
    } catch (err) {
      showBanner(statusBox, d.errPrefix + (err.message || err), "fail");
    } finally {
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = d.applyConfigBtn;
      }
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = d.saveDefaultConfigBtn;
      }
    }
  }

  async function handleSaveConfig(ev) {
    ev.preventDefault();
    await submitConfig({ persist: false });
  }

  async function handleRecordReplay(ev) {
    ev.preventDefault();
    const d = tr();
    const btn = $("recordReplayBtn");
    const statusBox = $("recordReplayMessage");
    if (btn) {
      btn.disabled = true;
      btn.textContent = d.recordingBtn;
    }
    showBanner(statusBox, "");
    try {
      const mode = ($("replayModeSelect") && $("replayModeSelect").value) || "tt";
      const trackId = ($("replayTrackSelect") && $("replayTrackSelect").value) || "";
      const kartId = ($("replayKartSelect") && $("replayKartSelect").value) || "demo_kart";
      const maxSteps = Math.max(64, Math.min(18750, Number($("replayStepsInput") && $("replayStepsInput").value) || 800));

      const entries = racerRows.map((row, idx) => {
        if (row.choice === "__builtin_straight__") {
          return {
            botSpec: { kind: "builtin", policy: "straight" },
            label: `Straight #${idx + 1}`,
            kartId,
          };
        }
        const subPath = row.choice === "__custom__" ? String(row.customPath || "").trim() : row.choice;
        if (!subPath) {
          throw new Error(`Racer #${idx + 1}: submission path required`);
        }
        return {
          submissionDir: subPath,
          kartId,
        };
      });

      const res = await fetch("/api/replays/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          entries,
          trackId: trackId || null,
          kartId,
          packDir: (configData && configData.packDir) || null,
          maxSteps,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showBanner(statusBox, `${d.recordedOk}: ${data.replayId}`, "ok");
      await refreshReplays();
      await openReplay(data.replayId, { autoplay: true });
    } catch (err) {
      showBanner(statusBox, d.errPrefix + (err.message || err), "fail");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = d.recordBtn;
      }
    }
  }

  async function importReplayFile(file) {
    if (!file) return;
    const d = tr();
    const msgBox = $("ksvImportMessage");
    showBanner(msgBox, d.importingText);
    const lowerName = String(file.name || "").toLowerCase();
    const isKsvx = lowerName.endsWith(".ksvx") || lowerName.endsWith(".json");
    try {
      const qs = new URLSearchParams({ fileName: file.name || (isKsvx ? "imported.ksvx" : "imported.ksv") });
      if (configData && configData.packDir) qs.set("pack", configData.packDir);
      let res;
      if (isKsvx) {
        const text = await file.text();
        res = await fetch(`/api/replays/import-ksvx?${qs.toString()}`, {
          method: "POST",
          headers: { "Content-Type": "application/vnd.rekart.ksvx+json; charset=utf-8" },
          body: text,
        });
      } else {
        const buf = await file.arrayBuffer();
        res = await fetch(`/api/replays/import-ksv?${qs.toString()}`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: buf,
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showBanner(msgBox, `${isKsvx ? (d.ksvxImported || d.ksvImported) : d.ksvImported}: ${data.replayId}`, "ok");
      await refreshReplays();
      await openReplay(data.replayId, { autoplay: true });
    } catch (err) {
      showBanner(msgBox, d.errPrefix + (err.message || err), "fail");
    }
  }

  function bindUi() {
    const configForm = $("artConfigForm");
    if (configForm) configForm.addEventListener("submit", handleSaveConfig);

    const saveDefBtn = $("saveDefaultConfigBtn");
    if (saveDefBtn) {
      saveDefBtn.addEventListener("click", () => submitConfig({ persist: true }));
    }

    const modeSel = $("replayModeSelect");
    if (modeSel) modeSel.addEventListener("change", () => renderRacerRows());

    const addBtn = $("addRacerBtn");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        if (racerRows.length >= 8) return;
        const presets = getSubmissionPresets();
        const def = presets.length > 0 ? presets[0].value : "__builtin_straight__";
        racerRows.push({ choice: def, customPath: "", label: "", kartId: "" });
        renderRacerRows();
      });
    }

    const recordForm = $("recordReplayForm");
    if (recordForm) recordForm.addEventListener("submit", handleRecordReplay);

    const ksvDrop = $("ksvDropZone");
    const ksvInput = $("ksvFileInput");
    if (ksvDrop && ksvInput) {
      ksvDrop.addEventListener("click", () => ksvInput.click());
      ksvInput.addEventListener("change", () => {
        if (ksvInput.files && ksvInput.files[0]) {
          importReplayFile(ksvInput.files[0]);
          ksvInput.value = "";
        }
      });
      ksvDrop.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        ksvDrop.classList.add("drag-over");
      });
      ksvDrop.addEventListener("dragleave", () => ksvDrop.classList.remove("drag-over"));
      ksvDrop.addEventListener("drop", (ev) => {
        ev.preventDefault();
        ksvDrop.classList.remove("drag-over");
        const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
        if (f) importReplayFile(f);
      });
    }

    // Playback transport controls
    const playBtn = $("replayPlayBtn");
    if (playBtn) playBtn.addEventListener("click", () => viewer && viewer.togglePlay());
    const stepBack = $("replayStepBackBtn");
    if (stepBack) stepBack.addEventListener("click", () => viewer && viewer.stepFrames(-1));
    const stepFwd = $("replayStepFwdBtn");
    if (stepFwd) stepFwd.addEventListener("click", () => viewer && viewer.stepFrames(1));
    const restartBtn = $("replayRestartBtn");
    if (restartBtn) restartBtn.addEventListener("click", () => viewer && viewer.restart());

    const scrubber = $("replayScrubber");
    if (scrubber) {
      scrubber.addEventListener("pointerdown", () => { isScrubbing = true; });
      scrubber.addEventListener("pointerup", () => { isScrubbing = false; });
      scrubber.addEventListener("input", () => {
        if (viewer) viewer.seekTime(Number(scrubber.value) || 0);
      });
      scrubber.addEventListener("change", () => {
        isScrubbing = false;
        if (viewer) viewer.seekTime(Number(scrubber.value) || 0);
      });
    }

    document.querySelectorAll("#replaySpeedGroup .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (viewer) viewer.setSpeed(Number(btn.getAttribute("data-speed")) || 1);
      });
    });

    document.querySelectorAll("#replayCamGroup .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!viewer) return;
        const cam = btn.getAttribute("data-cam");
        if (cam === "reset") viewer.resetCamera();
        else viewer.setCameraMode(cam);
      });
    });

    // Phase 1+2 Inspection toggles
    const toggleMap = [
      ["togOfficialArt", "showOfficialTextures"],
      ["togSkydome", "showSkydome"],
      ["togObstacles", "showObstacles"],
      ["togTrajectory", "showTrajectory"],
      ["togCenterline", "showCenterline"],
      ["togWireframe", "showCollisionWireframe"],
      ["togDebugPrimitives", "showDebugPrimitives"],
    ];
    for (const [elId, optName] of toggleMap) {
      const cb = $(elId);
      if (cb) {
        cb.addEventListener("change", () => {
          if (viewer) viewer.setOption(optName, cb.checked);
        });
      }
    }

    // 3D Normal / Winding / Lighting diagnostic controls
    const initialDiag = typeof window !== "undefined" && window.location
      ? parseDebugQueryParams(window.location.search)
      : { mode: "standard", forceFrontSide: false };
    syncDiagControlsFromState({
      mode: initialDiag.mode,
      forceFrontSide: initialDiag.forceFrontSide,
      exposure: Number(($("sliderExposure") && $("sliderExposure").value) || 1.15),
      hemiIntensity: Number(($("sliderHemi") && $("sliderHemi").value) || 1.65),
    });

    document.querySelectorAll("#replayDebugModeGroup .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-debug-mode") || "standard";
        document.querySelectorAll("#replayDebugModeGroup .seg-btn").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        if (viewer) viewer.setDebugRenderMode(mode);
      });
    });

    const fsToggle = $("togFrontSide");
    if (fsToggle) {
      fsToggle.addEventListener("change", () => {
        if (viewer) viewer.setForceFrontSide(fsToggle.checked);
      });
    }

    const expSlider = $("sliderExposure");
    if (expSlider) {
      expSlider.addEventListener("input", () => {
        const val = Number(expSlider.value);
        const out = $("exposureValText");
        if (out && Number.isFinite(val)) out.textContent = val.toFixed(2);
        if (viewer) viewer.setExposure(val);
      });
    }

    const hemiSlider = $("sliderHemi");
    if (hemiSlider) {
      hemiSlider.addEventListener("input", () => {
        const val = Number(hemiSlider.value);
        const out = $("hemiValText");
        if (out && Number.isFinite(val)) out.textContent = val.toFixed(2);
        if (viewer) viewer.setHemiIntensity(val);
      });
    }

    // Keyboard shortcuts when Replay tab is active and user isn't typing in an input
    window.addEventListener("keydown", (ev) => {
      if (!isActiveTab || !viewer) return;
      const tag = (ev.target && ev.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (ev.code === "Space") {
        ev.preventDefault();
        viewer.togglePlay();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        viewer.stepFrames(-1);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        viewer.stepFrames(1);
      } else if (ev.key === "1") {
        viewer.setCameraMode("chase");
      } else if (ev.key === "2") {
        viewer.setCameraMode("topdown");
      } else if (ev.key === "3") {
        viewer.setCameraMode("orbit");
      } else if (ev.key === "r" || ev.key === "R") {
        viewer.resetCamera();
      } else if (ev.key === "c" || ev.key === "C") {
        viewer.cycleFocusedCar();
      }
    });
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    bindUi();
    applyLocale();
    await Promise.all([refreshConfig(), refreshReplays()]);
  }

  async function activate({ replayId = null } = {}) {
    isActiveTab = true;
    await init();
    await Promise.all([refreshConfig(), refreshReplays()]);
    if (viewer) viewer.resize();
    if (replayId) {
      await openReplay(replayId, { autoplay: true });
    } else if (!activeReplayId && replaysList.length > 0) {
      await openReplay(replaysList[0].replayId, { autoplay: true });
    }
  }

  function deactivate() {
    isActiveTab = false;
    if (viewer) viewer.pause();
  }

  return {
    init,
    activate,
    deactivate,
    applyLocale,
    refreshConfig,
    refreshReplays,
    openReplay,
    getViewer: () => viewer,
  };
}
