/**
 * ReKart Arena Intro Video — Tri-Locale (`zh` / `en` / `ko`) Storyboard Builder.
 *
 * Narration (`text`) and localized visual card strings come 100% verbatim from
 * `./glm-scripts.json` (authored and fact-checked by GLM 5.4, zero manual edits).
 * This module only attaches structural visual slots (clip paths, layout variants, accents, bumpers).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GLM_SCRIPTS = JSON.parse(fs.readFileSync(path.join(__dirname, "glm-scripts.json"), "utf8"));

export const VIDEO_CONFIG = {
  fps: 30,
  width: 1920,
  height: 1080,
  transitionFrames: 10,
  defaultLeadPadSec: 0.24,
  defaultTailPadSec: 0.42,
  cueGapSec: 0.22,
};

export const VOICE_PROFILES = {
  zh: {
    fishModel: "s3-pro",
    fishVoiceId: "0f08cacd3e354471a4b94dd00b4cc4a3",
    fishSpeed: 1.0,
    qwenSpeaker: "Dylan",
    qwenLanguage: "Chinese",
    qwenInstruct: "用自然松弛、语速明快、有节奏感的科技评测博主口吻讲述，清晰有力，像和朋友聊天一样自然。",
    tempo: 1.14,
    edgeVoice: "zh-CN-YunxiNeural",
    rate: "+8%",
    pitch: "+0Hz",
  },
  en: {
    fishModel: "s3-pro",
    fishVoiceId: "0f08cacd3e354471a4b94dd00b4cc4a3",
    fishSpeed: 1.0,
    qwenSpeaker: "ryan",
    qwenLanguage: "English",
    qwenInstruct: "Speak in a crisp, dynamic, well-paced male tech narrator voice—clear, natural, and conversational.",
    tempo: 1.12,
    edgeVoice: "en-US-GuyNeural",
    rate: "+6%",
    pitch: "+0Hz",
  },
  ko: {
    fishModel: "s3-pro",
    fishVoiceId: "0f08cacd3e354471a4b94dd00b4cc4a3",
    fishSpeed: 1.0,
    qwenSpeaker: "sohee",
    qwenLanguage: "Korean",
    qwenInstruct: "자연스럽고 또렷하며 리듬감 있는 한국어 테크 크리에이터 톤으로, 친구에게 설명하듯 경쾌하게 말해 주세요.",
    tempo: 1.22,
    edgeVoice: "ko-KR-InJoonNeural",
    rate: "+8%",
    pitch: "+0Hz",
  },
};

const SCENE_PADS = {
  s0_cold_open: { leadPadSec: 0.16, tailPadSec: 0.22 },
  s1_overview_and_human_vs_ai: { leadPadSec: 0.3, tailPadSec: 0.44 },
  s2_why_battle_needs_arena: { leadPadSec: 0.3, tailPadSec: 0.46 },
  s3_for_builders_and_security: { leadPadSec: 0.3, tailPadSec: 0.46 },
  s4_timeline_and_cta: { leadPadSec: 0.3, tailPadSec: 0.05 },
  // Legacy 7-scene pads kept for en/ko until synced after zh sign-off
  s1_why_arena: { leadPadSec: 0.34, tailPadSec: 0.48 },
  s2_day60_human_vs_ai: { leadPadSec: 0.32, tailPadSec: 0.48 },
  s3_format_quick: { leadPadSec: 0.32, tailPadSec: 0.48 },
  s4_regular_pc: { leadPadSec: 0.34, tailPadSec: 0.48 },
  s5_first_car: { leadPadSec: 0.32, tailPadSec: 0.48 },
  s6_now_what: { leadPadSec: 0.32, tailPadSec: 0.05 },
};

const SLOT_PRESETS = {
  clip_1: { kind: "clip", clipSrc: "footage/clip-1.mp4", accent: "cobalt" },
  clip_2: { kind: "clip", clipSrc: "footage/clip-2.mp4", accent: "vermilion" },
  clip_3: { kind: "clip", clipSrc: "footage/clip-3.mp4", accent: "vermilion" },
  clip_4: { kind: "clip", clipSrc: "footage/clip-4.mp4", accent: "cobalt" },
  clip_5: { kind: "clip", clipSrc: "footage/clip-5.mp4", accent: "vermilion" },
  clip_6: { kind: "clip", clipSrc: "footage/clip-6.mp4", accent: "cobalt" },
  bumper_intro: { kind: "bumper", clipSrc: "footage/intro-light.mp4", minDurationSec: 3.6 },
  bumper_outro: { kind: "bumper", clipSrc: "footage/outro-light.mp4", minDurationSec: 4.8 },
  // Only `demo_keys_focus` keeps DrivingDemo3DCanvas (AI perception/7-key principle);
  // every gameplay clip (`clip-1..6.mp4`) is used at most once, with zero duplicates.
  demo_vs_split: { kind: "card", variant: "vs_cards", accent: "cobalt" },
  demo_keys_focus: { kind: "demo", variant: "keys_focus", wipe: 0.85 },
  demo_cap_banner: { kind: "card", variant: "hero", accent: "vermilion" },
  demo_human_and_ai: { kind: "card", variant: "human_ai_keys", accent: "cobalt" },
  demo_tt_x10: { kind: "card", variant: "giant_num", accent: "cobalt" },
  demo_first_car: { kind: "card", variant: "hero", accent: "emerald" },
  card_hero: { kind: "card", variant: "hero", accent: "cobalt" },
  card_giant_num: { kind: "card", variant: "giant_num", accent: "cobalt" },
  card_strike: { kind: "card", variant: "strike", accent: "cobalt" },
  card_three_troubles: { kind: "card", variant: "three_troubles", accent: "vermilion" },
  card_grid_32: { kind: "card", variant: "grid_32", accent: "cobalt" },
  card_transfer_ask: { kind: "card", variant: "transfer_ask", accent: "vermilion" },
  card_lock_chip: { kind: "card", variant: "lock_chip", accent: "emerald" },
  card_at_invite: { kind: "card", variant: "at_invite", accent: "vermilion" },
  card_tiers_6: { kind: "card", variant: "tiers_6", accent: "cobalt" },
  card_calendar_end: { kind: "card", variant: "calendar_end", accent: "cobalt" },
  card_speed_roll: { kind: "card", variant: "speed_roll", targetVal: 20000, barPct: 32, accent: "emerald" },
  card_speed_gpu_compare: { kind: "card", variant: "speed_gpu_compare", accent: "vermilion" },
  card_grid_141: { kind: "card", variant: "grid_141", accent: "cobalt" },
  card_two_paths: { kind: "card", variant: "two_paths", accent: "cobalt" },
  card_copy_prompt: { kind: "card", variant: "copy_prompt", accent: "cobalt" },
  card_three_files: { kind: "card", variant: "three_files", accent: "cobalt" },
  card_stage_0: { kind: "card", variant: "stage_bar", activeStage: 0, accent: "cobalt" },
  card_stage_1: { kind: "card", variant: "stage_bar", activeStage: 1, accent: "emerald" },
};

const BEAT_SLOTS = {
  "0.1": SLOT_PRESETS.clip_1,
  "0.2": SLOT_PRESETS.clip_2,
  "0.3": SLOT_PRESETS.bumper_intro,
  "1.1": SLOT_PRESETS.card_hero,
  "1.2": SLOT_PRESETS.clip_3,
  "1.3": SLOT_PRESETS.card_strike,
  "1.4": SLOT_PRESETS.card_three_troubles,
  "1.5": SLOT_PRESETS.card_grid_32,
  "1.6": SLOT_PRESETS.clip_4,
  "1.6b": SLOT_PRESETS.card_hero,
  "1.7": SLOT_PRESETS.demo_vs_split,
  "1.8": SLOT_PRESETS.demo_keys_focus,
  "1.9": SLOT_PRESETS.demo_cap_banner,
  "1.10": SLOT_PRESETS.card_transfer_ask,
  "1.11": SLOT_PRESETS.card_lock_chip,
  "1.12": { ...SLOT_PRESETS.card_strike, accent: "emerald" },
  "2.1": SLOT_PRESETS.demo_human_and_ai,
  "2.2": { ...SLOT_PRESETS.card_giant_num, accent: "vermilion" },
  "2.3": SLOT_PRESETS.clip_5,
  "2.4": { ...SLOT_PRESETS.card_giant_num, accent: "emerald" },
  "2.5": SLOT_PRESETS.card_at_invite,
  "3.1": SLOT_PRESETS.clip_6,
  "3.2": SLOT_PRESETS.demo_tt_x10,
  "3.3": SLOT_PRESETS.card_tiers_6,
  "3.4": SLOT_PRESETS.card_calendar_end,
  "4.1": { ...SLOT_PRESETS.card_hero, accent: "emerald" },
  "4.2": SLOT_PRESETS.card_speed_roll,
  "4.3": SLOT_PRESETS.card_speed_gpu_compare,
  "4.4": SLOT_PRESETS.card_grid_141,
  "5.1": SLOT_PRESETS.card_giant_num,
  "5.2": { ...SLOT_PRESETS.card_giant_num, accent: "emerald" },
  "5.3": SLOT_PRESETS.card_two_paths,
  "5.4": SLOT_PRESETS.card_copy_prompt,
  "5.5": SLOT_PRESETS.demo_first_car,
  "5.6": SLOT_PRESETS.card_three_files,
  "6.1": SLOT_PRESETS.card_stage_0,
  "6.2": SLOT_PRESETS.card_stage_1,
  "6.3": SLOT_PRESETS.bumper_outro,
};

function buildLocaleScenes(locale) {
  const glmScenes = GLM_SCRIPTS[locale];
  if (!Array.isArray(glmScenes)) return null;
  return glmScenes.map((scene) => {
    const pads = SCENE_PADS[scene.id] || {};
    return {
      id: scene.id,
      leadPadSec: pads.leadPadSec ?? VIDEO_CONFIG.defaultLeadPadSec,
      tailPadSec: pads.tailPadSec ?? VIDEO_CONFIG.defaultTailPadSec,
      cues: scene.cues.map((c) => {
        const { beatId, slot: slotName, text, pauseAfterSec, ...visualText } = c;
        const slot = slotName ? SLOT_PRESETS[slotName] : BEAT_SLOTS[beatId];
        if (!slot) throw new Error(`Missing visual slot definition for beatId=${beatId} slot=${slotName}`);
        const { minDurationSec, ...slotVisual } = slot;
        return {
          beatId,
          text,
          subtitle: visualText.giant || text,
          ...(pauseAfterSec !== undefined ? { pauseAfterSec } : {}),
          ...(minDurationSec !== undefined ? { minDurationSec } : {}),
          visual: {
            ...slotVisual,
            ...visualText,
          },
        };
      }),
    };
  });
}

export const SCENES_BY_LOCALE = {
  zh: buildLocaleScenes("zh"),
  en: buildLocaleScenes("en"),
  ko: buildLocaleScenes("ko"),
};
