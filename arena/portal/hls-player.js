/**
 * ReKart Arena Portal — Single-Truth Adaptive Bitrate HLS Video Controller (`H7`).
 *
 * Shared by `#replaysVideoPlayer` (with Battle dual-camera switching) and
 * `#homeShowcaseVideo` (homepage 3-language intro videos).
 *
 * - Uses `hls.js` (`window.Hls`) directly (Chrome/Edge/Firefox/macOS Safari/iOS 17.1+ MMS);
 *   legacy iOS Safari < 17.1 is intentionally excluded per project policy.
 * - Falls back smoothly to canonical `.mp4` whenever `hlsUrl` is absent, `Hls.isSupported()`
 *   is false, or an unrecoverable fatal HLS error occurs.
 * - Smooth manual quality override via `hls.nextLevel = idx` (no black-frame buffer flush)
 *   and return to ABR via `hls.nextLevel = -1`.
 * - Strictly destroys `Hls` instances on camera switch, modal close, and route/locale change.
 */

export function formatHlsLevelLabel(level) {
  if (!level || typeof level !== "object") return "HLS";
  const height = Math.round(Number(level.height) || 0);
  const rawFps = Number(level.frameRate || (level.attrs && level.attrs["FRAME-RATE"]) || 0);
  const fps = Number.isFinite(rawFps) && rawFps > 0 ? Math.round(rawFps) : 0;
  if (height > 0 && fps > 0) {
    return `${height}p${fps}`;
  }
  if (height > 0) {
    return `${height}p`;
  }
  const bitrate = Number(level.bitrate) || 0;
  if (bitrate > 0) {
    return `${Math.round(bitrate / 1000)}k`;
  }
  return "HLS";
}

export function formatAutoQualityLabel(autoText, activeLabel) {
  const base = String(autoText || "Auto").trim() || "Auto";
  const cleanActive = String(activeLabel || "").trim();
  return cleanActive ? `${base} · ${cleanActive}` : base;
}

export function normalizeHlsLevels(rawLevels) {
  const list = Array.isArray(rawLevels) ? rawLevels : [];
  const mapped = list.map((lvl, index) => {
    const height = Math.round(Number(lvl && lvl.height) || 0);
    const width = Math.round(Number(lvl && lvl.width) || 0);
    const rawFps = Number((lvl && (lvl.frameRate || (lvl.attrs && lvl.attrs["FRAME-RATE"]))) || 0);
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? Math.round(rawFps) : 0;
    const bitrate = Math.max(0, Math.round(Number(lvl && lvl.bitrate) || 0));
    return {
      index,
      width,
      height,
      fps,
      bitrate,
      label: formatHlsLevelLabel(lvl),
    };
  });
  // Sort display order highest quality first (e.g. 720p60 before 720p30; 1080p30 before 720p30)
  mapped.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    if (b.fps !== a.fps) return b.fps - a.fps;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return a.index - b.index;
  });
  return mapped;
}

