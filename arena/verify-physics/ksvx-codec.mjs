/*
 * Single-source re-export of the canonical `.ksvx` (`ksvx/v1.0` / `ksvx/v1.1`) codec.
 *
 * The authoritative zero-dependency implementation lives at
 * `WebClient/public/play/ksvx-codec.js` so WebClient gameplay/Replay Theater,
 * Arena CLI/Dashboard/Portal, and cross-engine evaluation share one codebase.
 */
export * from "../../WebClient/public/play/ksvx-codec.js";
export * from "../../WebClient/public/play/ksvx-bin.js";
