/**
 * Single Source of Truth bridge from `arena/portal/` into `arena/video/`.
 * Reads directly from `arena/portal/i18n.js`, `portal-data.js`, and `site-config.js`
 * so zero facts, tier colors, benchmark numbers, or event names ever drift from the website.
 */

import { getLocaleBundle } from "../../portal/i18n.js";
import {
  ARENA_PHYSICS_STEP_HZ,
  ARENA_PHYSICS_STEP_MS,
  MAX_ACTIVE_BATTLE_POOL,
  MODEL_DECISION_STEP_MS,
  STAR_INVITATIONAL_DELAY_DAYS,
  filterVisiblePortalBoards,
} from "../../portal/portal-data.js";
import { SITE_CONFIG } from "../../portal/site-config.js";

export function loadPortalSnapshot(locale = "zh") {
  const b = getLocaleBundle(locale);
  const visibleEvents = filterVisiblePortalBoards(b.rules.events);
  const visibleTt = filterVisiblePortalBoards(b.timeTrialBoards);
  const visibleBattle = filterVisiblePortalBoards(b.battleBoards);

  return {
    locale: b.locale,
    siteUrl: SITE_CONFIG.siteUrl,
    siteHost: SITE_CONFIG.siteUrl.replace(/^https?:\/\//, ""),
    githubUrl: SITE_CONFIG.githubUrl,
    discordUrl: SITE_CONFIG.discordUrl,
    footerTagline: b.meta.footerTagline,
    constants: {
      maxBattlePool: MAX_ACTIVE_BATTLE_POOL,
      starDelayDays: STAR_INVITATIONAL_DELAY_DAYS,
      physicsStepMs: ARENA_PHYSICS_STEP_MS,
      physicsStepHz: ARENA_PHYSICS_STEP_HZ,
      modelDecisionStepMs: MODEL_DECISION_STEP_MS,
      totalTracks: 141,
      hardTracks: 19,
    },
    home: {
      heroTitle: b.home.heroTitle,
      heroLead: b.home.heroLead,
      tracksSplit: b.home.tracksSplit,
      drivingDemo: b.home.drivingDemo,
      starInvitational: {
        badge: b.home.starInvitational.badge,
        title: b.home.starInvitational.title,
      },
    },
    seasonPhases: b.seasonPhases,
    tiers: b.tiers,
    tierMeta: b.tierMeta,
    events: visibleEvents,
    timeTrialBoards: visibleTt,
    battleBoards: visibleBattle,
    engine: {
      pageTitle: b.engine.pageTitle,
      pageSub: b.engine.pageSub,
      rekartSection: b.engine.rekartSection,
      speedBench: b.engine.speedBench,
      ksvxHero: {
        title: b.engine.ksvxHero.title,
        pillars: b.engine.ksvxHero.pillars,
      },
    },
    security: {
      pageTitle: b.security.pageTitle,
      stage0Notice: b.security.stage0Notice,
      flowSteps: b.security.flowSteps,
      guarantees: b.security.guarantees,
      verifySteps: b.security.verifySteps,
    },
    quickstart: {
      pageTitle: b.quickstart.pageTitle,
      pageSub: b.quickstart.pageSub,
      flowSteps: b.quickstart.flowSteps,
      aiPromptTitle: b.quickstart.aiPromptTitle,
      aiPromptSub: b.quickstart.aiPromptSub,
      deliverableFiles: b.quickstart.deliverableFiles,
      starterTemplates: b.quickstart.starterTemplates.map((t) => ({
        id: t.id,
        name: t.name,
        dir: t.dir,
        summary: t.summary,
        hudSpeed: t.hudSpeed,
        overlayTag: t.overlayTag,
        metrics: t.metrics,
      })),
    },
    disclaimer: b.replays.originalGameDisclaimer,
  };
}
