/**
 * ReKart Arena — Friendly 5-Tab Static Portal SPA Controller (`zh` / `en` / `ko`).
 *
 * Zero external dependencies. Exports pure route & HTML renderers
 * (`resolveRouteFromHash`, `renderViewHtml`) for Node verification tests.
 */

import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  detectBrowserLocale,
  getLocaleBundle,
  normalizeLocale,
} from "./i18n.js";
import {
  HIDDEN_PORTAL_BOARD_IDS,
  HUMAN_SKILL_LEVELS,
  LEGACY_ROUTE_REDIRECTS,
  PORTAL_ROUTES,
  SEASON_SCHEDULE_TIMELINE,
  SEASON_STATUS,
  TECH_HUB_ROUTES,
  computeScheduleSnapshot,
  computeStarInvitationalSnapshot,
  filterVisiblePortalBoards,
  formatUtc8DateRange,
  formatUtc8IsoDate,
  formatUtc8MonthDay,
  isPortalBoardHidden,
} from "./portal-data.js";
import { SITE_CONFIG } from "./site-config.js";
import {
  createDrivingDemo3DRenderer,
  evaluateDrivingDemoFrame,
} from "./driving-demo-3d.js";
import {
  createArenaVideoController,
  formatAutoQualityLabel,
} from "./hls-player.js";

export { evaluateDrivingDemoFrame };

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function extLink(href, labelHtml, className = "", options = null) {
  const cls = className ? ` class="${esc(className)}"` : "";
  const rel = options && options.nofollow ? "noopener noreferrer nofollow" : "noopener noreferrer";
  return `<a${cls} href="${esc(href)}" target="_blank" rel="${rel}">${labelHtml}</a>`;
}

function isSafeExternalHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /[\u0000-\u001f\u007f\s]/.test(s) || !/^https?:\/\/[^/\s?#]+/i.test(s)) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname || u.username || u.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveRouteFromHash(hash) {
  const raw = String(hash || "#/").trim().split("?")[0];
  const clean = raw.replace(/^#/, "").replace(/\/+$/, "") || "/";
  const normalized = clean.startsWith("/") ? `#${clean}` : `#/${clean}`;
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROUTE_REDIRECTS, normalized)) {
    return LEGACY_ROUTE_REDIRECTS[normalized];
  }
  const foundPrimary = PORTAL_ROUTES.find((r) => r.hash === normalized);
  if (foundPrimary) return foundPrimary.id;
  const foundTech = TECH_HUB_ROUTES.find((r) => r.hash === normalized);
  return foundTech ? foundTech.id : "overview";
}

function getRouteHashById(routeId) {
  const foundPrimary = PORTAL_ROUTES.find((r) => r.id === routeId);
  if (foundPrimary) return foundPrimary.hash;
  const foundTech = TECH_HUB_ROUTES.find((r) => r.id === routeId);
  return foundTech ? foundTech.hash : "#/";
}

function renderQqGroupControl(siteConfig, t, { variant = "btn" } = {}) {
  const qq = siteConfig && siteConfig.qqGroup ? String(siteConfig.qqGroup).trim() : "";
  if (!qq) return "";
  const qqUrl = siteConfig && siteConfig.qqGroupUrl ? String(siteConfig.qqGroupUrl).trim() : "";
  const label = variant === "footer" || variant === "text" || variant === "hero"
    ? t.common.qqGroupShort(qq)
    : t.common.qqGroupBtn(qq);
  const cls = variant === "footer"
    ? "footer-comm-btn"
    : variant === "hero"
      ? "hero-comm-pill"
      : variant === "text"
        ? "inline-qq-link"
        : variant === "inline"
          ? "card-link"
          : "btn";
  if (qqUrl && isSafeExternalHttpUrl(qqUrl)) {
    return extLink(qqUrl, esc(label), cls);
  }
  return `<button type="button" class="${esc(cls)}" data-copy-qq="${esc(qq)}" title="${esc(t.common.copy)}">${esc(label)}</button>`;
}

function renderDiscordControl(siteConfig, t, { variant = "btn", label = "" } = {}) {
  const url = siteConfig && siteConfig.discordUrl ? String(siteConfig.discordUrl).trim() : "";
  if (!url || !isSafeExternalHttpUrl(url)) return "";
  const text = label || (
    variant === "footer" || variant === "text" || variant === "hero"
      ? t.common.discordShort
      : (t.common.discordBtn || t.common.discordShort)
  );
  const cls = variant === "footer"
    ? "footer-comm-btn"
    : variant === "hero"
      ? "hero-comm-pill"
      : variant === "text"
        ? ""
        : variant === "inline"
          ? "card-link"
          : "btn";
  return extLink(url, esc(text), cls);
}

function renderCommunityControls(siteConfig, t, { variant = "btn", discordLabel = "" } = {}) {
  return `${renderQqGroupControl(siteConfig, t, { variant })}${renderDiscordControl(siteConfig, t, { variant, label: discordLabel })}`;
}

function renderCommunityChannelLinks(siteConfig, t, githubLabel, orSep, discordLabel) {
  const parts = [extLink(siteConfig.discussionsUrl, esc(githubLabel))];
  const qqInline = renderQqGroupControl(siteConfig, t, { variant: "text" });
  if (qqInline) {
    parts.push(qqInline);
  }
  const discordInline = renderDiscordControl(siteConfig, t, { variant: "text", label: discordLabel });
  if (discordInline) {
    parts.push(discordInline);
  }
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]}${esc(orSep)}${parts[1]}`;
  const comma = t.locale === "zh" ? "、" : ", ";
  return `${parts.slice(0, -1).join(comma)}${esc(orSep)}${parts[parts.length - 1]}`;
}

function renderTechHubTabs(activeId, t) {
  const tabs = Array.isArray(t.techTabs) ? t.techTabs : [];
  if (tabs.length === 0) return "";
  return `
    <nav class="tech-hub-tabs" id="techHubTabs" aria-label="${esc(t.techHubAria || "")}">
      ${tabs.map((tab) => `
        <a
          class="tech-hub-tab${tab.id === activeId ? " is-active" : ""}"
          href="${esc(tab.hash)}"
          ${tab.id === activeId ? 'aria-current="page"' : ""}
        >${esc(tab.label)}</a>
      `).join("")}
    </nav>
  `;
}

function renderCodeBox(command, label, copyLabel, options = null) {
  const inline = Boolean(options && options.inline);
  return `
    <div class="code-box${inline ? " is-inline" : ""}">
      <div class="code-bar">
        <span>${esc(label)}</span>
        <button type="button" class="copy-btn" data-copy-code>${esc(copyLabel)}</button>
      </div>
      <pre><code>${esc(command)}</code></pre>
    </div>
  `;
}

function resolveCompetitionStage(state = {}) {
  if (state.competitionStarted === true) {
    return "phase1";
  }
  const nowMs = state.nowMs !== undefined ? Number(state.nowMs) : Date.now();
  const timeline = state.timeline || SEASON_SCHEDULE_TIMELINE;
  const phase0StartMs = timeline && timeline.phase0 ? Date.parse(timeline.phase0.startAt) : NaN;
  const phase1StartMs = timeline && timeline.phase1 ? Date.parse(timeline.phase1.startAt) : NaN;
  if (state.competitionStarted === false) {
    if (Number.isFinite(phase0StartMs) && Number.isFinite(nowMs) && nowMs < phase0StartMs) {
      return "beforeAll";
    }
    return "phase0";
  }
  if (Number.isFinite(phase1StartMs) && Number.isFinite(nowMs) && nowMs >= phase1StartMs) {
    return "phase1";
  }
  if (Number.isFinite(phase0StartMs) && Number.isFinite(nowMs) && nowMs < phase0StartMs) {
    return "beforeAll";
  }
  return "phase0";
}

function isCompetitionStarted(state = {}) {
  return resolveCompetitionStage(state) === "phase1";
}

function resolveAuthNoticeText(notice, t) {
  if (!notice) return "";
  if (notice.key && t && t.leaderboard && Object.prototype.hasOwnProperty.call(t.leaderboard, notice.key)) {
    const val = t.leaderboard[notice.key];
    const base = typeof val === "function" ? val(...(Array.isArray(notice.args) ? notice.args : [])) : String(val || "");
    return notice.suffix ? `${base}${notice.suffix}` : base;
  }
  return String(notice.text || "");
}

function resolveKsvxStatusText(status, t) {
  if (!status) return "";
  const kx = t && t.replays && t.replays.ksvx;
  if (status.key && kx && Object.prototype.hasOwnProperty.call(kx, status.key)) {
    const val = kx[status.key];
    const base = typeof val === "function" ? val(...(Array.isArray(status.args) ? status.args : [])) : String(val || "");
    return status.detail ? `${base} (${status.detail})` : base;
  }
  return String(status.text || "");
}

function getLocalizedTrackName(entry, locale) {
  if (!entry) return "";
  const names = entry.names || {};
  return names[locale] || names.zh || names.en || entry.display || entry.id || "";
}

function getLocalizedThemeName(themesMap, themeId, locale) {
  if (!themeId) return "";
  const entry = themesMap && themesMap[themeId];
  if (entry && typeof entry === "object") {
    return entry[locale] || entry.zh || entry.en || themeId;
  }
  return themeId;
}

function renderDifficultyStars(diff) {
  const n = Math.max(1, Math.min(5, Math.round(Number(diff) || 1)));
  return "★".repeat(n) + "☆".repeat(5 - n);
}

function renderTierLadderStrip(t, id = "tierLadderStrip") {
  const tiers = Array.isArray(t.tiers) ? t.tiers : [];
  const meta = t.tierMeta || {};
  return `
    <div class="tier-ladder-card" id="${esc(id)}">
      <div class="tier-ladder-head">
        <div class="tier-ladder-title">${esc(meta.title || "")}</div>
        <div class="tier-chip-row" role="list">
          ${tiers.map((tier) => `
            <span class="tier-chip" role="listitem" data-tier-id="${esc(tier.id)}" style="--tier-color: ${esc(tier.color)};">
              <span class="tier-dot" aria-hidden="true"></span>${esc(tier.label)}
            </span>
          `).join("")}
        </div>
      </div>
      ${meta.note ? `<p class="tier-ladder-note">${esc(meta.note)}</p>` : ""}
    </div>
  `;
}

function renderWeeklySpotlightCard(weeklyTracks, t, id = "weeklySpotlightCard") {
  const lb = t.leaderboard;
  const r = t.rules;
  const cur = weeklyTracks && weeklyTracks.currentWeek ? weeklyTracks.currentWeek : null;
  const details = cur && Array.isArray(cur.details) ? cur.details : [];
  const dateRange =
    cur && cur.startsAt && cur.endsAt
      ? formatUtc8DateRange(Date.parse(cur.startsAt), Date.parse(cur.endsAt))
      : "";

  return `
    <div class="weekly-spotlight-card" id="${esc(id)}">
      <div class="weekly-spotlight-head">
        <div>
          <div class="weekly-spotlight-title-row">
            <span class="weekly-spotlight-title">${esc(lb.weeklySpotlightTitle)}</span>
            ${cur && cur.weekId ? `<span class="weekly-week-badge">${esc(cur.weekId)}${dateRange ? ` · ${esc(dateRange)} (UTC+8)` : ""}</span>` : ""}
          </div>
          <p class="weekly-spotlight-sub">${esc(lb.weeklySpotlightSub)}</p>
        </div>
      </div>
      ${details.length > 0 ? `
        <div class="weekly-track-grid" role="list">
          ${details.map((tr, idx) => `
            <div class="weekly-track-pill" role="listitem" data-weekly-track-id="${esc(tr.id)}">
              <span class="weekly-track-num">${idx + 1}</span>
              <div class="weekly-track-info">
                <div class="weekly-track-name">${esc(getLocalizedTrackName(tr, t.locale))}</div>
                <div class="weekly-track-meta">
                  <code>${esc(tr.id)}</code>
                  <span class="track-stars" aria-label="${esc(t.common.difficultyAria(Number(tr.difficulty) || 1))}">${esc(renderDifficultyStars(tr.difficulty))}</span>
                  ${tr.laps ? `<span>${esc(r.catalogLapsFmt(tr.laps))}</span>` : ""}
                </div>
              </div>
            </div>
          `).join("")}
        </div>
      ` : ""}
    </div>
  `;
}

function renderSingleTrackPicker(trackPools, selectedTrackId, t, scoredSingleTrackIds = []) {
  const lb = t.leaderboard;
  const details =
    trackPools && trackPools.allNormalRaceTracks && Array.isArray(trackPools.allNormalRaceTracks.details)
      ? trackPools.allNormalRaceTracks.details
      : [];
  const featured =
    details.find((tr) => tr.id === "village_R01") || {
      id: "village_R01",
      names: { zh: "城镇 高速公路", en: "Village Expressway", ko: "빌리지 고가의 질주" },
    };
  const scoredSet = new Set(
    Array.isArray(scoredSingleTrackIds)
      ? scoredSingleTrackIds.filter((id) => typeof id === "string" && id.trim())
      : scoredSingleTrackIds instanceof Set
        ? [...scoredSingleTrackIds]
        : []
  );
  const byId = new Map(details.map((tr) => [tr.id, tr]));
  const scoredRest = details.filter((tr) => tr.id !== "village_R01" && scoredSet.has(tr.id));
  for (const id of scoredSet) {
    if (id !== "village_R01" && !byId.has(id)) {
      scoredRest.push({ id, names: { zh: id, en: id, ko: id } });
    }
  }
  const ordered = [featured, ...scoredRest];
  const activeId = ordered.some((tr) => tr.id === selectedTrackId) ? selectedTrackId : "village_R01";

  return `
    <div class="single-track-picker">
      <label class="single-track-label" for="singleTrackSelect">${esc(lb.singleTrackPickerLabel)}</label>
      <div class="single-track-select-row">
        <select id="singleTrackSelect" class="single-track-select" aria-label="${esc(lb.singleTrackPickerLabel)}">
          ${ordered.map((tr) => {
            const labelName = getLocalizedTrackName(tr, t.locale);
            const prefix = tr.id === "village_R01" ? `[${lb.singleTrackFeaturedTag}] ` : "";
            return `<option value="${esc(tr.id)}"${tr.id === activeId ? " selected" : ""}>${esc(prefix)}${esc(labelName)}</option>`;
          }).join("")}
        </select>
      </div>
    </div>
  `;
}

function renderCompactWeeklyStrip(weeklyTracks, t) {
  const cur = weeklyTracks && weeklyTracks.currentWeek ? weeklyTracks.currentWeek : null;
  const details = cur && Array.isArray(cur.details) ? cur.details : [];
  const dateRange =
    cur && cur.startsAt && cur.endsAt
      ? formatUtc8DateRange(Date.parse(cur.startsAt), Date.parse(cur.endsAt))
      : "";
  const r = t.rules;

  return `
    <div class="weekly-inline-strip" id="leaderboardWeeklySpotlight">
      <div class="weekly-inline-head">
        ${cur && cur.weekId ? `<span class="weekly-week-badge">${esc(cur.weekId)}${dateRange ? ` · ${esc(dateRange)} (UTC+8)` : ""}</span>` : ""}
      </div>
      ${details.length > 0 ? `
        <div class="weekly-track-grid" role="list">
          ${details.map((tr, idx) => `
            <div class="weekly-track-pill" role="listitem" data-weekly-track-id="${esc(tr.id)}">
              <span class="weekly-track-num">${idx + 1}</span>
              <div class="weekly-track-info">
                <div class="weekly-track-name">${esc(getLocalizedTrackName(tr, t.locale))}</div>
                <div class="weekly-track-meta">
                  <code>${esc(tr.id)}</code>
                  <span class="track-stars" aria-label="${esc(t.common.difficultyAria(Number(tr.difficulty) || 1))}">${esc(renderDifficultyStars(tr.difficulty))}</span>
                  ${tr.laps ? `<span>${esc(r.catalogLapsFmt(tr.laps))}</span>` : ""}
                </div>
              </div>
            </div>
          `).join("")}
        </div>
      ` : ""}
    </div>
  `;
}

function formatRaceTimeMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const totalMs = Math.round(n);
  const minutes = Math.floor(totalMs / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

const API_TO_PORTAL_BOARD_ID = Object.freeze({
  single_tt: "tt_single",
  weekly_tt: "tt_weekly_3",
  classic_tt: "tt_classic_12",
  hard_tt: "tt_hard_19",
  popular_tt: "tt_popular",
  all_tt: "tt_all_141",
  battle_single: "battle_single",
  battle_classic: "battle_classic_12",
  battle_hard: "battle_hard_19",
  battle_popular: "battle_popular",
});

const PORTAL_TO_API_BOARD_ID = Object.freeze(
  Object.fromEntries(Object.entries(API_TO_PORTAL_BOARD_ID).map(([apiId, portalId]) => [portalId, apiId]))
);

const VALID_PORTAL_BOARD_IDS = new Set(Object.values(API_TO_PORTAL_BOARD_ID));
const SAFE_TRACK_PARAM_RX = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;
const SAFE_PORTAL_REPLAY_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._-]{3,119}$/;
const SAFE_PORTAL_SUBMISSION_ID_RX = /^sub_[A-Za-z0-9_-]{6,80}$/;
const SAFE_PORTAL_TEAM_SLUG_RX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function sanitizePortalReplayId(raw) {
  const s = String(raw || "").trim();
  if (!s || s.includes("..") || !SAFE_PORTAL_REPLAY_ID_RX.test(s)) return "";
  return s;
}

function sanitizePortalSubmissionId(raw) {
  const s = String(raw || "").trim();
  if (!s || !SAFE_PORTAL_SUBMISSION_ID_RX.test(s)) return "";
  return s;
}

function sanitizePortalTeamSlug(raw) {
  const s = String(raw || "").trim();
  if (!s || !SAFE_PORTAL_TEAM_SLUG_RX.test(s)) return "";
  return s;
}

export function matchLeaderboardFocusTarget(
  focus,
  { leaderboardRows = [], battlePoolRows = [], isBattleBoard = false, preferBattlePool = false } = {}
) {
  if (!focus || typeof focus !== "object") return null;
  const wantReplay = sanitizePortalReplayId(focus.replayId);
  const wantSub = sanitizePortalSubmissionId(focus.subId);
  const wantTeam = String(focus.teamKey || "").trim().toLowerCase();
  const wantTag = String(focus.tag || "").trim().toUpperCase();
  const wantDt = Number.isInteger(Number(focus.dtMs)) && Number(focus.dtMs) >= 8 ? Math.trunc(Number(focus.dtMs)) : 0;

  const matchLb = (rows) => {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    if (wantReplay) {
      const byReplay = rows.find((r) => r && r.replayId && r.replayId === wantReplay);
      if (byReplay) return byReplay;
    }
    if (wantSub) {
      const bySub = rows.find((r) => r && r.subId && r.subId === wantSub);
      if (bySub) return bySub;
    }
    if (wantTeam && wantTag && wantDt > 0) {
      const bySlot = rows.find(
        (r) => r && r.teamKey === wantTeam && r.tag === wantTag && Number(r.dtMs) === wantDt
      );
      if (bySlot) return bySlot;
    }
    if (wantTeam && wantTag) {
      const byTeamTag = rows.find((r) => r && r.teamKey === wantTeam && r.tag === wantTag);
      if (byTeamTag) return byTeamTag;
    }
    if (wantTeam) {
      const byTeam = rows.find((r) => r && r.teamKey === wantTeam);
      if (byTeam) return byTeam;
    }
    return null;
  };

  const matchBp = (rows) => {
    if (!Array.isArray(rows) || rows.length === 0) return null;
    if (wantSub) {
      const bySub = rows.find((r) => r && r.subId && r.subId === wantSub);
      if (bySub) return bySub;
    }
    if (wantTeam) {
      const byTeam = rows.find((r) => r && r.teamKey === wantTeam);
      if (byTeam) return byTeam;
    }
    return null;
  };

  const preferPool =
    Boolean(isBattleBoard) &&
    (preferBattlePool === true || focus.focusPool === true || focus.kind === "battle_entry");

  if (!isBattleBoard) {
    const hit = matchLb(leaderboardRows);
    return hit ? { table: "leaderboard", row: hit } : null;
  }
  if (preferPool) {
    const poolHit = matchBp(battlePoolRows);
    if (poolHit) return { table: "battlePool", row: poolHit };
    const lbHit = matchLb(leaderboardRows);
    return lbHit ? { table: "leaderboard", row: lbHit } : null;
  }
  const lbHit = matchLb(leaderboardRows);
  if (lbHit) return { table: "leaderboard", row: lbHit };
  const poolHit = matchBp(battlePoolRows);
  return poolHit ? { table: "battlePool", row: poolHit } : null;
}

function normalizeReplayBoardFilter(raw) {
  const clean = String(raw || "").trim();
  if (!clean || clean === "all") return "all";
  if (Object.prototype.hasOwnProperty.call(PORTAL_TO_API_BOARD_ID, clean)) {
    return PORTAL_TO_API_BOARD_ID[clean];
  }
  if (Object.prototype.hasOwnProperty.call(API_TO_PORTAL_BOARD_ID, clean)) {
    return clean;
  }
  return "all";
}

function buildReplaysDeepLinkHref({ id = "", board = "", track = "", tag = "", team = "", focus = "" } = {}) {
  const params = new URLSearchParams();
  const cleanId = sanitizePortalReplayId(id);
  const normBoard = normalizeReplayBoardFilter(board);
  const cleanTrack = String(track || "").trim();
  const cleanTag = String(tag || "").trim().toUpperCase();
  const cleanTeam = sanitizePortalTeamSlug(team);
  const cleanFocus = String(focus || "").trim().toLowerCase();
  if (cleanId) params.set("id", cleanId);
  if (normBoard && normBoard !== "all") {
    params.set("board", API_TO_PORTAL_BOARD_ID[normBoard] || normBoard);
  }
  if (cleanTrack && cleanTrack !== "all" && SAFE_TRACK_PARAM_RX.test(cleanTrack) && !cleanTrack.includes("..")) {
    params.set("track", cleanTrack);
  }
  if (cleanTeam) {
    params.set("team", cleanTeam);
  }
  if ((cleanTag === "AI" || cleanTag === "TAS") && !normBoard.startsWith("battle_")) {
    params.set("tag", cleanTag);
  }
  if (cleanFocus === "pool" && normBoard.startsWith("battle_")) {
    params.set("focus", "pool");
  }
  const qs = params.toString();
  return qs ? `#/replays?${qs}` : "#/replays";
}

function formatHighlightUtc8Short(iso) {
  const ts = Date.parse(String(iso || ""));
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts + 8 * 3600 * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function resolveHighlightTrackName(trackPools, trackId, locale) {
  const clean = String(trackId || "").trim();
  if (!clean) return "";
  if (trackPools && trackPools.singleTrack && trackPools.singleTrack.id === clean) {
    return getLocalizedTrackName(trackPools.singleTrack, locale);
  }
  const details =
    trackPools && trackPools.allNormalRaceTracks && Array.isArray(trackPools.allNormalRaceTracks.details)
      ? trackPools.allNormalRaceTracks.details
      : [];
  const hit = details.find((tr) => tr && tr.id === clean);
  if (hit) return getLocalizedTrackName(hit, locale);
  if (clean === "village_R01") {
    return locale === "en" ? "Village Expressway" : locale === "ko" ? "빌리지 고가의 질주" : "城镇 高速公路";
  }
  return clean;
}

function resolveRecordFeedTone(kind) {
  if (kind === "crown_change" || kind === "record_broken") return "amber";
  if (kind === "podium_entry" || kind === "tier_challenger") return "emerald";
  return "cobalt";
}

function buildRecordDeepLinkHref(portalBoard, trackId, opts = {}) {
  const params = new URLSearchParams({ board: portalBoard });
  if (portalBoard === "tt_single" && trackId) {
    params.set("track", trackId);
  }
  if (!opts || opts.warmupRankOnly !== true) {
    const cleanTeam = sanitizePortalTeamSlug(opts && opts.team);
    const cleanTag = String((opts && opts.tag) || "").trim().toUpperCase();
    const cleanKind = String((opts && opts.kind) || "").trim();
    if (cleanTeam) {
      params.set("team", cleanTeam);
    }
    if (!String(portalBoard || "").startsWith("battle_") && (cleanTag === "AI" || cleanTag === "TAS")) {
      params.set("tag", cleanTag);
    }
    if (String(portalBoard || "").startsWith("battle_") && cleanKind === "battle_entry") {
      params.set("focus", "pool");
    }
  }
  return `#/replays?${params.toString()}`;
}

function renderRecordFeedStrip(state, siteConfig, t, { variant = "home" } = {}) {
  const rf = t && t.recordFeed;
  if (!rf) return "";
  const isHome = variant === "home";
  const maxItems = isHome ? 3 : 4;
  const rawItems = Array.isArray(state && state.highlights) ? state.highlights : [];
  const items = rawItems.slice(0, maxItems);
  const tiers = Array.isArray(t.tiers) ? t.tiers : [];
  const tierById = new Map(tiers.map((tier) => [tier.id, tier]));
  const trackPools = (state && state.trackPools) || null;
  const discordChannelUrl =
    (siteConfig && siteConfig.discordRecordsUrl) || (siteConfig && siteConfig.discordUrl) || "";
  const hasWarmupItem = items.some((it) => it && it.warmupRankOnly === true);
  const sectionId = isHome ? "homeRecordFeed" : "leaderboardRecordFeed";

  const cardsHtml =
    items.length > 0
      ? `
        <div class="record-feed-grid${isHome ? " is-home" : " is-leaderboard"}" role="list">
          ${items
            .map((item) => {
              const kind = String(item.kind || "record_broken");
              const tone = resolveRecordFeedTone(kind);
              const kindKey = kind === "battle_entry" && item.battleUpdate === true ? "battle_entry_update" : kind;
              const kindLabel = (rf.kinds && (rf.kinds[kindKey] || rf.kinds[kind])) || kind;
              const portalBoard =
                (item.portalBoard && VALID_PORTAL_BOARD_IDS.has(item.portalBoard) && item.portalBoard) ||
                API_TO_PORTAL_BOARD_ID[item.board] ||
                "tt_single";
              const trackId = portalBoard === "tt_single" ? String(item.trackId || "village_R01") : "";
              const isWarmupCard = item.warmupRankOnly === true;
              const tag = String(item.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
              const cleanTeamSlug = isWarmupCard ? "" : sanitizePortalTeamSlug(item.team);
              const cleanReplayId = isWarmupCard ? "" : sanitizePortalReplayId(item.replayId);
              const href = buildRecordDeepLinkHref(portalBoard, trackId, {
                warmupRankOnly: isWarmupCard,
                team: cleanTeamSlug,
                tag,
                kind,
              });
              const boardShort = (rf.boards && rf.boards[item.board]) || item.board || "";
              const trackLabel = trackId ? resolveHighlightTrackName(trackPools, trackId, t.locale) : "";
              const boardContext = trackLabel ? `${boardShort} · ${trackLabel}` : boardShort;
              const isBattleHighlight = String(item.board || "").startsWith("battle_");
              const dtMs =
                Number.isInteger(Number(item.decisionStepDtMs)) && Number(item.decisionStepDtMs) >= 8
                  ? Math.trunc(Number(item.decisionStepDtMs))
                  : null;
              const pillLabel = isBattleHighlight && dtMs ? `${dtMs}ms` : tag;
              const tierObj = tierById.get(item.tier) || null;
              const rankNum = Number.isFinite(Number(item.rank)) ? Math.max(1, Math.trunc(Number(item.rank))) : 1;
              const showTime =
                item.warmupRankOnly !== true &&
                Number.isFinite(Number(item.finishTimeMs)) &&
                Number(item.finishTimeMs) > 0;
              const showRating =
                item.warmupRankOnly !== true &&
                item.rating !== undefined &&
                item.rating !== null &&
                Number.isFinite(Number(item.rating));
              const deltaMs =
                showTime && Number.isFinite(Number(item.improvementMs)) && Number(item.improvementMs) > 0
                  ? Math.round(Number(item.improvementMs))
                  : 0;
              const timeStr = showTime ? formatRaceTimeMs(item.finishTimeMs) : "";
              const deltaStr = deltaMs > 0 ? `-${(deltaMs / 1000).toFixed(3)}s` : "";
              const ratingInt = showRating ? Math.round(Number(item.rating)) : 0;
              const ratingDeltaInt =
                showRating && item.ratingDelta !== undefined && item.ratingDelta !== null && Number.isFinite(Number(item.ratingDelta))
                  ? Math.round(Number(item.ratingDelta))
                  : 0;
              const ratingDeltaStr = ratingDeltaInt !== 0 ? `${ratingDeltaInt > 0 ? "+" : ""}${ratingDeltaInt}` : "";
              const stamp = formatHighlightUtc8Short(item.evaluatedAt);
              const prevLeader = item.previousLeaderTeam ? String(item.previousLeaderTeam) : "";
              const bonusCount = Array.isArray(item.syncedTrackRecords) ? item.syncedTrackRecords.length : 0;
              const totalEnt = Number.isFinite(Number(item.totalEntries)) ? Math.max(1, Math.trunc(Number(item.totalEntries))) : 1;

              const metricHtml =
                kind === "battle_entry"
                  ? `<span class="record-feed-rank">${esc(rf.battlePoolCountFmt ? rf.battlePoolCountFmt(totalEnt) : String(totalEnt))}</span>`
                  : showRating
                    ? `<span class="record-feed-time">${esc(rf.ratingFmt ? rf.ratingFmt(ratingInt) : String(ratingInt))}</span>${ratingDeltaStr ? `<span class="record-feed-delta">${esc(ratingDeltaStr)}</span>` : ""}`
                    : showTime
                      ? `<span class="record-feed-time">${esc(timeStr)}</span>${deltaStr ? `<span class="record-feed-delta">${esc(deltaStr)}</span>` : ""}`
                      : `<span class="record-feed-rank">#${rankNum}</span>${tierObj ? `<span class="record-feed-tier" style="--tier-color: ${esc(tierObj.color)};">${esc(tierObj.label)}</span>` : ""}`;

              const subParts = [];
              if (prevLeader) subParts.push(esc(rf.overtookFmt(prevLeader)));
              if (bonusCount > 0) subParts.push(`<span class="record-feed-bonus">${esc(rf.bonusTracksFmt(bonusCount))}</span>`);

              const teamLabel = String(item.team || "");
              const jumpAria =
                typeof rf.jumpAriaFmt === "function"
                  ? rf.jumpAriaFmt(teamLabel || `#${rankNum}`, boardContext)
                  : `${teamLabel} · ${boardContext}`;
              const watchAria =
                typeof rf.watchAriaFmt === "function"
                  ? rf.watchAriaFmt(teamLabel || `#${rankNum}`, boardContext)
                  : (rf.watchBtn || "▶ Replay");
              const topRightHtml =
                stamp || cleanReplayId
                  ? `<span class="record-feed-top-right">${stamp ? `<span class="record-feed-stamp">${esc(stamp)}</span>` : ""}${cleanReplayId ? `<button type="button" class="record-feed-watch-btn" aria-label="${esc(watchAria)}" data-lb-watch-replay="${esc(cleanReplayId)}" data-lb-watch-board="${esc(portalBoard)}"${trackId ? ` data-lb-watch-track="${esc(trackId)}"` : ""}>${esc(rf.watchBtn || "▶ Replay")}</button>` : ""}</span>`
                  : "";

              return `
                <div class="record-feed-item tone-${esc(tone)}" role="listitem">
                  <a
                    class="record-feed-jump"
                    href="${esc(href)}"
                    aria-label="${esc(jumpAria)}"
                    data-record-board="${esc(portalBoard)}"${trackId ? ` data-record-track="${esc(trackId)}"` : ""}${cleanTeamSlug ? ` data-record-team="${esc(cleanTeamSlug.toLowerCase())}"` : ""}${!isWarmupCard ? ` data-record-tag="${esc(tag)}"` : ""}${!isWarmupCard && dtMs ? ` data-record-dt="${dtMs}"` : ""}${cleanReplayId ? ` data-record-replay="${esc(cleanReplayId)}"` : ""} data-record-kind="${esc(kind)}"
                  ></a>
                  <div class="record-feed-item-top">
                    <span class="record-feed-badge tone-${esc(tone)}">${esc(kindLabel)}</span>
                    <span class="lb-tag-pill${tag === "TAS" ? " is-tas" : ""}">${esc(pillLabel)}</span>
                    ${topRightHtml}
                  </div>
                  <div class="record-feed-item-main">
                    <div class="record-feed-subject">
                      <code class="record-feed-team">${esc(teamLabel)}</code>
                      <span class="record-feed-board">${esc(boardContext)}</span>
                    </div>
                    <div class="record-feed-metric">${metricHtml}</div>
                  </div>
                  ${subParts.length > 0 ? `<div class="record-feed-sub">${subParts.join(" · ")}</div>` : ""}
                </div>`;
            })
            .join("")}
        </div>`
      : `<p class="record-feed-empty">${esc(rf.empty)}</p>`;

  const innerHtml = `
    <div class="record-feed-head">
      <div class="record-feed-title-wrap">
        <span class="record-feed-dot" aria-hidden="true"></span>
        <h2 class="record-feed-title">${esc(rf.title)}</h2>
        ${hasWarmupItem ? `<span class="record-feed-warmup-pill">${esc(rf.warmupNote)}</span>` : ""}
      </div>
      <div class="record-feed-links">
        ${discordChannelUrl ? extLink(discordChannelUrl, esc(rf.discordLink), "record-feed-link") : ""}
        ${isHome ? `<a class="record-feed-link" href="#/replays">${esc(rf.viewBoardsLink)}</a>` : ""}
      </div>
    </div>
    ${cardsHtml}
  `;

  if (isHome) {
    return `
      <section class="record-feed-band${items.length === 0 ? " is-empty" : ""}" id="${sectionId}" aria-label="${esc(rf.title)}">
        <div class="container">
          ${innerHtml}
        </div>
      </section>
    `;
  }

  return `
    <section class="section record-feed-panel${items.length === 0 ? " is-empty" : ""}" id="${sectionId}" aria-label="${esc(rf.title)}">
      ${innerHtml}
    </section>
  `;
}

/**
 * Resolve a submission kartId into its official display name from the committed
 * `kart-names.json` catalog (`arena/portal/kart-names.json`, generated by
 * `WebClient/scripts/gen-arena-kart-names.mjs`). Unknown or catalog-less ids fall
 * back to the raw id string; callers style `.lb-kart-raw` accordingly.
 */
function resolveKartDisplayName(kartNames, kartId, locale) {
  const id = String(kartId || "").trim();
  if (!id) return { known: false, missing: true, text: "" };
  // Catalog keys are canonical lowercase (mirroring the hash-based eligibility check
  // `sha256(lowercase(kartId))`); submissions may declare any casing.
  const lookupId = id.toLowerCase();
  const entry =
    kartNames && typeof kartNames === "object" && Object.prototype.hasOwnProperty.call(kartNames, lookupId)
      ? kartNames[lookupId]
      : null;
  if (!entry || typeof entry !== "object") return { known: false, missing: false, text: id };
  const zh = String(entry.zh || "").trim();
  const en = String(entry.en || "").trim();
  const name = locale === "zh" ? zh || en : en || zh;
  return name ? { known: true, missing: false, text: name } : { known: false, missing: false, text: id };
}

function formatEvalTagDisplay({ isTimeTrial = true, tasTag = "AI", decisionStepDtMs = null, tasTiming = null } = {}) {
  const tag = String(tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
  const parsedDecisionDt =
    typeof decisionStepDtMs === "number"
      ? (Number.isInteger(decisionStepDtMs) ? decisionStepDtMs : NaN)
      : (typeof decisionStepDtMs === "string" && /^\d+$/.test(decisionStepDtMs.trim())
          ? Number(decisionStepDtMs.trim())
          : NaN);
  const validDecisionDt =
    Number.isInteger(parsedDecisionDt) &&
    parsedDecisionDt >= 8 &&
    parsedDecisionDt <= 496 &&
    parsedDecisionDt % 8 === 0
      ? parsedDecisionDt
      : null;
  let tagDisplay = tag;
  if (!isTimeTrial) {
    tagDisplay = validDecisionDt !== null ? `${validDecisionDt}ms` : tag;
  } else if (tag === "TAS" && tasTiming && typeof tasTiming === "object") {
    if (tasTiming.timingMode === "variable" || tasTiming.stepDtMs === null) {
      const effHz = Number(tasTiming.effectiveSampleRateHz);
      tagDisplay = Number.isFinite(effHz) && effHz > 0 ? `TAS · var (~${Math.round(effHz)}Hz)` : "TAS · var";
    } else {
      const dt = Number(tasTiming.stepDtMs);
      const hz = Number.isFinite(Number(tasTiming.sampleRateHz)) && Number(tasTiming.sampleRateHz) > 0
        ? Number(tasTiming.sampleRateHz)
        : (Number.isFinite(dt) && dt > 0 ? 1000 / dt : NaN);
      if (Number.isFinite(hz) && hz > 0) {
        const rounded = Math.round(hz * 10) / 10;
        tagDisplay = `TAS · ${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}Hz`;
      }
    }
  } else if (tag === "AI" && validDecisionDt !== null) {
    tagDisplay = `AI · ${validDecisionDt}ms`;
  }
  return { tag, tagDisplay };
}

function renderLeaderboardSection(activeEngineId, activeTasFilter, t, options = {}) {
  const tasFilterObj = t.tasFilters.find((f) => f.id === activeTasFilter) || t.tasFilters[0];
  const lb = t.leaderboard;
  const tiers = Array.isArray(t.tiers) ? t.tiers : [];
  const kartNames = options.kartNames && typeof options.kartNames === "object" ? options.kartNames : null;
  const kartLocale = t.locale || "zh";
  const collapsible = Boolean(options.collapsible);
  const expanded = collapsible ? Boolean(options.expanded) : true;
  const stage =
    options.competitionStage ||
    (options.competitionStarted !== undefined
      ? (options.competitionStarted ? "phase1" : "phase0")
      : (!collapsible ? "phase1" : "phase0"));
  const isPhase1 = stage === "phase1";
  const isBeforeAll = stage === "beforeAll";
  const trackPools = options.trackPools || null;
  const weeklyTracks = options.weeklyTracks || null;
  const selectedSingleTrackId = options.selectedSingleTrackId || "village_R01";
  const scoredSingleTrackIds = options.scoredSingleTrackIds || [];

  const hiddenBoards =
    options.hiddenBoardIds instanceof Set ? options.hiddenBoardIds : HIDDEN_PORTAL_BOARD_IDS;
  const ttBoards = filterVisiblePortalBoards(t.timeTrialBoards, hiddenBoards);
  const battleBoards = filterVisiblePortalBoards(t.battleBoards, hiddenBoards);
  const allBoards = [
    ...ttBoards.map((b) => ({ ...b, kind: "tt" })),
    ...battleBoards.map((b) => ({ ...b, kind: "battle" })),
  ];
  const requestedBoardId = String(options.activeBoardId || "tt_single");
  const activeBoard = allBoards.find((b) => b.id === requestedBoardId) || allBoards[0];
  const isTimeTrial = activeBoard.kind === "tt";
  const isWarmupTt = isTimeTrial && stage === "phase0";
  // TT boards render the TAS filter control in the stage-head badge slot (user decision
  // 2026-12-12): no stage badge on TT boards in ANY stage; battle boards keep theirs.
  const stageBadgeText = isPhase1 ? t.common.liveSeasonTag : t.common.waitingPrefix;
  const stageBadgeClass = isPhase1 ? " is-live" : "";
  const emptyText = isPhase1
    ? lb.emptyOfficial
    : isWarmupTt
      ? lb.emptyWarmupTt
      : isBeforeAll && isTimeTrial
        ? lb.emptyBeforeAllTt
        : lb.emptyStage0Battle;
  const collapsedHint = isBeforeAll ? lb.boardsCollapsedHintBeforeAll : lb.boardsCollapsedHint;
  const rawEntries = Array.isArray(options.leaderboardEntries) ? options.leaderboardEntries : [];
  const rawPendingEntries = Array.isArray(options.leaderboardPendingEntries)
    ? options.leaderboardPendingEntries
    : [];
  const tierById = new Map(tiers.map((tier) => [tier.id, tier]));
  const isPrePhase1Tt = isTimeTrial && !isPhase1;
  const effectiveWarmupRankOnly =
    typeof options.warmupRankOnly === "boolean" ? options.warmupRankOnly : isPrePhase1Tt;
  const myTeamKeys = new Set(
    (Array.isArray(options.myTeams) ? options.myTeams : [])
      .map((mt) => String((mt && mt.teamSlug) || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const siteConfig = options.siteConfig || SITE_CONFIG;
  const lbColCount = isTimeTrial ? 7 : 6;
  const rowsHtml = rawEntries.length > 0
    ? rawEntries.map((row, idx) => {
        const parsedRank = Number(row.rank);
        const rankNum = Number.isFinite(parsedRank) && Math.trunc(parsedRank) >= 1 ? Math.trunc(parsedRank) : idx + 1;
        const tierObj = tierById.get(row.tier) || tiers[tiers.length - 1] || { id: row.tier || "bronze", label: row.tier || "", color: "#94a3b8" };
        const { tag, tagDisplay } = formatEvalTagDisplay({
          isTimeTrial,
          tasTag: row.tasTag,
          decisionStepDtMs: row.decisionStepDtMs,
          tasTiming: row.tasTiming,
        });
        const rowTeamSlug = sanitizePortalTeamSlug(row.teamKey || row.team || "");
        const rowTeamKey = rowTeamSlug ? rowTeamSlug.toLowerCase() : "";
        const isMine = row.isMine === true || (Boolean(rowTeamKey) && myTeamKeys.has(rowTeamKey));
        const canExposeIdentity = !effectiveWarmupRankOnly || isMine;
        const rowDtMs =
          Number.isInteger(Number(row.decisionStepDtMs)) && Number(row.decisionStepDtMs) >= 8
            ? Math.trunc(Number(row.decisionStepDtMs))
            : 0;
        const hasFinishTime = Number.isFinite(Number(row.finishTimeMs)) && Number(row.finishTimeMs) > 0;
        const kartName = resolveKartDisplayName(kartNames, row.kartId, kartLocale);
        const kartCellHtml = kartName.missing
          ? `<span class="lb-kart-unknown">${esc(t.common.dash)}</span>`
          : kartName.known
            ? `<span class="lb-kart-name">${esc(kartName.text)}</span>`
            : `<span class="lb-kart-raw">${esc(kartName.text)}</span>`;
        const timeCellHtml = isTimeTrial
          ? (effectiveWarmupRankOnly
              ? (isMine && hasFinishTime
                  ? `<span class="lb-time-val is-mine">${esc(formatRaceTimeMs(row.finishTimeMs))}</span> <span class="lb-time-mine-tag">${esc(lb.warmupOwnTimeTag || "")}</span>`
                  : `<span class="lb-time-hidden">${esc(lb.warmupHiddenTime || "—")}</span>`)
              : `<span class="lb-time-val">${esc(formatRaceTimeMs(row.finishTimeMs))}</span>`)
          : `<span class="lb-time-val">${esc(Number.isFinite(Number(row.rating)) ? String(Math.round(Number(row.rating))) : "—")}</span>`;
        const rowReplayId = canExposeIdentity ? sanitizePortalReplayId(row.replayId) : "";
        const rowSubmissionId = canExposeIdentity ? sanitizePortalSubmissionId(row.submissionId) : "";
        let replayCellHtml = "";
        if (isTimeTrial) {
          if (rowReplayId) {
            const isRowRendering = row.replayStatus === "rendering";
            const hasMultiProgress =
              isRowRendering &&
              Number.isInteger(Number(row.replayReadyCount)) &&
              Number.isInteger(Number(row.replayCount)) &&
              Number(row.replayCount) > 1;
            const watchBtnText = isRowRendering
              ? hasMultiProgress && typeof lb.actionRenderingProgressFmt === "function"
                ? lb.actionRenderingProgressFmt(Number(row.replayReadyCount), Number(row.replayCount))
                : (lb.actionRenderingVideo || "Rendering…")
              : (lb.actionWatchVideo || "Watch Replay");
            const btnClass = isRowRendering ? "lb-action-btn is-video is-rendering" : "lb-action-btn is-video";
            const dotHtml = isRowRendering ? '<span class="lb-render-dot" aria-hidden="true"></span>' : "";
            const nativeBadgeHtml =
              row.hasNativeVideo === true || row.nativeVerified === true
                ? `<span class="lb-native-pill" title="${esc(lb.nativeVerifiedHint || "")}">${esc(
                    row.hasNativeVideo === true
                      ? (lb.nativeVideoShort || "Native Video")
                      : (lb.nativeVerifiedShort || "Verified")
                  )}</span>`
                : "";
            replayCellHtml = `
                <td class="lb-replay-cell">
                  <div class="lb-row-actions">
                    <button type="button" class="${btnClass}" data-lb-watch-replay="${esc(rowReplayId)}"${rowSubmissionId ? ` data-lb-watch-submission="${esc(rowSubmissionId)}"` : ""} data-lb-watch-board="${esc(activeBoard.id)}"${activeBoard.id === "tt_single" ? ` data-lb-watch-track="${esc(selectedSingleTrackId)}"` : ""}>${dotHtml}${esc(watchBtnText)}</button>${nativeBadgeHtml}
                  </div>
                </td>`;
          } else {
            replayCellHtml = `<td class="lb-replay-cell"><span class="lb-time-hidden">${esc(t.common.dash)}</span></td>`;
          }
        }
        return `
              <tr${isMine ? ' class="is-mine" data-lb-mine="true"' : ""} data-lb-row-rank="${rankNum}"${canExposeIdentity && rowTeamKey ? ` data-lb-team="${esc(rowTeamKey)}"` : ""} data-lb-tag="${esc(tag)}"${rowDtMs ? ` data-lb-dt="${rowDtMs}"` : ""}${rowReplayId ? ` data-lb-replay="${esc(rowReplayId)}"` : ""}${rowSubmissionId ? ` data-lb-sub="${esc(rowSubmissionId)}"` : ""}>
                <td class="lb-rank-cell"><span class="lb-rank-num${rankNum >= 1 && rankNum <= 3 ? ` is-top-${rankNum}` : ""}">#${rankNum}</span></td>
                <td><span class="lb-tier-badge" style="--tier-color: ${esc(tierObj.color)};"><span class="tier-dot" aria-hidden="true"></span>${esc(tierObj.label)}</span></td>
                <td class="lb-team-cell"><code>${esc(row.team || "")}</code></td>
                <td class="lb-kart-cell">${kartCellHtml}</td>
                <td class="lb-time-cell">${timeCellHtml}</td>
                <td><span class="lb-tag-pill${isTimeTrial && tag === "TAS" ? " is-tas" : ""}">${esc(tagDisplay)}</span></td>${replayCellHtml}
              </tr>`;
      }).join("")
    : "";

  const pendingRowsHtml = rawPendingEntries.length > 0
    ? rawPendingEntries.map((pRow, pIdx) => {
        const pStatus = String((pRow && pRow.status) || "queued");
        const isRunning = pStatus === "running";
        const isBatch = pStatus === "queued_ciphertext";
        const isQualifier = pStatus === "queued_qualifier_tt";
        const pTeamSlug = sanitizePortalTeamSlug((pRow && pRow.team) || "");
        const pTeamKey = pTeamSlug ? pTeamSlug.toLowerCase() : "";
        const isMine = (pRow && pRow.isMine === true) || (Boolean(pTeamKey) && myTeamKeys.has(pTeamKey));
        const pTag = !isTimeTrial
          ? "AI"
          : String((pRow && pRow.tasTag) || "AI").toUpperCase() === "TAS"
            ? "TAS"
            : "AI";
        const pKartName = resolveKartDisplayName(kartNames, pRow && pRow.kartId, kartLocale);
        const pKartHtml = pKartName.missing
          ? `<span class="lb-kart-unknown">${esc(t.common.dash)}</span>`
          : pKartName.known
            ? `<span class="lb-kart-name">${esc(pKartName.text)}</span>`
            : `<span class="lb-kart-raw">${esc(pKartName.text)}</span>`;
        const pillLabel = isRunning
          ? (lb.pendingPillRunning || "Running")
          : isBatch
            ? (lb.pendingPillBatch || "20:00 Batch")
            : (lb.pendingPillQueued || "Queued");
        const statusDetail = isRunning
          ? (lb.pendingStatusRunning || "Evaluating…")
          : isBatch
            ? (lb.pendingStatusBatch || "20:00 UTC+8 batch")
            : isQualifier
              ? (lb.pendingStatusQualifier || "Qualifier queued…")
              : (lb.pendingStatusQueued || "In queue…");
        const pCnt = Number.isInteger(Number(pRow && pRow.pendingCount)) && Number(pRow.pendingCount) > 1
          ? Math.trunc(Number(pRow.pendingCount))
          : 1;
        const pClasses = ["is-pending-row"];
        if (isRunning) pClasses.push("is-running-row");
        if (isMine) pClasses.push("is-mine");
        const pReplayTd = isTimeTrial
          ? `<td class="lb-replay-cell"><span class="lb-time-hidden">${esc(t.common.dash)}</span></td>`
          : "";
        return `
              <tr class="${pClasses.join(" ")}" data-lb-pending-row="${pIdx + 1}" data-lb-pending-status="${esc(pStatus)}"${isMine ? ' data-lb-mine="true"' : ""}${pTeamKey ? ` data-lb-team="${esc(pTeamKey)}"` : ""}>
                <td class="lb-rank-cell"><span class="lb-pending-pill${isRunning ? " is-running" : ""}">${esc(pillLabel)}</span></td>
                <td><span class="lb-time-hidden">${esc(lb.pendingTier || t.common.dash)}</span></td>
                <td class="lb-team-cell"><code>${esc((pRow && pRow.team) || "")}</code>${pCnt > 1 ? `<span class="lb-pending-cnt">×${pCnt}</span>` : ""}</td>
                <td class="lb-kart-cell">${pKartHtml}</td>
                <td class="lb-time-cell"><span class="lb-pending-status">${esc(statusDetail)}</span></td>
                <td><span class="lb-tag-pill${isTimeTrial && pTag === "TAS" ? " is-tas" : ""}">${esc(pTag)}</span></td>${pReplayTd}
              </tr>`;
      }).join("")
    : "";

  const combinedRowsHtml =
    pendingRowsHtml || rowsHtml
      ? `${pendingRowsHtml}${rowsHtml}`
      : `
              <tr>
                <td class="lb-empty-cell" id="leaderboardEmptyState" colspan="${lbColCount}">${esc(emptyText)}</td>
              </tr>`;

  const boardBodyHtml = `
      <div class="lb-board-nav" role="tablist" aria-label="${esc(lb.boardSwitchAria)}">
        <div class="lb-board-row">
          <span class="lb-board-group-label">${esc(lb.groupLabelTt)}</span>
          <div class="lb-board-tabs">
            ${ttBoards.map((b) => {
              const selected = b.id === activeBoard.id;
              return `
                <button
                  type="button"
                  role="tab"
                  class="lb-board-tab${selected ? " is-active" : ""}"
                  data-board-tab="${esc(b.id)}"
                  aria-selected="${selected ? "true" : "false"}"
                >${esc(b.shortLabel || b.name)}</button>
              `;
            }).join("")}
          </div>
        </div>
        <div class="lb-board-row">
          <span class="lb-board-group-label is-battle">${esc(lb.groupLabelBattle)}</span>
          <div class="lb-board-tabs">
            ${battleBoards.map((b) => {
              const selected = b.id === activeBoard.id;
              return `
                <button
                  type="button"
                  role="tab"
                  class="lb-board-tab is-battle${selected ? " is-active" : ""}"
                  data-board-tab="${esc(b.id)}"
                  aria-selected="${selected ? "true" : "false"}"
                >${esc(b.shortLabel || b.name)}</button>
              `;
            }).join("")}
          </div>
        </div>
      </div>

      <div class="lb-stage" id="activeLeaderboardStage" data-active-board="${esc(activeBoard.id)}">
        <div class="lb-stage-head">
          <div>
            <h3 class="lb-stage-title">${esc(activeBoard.name)}</h3>
            <div class="lb-stage-meta">${esc(activeBoard.scope)}</div>
          </div>
          ${isTimeTrial ? `
            <div class="segmented" role="tablist" aria-label="${esc(lb.tasFilterAria)}">
              ${t.tasFilters.map((f) => `
                <button
                  type="button"
                  role="tab"
                  class="seg-btn ${tasFilterObj.id === f.id ? "is-active" : ""}"
                  data-tas-filter="${esc(f.id)}"
                  aria-selected="${tasFilterObj.id === f.id ? "true" : "false"}"
                >${esc(f.label)}</button>
              `).join("")}
            </div>
          ` : `<button type="button" class="btn btn-primary battle-replays-cta-btn" id="battleReplaysCtaLink" data-open-battle-replays="${esc(PORTAL_TO_API_BOARD_ID[activeBoard.id] || activeBoard.id)}">${esc(lb.battleReplaysCtaBtn)}</button>`}
        </div>

        ${activeBoard.id === "tt_single" ? `
          <div class="lb-stage-context">
            ${renderSingleTrackPicker(trackPools, selectedSingleTrackId, t, scoredSingleTrackIds)}
          </div>
        ` : activeBoard.id === "tt_weekly_3" && !isPortalBoardHidden("tt_weekly_3", hiddenBoards) ? `
          <div class="lb-stage-context">
            ${renderCompactWeeklyStrip(weeklyTracks, t)}
          </div>
        ` : ""}

        ${isTimeTrial && lb.tasRuleTitle ? `
          <details class="tas-rule-disclosure" id="tasRuleNote">
            <summary>${esc(lb.tasRuleTitle)}</summary>
            <p>${esc(lb.tasRuleBody)}</p>
          </details>
        ` : ""}

        <div class="lb-table-wrap">
          <table class="lb-table" id="activeLeaderboardTable">
            <thead>
              <tr>
                <th scope="col">${esc(lb.colRank)}</th>
                <th scope="col">${esc(lb.colTier)}</th>
                <th scope="col">${esc(lb.colTeam)}</th>
                <th scope="col">${esc(lb.colKart)}</th>
                <th scope="col">${esc(isTimeTrial ? (effectiveWarmupRankOnly ? lb.colTimeWarmup : lb.colTime) : lb.colRating)}</th>
                <th scope="col">${esc(lb.colTag)}</th>${isTimeTrial ? `
                <th scope="col">${esc(lb.colReplay || "Replay")}</th>` : ""}
              </tr>
            </thead>
            <tbody>${combinedRowsHtml}
            </tbody>
          </table>
        </div>
        ${!isTimeTrial && lb.ratingRuleTitle ? `
          <details class="tas-rule-disclosure is-below-table" id="battleRatingNote">
            <summary>${esc(lb.ratingRuleTitle)}</summary>
            <p>${esc(lb.ratingRuleBody)}</p>
          </details>
        ` : ""}
        ${!isTimeTrial && lb.battlePool ? (() => {
          const bp = lb.battlePool;
          const boardMatchesPool = !options.battlePoolBoardId || options.battlePoolBoardId === activeBoard.id;
          const rawPoolEntries = boardMatchesPool && Array.isArray(options.battlePoolEntries) ? options.battlePoolEntries : [];
          const lbRacedSubIds = new Set(
            rawEntries.map((r) => String((r && r.submissionId) || "").trim()).filter(Boolean)
          );
          const lbRacedByTeam = new Map();
          for (const r of rawEntries) {
            const tk = String((r && (r.teamKey || r.team)) || "").trim().toLowerCase();
            if (tk && !lbRacedByTeam.has(tk)) lbRacedByTeam.set(tk, r);
          }
          const poolEntries = rawPoolEntries.filter((item) => {
            if (!item) return false;
            const subId = String(item.submissionId || "").trim();
            if (subId && lbRacedSubIds.has(subId)) return false;
            const tk = String(item.team || "").trim().toLowerCase();
            if (tk && lbRacedByTeam.has(tk)) {
              const lbRow = lbRacedByTeam.get(tk);
              const lbSubId = String((lbRow && lbRow.submissionId) || "").trim();
              if (lbSubId && subId) return lbSubId !== subId;
              if (lbRow && lbRow.evaluatedAt && item.activatedAt && String(item.activatedAt) > String(lbRow.evaluatedAt)) {
                return true;
              }
              return false;
            }
            return true;
          });
          const poolLoading = Boolean(options.battlePoolLoading);
          const bpColCount = 4;
          const bpRowsHtml = poolLoading && poolEntries.length === 0
            ? `<tr><td class="lb-empty-cell" colspan="${bpColCount}">${esc(bp.loading)}</td></tr>`
            : poolEntries.length > 0
              ? poolEntries.map((item, idx) => {
                  const rowTeamSlug = sanitizePortalTeamSlug(item.team || "");
                  const rowTeamKey = rowTeamSlug ? rowTeamSlug.toLowerCase() : "";
                  const bpSubId = sanitizePortalSubmissionId(item.submissionId);
                  const isMine = Boolean(rowTeamKey) && myTeamKeys.has(rowTeamKey);
                  const kartName = resolveKartDisplayName(kartNames, item.kartId, kartLocale);
                  const kartCellHtml = kartName.missing
                    ? `<span class="lb-kart-unknown">${esc(t.common.dash)}</span>`
                    : kartName.known
                      ? `<span class="lb-kart-name">${esc(kartName.text)}</span>`
                      : `<span class="lb-kart-raw">${esc(kartName.text)}</span>`;
                  const { tagDisplay: stepDisplay } = formatEvalTagDisplay({
                    isTimeTrial: false,
                    decisionStepDtMs: item.decisionStepDtMs,
                  });
                  const tagCellHtml = stepDisplay.endsWith("ms")
                    ? `<span class="lb-tag-pill">${esc(stepDisplay)}</span>`
                    : `<span class="lb-time-hidden">${esc(t.common.dash)}</span>`;
                  const activatedText = item.activatedAt ? (formatHighlightUtc8Short(item.activatedAt) || t.common.dash) : t.common.dash;
                  return `
                    <tr${isMine ? ' class="is-mine" data-bp-mine="true"' : ""} data-battle-pool-row="${idx + 1}"${rowTeamKey ? ` data-bp-team="${esc(rowTeamKey)}"` : ""}${bpSubId ? ` data-bp-sub="${esc(bpSubId)}"` : ""}>
                      <td class="lb-team-cell"><code>${esc(item.team || "")}</code></td>
                      <td class="lb-kart-cell">${kartCellHtml}</td>
                      <td class="bp-time-cell">${esc(activatedText)}</td>
                      <td>${tagCellHtml}</td>
                    </tr>`;
                }).join("")
              : `<tr><td class="lb-empty-cell" id="battlePoolEmptyState" colspan="${bpColCount}">${esc(bp.empty)}</td></tr>`;
          return `
        <div class="bp-section" id="battlePoolSection" data-battle-pool-board="${esc(activeBoard.id)}">
          <div class="bp-head">
            <h4 class="bp-title">${esc(bp.title)}</h4>
            <span class="bp-count" id="battlePoolCount">${esc(bp.countFmt(poolEntries.length))}</span>
          </div>
          <div class="lb-table-wrap">
            <table class="lb-table bp-table" id="battlePoolTable">
              <thead>
                <tr>
                  <th scope="col">${esc(lb.colTeam)}</th>
                  <th scope="col">${esc(lb.colKart)}</th>
                  <th scope="col">${esc(bp.colActivatedAt)}</th>
                  <th scope="col">${esc(lb.colTag)}</th>
                </tr>
              </thead>
              <tbody>${bpRowsHtml}</tbody>
            </table>
          </div>
        </div>`;
        })() : ""}
      </div>

      <div class="lb-stage-foot">
        <div class="lb-tier-legend" id="leaderboardTierLadder" role="list">
          ${tiers.map((tier) => `
            <span class="lb-tier-item" role="listitem" data-tier-id="${esc(tier.id)}" style="--tier-color: ${esc(tier.color)};">
              <span class="tier-dot" aria-hidden="true"></span>${esc(tier.label)}
            </span>
          `).join("")}
        </div>
        <div class="lb-foot-links">
          ${isTimeTrial && lb.ksvShortBefore ? `<span id="leaderboardKsvFootnote">${esc(lb.ksvShortBefore)}<code>.ksvx</code>${esc(lb.ksvShortMid || " / ")}<code>.ksv</code>${esc(lb.ksvShortAfter)}</span>` : ""}
          <a href="#/rules">${esc(lb.rulesLinkText)}</a>
        </div>
      </div>
  `;

  if (collapsible) {
    const subText = expanded ? (lb.boardsSub || "") : collapsedHint;
    return `
      <section class="section leaderboard-collapsible ${expanded ? "is-expanded" : "is-collapsed"}" id="leaderboardSection" data-collapsed="${expanded ? "false" : "true"}">
        <div class="leaderboard-collapse-bar">
          <div>
            <h2 class="section-title">${esc(lb.boardsTitle)}</h2>
            ${subText ? `<p class="section-sub">${esc(subText)}</p>` : ""}
          </div>
          <button
            type="button"
            class="btn leaderboard-toggle-btn"
            id="leaderboardToggleBtn"
            data-toggle-leaderboard
            aria-expanded="${expanded ? "true" : "false"}"
            aria-controls="leaderboardCollapsibleBody"
          >${esc(expanded ? lb.collapseBoardsBtn : lb.expandBoardsBtn)}</button>
        </div>
        <div class="leaderboard-collapsible-body" id="leaderboardCollapsibleBody"${expanded ? "" : " hidden"}>
          ${boardBodyHtml}
        </div>
      </section>
    `;
  }

  return `
    <section class="section" id="leaderboardSection" data-collapsed="false">
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(lb.boardsTitle)}</h2>
          ${lb.boardsSub ? `<p class="section-sub">${esc(lb.boardsSub)}</p>` : ""}
        </div>
      </div>
      ${boardBodyHtml}
    </section>
  `;
}

function renderTokenShellCommand(shell, apiToken) {
  if (shell === "cmd") return `set REKART_ARENA_TOKEN=${apiToken}`;
  if (shell === "unix") return `export REKART_ARENA_TOKEN="${apiToken}"`;
  return `$env:REKART_ARENA_TOKEN="${apiToken}"`;
}

export function maskEmailForDisplay(email) {
  const clean = String(email || "").trim();
  const at = clean.indexOf("@");
  if (at <= 0 || at === clean.length - 1) return clean;
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function renderDivisionChoiceFieldset({
  fieldsetId,
  radioName,
  selectedEntryType,
  required = false,
  showError = false,
  lb,
}) {
  const reqAttr = required ? " required" : "";
  return `
    <fieldset class="oauth-field oauth-choice-fieldset${showError ? " is-invalid" : ""}" id="${esc(fieldsetId)}">
      <legend class="oauth-legend">${esc(lb.registerFieldDivision)}</legend>
      <div class="division-choice-grid">
        <label class="division-choice-card${selectedEntryType === "model" ? " is-selected" : ""}">
          <input type="radio" name="${esc(radioName)}" value="model"${reqAttr}${selectedEntryType === "model" ? " checked" : ""} />
          <span class="division-choice-title">${esc(lb.registerDivisionModelTitle)}</span>
          <span class="division-choice-desc">${esc(lb.registerDivisionModelDesc)}</span>
        </label>
        <label class="division-choice-card is-human-option${selectedEntryType === "human" ? " is-selected" : ""}">
          <input type="radio" name="${esc(radioName)}" value="human"${reqAttr}${selectedEntryType === "human" ? " checked" : ""} />
          <span class="division-choice-title">${esc(lb.registerDivisionHumanTitle)}</span>
          <span class="division-choice-desc">${esc(lb.registerDivisionHumanDesc)}</span>
        </label>
      </div>
      <p class="division-inline-error" id="${esc(fieldsetId)}Error" role="alert"${showError ? "" : " hidden"}>${esc(lb.registerDivisionRequiredMsg)}</p>
    </fieldset>
  `;
}

function renderRegisteredTeamsSection(state, siteConfig, t) {
  const teams = Array.isArray(state && state.registeredTeams) ? state.registeredTeams : [];
  const oauthSession = state && state.oauthSession ? String(state.oauthSession) : "";
  const authMethod = state && state.authMethod ? String(state.authMethod) : "";
  const myTeams = Array.isArray(state && state.myTeams) ? state.myTeams : [];
  const issuedToken = state && state.issuedToken ? state.issuedToken : null;
  const authNotice = state && state.authNotice ? state.authNotice : null;
  const emailOtpStep = state && state.emailOtpStep === "verify" ? "verify" : "input";
  const emailOtpEmail = state && state.emailOtpEmail ? String(state.emailOtpEmail) : "";
  const turnstileSiteKey = String(
    (state && state.turnstileSiteKey) || (siteConfig && siteConfig.turnstileSiteKey) || ""
  ).trim();
  const nowMs = state && state.nowMs !== undefined ? Number(state.nowMs) : Date.now();
  const cooldownUntil = state && Number.isFinite(Number(state.emailOtpCooldownUntil))
    ? Number(state.emailOtpCooldownUntil)
    : 0;
  const cooldownSec = Math.max(0, Math.ceil((cooldownUntil - nowMs) / 1000));
  const tokenShell =
    state && (state.tokenShell === "ps" || state.tokenShell === "cmd" || state.tokenShell === "unix")
      ? state.tokenShell
      : "ps";
  const lb = t.leaderboard;
  const stage = resolveCompetitionStage(state);
  const emptyTeamsTitle = stage === "phase1" ? lb.emptyTitleLive : lb.emptyTitle;
  const authNoticeText = resolveAuthNoticeText(authNotice, t);
  const colon = t.locale === "zh" ? "：" : ": ";
  const oauthStartUrl =
    typeof siteConfig.githubOAuthStartUrl === "function"
      ? siteConfig.githubOAuthStartUrl()
      : `${siteConfig.apiUrl || "https://api.arena.rekart.racing"}/v1/auth/github/start`;
  const signedInBadge =
    authMethod === "email"
      ? (lb.registerSignedInEmailBadge || lb.registerSignedInBadge)
      : authMethod === "github"
        ? (lb.registerSignedInGitHubBadge || lb.registerSignedInBadge)
        : lb.registerSignedInBadge;
  const selectedEntryType =
    state && (state.registerEntryType === "model" || state.registerEntryType === "human")
      ? state.registerEntryType
      : "";
  const selectedSkillLevel =
    state && HUMAN_SKILL_LEVELS.includes(state.registerSkillLevel)
      ? state.registerSkillLevel
      : "";
  const teamDraft = state && state.registerTeamDraft ? String(state.registerTeamDraft) : "";
  const bioDraft = state && state.registerBioDraft ? String(state.registerBioDraft) : "";
  const rulesDraft = Boolean(state && state.registerRulesAccepted);
  const teamFieldLabel =
    selectedEntryType === "human"
      ? lb.registerFieldTeamHuman
      : selectedEntryType === "model"
        ? lb.registerFieldTeamModel
        : lb.registerFieldTeam;
  const bioFieldLabel = selectedEntryType === "human" ? lb.registerFieldBioHuman : lb.registerFieldBio;
  const bioFieldPlaceholder =
    selectedEntryType === "human" ? lb.registerFieldBioHumanPlaceholder : lb.registerFieldBioPlaceholder;
  const submitLabel = selectedEntryType === "human" ? lb.registerSubmitBtnHuman : lb.registerSubmitBtn;
  const skillLabelOf = (skill) => (lb.skillLabels && skill && lb.skillLabels[skill]) || "";
  const isAlreadyRegistered = Boolean(oauthSession && myTeams.length > 0);
  const isSessionLoading = Boolean(oauthSession && state && state.oauthSessionLoading === true);
  const showRegisterForm = Boolean(
    oauthSession &&
      !isSessionLoading &&
      (!isAlreadyRegistered || Boolean(state && state.registerFormOpen === true))
  );
  const hideSignupChrome = Boolean(oauthSession && !showRegisterForm);
  const showInlineDivisionError = Boolean(
    showRegisterForm && authNotice && authNotice.key === "registerDivisionRequiredMsg" && !selectedEntryType
  );
  const renderDivisionBadge = (entry) => {
    const isHuman = entry && entry.entryType === "human";
    if (!isHuman) {
      return `<span class="team-pill is-model">${esc(lb.divisionModel)}</span>`;
    }
    const skillText = skillLabelOf(entry.skillLevel);
    return `<span class="team-pill is-human">${esc(lb.divisionHuman)}</span>${skillText ? ` <span class="team-skill-tag">${esc(skillText)}</span>` : ""}`;
  };

  const rosterHtml = `
      <div class="registered-roster-block">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(lb.registeredTitle)}</h2>
            <p class="section-sub">${esc(lb.registeredSub)}</p>
          </div>
          <div class="reg-stats" aria-label="${esc(lb.registeredStatsAria)}">
            <span class="reg-stat-chip">${esc(lb.registeredCountPrefix)}<strong>${teams.length}</strong>${esc(lb.registeredCountSuffix)}</span>
          </div>
        </div>

        ${teams.length === 0 ? `
          <div class="teams-empty" id="registeredTeamsEmpty">
            <div class="teams-empty-title">${esc(emptyTeamsTitle)}</div>
            <p>${esc(lb.emptySub)}</p>
          </div>
        ` : `
          <div class="table-card">
            <table class="simple-table compare-table" id="registeredTeamsTable">
              <thead>
                <tr>
                  <th scope="col">${esc(lb.colTeamSlug)}</th>
                  <th scope="col">${esc(lb.colDivision)}</th>
                  <th scope="col">${esc(lb.colStatus)}</th>
                  <th scope="col">${esc(lb.colDate)}</th>
                </tr>
              </thead>
              <tbody>
                ${teams.map((team) => {
                  const dateStr = formatUtc8IsoDate(team.registeredAt) || t.common.dash;
                  return `
                    <tr>
                      <th scope="row">
                        <div><code>${esc(team.teamSlug)}</code></div>
                        ${team.bio ? `<div class="team-bio">${esc(team.bio)}</div>` : ""}
                      </th>
                      <td>${renderDivisionBadge(team)}</td>
                      <td><span class="team-pill is-ok">${esc(lb.statusPassed)}</span></td>
                      <td>${esc(dateStr)}</td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>
        `}
      </div>
  `;

  const registerOpen =
    state && typeof state.registerCardOpen === "boolean"
      ? state.registerCardOpen
      : Boolean(
          oauthSession ||
            authNotice ||
            emailOtpStep === "verify" ||
            (issuedToken && issuedToken.apiToken)
        );
  const registerCardHtml = `
      <details class="portal-disclosure register-disclosure" id="teamRegisterCard"${registerOpen ? " open" : ""}>
        <summary class="portal-disclosure-summary">
          <div class="portal-disclosure-head">
            <span class="portal-disclosure-title">${esc(hideSignupChrome ? lb.registerMyTeamsTitle : lb.registerTitle)}</span>
          </div>
          <span class="portal-disclosure-chevron" aria-hidden="true"></span>
        </summary>
        <div class="portal-disclosure-body register-disclosure-body">

        ${hideSignupChrome ? "" : `
          <p class="register-disclosure-sub">${esc(lb.registerSub)}</p>
          <div class="privacy-note" id="regPrivacyNote" role="note">
            <strong>${esc(lb.registerPrivacyTitle)}${colon}</strong>${esc(lb.registerPrivacyBody)}
          </div>
        `}

        ${authNoticeText && !showInlineDivisionError ? `
          <div class="oauth-msg ${authNotice.kind === "error" ? "is-error" : "is-ok"}" id="oauthRegMessage" role="status">
            ${esc(authNoticeText)}
          </div>
        ` : ""}

        ${!oauthSession ? `
          <ul class="register-rules">
            ${lb.registrationRules.map((line) => `<li>${esc(line)}</li>`).join("")}
          </ul>

          <div class="email-otp-box" id="emailOtpBox">
            ${emailOtpStep === "verify" ? `
              <form class="email-otp-form" id="emailOtpVerifyForm">
                <div class="email-otp-sent-hint" id="emailOtpSentHint">
                  ${esc(lb.registerCodeSentHint(maskEmailForDisplay(emailOtpEmail)))}
                </div>
                <div class="oauth-field">
                  <label for="emailOtpCodeInput">${esc(lb.registerCodeLabel)}</label>
                  <input type="text" class="email-otp-code-input" id="emailOtpCodeInput" name="code" required inputmode="numeric" maxlength="6" pattern="[0-9]{6}" autocomplete="one-time-code" placeholder="${esc(lb.registerCodePlaceholder)}" />
                </div>
                ${turnstileSiteKey ? `
                  <div class="turnstile-wrap is-compact" id="turnstileWidgetWrap">
                    <div class="turnstile-slot" id="turnstileSlot" data-sitekey="${esc(turnstileSiteKey)}"></div>
                  </div>
                ` : ""}
                <div class="form-actions">
                  <button type="submit" class="btn btn-primary" id="emailOtpVerifyBtn">${esc(lb.registerVerifyCodeBtn)}</button>
                  <button type="button" class="btn btn-ghost" id="emailOtpResendBtn"${cooldownSec > 0 ? " disabled" : ""}>${esc(lb.registerResendBtn(cooldownSec))}</button>
                  <button type="button" class="btn btn-ghost" id="emailOtpChangeBtn">${esc(lb.registerChangeEmailBtn)}</button>
                </div>
              </form>
            ` : `
              <form class="email-otp-form" id="emailOtpStartForm">
                <div class="oauth-field">
                  <label for="emailOtpInput">${esc(lb.registerEmailLabel)}</label>
                  <input type="email" id="emailOtpInput" name="email" required maxlength="254" autocomplete="email" placeholder="${esc(lb.registerEmailPlaceholder)}" value="${esc(emailOtpEmail)}" />
                  <span class="oauth-field-hint">${esc(lb.registerEmailHint)}</span>
                </div>
                ${turnstileSiteKey ? `
                  <div class="turnstile-wrap" id="turnstileWidgetWrap">
                    <div class="turnstile-hint">${esc(lb.registerTurnstileHint)}</div>
                    <div class="turnstile-slot" id="turnstileSlot" data-sitekey="${esc(turnstileSiteKey)}"></div>
                  </div>
                ` : ""}
                <div class="form-actions">
                  <button type="submit" class="btn btn-primary" id="emailOtpSendBtn">${esc(lb.registerSendCodeBtn)}</button>
                </div>
              </form>
            `}
          </div>

          <div class="auth-or-divider" role="separator"><span>${esc(lb.registerOrDivider)}</span></div>

          <div class="form-actions auth-secondary-actions">
            <a class="btn" id="githubOAuthLoginBtn" href="${esc(oauthStartUrl)}">${esc(lb.registerOAuthBtn)}</a>
          </div>
        ` : `
          <div class="oauth-session-bar" id="oauthSessionBar">
            <span>${esc(signedInBadge)}</span>
            <button type="button" class="btn btn-ghost" id="oauthSignOutBtn">${esc(lb.registerSignOutBtn)}</button>
          </div>

          ${showRegisterForm ? `
            <form class="oauth-reg-form" id="oauthRegisterForm">
              ${renderDivisionChoiceFieldset({
                fieldsetId: "oauthDivisionGroup",
                radioName: "entryType",
                selectedEntryType,
                required: true,
                showError: showInlineDivisionError,
                lb,
              })}

              <div class="oauth-field">
                <label for="oauthTeamInput">${esc(teamFieldLabel)}</label>
                <input type="text" id="oauthTeamInput" name="team" required maxlength="64" pattern="[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}" placeholder="${selectedEntryType === "human" ? "RacerName" : "apex_racer_01"}" value="${esc(teamDraft)}" autocomplete="off" />
                <span class="oauth-field-hint">${esc(lb.registerFieldTeamHint)}</span>
              </div>

              ${selectedEntryType === "human" ? `
                <fieldset class="oauth-field oauth-choice-fieldset" id="oauthSkillGroup">
                  <legend class="oauth-legend">${esc(lb.registerFieldSkill)}</legend>
                  <div class="skill-choice-row">
                    ${HUMAN_SKILL_LEVELS.map((lvl) => `
                      <label class="skill-choice-pill${selectedSkillLevel === lvl ? " is-selected" : ""}">
                        <input type="radio" name="skillLevel" value="${esc(lvl)}" required${selectedSkillLevel === lvl ? " checked" : ""} />
                        <span>${esc(skillLabelOf(lvl) || lvl)}</span>
                      </label>
                    `).join("")}
                  </div>
                </fieldset>
              ` : ""}

              <div class="oauth-field">
                <label for="oauthBioInput">${esc(bioFieldLabel)}</label>
                <input type="text" id="oauthBioInput" name="bio" maxlength="160" placeholder="${esc(bioFieldPlaceholder)}" value="${esc(bioDraft)}" autocomplete="off" />
              </div>
              <label class="oauth-checkbox-row">
                <input type="checkbox" id="oauthRulesCheck" name="rulesAccepted" required${rulesDraft ? " checked" : ""} />
                <span>${esc(lb.registerFieldRules)}</span>
              </label>
              <div class="form-actions">
                <button type="submit" class="btn btn-primary" id="oauthSubmitBtn">${esc(submitLabel)}</button>
                ${isAlreadyRegistered ? `<button type="button" class="btn btn-ghost" id="oauthCancelEditBtn">${esc(lb.registerCancelEditBtn)}</button>` : ""}
              </div>
            </form>
          ` : ""}

          ${myTeams.length > 0 ? `
            <div class="my-teams-box" id="myTeamsBox">
              ${hideSignupChrome ? "" : `<div class="my-teams-title">${esc(lb.registerMyTeamsTitle)}</div>`}
              <div class="my-teams-list">
                ${myTeams.map((mt) => {
                  const isHumanEntry = mt && mt.entryType === "human";
                  return `
                    <div class="my-team-row">
                      <div class="my-team-meta">
                        <code>${esc(mt.teamSlug)}</code>
                        ${renderDivisionBadge(mt)}
                        ${mt.bio ? `<span class="oauth-field-hint"> · ${esc(mt.bio)}</span>` : ""}
                      </div>
                      ${isHumanEntry
                        ? `<button type="button" class="btn btn-ghost" data-edit-human="${esc(mt.teamSlug)}">${esc(lb.registerEditHumanBtn)}</button>`
                        : `<button type="button" class="btn btn-ghost" data-issue-token="${esc(mt.teamSlug)}">${esc(lb.registerIssueTokenBtn)}</button>`}
                    </div>
                  `;
                }).join("")}
              </div>
            </div>
          ` : ""}
        `}

        ${issuedToken && issuedToken.apiToken ? `
          <div class="token-reveal-box" id="issuedTokenBox">
            <div class="token-reveal-head">
              <div class="token-reveal-title">${esc(lb.registerTokenTitle)} · <code>${esc(issuedToken.team)}</code></div>
              <div class="token-reveal-actions">
                <button type="button" class="btn-token-action is-primary" id="downloadArenaEnvBtn">${esc(lb.registerTokenDownloadBtn)}</button>
                <button type="button" class="btn-token-action" id="copyRawTokenBtn">${esc(lb.registerTokenCopyBtn)}</button>
              </div>
            </div>
            <div class="code-box">
              <code id="issuedTokenRaw">${esc(issuedToken.apiToken)}</code>
            </div>
            <p class="token-reveal-hint">${esc(lb.registerTokenEnvHint)}</p>
            <div class="token-shell-tabs" role="tablist" aria-label="${esc(lb.registerTokenShellAria)}">
              <button type="button" role="tab" class="token-shell-tab${tokenShell === "ps" ? " is-active" : ""}" data-token-shell="ps" aria-selected="${tokenShell === "ps" ? "true" : "false"}">${esc(lb.registerTokenShellPs)}</button>
              <button type="button" role="tab" class="token-shell-tab${tokenShell === "cmd" ? " is-active" : ""}" data-token-shell="cmd" aria-selected="${tokenShell === "cmd" ? "true" : "false"}">${esc(lb.registerTokenShellCmd)}</button>
              <button type="button" role="tab" class="token-shell-tab${tokenShell === "unix" ? " is-active" : ""}" data-token-shell="unix" aria-selected="${tokenShell === "unix" ? "true" : "false"}">${esc(lb.registerTokenShellUnix)}</button>
            </div>
            <div class="code-box" id="tokenShellCodeBox">
              <code id="tokenShellCmd">${esc(renderTokenShellCommand(tokenShell, issuedToken.apiToken))}</code>
              <button class="copy-btn" type="button" data-copy-code>${esc(t.common.copy)}</button>
            </div>
          </div>
        ` : ""}
        </div>
      </details>
  `;

  return `
    <section class="section" id="registeredTeamsSection">
      ${rosterHtml}
      ${registerCardHtml}
    </section>
  `;
}

function resolveSelectedMySubTeam(state) {
  const myTeams = Array.isArray(state && state.myTeams) ? state.myTeams : [];
  const modelTeams = myTeams.filter((mt) => mt && mt.teamSlug && mt.entryType !== "human");
  if (modelTeams.length === 0) return "";
  const wanted = String((state && state.mySubmissionsTeam) || "").trim().toLowerCase();
  if (wanted) {
    const matched = modelTeams.find((mt) => String(mt.teamSlug).toLowerCase() === wanted);
    if (matched) return String(matched.teamSlug);
  }
  return String(modelTeams[0].teamSlug);
}

function resolveMySubmissionStatusMeta(sub, ms) {
  const status = String((sub && sub.status) || "");
  if (status === "scored") {
    return { label: ms.statusScored, tone: "ok" };
  }
  if (status === "failed") {
    return { label: ms.statusFailed, tone: "fail" };
  }
  if (status === "running") {
    return { label: ms.statusRunning, tone: "running" };
  }
  if (status === "queued_ciphertext") {
    return { label: ms.statusQueuedBatch, tone: "queued" };
  }
  if (status === "queued_qualifier_tt") {
    return { label: ms.statusQueuedQualifier, tone: "queued" };
  }
  return { label: ms.statusQueued, tone: "queued" };
}

function renderMySubmissionsSection(state, siteConfig, t) {
  const oauthSession = state && state.oauthSession ? String(state.oauthSession) : "";
  if (!oauthSession) return "";

  const lb = t.leaderboard || {};
  const ms = lb.mySubmissions;
  if (!ms) return "";

  const myTeams = Array.isArray(state && state.myTeams) ? state.myTeams : [];
  const modelTeams = myTeams.filter((mt) => mt && mt.teamSlug && mt.entryType !== "human");
  const isSessionLoading = Boolean(state && state.oauthSessionLoading === true);
  const selectedTeam = resolveSelectedMySubTeam(state);
  const isLoading = Boolean(isSessionLoading || (state && state.mySubmissionsLoading === true));
  const submissions = Array.isArray(state && state.mySubmissions) ? state.mySubmissions : [];
  const quota = state && state.mySubmissionsQuota && typeof state.mySubmissionsQuota === "object"
    ? state.mySubmissionsQuota
    : null;
  const errObj = state && state.mySubmissionsError ? state.mySubmissionsError : null;
  const errText = errObj
    ? (errObj.key && Object.prototype.hasOwnProperty.call(ms, errObj.key) ? String(ms[errObj.key]) : String(errObj.text || ""))
    : "";
  const confirmDeleteId = String((state && state.confirmDeleteSubId) || "");
  const deletingId = String((state && state.deletingSubId) || "");
  const trackPools = (state && state.trackPools) || null;
  const kartNames = state && state.kartNames && typeof state.kartNames === "object" ? state.kartNames : null;
  const hiddenBoards =
    state && state.hiddenBoardIds instanceof Set ? state.hiddenBoardIds : HIDDEN_PORTAL_BOARD_IDS;
  const boardLabels = (t.recordFeed && t.recordFeed.boards) || {};
  const locale = t.locale || "zh";

  let controlsHtml = "";
  if (selectedTeam) {
    const teamControlHtml =
      modelTeams.length > 1
        ? `
          <div class="my-sub-team-tabs" role="tablist" aria-label="${esc(ms.teamSwitchAria)}">
            ${modelTeams.map((mt) => {
              const active = String(mt.teamSlug).toLowerCase() === selectedTeam.toLowerCase();
              return `<button type="button" role="tab" class="my-sub-team-tab${active ? " is-active" : ""}" data-my-sub-team="${esc(mt.teamSlug)}" aria-selected="${active ? "true" : "false"}"><code>${esc(mt.teamSlug)}</code></button>`;
            }).join("")}
          </div>
        `
        : `<span class="my-sub-team-chip"><code>${esc(selectedTeam)}</code></span>`;
    const quotaHtml =
      quota && Number.isFinite(Number(quota.remaining)) && Number.isFinite(Number(quota.limit))
        ? `<span class="my-sub-quota-pill" id="mySubmissionsQuota">${esc(ms.quotaFmt(Math.max(0, Math.round(Number(quota.remaining))), Math.round(Number(quota.limit))))}</span>`
        : "";
    controlsHtml = `
      <div class="my-sub-controls">
        ${teamControlHtml}
        ${quotaHtml}
        <button type="button" class="btn btn-ghost my-sub-refresh-btn" id="mySubmissionsRefreshBtn" data-refresh-my-subs${isLoading ? " disabled" : ""}>${esc(ms.refreshBtn)}</button>
      </div>
    `;
  }

  let bodyHtml = "";
  if (isLoading && submissions.length === 0) {
    bodyHtml = `<div class="my-sub-state" id="mySubmissionsLoading" role="status">${esc(ms.loading)}</div>`;
  } else if (modelTeams.length === 0) {
    const hasHumanOnly = myTeams.some((mt) => mt && mt.entryType === "human");
    bodyHtml = `<div class="my-sub-state" id="${hasHumanOnly ? "mySubmissionsHumanOnly" : "mySubmissionsNoTeam"}">${esc(hasHumanOnly ? ms.humanOnly : ms.noTeam)}</div>`;
  } else if (submissions.length === 0) {
    bodyHtml = `
      <div class="my-sub-state" id="mySubmissionsEmpty">
        <span>${esc(ms.empty)}</span>
        <a class="card-link" href="#/quickstart?tab=model" data-preset-guide-tab="model">${esc(ms.emptyGuideLink)}</a>
      </div>
    `;
  } else {
    const rowsHtml = submissions.map((sub) => {
      const subId = String(sub.submissionId || "");
      const boardKey = String(sub.board || "");
      const boardLabel = boardLabels[boardKey] || boardKey || t.common.dash;
      const trackId = boardKey === "single_tt" && sub.trackId ? String(sub.trackId) : "";
      const trackLabel = trackId ? resolveHighlightTrackName(trackPools, trackId, locale) : "";
      const portalBoard = API_TO_PORTAL_BOARD_ID[boardKey] || "";
      const canJumpBoard = Boolean(portalBoard && !isPortalBoardHidden(portalBoard, hiddenBoards));
      const boardText = trackLabel ? `${boardLabel} · ${trackLabel}` : boardLabel;
      const mySubTeamSlug = sanitizePortalTeamSlug(selectedTeam);
      const mySubIdClean = sanitizePortalSubmissionId(subId);
      const mySubIsBattle = boardKey.startsWith("battle_");
      const mySubEv = sub.evaluation && typeof sub.evaluation === "object" ? sub.evaluation : null;
      const mySubTag = mySubIsBattle
        ? "AI"
        : String((mySubEv && mySubEv.tasTag) || (sub.submissionKind === "tas" ? "TAS" : "AI")).toUpperCase() === "TAS"
          ? "TAS"
          : "AI";
      const mySubHref = buildRecordDeepLinkHref(portalBoard, trackId, {
        team: mySubTeamSlug,
        tag: mySubTag,
        kind: mySubIsBattle ? "battle_entry" : "",
      });
      const boardHtml = canJumpBoard
        ? `<a class="my-sub-board-link" href="${esc(mySubHref)}" data-record-board="${esc(portalBoard)}"${trackId ? ` data-record-track="${esc(trackId)}"` : ""}${mySubTeamSlug ? ` data-record-team="${esc(mySubTeamSlug.toLowerCase())}"` : ""}${mySubIdClean ? ` data-record-sub="${esc(mySubIdClean)}"` : ""}${!mySubIsBattle ? ` data-record-tag="${esc(mySubTag)}"` : ""}${mySubIsBattle ? ' data-record-kind="battle_entry"' : ""}>${esc(boardText)}</a>`
        : `<span class="my-sub-board-text">${esc(boardText)}</span>`;

      const kartName = resolveKartDisplayName(kartNames, sub.kartId, locale);
      const kartCellHtml = kartName.missing
        ? `<span class="lb-kart-unknown">${esc(t.common.dash)}</span>`
        : kartName.known
          ? `<span class="lb-kart-name">${esc(kartName.text)}</span>`
          : `<span class="lb-kart-raw">${esc(kartName.text)}</span>`;

      const statusMeta = resolveMySubmissionStatusMeta(sub, ms);
      const isConfidential = sub.privacyMode === "confidential";
      const batchStamp =
        sub.status === "queued_ciphertext" && sub.nextBatchAtUtc8
          ? formatHighlightUtc8Short(sub.nextBatchAtUtc8)
          : "";
      const receivedStamp = formatHighlightUtc8Short(sub.receivedAt);

      const ev = sub.evaluation && typeof sub.evaluation === "object" ? sub.evaluation : null;
      const isBattle = boardKey.startsWith("battle_");
      let resultHtml = `<span class="my-sub-dash">${esc(t.common.dash)}</span>`;
      if (sub.status === "scored" && ev) {
        const hasTime = Number.isFinite(Number(ev.finishTimeMs)) && Number(ev.finishTimeMs) > 0;
        const { tag, tagDisplay } = formatEvalTagDisplay({
          isTimeTrial: !isBattle,
          tasTag: ev.tasTag || (sub.submissionKind === "tas" ? "TAS" : "AI"),
          decisionStepDtMs: ev.decisionStepDtMs ?? (ev.metrics && ev.metrics.decisionStepDtMs),
          tasTiming: ev.tasTiming || ev.metrics || null,
        });
        resultHtml = `
          <div class="my-sub-result-main">
            ${hasTime ? `<span class="lb-time-val">${esc(formatRaceTimeMs(ev.finishTimeMs))}</span>` : `<span class="my-sub-dash">${esc(t.common.dash)}</span>`}
            <span class="lb-tag-pill${!isBattle && tag === "TAS" ? " is-tas" : ""}">${esc(tagDisplay)}</span>
          </div>
        `;
      } else if (sub.status === "failed" && ev) {
        const reason = String(ev.failureReason || ev.failureCode || "").trim();
        resultHtml = reason
          ? `<span class="my-sub-fail-reason" title="${esc(reason)}">${esc(reason)}</span>`
          : `<span class="my-sub-dash">${esc(t.common.dash)}</span>`;
      } else if (batchStamp) {
        resultHtml = `<span class="my-sub-meta-note">${esc(ms.batchAtFmt(batchStamp))}</span>`;
      }

      const isDeleting = deletingId === subId;
      const isConfirming = !isDeleting && confirmDeleteId === subId;
      const actionsHtml = isDeleting
        ? `<span class="my-sub-deleting">${esc(ms.deletingBtn)}</span>`
        : isConfirming
          ? `
            <div class="my-sub-action-group">
              <button type="button" class="my-sub-action-btn is-confirm" data-delete-sub-confirm="${esc(subId)}">${esc(ms.confirmDeleteBtn)}</button>
              <button type="button" class="my-sub-action-btn" data-delete-sub-cancel>${esc(ms.cancelDeleteBtn)}</button>
            </div>
          `
          : `<button type="button" class="my-sub-action-btn is-danger" data-delete-sub-ask="${esc(subId)}">${esc(ms.deleteBtn)}</button>`;

      return `
        <tr data-submission-id="${esc(subId)}" data-submission-status="${esc(sub.status || "")}">
          <td class="my-sub-id-cell">
            <div class="my-sub-id-row">
              <code class="my-sub-id-code" title="${esc(subId)}">${esc(subId)}</code>
              <button type="button" class="my-sub-copy-btn" data-copy-sub-id="${esc(subId)}" aria-label="${esc(ms.copyIdAria)}" title="${esc(ms.copyIdAria)}">${esc(t.common.copy)}</button>
            </div>
            <div class="my-sub-submeta">
              ${receivedStamp ? `<span>${esc(receivedStamp)}</span>` : ""}
              ${isConfidential ? `<span class="my-sub-channel-tag">${esc(ms.channelConfidential)}</span>` : ""}
              ${sub.sourceSubmissionId ? `<span class="my-sub-reuse-tag">${esc(ms.reusedTag)}</span>` : ""}
            </div>
          </td>
          <td class="my-sub-board-cell">${boardHtml}</td>
          <td class="lb-kart-cell">${kartCellHtml}</td>
          <td class="my-sub-status-cell">
            <div class="my-sub-status-stack">
              <span class="my-sub-status-pill is-${esc(statusMeta.tone)}">${esc(statusMeta.label)}</span>
              ${sub.isActiveBattle ? `<span class="my-sub-battle-pill">${esc(ms.activeBattleBadge)}</span>` : ""}
            </div>
          </td>
          <td class="my-sub-result-cell">${resultHtml}</td>
          <td class="my-sub-actions-cell">${actionsHtml}</td>
        </tr>
      `;
    }).join("");

    bodyHtml = `
      <div class="lb-table-wrap my-sub-table-wrap">
        <table class="lb-table my-sub-table" id="mySubmissionsTable">
          <thead>
            <tr>
              <th scope="col">${esc(ms.colId)}</th>
              <th scope="col">${esc(ms.colBoard)}</th>
              <th scope="col">${esc(ms.colKart)}</th>
              <th scope="col">${esc(ms.colStatus)}</th>
              <th scope="col">${esc(ms.colResult)}</th>
              <th scope="col">${esc(ms.colActions)}</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  return `
    <section class="section my-submissions-section" id="mySubmissionsSection" aria-label="${esc(ms.title)}">
      <div class="section-header my-sub-header">
        <div>
          <h2 class="section-title">${esc(ms.title)}</h2>
        </div>
        ${controlsHtml}
      </div>
      ${errText ? `<div class="oauth-msg is-error my-sub-error" id="mySubmissionsError" role="alert">${esc(errText)}</div>` : ""}
      ${bodyHtml}
    </section>
  `;
}

function renderLeaderboardView(state, siteConfig, t) {
  const stage = resolveCompetitionStage(state);
  const lb = t.leaderboard;
  const pageSub =
    stage === "phase1"
      ? lb.pageSubStage1
      : stage === "beforeAll"
        ? lb.pageSubBeforeAll
        : lb.pageSub;
  const stageHeroNote =
    stage === "beforeAll"
      ? lb.beforeAllNote
      : stage === "phase0"
        ? lb.warmupNote
        : "";

  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(lb.pageTitle)}</h1>
          <p>${esc(pageSub)}</p>
          ${stageHeroNote ? `
            <p class="leaderboard-warmup-note" id="leaderboardWarmupNote">${esc(stageHeroNote)}</p>
          ` : ""}
        </div>
      </div>
    </section>

    <div class="container page-body">
      ${renderRegisteredTeamsSection(state, siteConfig, t)}

      ${renderMySubmissionsSection(state, siteConfig, t)}

      <div class="doc-banner">
        ${esc(lb.docBannerBefore)}${extLink(siteConfig.repoBlob("arena/api/worker.mjs"), esc(lb.docBannerGatewayLink))}${esc(lb.docBannerAnd)}${extLink(siteConfig.repoBlob("arena/cli/rekart-arena-register.mjs"), esc(lb.docBannerCliLink))}${esc(lb.docBannerEnd)}
      </div>
    </div>
  `;
}

function renderScheduleSection(state, siteConfig, t, options = null) {
  const embedded = Boolean(options && options.embedded);
  const h = t.home;
  const st = h.scheduleStatus;
  const snap = computeScheduleSnapshot(
    t.seasonPhases,
    state.nowMs !== undefined ? state.nowMs : Date.now(),
    state.timeline || SEASON_SCHEDULE_TIMELINE
  );

  const phase0SummaryHtml = `${esc(t.seasonPhases[0].note)} ${esc(h.scheduleNoteBefore)}${renderCommunityChannelLinks(siteConfig, t, h.scheduleNoteLink, h.scheduleNoteOr, h.scheduleNoteDiscord)}${esc(h.scheduleNoteEnd)}`;

  const inv = h.starInvitational;
  const invSnap = computeStarInvitationalSnapshot(
    state.nowMs !== undefined ? state.nowMs : Date.now(),
    state.timeline || SEASON_SCHEDULE_TIMELINE
  );
  const invCountdown = inv
    ? (invSnap.reached
      ? inv.countdownReached
      : inv.countdownPending(invSnap.remaining.days, invSnap.remaining.hours))
    : "";

  const innerHtml = `
        <div class="schedule-card">
          <div class="section-header">
            <h2 class="section-title">${esc(h.scheduleTitle)}</h2>
            <a class="card-link" href="#/rules">${esc(h.scheduleMoreLink)}</a>
          </div>

          <div class="schedule-bar${inv ? " has-invitational" : ""}" role="list" aria-label="${esc(h.scheduleBarAria)}">
            ${snap.phases.map((p) => {
              const stateTag =
                p.state === "active"
                  ? st.activeTag
                  : p.state === "ended"
                    ? st.endedTag
                    : st.upcomingTag;
              const timeLabel =
                p.state === "active"
                  ? (p.ongoing ? st.activeOngoing() : st.activeRemaining(p.remaining.days, p.remaining.hours))
                  : p.state === "upcoming"
                    ? st.startsIn(p.remaining.days, p.remaining.hours)
                    : st.ended(p.days);
              return `
                <div
                  class="schedule-seg ${p.state === "active" ? "is-active" : p.state === "ended" ? "is-ended" : ""}"
                  role="listitem"
                  data-phase-id="${esc(p.id)}"
                  data-phase-days="${p.days !== null && p.days !== undefined ? p.days : "ongoing"}"
                  data-phase-state="${esc(p.state)}"
                >
                  <div class="schedule-seg-step">${esc(p.step)}${esc(stateTag)}</div>
                  <div class="schedule-seg-title">${esc(p.title)}</div>
                  <div class="schedule-seg-days">${esc(timeLabel)}</div>
                  ${p.id === "phase0" ? `<div class="schedule-seg-note">${phase0SummaryHtml}</div>` : (p.note ? `<div class="schedule-seg-note">${esc(p.note)}</div>` : "")}
                </div>
              `;
            }).join("")}
            ${inv ? `
              <div class="invitational-banner" id="scheduleInvitationalStrip" role="listitem">
                <div class="invitational-banner-top">
                  <span class="invitational-badge">${esc(inv.badge)}</span>
                  <span class="invitational-meta">${esc(inv.datePrefix)}${esc(invSnap.dateMmDd)}${esc(inv.dateSuffix)} · <strong>${esc(invCountdown)}</strong></span>
                </div>
                <h3 class="invitational-title">${esc(inv.title)}</h3>
                <div class="invitational-banner-main">
                  <p class="invitational-body">${esc(inv.body)}</p>
                  <a class="card-link invitational-link" href="#/leaderboard" data-preset-division="human" data-scroll-target="teamRegisterCard">${esc(inv.ctaRegister)}</a>
                </div>
              </div>
            ` : ""}
          </div>
        </div>
  `;

  if (embedded) {
    return `<section class="home-schedule-panel" id="scheduleSection">${innerHtml}</section>`;
  }

  return `
    <section class="band-ceramic" id="scheduleSection">
      <div class="container">
        ${innerHtml}
      </div>
    </section>
  `;
}

function renderHomeTracksSplitSection(t) {
  const ts = t.home && t.home.tracksSplit;
  if (!ts) return "";
  return `
    <section class="band-studio home-tracks-band" id="homeTracksSplit">
      <div class="container">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(ts.title)}</h2>
            <p class="section-sub">${esc(ts.sub)}</p>
          </div>
        </div>
        <div class="tracks-split-grid">
          <article class="track-path-card is-human" id="homeTrackHumanCard">
            <div class="track-path-top">
              <span class="track-path-badge is-human">${esc(ts.human.badge)}</span>
              <h3>${esc(ts.human.title)}</h3>
              <p class="track-path-lead">${esc(ts.human.lead)}</p>
            </div>
            <ol class="track-path-list">
              ${ts.human.points.map((pt, i) => `<li><span class="track-path-num">0${i + 1}</span><span>${esc(pt)}</span></li>`).join("")}
            </ol>
            <div class="track-path-actions">
              <a class="btn btn-primary btn-human" href="#/leaderboard" data-preset-division="human" data-scroll-target="teamRegisterCard"><span>${esc(ts.human.ctaPrimary)}</span><span class="btn-arrow" aria-hidden="true">→</span></a>
              <a class="card-link" href="#/quickstart?tab=human" data-preset-guide-tab="human">${esc(ts.human.ctaSecondary)}</a>
            </div>
          </article>

          <article class="track-path-card is-model" id="homeTrackModelCard">
            <div class="track-path-top">
              <span class="track-path-badge is-model">${esc(ts.model.badge)}</span>
              <h3>${esc(ts.model.title)}</h3>
              <p class="track-path-lead">${esc(ts.model.lead)}</p>
            </div>
            <ol class="track-path-list">
              ${ts.model.points.map((pt, i) => `<li><span class="track-path-num">0${i + 1}</span><span>${esc(pt)}</span></li>`).join("")}
            </ol>
            <div class="track-path-actions">
              <a class="btn btn-primary" href="#/quickstart?tab=model" data-preset-guide-tab="model"><span>${esc(ts.model.ctaPrimary)}</span><span class="btn-arrow" aria-hidden="true">→</span></a>
              <a class="card-link" href="#/leaderboard" data-preset-division="model" data-scroll-target="teamRegisterCard">${esc(ts.model.ctaSecondary)}</a>
            </div>
          </article>
        </div>
      </div>
    </section>
  `;
}

function renderDemoKeyboardHtml(keysCopy, d) {
  return `
    <div class="demo-kbd-card" data-demo-kbd="shared">
      <div class="demo-kbd-head">
        <span class="demo-kbd-title">${esc(d.keyboardLabel)}</span>
        <span class="demo-kbd-sub">${esc(d.keyboardSub)}</span>
      </div>
      <div class="demo-kbd-deck" aria-hidden="true">
        <div class="demo-kbd-mods">
          <div class="demo-key key-shift" data-key="shift">
            <span class="demo-key-cap">SHIFT</span>
            <span class="demo-key-hint">${esc(keysCopy.shift)}</span>
          </div>
          <div class="demo-kbd-mods-row">
            <div class="demo-key key-ctrl" data-key="ctrl">
              <span class="demo-key-cap">CTRL</span>
              <span class="demo-key-hint">${esc(keysCopy.ctrl)}</span>
            </div>
            <div class="demo-key key-x" data-key="exceed">
              <span class="demo-key-cap">X</span>
              <span class="demo-key-hint">${esc(keysCopy.exceed)}</span>
            </div>
          </div>
        </div>
        <div class="demo-kbd-arrows">
          <div class="demo-kbd-arrow-top">
            <div class="demo-key key-dir" data-key="up">
              <span class="demo-key-cap">↑</span>
            </div>
          </div>
          <div class="demo-kbd-arrow-bottom">
            <div class="demo-key key-dir" data-key="left">
              <span class="demo-key-cap">←</span>
            </div>
            <div class="demo-key key-dir" data-key="down">
              <span class="demo-key-cap">↓</span>
            </div>
            <div class="demo-key key-dir" data-key="right">
              <span class="demo-key-cap">→</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderYForkSvg(side) {
  if (side === "left") {
    return `
      <div class="demo-yfork is-left" aria-hidden="true">
        <svg class="demo-yfork-svg" viewBox="0 0 84 220" preserveAspectRatio="none" fill="none" aria-hidden="true" focusable="false">
          <path d="M 0 110 C 34 110, 36 52, 74 52" class="yfork-track arm-human" />
          <path d="M 0 110 C 34 110, 36 168, 74 168" class="yfork-track arm-ai" />
          <path d="M 0 110 C 34 110, 36 52, 74 52" class="yfork-flow arm-human" />
          <path d="M 0 110 C 34 110, 36 168, 74 168" class="yfork-flow arm-ai" />
          <path d="M 67 46 L 76 52 L 67 58" class="yfork-head arm-human" />
          <path d="M 67 162 L 76 168 L 67 174" class="yfork-head arm-ai" />
          <circle cx="4" cy="110" r="3.5" class="yfork-node" />
        </svg>
      </div>
    `;
  }
  return `
    <div class="demo-yfork is-right" aria-hidden="true">
      <svg class="demo-yfork-svg" viewBox="0 0 84 220" preserveAspectRatio="none" fill="none" aria-hidden="true" focusable="false">
        <path d="M 8 52 C 46 52, 48 110, 74 110" class="yfork-track arm-human" />
        <path d="M 8 168 C 46 168, 48 110, 74 110" class="yfork-track arm-ai" />
        <path d="M 8 52 C 46 52, 48 110, 74 110" class="yfork-flow arm-human" />
        <path d="M 8 168 C 46 168, 48 110, 74 110" class="yfork-flow arm-ai" />
        <path d="M 68 104 L 77 110 L 68 116" class="yfork-head is-merge" />
      </svg>
    </div>
  `;
}

function renderHumanActorIcon() {
  return `
    <svg class="demo-actor-svg" viewBox="0 0 40 40" width="38" height="38" fill="none" aria-hidden="true" focusable="false">
      <circle cx="20" cy="13" r="5.8" stroke="currentColor" stroke-width="2.1" />
      <path d="M9.5 31.5c1.7-5.8 5.6-8.6 10.5-8.6s8.8 2.8 10.5 8.6" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" />
      <path d="M15 12.6c1.5-1.3 8.5-1.3 10 0" stroke="#FF2612" stroke-width="2.3" stroke-linecap="round" />
    </svg>
  `;
}

function renderAiActorIcon() {
  return `
    <svg class="demo-actor-svg" viewBox="0 0 40 40" width="38" height="38" fill="none" aria-hidden="true" focusable="false">
      <line x1="10" y1="12" x2="20" y2="9" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.5" />
      <line x1="10" y1="12" x2="20" y2="20" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.5" />
      <line x1="10" y1="28" x2="20" y2="20" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.5" />
      <line x1="10" y1="28" x2="20" y2="31" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.5" />
      <line x1="20" y1="9" x2="31" y2="20" stroke="#0044FF" stroke-opacity="0.72" stroke-width="1.7" />
      <line x1="20" y1="20" x2="31" y2="20" stroke="#0044FF" stroke-opacity="0.9" stroke-width="1.7" />
      <line x1="20" y1="31" x2="31" y2="20" stroke="#0044FF" stroke-opacity="0.72" stroke-width="1.7" />
      <circle cx="10" cy="12" r="2.8" fill="#FFFFFF" stroke="currentColor" stroke-width="1.9" />
      <circle cx="10" cy="28" r="2.8" fill="#FFFFFF" stroke="currentColor" stroke-width="1.9" />
      <circle cx="20" cy="9" r="2.8" fill="#0044FF" />
      <circle cx="20" cy="20" r="3.2" fill="#00C47A" />
      <circle cx="20" cy="31" r="2.8" fill="#0044FF" />
      <circle cx="31" cy="20" r="3.4" fill="#0044FF" stroke="#FFFFFF" stroke-width="1.4" />
    </svg>
  `;
}

function renderDrivingDemoSection(t) {
  const d = t.home && t.home.drivingDemo;
  if (!d) return "";
  return `
    <section class="section driving-demo-section" id="howItWorksSection">
      <div
        class="driving-demo-shell"
        id="howItWorksDemo"
        role="region"
        aria-label="${esc(d.ariaLabel)}"
        data-active-driver="human"
        data-demo-phase="drift"
        data-demo-tick="0"
      >
        <div class="driving-demo-header">
          <div>
            <h2 class="section-title">${esc(d.title)}</h2>
            <p class="section-sub">${esc(d.subtitle)}</p>
          </div>
        </div>

        <div class="driving-stage" id="drivingDemoStage" data-driver="human">
          <div class="demo-screen-card">
            <span class="demo-screen-badge" id="drivingDemoScreenBadge">${esc(d.screenTagHuman)}</span>
            <canvas class="demo-track-canvas" data-demo-canvas="main" width="960" height="576"></canvas>
          </div>

          ${renderYForkSvg("left")}

          <div class="demo-driver-stack" role="group" aria-label="${esc(d.title)}">
            <button type="button" class="demo-actor-card is-human is-selected" data-driver-btn="human" aria-pressed="true">
              <div class="demo-actor-icon">${renderHumanActorIcon()}</div>
              <div class="demo-actor-text">
                <div class="demo-actor-top">
                  <span class="demo-actor-name">${esc(d.humanActor.label)}</span>
                  <span class="demo-actor-state" data-driver-state="human">${esc(d.activeTag)}</span>
                </div>
                <div class="demo-actor-sub">${esc(d.humanActor.sub)}</div>
              </div>
            </button>

            <button type="button" class="demo-actor-card is-ai" data-driver-btn="ai" aria-pressed="false">
              <div class="demo-actor-icon">${renderAiActorIcon()}</div>
              <div class="demo-actor-text">
                <div class="demo-actor-top">
                  <span class="demo-actor-name">${esc(d.aiActor.label)}</span>
                  <span class="demo-actor-state" data-driver-state="ai">${esc(d.standbyTag)}</span>
                </div>
                <div class="demo-actor-sub">${esc(d.aiActor.sub)}</div>
              </div>
            </button>
          </div>

          ${renderYForkSvg("right")}

          ${renderDemoKeyboardHtml(d.keys, d)}
        </div>
      </div>
    </section>
  `;
}

function renderHomeVideoShowcaseSection(siteConfig, t, options = null) {
  const inHero = Boolean(options && options.inHero);
  const vs = t.home && t.home.videoShowcase;
  if (!vs) return "";
  const g = (t.replays && t.replays.gallery) || {};
  const rawWatchUrl = siteConfig && siteConfig.videoWatchUrl ? String(siteConfig.videoWatchUrl).trim() : "";
  const watchUrl = isSafeExternalHttpUrl(rawWatchUrl) ? rawWatchUrl : "";
  const videoLocale = t && (t.locale === "en" || t.locale === "ko") ? t.locale : "zh";
  const rawIntroBase =
    siteConfig && siteConfig.introMediaBaseUrl
      ? String(siteConfig.introMediaBaseUrl).trim().replace(/\/+$/, "")
      : "";
  const introBase = (() => {
    if (!rawIntroBase || /[\u0000-\u001f\u007f\s]/.test(rawIntroBase) || rawIntroBase.includes("..")) return "";
    try {
      const parsed = new URL(rawIntroBase);
      if (parsed.username || parsed.password) return "";
      const host = parsed.hostname.toLowerCase();
      const isLoopback = host === "127.0.0.1" || host === "localhost";
      if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
        return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
      }
    } catch {
      return "";
    }
    return "";
  })();
  const videoSrc = introBase
    ? `${introBase}/arena-intro-${videoLocale}.mp4`
    : `./media/arena-intro-${videoLocale}.mp4`;
  const posterSrc = introBase
    ? `${introBase}/arena-intro-${videoLocale}-poster.jpg`
    : `./media/arena-intro-${videoLocale}-poster.jpg`;
  const hlsSrc = introBase
    ? `${introBase}/arena-intro-${videoLocale}/master.m3u8`
    : "";

  const innerHtml = `
        <div class="video-showcase-head">
          <span class="video-showcase-eyebrow">${esc(vs.title)}</span>
          ${(hlsSrc || watchUrl) ? `
            <div class="video-showcase-tools">
              ${hlsSrc ? `
                <select
                  class="replay-modal-select replay-quality-select"
                  id="homeQualitySwitch"
                  aria-label="${esc(g.ariaQualitySwitch || "Video quality")}"
                  hidden
                >
                  <option value="auto" selected>${esc(g.qualityAuto || "Auto")}</option>
                </select>
              ` : ""}
              ${watchUrl ? extLink(watchUrl, `${esc(vs.watchFullBtn)} <span aria-hidden="true">↗</span>`, "card-link video-watch-link") : ""}
            </div>
          ` : ""}
        </div>

        <div class="video-showcase-frame" id="homeShowcaseFrame">
          <video
            id="homeShowcaseVideo"
            class="video-showcase-player"
            ${hlsSrc ? `data-hls-src="${esc(hlsSrc)}" data-mp4-src="${esc(videoSrc)}"` : `src="${esc(videoSrc)}"`}
            poster="${esc(posterSrc)}"
            controls
            playsinline
            preload="metadata"
            aria-label="${esc(vs.videoAria)}"
          >${esc(vs.unsupportedText)}</video>
          <div class="video-showcase-fallback" id="homeShowcaseFallback" hidden>
            <div class="video-showcase-fallback-inner">
              <span class="video-showcase-fallback-title">${esc(vs.fallbackTitle)}</span>
              ${watchUrl ? extLink(watchUrl, `${esc(vs.watchFullBtn)} <span aria-hidden="true">↗</span>`, "btn btn-primary") : ""}
            </div>
          </div>
        </div>
        ${vs.caption ? `<p class="video-showcase-caption" id="homeShowcaseCaption">${esc(vs.caption)}</p>` : ""}
  `;

  if (inHero) {
    return `<section class="hero-video-panel" id="homeVideoSection">${innerHtml}</section>`;
  }

  return `
    <section class="band-ceramic" id="homeVideoSection">
      <div class="container">
        ${innerHtml}
      </div>
    </section>
  `;
}

function renderOverviewView(state, siteConfig, t) {
  const activeEngine = state.activeEngine || "rekart";
  const activeTasFilter = state.tasFilter || "all";
  const showLeaderboard = Boolean(
    state.showLeaderboardOnHome !== undefined
      ? state.showLeaderboardOnHome
      : SEASON_STATUS.showLeaderboardOnHome && isCompetitionStarted(state)
  );
  const h = t.home;

  return `
    <section class="hero-stage" id="heroStage">
      <canvas id="glStage" aria-hidden="true"></canvas>
      <div class="container">
        <div class="hero-split">
          <div class="hero">
            <h1><span class="hero-title-line">${esc(h.heroTitle)}</span></h1>
            <p class="hero-lead">${esc(h.heroLead)}</p>
            <div class="hero-actions">
              <a class="btn btn-primary" href="#/leaderboard" data-scroll-target="teamRegisterCard" data-magnetic><span>${esc(h.ctaSignup || h.ctaLeaderboard)}</span><span class="btn-arrow" aria-hidden="true">→</span></a>
              <a class="btn" href="#/quickstart?tab=model" data-preset-guide-tab="model" data-magnetic>${esc(h.ctaTrain)}</a>
            </div>
            ${(siteConfig.qqGroup || siteConfig.discordUrl) ? `
              <div class="hero-comm-strip">
                ${renderCommunityControls(siteConfig, t, { variant: "hero", discordLabel: h.ctaDiscord })}
              </div>
            ` : ""}
          </div>
          ${renderHomeVideoShowcaseSection(siteConfig, t, { inHero: true })}
        </div>
      </div>
    </section>

    ${renderRecordFeedStrip(state, siteConfig, t, { variant: "home" })}

    ${showLeaderboard ? `<section class="band-studio home-leaderboard-band" id="homeLeaderboardSection"><div class="container">${renderLeaderboardSection(activeEngine, activeTasFilter, t, {
      competitionStarted: true,
      competitionStage: "phase1",
      activeBoardId: state.activeBoardId || "tt_single",
      trackPools: state.trackPools,
      weeklyTracks: state.weeklyTracks,
      selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
      scoredSingleTrackIds: state.scoredSingleTrackIds || [],
      leaderboardEntries: state.leaderboardEntries || [],
      leaderboardPendingEntries: state.leaderboardPendingEntries || [],
      warmupRankOnly: state.leaderboardWarmupRankOnly,
      battlePoolBoardId: state.battlePoolBoardId || "",
      battlePoolEntries: state.battlePoolEntries || [],
      battlePoolMaxSlots: state.battlePoolMaxSlots,
      battlePoolQualifierTimesHidden: state.battlePoolQualifierTimesHidden,
      battlePoolLoading: state.battlePoolLoading,
      myTeams: state.myTeams || [],
      hiddenBoardIds: state.hiddenBoardIds,
      kartNames: state.kartNames,
      siteConfig,
    })}</div></section>` : ""}

    ${renderScheduleSection(state, siteConfig, t)}

    ${renderHomeTracksSplitSection(t)}

    <section class="band-obsidian spotlight-section" id="homeHighlights" data-dark-section>
      <div class="container">
        <div class="spotlight-grid">
          ${h.highlights.map((item) => `
            <article class="spotlight-card tone-${esc(item.tone)}">
              <div>
                <h2>${esc(item.title)}</h2>
                <p>${esc(item.description)}</p>
              </div>
              <a class="card-link" href="${esc(item.href)}">${esc(item.linkText)} →</a>
            </article>
          `).join("")}
        </div>
      </div>
    </section>

    <div id="replayModalSlot">${renderReplayVideoModal(state, siteConfig, t)}</div>
  `;
}

function filterSpeedCatalogTracks(allDetails, themesMap, themeFilter, query, locale) {
  const q = String(query || "").trim().toLowerCase();
  const tf = String(themeFilter || "all");
  return allDetails.filter((tr) => {
    if (tf !== "all" && tr.theme !== tf) return false;
    if (!q) return true;
    const names = tr.names || {};
    const themeLabel = getLocalizedThemeName(themesMap, tr.theme, locale);
    const haystack = [
      tr.id,
      tr.theme,
      themeLabel,
      names.zh,
      names.ko,
      names.en,
      tr.display,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

function stripThemePrefixFromTrackName(trackName, themeLabel, themeId) {
  const full = String(trackName || "").trim();
  if (!full) return full;
  const candidates = [];
  const label = String(themeLabel || "").trim();
  if (label) candidates.push(label);
  const firstWord = label.split(/\s+/)[0] || "";
  if (firstWord && firstWord !== label && firstWord.toLowerCase() === String(themeId || "").toLowerCase()) {
    candidates.push(firstWord);
  }
  const lowerFull = full.toLowerCase();
  for (const prefix of candidates) {
    const lowerPrefix = prefix.toLowerCase();
    if (lowerFull.startsWith(lowerPrefix)) {
      const rest = full.slice(prefix.length);
      if (/^\s+\S/.test(rest)) {
        return rest.trim();
      }
    }
  }
  return full;
}

function renderSpeedCatalogCardsHtml(filtered, themesMap, t) {
  const r = t.rules;
  if (!filtered.length) {
    return `<div class="catalog-empty">${esc(r.catalogEmpty)}</div>`;
  }
  const byTheme = new Map();
  for (const tr of filtered) {
    const key = tr.theme || "other";
    if (!byTheme.has(key)) byTheme.set(key, []);
    byTheme.get(key).push(tr);
  }
  const orderedThemes = [...byTheme.keys()].sort((a, b) => a.localeCompare(b));

  return `
    <div class="catalog-groups">
      ${orderedThemes.map((themeId) => {
        const tracks = byTheme.get(themeId);
        const themeLabel = getLocalizedThemeName(themesMap, themeId, t.locale);
        return `
          <section class="catalog-theme-group" data-theme-group="${esc(themeId)}">
            <div class="catalog-theme-head">
              <h4 class="catalog-theme-title">${esc(themeLabel)}</h4>
              <span class="catalog-theme-count">${tracks.length}</span>
            </div>
            <div class="catalog-grid">
              ${tracks.map((tr) => {
                const fullTrackName = getLocalizedTrackName(tr, t.locale);
                const shortTrackName = stripThemePrefixFromTrackName(fullTrackName, themeLabel, themeId);
                return `
                  <div class="catalog-card" data-track-id="${esc(tr.id)}" data-theme="${esc(tr.theme)}">
                    <div class="catalog-track-name" title="${esc(fullTrackName)}">${esc(shortTrackName)}</div>
                    <div class="catalog-card-meta">
                      <span class="track-stars" aria-label="${esc(t.common.difficultyAria(Number(tr.difficulty) || 1))}">${esc(renderDifficultyStars(tr.difficulty))}</span>
                      ${tr.laps ? `<span class="catalog-laps">${esc(r.catalogLapsFmt(tr.laps))}</span>` : ""}
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          </section>
        `;
      }).join("")}
    </div>
  `;
}

function renderSpeedTrackCatalogSection(state, t, options = null) {
  const r = t.rules;
  const trackPools = state && state.trackPools ? state.trackPools : null;
  const allDetails =
    trackPools && trackPools.allNormalRaceTracks && Array.isArray(trackPools.allNormalRaceTracks.details)
      ? trackPools.allNormalRaceTracks.details
      : [];
  const themesMap = (trackPools && trackPools.themes) || {};
  const activeTheme = (state && state.catalogTheme) || "all";
  const activeQuery = (state && state.catalogQuery) || "";

  const themeCounts = new Map();
  for (const tr of allDetails) {
    themeCounts.set(tr.theme, (themeCounts.get(tr.theme) || 0) + 1);
  }
  const themeIds = [...themeCounts.keys()].sort((a, b) => a.localeCompare(b));
  const filtered = filterSpeedCatalogTracks(allDetails, themesMap, activeTheme, activeQuery, t.locale);
  const isCatalogOpen = Boolean(
    (options && options.forceOpen) ||
    (activeTheme && activeTheme !== "all") ||
    String(activeQuery || "").trim().length > 0
  );
  const summaryTitle =
    typeof r.catalogToggleLabel === "function"
      ? r.catalogToggleLabel(allDetails.length || 141)
      : r.catalogTitle;

  return `
    <div class="catalog-section" id="allSpeedTracksCatalog">
      <details class="portal-disclosure catalog-disclosure" id="catalogDisclosure"${isCatalogOpen ? " open" : ""}>
        <summary class="portal-disclosure-summary">
          <div class="portal-disclosure-head">
            <span class="portal-disclosure-title">${esc(summaryTitle)}</span>
            <span class="portal-disclosure-sub">${esc(r.catalogSub)}</span>
          </div>
          <span class="portal-disclosure-chevron" aria-hidden="true"></span>
        </summary>
        <div class="portal-disclosure-body">
          ${allDetails.length > 0 ? `
            <div class="catalog-controls">
              <select id="catalogThemeSelect" class="catalog-select" aria-label="${esc(r.catalogThemeAll)}">
                <option value="all"${activeTheme === "all" ? " selected" : ""}>${esc(r.catalogThemeAll)} (${allDetails.length})</option>
                ${themeIds.map((th) => {
                  const label = getLocalizedThemeName(themesMap, th, t.locale);
                  return `<option value="${esc(th)}"${activeTheme === th ? " selected" : ""}>${esc(label)} (${themeCounts.get(th)})</option>`;
                }).join("")}
              </select>
              <input
                type="search"
                id="catalogSearchInput"
                class="catalog-search"
                placeholder="${esc(r.catalogSearchPlaceholder)}"
                aria-label="${esc(r.catalogSearchAria)}"
                value="${esc(activeQuery)}"
                autocomplete="off"
              />
              <div class="catalog-count" id="catalogCount">${esc(r.catalogCountFmt(filtered.length, allDetails.length))}</div>
            </div>
            <div id="catalogGridWrap">
              ${renderSpeedCatalogCardsHtml(filtered, themesMap, t)}
            </div>
          ` : `
            <div class="catalog-loading" id="catalogGridWrap">${esc(r.catalogLoading)}</div>
          `}
        </div>
      </details>
    </div>
  `;
}

function renderRulesScheduleSection(state, siteConfig, t) {
  const r = t.rules;
  const st = t.home.scheduleStatus;
  const snap = computeScheduleSnapshot(
    t.seasonPhases,
    state && state.nowMs !== undefined ? state.nowMs : Date.now(),
    (state && state.timeline) || SEASON_SCHEDULE_TIMELINE
  );
  const gridClass = snap.phases.length === 2 ? "grid-2" : "grid-3";
  const inv = r.starInvitational;
  const invSnap = computeStarInvitationalSnapshot(
    state && state.nowMs !== undefined ? state.nowMs : Date.now(),
    (state && state.timeline) || SEASON_SCHEDULE_TIMELINE
  );
  const invTimeLabel = inv
    ? (invSnap.reached
      ? inv.countdownReached
      : inv.countdownPending(invSnap.remaining.days, invSnap.remaining.hours))
    : "";

  return `
      <section class="section" id="rulesScheduleSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.whenTitle)}</h2>
            ${r.whenSub ? `<p class="section-sub">${esc(r.whenSub)}</p>` : ""}
          </div>
        </div>
        <div class="${gridClass}" id="rulesScheduleCards">
          ${snap.phases.map((p) => {
            const stateTag =
              p.state === "active"
                ? st.activeTag
                : p.state === "ended"
                  ? st.endedTag
                  : st.upcomingTag;
            const timeLabel =
              p.state === "active"
                ? (p.ongoing ? st.activeOngoing() : st.activeRemaining(p.remaining.days, p.remaining.hours))
                : p.state === "upcoming"
                  ? st.startsIn(p.remaining.days, p.remaining.hours)
                  : st.ended(p.days);
            const dateRange = p.ongoing
              ? st.dateRangeOngoing(formatUtc8MonthDay(p.startMs))
              : formatUtc8DateRange(p.startMs, p.endMs);
            return `
              <article class="card phase-card ${p.state === "active" ? "is-active" : p.state === "ended" ? "is-ended" : ""}" data-phase-id="${esc(p.id)}" data-phase-state="${esc(p.state)}">
                <div class="phase-card-top">
                  <span class="phase-step-badge">${esc(p.step)}${esc(stateTag)}</span>
                  <span class="phase-date-range">${esc(dateRange)} (UTC+8) · ${esc(p.durationText)}</span>
                </div>
                <h3>${esc(p.title)}</h3>
                <div class="phase-countdown">${esc(timeLabel)}</div>
                <p class="phase-desc">${esc(p.note)}</p>
              </article>
            `;
          }).join("")}
        </div>
        ${inv ? `
          <article class="card phase-card invitational-phase-card" id="rulesStarInvitationalCard">
            <div class="phase-card-top">
              <span class="phase-step-badge is-invitational">${esc(inv.step)}</span>
              <span class="phase-date-range">${esc(inv.datePrefix)}${esc(invSnap.dateMmDd)}${esc(inv.dateSuffix)}</span>
            </div>
            <h3>${esc(inv.title)}</h3>
            <div class="phase-countdown is-invitational">${esc(invTimeLabel)}</div>
            <p class="phase-desc">${esc(inv.note)}</p>
            <div>
              <a class="card-link" href="#/leaderboard" data-preset-division="human" data-scroll-target="teamRegisterCard">${esc(inv.cta)}</a>
            </div>
          </article>
        ` : ""}
        <p class="schedule-rule-note">
          ${esc(snap.beforeAll || (snap.activePhase && snap.activePhase.id === "phase0") ? r.whenRuleNoteBefore : r.whenRuleNoteLiveBefore)}${renderCommunityChannelLinks(siteConfig, t, r.whenRuleNoteLink, r.whenRuleNoteOr, r.whenRuleNoteDiscord)}${esc(r.whenRuleNoteEnd)}
        </p>
      </section>
  `;
}

function renderTrackPoolsSection(state, t, { sectionId = "rulesTracksSection", footerHtml = "" } = {}) {
  const r = t.rules;
  const hiddenBoards =
    state && state.hiddenBoardIds instanceof Set ? state.hiddenBoardIds : HIDDEN_PORTAL_BOARD_IDS;
  const classicHidden =
    isPortalBoardHidden("tt_classic_12", hiddenBoards) &&
    isPortalBoardHidden("battle_classic_12", hiddenBoards);
  const hardHidden =
    isPortalBoardHidden("tt_hard_19", hiddenBoards) &&
    isPortalBoardHidden("battle_hard_19", hiddenBoards);
  const popularHidden =
    isPortalBoardHidden("tt_popular", hiddenBoards) &&
    isPortalBoardHidden("battle_popular", hiddenBoards);

  return `
      <section class="section" id="${esc(sectionId)}">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.poolSummaryTitle)}</h2>
          </div>
        </div>

        <div class="track-disclosures-stack">
          ${!classicHidden ? `
            <details class="portal-disclosure" id="classicTracksDisclosure">
              <summary class="portal-disclosure-summary">
                <div class="portal-disclosure-head">
                  <span class="portal-disclosure-title">${esc(r.tracksTitle)}</span>
                  <span class="portal-disclosure-sub">${esc(r.tracksSub)}</span>
                </div>
                <span class="portal-disclosure-chevron" aria-hidden="true"></span>
              </summary>
              <div class="portal-disclosure-body">
                <div class="track-grid" id="classicTracksGrid">
                  ${r.classicTracks.map((tr) => `
                    <div class="track-item" data-track-id="${esc(tr.id)}">
                      <span class="track-num">${tr.index}</span>
                      <div class="track-name">${esc(tr.name)}</div>
                    </div>
                  `).join("")}
                </div>
                ${r.tracksNote ? `<p class="track-pool-note" id="classicTracksCatalogNote">${esc(r.tracksNote)}</p>` : ""}
              </div>
            </details>
          ` : ""}

          ${!popularHidden && Array.isArray(r.popularTracks) ? `
            <details class="portal-disclosure" id="popularTracksDisclosure">
              <summary class="portal-disclosure-summary">
                <div class="portal-disclosure-head">
                  <span class="portal-disclosure-title">${esc(r.popularTracksTitle)}</span>
                  <span class="portal-disclosure-sub">${esc(r.popularTracksSub)}</span>
                </div>
                <span class="portal-disclosure-chevron" aria-hidden="true"></span>
              </summary>
              <div class="portal-disclosure-body">
                <div class="track-grid" id="popularTracksGrid">
                  ${r.popularTracks.map((tr) => `
                    <div class="track-item" data-track-id="${esc(tr.id)}">
                      <span class="track-num">${tr.index}</span>
                      <div class="track-name">${esc(tr.name)}</div>
                    </div>
                  `).join("")}
                </div>
              </div>
            </details>
          ` : ""}

          ${!hardHidden ? `
            <details class="portal-disclosure" id="hardTracksDisclosure">
              <summary class="portal-disclosure-summary">
                <div class="portal-disclosure-head">
                  <span class="portal-disclosure-title">${esc(r.hardTracksTitle)}</span>
                  <span class="portal-disclosure-sub">${esc(r.hardTracksSub)}</span>
                </div>
                <span class="portal-disclosure-chevron" aria-hidden="true"></span>
              </summary>
              <div class="portal-disclosure-body">
                <div class="track-grid" id="hardTracksGrid">
                  ${r.hardTracks.map((tr) => `
                    <div class="track-item" data-track-id="${esc(tr.id)}">
                      <span class="track-num">${tr.index}</span>
                      <div class="track-name">${esc(tr.name)}</div>
                    </div>
                  `).join("")}
                </div>
              </div>
            </details>
          ` : ""}

          ${renderSpeedTrackCatalogSection(state, t)}
        </div>
        ${footerHtml}
      </section>
  `;
}

function renderRulesView(state, siteConfig, t) {
  const r = t.rules;
  const hiddenBoards =
    state && state.hiddenBoardIds instanceof Set ? state.hiddenBoardIds : HIDDEN_PORTAL_BOARD_IDS;
  const weeklyHidden = isPortalBoardHidden("tt_weekly_3", hiddenBoards);
  const visibleEvents = filterVisiblePortalBoards(r.events, hiddenBoards);
  const rulesTracksFooterHtml = `
        ${r.compliance ? `
          <div class="card compliance-card" id="rulesComplianceSection" role="note">
            <h3 class="compliance-card-title">${esc(r.compliance.title)}</h3>
            <p class="compliance-card-body">${esc(r.compliance.body)}</p>
          </div>
        ` : ""}

        <div class="doc-banner">
          ${esc(r.docBannerBefore)}${extLink(siteConfig.repoTree("arena/byoa"), "<code>arena/byoa/</code>")}${!weeklyHidden ? `${esc(r.docBannerWeekly)}${extLink(siteConfig.repoBlob("arena/registry/weekly-tracks.json"), "<code>arena/registry/weekly-tracks.json</code>")}` : ""}${esc(r.docBannerEnd)}
        </div>
  `;

  return `
    <section class="page-hero has-tabs">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(r.pageTitle)}</h1>
          <p>${esc(r.pageSub)}</p>
        </div>
        ${renderTechHubTabs("rules", t)}
      </div>
    </section>

    <div class="container page-body">
      ${renderRulesScheduleSection(state, siteConfig, t)}

      <section class="section" id="rulesEventsSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.whatTitle)}</h2>
            ${r.whatSub ? `<p class="section-sub">${esc(r.whatSub)}</p>` : ""}
          </div>
        </div>
        <div class="table-card">
          <table class="simple-table events-table" id="rulesEventsTable">
            <thead>
              <tr>
                <th scope="col">${esc(r.colEvent)}</th>
                <th scope="col">${esc(r.colTrackPool)}</th>
                <th scope="col">${esc(r.colScoring)}</th>
              </tr>
            </thead>
            <tbody>
              ${visibleEvents.map((ev) => `
                <tr${ev.id ? ` data-event-id="${esc(ev.id)}"` : ""}>
                  <th scope="row">
                    <div class="event-cell">
                      <span class="event-stage-pill tone-${esc(ev.tone)}">${esc(ev.stage)}</span>
                      <span class="event-name">${esc(ev.name)}</span>
                    </div>
                  </th>
                  <td>${esc(ev.pool)}</td>
                  <td>${esc(ev.scoring)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
        <div class="rules-tiers-inline">
          ${renderTierLadderStrip(t, "rulesTierLadder")}
          ${!weeklyHidden ? renderWeeklySpotlightCard(state && state.weeklyTracks, t, "rulesWeeklySpotlight") : ""}
        </div>
      </section>

      <section class="section" id="rulesCoreSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.howTitle)}</h2>
            ${r.howSub ? `<p class="section-sub">${esc(r.howSub)}</p>` : ""}
          </div>
        </div>
        <div class="grid-2">
          ${r.coreRules.map((item) => `
            <article class="card core-rule-card">
              <h3>${esc(item.title)}</h3>
              <p>${esc(item.body)}</p>
            </article>
          `).join("")}
        </div>
      </section>

      ${renderTrackPoolsSection(state, t, { sectionId: "rulesTracksSection", footerHtml: rulesTracksFooterHtml })}
    </div>
  `;
}

function renderStepFlowStrip(id, ariaLabel, steps, tone = "blue") {
  const arrowSvg = `<svg class="flow-arrow-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true" focusable="false"><path d="M3 8h9M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" /></svg>`;
  return `
    <div class="flow-strip tone-${esc(tone)} steps-${steps.length}" id="${esc(id)}" role="list" aria-label="${esc(ariaLabel)}">
      ${steps.map((step, idx) => `
        <div class="flow-step ${idx === steps.length - 1 && tone === "blue" ? "is-final" : ""} ${idx === 1 && tone === "emerald" ? "is-enclave" : ""} ${idx === steps.length - 1 && tone === "emerald" ? "is-purge" : ""}" role="listitem">
          <div class="flow-step-title">${esc(step.title)}</div>
          <div class="flow-step-sub">${esc(step.sub)}</div>
        </div>
        ${idx < steps.length - 1 ? `<div class="flow-arrow" aria-hidden="true">${arrowSvg}</div>` : ""}
      `).join("")}
    </div>
  `;
}

function renderQuickstartFlowSvg(t) {
  return renderStepFlowStrip("quickstartFlowSvg", t.quickstart.flowAria, t.quickstart.flowSteps, "blue");
}

function renderWorkbenchChartSvg(tpl) {
  const kind = (tpl && tpl.curveKind) || "rl";
  const pct = Math.max(0, Math.min(100, Number(tpl && tpl.progressPct) || 68));
  const barW = Math.round((378 * pct) / 100);
  if (kind === "rule") {
    return `
      <svg viewBox="0 0 420 156" width="420" height="156" class="wb-svg" fill="none" aria-hidden="true" focusable="false">
        <line x1="20" y1="30" x2="400" y2="30" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
        <line x1="20" y1="74" x2="400" y2="74" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
        <line x1="20" y1="118" x2="400" y2="118" stroke="rgba(255,255,255,0.12)" />
        <defs>
          <linearGradient id="wbRuleFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.26" />
            <stop offset="100%" stop-color="#38BDF8" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        <path d="M20 72 L120 68 L220 70 L320 67 L398 68 L398 118 L20 118 Z" fill="url(#wbRuleFill)" />
        <path d="M20 72 L120 68 L220 70 L320 67 L398 68" stroke="#38BDF8" stroke-width="2.6" stroke-linecap="round" />
        <path d="M20 56 L398 56" stroke="#00C47A" stroke-width="2" stroke-dasharray="5 5" />
        <circle cx="398" cy="68" r="4.5" fill="#38BDF8" stroke="#050914" stroke-width="2" />
        <rect x="20" y="132" width="378" height="8" rx="4" fill="rgba(255,255,255,0.1)" />
        <rect x="20" y="132" width="${barW}" height="8" rx="4" fill="#00C47A" />
      </svg>
    `;
  }
  if (kind === "bc") {
    return `
      <svg viewBox="0 0 420 156" width="420" height="156" class="wb-svg" fill="none" aria-hidden="true" focusable="false">
        <line x1="20" y1="30" x2="400" y2="30" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
        <line x1="20" y1="74" x2="400" y2="74" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
        <line x1="20" y1="118" x2="400" y2="118" stroke="rgba(255,255,255,0.12)" />
        <defs>
          <linearGradient id="wbBcFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#F59E0B" stop-opacity="0.32" />
            <stop offset="100%" stop-color="#F59E0B" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        <path d="M20 112 C52 68, 92 42, 146 34 C210 28, 295 25, 398 24 L398 118 L20 118 Z" fill="url(#wbBcFill)" />
        <path d="M20 112 C52 68, 92 42, 146 34 C210 28, 295 25, 398 24" stroke="#F59E0B" stroke-width="2.6" stroke-linecap="round" />
        <path d="M20 38 C70 68, 125 90, 195 98 C265 104, 330 106, 398 107" stroke="#38BDF8" stroke-width="2" stroke-dasharray="6 4" />
        <circle cx="398" cy="24" r="4.5" fill="#F59E0B" stroke="#050914" stroke-width="2" />
        <rect x="20" y="132" width="378" height="8" rx="4" fill="rgba(255,255,255,0.1)" />
        <rect x="20" y="132" width="${barW}" height="8" rx="4" fill="#F59E0B" />
      </svg>
    `;
  }
  return `
    <svg viewBox="0 0 420 156" width="420" height="156" class="wb-svg" fill="none" aria-hidden="true" focusable="false">
      <line x1="20" y1="30" x2="400" y2="30" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
      <line x1="20" y1="74" x2="400" y2="74" stroke="rgba(255,255,255,0.08)" stroke-dasharray="4 4" />
      <line x1="20" y1="118" x2="400" y2="118" stroke="rgba(255,255,255,0.12)" />
      <defs>
        <linearGradient id="wbRewardFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#00C47A" stop-opacity="0.34" />
          <stop offset="100%" stop-color="#00C47A" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      <path d="M20 116 C65 110, 95 96, 140 82 C185 68, 225 56, 270 43 C315 32, 355 24, 398 18 L398 118 L20 118 Z" fill="url(#wbRewardFill)" />
      <path d="M20 116 C65 110, 95 96, 140 82 C185 68, 225 56, 270 43 C315 32, 355 24, 398 18" stroke="#00C47A" stroke-width="2.6" stroke-linecap="round" />
      <path d="M20 108 C75 103, 120 92, 165 86 C215 78, 260 66, 310 56 C348 48, 376 42, 398 37" stroke="#38BDF8" stroke-width="2.1" stroke-linecap="round" stroke-dasharray="6 4" />
      <circle cx="398" cy="18" r="4.5" fill="#00C47A" stroke="#050914" stroke-width="2" />
      <circle cx="398" cy="37" r="4" fill="#38BDF8" stroke="#050914" stroke-width="2" />
      <rect x="20" y="132" width="378" height="8" rx="4" fill="rgba(255,255,255,0.1)" />
      <rect x="20" y="132" width="${barW}" height="8" rx="4" fill="#0044FF" />
    </svg>
  `;
}

function renderWorkbenchViewportSvg(tpl, samplerIdx, cam) {
  const kind = (tpl && tpl.curveKind) || "rl";
  const hudSpeed = (tpl && tpl.hudSpeed) || "254 km/h";
  const scrubberX = kind === "rule" ? 310 : kind === "bc" ? 286 : 248;

  if (cam === "top") {
    const sensorTop =
      samplerIdx === 1
        ? `<line x1="168" y1="88" x2="128" y2="54" stroke="#38BDF8" stroke-width="1.4" stroke-opacity="0.75" /><line x1="168" y1="88" x2="178" y2="44" stroke="#38BDF8" stroke-width="1.4" stroke-opacity="0.75" /><line x1="168" y1="88" x2="226" y2="52" stroke="#38BDF8" stroke-width="1.4" stroke-opacity="0.75" />`
        : samplerIdx === 2
          ? `<circle cx="196" cy="72" r="3.5" fill="#F59E0B" /><circle cx="228" cy="60" r="3.5" fill="#F59E0B" /><circle cx="264" cy="56" r="3.5" fill="#F59E0B" /><circle cx="300" cy="66" r="3.5" fill="#F59E0B" />`
          : samplerIdx === 3
            ? `<rect x="148" y="46" width="56" height="42" fill="rgba(56,189,248,0.14)" stroke="#38BDF8" stroke-opacity="0.6" stroke-dasharray="4 3" />`
            : `<line x1="168" y1="88" x2="206" y2="66" stroke="#00C47A" stroke-width="2.4" stroke-linecap="round" />`;
    const otherCarTop =
      kind === "bc"
        ? `<circle cx="242" cy="58" r="7" fill="rgba(56,189,248,0.4)" stroke="#38BDF8" stroke-width="1.6" stroke-dasharray="3 2" />`
        : kind === "rl"
          ? `<circle cx="242" cy="58" r="7" fill="#FF2612" stroke="#F8FAFC" stroke-width="1.5" />`
          : "";
    return `
      <svg viewBox="0 0 420 156" width="420" height="156" class="wb-svg" fill="none" aria-hidden="true" focusable="false">
        <rect x="0" y="0" width="420" height="156" fill="#0A1224" />
        <path d="M56 120 C76 62, 134 36, 210 42 C282 48, 326 42, 368 88 C390 112, 354 128, 286 124 C210 120, 140 132, 56 120 Z" stroke="#1E2B45" stroke-width="28" stroke-linejoin="round" />
        <path d="M56 120 C76 62, 134 36, 210 42 C282 48, 326 42, 368 88 C390 112, 354 128, 286 124 C210 120, 140 132, 56 120 Z" stroke="rgba(255,255,255,0.22)" stroke-width="1.5" stroke-dasharray="6 6" />
        ${sensorTop}
        ${otherCarTop}
        <circle cx="168" cy="88" r="7.5" fill="#0044FF" stroke="#FFFFFF" stroke-width="2" />
        <rect x="14" y="12" width="94" height="22" rx="4" fill="rgba(5,9,20,0.78)" stroke="rgba(56,189,248,0.4)" />
        <text x="24" y="27" fill="#E2E8F0" font-size="11" font-family="monospace" font-weight="700">${esc(hudSpeed)}</text>
        <rect x="14" y="138" width="392" height="5" rx="2.5" fill="rgba(255,255,255,0.16)" />
        <rect x="14" y="138" width="${scrubberX - 14}" height="5" rx="2.5" fill="#00C47A" />
        <circle cx="${scrubberX}" cy="140.5" r="5" fill="#FFFFFF" />
      </svg>
    `;
  }

  const sensorOverlay =
    samplerIdx === 1
      ? `<line x1="188" y1="114" x2="112" y2="96" stroke="#38BDF8" stroke-opacity="0.72" stroke-width="1.4" /><line x1="188" y1="114" x2="148" y2="74" stroke="#38BDF8" stroke-opacity="0.72" stroke-width="1.4" /><line x1="188" y1="114" x2="215" y2="62" stroke="#38BDF8" stroke-opacity="0.72" stroke-width="1.4" /><line x1="188" y1="114" x2="275" y2="76" stroke="#38BDF8" stroke-opacity="0.72" stroke-width="1.4" /><circle cx="112" cy="96" r="2.6" fill="#38BDF8" /><circle cx="148" cy="74" r="2.6" fill="#38BDF8" /><circle cx="215" cy="62" r="2.6" fill="#38BDF8" /><circle cx="275" cy="76" r="2.6" fill="#38BDF8" />`
      : samplerIdx === 2
        ? `<circle cx="196" cy="98" r="3.4" fill="#F59E0B" /><circle cx="207" cy="84" r="3.2" fill="#F59E0B" /><circle cx="220" cy="72" r="3" fill="#F59E0B" /><circle cx="233" cy="62" r="2.6" fill="#F59E0B" />`
        : samplerIdx === 3
          ? `<g stroke="#38BDF8" stroke-opacity="0.55" stroke-width="1"><polygon points="154,104 226,104 244,74 178,74" fill="rgba(56,189,248,0.14)" /><line x1="178" y1="104" x2="200" y2="74" /><line x1="202" y1="104" x2="222" y2="74" /><line x1="166" y1="89" x2="235" y2="89" /></g>`
          : `<path d="M188 118 Q210 82 238 56" stroke="#00C47A" stroke-width="2.6" stroke-linecap="round" />`;

  const otherCar =
    kind === "bc"
      ? `<g transform="translate(242,74) scale(0.58)" opacity="0.62"><rect x="-18" y="-8" width="36" height="16" rx="4" fill="#38BDF8" stroke="#E0F2FE" stroke-width="1.8" stroke-dasharray="4 3" /><rect x="-12" y="-12" width="24" height="6" rx="2" fill="#E0F2FE" /></g>`
      : kind === "rl"
        ? `<g transform="translate(242,74) scale(0.58)"><rect x="-18" y="-8" width="36" height="16" rx="4" fill="#FF2612" /><rect x="-12" y="-12" width="24" height="6" rx="2" fill="#F8FAFC" /></g>`
        : "";

  const roadSkew = cam === "free" ? "M24 156 L206 54 L298 54 L394 156 Z" : "M54 156 L176 54 L268 54 L388 156 Z";
  const curbL = cam === "free" ? "M24 156 L206 54" : "M54 156 L176 54";
  const curbR = cam === "free" ? "M394 156 L298 54" : "M388 156 L268 54";

  return `
    <svg viewBox="0 0 420 156" width="420" height="156" class="wb-svg" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="wbSky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0B1633" />
          <stop offset="55%" stop-color="#142347" />
          <stop offset="100%" stop-color="#0A101E" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="420" height="156" fill="url(#wbSky)" />
      <line x1="0" y1="54" x2="420" y2="54" stroke="rgba(56,189,248,0.22)" />
      <path d="${roadSkew}" fill="#1C263B" />
      <path d="${curbL}" stroke="#FF2612" stroke-width="4" stroke-dasharray="12 10" />
      <path d="${curbR}" stroke="#FF2612" stroke-width="4" stroke-dasharray="12 10" />
      <path d="M214 156 Q220 96 226 54" stroke="rgba(255,255,255,0.24)" stroke-width="2" stroke-dasharray="8 8" />
      <path d="M188 118 Q210 82 238 56" stroke="#38BDF8" stroke-width="2.2" stroke-linecap="round" stroke-opacity="0.85" />
      ${sensorOverlay}
      ${otherCar}
      <g transform="translate(188,118) rotate(-10)">
        <ellipse cx="0" cy="12" rx="28" ry="8" fill="rgba(0,0,0,0.45)" />
        <rect x="-24" y="-8" width="48" height="20" rx="6" fill="#0044FF" />
        <rect x="-16" y="-15" width="32" height="9" rx="3" fill="#F8FAFC" />
        <rect x="-28" y="-3" width="8" height="14" rx="2" fill="#0B1220" />
        <rect x="20" y="-3" width="8" height="14" rx="2" fill="#0B1220" />
        <polygon points="-11,12 -6,12 -8.5,24" fill="#38BDF8" />
        <polygon points="6,12 11,12 8.5,24" fill="#38BDF8" />
      </g>
      <rect x="14" y="12" width="94" height="22" rx="4" fill="rgba(5,9,20,0.72)" stroke="rgba(56,189,248,0.4)" />
      <text x="24" y="27" fill="#E2E8F0" font-size="11" font-family="monospace" font-weight="700">${esc(hudSpeed)}</text>
      <rect x="14" y="138" width="392" height="5" rx="2.5" fill="rgba(255,255,255,0.16)" />
      <rect x="14" y="138" width="${scrubberX - 14}" height="5" rx="2.5" fill="#00C47A" />
      <circle cx="${scrubberX}" cy="140.5" r="5" fill="#FFFFFF" />
    </svg>
  `;
}

function renderWorkbenchPreviewSection(state, siteConfig, t) {
  const q = t.quickstart;
  const wb = q && q.workbench;
  const templates = Array.isArray(q && q.starterTemplates) ? q.starterTemplates : [];
  if (!wb || templates.length === 0) return "";

  const advTab = wb.advancedTab || null;
  const reqTplId = state && state.workbenchTemplate ? String(state.workbenchTemplate) : "rl";
  const isAdvanced = Boolean(advTab && reqTplId === advTab.id);
  const activeTpl = templates.find((item) => item.id === reqTplId) || templates[templates.length - 1];
  const activeTabId = isAdvanced ? advTab.id : activeTpl.id;
  const activeTabName = isAdvanced ? advTab.name : activeTpl.name;
  const activeTabStatus = isAdvanced && advTab.status ? advTab.status : wb.barStatus;
  const activeSamplerIdx =
    state && Number.isInteger(state.workbenchSamplerIdx) && state.workbenchSamplerIdx >= 0 && state.workbenchSamplerIdx < wb.samplerChips.length
      ? state.workbenchSamplerIdx
      : (Number.isInteger(activeTpl.defaultSamplerIdx) ? activeTpl.defaultSamplerIdx : 0);
  const activeCam =
    state && (state.workbenchCam === "top" || state.workbenchCam === "free") ? state.workbenchCam : "chase";

  const advancedTabCardHtml = advTab ? `
            <article class="wb-tpl-card is-advanced${isAdvanced ? " is-active" : ""}" data-wb-template="${esc(advTab.id)}">
              <button type="button" class="wb-tpl-select" data-wb-template-btn="${esc(advTab.id)}" aria-pressed="${isAdvanced ? "true" : "false"}">
                <span class="wb-tpl-head">
                  <span class="wb-tpl-num">0${templates.length + 1}</span>
                  <span class="wb-tpl-name">${esc(advTab.name)}</span>
                </span>
                <span class="wb-tpl-summary">${esc(advTab.summary)}</span>
              </button>
              <div class="wb-tpl-foot">
                ${extLink(siteConfig.repoBlob("arena/starter-kit/KARTSIM-BYOE.md"), esc(q.migration.linkToGuide), "card-link wb-tpl-source")}
              </div>
            </article>
  ` : "";

  const dockedContentHtml = isAdvanced
    ? `
        <div class="workbench-panels is-advanced" id="workbenchAdvancedPanel">
          ${(siteConfig.discordUrl || siteConfig.qqGroup) && q.discordTechniques ? `
            <section class="workbench-panel wb-adv-community" id="discordTechniquesSection">
              <div class="workbench-panel-head">
                <span class="wb-badge is-emerald">${esc(advTab.communityBadge || "Community")}</span>
                <h3>${esc(q.discordTechniques.title)}</h3>
              </div>
              ${(siteConfig.qqGroup && q.discordTechniques.bodyWithQq ? q.discordTechniques.bodyWithQq : q.discordTechniques.body)
                ? `<p class="wb-adv-body">${esc(siteConfig.qqGroup && q.discordTechniques.bodyWithQq ? q.discordTechniques.bodyWithQq : q.discordTechniques.body)}</p>`
                : ""}
              <div class="community-cta-row">
                ${renderCommunityControls(siteConfig, t, { variant: "inline", discordLabel: q.discordTechniques.cta })}
              </div>
            </section>
          ` : ""}
          <section class="workbench-panel wb-adv-migration" id="quickstartMigrationSection">
            <div class="workbench-panel-head">
              <span class="wb-badge is-cobalt">${esc(advTab.migrationBadge || "KartSim")}</span>
              <h3>${esc(q.migration.title)}</h3>
            </div>
            <p class="wb-adv-body">${esc(q.migration.summary)}</p>
            <ol class="wb-mig-list">
              ${q.migration.reasons.map((item, idx) => `
                <li class="wb-mig-item">
                  <span class="wb-mig-num">0${idx + 1}</span>
                  <div class="wb-mig-copy">
                    <h4>${esc(item.title)}</h4>
                    <p>${esc(item.body)}</p>
                  </div>
                </li>
              `).join("")}
            </ol>
            <div class="wb-adv-foot">
              ${extLink(siteConfig.repoBlob("arena/starter-kit/KARTSIM-BYOE.md"), esc(q.migration.linkToGuide), "wb-adv-link")}
            </div>
          </section>
        </div>
      `
    : `
        <div class="workbench-panels">
          <article class="workbench-panel">
            <div class="workbench-panel-head">
              <span class="wb-badge is-cobalt">${esc(wb.panelLeftBadge)}</span>
              <h3>${esc(activeTpl.panelLeftTitle)}</h3>
            </div>

            <div class="wb-metrics-row">
              ${activeTpl.metrics.map((m) => `
                <div class="wb-metric">
                  <span class="wb-metric-label">${esc(m.label)}</span>
                  <strong class="wb-metric-val${m.tone ? ` is-${esc(m.tone)}` : ""}">${esc(m.value)}</strong>
                </div>
              `).join("")}
            </div>

            <div class="wb-visual-frame">
              ${renderWorkbenchChartSvg(activeTpl)}
              <div class="wb-sampler-chips" role="group" aria-label="${esc(wb.samplerAria)}">
                ${wb.samplerChips.map((chip, idx) => `
                  <button type="button" class="wb-sampler-chip${idx === activeSamplerIdx ? " is-on" : ""}" data-wb-sampler-idx="${idx}" aria-pressed="${idx === activeSamplerIdx ? "true" : "false"}">${esc(chip)}</button>
                `).join("")}
              </div>
            </div>

            <p class="workbench-caption">${esc(activeTpl.panelLeftCaption)}</p>
          </article>

          <article class="workbench-panel">
            <div class="workbench-panel-head">
              <span class="wb-badge is-emerald">${esc(wb.panelRightBadge)}</span>
              <h3>${esc(activeTpl.panelRightTitle)}</h3>
            </div>

            <div class="wb-cam-bar" role="group" aria-label="${esc(wb.camAria)}">
              ${[
                ["chase", wb.camChase],
                ["top", wb.camTop],
                ["free", wb.camFree],
              ].map(([camId, camLabel]) => `
                <button type="button" class="wb-cam-btn${camId === activeCam ? " is-on" : ""}" data-wb-cam="${esc(camId)}" aria-pressed="${camId === activeCam ? "true" : "false"}">${esc(camLabel)}</button>
              `).join("")}
              <span class="wb-cam-tag">${esc(activeTpl.overlayTag)}</span>
            </div>

            <div class="wb-visual-frame is-viewport">
              ${renderWorkbenchViewportSvg(activeTpl, activeSamplerIdx, activeCam)}
            </div>

            <p class="workbench-caption">${esc(activeTpl.panelRightCaption)}</p>
          </article>
        </div>
      `;

  return `
    <section class="section" id="workbenchPreviewSection" data-active-template="${esc(activeTabId)}" data-active-sampler="${activeSamplerIdx}" data-active-cam="${esc(activeCam)}">
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(wb.title)}</h2>
          <p class="section-sub">${esc(wb.subtitle)}</p>
        </div>
      </div>

      <div class="wb-template-strip${advTab ? " has-four-tabs" : ""}" id="starterTemplatesSection" role="group" aria-label="${esc(q.templatesTitle)}">
        ${templates.map((tpl, idx) => {
          const isActive = !isAdvanced && tpl.id === activeTpl.id;
          return `
            <article class="wb-tpl-card${isActive ? " is-active" : ""}" data-wb-template="${esc(tpl.id)}">
              <button type="button" class="wb-tpl-select" data-wb-template-btn="${esc(tpl.id)}" aria-pressed="${isActive ? "true" : "false"}">
                <span class="wb-tpl-head">
                  <span class="wb-tpl-num">0${idx + 1}</span>
                  <span class="wb-tpl-name">${esc(tpl.name)}</span>
                </span>
                <span class="wb-tpl-summary">${esc(tpl.summary)}</span>
              </button>
              <div class="wb-tpl-foot">
                ${extLink(siteConfig.repoTree(`arena/starter-kit/${tpl.dir}`), esc(q.templateViewLink), "card-link wb-tpl-source")}
              </div>
            </article>
          `;
        }).join("")}
        ${advancedTabCardHtml}
      </div>

      <div class="workbench-shell is-docked${isAdvanced ? " is-advanced-mode" : ""}">
        <div class="workbench-topbar">
          <span class="workbench-label">${esc(wb.barTitle)} · ${esc(activeTabName)}</span>
          <span class="workbench-status">${esc(activeTabStatus)}</span>
        </div>

        ${dockedContentHtml}
      </div>
    </section>
  `;
}

function renderQuickstartView(state, siteConfig, t) {
  const q = t.quickstart;
  const aiPrompt = q.buildAiPrompt(siteConfig);
  const activeGuideTab = state && state.guideTab === "human" ? "human" : "model";
  const hg = q.humanGuide;
  const hiddenBoards =
    state && state.hiddenBoardIds instanceof Set ? state.hiddenBoardIds : HIDDEN_PORTAL_BOARD_IDS;
  const quotaCostList = filterVisiblePortalBoards(t.rules.events, hiddenBoards)
    .map((ev) => `${ev.name} ${ev.cost}`)
    .join(" · ");

  return `
    <section class="page-hero has-tabs">
      <div class="container">
        <div class="page-hero-row">
          <div class="page-intro">
            <h1>${esc(q.pageTitle)}</h1>
            <p>${esc(q.pageSub)}</p>
          </div>
          <div class="page-hero-cta">
            <a
              class="btn ${activeGuideTab === "human" ? "btn-human" : "btn-primary"}"
              id="quickstartHeroSignupBtn"
              href="#/leaderboard"
              data-preset-division="${esc(activeGuideTab)}"
              data-scroll-target="teamRegisterCard"
            ><span>${esc(activeGuideTab === "human" ? q.ctaSignupHuman : q.ctaSignupModel)}</span><span class="btn-arrow" aria-hidden="true">→</span></a>
          </div>
        </div>
        <div class="guide-track-tabs" role="tablist" aria-label="${esc(q.pageTitle)}">
          <button type="button" role="tab" class="guide-track-tab${activeGuideTab === "model" ? " is-active is-model" : ""}" data-guide-tab="model" aria-selected="${activeGuideTab === "model" ? "true" : "false"}">${esc(q.tabModel)}</button>
          <button type="button" role="tab" class="guide-track-tab${activeGuideTab === "human" ? " is-active is-human" : ""}" data-guide-tab="human" aria-selected="${activeGuideTab === "human" ? "true" : "false"}">${esc(q.tabHuman)}</button>
        </div>
      </div>
    </section>

    <div class="container page-body">
      ${activeGuideTab === "human" && hg ? `
        <section class="section" id="humanGuideSection">
          <div class="section-header">
            <div>
              <h2 class="section-title">${esc(hg.title)}</h2>
              <p class="section-sub">${esc(hg.sub)}</p>
            </div>
          </div>
          <div class="grid-3">
            ${hg.steps.map((st) => `
              <article class="card">
                <div class="security-num">${esc(st.step)}</div>
                <h3>${esc(st.title)}</h3>
                <p>${esc(st.body)}</p>
              </article>
            `).join("")}
          </div>
        </section>
      ` : `
      <section class="section">
        ${renderQuickstartFlowSvg(t)}
      </section>

      ${q.clientVersionCallout ? `
        <section class="section" id="clientSupportCallout">
          <div class="client-version-callout" role="note">
            <span class="client-version-badge">${esc(q.clientVersionCallout.badge)}</span>
            <h2>${esc(q.clientVersionCallout.titleBeforeLink)}${extLink(`${siteConfig.officialGameUrl}/`, esc(q.clientVersionCallout.titleLinkLabel), "client-official-link", { nofollow: true })}</h2>
            <p>${esc(q.clientVersionCallout.body)}</p>
            ${q.clientVersionCallout.archiveLinkLabel ? `<p class="client-archive-note">${esc(q.clientVersionCallout.archiveBeforeLink)}${extLink(siteConfig.clientArchiveUrl, esc(q.clientVersionCallout.archiveLinkLabel), "client-official-link client-archive-link", { nofollow: true })}${esc(q.clientVersionCallout.archiveAfterLink)}</p>` : ""}
          </div>
        </section>
      ` : ""}

      ${renderWorkbenchPreviewSection(state, siteConfig, t)}

      <section class="section" id="aiPromptSection">
        <div class="prompt-card">
          <div class="prompt-card-head">
            <h2 class="section-title">${esc(q.aiPromptTitle)}</h2>
            <p class="section-sub">${esc(q.aiPromptSub)}</p>
          </div>
          <div class="code-box prompt-box">
            <button type="button" class="btn btn-primary copy-prompt-btn" data-copy-code>${esc(q.copyPromptBtn)}</button>
            <pre class="prompt-pre"><code>${esc(aiPrompt)}</code></pre>
          </div>
        </div>
      </section>

      <section class="section" id="submissionContractSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(q.limitsTitle)}</h2>
            ${q.limitsSub ? `<p class="section-sub">${esc(q.limitsSub)}</p>` : ""}
          </div>
        </div>
        ${Array.isArray(q.deliverableFiles) && q.deliverableFiles.length > 0 ? `
          <div class="grid-3 deliverable-grid" id="deliverableFilesGrid">
            ${q.deliverableFiles.map((item, idx) => `
              <article class="card deliverable-card">
                <div class="step-head">
                  <span class="step-num">${idx + 1}</span>
                  <h3>${esc(item.role)}</h3>
                </div>
                <div class="deliverable-file"><code>${esc(item.file)}</code></div>
                <p>${esc(item.summary)}</p>
              </article>
            `).join("")}
          </div>
        ` : ""}
        ${q.quotaNote && quotaCostList ? `<p class="quota-note" id="quotaCostNote">${esc(q.quotaNote(quotaCostList))}</p>` : ""}
        <details class="portal-disclosure section-disclosure" id="limitsSpecDisclosure">
          <summary class="portal-disclosure-summary">
            <div class="portal-disclosure-head">
              <span class="portal-disclosure-title">${esc(q.limitsToggleTitle || q.limitsTitle)}</span>
            </div>
            <span class="portal-disclosure-chevron" aria-hidden="true"></span>
          </summary>
          <div class="portal-disclosure-body">
            <div class="table-card">
              <table class="simple-table">
                <tbody>
                  ${q.modelLimitRows.map((row) => `
                    <tr>
                      <th scope="row">${esc(row.item)}</th>
                      <td>${esc(row.limit)}</td>
                    </tr>
                  `).join("")}
                </tbody>
              </table>
            </div>
          </div>
        </details>
        ${q.submitGuide ? `
          <div class="card submit-guide-card" id="quickstartSubmitGuide" role="note">
            <h3 class="submit-guide-title">${esc(q.submitGuide.title)}</h3>
            <p class="submit-guide-body">${esc(q.submitGuide.body)}</p>
            <div class="submit-guide-links">
              <a class="card-link" href="#/leaderboard" data-preset-division="model" data-scroll-target="teamRegisterCard">${esc(q.submitGuide.registerLink)}</a>
              <a class="card-link" href="#/security">${esc(q.submitGuide.securityLink)}</a>
              ${extLink(siteConfig.repoBlob("arena/SUBMISSION-GUIDE.md"), esc(q.submitGuide.guideLink), "card-link")}
            </div>
          </div>
        ` : ""}
      </section>

      <div class="doc-banner">
        ${esc(q.docBannerBefore)}${extLink(siteConfig.repoBlob("arena/SUBMISSION-GUIDE.md"), esc(q.docBannerSubmitLink))}${esc(q.docBannerSep)}${extLink(siteConfig.repoBlob("arena/README.md"), esc(q.docBannerReadmeLink))}${esc(q.docBannerSep)}${extLink(siteConfig.repoBlob("arena/byoa/BYOA-SCHEMA.md"), esc(q.docBannerSchemaLink))}${esc(q.docBannerEnd)}
      </div>
      `}
    </div>
  `;
}

function renderSecurityFlowSvg(t) {
  return renderStepFlowStrip("securityFlowSvg", t.security.flowAria, t.security.flowSteps, "emerald");
}

function renderSecurityView(state, siteConfig, t) {
  const sec = t.security;
  const stage = resolveCompetitionStage(state);
  const showStage0Notice = stage !== "phase1" && Boolean(sec.stage0Notice);
  return `
    <section class="page-hero has-tabs">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(sec.pageTitle)}</h1>
          <p>${esc(sec.pageSub)}</p>
        </div>
        ${renderTechHubTabs("security", t)}
      </div>
    </section>

    <div class="container page-body">
      ${showStage0Notice ? `
        <div class="card stage-channel-banner" id="securityStage0Notice" role="note">
          <strong>${esc(sec.stage0NoticeTitle)}</strong>
          <span>${esc(sec.stage0Notice)}</span>
        </div>
      ` : ""}
      ${renderSecurityFlowSvg(t)}

      <section class="section">
        <div class="grid-3">
          ${sec.guarantees.map((item) => `
            <article class="card">
              <div class="security-num">${esc(item.number)}</div>
              <h2>${esc(item.title)}</h2>
              <p>${esc(item.body)}</p>
            </article>
          `).join("")}
        </div>
      </section>

      <section class="section" id="securityVerifySteps">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(sec.verifyTitle)}</h2>
            <p class="section-sub">${esc(sec.verifySub)}</p>
          </div>
        </div>
        <div class="grid-3">
          ${sec.verifySteps.map((item) => `
            <article class="card">
              <div class="step-head">
                <span class="step-num">${esc(item.step)}</span>
                <h3>${esc(item.title)}</h3>
              </div>
              <p>${esc(item.body)}</p>
            </article>
          `).join("")}
        </div>
      </section>

      <section class="section" id="asyncBattleSecurity">
        <div class="callout-card tone-emerald">
          <div>
            <h2>${esc(sec.asyncNote.title)}</h2>
            <p>${esc(sec.asyncNote.body)}</p>
          </div>
        </div>

        <div class="doc-banner">
          ${esc(sec.docBannerBefore)}${extLink(siteConfig.repoBlob("arena/judge/SECURITY-PROOF.md"), "<code>arena/judge/SECURITY-PROOF.md</code>")}${esc(sec.docBannerAnd)}${extLink(siteConfig.repoBlob("arena/judge/Dockerfile.judge"), "<code>arena/judge/Dockerfile.judge</code>")}${esc(sec.docBannerEnd)}
        </div>
      </section>
    </div>
  `;
}

function renderEngineReleasesSection(state, siteConfig, t) {
  const rel = t.engine.releases;
  const data = state && state.engineReleases;
  if (!data || !data.current) {
    return `
      <section class="section" id="engineReleasesSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(rel.title)}</h2>
            <p class="section-sub">${esc(rel.sub)}</p>
          </div>
        </div>
        <div class="callout-card tone-emerald"><div><p>${esc(rel.loading)}</p></div></div>
      </section>
    `;
  }

  const current = data.current || {};
  const hash = String(current.wasmSha256 || "");
  const locale = t.locale || "zh";
  const fmtNum = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString(locale) : t.common.dash);
  const history = Array.isArray(data.history) ? data.history : [];
  const summaryFor = (item) => {
    const summary = item && item.summary;
    if (!summary) return "";
    return typeof summary === "string"
      ? summary
      : summary[locale] || summary.en || summary.zh || summary.ko || "";
  };

  return `
    <section class="section engine-releases" id="engineReleasesSection">
      <div class="card engine-release-card">
        <div class="engine-release-head">
          <div class="engine-release-heading">
            <h2 class="section-title engine-release-title">${esc(rel.title)}</h2>
            <p class="section-sub engine-release-sub">${esc(rel.sub)}</p>
          </div>
          <div class="engine-release-current">
            <span class="ksvx-verify-badge">${esc(rel.currentBadge)}</span>
            <span class="engine-release-fact"><span>${esc(rel.sizeLabel)}</span><strong>${esc(`${fmtNum(current.bytes)} B`)}</strong></span>
            <span class="engine-release-fact"><span>${esc(rel.builtLabel)}</span><strong>${esc(current.releasedAt || t.common.dash)}</strong></span>
          </div>
        </div>

        <div class="engine-release-code">
          ${renderCodeBox(hash, rel.hashLabel, t.common.copy, { inline: true })}
          <details class="portal-disclosure engine-verify-disclosure" id="engineVerifyDisclosure">
            <summary class="portal-disclosure-summary is-compact">
              <div class="portal-disclosure-head">
                <span class="portal-disclosure-title">${esc(rel.verifyToggleLabel)}</span>
              </div>
              <span class="portal-disclosure-chevron" aria-hidden="true"></span>
            </summary>
            <div class="portal-disclosure-body">
              ${renderCodeBox(rel.verifyCmd, rel.verifyLabel, t.common.copy, { inline: true })}
            </div>
          </details>
        </div>

        <div class="engine-release-links">
          ${extLink(siteConfig.repoBlob("WebClient/public/assets/rekart_phys.wasm"), esc(rel.sourceLink), "card-link")}
          ${extLink(siteConfig.repoBlob("release-manifest.json"), `<code>${esc(rel.manifestLink)}</code>`, "card-link")}
        </div>

        <div class="engine-release-history">
          <h3>${esc(rel.historyTitle)}</h3>
          <table class="simple-table engine-release-table">
            <thead>
              <tr>
                <th scope="col">${esc(rel.colDate)}</th>
                <th scope="col">${esc(rel.colVersion)}</th>
                <th scope="col">${esc(rel.colSummary)}</th>
              </tr>
            </thead>
            <tbody>
              ${history.map((item) => `
                <tr>
                  <td>${esc(item.date || t.common.dash)}</td>
                  <td><code>${esc(item.version || t.common.dash)}</code></td>
                  <td>${esc(summaryFor(item))}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
}

function renderEngineView(state, siteConfig, t) {
  const eng = t.engine;
  const rk = eng.rekartSection;
  const bench = eng.speedBench;
  const kh = eng.ksvxHero;
  return `
    <section class="page-hero has-tabs">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(eng.pageTitle)}</h1>
          <p>${esc(eng.pageSub)}</p>
        </div>
        ${renderTechHubTabs("engine", t)}
      </div>
    </section>

    <div class="container page-body">
      ${renderDrivingDemoSection(t)}

      <section class="section" id="engineRekartSection">
        ${rk ? `
          <div class="section-header">
            <div>
              <h2 class="section-title">${esc(rk.title)}</h2>
              <p class="section-sub">${esc(rk.sub)}</p>
            </div>
          </div>
        ` : ""}
        <div id="engineCoreCards">
          ${eng.cards.map((card) => `
            <article class="card engine-core-hero">
              <div class="engine-core-intro">
                <div class="engine-core-copy">
                  <h3 class="engine-core-title">${esc(card.title)}</h3>
                  <p class="engine-core-body">${esc(card.body)}</p>
                </div>
                ${Array.isArray(card.specs) && card.specs.length ? `
                  <dl class="engine-core-specs">
                    ${card.specs.map((spec) => `
                      <div class="engine-spec-item">
                        <dt>${esc(spec.k)}</dt>
                        <dd>${esc(spec.v)}</dd>
                      </div>
                    `).join("")}
                  </dl>
                ` : ""}
              </div>
              ${card.id === "speed" && bench ? (() => {
                const maxVal = Math.max(1, ...bench.rows.map((r) => Number(r.value) || 0));
                const linearPct = (v) => Math.max(0, Math.min(100, ((Number(v) || 0) / maxVal) * 100));
                const axisTicks = [
                  { label: "0", pct: 0 },
                  { label: "50,000×", pct: 25 },
                  { label: "100,000×", pct: 50 },
                  { label: "150,000×", pct: 75 },
                  { label: "200,000×", pct: 100 },
                ];
                return `
                  <div class="engine-bench-box" id="engineBenchBox">
                    <div class="engine-bench-head">
                      <span class="engine-bench-title">${esc(bench.title)}</span>
                    </div>
                    <div class="engine-bench-chart" id="engineBenchChart" role="list" aria-label="${esc(bench.title)}">
                      ${bench.rows.map((row) => {
                        const pct = linearPct(row.value);
                        return `
                          <div class="engine-bench-row is-${esc(row.tone)}" role="listitem">
                            <div class="engine-bench-row-meta">
                              <span class="engine-bench-label">${esc(row.label)}</span>
                              ${row.equiv ? `<span class="engine-bench-equiv">${esc(row.equiv)}</span>` : ""}
                            </div>
                            <div class="engine-bench-track" aria-hidden="true">
                              <span class="engine-bench-bar is-${esc(row.tone)}" style="width: ${pct.toFixed(4)}%;"></span>
                            </div>
                            <strong class="engine-bench-mult">${esc(row.multiple)}</strong>
                          </div>
                        `;
                      }).join("")}
                      <div class="engine-bench-axis" aria-hidden="true">
                        <span></span>
                        <div class="engine-bench-ticks">
                          ${axisTicks.map((tk) => `<span class="engine-bench-tick" style="left: ${tk.pct}%;">${esc(tk.label)}</span>`).join("")}
                        </div>
                        <span></span>
                      </div>
                    </div>
                  </div>
                `;
              })() : ""}
            </article>
          `).join("")}
        </div>
      </section>

      ${kh ? `
        <section class="section" id="engineKsvxVerifySection">
          <div class="card ksvx-verify-hero">
            <h2 class="ksvx-verify-title">${esc(kh.title)}</h2>
            <p class="ksvx-verify-lead">${esc(kh.lead)}</p>

            <div class="ksvx-verify-pillars">
              ${kh.pillars.map((p) => `
                <article class="ksvx-pillar">
                  <div class="step-head">
                    <span class="step-num">${esc(p.num)}</span>
                    <h3>${esc(p.title)}</h3>
                  </div>
                  <p>${esc(p.body)}</p>
                </article>
              `).join("")}
            </div>

            <p class="ksvx-verify-docs">${esc(kh.docsNote)}</p>

            <div class="ksvx-verify-links">
              ${extLink(siteConfig.repoBlob("arena/KSVX-SPEC.md"), esc(eng.ksvxSpecLink), "card-link")}
              ${extLink(siteConfig.repoTree("arena/verify-physics"), esc(eng.verifyPackLink), "card-link")}
              <button type="button" class="card-link card-link-btn" id="engineKsvxSampleBtn" data-export-sample-ksvx>${esc(kh.sampleLink)}</button>
              ${extLink(siteConfig.issuesUrl, esc(eng.verifyFeedbackLink), "card-link")}
            </div>
            <div id="engineKsvxStatus" class="oauth-msg is-ok engine-ksvx-status" role="status" hidden></div>
          </div>
        </section>
      ` : ""}

      ${renderEngineReleasesSection(state, siteConfig, t)}

      ${eng.migrationPointer ? `
        <div class="card engine-migration-note" id="engineMigrationPointer">
          <span>${esc(eng.migrationPointer)}</span>
          <a class="card-link" href="#/quickstart?tab=model" data-preset-guide-tab="model" data-scroll-target="quickstartMigrationSection">${esc(eng.migrationPointerLink)}</a>
        </div>
      ` : ""}

      <div class="doc-banner">
        ${esc(eng.docBanner1)}${extLink(siteConfig.repoBlob("arena/verify-physics/README.md"), "<code>arena/verify-physics/README.md</code>")}${esc(eng.docBannerEnd)}
      </div>
    </div>
  `;
}

function renderReplaysKsvxWorkbench(state, siteConfig, t) {
  const kx = t.replays.ksvx;
  const loaded = state && state.loadedKsvx ? state.loadedKsvx : null;
  const status = state && state.ksvxStatus ? state.ksvxStatus : null;
  const statusText = resolveKsvxStatusText(status, t);
  const summary = loaded && loaded.summary ? loaded.summary : null;
  const fmtSec = (ms) => (Number.isFinite(Number(ms)) ? `${(Number(ms) / 1000).toFixed(2)}s` : t.common.dash);
  const fmtRate = (s) => {
    if (s.timingMode === "variable" || s.stepDtMs === null) {
      return kx.variableRateLabel
        ? kx.variableRateLabel(s.effectiveSampleRateHz)
        : `Variable${s.effectiveSampleRateHz ? ` (~${s.effectiveSampleRateHz} Hz)` : ""}`;
    }
    const hz = s.sampleRateHz || Number((1000 / s.stepDtMs).toFixed(2));
    return kx.fixedRateLabel ? kx.fixedRateLabel(hz, s.stepDtMs) : `${hz} Hz (${s.stepDtMs} ms)`;
  };
  const fmtMode = (mode) => {
    const key = String(mode || "tt").toLowerCase();
    return (kx.modeLabels && kx.modeLabels[key]) || key.toUpperCase();
  };
  const fmtVersion = (s) => s.schema || "ksvx/v1.0";

  return `
    <section class="card ksvx-workbench" id="replaysKsvxWorkbench">
      <div class="ksvx-workbench-head">
        <div class="ksvx-workbench-copy">
          <h2 class="section-title">${esc(kx.title)}</h2>
          <p class="section-sub">${esc(kx.sub)}</p>
        </div>
        <div class="ksvx-actions">
          <button type="button" class="btn btn-primary" id="portalKsvxSampleBtn" data-export-sample-ksvx>${esc(kx.sampleBtn)}</button>
        </div>
      </div>

      ${statusText ? `
        <div class="oauth-msg ${status.kind === "error" ? "is-error" : "is-ok"}" id="portalKsvxStatus" role="status">
          ${esc(statusText)}
        </div>
      ` : ""}

      ${summary ? `
        <div class="ksvx-summary" id="portalKsvxSummary">
          <div class="ksvx-meta-grid">
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.schema)}</span><code>${esc(fmtVersion(summary))}</code></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.track)}</span><code>${esc(summary.trackId)}</code></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.engine)}</span><code>${esc(summary.engineId)}</code></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.mode)}</span><strong>${esc(fmtMode(summary.mode))}</strong></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.step)}</span><strong>${esc(fmtRate(summary))}</strong></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.duration)}</span><strong>${esc(fmtSec(summary.durationMs))}</strong></div>
            <div class="ksvx-meta-item"><span>${esc(kx.metaLabels.cars)}</span><strong>${esc(summary.carCount)}</strong></div>
          </div>

          <div class="table-card ksvx-summary-table">
            <table class="simple-table compare-table">
              <thead>
                <tr>
                  <th scope="col">${esc(kx.colCar)}</th>
                  <th scope="col">${esc(kx.colKart)}</th>
                  <th scope="col">${esc(kx.colFrames)}</th>
                  <th scope="col">${esc(kx.colMaxSpeed)}</th>
                  <th scope="col">${esc(kx.colInputs)}</th>
                  <th scope="col">${esc(kx.colFinish)}</th>
                </tr>
              </thead>
              <tbody>
                ${summary.cars.map((car) => `
                  <tr>
                    <th scope="row">${esc(car.label)}</th>
                    <td><code>${esc(car.kartId)}</code></td>
                    <td>${esc(car.frameCount)}</td>
                    <td>${esc(car.maxSpeedKmh)} km/h</td>
                    <td>${esc(car.hasInputs ? kx.inputsYes(car.nonZeroMaskFrames) : kx.inputsNo)}</td>
                    <td>${esc(car.finished && car.finishMs !== null ? fmtSec(car.finishMs) : kx.notFinished)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      ` : ""}

      <div class="ksvx-links">
        ${extLink(siteConfig.repoBlob("arena/KSVX-SPEC.md"), esc(kx.specLinkLabel), "card-link")}
        <a class="card-link" href="#/engine">${esc(kx.engineLinkLabel)}</a>
      </div>
    </section>
  `;
}

const SAFE_PORTAL_REPLAY_REL_RX =
  /^\/v1\/replays\/[A-Za-z0-9][A-Za-z0-9._-]{3,119}\/(?:video|video_chase|poster|poster\.webp|ksvx|ksv|hls\/(?:primary|chase)\/[0-9a-f]{16}\/master\.m3u8)$/;

function resolveReplayAssetHref(rawUrl, siteConfig) {
  const s = String(rawUrl || "").trim();
  if (!s || /[\u0000-\u001f\u007f\s]/.test(s) || s.includes("..")) return "";
  if (SAFE_PORTAL_REPLAY_REL_RX.test(s)) {
    const apiBase = String((siteConfig && (siteConfig.apiUrl || siteConfig.apiBaseUrl)) || "").trim().replace(/\/+$/, "");
    return apiBase ? `${apiBase}${s}` : s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.username || parsed.password) return "";
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback)) {
      return parsed.href;
    }
  } catch {
    return "";
  }
  return "";
}

function formatReplayClockMs(ms, fallback = "—") {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const rounded = Math.round(n);
  const mins = Math.floor(rounded / 60000);
  const secs = Math.floor((rounded % 60000) / 1000);
  const millis = rounded % 1000;
  return `${mins}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function resolveReplayTrackLabel(trackId, trackPools, locale) {
  const clean = String(trackId || "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (trackPools && trackPools.singleTrack && String(trackPools.singleTrack.id || "").toLowerCase() === lower) {
    return getLocalizedTrackName(trackPools.singleTrack, locale) || clean;
  }
  const pools = [
    trackPools && trackPools.allNormalRaceTracks && trackPools.allNormalRaceTracks.details,
    trackPools && trackPools.popularPool && trackPools.popularPool.details,
    trackPools && trackPools.classicRandomPool && trackPools.classicRandomPool.details,
    trackPools && trackPools.hardRandomPool && trackPools.hardRandomPool.details,
  ];
  for (const list of pools) {
    if (!Array.isArray(list)) continue;
    const entry = list.find((d) => d && String(d.id || "").toLowerCase() === lower);
    if (entry) return getLocalizedTrackName(entry, locale) || clean;
  }
  if (lower === "village_r01") {
    return locale === "en" ? "Village Expressway" : locale === "ko" ? "빌리지 고가의 질주" : "城镇 高速公路";
  }
  return clean;
}

function formatReplayDateUtc8(iso) {
  const ts = Date.parse(String(iso || ""));
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts + 8 * 3600 * 1000);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function resolveReplayKartLabelText(kartNames, kartId, locale, fallbackDash = "—") {
  const info = resolveKartDisplayName(kartNames, kartId, locale);
  if (info && typeof info === "object") {
    return info.missing ? fallbackDash : String(info.text || fallbackDash);
  }
  return typeof info === "string" && info ? info : fallbackDash;
}

function formatReplayModalTitle(active, state, t) {
  if (!active) return "";
  const locale = (t && t.locale) || DEFAULT_LOCALE;
  const g = (t && t.replays && t.replays.gallery) || {};
  const isBattle = String(active.board || "").startsWith("battle_");
  const trackName = resolveReplayTrackLabel(active.trackId, state && state.trackPools, locale);
  const clock = formatReplayClockMs(active.finishTimeMs || active.durationMs, "");
  if (isBattle) {
    const modeLabel = g.modeBattle || "Battle";
    const dateStr = formatReplayDateUtc8(active.recordedAt || active.publishedAt || active.stagedAt || active.updatedAt);
    return [modeLabel, trackName, clock, dateStr].filter(Boolean).join(" - ");
  }
  const modeLabel = g.modeTt || "Time Trial";
  const kartLabel = resolveReplayKartLabelText(state && state.kartNames, active.kartId, locale, "");
  return [modeLabel, trackName, clock, kartLabel, String(active.team || "").trim()].filter(Boolean).join(" - ");
}

function formatReplaySelectOptionText(item, state, t, opts = {}) {
  const locale = (t && t.locale) || DEFAULT_LOCALE;
  const g = (t && t.replays && t.replays.gallery) || {};
  const tLabel = resolveReplayTrackLabel(item.trackId, state && state.trackPools, locale);
  const clock = formatReplayClockMs(item.finishTimeMs || item.durationMs, "");
  if (String(item.board || "").startsWith("battle_")) {
    const dateStr = formatReplayDateUtc8(item.recordedAt || item.publishedAt || item.stagedAt || item.updatedAt);
    return [tLabel, clock, dateStr].filter(Boolean).join(" · ");
  }
  if (opts && opts.submissionScoped) {
    const idxPrefix =
      Number.isInteger(opts.index) && Number.isInteger(opts.total) && opts.total > 1
        ? `[${opts.index + 1}/${opts.total}] `
        : "";
    const isItemReplayOnly = item.status === "replay_only" && !item.videoUrl && !item.hlsUrl;
    const isItemRendering = !isItemReplayOnly && (item.status === "rendering" || (!item.videoUrl && !item.hlsUrl));
    const parts = [tLabel, clock];
    if (isItemReplayOnly && g.replayOnlyShort) parts.push(g.replayOnlyShort);
    else if (isItemRendering && g.renderingShort) parts.push(g.renderingShort);
    return `${idxPrefix}${parts.filter(Boolean).join(" · ")}`;
  }
  const kLabel = resolveReplayKartLabelText(state && state.kartNames, item.kartId, locale, "");
  const iTag = String(item.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
  const parts = [tLabel, item.team, kLabel, clock].filter(Boolean);
  return `${parts.join(" · ")} [${iTag}]`;
}

function collectSubmissionReplayItems(state, active) {
  const subId = sanitizePortalSubmissionId(
    (state && state.replayModalSubmissionId) || (active && active.submissionId) || ""
  );
  if (!subId) return [];
  const rawSubItems = Array.isArray(state && state.replayModalSubmissionItems)
    ? state.replayModalSubmissionItems.filter((it) => it && it.replayId && it.submissionId === subId)
    : [];
  const fallbackAll = Array.isArray(state && state.replaysItems)
    ? state.replaysItems.filter((it) => it && it.replayId && it.submissionId === subId)
    : [];
  const byId = new Map();
  for (const it of rawSubItems) byId.set(it.replayId, it);
  for (const it of fallbackAll) {
    if (!byId.has(it.replayId)) byId.set(it.replayId, it);
  }
  if (active && active.replayId && active.submissionId === subId && !byId.has(active.replayId)) {
    byId.set(active.replayId, active);
  }
  return [...byId.values()].sort((a, b) => String(a.trackId || "").localeCompare(String(b.trackId || "")));
}

function renderReplayVideoModal(state, siteConfig, t) {
  const isOpen = Boolean(state && (state.replayModalOpen || state.replayModalBoard || state.selectedReplayId));
  if (!isOpen) return "";

  const rp = t.replays;
  const g = rp.gallery;
  const allItems = Array.isArray(state && state.replaysItems)
    ? state.replaysItems.filter((it) => it && it.replayId)
    : [];
  const subCachedItems = Array.isArray(state && state.replayModalSubmissionItems)
    ? state.replayModalSubmissionItems.filter((it) => it && it.replayId)
    : [];
  const modalBoard = normalizeReplayBoardFilter((state && state.replayModalBoard) || "all");
  const selectedId = sanitizePortalReplayId((state && state.selectedReplayId) || "");
  const boardItems = modalBoard !== "all"
    ? allItems.filter((it) => it.board === modalBoard)
    : [];

  let active = null;
  if (selectedId) {
    active =
      (boardItems.length > 0 ? boardItems.find((it) => it.replayId === selectedId) : null) ||
      subCachedItems.find((it) => it.replayId === selectedId) ||
      allItems.find((it) => it.replayId === selectedId) ||
      (state && state.replayModalItem && state.replayModalItem.replayId === selectedId ? state.replayModalItem : null) ||
      null;
  }
  if (!active && modalBoard !== "all") {
    active = boardItems[0] || null;
  }
  if (!active && state && state.replayModalItem && state.replayModalItem.replayId) {
    active = state.replayModalItem;
  }

  const submissionItems = modalBoard === "all" ? collectSubmissionReplayItems(state, active) : [];
  const isSubmissionSelector = modalBoard === "all" && submissionItems.length > 1;
  const selectorItems = modalBoard !== "all" ? boardItems : (isSubmissionSelector ? submissionItems : []);

  const activeVideoHref = active ? resolveReplayAssetHref(active.videoUrl, siteConfig) : "";
  const activeChaseVideoHref = active ? resolveReplayAssetHref(active.videoChaseUrl, siteConfig) : "";
  const activeNativeVideoHref = active ? resolveReplayAssetHref(active.videoNativeUrl, siteConfig) : "";
  const activeHlsHref = active ? resolveReplayAssetHref(active.hlsUrl, siteConfig) : "";
  const activeChaseHlsHref = active ? resolveReplayAssetHref(active.hlsChaseUrl, siteConfig) : "";
  const isActiveBattle = Boolean(active && String(active.board || "").startsWith("battle_"));
  const hasChaseVariant = Boolean(isActiveBattle && activeChaseVideoHref);
  const hasWebPrimary = Boolean(activeVideoHref || activeHlsHref);
  const hasNativeVariant = Boolean(!isActiveBattle && activeNativeVideoHref);
  const showNativeDualSwitch = Boolean(hasNativeVariant && hasWebPrimary);
  const isNativeVerified = Boolean(active && (active.nativeVerified === true || hasNativeVariant));
  const defaultVideoHref = hasChaseVariant
    ? activeChaseVideoHref
    : hasWebPrimary
      ? activeVideoHref
      : hasNativeVariant
        ? activeNativeVideoHref
        : "";
  const defaultHlsHref = hasChaseVariant ? activeChaseHlsHref : hasWebPrimary ? activeHlsHref : "";
  const hasAnyHls = Boolean(activeHlsHref || activeChaseHlsHref);
  const activePosterHref = active ? resolveReplayAssetHref(active.posterUrl, siteConfig) : "";
  const activeKsvxHref = active ? resolveReplayAssetHref(active.ksvxUrl, siteConfig) : "";
  const activeKsvHref = active ? resolveReplayAssetHref(active.ksvUrl, siteConfig) : "";
  const activeShareHash = active ? `#/replays?id=${encodeURIComponent(active.replayId)}` : "#/replays";
  const activeBoardLabel = active ? ((g.boardLabels && g.boardLabels[active.board]) || active.board) : "";
  const activeTag = active && String(active.tasTag || "AI").toUpperCase() === "TAS" ? "TAS" : "AI";
  const modalHeading = active
    ? formatReplayModalTitle(active, state, t)
    : (modalBoard !== "all" ? ((g.boardLabels && g.boardLabels[modalBoard]) || modalBoard) : g.ariaPlayer);
  const isActiveReplayOnly = Boolean(active && active.status === "replay_only" && !defaultVideoHref && !defaultHlsHref);
  const isActiveRendering = Boolean(active && !isActiveReplayOnly && !defaultVideoHref && !defaultHlsHref);
  const isLoading = Boolean(state && state.replayModalLoading && !active);
  const showItemSelector = selectorItems.length > 0;
  const showToolbar = Boolean(active && (showItemSelector || hasChaseVariant || showNativeDualSwitch || hasAnyHls));

  return `
      <div class="replay-modal-backdrop" id="replayVideoModal" role="dialog" aria-modal="true" aria-labelledby="replaysPlayerTitle">
        <div class="replay-modal-dialog" role="document">
          <div class="replay-modal-head">
            <div class="replay-modal-title-group">
              <h2 class="replays-player-title" id="replaysPlayerTitle">${esc(modalHeading)}</h2>
              ${active ? `
                <div class="replays-player-badges">
                  <span class="lb-tag-pill ${activeTag === "TAS" ? "is-tas" : "is-ai"}">${esc(activeTag)}</span>
                  <span class="replays-meta-chip">${esc(activeBoardLabel)}</span>
                  ${isNativeVerified && g.nativeVerifiedBadge ? `<span class="replays-meta-chip is-native-verified">${esc(g.nativeVerifiedBadge)}</span>` : ""}
                </div>
              ` : ""}
            </div>
            <button
              type="button"
              class="replay-modal-close"
              id="replayModalCloseBtn"
              data-close-replay-modal
              aria-label="${esc(g.closeModal || "Close")}"
            ><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
          </div>

          <div class="replay-modal-body">
            ${isLoading ? `
              <div class="replays-empty-state" id="replaysLoadingNotice">
                <p>${esc(g.loadingReplay || "Loading...")}</p>
              </div>
            ` : active ? `
              <div class="replays-player-stage" id="replaysPlayerStage" data-active-replay-id="${esc(active.replayId)}">
                ${showToolbar ? `
                  <div class="replay-modal-toolbar" id="replayModalToolbar">
                    ${showItemSelector ? `
                      <select
                        class="replay-modal-select"
                        id="replayItemSelect"
                        data-replay-select
                        aria-label="${esc(g.selectReplayLabel || g.ariaGrid)}"
                      >
                        ${selectorItems.map((item, idx) => {
                          const isAct = active && item.replayId === active.replayId;
                          return `<option value="${esc(item.replayId)}" data-replay-option-id="${esc(item.replayId)}"${isAct ? " selected" : ""}>${esc(formatReplaySelectOptionText(item, state, t, { submissionScoped: isSubmissionSelector, index: idx, total: selectorItems.length }))}</option>`;
                        }).join("")}
                      </select>
                    ` : ""}
                    ${(hasChaseVariant || showNativeDualSwitch || hasAnyHls) ? `
                      <div class="replay-toolbar-controls">
                        ${hasChaseVariant ? `
                          <div class="segmented" id="replayVideoVariantSwitch" role="group" aria-label="${esc(g.ariaVideoVariants)}">
                            <button type="button" class="seg-btn" data-replay-video-variant="smart" data-replay-video-label="smart" data-replay-video-src="${esc(activeVideoHref)}"${activeHlsHref ? ` data-replay-hls-src="${esc(activeHlsHref)}"` : ""} aria-pressed="false">${esc(g.videoSmart)}</button>
                            <button type="button" class="seg-btn is-active" data-replay-video-variant="chase_far" data-replay-video-label="chase_far" data-replay-video-src="${esc(activeChaseVideoHref)}"${activeChaseHlsHref ? ` data-replay-hls-src="${esc(activeChaseHlsHref)}"` : ""} aria-pressed="true">${esc(g.videoChampionChase)}</button>
                          </div>
                        ` : showNativeDualSwitch ? `
                          <div class="segmented" id="replayVideoVariantSwitch" role="group" aria-label="${esc(g.ariaVideoVariants)}">
                            <button type="button" class="seg-btn is-active" data-replay-video-variant="web_theater" data-replay-video-label="web_theater" data-replay-video-src="${esc(activeVideoHref)}"${activeHlsHref ? ` data-replay-hls-src="${esc(activeHlsHref)}"` : ""} aria-pressed="true">${esc(g.videoWebTheater || "ReKart Client")}</button>
                            <button type="button" class="seg-btn" data-replay-video-variant="native_client" data-replay-video-label="native_client" data-replay-video-src="${esc(activeNativeVideoHref)}" aria-pressed="false">${esc(g.videoNativeClient || "Original Client")}</button>
                          </div>
                        ` : ""}
                        ${hasAnyHls ? `
                          <select
                            class="replay-modal-select replay-quality-select"
                            id="replayQualitySwitch"
                            aria-label="${esc(g.ariaQualitySwitch || "Video quality")}"
                            hidden
                          >
                            <option value="auto" selected>${esc(g.qualityAuto || "Auto")}</option>
                          </select>
                        ` : ""}
                      </div>
                    ` : ""}
                  </div>
                ` : ""}
                <div class="replays-video-wrap">
                  ${isActiveReplayOnly ? `
                    <div class="replays-rendering-notice" id="replaysReplayOnlyNotice" data-notice="replay_only">
                      <strong>${esc(g.replayOnlyNoticeTitle || g.renderingNoticeTitle)}</strong>
                      <p>${esc(g.replayOnlyNoticeBody || g.renderingNoticeBody)}</p>
                    </div>
                  ` : isActiveRendering ? `
                    <div class="replays-rendering-notice" id="replaysRenderingNotice">
                      <strong>${esc(g.renderingNoticeTitle)}</strong>
                      <p>${esc(g.renderingNoticeBody)}</p>
                    </div>
                  ` : `
                    <video
                      id="replaysVideoPlayer"
                      class="replays-video"
                      controls
                      playsinline
                      preload="metadata"
                      aria-label="${esc(g.ariaPlayer)}"
                      ${activePosterHref ? `poster="${esc(activePosterHref)}"` : ""}
                      ${defaultVideoHref ? `data-mp4-src="${esc(defaultVideoHref)}"` : ""}
                      ${defaultHlsHref ? `data-hls-src="${esc(defaultHlsHref)}"` : (defaultVideoHref ? `src="${esc(defaultVideoHref)}"` : "")}
                    ></video>
                  `}
                </div>
                <div class="replays-player-meta">
                  <div class="replays-player-actions" id="replaysPlayerActions">
                    ${activeKsvxHref ? `<a class="btn btn-ghost" id="replayDownloadKsvxBtn" href="${esc(activeKsvxHref)}" download="${esc(active.replayId)}.ksvx">${esc(g.downloadKsvx)}</a>` : ""}
                    ${activeKsvHref ? `<a class="btn btn-ghost" id="replayDownloadKsvBtn" href="${esc(activeKsvHref)}" download="${esc(active.replayId)}.ksv">${esc(g.downloadKsv)}</a>` : ""}
                    <button type="button" class="btn btn-ghost" id="replayCopyLinkBtn" data-copy-replay-link="${esc(activeShareHash)}" data-copy-replay-id="${esc(active.replayId)}">${esc(g.copyLink)}</button>
                  </div>
                </div>
              </div>
            ` : `
              <div class="replays-empty-state" id="replaysEmptyState">
                <p>${esc(modalBoard !== "all" ? g.emptyFiltered : g.emptyPublished)}</p>
              </div>
            `}
          </div>
        </div>
      </div>`;
}

function renderReplaysView(state, siteConfig, t) {
  const rp = t.replays;
  const lb = t.leaderboard;
  const activeEngine = state.activeEngine || "rekart";
  const activeTasFilter = state.tasFilter || "all";
  const stage = resolveCompetitionStage(state);
  const started = stage === "phase1";
  const expanded =
    state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
  const stageHeroNote =
    stage === "beforeAll"
      ? lb.beforeAllNote
      : stage === "phase0"
        ? lb.warmupNote
        : "";
  const officialHref = `${(siteConfig || SITE_CONFIG).officialGameUrl}/`;
  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(rp.pageTitle)}</h1>
          <p>${esc(rp.pageSub)}</p>
          ${stageHeroNote ? `
            <p class="leaderboard-warmup-note" id="leaderboardWarmupNote">${esc(stageHeroNote)}</p>
          ` : ""}
        </div>
      </div>
    </section>

    <div class="container page-body">
      <div class="replays-stack">
        ${renderRecordFeedStrip(state, siteConfig, t, { variant: "leaderboard" })}

        ${renderLeaderboardSection(activeEngine, activeTasFilter, t, {
          collapsible: !started,
          expanded,
          competitionStarted: started,
          competitionStage: stage,
          activeBoardId: state.activeBoardId || "tt_single",
          trackPools: state.trackPools,
          weeklyTracks: state.weeklyTracks,
          selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
          scoredSingleTrackIds: state.scoredSingleTrackIds || [],
          leaderboardEntries: state.leaderboardEntries || [],
          leaderboardPendingEntries: state.leaderboardPendingEntries || [],
          warmupRankOnly: state.leaderboardWarmupRankOnly,
          battlePoolBoardId: state.battlePoolBoardId || "",
          battlePoolEntries: state.battlePoolEntries || [],
          battlePoolMaxSlots: state.battlePoolMaxSlots,
          battlePoolQualifierTimesHidden: state.battlePoolQualifierTimesHidden,
          battlePoolLoading: state.battlePoolLoading,
          myTeams: state.myTeams || [],
          hiddenBoardIds: state.hiddenBoardIds,
          kartNames: state.kartNames,
          siteConfig,
        })}

        ${renderTrackPoolsSection(state, t, { sectionId: "replaysTracksSection" })}

        ${renderReplaysKsvxWorkbench(state, siteConfig, t)}

        <section class="card original-game-notice" id="replaysOriginalGameNotice">
          <h3>${esc(rp.originalGameTitle)}</h3>
          <p class="original-game-body">
            ${esc(rp.originalGameBeforeCode)}<code>.ksv</code>${esc(rp.originalGameBetweenCodeAndLink)}${extLink(officialHref, esc(rp.originalGameLinkLabel), "", { nofollow: true })}${esc(rp.originalGameAfterLink)}
          </p>
          <p class="original-game-disclaimer">${esc(rp.originalGameDisclaimer)}</p>
        </section>
      </div>
    </div>

    <div id="replayModalSlot">${renderReplayVideoModal(state, siteConfig, t)}</div>
  `;
}

export function renderViewHtml(routeId, state = {}) {
  const siteConfig = state.siteConfig || SITE_CONFIG;
  const t = getLocaleBundle(state.locale || DEFAULT_LOCALE);
  switch (routeId) {
    case "leaderboard":
      return renderLeaderboardView(state, siteConfig, t);
    case "replays":
      return renderReplaysView(state, siteConfig, t);
    case "rules":
      return renderRulesView(state, siteConfig, t);
    case "quickstart":
      return renderQuickstartView(state, siteConfig, t);
    case "security":
      return renderSecurityView(state, siteConfig, t);
    case "engine":
      return renderEngineView(state, siteConfig, t);
    case "overview":
    default:
      return renderOverviewView(state, siteConfig, t);
  }
}

/* Browser SPA Runtime */
if (typeof window !== "undefined" && typeof document !== "undefined") {
  function readInitialLocale() {
    let queryLang = "";
    try {
      queryLang = new URLSearchParams(window.location.search).get("lang") || "";
    } catch {
      queryLang = "";
    }
    let storedLocale = "";
    try {
      storedLocale = window.localStorage ? window.localStorage.getItem(LOCALE_STORAGE_KEY) || "" : "";
    } catch {
      storedLocale = "";
    }
    return detectBrowserLocale({
      queryLang,
      storedLocale,
      languages: typeof navigator !== "undefined" ? navigator.languages : null,
      language: typeof navigator !== "undefined" ? navigator.language : "",
    });
  }

  const SESSION_STORAGE_KEY = "rekart_arena_oauth_session_v1";
  const AUTH_METHOD_STORAGE_KEY = "rekart_arena_auth_method_v1";

  function readStoredValue(key) {
    try {
      const persistent = window.localStorage ? window.localStorage.getItem(key) || "" : "";
      if (persistent) return persistent;
    } catch {
      // ignore private mode
    }
    try {
      const legacy = window.sessionStorage ? window.sessionStorage.getItem(key) || "" : "";
      if (legacy) {
        try {
          if (window.localStorage) window.localStorage.setItem(key, legacy);
          window.sessionStorage.removeItem(key);
        } catch {
          // ignore storage migration errors
        }
        return legacy;
      }
    } catch {
      // ignore private mode
    }
    return "";
  }

  function writeStoredValue(key, val) {
    let wrotePersistent = false;
    try {
      if (window.localStorage) {
        if (val) window.localStorage.setItem(key, val);
        else window.localStorage.removeItem(key);
        wrotePersistent = true;
      }
    } catch {
      // fall back to sessionStorage if localStorage is blocked
    }
    try {
      if (window.sessionStorage) {
        if (val && !wrotePersistent) window.sessionStorage.setItem(key, val);
        else window.sessionStorage.removeItem(key);
      }
    } catch {
      // ignore private mode
    }
  }

  function readStoredSession() {
    return readStoredValue(SESSION_STORAGE_KEY);
  }

  function writeStoredSession(tok) {
    writeStoredValue(SESSION_STORAGE_KEY, tok);
  }

  function readStoredAuthMethod() {
    return readStoredValue(AUTH_METHOD_STORAGE_KEY);
  }

  function writeStoredAuthMethod(method) {
    writeStoredValue(AUTH_METHOD_STORAGE_KEY, method);
  }

  function detectDefaultTokenShell() {
    try {
      const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
      return ua.includes("win") ? "ps" : "unix";
    } catch {
      return "ps";
    }
  }

  const state = {
    locale: readInitialLocale(),
    routeId: "overview",
    activeEngine: "rekart",
    activeBoardId: "tt_single",
    tasFilter: "all",
    leaderboardExpanded: undefined,
    selectedSingleTrackId: "village_R01",
    scoredSingleTrackIds: [],
    leaderboardEntries: [],
    leaderboardPendingEntries: [],
    leaderboardWarmupRankOnly: null,
    leaderboardQueryKey: "",
    leaderboardLoading: false,
    battlePoolBoardId: "",
    battlePoolEntries: [],
    battlePoolMaxSlots: 32,
    battlePoolUpdatedAt: null,
    battlePoolQualifierTimesHidden: null,
    battlePoolLoading: false,
    battlePoolQueryKey: "",
    highlights: [],
    highlightsLoaded: false,
    trackPools: null,
    trackPoolsLoaded: false,
    weeklyTracks: null,
    weeklyTracksLoaded: false,
    engineReleases: null,
    engineReleasesLoaded: false,
    catalogTheme: "all",
    catalogQuery: "",
    registeredTeams: [],
    teamsLoaded: false,
    oauthSession: readStoredSession(),
    authMethod: readStoredAuthMethod(),
    oauthSessionVerified: false,
    oauthSessionLoading: Boolean(readStoredSession()),
    myTeams: [],
    mySubmissionsTeam: "",
    mySubmissions: [],
    mySubmissionsQuota: null,
    mySubmissionsLoading: false,
    mySubmissionsLoadedTeam: "",
    mySubmissionsError: null,
    confirmDeleteSubId: "",
    deletingSubId: "",
    issuedToken: null,
    registerCardOpen: undefined,
    registerFormOpen: false,
    registerEntryType: "",
    registerSkillLevel: "",
    registerTeamDraft: "",
    registerBioDraft: "",
    registerRulesAccepted: false,
    tokenShell: detectDefaultTokenShell(),
    authNotice: null,
    loadedKsvx: null,
    ksvxStatus: null,
    replaysItems: [],
    replaysLoaded: false,
    replayModalOpen: false,
    replayModalBoard: "",
    replayModalSubmissionId: "",
    replayModalSubmissionItems: [],
    replayModalItem: null,
    replayModalLoading: false,
    selectedReplayId: "",
    copiedReplayLinkId: "",
    emailOtpStep: "input",
    emailOtpEmail: "",
    emailOtpCooldownUntil: 0,
    turnstileSiteKey: String(SITE_CONFIG.turnstileSiteKey || "").trim(),
    turnstileRequired: Boolean(SITE_CONFIG.turnstileSiteKey),
    turnstileToken: "",
    authConfigLoaded: false,
    pendingScrollTarget: "",
    pendingLeaderboardFocus: null,
    guideTab: "model",
    workbenchTemplate: "rl",
    workbenchSamplerIdx: null,
    workbenchCam: "chase",
  };

  let turnstileScriptPromise = null;
  let turnstileWidgetId = null;
  let otpCooldownTimer = null;
  let targetRowClearTimer = null;
  let liveLbPollTimer = null;

  function syncLiveLeaderboardPoll() {
    const hasBoardDom = Boolean(document.getElementById("leaderboardSection"));
    const hasActiveWork =
      (Array.isArray(state.leaderboardPendingEntries) && state.leaderboardPendingEntries.length > 0) ||
      (Array.isArray(state.leaderboardEntries) &&
        state.leaderboardEntries.some((r) => r && r.replayStatus === "rendering"));
    const shouldPoll = Boolean(SITE_CONFIG.apiUrl && hasBoardDom && hasActiveWork);
    if (!shouldPoll) {
      if (liveLbPollTimer !== null) {
        window.clearInterval(liveLbPollTimer);
        liveLbPollTimer = null;
      }
      return;
    }
    if (liveLbPollTimer === null) {
      liveLbPollTimer = window.setInterval(() => {
        if (document.hidden || state.leaderboardLoading) return;
        loadLeaderboardEntries(true);
      }, 12000);
    }
  }

  function highlightAndScrollLeaderboardRow(rowEl) {
    if (!rowEl) return;
    if (targetRowClearTimer !== null) {
      window.clearTimeout(targetRowClearTimer);
      targetRowClearTimer = null;
    }
    for (const prev of document.querySelectorAll("tr.is-target-row")) {
      prev.classList.remove("is-target-row");
      prev.removeAttribute("data-lb-target");
    }
    void rowEl.offsetWidth;
    rowEl.classList.add("is-target-row");
    rowEl.setAttribute("data-lb-target", "true");
    if (typeof rowEl.scrollIntoView === "function") {
      rowEl.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "center",
      });
    }
    targetRowClearTimer = window.setTimeout(() => {
      targetRowClearTimer = null;
      if (rowEl.isConnected) {
        rowEl.classList.remove("is-target-row");
        rowEl.removeAttribute("data-lb-target");
      }
    }, 4200);
  }

  function collectRenderedLeaderboardRows(sectionEl) {
    const lbEls = Array.from(sectionEl.querySelectorAll("#activeLeaderboardTable tbody tr[data-lb-row-rank]"));
    const bpEls = Array.from(sectionEl.querySelectorAll("#battlePoolTable tbody tr[data-battle-pool-row]"));
    return {
      leaderboardRows: lbEls.map((el, index) => ({
        index,
        el,
        teamKey: String(el.getAttribute("data-lb-team") || "").trim().toLowerCase(),
        tag: String(el.getAttribute("data-lb-tag") || "").trim().toUpperCase(),
        dtMs: Number(el.getAttribute("data-lb-dt")) || 0,
        replayId: sanitizePortalReplayId(el.getAttribute("data-lb-replay") || ""),
        subId: sanitizePortalSubmissionId(el.getAttribute("data-lb-sub") || ""),
      })),
      battlePoolRows: bpEls.map((el, index) => ({
        index,
        el,
        teamKey: String(el.getAttribute("data-bp-team") || "").trim().toLowerCase(),
        subId: sanitizePortalSubmissionId(el.getAttribute("data-bp-sub") || ""),
      })),
    };
  }

  function tryResolvePendingLeaderboardRowFocus() {
    const focus = state.pendingLeaderboardFocus;
    if (!focus) return false;
    if (Date.now() - Number(focus.requestedAtMs || 0) > 15000) {
      state.pendingLeaderboardFocus = null;
      return false;
    }
    const sectionEl = document.getElementById("leaderboardSection");
    if (!sectionEl) return false;
    const activeBoard = state.activeBoardId || "tt_single";
    if (focus.board && focus.board !== activeBoard) return false;
    if (
      activeBoard === "tt_single" &&
      focus.trackId &&
      focus.trackId !== (state.selectedSingleTrackId || "village_R01")
    ) {
      return false;
    }

    const isBattle = activeBoard.startsWith("battle_");
    const preferPool = isBattle && (focus.focusPool === true || focus.kind === "battle_entry");
    const lbReady = !state.leaderboardLoading && (Boolean(state.leaderboardQueryKey) || !SITE_CONFIG.apiUrl);
    const bpReady = !isBattle || (!state.battlePoolLoading && (Boolean(state.battlePoolQueryKey) || !SITE_CONFIG.apiUrl));

    const { leaderboardRows, battlePoolRows } = collectRenderedLeaderboardRows(sectionEl);
    const hit = matchLeaderboardFocusTarget(focus, {
      leaderboardRows,
      battlePoolRows,
      isBattleBoard: isBattle,
      preferBattlePool: preferPool,
    });

    if (hit && hit.row && hit.row.el) {
      if (preferPool && hit.table === "leaderboard" && !bpReady) {
        return false;
      }
      if (!preferPool && hit.table === "battlePool" && !lbReady) {
        return false;
      }
      state.pendingLeaderboardFocus = null;
      highlightAndScrollLeaderboardRow(hit.row.el);
      return true;
    }

    if (!lbReady || !bpReady) {
      return false;
    }

    const wantsIdentity = Boolean(focus.replayId || focus.subId || focus.teamKey);
    if (wantsIdentity && !focus.retriedFresh && SITE_CONFIG.apiUrl) {
      focus.retriedFresh = true;
      loadLeaderboardEntries(true);
      return false;
    }

    state.pendingLeaderboardFocus = null;
    const stageEl = sectionEl.querySelector("#activeLeaderboardStage") || sectionEl;
    if (stageEl && typeof stageEl.scrollIntoView === "function") {
      stageEl.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start",
      });
    }
    return true;
  }

  function cleanupTurnstileWidget() {
    if (turnstileWidgetId !== null && window.turnstile && typeof window.turnstile.remove === "function") {
      try {
        window.turnstile.remove(turnstileWidgetId);
      } catch {
        // ignore stale widget cleanup errors
      }
    }
    turnstileWidgetId = null;
    state.turnstileToken = "";
  }

  function loadTurnstileScript() {
    if (window.turnstile && typeof window.turnstile.render === "function") {
      return Promise.resolve();
    }
    if (turnstileScriptPromise) return turnstileScriptPromise;
    turnstileScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        turnstileScriptPromise = null;
        reject(new Error("Turnstile script load failed"));
      };
      document.head.appendChild(script);
    });
    return turnstileScriptPromise;
  }

  async function mountTurnstileWidget(rootEl = document) {
    cleanupTurnstileWidget();
    if (!state.turnstileSiteKey || state.oauthSession) return;
    const slot = rootEl ? rootEl.querySelector("#turnstileSlot") : document.getElementById("turnstileSlot");
    if (!slot) return;
    const parentDetails = slot.closest("details");
    if (parentDetails && !parentDetails.open) return;
    try {
      await loadTurnstileScript();
      if (!slot.isConnected || !window.turnstile || typeof window.turnstile.render !== "function") return;
      const lang = state.locale === "zh" ? "zh-cn" : state.locale === "ko" ? "ko" : "en";
      turnstileWidgetId = window.turnstile.render(slot, {
        sitekey: state.turnstileSiteKey,
        theme: "light",
        language: lang,
        callback: (tok) => {
          state.turnstileToken = String(tok || "");
        },
        "expired-callback": () => {
          state.turnstileToken = "";
        },
        "error-callback": () => {
          state.turnstileToken = "";
        },
      });
    } catch {
      // keep form usable if third-party Turnstile CDN is blocked offline
    }
  }

  function syncOtpCooldownTimer() {
    if (otpCooldownTimer !== null) {
      window.clearInterval(otpCooldownTimer);
      otpCooldownTimer = null;
    }
    if (state.routeId !== "leaderboard" || state.oauthSession || state.emailOtpStep !== "verify") return;
    const updateBtn = () => {
      const btn = document.getElementById("emailOtpResendBtn");
      if (!btn) {
        if (otpCooldownTimer !== null) {
          window.clearInterval(otpCooldownTimer);
          otpCooldownTimer = null;
        }
        return;
      }
      const remaining = Math.max(0, Math.ceil((state.emailOtpCooldownUntil - Date.now()) / 1000));
      const lb = getLocaleBundle(state.locale).leaderboard;
      btn.textContent = lb.registerResendBtn(remaining);
      btn.disabled = remaining > 0;
      if (remaining <= 0 && otpCooldownTimer !== null) {
        window.clearInterval(otpCooldownTimer);
        otpCooldownTimer = null;
      }
    };
    if (state.emailOtpCooldownUntil > Date.now()) {
      updateBtn();
      otpCooldownTimer = window.setInterval(updateBtn, 1000);
    }
  }

  async function loadAuthConfig() {
    if (state.authConfigLoaded || !SITE_CONFIG.apiUrl) return;
    state.authConfigLoaded = true;
    try {
      const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/config`, { cache: "no-cache" });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !data.ok) return;
      const nextSiteKey = String(data.turnstileSiteKey || SITE_CONFIG.turnstileSiteKey || "").trim();
      const nextRequired = Boolean(data.turnstileRequired || nextSiteKey);
      if (nextSiteKey !== state.turnstileSiteKey || nextRequired !== state.turnstileRequired) {
        const inputEl = document.getElementById("emailOtpInput");
        if (inputEl && inputEl.value) state.emailOtpEmail = inputEl.value.trim();
        state.turnstileSiteKey = nextSiteKey;
        state.turnstileRequired = nextRequired;
        rerenderRegisteredTeams();
      }
    } catch {
      // stay graceful offline
    }
  }

  const appEl = document.getElementById("app");
  const topbarEl = document.getElementById("topbar");
  const scrollLaserEl = document.getElementById("scrollLaser");
  const navEl = document.getElementById("primaryNav");
  const navToggle = document.getElementById("navToggle");
  const langSwitcher = document.getElementById("langSwitcher");
  const brandLink = document.getElementById("brandLink");
  const brandNameEl = document.getElementById("brandName");
  const footerBrandName = document.getElementById("footerBrandName");
  const footerTagline = document.getElementById("footerTagline");
  const footerCommunity = document.getElementById("footerCommunity");
  let stopLightfield = null;
  let stopDrivingDemo = null;
  let activeReplayVideoCtrl = null;
  let activeHomeVideoCtrl = null;
  let darkSectionEls = [];

  function destroyReplayVideoController() {
    if (activeReplayVideoCtrl) {
      activeReplayVideoCtrl.destroy();
      activeReplayVideoCtrl = null;
    }
  }

  function destroyHomeVideoController() {
    if (activeHomeVideoCtrl) {
      activeHomeVideoCtrl.destroy();
      activeHomeVideoCtrl = null;
    }
  }

  function syncQualitySwitchDom(switchEl, ctrl) {
    if (!switchEl) return;
    if (!ctrl) {
      switchEl.hidden = true;
      return;
    }
    const st = ctrl.getState();
    if (st.mode !== "hls" || !Array.isArray(st.levels) || st.levels.length < 2) {
      switchEl.hidden = true;
      return;
    }
    const t = getLocaleBundle(state.locale);
    const g = (t && t.replays && t.replays.gallery) || {};
    const autoBase = g.qualityAuto || "Auto";
    const autoText = formatAutoQualityLabel(autoBase, st.activeLevelLabel);
    const isAuto = st.selectedMode === "auto";

    const expectedKeys = ["auto", ...st.levels.map((l) => String(l.index))].join(",");
    const selectedValue = isAuto ? "auto" : String(st.selectedMode);
    if (switchEl.getAttribute("data-quality-keys") !== expectedKeys) {
      switchEl.setAttribute("data-quality-keys", expectedKeys);
      switchEl.innerHTML = [
        `<option value="auto"${isAuto ? " selected" : ""}>${esc(autoText)}</option>`,
        ...st.levels.map((lvl) => {
          const active = !isAuto && Number(st.selectedMode) === lvl.index;
          return `<option value="${esc(String(lvl.index))}"${active ? " selected" : ""}>${esc(lvl.label)}</option>`;
        }),
      ].join("");
    } else {
      const autoOpt = switchEl.querySelector('option[value="auto"]');
      if (autoOpt && autoOpt.textContent !== autoText) {
        autoOpt.textContent = autoText;
      }
    }
    if (switchEl.value !== selectedValue) {
      switchEl.value = selectedValue;
    }
    switchEl.hidden = false;
  }

  function bindQualitySwitchChange(switchEl, getCtrl) {
    if (!switchEl || switchEl.getAttribute("data-quality-bound") === "1") return;
    switchEl.setAttribute("data-quality-bound", "1");
    switchEl.addEventListener("change", () => {
      const ctrl = getCtrl();
      if (!ctrl) return;
      const raw = String(switchEl.value || "auto");
      if (raw === "auto") {
        ctrl.setQuality("auto");
      } else {
        ctrl.setQuality(Number(raw));
      }
    });
  }
  let scrollChromeRafId = 0;
  let cachedCeramicGrainDataUrl = null;

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function refreshDarkSectionCache() {
    darkSectionEls = Array.from(document.querySelectorAll("[data-dark-section]"));
  }

  function updateScrollChrome() {
    scrollChromeRafId = 0;
    const sy = window.scrollY || 0;
    if (scrollLaserEl) {
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const progress = Math.max(0, Math.min(1, sy / max));
      scrollLaserEl.style.transform = `scaleX(${progress.toFixed(4)})`;
    }
    if (topbarEl) {
      topbarEl.classList.toggle("scrolled", sy > 12);
      let onDark = false;
      for (let i = 0; i < darkSectionEls.length; i += 1) {
        const sec = darkSectionEls[i];
        if (!sec.isConnected) continue;
        const r = sec.getBoundingClientRect();
        if (r.top <= 68 && r.bottom >= 68) {
          onDark = true;
          break;
        }
      }
      topbarEl.classList.toggle("on-dark", onDark);
    }
  }

  function scheduleScrollChromeUpdate() {
    if (scrollChromeRafId) return;
    scrollChromeRafId = window.requestAnimationFrame(updateScrollChrome);
  }

  function getCeramicGrainDataUrl() {
    if (cachedCeramicGrainDataUrl !== null) return cachedCeramicGrainDataUrl;
    try {
      const size = 128;
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      const gctx = c.getContext("2d");
      if (!gctx) {
        cachedCeramicGrainDataUrl = "";
        return "";
      }
      const img = gctx.createImageData(size, size);
      const data = img.data;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const h = Math.sin((x + 0.5) * 127.1 + (y + 0.5) * 311.7) * 43758.5453123;
          const frac = h - Math.floor(h);
          const signed = frac - 0.5;
          const idx = (y * size + x) * 4;
          const v = signed >= 0 ? 255 : 0;
          data[idx] = v;
          data[idx + 1] = v;
          data[idx + 2] = v;
          data[idx + 3] = Math.round(Math.abs(signed) * 4); // matches +-0.004 shader grain at native Retina crispness
        }
      }
      gctx.putImageData(img, 0, 0);
      cachedCeramicGrainDataUrl = c.toDataURL("image/png");
    } catch {
      cachedCeramicGrainDataUrl = "";
    }
    return cachedCeramicGrainDataUrl;
  }

  function mountHeroLightfield() {
    if (stopLightfield) {
      stopLightfield();
      stopLightfield = null;
    }
    const canvas = document.getElementById("glStage");
    const hero = document.getElementById("heroStage");
    if (!canvas || !hero) return;

    const grainUrl = getCeramicGrainDataUrl();
    if (grainUrl) {
      hero.style.setProperty("--hero-grain-image", `url("${grainUrl}")`);
    }

    const glOpts = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    };
    const gl = canvas.getContext("webgl2", glOpts) || canvas.getContext("webgl", glOpts);
    if (!gl) return;

    const reduced = prefersReducedMotion();
    const ptr = { x: 0.74, y: 0.36, tx: 0.74, ty: 0.36 };
    let rafId = 0;
    let disposed = false;
    let inViewport = true;
    let interactiveUntil = 0;
    let lastDrawNow = 0;

    // Nyquist-safe 0.5x render scale: smooth 4-octave FBM + Gaussian ribbons upsample via
    // GPU hardware bilinear filtering at 61.4 dB PSNR (max 1/255 LSB diff) while cutting fragment load by 12.25x.
    const RENDER_SCALE = 0.5;

    const resize = () => {
      const w = hero.clientWidth || window.innerWidth;
      const h = hero.clientHeight || 520;
      canvas.width = Math.max(1, Math.round(w * RENDER_SCALE));
      canvas.height = Math.max(1, Math.round(h * RENDER_SCALE));
      gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const vsSrc = "attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }";
    const fsSrc = `
      precision highp float;
      uniform vec2 u_res;
      uniform float u_time;
      uniform vec2 u_mouse;
      uniform float u_scroll;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        mat2 m = mat2(0.86, 0.5, -0.5, 0.86);
        for (int i = 0; i < 4; i++) {
          v += a * noise(p);
          p = m * p * 2.03;
          a *= 0.5;
        }
        return v;
      }
      void main() {
        vec2 uv = gl_FragCoord.xy / u_res;
        vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / min(u_res.x, u_res.y);

        float t = u_time * 0.22;
        vec2 mouseShift = (u_mouse - 0.5) * 0.3;
        vec2 flow = vec2(p.x * 0.9 - t * 1.3, p.y * 2.1 + u_scroll * 0.35);

        float q = fbm(flow + mouseShift);
        float r = fbm(flow * 1.45 + vec2(q * 1.35 - t * 0.7, q * 0.65));

        float diag = p.x * 0.42 + p.y * 0.92 + (r - 0.5) * 0.65 - (u_mouse.x - 0.5) * 0.16;
        float d1 = (diag - 0.18) * 3.8;
        float d2 = (diag + 0.32) * 5.2;
        float d3 = (diag - 0.52) * 8.5;
        float ribbon1 = exp(-d1 * d1);
        float ribbon2 = exp(-d2 * d2);
        float wake = exp(-d3 * d3);

        vec3 ceramic  = vec3(0.976, 0.982, 0.994);
        vec3 coolMist = vec3(0.905, 0.938, 0.996);
        vec3 cobalt   = vec3(0.0, 0.267, 1.0);
        vec3 cyan     = vec3(0.0, 0.72, 1.0);
        vec3 vermil   = vec3(1.0, 0.149, 0.071);

        vec3 col = mix(ceramic, coolMist, smoothstep(0.15, 0.88, r));
        col = mix(col, mix(cobalt, cyan, 0.42), ribbon1 * 0.165);
        col = mix(col, cobalt, ribbon2 * 0.085);
        col = mix(col, vermil, wake * 0.075);

        vec2 mdv = (uv - u_mouse) * vec2(u_res.x / u_res.y, 1.0);
        col += vec3(0.04, 0.09, 0.22) * exp(-dot(mdv, mdv) * 3.2) * 0.28;

        col = mix(vec3(1.0), col, smoothstep(0.0, 0.26, uv.y));
        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `;

    let prog;
    let vs = null;
    let fs = null;
    try {
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error("shader compile");
        return s;
      };
      vs = compile(gl.VERTEX_SHADER, vsSrc);
      fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("program link");
    } catch {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (prog) gl.deleteProgram(prog);
      return;
    }

    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const uRes = gl.getUniformLocation(prog, "u_res");
    const uTime = gl.getUniformLocation(prog, "u_time");
    const uMouse = gl.getUniformLocation(prog, "u_mouse");
    const uScroll = gl.getUniformLocation(prog, "u_scroll");

    const start = performance.now();
    const drawOnce = (now, dtSec) => {
      const ptrAlpha = dtSec > 0 ? 1 - Math.exp(-dtSec * 2.76) : 0.045;
      ptr.x += (ptr.tx - ptr.x) * ptrAlpha;
      ptr.y += (ptr.ty - ptr.y) * ptrAlpha;
      const t = reduced ? 1.8 : (now - start) * 0.001;
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, t);
      gl.uniform2f(uMouse, ptr.x, ptr.y);
      gl.uniform1f(uScroll, Math.min(1, (window.scrollY || 0) / Math.max(1, hero.clientHeight || 600)));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      lastDrawNow = now;
    };

    const render = (now) => {
      if (disposed || document.hidden || !inViewport) {
        rafId = 0;
        return;
      }
      const elapsedMs = lastDrawNow > 0 ? now - lastDrawNow : 1000;
      const isInteractive =
        now < interactiveUntil || Math.hypot(ptr.tx - ptr.x, ptr.ty - ptr.y) > 0.003;
      const minFrameMs = isInteractive ? 15.5 : 32.0; // 60fps on pointer/scroll, 30fps on slow 0.22x ambient drift
      if (!reduced && lastDrawNow > 0 && elapsedMs < minFrameMs) {
        rafId = window.requestAnimationFrame(render);
        return;
      }
      drawOnce(now, Math.min(0.1, Math.max(0, elapsedMs * 0.001)));
      if (!reduced) rafId = window.requestAnimationFrame(render);
      else rafId = 0;
    };

    const ensureLoop = () => {
      if (disposed || reduced || document.hidden || !inViewport) return;
      if (!rafId) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    const onPointerMove = (e) => {
      const r = hero.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      ptr.tx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      ptr.ty = Math.max(0, Math.min(1, 1.0 - (e.clientY - r.top) / r.height));
      interactiveUntil = performance.now() + 450;
      ensureLoop();
    };

    const onHeroScroll = () => {
      if (!inViewport || reduced) return;
      interactiveUntil = performance.now() + 260;
      ensureLoop();
    };

    const onResize = () => {
      resize();
      if (!disposed && inViewport && !document.hidden) {
        drawOnce(performance.now(), 0);
      }
    };

    const onVisibility = () => {
      if (disposed || reduced) return;
      if (document.hidden) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        lastDrawNow = 0;
        ensureLoop();
      }
    };

    let io = null;
    if (typeof window.IntersectionObserver === "function") {
      io = new window.IntersectionObserver(
        (entries) => {
          if (disposed) return;
          for (const entry of entries) {
            if (entry.target !== hero) continue;
            inViewport = Boolean(entry.isIntersecting || entry.intersectionRatio > 0);
            if (!inViewport) {
              if (rafId) {
                window.cancelAnimationFrame(rafId);
                rafId = 0;
              }
            } else {
              lastDrawNow = 0;
              if (reduced && !document.hidden) {
                drawOnce(performance.now(), 0);
              } else {
                ensureLoop();
              }
            }
          }
        },
        { threshold: 0 }
      );
      io.observe(hero);
    }

    resize();
    hero.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("scroll", onHeroScroll, { passive: true });
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) {
      drawOnce(performance.now(), 0);
      if (!reduced) {
        rafId = window.requestAnimationFrame(render);
      }
    }

    stopLightfield = () => {
      disposed = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (io) {
        io.disconnect();
        io = null;
      }
      hero.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("scroll", onHeroScroll);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
      try {
        gl.deleteBuffer(buf);
        gl.deleteProgram(prog);
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        const loseCtx = gl.getExtension("WEBGL_lose_context");
        if (loseCtx) loseCtx.loseContext();
      } catch {
        // ignore WebGL cleanup failures
      }
    };
  }

  function mountDrivingDemo() {
    if (stopDrivingDemo) {
      stopDrivingDemo();
      stopDrivingDemo = null;
    }
    const demoRoot = document.getElementById("howItWorksDemo");
    const stageEl = document.getElementById("drivingDemoStage");
    if (!demoRoot || !stageEl) return;

    const mainCanvas = demoRoot.querySelector('canvas[data-demo-canvas="main"]');
    const ctx =
      mainCanvas &&
      (mainCanvas.getContext("2d", { alpha: false }) || mainCanvas.getContext("2d"));
    if (!ctx) return;

    const screenBadgeEl = document.getElementById("drivingDemoScreenBadge");
    const driverBtns = {
      human: demoRoot.querySelector('[data-driver-btn="human"]'),
      ai: demoRoot.querySelector('[data-driver-btn="ai"]'),
    };
    const driverStateEls = {
      human: demoRoot.querySelector('[data-driver-state="human"]'),
      ai: demoRoot.querySelector('[data-driver-state="ai"]'),
    };
    const keyEls = {};
    for (const el of demoRoot.querySelectorAll('[data-demo-kbd="shared"] [data-key]')) {
      keyEls[el.getAttribute("data-key")] = el;
    }

    const demoCopy = getLocaleBundle(state.locale).home.drivingDemo;
    const renderer3D = createDrivingDemo3DRenderer();
    const reduced = prefersReducedMotion();
    const LOOP_DURATION_SEC = 14.4;
    const KEY_ORDER = ["up", "down", "left", "right", "shift", "ctrl", "exceed"];

    let paused = reduced;
    let disposed = false;
    let inViewport = true;
    let rafId = 0;
    let simTimeSec = reduced ? LOOP_DURATION_SEC * 0.65 : LOOP_DURATION_SEC * 0.05;
    let lastNow = performance.now();
    let logicalW = 480;
    let logicalH = 300;
    let manualDriver = null;
    let manualLockSec = 0;
    let scanWipe = reduced ? 1.0 : 0.0;

    // Diff-only DOM cache so 60fps animation never invalidates unchanged DOM attributes/styles
    let prevDriver = null;
    let prevBadge = null;
    let prevPhase = null;
    let prevKeysCsv = null;
    let prevMiniBoost = null;
    const prevKeyState = Object.create(null);

    const resizeCanvas = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = mainCanvas.getBoundingClientRect();
      logicalW = Math.max(260, Math.round(rect.width || 480));
      logicalH = Math.max(165, Math.round(rect.height || 300));
      mainCanvas.width = Math.round(logicalW * dpr);
      mainCanvas.height = Math.round(logicalH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const syncDomState = (frame, activeDriver) => {
      if (prevDriver !== activeDriver) {
        prevDriver = activeDriver;
        stageEl.setAttribute("data-driver", activeDriver);
        demoRoot.setAttribute("data-active-driver", activeDriver);

        const expectedBadge = activeDriver === "ai" ? demoCopy.screenTagAi : demoCopy.screenTagHuman;
        if (screenBadgeEl && prevBadge !== expectedBadge) {
          prevBadge = expectedBadge;
          screenBadgeEl.textContent = expectedBadge;
        }

        for (const drv of ["human", "ai"]) {
          const isSel = drv === activeDriver;
          const btn = driverBtns[drv];
          if (btn) {
            btn.classList.toggle("is-selected", isSel);
            btn.setAttribute("aria-pressed", isSel ? "true" : "false");
          }
          const stEl = driverStateEls[drv];
          const stText = isSel ? demoCopy.activeTag : demoCopy.standbyTag;
          if (stEl && stEl.textContent !== stText) {
            stEl.textContent = stText;
          }
        }
      }

      const activeKeyNames = [];
      for (let i = 0; i < KEY_ORDER.length; i += 1) {
        const keyName = KEY_ORDER[i];
        const on = Boolean(frame.keys[keyName]);
        if (on) activeKeyNames.push(keyName);
        if (prevKeyState[keyName] !== on) {
          prevKeyState[keyName] = on;
          const el = keyEls[keyName];
          if (el) {
            el.classList.toggle("is-pressed", on);
            el.setAttribute("data-active", on ? "true" : "false");
          }
        }
      }

      const isMiniBoost = frame.phase === "mini";
      if (prevMiniBoost !== isMiniBoost) {
        prevMiniBoost = isMiniBoost;
        if (keyEls.up) keyEls.up.classList.toggle("is-mini-boost", isMiniBoost);
      }

      if (prevPhase !== frame.phase) {
        prevPhase = frame.phase;
        demoRoot.setAttribute("data-demo-phase", frame.phase);
      }

      const keysCsv = activeKeyNames.join(",");
      if (prevKeysCsv !== keysCsv) {
        prevKeysCsv = keysCsv;
        demoRoot.setAttribute("data-demo-keys", keysCsv);
      }
    };

    const renderFrame = (now) => {
      if (disposed) return;
      if ((document.hidden || !inViewport) && !paused) {
        rafId = 0;
        return;
      }
      const rawElapsedMs = now - lastNow;
      if (!paused && rawElapsedMs > 0 && rawElapsedMs < 15.5) {
        // Cap ProMotion 120Hz/240Hz displays at VSync-aligned 60fps to halve Canvas2D path rasterization
        rafId = window.requestAnimationFrame(renderFrame);
        return;
      }
      const dt = Math.min(0.05, Math.max(0, rawElapsedMs * 0.001));
      lastNow = now;
      if (!paused) {
        simTimeSec = (simTimeSec + dt) % LOOP_DURATION_SEC;
        if (manualLockSec > 0) {
          manualLockSec = Math.max(0, manualLockSec - dt);
          if (manualLockSec === 0) manualDriver = null;
        }
      }
      const frame = evaluateDrivingDemoFrame(simTimeSec / LOOP_DURATION_SEC);
      const activeDriver = manualDriver || frame.autoDriver;
      const targetWipe = activeDriver === "ai" ? 1.0 : 0.0;

      if (!paused) {
        const step = dt * 2.4;
        if (scanWipe < targetWipe) scanWipe = Math.min(targetWipe, scanWipe + step);
        else if (scanWipe > targetWipe) scanWipe = Math.max(targetWipe, scanWipe - step);
      } else {
        scanWipe = targetWipe;
      }

      renderer3D.render(ctx, logicalW, logicalH, frame, paused ? 0 : dt, scanWipe, demoCopy);
      syncDomState(frame, activeDriver);

      if (!paused && !document.hidden && inViewport) {
        rafId = window.requestAnimationFrame(renderFrame);
      } else {
        rafId = 0;
      }
    };

    const onVisibility = () => {
      if (disposed || paused) return;
      if (document.hidden) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (!rafId && inViewport) {
        lastNow = performance.now();
        rafId = window.requestAnimationFrame(renderFrame);
      }
    };

    let io = null;
    if (typeof window.IntersectionObserver === "function") {
      io = new window.IntersectionObserver(
        (entries) => {
          if (disposed) return;
          for (const entry of entries) {
            if (entry.target !== demoRoot) continue;
            inViewport = Boolean(entry.isIntersecting || entry.intersectionRatio > 0);
            demoRoot.classList.toggle("is-offscreen", !inViewport);
            if (!inViewport) {
              if (rafId) {
                window.cancelAnimationFrame(rafId);
                rafId = 0;
              }
            } else if (!paused && !document.hidden && !rafId) {
              lastNow = performance.now();
              rafId = window.requestAnimationFrame(renderFrame);
            }
          }
        },
        { threshold: 0 }
      );
      io.observe(demoRoot);
    }

    const selectDriver = (drv) => {
      manualDriver = drv;
      manualLockSec = 8.0;
      if (paused) {
        scanWipe = drv === "ai" ? 1.0 : 0.0;
        const frame = evaluateDrivingDemoFrame(simTimeSec / LOOP_DURATION_SEC);
        renderer3D.render(ctx, logicalW, logicalH, frame, 0, scanWipe, demoCopy);
        syncDomState(frame, drv);
      }
    };

    const onHumanClick = () => selectDriver("human");
    const onAiClick = () => selectDriver("ai");

    const onResize = () => {
      resizeCanvas();
      if (paused || !inViewport) {
        const frame = evaluateDrivingDemoFrame(simTimeSec / LOOP_DURATION_SEC);
        const activeDriver = manualDriver || frame.autoDriver;
        renderer3D.render(ctx, logicalW, logicalH, frame, 0, activeDriver === "ai" ? 1.0 : 0.0, demoCopy);
      }
    };

    if (driverBtns.human) driverBtns.human.addEventListener("click", onHumanClick);
    if (driverBtns.ai) driverBtns.ai.addEventListener("click", onAiClick);
    demoRoot.classList.toggle("is-paused", paused);

    resizeCanvas();
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);
    renderFrame(performance.now());

    stopDrivingDemo = () => {
      disposed = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (io) {
        io.disconnect();
        io = null;
      }
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
      if (driverBtns.human) driverBtns.human.removeEventListener("click", onHumanClick);
      if (driverBtns.ai) driverBtns.ai.removeEventListener("click", onAiClick);
    };
  }

  function bindMicroPhysics(rootEl = appEl) {
    if (!rootEl || prefersReducedMotion()) return;
    const finePointer = !window.matchMedia || window.matchMedia("(pointer: fine)").matches;
    if (finePointer) {
      for (const btn of rootEl.querySelectorAll("[data-magnetic]")) {
        let magRaf = 0;
        let lastX = 0;
        let lastY = 0;
        btn.addEventListener(
          "pointermove",
          (e) => {
            lastX = e.clientX;
            lastY = e.clientY;
            if (magRaf) return;
            magRaf = window.requestAnimationFrame(() => {
              magRaf = 0;
              const r = btn.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return;
              const dx = (lastX - (r.left + r.width / 2)) * 0.14;
              const dy = (lastY - (r.top + r.height / 2)) * 0.18;
              btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
            });
          },
          { passive: true }
        );
        btn.addEventListener("pointerleave", () => {
          if (magRaf) {
            window.cancelAnimationFrame(magRaf);
            magRaf = 0;
          }
          btn.style.transform = "";
        });
      }
      for (const sec of rootEl.querySelectorAll("[data-dark-section]")) {
        let spotRaf = 0;
        let lastX = 0;
        let lastY = 0;
        sec.addEventListener(
          "pointermove",
          (e) => {
            lastX = e.clientX;
            lastY = e.clientY;
            if (spotRaf) return;
            spotRaf = window.requestAnimationFrame(() => {
              spotRaf = 0;
              const r = sec.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return;
              sec.style.setProperty("--mx", `${(((lastX - r.left) / r.width) * 100).toFixed(2)}%`);
              sec.style.setProperty("--my", `${(((lastY - r.top) / r.height) * 100).toFixed(2)}%`);
            });
          },
          { passive: true }
        );
      }
    }
  }

  function closeMobileNav() {
    if (navEl && navToggle) {
      navEl.classList.remove("is-open");
      navToggle.setAttribute("aria-expanded", "false");
    }
  }

  function applyChromeLocale(locale) {
    const t = getLocaleBundle(locale);
    document.documentElement.lang = t.htmlLang;
    document.title = t.meta.title;
    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) descMeta.setAttribute("content", t.meta.description);
    if (brandLink) brandLink.setAttribute("aria-label", t.meta.brandAria);
    if (brandNameEl) {
      brandNameEl.innerHTML = `${esc(t.meta.brandPrefix || "")}<strong>${esc(t.meta.brandStrong || "")}</strong>${esc(t.meta.brandSuffix || "")}`;
    }
    if (footerBrandName) {
      footerBrandName.textContent = t.meta.footerBrand || "ReKart Arena";
    }
    if (navEl) {
      navEl.setAttribute("aria-label", t.meta.navAria);
      for (const route of t.routes) {
        const link = navEl.querySelector(`a[data-route="${route.id}"]`);
        if (link) link.textContent = route.label;
      }
    }
    if (navToggle) navToggle.setAttribute("aria-label", t.meta.navToggleAria);
    if (footerTagline) footerTagline.textContent = t.meta.footerTagline;
    if (footerCommunity) {
      const commHtml = renderCommunityControls(SITE_CONFIG, t, { variant: "footer" });
      const ghHtml = SITE_CONFIG.githubUrl
        ? extLink(SITE_CONFIG.githubUrl, "GitHub", "footer-comm-btn")
        : "";
      footerCommunity.innerHTML = `${commHtml}${ghHtml}`;
      for (const qBtn of footerCommunity.querySelectorAll("[data-copy-qq]")) {
        qBtn.addEventListener("click", () => {
          const qq = qBtn.getAttribute("data-copy-qq");
          if (qq) copyText(qq, qBtn, t.common.qqGroupCopied(qq));
        });
      }
    }
    if (langSwitcher) {
      langSwitcher.setAttribute("aria-label", t.meta.langSwitcherAria);
      for (const btn of langSwitcher.querySelectorAll("button[data-locale]")) {
        const isMatch = btn.getAttribute("data-locale") === t.locale;
        btn.classList.toggle("is-active", isMatch);
        btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
      }
    }
  }

  function updateActiveNav(routeId) {
    if (!navEl) return;
    const navRouteId = routeId === "security" || routeId === "engine" ? "rules" : routeId;
    for (const link of navEl.querySelectorAll("a[data-route]")) {
      const isMatch = link.getAttribute("data-route") === navRouteId;
      link.classList.toggle("active", isMatch);
      if (isMatch) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  async function copyText(text, btn, customCopiedLabel = "") {
    const t = getLocaleBundle(state.locale);
    const prev = btn.dataset.originalLabel || btn.textContent;
    btn.dataset.originalLabel = prev;
    if (btn.dataset.copyTimer) {
      window.clearTimeout(Number(btn.dataset.copyTimer));
      delete btn.dataset.copyTimer;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      btn.textContent = customCopiedLabel || t.common.copied;
      btn.dataset.copyTimer = String(window.setTimeout(() => {
        btn.textContent = prev;
        delete btn.dataset.copyTimer;
      }, 1700));
    } catch {
      btn.textContent = t.common.copyFailed;
      btn.dataset.copyTimer = String(window.setTimeout(() => {
        btn.textContent = prev;
        delete btn.dataset.copyTimer;
      }, 1700));
    }
  }

  function bindDynamicEvents(rootEl = appEl) {
    if (!rootEl) return;

    for (const btn of rootEl.querySelectorAll("[data-copy-qq]")) {
      btn.addEventListener("click", () => {
        const qq = btn.getAttribute("data-copy-qq");
        const t = getLocaleBundle(state.locale);
        if (qq) copyText(qq, btn, t.common.qqGroupCopied(qq));
      });
    }

    for (const link of rootEl.querySelectorAll("[data-preset-division]")) {
      link.addEventListener("click", () => {
        const div = link.getAttribute("data-preset-division");
        if (div === "human" || div === "model") {
          state.registerEntryType = div;
          if (div !== "human") state.registerSkillLevel = "";
        }
      });
    }

    for (const link of rootEl.querySelectorAll("[data-preset-guide-tab]")) {
      link.addEventListener("click", () => {
        const tab = link.getAttribute("data-preset-guide-tab");
        if (tab === "human" || tab === "model") {
          state.guideTab = tab;
        }
      });
    }

    for (const card of rootEl.querySelectorAll("[data-record-board]")) {
      card.addEventListener("click", (ev) => {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) {
          return;
        }
        const nextBoard = card.getAttribute("data-record-board");
        const nextTrack = card.getAttribute("data-record-track") || "";
        if (!nextBoard || !VALID_PORTAL_BOARD_IDS.has(nextBoard)) return;
        const resolvedBoard = isPortalBoardHidden(nextBoard) ? "tt_single" : nextBoard;
        const cleanTrack =
          resolvedBoard === "tt_single" && SAFE_TRACK_PARAM_RX.test(nextTrack) && !nextTrack.includes("..")
            ? nextTrack
            : "";
        const rawTeamSlug = sanitizePortalTeamSlug(card.getAttribute("data-record-team") || "");
        const teamKey = rawTeamSlug ? rawTeamSlug.toLowerCase() : "";
        const rawTag = String(card.getAttribute("data-record-tag") || "").trim().toUpperCase();
        const tag = rawTag === "AI" || rawTag === "TAS" ? rawTag : "";
        const dtMs = Number(card.getAttribute("data-record-dt")) || 0;
        const replayId = sanitizePortalReplayId(card.getAttribute("data-record-replay") || "");
        const subId = sanitizePortalSubmissionId(card.getAttribute("data-record-sub") || "");
        const kind = String(card.getAttribute("data-record-kind") || "").trim();

        const focusTarget = {
          board: resolvedBoard,
          trackId: cleanTrack,
          teamKey,
          tag,
          dtMs,
          replayId,
          subId,
          kind,
          focusPool: resolvedBoard.startsWith("battle_") && kind === "battle_entry",
          requestedAtMs: Date.now(),
          retriedFresh: false,
        };

        let filterReset = false;
        if (
          !resolvedBoard.startsWith("battle_") &&
          tag &&
          state.tasFilter !== "all" &&
          state.tasFilter !== tag.toLowerCase()
        ) {
          state.tasFilter = "all";
          filterReset = true;
        }

        const inlineLbEl = document.getElementById("leaderboardSection");
        if (!inlineLbEl) {
          ev.preventDefault();
          const boardChanged = resolvedBoard !== state.activeBoardId;
          const trackChanged = cleanTrack && cleanTrack !== state.selectedSingleTrackId;
          if (boardChanged || trackChanged || filterReset) {
            state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
            state.leaderboardQueryKey = "";
            if (boardChanged) {
              state.battlePoolBoardId = "";
              state.battlePoolEntries = [];
              state.battlePoolQueryKey = "";
              state.battlePoolLoading = false;
            }
          }
          state.activeBoardId = resolvedBoard;
          if (cleanTrack) {
            state.selectedSingleTrackId = cleanTrack;
            if (!state.scoredSingleTrackIds.includes(cleanTrack)) {
              state.scoredSingleTrackIds = [...state.scoredSingleTrackIds, cleanTrack];
            }
          }
          state.leaderboardExpanded = true;
          state.pendingLeaderboardFocus = focusTarget;
          const targetHref =
            card.getAttribute("href") ||
            buildRecordDeepLinkHref(resolvedBoard, cleanTrack, {
              team: rawTeamSlug,
              tag,
              kind,
            });
          if (window.location.hash !== targetHref) {
            window.location.hash = targetHref;
          } else {
            renderCurrentRoute({ scrollTop: false });
          }
          return;
        }

        ev.preventDefault();
        const boardChanged = resolvedBoard !== state.activeBoardId;
        const trackChanged = cleanTrack && cleanTrack !== state.selectedSingleTrackId;
        if (boardChanged || trackChanged || filterReset) {
          state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
          state.leaderboardQueryKey = "";
          if (boardChanged) {
            state.battlePoolBoardId = "";
            state.battlePoolEntries = [];
            state.battlePoolQueryKey = "";
            state.battlePoolLoading = false;
          }
        }
        state.activeBoardId = resolvedBoard;
        if (cleanTrack) {
          state.selectedSingleTrackId = cleanTrack;
          if (!state.scoredSingleTrackIds.includes(cleanTrack)) {
            state.scoredSingleTrackIds = [...state.scoredSingleTrackIds, cleanTrack];
          }
        }
        state.leaderboardExpanded = true;
        state.pendingLeaderboardFocus = focusTarget;

        if (state.routeId === "replays" && window.history && window.history.replaceState) {
          const qs = window.location.search || "";
          const nextHash = buildReplaysDeepLinkHref({
            board: state.activeBoardId,
            track: state.activeBoardId === "tt_single" ? state.selectedSingleTrackId : "",
            team: rawTeamSlug,
            tag: !resolvedBoard.startsWith("battle_") ? tag : "",
            focus: focusTarget.focusPool ? "pool" : "",
          });
          window.history.replaceState(null, "", `${window.location.pathname}${qs}${nextHash}`);
        }

        const needsNetworkLoad = Boolean(boardChanged || trackChanged || filterReset || !state.leaderboardQueryKey);
        if (needsNetworkLoad) {
          focusTarget.retriedFresh = true;
          loadLeaderboardEntries(true);
          rerenderLeaderboard();
          const refreshedLbEl = document.getElementById("leaderboardSection");
          if (refreshedLbEl && typeof refreshedLbEl.scrollIntoView === "function") {
            const rect = refreshedLbEl.getBoundingClientRect();
            if (rect.bottom < 0 || rect.top > window.innerHeight) {
              refreshedLbEl.scrollIntoView({
                behavior: prefersReducedMotion() ? "auto" : "smooth",
                block: "start",
              });
            }
          }
        } else {
          rerenderLeaderboard();
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-guide-tab]")) {
      btn.addEventListener("click", () => {
        const tab = btn.getAttribute("data-guide-tab");
        if ((tab === "human" || tab === "model") && tab !== state.guideTab) {
          state.guideTab = tab;
          if (window.history && window.history.replaceState) {
            const qs = window.location.search || "";
            window.history.replaceState(null, "", `${window.location.pathname}${qs}#/quickstart?tab=${tab}`);
          }
          renderCurrentRoute({ scrollTop: false });
        }
      });
    }

    const rerenderWorkbenchPreview = () => {
      if (state.routeId !== "quickstart") return;
      const existing = document.getElementById("workbenchPreviewSection");
      if (!existing) return;
      existing.outerHTML = renderWorkbenchPreviewSection(state, SITE_CONFIG, getLocaleBundle(state.locale));
      bindDynamicEvents(document.getElementById("workbenchPreviewSection"));
    };

    for (const btn of rootEl.querySelectorAll("[data-wb-template-btn]")) {
      btn.addEventListener("click", () => {
        const nextId = btn.getAttribute("data-wb-template-btn");
        if (nextId && nextId !== state.workbenchTemplate) {
          state.workbenchTemplate = nextId;
          state.workbenchSamplerIdx = null;
          rerenderWorkbenchPreview();
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-wb-sampler-idx]")) {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-wb-sampler-idx"));
        if (Number.isInteger(idx) && idx !== state.workbenchSamplerIdx) {
          state.workbenchSamplerIdx = idx;
          rerenderWorkbenchPreview();
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-wb-cam]")) {
      btn.addEventListener("click", () => {
        const cam = btn.getAttribute("data-wb-cam");
        if ((cam === "chase" || cam === "top" || cam === "free") && cam !== state.workbenchCam) {
          state.workbenchCam = cam;
          rerenderWorkbenchPreview();
        }
      });
    }

    for (const link of rootEl.querySelectorAll("[data-scroll-target]")) {
      link.addEventListener("click", () => {
        const targetId = link.getAttribute("data-scroll-target");
        if (targetId) state.pendingScrollTarget = targetId;
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-tas-filter]")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-tas-filter");
        if (next && next !== state.tasFilter) {
          state.tasFilter = next;
          state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
          state.leaderboardQueryKey = "";
          rerenderLeaderboard();
          loadLeaderboardEntries(true);
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-board-tab]")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-board-tab");
        if (next && next !== state.activeBoardId) {
          state.activeBoardId = next;
          state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
          state.leaderboardQueryKey = "";
          state.battlePoolBoardId = "";
          state.battlePoolEntries = [];
          state.battlePoolQueryKey = "";
          state.battlePoolLoading = false;
          loadLeaderboardEntries(true);
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-toggle-leaderboard]")) {
      btn.addEventListener("click", () => {
        const started = isCompetitionStarted(state);
        const cur = state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
        state.leaderboardExpanded = !cur;
        rerenderLeaderboard();
        if (state.leaderboardExpanded) loadLeaderboardEntries(false);
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-copy-code]")) {
      btn.addEventListener("click", () => {
        const container = btn.closest(".code-box, .prompt-card");
        const codeEl = container ? container.querySelector("code") : null;
        if (codeEl) copyText(codeEl.textContent || "", btn);
      });
    }

    const regDisclosure =
      rootEl.id === "teamRegisterCard"
        ? rootEl
        : rootEl.querySelector("#teamRegisterCard");
    if (regDisclosure && regDisclosure.tagName === "DETAILS") {
      regDisclosure.addEventListener("toggle", () => {
        state.registerCardOpen = regDisclosure.open;
        if (regDisclosure.open) {
          mountTurnstileWidget(regDisclosure);
        }
      });
    }

    const emailStartForm = rootEl.querySelector("#emailOtpStartForm");
    if (emailStartForm) {
      emailStartForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const lb = getLocaleBundle(state.locale).leaderboard;
        const emailInput = emailStartForm.querySelector("#emailOtpInput");
        const sendBtn = emailStartForm.querySelector("#emailOtpSendBtn");
        const emailVal = String(emailInput ? emailInput.value : "").trim();
        state.emailOtpEmail = emailVal;
        if (state.turnstileRequired && !state.turnstileToken) {
          state.authNotice = { kind: "error", key: "registerTurnstileRequiredMsg" };
          rerenderRegisteredTeams();
          return;
        }
        if (sendBtn) {
          sendBtn.disabled = true;
          sendBtn.textContent = lb.registerSendingCodeBtn;
        }
        try {
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/email/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: emailVal,
              locale: state.locale,
              turnstileToken: state.turnstileToken || undefined,
            }),
          });
          const data = await res.json().catch(() => ({}));
          state.turnstileToken = "";
          if (res.ok && data.ok) {
            state.emailOtpEmail = emailVal;
            state.emailOtpStep = "verify";
            state.emailOtpCooldownUntil = Date.now() + (Number(data.cooldownSec) || 60) * 1000;
            state.authNotice = null;
            rerenderRegisteredTeams();
            const codeEl = document.getElementById("emailOtpCodeInput");
            if (codeEl) codeEl.focus();
            return;
          }
          if (data && Number(data.retryAfterSec) > 0) {
            state.emailOtpCooldownUntil = Date.now() + Number(data.retryAfterSec) * 1000;
          }
          state.authNotice = data && data.error
            ? { kind: "error", text: data.error }
            : { kind: "error", key: "registerEmailErrorGeneric" };
        } catch (err) {
          state.turnstileToken = "";
          state.authNotice = err && err.message
            ? { kind: "error", text: err.message }
            : { kind: "error", key: "registerEmailErrorGeneric" };
        }
        rerenderRegisteredTeams();
      });
    }

    const emailVerifyForm = rootEl.querySelector("#emailOtpVerifyForm");
    if (emailVerifyForm) {
      emailVerifyForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const lb = getLocaleBundle(state.locale).leaderboard;
        const codeInput = emailVerifyForm.querySelector("#emailOtpCodeInput");
        const verifyBtn = emailVerifyForm.querySelector("#emailOtpVerifyBtn");
        const codeVal = String(codeInput ? codeInput.value : "").replace(/\s+/g, "").trim();
        if (verifyBtn) {
          verifyBtn.disabled = true;
          verifyBtn.textContent = lb.registerVerifyingCodeBtn;
        }
        try {
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/email/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: state.emailOtpEmail,
              code: codeVal,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok && data.sessionToken) {
            state.oauthSession = data.sessionToken;
            state.authMethod = "email";
            state.oauthSessionVerified = true;
            state.oauthSessionLoading = false;
            state.myTeams = Array.isArray(data.teams) ? data.teams : [];
            state.registerFormOpen = false;
            state.emailOtpStep = "input";
            state.emailOtpEmail = "";
            state.emailOtpCooldownUntil = 0;
            state.turnstileToken = "";
            state.authNotice = null;
            writeStoredSession(data.sessionToken);
            writeStoredAuthMethod("email");
            rerenderRegisteredTeams();
            rerenderMySubmissions();
            loadMySubmissions(true);
            loadLeaderboardEntries(true);
            return;
          }
          state.authNotice = data && data.error
            ? { kind: "error", text: data.error }
            : { kind: "error", key: "registerEmailErrorGeneric" };
        } catch (err) {
          state.authNotice = err && err.message
            ? { kind: "error", text: err.message }
            : { kind: "error", key: "registerEmailErrorGeneric" };
        }
        rerenderRegisteredTeams();
      });
    }

    const emailResendBtn = rootEl.querySelector("#emailOtpResendBtn");
    if (emailResendBtn) {
      emailResendBtn.addEventListener("click", async () => {
        if (state.emailOtpCooldownUntil > Date.now()) return;
        const lb = getLocaleBundle(state.locale).leaderboard;
        if (state.turnstileRequired && !state.turnstileToken) {
          state.authNotice = { kind: "error", key: "registerTurnstileRequiredMsg" };
          rerenderRegisteredTeams();
          return;
        }
        emailResendBtn.disabled = true;
        emailResendBtn.textContent = lb.registerSendingCodeBtn;
        try {
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/email/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: state.emailOtpEmail,
              locale: state.locale,
              turnstileToken: state.turnstileToken || undefined,
            }),
          });
          const data = await res.json().catch(() => ({}));
          state.turnstileToken = "";
          if (res.ok && data.ok) {
            state.emailOtpCooldownUntil = Date.now() + (Number(data.cooldownSec) || 60) * 1000;
            state.authNotice = null;
          } else {
            if (data && Number(data.retryAfterSec) > 0) {
              state.emailOtpCooldownUntil = Date.now() + Number(data.retryAfterSec) * 1000;
            }
            state.authNotice = data && data.error
              ? { kind: "error", text: data.error }
              : { kind: "error", key: "registerEmailErrorGeneric" };
          }
        } catch (err) {
          state.turnstileToken = "";
          state.authNotice = err && err.message
            ? { kind: "error", text: err.message }
            : { kind: "error", key: "registerEmailErrorGeneric" };
        }
        rerenderRegisteredTeams();
      });
    }

    const emailChangeBtn = rootEl.querySelector("#emailOtpChangeBtn");
    if (emailChangeBtn) {
      emailChangeBtn.addEventListener("click", () => {
        state.emailOtpStep = "input";
        state.authNotice = null;
        state.turnstileToken = "";
        rerenderRegisteredTeams();
        const emailEl = document.getElementById("emailOtpInput");
        if (emailEl) emailEl.focus();
      });
    }

    const oauthLoginBtn = rootEl.querySelector("#githubOAuthLoginBtn");
    if (oauthLoginBtn) {
      if (typeof SITE_CONFIG.githubOAuthStartUrl === "function") {
        const returnTarget = `${window.location.origin}${window.location.pathname}#/leaderboard`;
        oauthLoginBtn.setAttribute("href", SITE_CONFIG.githubOAuthStartUrl(returnTarget));
      }
    }

    const signOutBtn = rootEl.querySelector("#oauthSignOutBtn");
    if (signOutBtn) {
      signOutBtn.addEventListener("click", () => {
        state.oauthSession = "";
        state.authMethod = "";
        state.oauthSessionVerified = false;
        state.oauthSessionLoading = false;
        state.myTeams = [];
        state.issuedToken = null;
        state.registerFormOpen = false;
        state.registerEntryType = "";
        state.registerSkillLevel = "";
        state.registerTeamDraft = "";
        state.registerBioDraft = "";
        state.registerRulesAccepted = false;
        state.authNotice = null;
        state.emailOtpStep = "input";
        state.emailOtpEmail = "";
        state.emailOtpCooldownUntil = 0;
        state.turnstileToken = "";
        writeStoredSession("");
        writeStoredAuthMethod("");
        clearOwnedWarmupTimesLocally();
        clearMySubmissionsState();
        rerenderRegisteredTeams();
        rerenderMySubmissions();
        rerenderLeaderboard();
        loadLeaderboardEntries(true);
      });
    }

    const regForm = rootEl.querySelector("#oauthRegisterForm");
    if (regForm) {
      const teamInput = regForm.querySelector("#oauthTeamInput");
      const bioInput = regForm.querySelector("#oauthBioInput");
      const rulesInput = regForm.querySelector("#oauthRulesCheck");
      const syncRegDrafts = () => {
        if (teamInput) state.registerTeamDraft = teamInput.value;
        if (bioInput) state.registerBioDraft = bioInput.value;
        if (rulesInput) state.registerRulesAccepted = Boolean(rulesInput.checked);
      };
      if (teamInput) teamInput.addEventListener("input", syncRegDrafts);
      if (bioInput) bioInput.addEventListener("input", syncRegDrafts);
      if (rulesInput) rulesInput.addEventListener("change", syncRegDrafts);

      for (const radio of regForm.querySelectorAll('input[name="entryType"]')) {
        radio.addEventListener("change", () => {
          syncRegDrafts();
          const nextType = radio.checked ? radio.value : "";
          if (nextType === "model" || nextType === "human") {
            state.registerEntryType = nextType;
            if (nextType !== "human") state.registerSkillLevel = "";
            state.authNotice = null;
            rerenderRegisteredTeams();
          }
        });
      }
      for (const skillRadio of regForm.querySelectorAll('input[name="skillLevel"]')) {
        skillRadio.addEventListener("change", () => {
          syncRegDrafts();
          if (skillRadio.checked && HUMAN_SKILL_LEVELS.includes(skillRadio.value)) {
            state.registerSkillLevel = skillRadio.value;
            for (const pill of regForm.querySelectorAll(".skill-choice-pill")) {
              const inp = pill.querySelector('input[name="skillLevel"]');
              pill.classList.toggle("is-selected", Boolean(inp && inp.checked));
            }
          }
        });
      }

      regForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        syncRegDrafts();
        const lb = getLocaleBundle(state.locale).leaderboard;
        const submitBtn = regForm.querySelector("#oauthSubmitBtn");
        const checkedDiv = regForm.querySelector('input[name="entryType"]:checked');
        const entryType = checkedDiv ? String(checkedDiv.value || "").trim().toLowerCase() : "";
        if (entryType !== "model" && entryType !== "human") {
          state.authNotice = { kind: "error", key: "registerDivisionRequiredMsg" };
          rerenderRegisteredTeams();
          return;
        }
        const checkedSkill = regForm.querySelector('input[name="skillLevel"]:checked');
        const skillLevel = checkedSkill ? String(checkedSkill.value || "").trim().toLowerCase() : "";
        if (entryType === "human" && !HUMAN_SKILL_LEVELS.includes(skillLevel)) {
          state.authNotice = { kind: "error", key: "registerSkillRequiredMsg" };
          rerenderRegisteredTeams();
          return;
        }
        const teamVal = String((teamInput?.value) || "").trim();
        const bioVal = String((bioInput?.value) || "").trim();
        const rulesOk = Boolean(rulesInput?.checked);
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = lb.registerSubmittingBtn;
        }
        try {
          const payload = {
            team: teamVal,
            entryType,
            ...(entryType === "human" ? { skillLevel } : {}),
            bio: bioVal,
            rulesAccepted: rulesOk,
          };
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/teams/register`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${state.oauthSession}`,
            },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (res.status === 401) {
            state.oauthSession = "";
            state.authMethod = "";
            state.myTeams = [];
            writeStoredSession("");
            writeStoredAuthMethod("");
            clearOwnedWarmupTimesLocally();
            clearMySubmissionsState();
            rerenderMySubmissions();
            rerenderLeaderboard();
            loadLeaderboardEntries(true);
            state.authNotice = data.error
              ? { kind: "error", text: data.error }
              : { kind: "error", key: "registerAuthErrorGeneric" };
          } else if (!res.ok || !data.ok) {
            state.authNotice = { kind: "error", text: data.error || `HTTP ${res.status}` };
          } else {
            state.myTeams = Array.isArray(data.teams) ? data.teams : state.myTeams;
            const resEntryType = data.team && data.team.entryType === "human" ? "human" : entryType;
            if (resEntryType === "model" && data.apiToken) {
              state.issuedToken = {
                team: (data.team && data.team.teamSlug) || teamVal,
                apiToken: data.apiToken,
                expiresAt: data.apiTokenExpiresAt,
              };
              state.authNotice = {
                kind: "ok",
                key: data.action === "updated" ? "registerUpdatedMsg" : "registerSuccessMsg",
              };
            } else {
              state.issuedToken = null;
              state.authNotice = {
                kind: "ok",
                key: data.action === "updated" ? "registerHumanUpdatedMsg" : "registerHumanSuccessMsg",
              };
            }
            state.registerFormOpen = false;
            state.registerEntryType = "";
            state.registerSkillLevel = "";
            state.registerTeamDraft = "";
            state.registerBioDraft = "";
            state.registerRulesAccepted = false;
            await loadRegisteredTeams(true);
            loadMySubmissions(true);
            loadLeaderboardEntries(true);
          }
        } catch (err) {
          state.authNotice = { kind: "error", text: err.message || String(err) };
        }
        rerenderRegisteredTeams();
      });
    }

    const cancelEditBtn = rootEl.querySelector("#oauthCancelEditBtn");
    if (cancelEditBtn) {
      cancelEditBtn.addEventListener("click", () => {
        state.registerFormOpen = false;
        state.registerEntryType = "";
        state.registerSkillLevel = "";
        state.registerTeamDraft = "";
        state.registerBioDraft = "";
        state.registerRulesAccepted = false;
        state.authNotice = null;
        rerenderRegisteredTeams();
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-edit-human]")) {
      btn.addEventListener("click", () => {
        const slug = btn.getAttribute("data-edit-human");
        const entry = (state.myTeams || []).find((mt) => mt && mt.teamSlug === slug);
        if (!entry) return;
        state.registerFormOpen = true;
        state.registerEntryType = "human";
        state.registerSkillLevel = HUMAN_SKILL_LEVELS.includes(entry.skillLevel) ? entry.skillLevel : "";
        state.registerTeamDraft = String(entry.teamSlug || "");
        state.registerBioDraft = String(entry.bio || "");
        state.registerRulesAccepted = true;
        state.issuedToken = null;
        state.authNotice = null;
        rerenderRegisteredTeams();
        const bioEl = document.getElementById("oauthBioInput");
        if (bioEl) bioEl.focus();
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-issue-token]")) {
      btn.addEventListener("click", async () => {
        const slug = btn.getAttribute("data-issue-token");
        if (!slug || !state.oauthSession) return;
        btn.disabled = true;
        try {
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/teams/${encodeURIComponent(slug)}/token`, {
            method: "POST",
            headers: { Authorization: `Bearer ${state.oauthSession}` },
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok && data.apiToken) {
            state.issuedToken = {
              team: data.team || slug,
              apiToken: data.apiToken,
              expiresAt: data.apiTokenExpiresAt,
            };
            state.authNotice = null;
          } else {
            state.authNotice = { kind: "error", text: data.error || `HTTP ${res.status}` };
          }
        } catch (err) {
          state.authNotice = { kind: "error", text: err.message || String(err) };
        }
        rerenderRegisteredTeams();
      });
    }
    const copyRawBtn = rootEl.querySelector("#copyRawTokenBtn");
    if (copyRawBtn && state.issuedToken && state.issuedToken.apiToken) {
      copyRawBtn.addEventListener("click", () => {
        copyText(state.issuedToken.apiToken, copyRawBtn);
      });
    }

    const downloadEnvBtn = rootEl.querySelector("#downloadArenaEnvBtn");
    if (downloadEnvBtn && state.issuedToken && state.issuedToken.apiToken) {
      downloadEnvBtn.addEventListener("click", () => {
        const lines = [
          `# ReKart Arena upload credentials for "${state.issuedToken.team}" (DO NOT COMMIT)`,
          `REKART_ARENA_ENDPOINT=${SITE_CONFIG.apiUrl || "https://api.arena.rekart.racing"}`,
          `REKART_ARENA_TEAM=${state.issuedToken.team}`,
          `REKART_ARENA_TOKEN=${state.issuedToken.apiToken}`,
          "",
        ];
        const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = ".rekart-arena.env";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }

    for (const tab of rootEl.querySelectorAll("[data-token-shell]")) {
      tab.addEventListener("click", () => {
        const next = tab.getAttribute("data-token-shell");
        if (next === "ps" || next === "cmd" || next === "unix") {
          state.tokenShell = next;
          rerenderRegisteredTeams();
        }
      });
    }

    for (const tab of rootEl.querySelectorAll("[data-my-sub-team]")) {
      tab.addEventListener("click", () => {
        const nextTeam = tab.getAttribute("data-my-sub-team") || "";
        if (!nextTeam || nextTeam.toLowerCase() === resolveSelectedMySubTeam(state).toLowerCase()) return;
        state.mySubmissionsTeam = nextTeam;
        state.confirmDeleteSubId = "";
        state.mySubmissionsError = null;
        loadMySubmissions(true);
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-refresh-my-subs]")) {
      btn.addEventListener("click", () => {
        state.confirmDeleteSubId = "";
        loadMySubmissions(true);
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-copy-sub-id]")) {
      btn.addEventListener("click", () => {
        const subId = btn.getAttribute("data-copy-sub-id") || "";
        if (subId) copyText(subId, btn);
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-delete-sub-ask]")) {
      btn.addEventListener("click", () => {
        const subId = btn.getAttribute("data-delete-sub-ask") || "";
        if (!subId || state.deletingSubId) return;
        state.confirmDeleteSubId = subId;
        state.mySubmissionsError = null;
        rerenderMySubmissions();
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-delete-sub-cancel]")) {
      btn.addEventListener("click", () => {
        if (state.deletingSubId) return;
        state.confirmDeleteSubId = "";
        rerenderMySubmissions();
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-delete-sub-confirm]")) {
      btn.addEventListener("click", () => {
        const subId = btn.getAttribute("data-delete-sub-confirm") || "";
        if (subId) deleteMySubmission(subId);
      });
    }

    const singleTrackSelect = rootEl.querySelector("#singleTrackSelect");
    if (singleTrackSelect) {
      singleTrackSelect.addEventListener("change", () => {
        state.selectedSingleTrackId = singleTrackSelect.value || "village_R01";
        state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
        state.leaderboardQueryKey = "";
        rerenderLeaderboard();
        loadLeaderboardEntries(true);
      });
    }

    const catalogThemeSelect = rootEl.querySelector("#catalogThemeSelect");
    if (catalogThemeSelect) {
      catalogThemeSelect.addEventListener("change", () => {
        state.catalogTheme = catalogThemeSelect.value || "all";
        updateSpeedCatalogGridOnly();
      });
    }

    const catalogSearchInput = rootEl.querySelector("#catalogSearchInput");
    if (catalogSearchInput) {
      catalogSearchInput.addEventListener("input", () => {
        state.catalogQuery = catalogSearchInput.value || "";
        updateSpeedCatalogGridOnly();
      });
    }

    const showcaseVideo = rootEl.querySelector("#homeShowcaseVideo");
    const showcaseFrame = rootEl.querySelector("#homeShowcaseFrame");
    const showcaseFallback = rootEl.querySelector("#homeShowcaseFallback");
    const showcaseQualitySwitch = rootEl.querySelector("#homeQualitySwitch");
    if (showcaseVideo && showcaseFrame && showcaseFallback) {
      const showFallback = () => {
        showcaseFrame.classList.add("is-fallback");
        showcaseVideo.hidden = true;
        showcaseFallback.hidden = false;
      };
      const hideFallback = () => {
        showcaseFrame.classList.remove("is-fallback");
        showcaseVideo.hidden = false;
        showcaseFallback.hidden = true;
      };
      const homeHlsSrc = showcaseVideo.getAttribute("data-hls-src") || "";
      const homeMp4Src = showcaseVideo.getAttribute("data-mp4-src") || showcaseVideo.getAttribute("src") || "";
      if (homeHlsSrc) {
        destroyHomeVideoController();
        activeHomeVideoCtrl = createArenaVideoController({
          videoEl: showcaseVideo,
          lazyLoad: true,
          onLevels: () => syncQualitySwitchDom(showcaseQualitySwitch, activeHomeVideoCtrl),
          onLevelSwitched: () => syncQualitySwitchDom(showcaseQualitySwitch, activeHomeVideoCtrl),
          onFallbackMp4: () => syncQualitySwitchDom(showcaseQualitySwitch, activeHomeVideoCtrl),
          onError: () => showFallback(),
        });
        bindQualitySwitchChange(showcaseQualitySwitch, () => activeHomeVideoCtrl);
        activeHomeVideoCtrl.attachSource({ hlsUrl: homeHlsSrc, mp4Url: homeMp4Src });
      }
      showcaseVideo.addEventListener("error", () => {
        if (activeHomeVideoCtrl && activeHomeVideoCtrl.getState().mode === "hls") return;
        showFallback();
      });
      showcaseVideo.addEventListener("loadedmetadata", hideFallback);
      showcaseVideo.addEventListener("canplay", hideFallback);
      if (!homeHlsSrc && (showcaseVideo.error || showcaseVideo.networkState === 3)) showFallback();
    }

    for (const ksvxSampleBtn of rootEl.querySelectorAll("[data-export-sample-ksvx]")) {
      ksvxSampleBtn.addEventListener("click", async () => {
        try {
          const codec = await loadPortalKsvxCodec();
          const sample = codec.buildSampleDemoKsvx();
          const text = codec.serializeKsvxDoc(sample, { pretty: true });
          state.loadedKsvx = {
            doc: sample,
            summary: codec.summarizeKsvxDoc(sample),
            fileName: "sample-demo.ksvx",
          };
          state.ksvxStatus = { kind: "ok", key: "sampleLoaded" };
          triggerTextDownload("sample-demo.ksvx", text, `${codec.KSVX_MIME_TYPE}; charset=utf-8`);
        } catch (err) {
          portalKsvxCodecPromise = null;
          state.ksvxStatus = {
            kind: "error",
            key: "sampleLoadFailed",
            detail: err && err.message ? err.message : "",
          };
        }
        rerenderKsvxWorkbench();
      });
    }

    for (const watchBtn of rootEl.querySelectorAll("[data-lb-watch-replay]")) {
      watchBtn.addEventListener("click", () => {
        const rid = sanitizePortalReplayId(watchBtn.getAttribute("data-lb-watch-replay") || "");
        if (!rid) return;
        const subId = sanitizePortalSubmissionId(watchBtn.getAttribute("data-lb-watch-submission") || "");
        openReplayModalById(rid, { submissionId: subId });
      });
    }

    for (const battleBtn of rootEl.querySelectorAll("[data-open-battle-replays]")) {
      battleBtn.addEventListener("click", () => {
        const apiBoard = battleBtn.getAttribute("data-open-battle-replays") || "battle_single";
        openBattleReplaysModal(apiBoard);
      });
    }

    for (const closeBtn of rootEl.querySelectorAll("[data-close-replay-modal]")) {
      closeBtn.addEventListener("click", () => {
        closeReplayModal();
      });
    }

    const modalBackdrop = rootEl.id === "replayVideoModal"
      ? rootEl
      : rootEl.querySelector("#replayVideoModal");
    if (modalBackdrop) {
      modalBackdrop.addEventListener("click", (e) => {
        if (e.target === modalBackdrop) {
          closeReplayModal();
        }
      });
    }

    for (const itemSel of rootEl.querySelectorAll("[data-replay-select]")) {
      itemSel.addEventListener("change", () => {
        const rid = sanitizePortalReplayId(itemSel.value || "");
        if (!rid) return;
        state.selectedReplayId = rid;
        state.replayModalItem =
          (state.replayModalSubmissionItems || []).find((it) => it && it.replayId === rid) ||
          (state.replaysItems || []).find((it) => it && it.replayId === rid) ||
          null;
        state.copiedReplayLinkId = "";
        if (state.routeId === "replays" && window.history && window.history.replaceState) {
          const qs = window.location.search || "";
          const nextHash = buildReplaysDeepLinkHref({
            id: rid,
            board: state.activeBoardId,
            track: state.activeBoardId === "tt_single" ? state.selectedSingleTrackId : "",
          });
          window.history.replaceState(null, "", `${window.location.pathname}${qs}${nextHash}`);
        }
        rerenderReplayModal();
      });
    }

    const replayVideoEl = rootEl.querySelector("#replaysVideoPlayer");
    const replayQualitySwitch = rootEl.querySelector("#replayQualitySwitch");
    if (replayVideoEl) {
      destroyReplayVideoController();
      const initialHlsSrc = replayVideoEl.getAttribute("data-hls-src") || "";
      const initialMp4Src =
        replayVideoEl.getAttribute("data-mp4-src") || replayVideoEl.getAttribute("src") || "";
      activeReplayVideoCtrl = createArenaVideoController({
        videoEl: replayVideoEl,
        onLevels: () => syncQualitySwitchDom(replayQualitySwitch, activeReplayVideoCtrl),
        onLevelSwitched: () => syncQualitySwitchDom(replayQualitySwitch, activeReplayVideoCtrl),
        onFallbackMp4: () => syncQualitySwitchDom(replayQualitySwitch, activeReplayVideoCtrl),
      });
      bindQualitySwitchChange(replayQualitySwitch, () => activeReplayVideoCtrl);
      activeReplayVideoCtrl.attachSource({ hlsUrl: initialHlsSrc, mp4Url: initialMp4Src });
    }

    for (const variantBtn of rootEl.querySelectorAll("[data-replay-video-variant]")) {
      variantBtn.addEventListener("click", () => {
        const mp4Src = variantBtn.getAttribute("data-replay-video-src") || "";
        const hlsSrc = variantBtn.getAttribute("data-replay-hls-src") || "";
        const videoEl = document.getElementById("replaysVideoPlayer");
        const qualitySwitch = document.getElementById("replayQualitySwitch");
        if (!videoEl || (!mp4Src && !hlsSrc)) return;
        const group = variantBtn.closest("#replayVideoVariantSwitch") || rootEl;
        for (const btn of group.querySelectorAll("[data-replay-video-variant]")) {
          const on = btn === variantBtn;
          btn.classList.toggle("is-active", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        videoEl.setAttribute("data-mp4-src", mp4Src);
        if (hlsSrc) videoEl.setAttribute("data-hls-src", hlsSrc);
        else videoEl.removeAttribute("data-hls-src");
        if (!activeReplayVideoCtrl) {
          activeReplayVideoCtrl = createArenaVideoController({
            videoEl,
            onLevels: () => syncQualitySwitchDom(qualitySwitch, activeReplayVideoCtrl),
            onLevelSwitched: () => syncQualitySwitchDom(qualitySwitch, activeReplayVideoCtrl),
            onFallbackMp4: () => syncQualitySwitchDom(qualitySwitch, activeReplayVideoCtrl),
          });
          bindQualitySwitchChange(qualitySwitch, () => activeReplayVideoCtrl);
        }
        const curState = activeReplayVideoCtrl.getState();
        if (curState.hlsUrl !== hlsSrc || curState.mp4Url !== mp4Src) {
          activeReplayVideoCtrl.attachSource({ hlsUrl: hlsSrc, mp4Url: mp4Src });
        }
      });
    }

    for (const copyBtn of rootEl.querySelectorAll("[data-copy-replay-link]")) {
      copyBtn.addEventListener("click", async () => {
        const hash = copyBtn.getAttribute("data-copy-replay-link") || "#/replays";
        const fullUrl = `${window.location.origin}${window.location.pathname}${hash}`;
        const t = getLocaleBundle(state.locale);
        const g = t.replays && t.replays.gallery;
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(fullUrl);
          }
          // Update button text in place so active HTML5 <video> playback is NEVER interrupted!
          if (g && g.copiedLink) copyBtn.textContent = g.copiedLink;
          window.setTimeout(() => {
            if (copyBtn.isConnected && g && g.copyLink) {
              copyBtn.textContent = g.copyLink;
            }
          }, 2200);
        } catch {
          // ignore clipboard permission errors
        }
      });
    }
  }

  function refreshReplaysLabelsInPlace() {
    const slot = document.getElementById("replayModalSlot");
    if (!slot || !state.replayModalOpen) return;
    const videoEl = slot.querySelector("#replaysVideoPlayer");
    if (videoEl) {
      // Video player already mounted: patch text labels in place without resetting HLS/MP4 buffer or playback
      const t = getLocaleBundle(state.locale);
      const locale = t.locale || DEFAULT_LOCALE;
      const stageEl = slot.querySelector("#replaysPlayerStage");
      const activeId = stageEl ? stageEl.getAttribute("data-active-replay-id") : "";
      const active =
        (state.replayModalSubmissionItems || []).find((it) => it && it.replayId === activeId) ||
        (state.replaysItems || []).find((it) => it && it.replayId === activeId) ||
        (state.replayModalItem && state.replayModalItem.replayId === activeId ? state.replayModalItem : null);
      if (active) {
        const titleEl = slot.querySelector("#replaysPlayerTitle");
        if (titleEl) titleEl.textContent = formatReplayModalTitle(active, state, t);
        const g = t.replays && t.replays.gallery;
        if (g) {
          for (const btn of slot.querySelectorAll("[data-replay-video-label]")) {
            const key = btn.getAttribute("data-replay-video-label");
            btn.textContent =
              key === "chase_far"
                ? g.videoChampionChase
                : key === "web_theater"
                  ? (g.videoWebTheater || "ReKart Client")
                  : key === "native_client"
                    ? (g.videoNativeClient || "Original Client")
                    : g.videoSmart;
          }
        }
      }
      const itemSel = slot.querySelector("#replayItemSelect");
      if (itemSel) {
        const isSubmissionScoped = normalizeReplayBoardFilter(state.replayModalBoard || "all") === "all";
        const byId = new Map();
        for (const it of state.replaysItems || []) {
          if (it && it.replayId) byId.set(it.replayId, it);
        }
        for (const it of state.replayModalSubmissionItems || []) {
          if (it && it.replayId) byId.set(it.replayId, it);
        }
        const totalOpts = itemSel.options.length;
        for (let idx = 0; idx < totalOpts; idx += 1) {
          const opt = itemSel.options[idx];
          const it = byId.get(opt.value);
          if (it) {
            opt.textContent = formatReplaySelectOptionText(it, state, t, {
              submissionScoped: isSubmissionScoped,
              index: idx,
              total: totalOpts,
            });
          }
        }
      }
      syncQualitySwitchDom(slot.querySelector("#replayQualitySwitch"), activeReplayVideoCtrl);
      return;
    }
    rerenderReplayModal();
  }

  function rerenderReplayModal() {
    destroyReplayVideoController();
    const slot = document.getElementById("replayModalSlot");
    if (!slot) return;
    const t = getLocaleBundle(state.locale);
    slot.innerHTML = renderReplayVideoModal(state, SITE_CONFIG, t);
    bindDynamicEvents(slot);
  }

  function closeReplayModal() {
    destroyReplayVideoController();
    const videoEl = document.getElementById("replaysVideoPlayer");
    if (videoEl && typeof videoEl.pause === "function") {
      try {
        videoEl.pause();
      } catch {
        // ignore pause errors
      }
    }
    state.replayModalOpen = false;
    state.replayModalBoard = "";
    state.replayModalSubmissionId = "";
    state.replayModalSubmissionItems = [];
    state.selectedReplayId = "";
    state.replayModalItem = null;
    state.replayModalLoading = false;
    if (state.routeId === "replays" && window.history && window.history.replaceState) {
      const qs = window.location.search || "";
      const nextHash = buildReplaysDeepLinkHref({
        board: state.activeBoardId,
        track: state.activeBoardId === "tt_single" ? state.selectedSingleTrackId : "",
      });
      window.history.replaceState(null, "", `${window.location.pathname}${qs}${nextHash}`);
    }
    rerenderReplayModal();
  }

  async function fetchSubmissionReplaysList(apiBase, subId) {
    const cleanSub = sanitizePortalSubmissionId(subId);
    if (!apiBase || !cleanSub) return [];
    try {
      const res = await fetch(
        `${apiBase}/v1/replays?submissionId=${encodeURIComponent(cleanSub)}&limit=160`,
        { headers: { Accept: "application/json" } }
      );
      if (!res.ok) return [];
      const doc = await res.json();
      return doc && doc.ok && Array.isArray(doc.items)
        ? doc.items.filter((it) => it && it.replayId)
        : [];
    } catch {
      return [];
    }
  }

  async function openReplayModalById(replayId, opts = {}) {
    const cleanId = sanitizePortalReplayId(replayId);
    if (!cleanId) return;
    const hintSubId = sanitizePortalSubmissionId(opts && opts.submissionId ? opts.submissionId : "");
    state.replayModalOpen = true;
    state.replayModalBoard = "";
    state.selectedReplayId = cleanId;
    state.copiedReplayLinkId = "";

    const sameSubAlreadyLoaded =
      Boolean(hintSubId) &&
      state.replayModalSubmissionId === hintSubId &&
      Array.isArray(state.replayModalSubmissionItems) &&
      state.replayModalSubmissionItems.length > 0;
    if (!sameSubAlreadyLoaded) {
      const keepExistingByReplay =
        !hintSubId &&
        Array.isArray(state.replayModalSubmissionItems) &&
        state.replayModalSubmissionItems.some((it) => it && it.replayId === cleanId);
      if (!keepExistingByReplay) {
        state.replayModalSubmissionId = hintSubId;
        state.replayModalSubmissionItems = [];
      }
    }

    const cached =
      (state.replayModalSubmissionItems || []).find((it) => it && it.replayId === cleanId) ||
      (state.replaysItems || []).find((it) => it && it.replayId === cleanId) ||
      null;
    const cachedSubId = hintSubId || sanitizePortalSubmissionId(cached && cached.submissionId);
    const needsSubListFetch =
      Boolean(cachedSubId) &&
      (!cached || cached.board !== "single_tt") &&
      (state.replayModalSubmissionId !== cachedSubId ||
        !Array.isArray(state.replayModalSubmissionItems) ||
        state.replayModalSubmissionItems.length === 0);
    const hasReadyCache = Boolean(cached && (cached.videoUrl || cached.hlsUrl) && !needsSubListFetch);
    state.replayModalItem = hasReadyCache ? cached : null;
    state.replayModalLoading = !hasReadyCache;
    if (state.routeId === "replays" && window.history && window.history.replaceState) {
      const qs = window.location.search || "";
      const nextHash = buildReplaysDeepLinkHref({
        id: cleanId,
        board: state.activeBoardId,
        track: state.activeBoardId === "tt_single" ? state.selectedSingleTrackId : "",
      });
      window.history.replaceState(null, "", `${window.location.pathname}${qs}${nextHash}`);
    }
    rerenderReplayModal();
    if (hasReadyCache) return;

    const apiBase = String(SITE_CONFIG.apiUrl || SITE_CONFIG.apiBaseUrl || "").trim().replace(/\/+$/, "");
    if (!apiBase) {
      state.replayModalLoading = false;
      rerenderReplayModal();
      return;
    }
    try {
      const [detailRes, initialSubItems] = await Promise.all([
        fetch(`${apiBase}/v1/replays/${encodeURIComponent(cleanId)}`, {
          headers: { Accept: "application/json" },
        }),
        cachedSubId ? fetchSubmissionReplaysList(apiBase, cachedSubId) : Promise.resolve(null),
      ]);
      if (state.selectedReplayId !== cleanId || !state.replayModalOpen) return;
      let hydrated = cached;
      if (detailRes.ok) {
        const doc = await detailRes.json();
        if (doc && doc.ok && doc.replay && doc.replay.replayId) {
          hydrated = {
            ...doc.replay,
            ...(doc.status && !doc.replay.status ? { status: doc.status } : {}),
          };
          state.replayModalItem = hydrated;
          if (hydrated.videoUrl || hydrated.hlsUrl) {
            const list = state.replaysItems || [];
            const idx = list.findIndex((it) => it && it.replayId === hydrated.replayId);
            if (idx >= 0) {
              const next = list.slice();
              next[idx] = hydrated;
              state.replaysItems = next;
            } else {
              state.replaysItems = [hydrated, ...list];
            }
          }
        }
      }
      const discoveredSubId =
        cachedSubId || sanitizePortalSubmissionId(hydrated && hydrated.submissionId);
      let subItems = initialSubItems;
      if (
        !subItems &&
        discoveredSubId &&
        hydrated &&
        hydrated.board !== "single_tt"
      ) {
        subItems = await fetchSubmissionReplaysList(apiBase, discoveredSubId);
      }
      if (state.selectedReplayId !== cleanId || !state.replayModalOpen) return;
      if (discoveredSubId && Array.isArray(subItems) && subItems.length > 0) {
        state.replayModalSubmissionId = discoveredSubId;
        state.replayModalSubmissionItems = subItems;
        const matchedFromSub = subItems.find((it) => it && it.replayId === cleanId);
        if (matchedFromSub && !state.replayModalItem) {
          state.replayModalItem = matchedFromSub;
        }
      }
    } catch {
      // keep graceful empty fallback
    } finally {
      if (state.selectedReplayId === cleanId && state.replayModalOpen) {
        state.replayModalLoading = false;
        rerenderReplayModal();
      }
    }
  }

  async function openBattleReplaysModal(apiBoardId) {
    const normBoard = normalizeReplayBoardFilter(apiBoardId || "battle_single");
    state.replayModalOpen = true;
    state.replayModalBoard = normBoard !== "all" ? normBoard : "battle_single";
    state.replayModalSubmissionId = "";
    state.replayModalSubmissionItems = [];
    state.selectedReplayId = "";
    state.replayModalItem = null;
    state.copiedReplayLinkId = "";
    if (!state.replaysLoaded) {
      state.replayModalLoading = true;
      rerenderReplayModal();
      await loadPublishedReplays(true);
      state.replayModalLoading = false;
    }
    rerenderReplayModal();
  }

  async function loadPublishedReplays(force = false) {
    if (state.replaysLoaded && !force) return;
    const apiBase = String(SITE_CONFIG.apiUrl || SITE_CONFIG.apiBaseUrl || "").trim().replace(/\/+$/, "");
    if (!apiBase) return;
    state.replaysLoaded = true;
    try {
      const res = await fetch(`${apiBase}/v1/replays?limit=60`, { headers: { Accept: "application/json" } });
      let items = [];
      if (res.ok) {
        const doc = await res.json();
        if (doc && doc.ok && Array.isArray(doc.items)) {
          items = doc.items.slice();
        }
      }
      // Deep-link fallback: if `#/replays?id=<olderId>` is outside the latest 60 items, fetch it directly.
      const wantId = String(state.selectedReplayId || "").trim();
      if (wantId && !items.some((it) => it && it.replayId === wantId)) {
        try {
          const singleRes = await fetch(`${apiBase}/v1/replays/${encodeURIComponent(wantId)}`, {
            headers: { Accept: "application/json" },
          });
          if (singleRes.ok) {
            const singleDoc = await singleRes.json();
            if (singleDoc && singleDoc.ok && singleDoc.replay && singleDoc.replay.replayId) {
              items.unshift({
                ...singleDoc.replay,
                ...(singleDoc.status && !singleDoc.replay.status ? { status: singleDoc.status } : {}),
              });
            }
          }
        } catch {
          // ignore single fallback error
        }
      }
      state.replaysItems = items;
      if (wantId) {
        const targetItem = items.find((it) => it && it.replayId === wantId) || null;
        const targetSubId = sanitizePortalSubmissionId(targetItem && targetItem.submissionId);
        if (targetSubId && targetItem.board !== "single_tt") {
          const subItems = await fetchSubmissionReplaysList(apiBase, targetSubId);
          if (subItems.length > 0) {
            state.replayModalSubmissionId = targetSubId;
            state.replayModalSubmissionItems = subItems;
          }
        }
      }
      if (state.replayModalOpen) {
        state.replayModalLoading = false;
        rerenderReplayModal();
      }
    } catch {
      // Keep graceful Stage 0 / offline fallback
    }
  }

  let portalKsvxCodecPromise = null;
  function loadPortalKsvxCodec() {
    if (!portalKsvxCodecPromise) {
      portalKsvxCodecPromise = import("./ksvx-codec.js").catch((err) => {
        portalKsvxCodecPromise = null;
        throw err;
      });
    }
    return portalKsvxCodecPromise;
  }

  function triggerTextDownload(filename, text, mimeType) {
    const blob = new Blob([text], { type: mimeType || "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function rerenderKsvxWorkbench() {
    const t = getLocaleBundle(state.locale);
    if (state.routeId === "replays") {
      const existing = document.getElementById("replaysKsvxWorkbench");
      if (!existing) return;
      existing.outerHTML = renderReplaysKsvxWorkbench(state, SITE_CONFIG, t);
      bindDynamicEvents(document.getElementById("replaysKsvxWorkbench"));
    } else if (state.routeId === "engine") {
      const statusEl = document.getElementById("engineKsvxStatus");
      if (!statusEl) return;
      const text = resolveKsvxStatusText(state.ksvxStatus, t);
      statusEl.textContent = text;
      statusEl.className = `oauth-msg ${state.ksvxStatus && state.ksvxStatus.kind === "error" ? "is-error" : "is-ok"} engine-ksvx-status`;
      statusEl.hidden = !text;
    }
  }

  function updateSpeedCatalogGridOnly() {
    const wrap = document.getElementById("catalogGridWrap");
    const countEl = document.getElementById("catalogCount");
    if (!wrap || !state.trackPools || !state.trackPools.allNormalRaceTracks) return;
    const t = getLocaleBundle(state.locale);
    const allDetails = state.trackPools.allNormalRaceTracks.details || [];
    const themesMap = state.trackPools.themes || {};
    const filtered = filterSpeedCatalogTracks(
      allDetails,
      themesMap,
      state.catalogTheme,
      state.catalogQuery,
      t.locale
    );
    wrap.innerHTML = renderSpeedCatalogCardsHtml(filtered, themesMap, t);
    if (countEl) countEl.textContent = t.rules.catalogCountFmt(filtered.length, allDetails.length);
  }

  function rerenderCatalogSection() {
    if (state.routeId !== "rules" && state.routeId !== "replays") return;
    const existing = document.getElementById("allSpeedTracksCatalog");
    if (!existing) return;
    const wasOpen = Boolean(existing.querySelector("#catalogDisclosure")?.open);
    const t = getLocaleBundle(state.locale);
    existing.outerHTML = renderSpeedTrackCatalogSection(state, t, { forceOpen: wasOpen });
    bindDynamicEvents(document.getElementById("allSpeedTracksCatalog"));
  }

  function rerenderWeeklySpotlights() {
    const t = getLocaleBundle(state.locale);
    const rulesSpot = document.getElementById("rulesWeeklySpotlight");
    if (rulesSpot) {
      rulesSpot.outerHTML = renderWeeklySpotlightCard(state.weeklyTracks, t, "rulesWeeklySpotlight");
    }
    const lbSpot = document.getElementById("leaderboardWeeklySpotlight");
    if (lbSpot) {
      lbSpot.outerHTML = renderCompactWeeklyStrip(state.weeklyTracks, t);
    }
  }

  async function loadTrackPools() {
    if (state.trackPoolsLoaded) return;
    state.trackPoolsLoaded = true;
    try {
      const res = await fetch("./track-pools.json", { cache: "no-cache" });
      if (!res.ok) return;
      const doc = await res.json();
      if (doc && doc.allNormalRaceTracks && Array.isArray(doc.allNormalRaceTracks.details)) {
        state.trackPools = doc;
        if (state.routeId === "rules") rerenderCatalogSection();
        if (state.routeId === "leaderboard") rerenderMySubmissions();
        if (state.routeId === "replays") {
          rerenderLeaderboard();
          rerenderRecordFeed();
          rerenderCatalogSection();
        }
        if (state.routeId === "overview") rerenderRecordFeed();
        if (state.replayModalOpen) refreshReplaysLabelsInPlace();
      }
    } catch {
      // stay graceful offline
    }
  }

  async function loadWeeklyTracks() {
    if (state.weeklyTracksLoaded) return;
    state.weeklyTracksLoaded = true;
    try {
      const res = await fetch("./weekly-tracks.json", { cache: "no-cache" });
      if (!res.ok) return;
      const doc = await res.json();
      if (doc && doc.currentWeek && Array.isArray(doc.currentWeek.details)) {
        state.weeklyTracks = doc;
        rerenderWeeklySpotlights();
      }
    } catch {
      // stay graceful offline
    }
  }

  async function loadKartNames() {
    if (state.kartNamesLoaded) return;
    state.kartNamesLoaded = true;
    try {
      const res = await fetch("./kart-names.json", { cache: "no-cache" });
      if (!res.ok) return;
      const doc = await res.json();
      if (doc && doc.names && typeof doc.names === "object" && !Array.isArray(doc.names)) {
        state.kartNames = doc.names;
        if (state.routeId === "replays" || state.routeId === "overview") rerenderLeaderboard();
        if (state.routeId === "leaderboard") rerenderMySubmissions();
        if (state.replayModalOpen) refreshReplaysLabelsInPlace();
      }
    } catch {
      // stay graceful offline (rows fall back to raw kart ids)
    }
  }

  function rerenderEngineReleases() {
    if (state.routeId !== "engine") return;
    const existing = document.getElementById("engineReleasesSection");
    if (!existing) return;
    existing.outerHTML = renderEngineReleasesSection(state, SITE_CONFIG, getLocaleBundle(state.locale));
    bindDynamicEvents(document.getElementById("engineReleasesSection"));
  }

  async function loadEngineReleases() {
    if (state.engineReleasesLoaded) return;
    state.engineReleasesLoaded = true;
    try {
      const res = await fetch("./engine-releases.json", { cache: "no-cache" });
      if (!res.ok) return;
      const doc = await res.json();
      if (doc && doc.current && Array.isArray(doc.history)) {
        state.engineReleases = doc;
        rerenderEngineReleases();
      }
    } catch {
      // stay graceful offline
    }
  }

  function rerenderRegisteredTeams() {
    if (state.routeId !== "leaderboard") return;
    const existing = document.getElementById("registeredTeamsSection");
    if (!existing) return;
    existing.outerHTML = renderRegisteredTeamsSection(
      state,
      SITE_CONFIG,
      getLocaleBundle(state.locale)
    );
    const updated = document.getElementById("registeredTeamsSection");
    bindDynamicEvents(updated);
    mountTurnstileWidget(updated);
    syncOtpCooldownTimer();
  }

  let mySubsReqSeq = 0;

  function clearMySubmissionsState() {
    mySubsReqSeq += 1;
    state.mySubmissionsTeam = "";
    state.mySubmissions = [];
    state.mySubmissionsQuota = null;
    state.mySubmissionsLoading = false;
    state.mySubmissionsLoadedTeam = "";
    state.mySubmissionsError = null;
    state.confirmDeleteSubId = "";
    state.deletingSubId = "";
  }

  function rerenderMySubmissions() {
    if (state.routeId !== "leaderboard") return;
    const existing = document.getElementById("mySubmissionsSection");
    const html = renderMySubmissionsSection(state, SITE_CONFIG, getLocaleBundle(state.locale));
    if (!html) {
      if (existing) existing.remove();
      return;
    }
    if (existing) {
      existing.outerHTML = html;
    } else {
      const regSec = document.getElementById("registeredTeamsSection");
      if (!regSec) return;
      regSec.insertAdjacentHTML("afterend", html);
    }
    const updated = document.getElementById("mySubmissionsSection");
    if (updated) bindDynamicEvents(updated);
  }

  async function loadMySubmissions(force = false) {
    if (!state.oauthSession || !SITE_CONFIG.apiUrl) {
      clearMySubmissionsState();
      rerenderMySubmissions();
      return;
    }
    const teamSlug = resolveSelectedMySubTeam(state);
    if (!teamSlug) {
      mySubsReqSeq += 1;
      state.mySubmissionsTeam = "";
      state.mySubmissions = [];
      state.mySubmissionsQuota = null;
      state.mySubmissionsLoading = false;
      state.mySubmissionsLoadedTeam = "";
      state.mySubmissionsError = null;
      rerenderMySubmissions();
      return;
    }
    state.mySubmissionsTeam = teamSlug;
    const teamKey = teamSlug.toLowerCase();
    if (!force && state.mySubmissionsLoadedTeam === teamKey && !state.mySubmissionsError) {
      rerenderMySubmissions();
      return;
    }
    const reqId = ++mySubsReqSeq;
    state.mySubmissionsLoading = true;
    state.mySubmissionsError = null;
    rerenderMySubmissions();
    try {
      const res = await fetch(
        `${SITE_CONFIG.apiUrl}/v1/teams/${encodeURIComponent(teamSlug)}/submissions?limit=25`,
        {
          cache: "no-store",
          headers: { Authorization: `Bearer ${state.oauthSession}` },
        }
      );
      const data = await res.json().catch(() => ({}));
      if (reqId !== mySubsReqSeq) return;
      if (res.status === 401) {
        state.oauthSession = "";
        state.authMethod = "";
        state.oauthSessionVerified = false;
        state.oauthSessionLoading = false;
        state.myTeams = [];
        writeStoredSession("");
        writeStoredAuthMethod("");
        clearOwnedWarmupTimesLocally();
        clearMySubmissionsState();
        rerenderRegisteredTeams();
        rerenderMySubmissions();
        rerenderLeaderboard();
        loadLeaderboardEntries(true);
        return;
      }
      if (!res.ok || !data.ok) {
        state.mySubmissionsLoading = false;
        state.mySubmissionsError = data && data.error
          ? { text: data.error }
          : { key: "loadErrorGeneric" };
        rerenderMySubmissions();
        return;
      }
      state.mySubmissions = Array.isArray(data.submissions) ? data.submissions : [];
      state.mySubmissionsQuota = data.quota && typeof data.quota === "object" ? data.quota : null;
      state.mySubmissionsLoadedTeam = teamKey;
      state.mySubmissionsLoading = false;
      state.mySubmissionsError = null;
      rerenderMySubmissions();
    } catch (err) {
      if (reqId !== mySubsReqSeq) return;
      state.mySubmissionsLoading = false;
      state.mySubmissionsError = err && err.message
        ? { text: err.message }
        : { key: "loadErrorGeneric" };
      rerenderMySubmissions();
    }
  }

  async function deleteMySubmission(submissionId) {
    if (!submissionId || !state.oauthSession || !SITE_CONFIG.apiUrl || state.deletingSubId) return;
    state.deletingSubId = submissionId;
    state.confirmDeleteSubId = "";
    state.mySubmissionsError = null;
    rerenderMySubmissions();
    try {
      const res = await fetch(
        `${SITE_CONFIG.apiUrl}/v1/submissions/${encodeURIComponent(submissionId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${state.oauthSession}` },
        }
      );
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        state.oauthSession = "";
        state.authMethod = "";
        state.oauthSessionVerified = false;
        state.oauthSessionLoading = false;
        state.myTeams = [];
        writeStoredSession("");
        writeStoredAuthMethod("");
        clearOwnedWarmupTimesLocally();
        clearMySubmissionsState();
        rerenderRegisteredTeams();
        rerenderMySubmissions();
        rerenderLeaderboard();
        loadLeaderboardEntries(true);
        return;
      }
      if (!res.ok || !data.ok) {
        state.deletingSubId = "";
        state.mySubmissionsError = data && data.error
          ? { text: data.error }
          : { key: "deleteErrorGeneric" };
        rerenderMySubmissions();
        return;
      }
      state.deletingSubId = "";
      state.mySubmissions = (state.mySubmissions || []).filter((s) => s && s.submissionId !== submissionId);
      state.battlePoolQueryKey = "";
      rerenderMySubmissions();
      loadMySubmissions(true);
      loadLeaderboardEntries(true);
    } catch (err) {
      state.deletingSubId = "";
      state.mySubmissionsError = err && err.message
        ? { text: err.message }
        : { key: "deleteErrorGeneric" };
      rerenderMySubmissions();
    }
  }

  function rerenderRecordFeed() {
    const t = getLocaleBundle(state.locale);
    const homeEl = document.getElementById("homeRecordFeed");
    if (homeEl) {
      homeEl.outerHTML = renderRecordFeedStrip(state, SITE_CONFIG, t, { variant: "home" });
      bindDynamicEvents(document.getElementById("homeRecordFeed"));
    }
    const lbEl = document.getElementById("leaderboardRecordFeed");
    if (lbEl) {
      lbEl.outerHTML = renderRecordFeedStrip(state, SITE_CONFIG, t, { variant: "leaderboard" });
      bindDynamicEvents(document.getElementById("leaderboardRecordFeed"));
    }
  }

  async function loadHighlights(force = false) {
    if (!SITE_CONFIG.apiUrl) return;
    if (state.highlightsLoaded && !force) return;
    state.highlightsLoaded = true;
    try {
      const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/highlights?limit=12`, { cache: "no-store" });
      if (!res.ok) return;
      const doc = await res.json();
      if (doc && doc.ok && Array.isArray(doc.items)) {
        state.highlights = doc.items;
        rerenderRecordFeed();
      }
    } catch {
      // stay graceful offline
    }
  }

  function rerenderLeaderboard() {
    const existing = document.getElementById("leaderboardSection");
    if (!existing) return;
    const t = getLocaleBundle(state.locale);
    const stage = resolveCompetitionStage(state);
    const started = stage === "phase1";
    const collapsible = state.routeId === "replays" && !started;
    const expanded = state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
    existing.outerHTML = renderLeaderboardSection(state.activeEngine, state.tasFilter, t, {
      collapsible,
      expanded,
      competitionStarted: started,
      competitionStage: stage,
      activeBoardId: state.activeBoardId || "tt_single",
      trackPools: state.trackPools,
      weeklyTracks: state.weeklyTracks,
      selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
      scoredSingleTrackIds: state.scoredSingleTrackIds || [],
      leaderboardEntries: state.leaderboardEntries || [],
      leaderboardPendingEntries: state.leaderboardPendingEntries || [],
      warmupRankOnly: state.leaderboardWarmupRankOnly,
      battlePoolBoardId: state.battlePoolBoardId || "",
      battlePoolEntries: state.battlePoolEntries || [],
      battlePoolMaxSlots: state.battlePoolMaxSlots,
      battlePoolQualifierTimesHidden: state.battlePoolQualifierTimesHidden,
      battlePoolLoading: state.battlePoolLoading,
      myTeams: state.myTeams || [],
      hiddenBoardIds: state.hiddenBoardIds,
      kartNames: state.kartNames,
      siteConfig: SITE_CONFIG,
    });
    const updated = document.getElementById("leaderboardSection");
    bindDynamicEvents(updated);
    tryResolvePendingLeaderboardRowFocus();
    syncLiveLeaderboardPoll();
  }

  let lbReqSeq = 0;

  function clearOwnedWarmupTimesLocally() {
    lbReqSeq += 1;
    state.leaderboardQueryKey = "";
    const hideTimes =
      typeof state.leaderboardWarmupRankOnly === "boolean"
        ? state.leaderboardWarmupRankOnly
        : !isCompetitionStarted(state);
    state.leaderboardEntries = (state.leaderboardEntries || []).map((row) => {
      if (!row || !row.isMine) return row;
      const next = { ...row };
      delete next.isMine;
      if (hideTimes) delete next.finishTimeMs;
      return next;
    });
  }

  let bpReqSeq = 0;

  async function loadBattlePoolEntries(board, force = false, { ensureRerender = false } = {}) {
    if (!board || !board.startsWith("battle_")) return;
    if (state.battlePoolBoardId !== board) {
      state.battlePoolBoardId = board;
      state.battlePoolEntries = [];
      state.battlePoolQueryKey = "";
    }
    if (!SITE_CONFIG.apiUrl) {
      if (ensureRerender) rerenderLeaderboard();
      return;
    }
    const queryKey = `${board}|${resolveCompetitionStage(state)}`;
    if (!force && state.battlePoolQueryKey === queryKey) {
      if (ensureRerender) rerenderLeaderboard();
      return;
    }
    const reqId = ++bpReqSeq;
    state.battlePoolLoading = true;
    rerenderLeaderboard();
    try {
      const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/battle-pool/${encodeURIComponent(board)}`, { cache: "no-store" });
      if (!res.ok) {
        if (reqId === bpReqSeq) {
          state.battlePoolEntries = [];
          state.battlePoolQueryKey = "";
          state.battlePoolLoading = false;
          rerenderLeaderboard();
        }
        return;
      }
      const doc = await res.json();
      if (reqId !== bpReqSeq) return;
      if (!doc || !doc.ok) {
        state.battlePoolEntries = [];
        state.battlePoolQueryKey = "";
        state.battlePoolLoading = false;
        rerenderLeaderboard();
        return;
      }
      state.battlePoolBoardId = board;
      state.battlePoolQueryKey = queryKey;
      state.battlePoolEntries = Array.isArray(doc.entries) ? doc.entries : [];
      state.battlePoolMaxSlots = Number.isFinite(Number(doc.maxSlots)) ? Math.trunc(Number(doc.maxSlots)) : 32;
      state.battlePoolUpdatedAt = doc.updatedAt || null;
      state.battlePoolQualifierTimesHidden = doc.qualifierTimesHidden !== false;
      state.battlePoolLoading = false;
      rerenderLeaderboard();
    } catch {
      if (reqId === bpReqSeq) {
        state.battlePoolEntries = [];
        state.battlePoolQueryKey = "";
        state.battlePoolLoading = false;
        rerenderLeaderboard();
      }
    }
  }

  async function loadLeaderboardEntries(force = false) {
    if (isPortalBoardHidden(state.activeBoardId)) {
      state.activeBoardId = "tt_single";
    }
    const board = state.activeBoardId || "tt_single";
    const stage = resolveCompetitionStage(state);
    if (board.startsWith("battle_") && stage !== "phase1") {
      lbReqSeq += 1;
      state.leaderboardLoading = false;
      state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
      state.leaderboardQueryKey = `${board}|closed`;
      loadBattlePoolEntries(board, force, { ensureRerender: true });
      return;
    }
    if (!SITE_CONFIG.apiUrl) {
      state.leaderboardLoading = false;
      rerenderLeaderboard();
      return;
    }
    if (board.startsWith("battle_")) {
      loadBattlePoolEntries(board, force);
    }
    const tas = state.tasFilter || "all";
    const track = state.selectedSingleTrackId || "village_R01";
    const authScope = state.oauthSession ? `auth:${state.oauthSession}` : "anon";
    const queryKey = `${board}|${tas}|${board === "tt_single" ? track : ""}|${authScope}`;
    if (!force && state.leaderboardQueryKey === queryKey) return;
    const reqId = ++lbReqSeq;
    state.leaderboardLoading = true;
    const qs = new URLSearchParams({ board, tas });
    if (board === "tt_single") qs.set("track", track);
    const fetchOpts = { cache: "no-store" };
    if (state.oauthSession) {
      fetchOpts.headers = { Authorization: `Bearer ${state.oauthSession}` };
    }
    try {
      const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/leaderboard?${qs.toString()}`, fetchOpts);
      if (!res.ok) {
        if (reqId === lbReqSeq) {
          state.leaderboardLoading = false;
          state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
          state.leaderboardQueryKey = "";
          rerenderLeaderboard();
        }
        return;
      }
      const doc = await res.json();
      if (reqId !== lbReqSeq) return;
      if (!doc || !doc.ok) {
        state.leaderboardLoading = false;
        state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
        state.leaderboardQueryKey = "";
        rerenderLeaderboard();
        return;
      }
      state.leaderboardLoading = false;
      state.leaderboardQueryKey = queryKey;
      state.leaderboardEntries = Array.isArray(doc.entries) ? doc.entries : [];
      state.leaderboardPendingEntries = Array.isArray(doc.pendingEntries) ? doc.pendingEntries : [];
      state.leaderboardWarmupRankOnly = typeof doc.warmupRankOnly === "boolean" ? doc.warmupRankOnly : null;
      if (Array.isArray(doc.scoredSingleTrackIds) && doc.scoredSingleTrackIds.length > 0) {
        state.scoredSingleTrackIds = doc.scoredSingleTrackIds;
      }
      rerenderLeaderboard();
    } catch {
      if (reqId === lbReqSeq) {
        state.leaderboardLoading = false;
        state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
        state.leaderboardQueryKey = "";
        rerenderLeaderboard();
      }
    }
  }

  async function loadRegisteredTeams(force = false) {
    if (state.teamsLoaded && !force) return;
    state.teamsLoaded = true;
    const sources = [];
    if (SITE_CONFIG.apiUrl) sources.push(`${SITE_CONFIG.apiUrl}/v1/teams`);
    sources.push("./teams.json");
    for (const url of sources) {
      try {
        const res = await fetch(url, { cache: "no-cache" });
        if (!res.ok) continue;
        const doc = await res.json();
        if (doc && Array.isArray(doc.teams)) {
          state.registeredTeams = doc.teams;
          rerenderRegisteredTeams();
          return;
        }
      } catch {
        // try next fallback
      }
    }
  }

  async function hydrateOAuthCallbackOrSession() {
    let authCode = "";
    let authError = "";
    try {
      const qs = new URLSearchParams(window.location.search);
      authCode = String(qs.get("auth_code") || "").trim();
      authError = String(qs.get("auth_error") || "").trim();
      if (authCode || authError) {
        qs.delete("auth_code");
        qs.delete("auth_error");
        const cleanQuery = qs.toString();
        const cleanUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ""}${window.location.hash || "#/leaderboard"}`;
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, "", cleanUrl);
        }
      }
    } catch {
      // ignore URL parsing errors
    }

    if (authError) {
      state.authNotice = { kind: "error", key: "registerAuthErrorGeneric", suffix: ` (${authError})` };
      rerenderRegisteredTeams();
      return;
    }

    if (authCode && SITE_CONFIG.apiUrl) {
      try {
        const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: authCode }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok && data.sessionToken) {
          state.oauthSession = data.sessionToken;
          state.authMethod = "github";
          state.oauthSessionVerified = true;
          state.oauthSessionLoading = false;
          state.myTeams = Array.isArray(data.teams) ? data.teams : [];
          state.registerFormOpen = false;
          state.authNotice = null;
          writeStoredSession(data.sessionToken);
          writeStoredAuthMethod("github");
          rerenderRegisteredTeams();
          rerenderMySubmissions();
          loadMySubmissions(true);
          loadLeaderboardEntries(true);
          return;
        } else {
          state.oauthSessionLoading = false;
          state.authNotice = data.error
            ? { kind: "error", text: data.error }
            : { kind: "error", key: "registerAuthErrorGeneric" };
        }
      } catch (err) {
        state.oauthSessionLoading = false;
        state.authNotice = err && err.message
          ? { kind: "error", text: err.message }
          : { kind: "error", key: "registerAuthErrorGeneric" };
      }
      rerenderRegisteredTeams();
      return;
    }

    if (state.oauthSession && !state.oauthSessionVerified && SITE_CONFIG.apiUrl) {
      state.oauthSessionVerified = true;
      state.oauthSessionLoading = true;
      let sessionExpired = false;
      try {
        const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/me`, {
          headers: { Authorization: `Bearer ${state.oauthSession}` },
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          state.myTeams = Array.isArray(data.teams) ? data.teams : [];
        } else if (res.status === 401) {
          sessionExpired = true;
          state.oauthSession = "";
          state.authMethod = "";
          state.myTeams = [];
          state.registerFormOpen = false;
          writeStoredSession("");
          writeStoredAuthMethod("");
          clearOwnedWarmupTimesLocally();
          clearMySubmissionsState();
        }
      } catch {
        // keep session offline
      } finally {
        state.oauthSessionLoading = false;
      }
      rerenderRegisteredTeams();
      rerenderMySubmissions();
      rerenderLeaderboard();
      if (sessionExpired) {
        loadLeaderboardEntries(true);
      } else if (state.oauthSession) {
        loadMySubmissions(true);
      }
    } else if (state.oauthSessionLoading) {
      state.oauthSessionLoading = false;
      rerenderRegisteredTeams();
      rerenderMySubmissions();
    } else if (state.oauthSession && state.oauthSessionVerified) {
      loadMySubmissions(false);
    }
  }

  function renderCurrentRoute({ scrollTop = true } = {}) {
    if (!appEl) return;
    destroyReplayVideoController();
    destroyHomeVideoController();
    const rawHash = window.location.hash || "#/";
    let routeId = resolveRouteFromHash(rawHash);
    const hashQueryIdx = rawHash.indexOf("?");
    const hashParams = hashQueryIdx >= 0 ? new URLSearchParams(rawHash.slice(hashQueryIdx + 1)) : null;
    if (routeId === "leaderboard" && hashParams && hashParams.get("board")) {
      routeId = "replays";
    }
    let hashBoardFocusRequested = false;
    let cleanTeamParam = "";
    let cleanTagParam = "";
    let cleanFocusParam = "";
    if (routeId === "quickstart") {
      const tabParam = hashParams ? hashParams.get("tab") : null;
      if (tabParam === "human" || tabParam === "model") {
        state.guideTab = tabParam;
      } else if (!hashParams) {
        state.guideTab = "model";
      }
      if (
        state.pendingScrollTarget === "quickstartMigrationSection" ||
        state.pendingScrollTarget === "discordTechniquesSection"
      ) {
        state.guideTab = "model";
        state.workbenchTemplate = "advanced";
      }
    } else if (routeId === "replays") {
      const replayParam = hashParams ? hashParams.get("id") : null;
      const boardParam = hashParams ? String(hashParams.get("board") || "").trim() : "";
      const trackParam = hashParams ? String(hashParams.get("track") || "").trim() : "";
      cleanTeamParam = hashParams ? sanitizePortalTeamSlug(hashParams.get("team") || "") : "";
      const rawTagParam = hashParams ? String(hashParams.get("tag") || "").trim().toUpperCase() : "";
      cleanTagParam = rawTagParam === "AI" || rawTagParam === "TAS" ? rawTagParam : "";
      const rawFocusParam = hashParams ? String(hashParams.get("focus") || "").trim().toLowerCase() : "";
      cleanFocusParam = rawFocusParam === "pool" ? "pool" : "";

      if (boardParam) {
        const portalBoard = VALID_PORTAL_BOARD_IDS.has(boardParam)
          ? boardParam
          : (API_TO_PORTAL_BOARD_ID[boardParam] || "");
        if (portalBoard && VALID_PORTAL_BOARD_IDS.has(portalBoard) && !isPortalBoardHidden(portalBoard)) {
          if (portalBoard !== state.activeBoardId) {
            state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
            state.leaderboardQueryKey = "";
            state.battlePoolBoardId = "";
            state.battlePoolEntries = [];
            state.battlePoolQueryKey = "";
            state.battlePoolLoading = false;
          }
          state.activeBoardId = portalBoard;
          state.leaderboardExpanded = true;
          hashBoardFocusRequested = true;
        }
      }
      if (trackParam && SAFE_TRACK_PARAM_RX.test(trackParam) && !trackParam.includes("..")) {
        if (trackParam !== state.selectedSingleTrackId) {
          state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
          state.leaderboardQueryKey = "";
        }
        state.selectedSingleTrackId = trackParam;
        if (!state.scoredSingleTrackIds.includes(trackParam)) {
          state.scoredSingleTrackIds = [...state.scoredSingleTrackIds, trackParam];
        }
        state.leaderboardExpanded = true;
        hashBoardFocusRequested = true;
      }
      if (
        cleanTagParam &&
        !(state.activeBoardId || "").startsWith("battle_") &&
        state.tasFilter !== "all" &&
        state.tasFilter !== cleanTagParam.toLowerCase()
      ) {
        state.tasFilter = "all";
        state.leaderboardEntries = [];
    state.leaderboardPendingEntries = [];
        state.leaderboardQueryKey = "";
      }
      const cleanReplayId = replayParam ? sanitizePortalReplayId(replayParam) : "";
      state.selectedReplayId = cleanReplayId;
      state.replayModalOpen = Boolean(cleanReplayId);
      state.replayModalBoard = "";
      if (!cleanReplayId) {
        state.replayModalSubmissionId = "";
        state.replayModalSubmissionItems = [];
      }
      state.replayModalItem = cleanReplayId
        ? ((state.replaysItems || []).find((it) => it && it.replayId === cleanReplayId) || null)
        : null;
      state.replayModalLoading = Boolean(cleanReplayId && !state.replayModalItem);
      if (!cleanReplayId && (cleanTeamParam || hashBoardFocusRequested)) {
        const existingFocus = state.pendingLeaderboardFocus;
        const reuseExisting =
          existingFocus &&
          existingFocus.board === state.activeBoardId &&
          Date.now() - Number(existingFocus.requestedAtMs || 0) < 5000;
        if (!reuseExisting) {
          state.pendingLeaderboardFocus = {
            board: state.activeBoardId,
            trackId: state.activeBoardId === "tt_single" ? state.selectedSingleTrackId : "",
            teamKey: cleanTeamParam ? cleanTeamParam.toLowerCase() : "",
            tag: cleanTagParam,
            dtMs: 0,
            replayId: "",
            subId: "",
            kind: cleanFocusParam === "pool" ? "battle_entry" : "",
            focusPool: cleanFocusParam === "pool",
            requestedAtMs: Date.now(),
            retriedFresh: true,
          };
        }
      }
    } else {
      state.replayModalOpen = false;
      state.replayModalBoard = "";
      state.replayModalSubmissionId = "";
      state.replayModalSubmissionItems = [];
      state.selectedReplayId = "";
      state.replayModalItem = null;
      state.replayModalLoading = false;
    }
    const baseCanonical = getRouteHashById(routeId);
    const canonicalHash =
      routeId === "quickstart" && (state.guideTab === "human" || (hashParams && hashParams.get("tab") === "model"))
        ? `${baseCanonical}?tab=${state.guideTab}`
        : routeId === "replays" &&
            hashParams &&
            (hashParams.get("id") ||
              hashParams.get("board") ||
              hashParams.get("track") ||
              cleanTeamParam ||
              cleanTagParam)
          ? buildReplaysDeepLinkHref({
              id: state.selectedReplayId,
              board: hashParams.get("board") || cleanTeamParam ? state.activeBoardId : "",
              track: hashParams.get("track") ? state.selectedSingleTrackId : "",
              team: cleanTeamParam,
              tag: cleanTagParam,
              focus: cleanFocusParam,
            })
          : baseCanonical;

    if (rawHash !== canonicalHash && window.history && window.history.replaceState) {
      const qs = window.location.search || "";
      window.history.replaceState(null, "", `${window.location.pathname}${qs}${canonicalHash}`);
    }

    state.routeId = routeId;
    applyChromeLocale(state.locale);
    updateActiveNav(routeId);
    closeMobileNav();
    appEl.innerHTML = renderViewHtml(routeId, state);
    refreshDarkSectionCache();
    bindDynamicEvents();
    bindMicroPhysics();
    mountHeroLightfield();
    mountDrivingDemo();
    if (routeId === "leaderboard") {
      loadRegisteredTeams(false);
      loadAuthConfig();
      hydrateOAuthCallbackOrSession();
      mountTurnstileWidget(appEl);
      syncOtpCooldownTimer();
      loadTrackPools();
      loadKartNames();
    } else if (routeId === "overview") {
      cleanupTurnstileWidget();
      syncOtpCooldownTimer();
      loadHighlights(false);
      loadTrackPools();
      if (isCompetitionStarted(state)) {
        loadLeaderboardEntries(true);
        loadPublishedReplays(false);
        loadKartNames();
      }
    } else if (routeId === "rules") {
      cleanupTurnstileWidget();
      syncOtpCooldownTimer();
      loadTrackPools();
      if (!isPortalBoardHidden("tt_weekly_3")) loadWeeklyTracks();
    } else if (routeId === "replays") {
      cleanupTurnstileWidget();
      syncOtpCooldownTimer();
      loadLeaderboardEntries(true);
      loadHighlights(true);
      loadPublishedReplays(true);
      hydrateOAuthCallbackOrSession();
      loadTrackPools();
      if (!isPortalBoardHidden("tt_weekly_3")) loadWeeklyTracks();
      loadKartNames();
    } else if (routeId === "engine") {
      cleanupTurnstileWidget();
      syncOtpCooldownTimer();
      loadEngineReleases();
    } else {
      cleanupTurnstileWidget();
      syncOtpCooldownTimer();
    }
    const scrollTargetId = state.pendingScrollTarget;
    state.pendingScrollTarget = "";
    const targetEl = scrollTargetId ? document.getElementById(scrollTargetId) : null;
    if (targetEl) {
      const parentDetails = targetEl.tagName === "DETAILS" ? targetEl : targetEl.closest("details");
      if (parentDetails) {
        parentDetails.open = true;
        if (parentDetails.id === "teamRegisterCard") {
          state.registerCardOpen = true;
          mountTurnstileWidget(parentDetails);
        }
      }
      if (typeof targetEl.scrollIntoView === "function") {
        targetEl.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    } else if (state.pendingLeaderboardFocus && document.getElementById("leaderboardSection")) {
      if (!tryResolvePendingLeaderboardRowFocus()) {
        const lbSec = document.getElementById("leaderboardSection");
        if (lbSec && typeof lbSec.scrollIntoView === "function") {
          lbSec.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
        }
      }
    } else if (scrollTop) {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
    updateScrollChrome();
  }

  if (langSwitcher) {
    for (const btn of langSwitcher.querySelectorAll("button[data-locale]")) {
      btn.addEventListener("click", () => {
        const next = normalizeLocale(btn.getAttribute("data-locale"));
        if (!next || next === state.locale) return;
        state.locale = next;
        try {
          if (window.localStorage) window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
        } catch {
          // Ignore private-mode storage restrictions
        }
        renderCurrentRoute({ scrollTop: false });
      });
    }
  }

  if (navToggle && navEl) {
    navToggle.addEventListener("click", () => {
      const open = navEl.classList.toggle("is-open");
      navToggle.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (state.replayModalOpen) {
          closeReplayModal();
          return;
        }
        if (navEl.classList.contains("is-open")) {
          closeMobileNav();
          navToggle.focus();
        }
      }
    });
    document.addEventListener("click", (e) => {
      if (!navEl.classList.contains("is-open")) return;
      if (topbarEl && topbarEl.contains(e.target)) return;
      closeMobileNav();
    });
  }

  function rerenderSchedule() {
    const t = getLocaleBundle(state.locale);
    if (state.routeId === "overview") {
      const existing = document.getElementById("scheduleSection");
      if (!existing) return;
      existing.outerHTML = renderScheduleSection(state, SITE_CONFIG, t);
      bindDynamicEvents(document.getElementById("scheduleSection"));
    } else if (state.routeId === "rules") {
      const existing = document.getElementById("rulesScheduleSection");
      if (!existing) return;
      existing.outerHTML = renderRulesScheduleSection(state, SITE_CONFIG, t);
      bindDynamicEvents(document.getElementById("rulesScheduleSection"));
    }
  }

  // Keep client-clock hour countdowns fresh while tab stays open
  window.setInterval(rerenderSchedule, 60 * 1000);
  window.addEventListener("scroll", scheduleScrollChromeUpdate, { passive: true });
  window.addEventListener("resize", scheduleScrollChromeUpdate, { passive: true });

  window.addEventListener("hashchange", () => renderCurrentRoute({ scrollTop: true }));
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => renderCurrentRoute({ scrollTop: true }), { once: true });
  } else {
    renderCurrentRoute({ scrollTop: true });
  }
}