export function createArenaVideoController({
  videoEl,
  HlsCtor = typeof globalThis !== "undefined" ? globalThis.Hls : null,
  hlsConfig = null,
  lazyLoad = false,
  onLevels = null,
  onLevelSwitched = null,
  onFallbackMp4 = null,
  onError = null,
} = {}) {
  let hls = null;
  let destroyed = false;
  let mode = "idle";
  let currentHlsUrl = "";
  let currentMp4Url = "";
  let levels = [];
  let selectedMode = "auto"; // "auto" | integer level index
  let activeLevelIndex = -1;
  let activeLevelLabel = "";
  let networkRecoveries = 0;
  let mediaRecoveries = 0;
  let loadStarted = false;
  let removeLazyPlayListener = null;

  function syncVideoDataset() {
    if (!videoEl || typeof videoEl.setAttribute !== "function") return;
    videoEl.setAttribute("data-playback-mode", mode);
    videoEl.setAttribute("data-hls-selected-mode", String(selectedMode));
    if (activeLevelLabel) {
      videoEl.setAttribute("data-hls-active-level", activeLevelLabel);
    } else if (typeof videoEl.removeAttribute === "function") {
      videoEl.removeAttribute("data-hls-active-level");
    }
  }

  function cleanupHls() {
    if (removeLazyPlayListener) {
      try {
        removeLazyPlayListener();
      } catch {
        // ignore listener cleanup errors
      }
      removeLazyPlayListener = null;
    }
    loadStarted = false;
    if (!hls) return;
    const prev = hls;
    hls = null;
    try {
      if (typeof prev.detachMedia === "function") prev.detachMedia();
    } catch {
      // ignore detach errors
    }
    try {
      if (typeof prev.destroy === "function") prev.destroy();
    } catch {
      // ignore destroy errors
    }
  }

  function ensureHlsLoadStarted() {
    if (destroyed || mode !== "hls" || !hls || loadStarted) return;
    loadStarted = true;
    if (removeLazyPlayListener) {
      try {
        removeLazyPlayListener();
      } catch {
        // ignore
      }
      removeLazyPlayListener = null;
    }
    if (typeof hls.startLoad === "function") {
      hls.startLoad(-1);
    }
  }

  function emitLevels() {
    syncVideoDataset();
    if (typeof onLevels === "function") {
      onLevels({
        mode,
        levels: levels.slice(),
        selectedMode,
        activeLevelIndex,
        activeLevelLabel,
      });
    }
  }

  function emitLevelSwitched() {
    syncVideoDataset();
    if (typeof onLevelSwitched === "function") {
      onLevelSwitched({
        mode,
        levelIndex: activeLevelIndex,
        levelLabel: activeLevelLabel,
        selectedMode,
        isAuto: selectedMode === "auto",
        levels: levels.slice(),
      });
    }
  }

  function activateMp4Fallback(reason, { autoplay = false } = {}) {
    cleanupHls();
    mode = "mp4";
    levels = [];
    selectedMode = "auto";
    activeLevelIndex = -1;
    activeLevelLabel = "";
    if (videoEl && currentMp4Url) {
      const curAttr = typeof videoEl.getAttribute === "function" ? videoEl.getAttribute("src") : "";
      if (curAttr !== currentMp4Url) {
        if (typeof videoEl.setAttribute === "function") {
          videoEl.setAttribute("src", currentMp4Url);
        } else {
          videoEl.src = currentMp4Url;
        }
        if (typeof videoEl.load === "function") {
          try {
            videoEl.load();
          } catch {
            // ignore load errors
          }
        }
      }
      if (autoplay && typeof videoEl.play === "function") {
        Promise.resolve(videoEl.play()).catch(() => {});
      }
    }
    emitLevels();
    if (typeof onFallbackMp4 === "function") {
      onFallbackMp4({ reason, mp4Url: currentMp4Url });
    }
    return { mode: "mp4", reason };
  }

  function attachSource({ hlsUrl = "", mp4Url = "", autoplay = false } = {}) {
    if (destroyed || !videoEl) return { mode: "idle" };
    cleanupHls();
    if (typeof videoEl.pause === "function") {
      try {
        videoEl.pause();
      } catch {
        // ignore pause errors
      }
    }

    currentHlsUrl = String(hlsUrl || "").trim();
    currentMp4Url = String(mp4Url || "").trim();
    levels = [];
    selectedMode = "auto";
    activeLevelIndex = -1;
    activeLevelLabel = "";
    networkRecoveries = 0;
    mediaRecoveries = 0;

    const canUseHls = Boolean(
      currentHlsUrl &&
      HlsCtor &&
      typeof HlsCtor.isSupported === "function" &&
      HlsCtor.isSupported(),
    );

    if (!canUseHls) {
      return activateMp4Fallback(currentHlsUrl ? "hls_unsupported" : "no_hls_url", { autoplay });
    }

    mode = "hls";
    if (typeof videoEl.removeAttribute === "function" && videoEl.getAttribute && videoEl.getAttribute("src")) {
      videoEl.removeAttribute("src");
    }
    emitLevels();

    const shouldLazyLoad = Boolean(lazyLoad && !autoplay);
    loadStarted = !shouldLazyLoad;

    const inst = new HlsCtor({
      enableWorker: true,
      lowLatencyMode: false,
      autoStartLoad: !shouldLazyLoad,
      capLevelToPlayerSize: false,
      startLevel: -1,
      backBufferLength: 30,
      maxBufferLength: 24,
      ...(hlsConfig && typeof hlsConfig === "object" ? hlsConfig : {}),
    });
    hls = inst;
    if (shouldLazyLoad && typeof videoEl.addEventListener === "function") {
      const onFirstPlay = () => {
        if (hls === inst) ensureHlsLoadStarted();
      };
      videoEl.addEventListener("play", onFirstPlay, { once: true });
      removeLazyPlayListener = () => {
        if (typeof videoEl.removeEventListener === "function") {
          videoEl.removeEventListener("play", onFirstPlay);
        }
      };
    }
    const events = HlsCtor.Events || {};
    const errTypes = HlsCtor.ErrorTypes || {};

    inst.on(events.MANIFEST_PARSED || "hlsManifestParsed", () => {
      if (destroyed || hls !== inst) return;
      levels = normalizeHlsLevels(inst.levels);
      const curIdx = Number(inst.currentLevel);
      if (Number.isInteger(curIdx) && curIdx >= 0) {
        activeLevelIndex = curIdx;
        const found = levels.find((l) => l.index === curIdx);
        activeLevelLabel = found ? found.label : formatHlsLevelLabel(inst.levels && inst.levels[curIdx]);
      }
      emitLevels();
      if (autoplay && typeof videoEl.play === "function") {
        Promise.resolve(videoEl.play()).catch(() => {});
      }
    });

    inst.on(events.LEVEL_SWITCHED || "hlsLevelSwitched", (_event, data) => {
      if (destroyed || hls !== inst) return;
      const lvlIdx = Number(data && data.level);
      if (!Number.isInteger(lvlIdx) || lvlIdx < 0) return;
      if (levels.length === 0 && Array.isArray(inst.levels) && inst.levels.length > 0) {
        levels = normalizeHlsLevels(inst.levels);
      }
      activeLevelIndex = lvlIdx;
      const found = levels.find((l) => l.index === lvlIdx);
      activeLevelLabel = found ? found.label : formatHlsLevelLabel(inst.levels && inst.levels[lvlIdx]);
      emitLevelSwitched();
    });

    inst.on(events.ERROR || "hlsError", (_event, data) => {
      if (destroyed || hls !== inst) return;
      if (!data || !data.fatal) return;
      if (data.type === (errTypes.NETWORK_ERROR || "networkError") && networkRecoveries < 1) {
        networkRecoveries += 1;
        if (typeof inst.startLoad === "function") {
          inst.startLoad();
          return;
        }
      }
      if (data.type === (errTypes.MEDIA_ERROR || "mediaError") && mediaRecoveries < 1) {
        mediaRecoveries += 1;
        if (typeof inst.recoverMediaError === "function") {
          inst.recoverMediaError();
          return;
        }
      }
      if (currentMp4Url) {
        activateMp4Fallback(String(data.details || "hls_fatal"), { autoplay: false });
      } else if (typeof onError === "function") {
        onError(data);
      }
    });

    syncVideoDataset();
    inst.loadSource(currentHlsUrl);
    inst.attachMedia(videoEl);
    return { mode: "hls" };
  }

  function setQuality(target) {
    if (destroyed || mode !== "hls" || !hls) return false;
    if (target === "auto" || target === -1 || target === "-1") {
      selectedMode = "auto";
      hls.nextLevel = -1;
      emitLevelSwitched();
      return true;
    }
    const idx = Number(target);
    if (!Number.isInteger(idx) || idx < 0) return false;
    const valid = levels.some((l) => l.index === idx);
    if (!valid) return false;
    selectedMode = idx;
    hls.nextLevel = idx;
    emitLevelSwitched();
    return true;
  }

  function getState() {
    return {
      mode,
      destroyed,
      hlsUrl: currentHlsUrl,
      mp4Url: currentMp4Url,
      levels: levels.slice(),
      selectedMode,
      activeLevelIndex,
      activeLevelLabel,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cleanupHls();
    if (videoEl) {
      if (typeof videoEl.pause === "function") {
        try {
          videoEl.pause();
        } catch {
          // ignore pause errors
        }
      }
    }
    mode = "idle";
    levels = [];
    selectedMode = "auto";
    activeLevelIndex = -1;
    activeLevelLabel = "";
  }

  return {
    attachSource,
    startLoad: ensureHlsLoadStarted,
    setQuality,
    getState,
    destroy,
  };
}
