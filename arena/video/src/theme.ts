export const COLORS = {
  studio: "#f6f8fc",
  ceramic: "#ffffff",
  ceramicSubtle: "#edf1f8",
  obsidian: "#050914",
  obsidian2: "#0a1224",
  obsidian3: "#101b33",
  ink: "#050914",
  inkBody: "#2d3952",
  inkMuted: "#647494",
  cobalt: "#0044ff",
  cobaltDeep: "#0031ba",
  cobaltSoft: "rgba(0, 68, 255, 0.08)",
  cobaltBorder: "rgba(0, 68, 255, 0.28)",
  vermilion: "#ff2612",
  vermilionSoft: "rgba(255, 38, 18, 0.09)",
  vermilionBorder: "rgba(255, 38, 18, 0.30)",
  emerald: "#00c47a",
  emeraldInk: "#047857",
  emeraldSoft: "rgba(0, 196, 122, 0.12)",
  emeraldBorder: "rgba(0, 196, 122, 0.35)",
  amber: "#f59e0b",
  sky: "#38bdf8",
  rule: "rgba(5, 9, 20, 0.09)",
  ruleStrong: "rgba(5, 9, 20, 0.16)",
  ruleDark: "rgba(255, 255, 255, 0.11)",
  ruleDarkStrong: "rgba(255, 255, 255, 0.22)",
} as const;

export const FONTS = {
  sans: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Segoe UI", Roboto, sans-serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "SF Mono", monospace',
} as const;

export const SPRING_SNAPPY = { damping: 18, stiffness: 150, mass: 0.85 };
export const SPRING_SMOOTH = { damping: 22, stiffness: 110, mass: 1.0 };
export const SPRING_POP = { damping: 14, stiffness: 180, mass: 0.75 };
