/**
 * ReKart Arena — Friendly 6-View Static Portal SPA Controller (`zh` / `en` / `ko`).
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
  LEGACY_ROUTE_REDIRECTS,
  PORTAL_ROUTES,
  SEASON_SCHEDULE_TIMELINE,
  SEASON_STATUS,
  computeScheduleSnapshot,
  formatUtc8DateRange,
  formatUtc8IsoDate,
  formatUtc8MonthDay,
} from "./portal-data.js";
import { SITE_CONFIG } from "./site-config.js";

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

export function resolveRouteFromHash(hash) {
  const raw = String(hash || "#/").trim();
  const clean = raw.replace(/^#/, "").replace(/\/+$/, "") || "/";
  const normalized = clean.startsWith("/") ? `#${clean}` : `#/${clean}`;
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROUTE_REDIRECTS, normalized)) {
    return LEGACY_ROUTE_REDIRECTS[normalized];
  }
  const found = PORTAL_ROUTES.find((r) => r.hash === normalized);
  return found ? found.id : "overview";
}

function getRouteHashById(routeId) {
  const found = PORTAL_ROUTES.find((r) => r.id === routeId);
  return found ? found.hash : "#/";
}

function renderCodeBox(command, label, copyLabel) {
  return `
    <div class="code-box">
      <div class="code-bar">
        <span>${esc(label)}</span>
        <button type="button" class="copy-btn" data-copy-code>${esc(copyLabel)}</button>
      </div>
      <pre><code>${esc(command)}</code></pre>
    </div>
  `;
}

function isCompetitionStarted(state = {}) {
  if (state.competitionStarted !== undefined) {
    return Boolean(state.competitionStarted);
  }
  const nowMs = state.nowMs !== undefined ? Number(state.nowMs) : Date.now();
  const timeline = state.timeline || SEASON_SCHEDULE_TIMELINE;
  const phase1StartMs = timeline && timeline.phase1 ? Date.parse(timeline.phase1.startAt) : NaN;
  return Number.isFinite(phase1StartMs) && Number.isFinite(nowMs) && nowMs >= phase1StartMs;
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
      ${meta.monthlyNote ? `<p class="tier-ladder-monthly">${esc(meta.monthlyNote)}</p>` : ""}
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
                  <span class="track-stars" aria-label="difficulty ${Number(tr.difficulty) || 1}">${esc(renderDifficultyStars(tr.difficulty))}</span>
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

function renderSingleTrackPicker(trackPools, selectedTrackId, t) {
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
  const rest = details.filter((tr) => tr.id !== "village_R01");
  const ordered = [featured, ...rest];
  const activeId = ordered.some((tr) => tr.id === selectedTrackId) ? selectedTrackId : "village_R01";

  return `
    <div class="single-track-picker">
      <label class="single-track-label" for="singleTrackSelect">${esc(lb.singleTrackPickerLabel)}</label>
      <div class="single-track-select-row">
        <select id="singleTrackSelect" class="single-track-select" aria-label="${esc(lb.singleTrackPickerLabel)}">
          ${ordered.map((tr) => {
            const labelName = getLocalizedTrackName(tr, t.locale);
            const prefix = tr.id === "village_R01" ? `[${lb.singleTrackFeaturedTag}] ` : "";
            return `<option value="${esc(tr.id)}"${tr.id === activeId ? " selected" : ""}>${esc(prefix)}${esc(labelName)} (${esc(tr.id)})</option>`;
          }).join("")}
        </select>
        <code class="single-track-id-badge" id="singleTrackSelectedBadge">${esc(activeId)}</code>
      </div>
    </div>
  `;
}

function renderLeaderboardSection(activeEngineId, activeTasFilter, t, options = {}) {
  const engine = t.engines[activeEngineId] || t.engines.rekart;
  const tasFilterObj = t.tasFilters.find((f) => f.id === activeTasFilter) || t.tasFilters[0];
  const filterSuffix = tasFilterObj.id === "all" ? "" : `${t.common.filterPrefix}${tasFilterObj.label}`;
  const lb = t.leaderboard;
  const collapsible = Boolean(options.collapsible);
  const expanded = collapsible ? Boolean(options.expanded) : true;
  const trackPools = options.trackPools || null;
  const weeklyTracks = options.weeklyTracks || null;
  const selectedSingleTrackId = options.selectedSingleTrackId || "village_R01";

  const boardBodyHtml = `
      <div class="leaderboard-controls">
        <div class="segmented" role="tablist" aria-label="${esc(lb.engineSwitchAria)}">
          <button
            type="button"
            role="tab"
            class="seg-btn ${engine.id === "rekart" ? "is-active" : ""}"
            data-engine="rekart"
            aria-selected="${engine.id === "rekart" ? "true" : "false"}"
          >${esc(t.engines.rekart.buttonLabel)}</button>
          <button
            type="button"
            role="tab"
            class="seg-btn ${engine.id === "kartsim" ? "is-active" : ""}"
            data-engine="kartsim"
            aria-selected="${engine.id === "kartsim" ? "true" : "false"}"
          >${esc(t.engines.kartsim.buttonLabel)}</button>
        </div>
      </div>

      <p class="engine-note ${engine.id === "kartsim" ? "is-kartsim" : ""}">
        <strong>${esc(engine.shortName)}${t.locale === "zh" ? "：" : ": "}</strong>${esc(engine.note)}
      </p>

      ${renderTierLadderStrip(t, "leaderboardTierLadder")}

      ${renderWeeklySpotlightCard(weeklyTracks, t, "leaderboardWeeklySpotlight")}

      <div class="board-group">
        <div class="board-group-head">
          <h3 class="board-group-title">${esc(lb.ttGroupTitle)}</h3>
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
        </div>
        <div class="board-group-note">
          ${esc(lb.ttGroupNote1)}<code>TAS</code>${esc(lb.ttGroupNote2)}<code>.ksv</code>${esc(lb.ttGroupNote3)}
        </div>
        <ul class="board-list">
          ${t.timeTrialBoards.map((b) => `
            <li class="board-row" data-board-id="${esc(b.id)}">
              <div class="board-main">
                <div class="board-name">${esc(b.name)}</div>
                <div class="board-meta">${esc(b.scope)} · ${esc(b.cost)}</div>
                ${b.id === "tt_single" ? renderSingleTrackPicker(trackPools, selectedSingleTrackId, t) : ""}
              </div>
              <div class="board-status">
                <span class="status-waiting">${esc(t.common.waitingPrefix)}${esc(filterSuffix)}</span>
                <div class="board-replay-hint">${esc(b.replayNote)}</div>
              </div>
            </li>
          `).join("")}
        </ul>
      </div>

      <div class="board-group">
        <div class="board-group-head">
          <h3 class="board-group-title">${esc(lb.battleGroupTitle)}</h3>
        </div>
        <div class="board-group-note">
          ${esc(lb.battleGroupNoteBeforeCode)}<code>.ksv</code>${esc(lb.battleGroupNoteAfterCode)}
        </div>
        <ul class="board-list">
          ${t.battleBoards.map((b) => `
            <li class="board-row" data-board-id="${esc(b.id)}">
              <div class="board-main">
                <div class="board-name">${esc(b.name)}</div>
                <div class="board-meta">${esc(b.scope)} · ${esc(b.cost)}</div>
              </div>
              <div class="board-status">
                <span class="status-waiting">${esc(t.common.waitingPrefix)}</span>
                <div class="board-replay-hint">${esc(b.replayNote)}</div>
              </div>
            </li>
          `).join("")}
        </ul>
      </div>
  `;

  if (collapsible) {
    return `
      <section class="section leaderboard-collapsible ${expanded ? "is-expanded" : "is-collapsed"}" id="leaderboardSection" data-collapsed="${expanded ? "false" : "true"}">
        <div class="leaderboard-collapse-bar">
          <div>
            <h2 class="section-title">${esc(lb.boardsTitle)}</h2>
            <p class="section-sub">${expanded ? `${esc(lb.boardsSubBeforeCode)}<code>.ksv</code>${esc(lb.boardsSubAfterCode)}` : esc(lb.boardsCollapsedHint)}</p>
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
          <p class="section-sub">${esc(lb.boardsSubBeforeCode)}<code>.ksv</code>${esc(lb.boardsSubAfterCode)}</p>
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

function renderRegisteredTeamsSection(state, siteConfig, t) {
  const teams = Array.isArray(state && state.registeredTeams) ? state.registeredTeams : [];
  const oauthSession = state && state.oauthSession ? String(state.oauthSession) : "";
  const myTeams = Array.isArray(state && state.myTeams) ? state.myTeams : [];
  const issuedToken = state && state.issuedToken ? state.issuedToken : null;
  const authNotice = state && state.authNotice ? state.authNotice : null;
  const tokenShell =
    state && (state.tokenShell === "ps" || state.tokenShell === "cmd" || state.tokenShell === "unix")
      ? state.tokenShell
      : "ps";
  const lb = t.leaderboard;
  const colon = t.locale === "zh" ? "：" : ": ";
  const oauthStartUrl =
    typeof siteConfig.githubOAuthStartUrl === "function"
      ? siteConfig.githubOAuthStartUrl()
      : `${siteConfig.apiUrl || "https://api.arena.rekart.racing"}/v1/auth/github/start`;

  return `
    <section class="section" id="registeredTeamsSection">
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
          <div class="teams-empty-title">${esc(lb.emptyTitle)}</div>
          <p>${esc(lb.emptySub)}</p>
        </div>
      ` : `
        <div class="table-card">
          <table class="simple-table compare-table" id="registeredTeamsTable">
            <thead>
              <tr>
                <th scope="col">${esc(lb.colTeamSlug)}</th>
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
                    <td><span class="team-pill is-ok">${esc(lb.statusPassed)}</span></td>
                    <td>${esc(dateStr)}</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      `}

      <div class="card register-card" id="teamRegisterCard">
        <div class="section-header" style="margin-bottom: 14px;">
          <div>
            <h3 class="register-title">${esc(lb.registerTitle)}</h3>
            <p class="section-sub">${esc(lb.registerSub)}</p>
          </div>
        </div>

        <div class="privacy-note" id="regPrivacyNote" role="note">
          <strong>${esc(lb.registerPrivacyTitle)}${colon}</strong>${esc(lb.registerPrivacyBody)}
        </div>

        ${authNotice ? `
          <div class="oauth-msg ${authNotice.kind === "error" ? "is-error" : "is-ok"}" id="oauthRegMessage" role="status">
            ${esc(authNotice.text)}
          </div>
        ` : ""}

        ${!oauthSession ? `
          <ul class="register-rules">
            ${lb.registrationRules.map((line) => `<li>${esc(line)}</li>`).join("")}
          </ul>

          <div class="form-actions">
            <a class="btn btn-primary" id="githubOAuthLoginBtn" href="${esc(oauthStartUrl)}">${esc(lb.registerOAuthBtn)}</a>
          </div>
        ` : `
          <div class="oauth-session-bar" id="oauthSessionBar">
            <span>${esc(lb.registerSignedInBadge)}</span>
            <button type="button" class="btn btn-ghost" id="oauthSignOutBtn">${esc(lb.registerSignOutBtn)}</button>
          </div>

          <form class="oauth-reg-form" id="oauthRegisterForm">
            <div class="oauth-field">
              <label for="oauthTeamInput">${esc(lb.registerFieldTeam)}</label>
              <input type="text" id="oauthTeamInput" name="team" required maxlength="64" pattern="[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}" placeholder="apex-racer-01" autocomplete="off" />
              <span class="oauth-field-hint">${esc(lb.registerFieldTeamHint)}</span>
            </div>
            <div class="oauth-field">
              <label for="oauthBioInput">${esc(lb.registerFieldBio)}</label>
              <input type="text" id="oauthBioInput" name="bio" maxlength="160" placeholder="${esc(lb.registerFieldBioPlaceholder)}" autocomplete="off" />
            </div>
            <label class="oauth-checkbox-row">
              <input type="checkbox" id="oauthRulesCheck" name="rulesAccepted" required />
              <span>${esc(lb.registerFieldRules)}</span>
            </label>
            <div class="form-actions">
              <button type="submit" class="btn btn-primary" id="oauthSubmitBtn">${esc(lb.registerSubmitBtn)}</button>
            </div>
          </form>

          ${myTeams.length > 0 ? `
            <div class="my-teams-box" id="myTeamsBox">
              <div class="my-teams-title">${esc(lb.registerMyTeamsTitle)}</div>
              <div class="my-teams-list">
                ${myTeams.map((mt) => `
                  <div class="my-team-row">
                    <div>
                      <code>${esc(mt.teamSlug)}</code>
                      ${mt.bio ? `<span class="oauth-field-hint"> · ${esc(mt.bio)}</span>` : ""}
                    </div>
                    <button type="button" class="btn btn-ghost" data-issue-token="${esc(mt.teamSlug)}">${esc(lb.registerIssueTokenBtn)}</button>
                  </div>
                `).join("")}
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
            <div class="token-shell-tabs" role="tablist">
              <button type="button" class="token-shell-tab${tokenShell === "ps" ? " is-active" : ""}" data-token-shell="ps" aria-selected="${tokenShell === "ps" ? "true" : "false"}">${esc(lb.registerTokenShellPs)}</button>
              <button type="button" class="token-shell-tab${tokenShell === "cmd" ? " is-active" : ""}" data-token-shell="cmd" aria-selected="${tokenShell === "cmd" ? "true" : "false"}">${esc(lb.registerTokenShellCmd)}</button>
              <button type="button" class="token-shell-tab${tokenShell === "unix" ? " is-active" : ""}" data-token-shell="unix" aria-selected="${tokenShell === "unix" ? "true" : "false"}">${esc(lb.registerTokenShellUnix)}</button>
            </div>
            <div class="code-box" id="tokenShellCodeBox">
              <code id="tokenShellCmd">${esc(renderTokenShellCommand(tokenShell, issuedToken.apiToken))}</code>
              <button class="btn-copy" type="button" data-copy-code>${esc(t.common.copy)}</button>
            </div>
          </div>
        ` : ""}
      </div>
    </section>
  `;
}

function renderLeaderboardView(state, siteConfig, t) {
  const activeEngine = state.activeEngine || "rekart";
  const activeTasFilter = state.tasFilter || "all";
  const started = isCompetitionStarted(state);
  const expanded =
    state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
  const lb = t.leaderboard;

  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(lb.pageTitle)}</h1>
          <p>${esc(lb.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
      ${renderLeaderboardSection(activeEngine, activeTasFilter, t, {
        collapsible: !started,
        expanded,
        trackPools: state.trackPools,
        weeklyTracks: state.weeklyTracks,
        selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
      })}

      ${renderRegisteredTeamsSection(state, siteConfig, t)}

      <div class="doc-banner">
        ${esc(lb.docBannerBefore)}${extLink(siteConfig.repoBlob("arena/api/worker.mjs"), "<code>arena/api/worker.mjs</code>")}${esc(lb.docBannerAnd)}${extLink(siteConfig.repoBlob("arena/cli/rekart-arena-register.mjs"), "<code>arena/cli/rekart-arena-register.mjs</code>")}${esc(lb.docBannerEnd)}
      </div>
    </div>
  `;
}

function renderScheduleSection(state, siteConfig, t) {
  const h = t.home;
  const st = h.scheduleStatus;
  const snap = computeScheduleSnapshot(
    t.seasonPhases,
    state.nowMs !== undefined ? state.nowMs : Date.now(),
    state.timeline || SEASON_SCHEDULE_TIMELINE
  );
  const showLeaderboard = Boolean(
    state.showLeaderboardOnHome !== undefined
      ? state.showLeaderboardOnHome
      : SEASON_STATUS.showLeaderboardOnHome
  );

  let summaryLine = "";
  if (snap.activePhase) {
    if (snap.activePhase.ongoing) {
      summaryLine = st.summaryActiveOngoing(snap.activePhase.step, snap.activePhase.title);
    } else {
      const remText = st.activeRemaining(snap.activePhase.remaining.days, snap.activePhase.remaining.hours);
      summaryLine = st.summaryActive(
        snap.activePhase.step,
        snap.activePhase.title,
        remText,
        snap.activePhase.days
      );
    }
  } else if (snap.beforeAll && snap.phases[0]) {
    const startText = st.startsIn(snap.phases[0].remaining.days, snap.phases[0].remaining.hours);
    summaryLine = st.summaryBeforeAll(startText);
  } else if (snap.allEnded) {
    summaryLine = st.summaryAllEnded;
  }

  const discordTail = siteConfig.discordUrl
    ? `${esc(h.scheduleNoteOr)}${extLink(siteConfig.discordUrl, esc(h.scheduleNoteDiscord))}`
    : "";
  const ruleSuffix =
    snap.activePhase && snap.activePhase.id === "phase0"
      ? ` ${esc(h.scheduleRuleExtension)}${extLink(siteConfig.discussionsUrl, esc(h.scheduleNoteLink))}${discordTail}${esc(h.scheduleNoteEnd)}`
      : ` ${extLink(siteConfig.discussionsUrl, esc(h.scheduleNoteLink))}${discordTail}`;

  return `
    <section class="band-ceramic" id="scheduleSection">
      <div class="container">
        <div class="schedule-card">
          <div class="section-header" style="margin-bottom:0;">
            <h2 class="section-title">${esc(h.scheduleTitle)}</h2>
            <a class="card-link" href="#/rules">${esc(h.scheduleMoreLink)}</a>
          </div>

          <div class="schedule-bar" role="list" aria-label="${esc(h.scheduleBarAria)}">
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
              const weight = p.flexWeight || p.days || 10;
              return `
                <div
                  class="schedule-seg ${p.state === "active" ? "is-active" : p.state === "ended" ? "is-ended" : ""}"
                  role="listitem"
                  style="flex: ${weight} 0 0;"
                  data-phase-id="${esc(p.id)}"
                  data-phase-days="${p.days !== null && p.days !== undefined ? p.days : "ongoing"}"
                  data-phase-state="${esc(p.state)}"
                >
                  <div class="schedule-seg-step">${esc(p.step)}${esc(stateTag)}</div>
                  <div class="schedule-seg-title">${esc(p.title)}</div>
                  <div class="schedule-seg-days">${esc(timeLabel)}</div>
                </div>
              `;
            }).join("")}
          </div>

          <p class="schedule-rule-note" id="scheduleLiveSummary">
            <strong>${esc(summaryLine)}</strong>${ruleSuffix}
          </p>
          ${!showLeaderboard ? `
            <p class="schedule-rule-note" id="homeLeaderboardLinkNote">
              ${esc(h.homeLeaderboardPrefix)}<a class="card-link" href="#/leaderboard">${esc(h.homeLeaderboardLink)}</a>
            </p>
          ` : ""}
        </div>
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
      : SEASON_STATUS.showLeaderboardOnHome
  );
  const h = t.home;

  return `
    <section class="hero-stage" id="heroStage">
      <canvas id="glStage" aria-hidden="true"></canvas>
      <div class="container">
        <div class="hero">
          <h1><span class="hero-title-line">${esc(h.heroTitle)}</span></h1>
          <p class="hero-lead">
            ${esc(h.heroLeadBeforeCode)}<code>.ksv</code>${esc(h.heroLeadAfterCode)}
          </p>
          <div class="hero-actions">
            <a class="btn btn-primary" href="#/quickstart" data-magnetic><span>${esc(h.ctaTrain)}</span><span class="btn-arrow" aria-hidden="true">→</span></a>
            <a class="btn" href="#/leaderboard" data-magnetic>${esc(h.ctaLeaderboard)}</a>
            <a class="btn" href="#/replays">${esc(h.ctaReplays)}</a>
            <a class="btn" href="#/rules">${esc(h.ctaRules)}</a>
            ${extLink(siteConfig.discussionsUrl, esc(h.ctaDiscuss), "btn btn-ghost-link")}
            ${siteConfig.discordUrl ? extLink(siteConfig.discordUrl, esc(h.ctaDiscord), "btn btn-ghost-link") : ""}
          </div>
        </div>
      </div>
    </section>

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

    ${renderScheduleSection(state, siteConfig, t)}

    ${showLeaderboard ? `<div class="container page-body">${renderLeaderboardSection(activeEngine, activeTasFilter, t, {
      trackPools: state.trackPools,
      weeklyTracks: state.weeklyTracks,
      selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
    })}</div>` : ""}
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

function renderSpeedCatalogCardsHtml(filtered, themesMap, t) {
  const r = t.rules;
  if (!filtered.length) {
    return `<div class="catalog-empty">${esc(r.catalogEmpty)}</div>`;
  }
  return `
    <div class="catalog-grid">
      ${filtered.map((tr) => {
        const themeLabel = getLocalizedThemeName(themesMap, tr.theme, t.locale);
        const trackName = getLocalizedTrackName(tr, t.locale);
        return `
          <div class="catalog-card" data-track-id="${esc(tr.id)}" data-theme="${esc(tr.theme)}">
            <div class="catalog-card-top">
              <span class="catalog-theme-badge">${esc(themeLabel)}</span>
              <span class="catalog-meta-right">
                <span class="track-stars" aria-label="difficulty ${Number(tr.difficulty) || 1}">${esc(renderDifficultyStars(tr.difficulty))}</span>
                ${tr.laps ? `<span class="catalog-laps">${esc(r.catalogLapsFmt(tr.laps))}</span>` : ""}
              </span>
            </div>
            <div class="catalog-track-name">${esc(trackName)}</div>
            <div class="catalog-track-id"><code>${esc(tr.id)}</code></div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderSpeedTrackCatalogSection(state, t) {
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

  return `
    <div class="catalog-section" id="allSpeedTracksCatalog">
      <div class="section-header section-header-sub">
        <div>
          <h3 class="section-title section-title-sub">${esc(r.catalogTitle)}</h3>
          <p class="section-sub">${esc(r.catalogSub)}</p>
        </div>
      </div>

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
            value="${esc(activeQuery)}"
            autocomplete="off"
          />
          <div class="catalog-count" id="catalogCount">${esc(r.catalogCountFmt(filtered.length, allDetails.length))}</div>
        </div>
        <div id="catalogGridWrap">
          ${renderSpeedCatalogCardsHtml(filtered, themesMap, t)}
        </div>
      ` : `
        <div class="catalog-loading" id="catalogGridWrap">${esc(t.meta.bootLoading)}</div>
      `}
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

  return `
      <section class="section" id="rulesScheduleSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.whenTitle)}</h2>
            <p class="section-sub">${esc(r.whenSub)}</p>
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
        <p class="schedule-rule-note">
          ${esc(r.whenRuleNoteBefore)}${extLink(siteConfig.discussionsUrl, esc(r.whenRuleNoteLink))}${siteConfig.discordUrl ? `${esc(r.whenRuleNoteOr)}${extLink(siteConfig.discordUrl, esc(r.whenRuleNoteDiscord))}` : ""}${esc(r.whenRuleNoteEnd)}
        </p>
      </section>
  `;
}

function renderRulesView(state, siteConfig, t) {
  const r = t.rules;

  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(r.pageTitle)}</h1>
          <p>${esc(r.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
      ${renderRulesScheduleSection(state, siteConfig, t)}

      <section class="section" id="rulesEventsSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.whatTitle)}</h2>
            <p class="section-sub">${esc(r.whatSub)}</p>
          </div>
        </div>
        <div class="table-card">
          <table class="simple-table events-table" id="rulesEventsTable">
            <thead>
              <tr>
                <th scope="col">${esc(r.colEvent)}</th>
                <th scope="col">${esc(r.colTrackPool)}</th>
                <th scope="col">${esc(r.colScoring)}</th>
                <th scope="col">${esc(r.colCost)}</th>
              </tr>
            </thead>
            <tbody>
              ${r.events.map((ev) => `
                <tr>
                  <th scope="row">
                    <span class="event-stage-pill tone-${esc(ev.tone)}">${esc(ev.stage)}</span>
                    <div class="event-name">${esc(ev.name)}</div>
                  </th>
                  <td>${esc(ev.pool)}</td>
                  <td>${esc(ev.scoring)}</td>
                  <td class="event-cost">${esc(ev.cost)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </section>

      <section class="section" id="rulesTiersSection">
        ${renderTierLadderStrip(t, "rulesTierLadder")}
        ${renderWeeklySpotlightCard(state && state.weeklyTracks, t, "rulesWeeklySpotlight")}
      </section>

      <section class="section" id="rulesCoreSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.howTitle)}</h2>
            <p class="section-sub">${esc(r.howSub)}</p>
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

      <section class="section" id="rulesTracksSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(r.poolSummaryTitle)}</h2>
          </div>
        </div>
        <div class="grid-4 pool-cards" id="rulesPoolCards">
          ${r.poolCards.map((pc) => `
            <article class="card pool-card">
              <span class="pool-badge">${esc(pc.badge)}</span>
              <h3>${esc(pc.name)}</h3>
              <p>${esc(pc.detail)}</p>
            </article>
          `).join("")}
        </div>

        <div class="section-header section-header-sub">
          <div>
            <h3 class="section-title section-title-sub">${esc(r.tracksTitle)}</h3>
            <p class="section-sub">${esc(r.tracksSub)}</p>
          </div>
        </div>

        <div class="track-grid" id="classicTracksGrid">
          ${r.classicTracks.map((tr) => `
            <div class="track-item">
              <span class="track-num">${tr.index}</span>
              <div>
                <div class="track-name">${esc(tr.name)}</div>
                <div class="track-id">${esc(tr.id)}</div>
              </div>
            </div>
          `).join("")}
        </div>

        <div class="section-header section-header-sub">
          <div>
            <h3 class="section-title section-title-sub">${esc(r.hardTracksTitle)}</h3>
            <p class="section-sub">${esc(r.hardTracksSub)}</p>
          </div>
        </div>

        <div class="track-grid" id="hardTracksGrid">
          ${r.hardTracks.map((tr) => `
            <div class="track-item">
              <span class="track-num">${tr.index}</span>
              <div>
                <div class="track-name">${esc(tr.name)}</div>
                <div class="track-id">${esc(tr.id)}</div>
              </div>
            </div>
          `).join("")}
        </div>

        ${renderSpeedTrackCatalogSection(state, t)}

        <div class="doc-banner">
          ${esc(r.docBannerBefore)}${extLink(siteConfig.repoTree("arena/byoa"), "<code>arena/byoa/</code>")}${esc(r.docBannerMiddle)}${extLink(siteConfig.discussionsUrl, esc(r.docBannerLink))}${siteConfig.discordUrl ? `${esc(r.docBannerOr)}${extLink(siteConfig.discordUrl, esc(r.docBannerDiscord))}` : ""}${esc(r.docBannerEnd)}
        </div>
      </section>
    </div>
  `;
}

function renderStepFlowStrip(id, ariaLabel, steps, tone = "blue") {
  const arrowSvg = `<svg class="flow-arrow-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M3 8h9M9 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" /></svg>`;
  return `
    <div class="flow-strip tone-${esc(tone)}" id="${esc(id)}" role="list" aria-label="${esc(ariaLabel)}">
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

function renderKartsimMigrationSection(id, actionHtml, t) {
  const m = t.quickstart.migration;
  return `
    <section class="section" id="${esc(id)}">
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(m.title)}</h2>
          <p class="section-sub">${esc(m.summary)}</p>
        </div>
        ${actionHtml}
      </div>
      <div class="grid-3">
        ${m.reasons.map((item, idx) => `
          <article class="card">
            <div class="step-head">
              <span class="step-num">${idx + 1}</span>
              <h3>${esc(item.title)}</h3>
            </div>
            <p>${esc(item.body)}</p>
          </article>
        `).join("")}
      </div>
    </section>
  `;
}

function renderQuickstartView(siteConfig, t) {
  const q = t.quickstart;
  const aiPrompt = q.buildAiPrompt(siteConfig);

  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(q.pageTitle)}</h1>
          <p>${esc(q.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
      ${renderQuickstartFlowSvg(t)}

      ${q.clientVersionCallout ? `
        <section class="section" id="clientSupportCallout">
          <div class="client-version-callout" role="note">
            <span class="client-version-badge">${esc(q.clientVersionCallout.badge)}</span>
            <h2>${esc(q.clientVersionCallout.title)}</h2>
            <p>${esc(q.clientVersionCallout.body)}</p>
          </div>
        </section>
      ` : ""}

      <section class="section" id="aiPromptSection">
        <div class="prompt-card">
          <div class="prompt-card-head">
            <div>
              <h2 class="section-title">${esc(q.aiPromptTitle)}</h2>
              <p class="section-sub">${esc(q.aiPromptSub)}</p>
            </div>
            <button type="button" class="btn btn-primary copy-prompt-btn" data-copy-code>${esc(q.copyPromptBtn)}</button>
          </div>
          <div class="code-box prompt-box">
            <pre class="prompt-pre"><code>${esc(aiPrompt)}</code></pre>
          </div>
        </div>
      </section>

      <section class="section" id="engineSpeedCallout">
        <div class="callout-card tone-blue">
          <div>
            <h2>${esc(q.engineSpeedCallout.title)}</h2>
            <p>${esc(q.engineSpeedCallout.body)}</p>
          </div>
          <a class="card-link" href="#/engine">${esc(q.engineSpeedCallout.linkText)}</a>
        </div>
      </section>

      ${renderKartsimMigrationSection("quickstartMigrationSection", `<a class="card-link" href="#/engine">${esc(q.migration.linkToEngine)}</a>`, t)}

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">${esc(q.limitsTitle)}</h2>
        </div>
        <div class="table-card">
          <table class="simple-table">
            <tbody>
              ${q.modelLimitRows.map((row) => `
                <tr>
                  <th>${esc(row.item)}</th>
                  <td>${esc(row.limit)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2 class="section-title">${esc(q.templatesTitle)}</h2>
        </div>
        <div class="grid-3">
          ${q.starterTemplates.map((tpl) => `
            <article class="card">
              <h3>${esc(tpl.name)} ${extLink(siteConfig.repoTree(`arena/starter-kit/${tpl.dir}`), `<code>${esc(tpl.dir)}</code>`)}</h3>
              <p>${esc(tpl.summary)}</p>
            </article>
          `).join("")}
        </div>

        <div class="doc-banner">
          ${esc(q.docBannerBefore)}
          ${extLink(siteConfig.repoBlob("arena/SUBMISSION-GUIDE.md"), "<code>arena/SUBMISSION-GUIDE.md</code>")}${esc(q.docBannerSep)}${extLink(siteConfig.repoBlob("arena/README.md"), "<code>arena/README.md</code>")}${esc(q.docBannerSep)}${extLink(siteConfig.repoBlob("arena/byoa/BYOA-SCHEMA.md"), "<code>arena/byoa/BYOA-SCHEMA.md</code>")}${esc(q.docBannerSep)}${extLink(siteConfig.repoBlob("arena/starter-kit/KARTSIM-BYOE.md"), "<code>arena/starter-kit/KARTSIM-BYOE.md</code>")}${esc(q.docBannerEnd)}
        </div>
      </section>
    </div>
  `;
}

function renderSecurityFlowSvg(t) {
  return renderStepFlowStrip("securityFlowSvg", t.security.flowAria, t.security.flowSteps, "emerald");
}

function renderSecurityView(siteConfig, t) {
  const sec = t.security;
  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(sec.pageTitle)}</h1>
          <p>${esc(sec.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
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

function renderEngineView(siteConfig, t) {
  const eng = t.engine;
  const colon = t.locale === "zh" ? "：" : ": ";
  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(eng.pageTitle)}</h1>
          <p>${esc(eng.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
      <section class="grid-2">
        ${eng.cards.map((card) => `
          <article class="card engine-card ${card.id === "speed" || card.id === "verify" ? "is-featured" : ""}">
            <div>
              <h2>${esc(card.title)}</h2>
              <p>${esc(card.body)}</p>
            </div>
            ${card.command ? renderCodeBox(card.command, t.common.verifyCommandLabel, t.common.copy) : ""}
            ${card.id === "verify" ? `
              <div class="card-actions">
                ${extLink(siteConfig.issuesUrl, esc(eng.verifyFeedbackLink), "card-link")}
                ${extLink(siteConfig.repoTree("arena/verify-physics"), esc(eng.verifyPackLink), "card-link")}
              </div>
            ` : ""}
          </article>
        `).join("")}
      </section>

      <section class="section" id="engineDiffSection">
        <div class="section-header">
          <div>
            <h2 class="section-title">${esc(eng.diffTitle)}</h2>
            <p class="section-sub">${esc(eng.diffSub)}</p>
          </div>
        </div>
        <div class="engine-note is-kartsim" id="engineDiffScopeNote" role="note">
          <strong>${esc(eng.diffScopeNote.label)}${colon}</strong>${esc(eng.diffScopeNote.body)}
        </div>
        <div class="table-card">
          <table class="simple-table compare-table">
            <thead>
              <tr>
                <th scope="col">${esc(eng.colAspect)}</th>
                <th scope="col" class="col-rekart">${esc(eng.colRekart)}</th>
                <th scope="col" class="col-kartsim">${esc(eng.colKartsim)}</th>
              </tr>
            </thead>
            <tbody>
              ${eng.diffRows.map((row) => `
                <tr>
                  <th scope="row">${esc(row.aspect)}</th>
                  <td>${esc(row.rekart)}</td>
                  <td>${esc(row.kartsim)}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
        <p class="schedule-rule-note">
          ${esc(eng.compareTipBeforeCode)}<code>${esc(eng.compareTipCode)}</code>${esc(eng.compareTipAfterCode)}
        </p>
      </section>

      ${renderKartsimMigrationSection("engineMigrationSection", `<a class="card-link" href="#/quickstart">${esc(t.quickstart.migration.linkToTrain)}</a>`, t)}

      <div class="doc-banner">
        ${esc(eng.docBanner1)}${extLink(siteConfig.repoBlob("arena/verify-physics/README.md"), "<code>arena/verify-physics/README.md</code>")}${esc(eng.docBanner2)}${extLink(siteConfig.repoBlob("arena/starter-kit/KARTSIM-BYOE.md"), "<code>arena/starter-kit/KARTSIM-BYOE.md</code>")}${esc(eng.docBanner3)}${extLink(siteConfig.issuesUrl, esc(eng.docBannerFeedbackLink))}${esc(eng.docBannerEnd)}
      </div>
    </div>
  `;
}

function renderReplaysView(siteConfig, t) {
  const rp = t.replays;
  const officialHref = `${(siteConfig || SITE_CONFIG).officialGameUrl}/`;
  return `
    <section class="page-hero">
      <div class="container">
        <div class="page-intro">
          <h1>${esc(rp.pageTitle)}</h1>
          <p>${esc(rp.pageSub)}</p>
        </div>
      </div>
    </section>

    <div class="container page-body">
      <section class="card replays-wip-card" id="replaysWipCard">
        <span class="replays-wip-badge">${esc(rp.wipBadge)}</span>
        <h2 class="replays-wip-title">${esc(rp.wipTitle)}</h2>
        <p class="replays-wip-body">
          ${esc(rp.wipBodyBeforeCode)}<code>.ksv</code>${esc(rp.wipBodyAfterCode)}
        </p>
        <div class="replays-wip-actions">
          <a class="btn btn-primary" href="#/quickstart">${esc(rp.ctaTrain)}</a>
          <a class="btn" href="#/leaderboard">${esc(rp.ctaLeaderboard)}</a>
        </div>
      </section>

      <section class="card original-game-notice" id="replaysOriginalGameNotice">
        <h3>${esc(rp.originalGameTitle)}</h3>
        <p class="original-game-body">
          ${esc(rp.originalGameBeforeCode)}<code>.ksv</code>${esc(rp.originalGameBetweenCodeAndLink)}${extLink(officialHref, esc(rp.originalGameLinkLabel), "", { nofollow: true })}${esc(rp.originalGameAfterLink)}
        </p>
        <p class="original-game-disclaimer">${esc(rp.originalGameDisclaimer)}</p>
      </section>
    </div>
  `;
}

export function renderViewHtml(routeId, state = {}) {
  const siteConfig = state.siteConfig || SITE_CONFIG;
  const t = getLocaleBundle(state.locale || DEFAULT_LOCALE);
  switch (routeId) {
    case "leaderboard":
      return renderLeaderboardView(state, siteConfig, t);
    case "replays":
      return renderReplaysView(siteConfig, t);
    case "rules":
      return renderRulesView(state, siteConfig, t);
    case "quickstart":
      return renderQuickstartView(siteConfig, t);
    case "security":
      return renderSecurityView(siteConfig, t);
    case "engine":
      return renderEngineView(siteConfig, t);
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

  function readStoredSession() {
    try {
      return window.sessionStorage ? window.sessionStorage.getItem(SESSION_STORAGE_KEY) || "" : "";
    } catch {
      return "";
    }
  }

  function writeStoredSession(tok) {
    try {
      if (!window.sessionStorage) return;
      if (tok) window.sessionStorage.setItem(SESSION_STORAGE_KEY, tok);
      else window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // ignore private mode
    }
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
    tasFilter: "all",
    leaderboardExpanded: undefined,
    selectedSingleTrackId: "village_R01",
    trackPools: null,
    trackPoolsLoaded: false,
    weeklyTracks: null,
    weeklyTracksLoaded: false,
    catalogTheme: "all",
    catalogQuery: "",
    registeredTeams: [],
    teamsLoaded: false,
    oauthSession: readStoredSession(),
    oauthSessionVerified: false,
    myTeams: [],
    issuedToken: null,
    tokenShell: detectDefaultTokenShell(),
    authNotice: null,
  };

  const appEl = document.getElementById("app");
  const topbarEl = document.getElementById("topbar");
  const scrollLaserEl = document.getElementById("scrollLaser");
  const navEl = document.getElementById("primaryNav");
  const navToggle = document.getElementById("navToggle");
  const langSwitcher = document.getElementById("langSwitcher");
  const brandLink = document.getElementById("brandLink");
  const footerTagline = document.getElementById("footerTagline");
  let stopLightfield = null;

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function updateScrollChrome() {
    const sy = window.scrollY || 0;
    if (scrollLaserEl) {
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      scrollLaserEl.style.width = `${Math.min(100, (sy / max) * 100)}%`;
    }
    if (topbarEl) {
      topbarEl.classList.toggle("scrolled", sy > 12);
      let onDark = false;
      for (const sec of document.querySelectorAll("[data-dark-section]")) {
        const r = sec.getBoundingClientRect();
        if (r.top <= 68 && r.bottom >= 68) {
          onDark = true;
          break;
        }
      }
      topbarEl.classList.toggle("on-dark", onDark);
    }
  }

  function mountHeroLightfield() {
    if (stopLightfield) {
      stopLightfield();
      stopLightfield = null;
    }
    const canvas = document.getElementById("glStage");
    const hero = document.getElementById("heroStage");
    if (!canvas || !hero) return;

    const gl =
      canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance" }) ||
      canvas.getContext("webgl", { alpha: false, antialias: false });
    if (!gl) return;

    const reduced = prefersReducedMotion();
    const ptr = { x: 0.74, y: 0.36, tx: 0.74, ty: 0.36 };
    let rafId = 0;
    let disposed = false;

    const onPointerMove = (e) => {
      const r = hero.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      ptr.tx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      ptr.ty = Math.max(0, Math.min(1, 1.0 - (e.clientY - r.top) / r.height));
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      const w = hero.clientWidth || window.innerWidth;
      const h = hero.clientHeight || 520;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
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
        float ribbon1 = exp(-pow((diag - 0.18) * 3.8, 2.0));
        float ribbon2 = exp(-pow((diag + 0.32) * 5.2, 2.0));
        float wake = exp(-pow((diag - 0.52) * 8.5, 2.0));

        vec3 ceramic  = vec3(0.976, 0.982, 0.994);
        vec3 coolMist = vec3(0.905, 0.938, 0.996);
        vec3 cobalt   = vec3(0.0, 0.267, 1.0);
        vec3 cyan     = vec3(0.0, 0.72, 1.0);
        vec3 vermil   = vec3(1.0, 0.149, 0.071);

        vec3 col = mix(ceramic, coolMist, smoothstep(0.15, 0.88, r));
        col = mix(col, mix(cobalt, cyan, 0.42), ribbon1 * 0.165);
        col = mix(col, cobalt, ribbon2 * 0.085);
        col = mix(col, vermil, wake * 0.075);

        float md = length((uv - u_mouse) * vec2(u_res.x / u_res.y, 1.0));
        col += vec3(0.04, 0.09, 0.22) * exp(-md * md * 3.2) * 0.28;

        float grain = (hash(gl_FragCoord.xy + fract(u_time)) - 0.5) * 0.008;
        col += grain;

        col = mix(vec3(1.0), col, smoothstep(0.0, 0.26, uv.y));
        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }
    `;

    let prog;
    try {
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error("shader compile");
        return s;
      };
      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("program link");
    } catch {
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

    resize();
    hero.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("resize", resize);

    const start = performance.now();
    const render = (now) => {
      if (disposed) return;
      ptr.x += (ptr.tx - ptr.x) * 0.045;
      ptr.y += (ptr.ty - ptr.y) * 0.045;
      const t = reduced ? 1.8 : (now - start) * 0.001;
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, t);
      gl.uniform2f(uMouse, ptr.x, ptr.y);
      gl.uniform1f(uScroll, Math.min(1, (window.scrollY || 0) / Math.max(1, hero.clientHeight || 600)));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (!reduced) rafId = window.requestAnimationFrame(render);
    };
    rafId = window.requestAnimationFrame(render);

    stopLightfield = () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      hero.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("resize", resize);
    };
  }

  function bindMicroPhysics(rootEl = appEl) {
    if (!rootEl || prefersReducedMotion()) return;
    const finePointer = !window.matchMedia || window.matchMedia("(pointer: fine)").matches;
    if (finePointer) {
      for (const btn of rootEl.querySelectorAll("[data-magnetic]")) {
        btn.addEventListener("pointermove", (e) => {
          const r = btn.getBoundingClientRect();
          const dx = (e.clientX - (r.left + r.width / 2)) * 0.14;
          const dy = (e.clientY - (r.top + r.height / 2)) * 0.18;
          btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
        });
        btn.addEventListener("pointerleave", () => {
          btn.style.transform = "";
        });
      }
      for (const sec of rootEl.querySelectorAll("[data-dark-section]")) {
        sec.addEventListener("pointermove", (e) => {
          const r = sec.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          sec.style.setProperty("--mx", `${((e.clientX - r.left) / r.width) * 100}%`);
          sec.style.setProperty("--my", `${((e.clientY - r.top) / r.height) * 100}%`);
        });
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
    if (navEl) {
      navEl.setAttribute("aria-label", t.meta.navAria);
      for (const route of t.routes) {
        const link = navEl.querySelector(`a[data-route="${route.id}"]`);
        if (link) link.textContent = route.label;
      }
    }
    if (navToggle) navToggle.setAttribute("aria-label", t.meta.navToggleAria);
    if (footerTagline) footerTagline.textContent = t.meta.footerTagline;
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
    for (const link of navEl.querySelectorAll("a[data-route]")) {
      const isMatch = link.getAttribute("data-route") === routeId;
      link.classList.toggle("active", isMatch);
      if (isMatch) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  async function copyText(text, btn) {
    const t = getLocaleBundle(state.locale);
    const prev = btn.dataset.originalLabel || btn.textContent;
    btn.dataset.originalLabel = prev;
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
      btn.textContent = t.common.copied;
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch {
      btn.textContent = t.common.copyFailed;
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    }
  }

  function bindDynamicEvents(rootEl = appEl) {
    if (!rootEl) return;
    const t = getLocaleBundle(state.locale);

    for (const btn of rootEl.querySelectorAll("[data-engine]")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-engine");
        if (next && t.engines[next] && next !== state.activeEngine) {
          state.activeEngine = next;
          rerenderLeaderboard();
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-tas-filter]")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-tas-filter");
        if (next && next !== state.tasFilter) {
          state.tasFilter = next;
          rerenderLeaderboard();
        }
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-toggle-leaderboard]")) {
      btn.addEventListener("click", () => {
        const started = isCompetitionStarted(state);
        const cur = state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
        state.leaderboardExpanded = !cur;
        rerenderLeaderboard();
      });
    }

    for (const btn of rootEl.querySelectorAll("[data-copy-code]")) {
      btn.addEventListener("click", () => {
        const container = btn.closest(".code-box, .prompt-card");
        const codeEl = container ? container.querySelector("code") : null;
        if (codeEl) copyText(codeEl.textContent || "", btn);
      });
    }

    const oauthLoginBtn = rootEl.querySelector("#githubOAuthLoginBtn");
    if (oauthLoginBtn && typeof SITE_CONFIG.githubOAuthStartUrl === "function") {
      const returnTarget = `${window.location.origin}${window.location.pathname}#/leaderboard`;
      oauthLoginBtn.setAttribute("href", SITE_CONFIG.githubOAuthStartUrl(returnTarget));
    }

    const signOutBtn = rootEl.querySelector("#oauthSignOutBtn");
    if (signOutBtn) {
      signOutBtn.addEventListener("click", () => {
        state.oauthSession = "";
        state.oauthSessionVerified = false;
        state.myTeams = [];
        state.issuedToken = null;
        state.authNotice = null;
        writeStoredSession("");
        rerenderRegisteredTeams();
      });
    }

    const regForm = rootEl.querySelector("#oauthRegisterForm");
    if (regForm) {
      regForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const lb = getLocaleBundle(state.locale).leaderboard;
        const submitBtn = regForm.querySelector("#oauthSubmitBtn");
        const teamVal = String((regForm.querySelector("#oauthTeamInput")?.value) || "").trim();
        const bioVal = String((regForm.querySelector("#oauthBioInput")?.value) || "").trim();
        const rulesOk = Boolean(regForm.querySelector("#oauthRulesCheck")?.checked);
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = lb.registerSubmittingBtn;
        }
        try {
          const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/teams/register`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${state.oauthSession}`,
            },
            body: JSON.stringify({ team: teamVal, bio: bioVal, rulesAccepted: rulesOk }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.status === 401) {
            state.oauthSession = "";
            state.myTeams = [];
            writeStoredSession("");
            state.authNotice = { kind: "error", text: data.error || lb.registerAuthErrorGeneric };
          } else if (!res.ok || !data.ok) {
            state.authNotice = { kind: "error", text: data.error || `HTTP ${res.status}` };
          } else {
            state.myTeams = Array.isArray(data.teams) ? data.teams : state.myTeams;
            state.issuedToken = {
              team: (data.team && data.team.teamSlug) || teamVal,
              apiToken: data.apiToken,
              expiresAt: data.apiTokenExpiresAt,
            };
            state.authNotice = {
              kind: "ok",
              text: data.action === "updated" ? lb.registerUpdatedMsg : lb.registerSuccessMsg,
            };
            await loadRegisteredTeams(true);
          }
        } catch (err) {
          state.authNotice = { kind: "error", text: err.message || String(err) };
        }
        rerenderRegisteredTeams();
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

    const singleTrackSelect = rootEl.querySelector("#singleTrackSelect");
    if (singleTrackSelect) {
      singleTrackSelect.addEventListener("change", () => {
        state.selectedSingleTrackId = singleTrackSelect.value || "village_R01";
        const badge = document.getElementById("singleTrackSelectedBadge");
        if (badge) badge.textContent = state.selectedSingleTrackId;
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
    if (state.routeId !== "rules") return;
    const existing = document.getElementById("allSpeedTracksCatalog");
    if (!existing) return;
    const t = getLocaleBundle(state.locale);
    existing.outerHTML = renderSpeedTrackCatalogSection(state, t);
    bindDynamicEvents(document.getElementById("allSpeedTracksCatalog"));
  }

  function rerenderWeeklySpotlights() {
    const t = getLocaleBundle(state.locale);
    for (const id of ["leaderboardWeeklySpotlight", "rulesWeeklySpotlight"]) {
      const existing = document.getElementById(id);
      if (existing) {
        existing.outerHTML = renderWeeklySpotlightCard(state.weeklyTracks, t, id);
      }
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
        if (state.routeId === "leaderboard") rerenderLeaderboard();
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

  function rerenderRegisteredTeams() {
    if (state.routeId !== "leaderboard") return;
    const existing = document.getElementById("registeredTeamsSection");
    if (!existing) return;
    existing.outerHTML = renderRegisteredTeamsSection(
      state,
      SITE_CONFIG,
      getLocaleBundle(state.locale)
    );
    bindDynamicEvents(document.getElementById("registeredTeamsSection"));
  }

  function rerenderLeaderboard() {
    const existing = document.getElementById("leaderboardSection");
    if (!existing) return;
    const t = getLocaleBundle(state.locale);
    const started = isCompetitionStarted(state);
    const collapsible = state.routeId === "leaderboard" && !started;
    const expanded = state.leaderboardExpanded !== undefined ? Boolean(state.leaderboardExpanded) : started;
    existing.outerHTML = renderLeaderboardSection(state.activeEngine, state.tasFilter, t, {
      collapsible,
      expanded,
      trackPools: state.trackPools,
      weeklyTracks: state.weeklyTracks,
      selectedSingleTrackId: state.selectedSingleTrackId || "village_R01",
    });
    const updated = document.getElementById("leaderboardSection");
    bindDynamicEvents(updated);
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
    const lb = getLocaleBundle(state.locale).leaderboard;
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
      state.authNotice = { kind: "error", text: `${lb.registerAuthErrorGeneric} (${authError})` };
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
          state.oauthSessionVerified = true;
          state.myTeams = Array.isArray(data.teams) ? data.teams : [];
          state.authNotice = null;
          writeStoredSession(data.sessionToken);
        } else {
          state.authNotice = { kind: "error", text: data.error || lb.registerAuthErrorGeneric };
        }
      } catch (err) {
        state.authNotice = { kind: "error", text: err.message || lb.registerAuthErrorGeneric };
      }
      rerenderRegisteredTeams();
      return;
    }

    if (state.oauthSession && !state.oauthSessionVerified && SITE_CONFIG.apiUrl) {
      state.oauthSessionVerified = true;
      try {
        const res = await fetch(`${SITE_CONFIG.apiUrl}/v1/auth/me`, {
          headers: { Authorization: `Bearer ${state.oauthSession}` },
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          state.myTeams = Array.isArray(data.teams) ? data.teams : [];
        } else if (res.status === 401) {
          state.oauthSession = "";
          state.myTeams = [];
          writeStoredSession("");
        }
      } catch {
        // keep session offline
      }
      rerenderRegisteredTeams();
    }
  }

  function renderCurrentRoute({ scrollTop = true } = {}) {
    if (!appEl) return;
    const rawHash = window.location.hash || "#/";
    const routeId = resolveRouteFromHash(rawHash);
    const canonicalHash = getRouteHashById(routeId);

    if (rawHash !== canonicalHash && window.history && window.history.replaceState) {
      const qs = window.location.search || "";
      window.history.replaceState(null, "", `${window.location.pathname}${qs}${canonicalHash}`);
    }

    state.routeId = routeId;
    applyChromeLocale(state.locale);
    updateActiveNav(routeId);
    closeMobileNav();
    appEl.innerHTML = renderViewHtml(routeId, state);
    bindDynamicEvents();
    bindMicroPhysics();
    mountHeroLightfield();
    if (routeId === "leaderboard") {
      loadRegisteredTeams(false);
      hydrateOAuthCallbackOrSession();
      loadTrackPools();
      loadWeeklyTracks();
    } else if (routeId === "rules") {
      loadTrackPools();
      loadWeeklyTracks();
    }
    if (scrollTop) {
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
  }

  function rerenderSchedule() {
    const t = getLocaleBundle(state.locale);
    if (state.routeId === "overview") {
      const existing = document.getElementById("scheduleSection");
      if (!existing) return;
      existing.outerHTML = renderScheduleSection(state, SITE_CONFIG, t);
    } else if (state.routeId === "rules") {
      const existing = document.getElementById("rulesScheduleSection");
      if (!existing) return;
      existing.outerHTML = renderRulesScheduleSection(state, SITE_CONFIG, t);
    }
  }

  // Keep client-clock hour countdowns fresh while tab stays open
  window.setInterval(rerenderSchedule, 60 * 1000);
  window.addEventListener("scroll", updateScrollChrome, { passive: true });
  window.addEventListener("resize", updateScrollChrome, { passive: true });

  window.addEventListener("hashchange", () => renderCurrentRoute({ scrollTop: true }));
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => renderCurrentRoute({ scrollTop: true }), { once: true });
  } else {
    renderCurrentRoute({ scrollTop: true });
  }
}
