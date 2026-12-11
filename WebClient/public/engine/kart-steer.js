/*
 * Single-source REKART_PHYS visual steer model.
 *
 * `f_AA4 = steerIn * deg2rad(maxSteer) * exp(-|vFwd / steerConstraint * BC0|)`
 * (same-direction clamp is applied by the physics core before this visual
 * helper is used on a real snapshot).  The visual front-wheel / steering-wheel
 * local Z angle is `+3.0 * f_AA4` (`[ref]`).
 *
 * Shared by the exhibit GameView scenarios, KSV replay decoder, and the Play
 * Lobby main-stage preview so callers never hand-build a second steering
 * formula.
 */

export const REKART_PHYS_STEER_BC0_BASELINE = 1.0;
export const REKART_PHYS_VISUAL_STEER_SCALE = 3.0;

function finiteOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/** Front-wheel visual angle: +3.0 * f_AA4. */
export function visualSteerAngle(fAA4) {
  return REKART_PHYS_VISUAL_STEER_SCALE * finiteOrZero(fAA4);
}

/**
 * @param {object|null|undefined} kartMeta karts.json entry (`core.maxSteer`,
 *   `core.steerConstraint`).
 * @param {number} steerIn signed steer input; positive is left, negative right.
 * @param {number} vFwd forward speed in m/s.
 * @param {{source?: string, inputInferred?: boolean}} [options]
 */
export function buildRekartPhysVisualSteerModel(kartMeta, steerIn, vFwd, {
  source = "rekart_phys visual steer model (f_AA4)",
  inputInferred = true,
} = {}) {
  const core = (kartMeta && kartMeta.core) || {};
  const maxSteerDeg = Number(core.maxSteer);
  const steerConstraint = Number(core.steerConstraint);
  const valid = Number.isFinite(maxSteerDeg) && maxSteerDeg > 0 &&
    Number.isFinite(steerConstraint) && steerConstraint > 0;
  const input = finiteOrZero(steerIn);
  const speed = finiteOrZero(vFwd);
  const fAA4 = valid
    ? input * (maxSteerDeg * Math.PI / 180) *
      Math.exp(-Math.abs(speed / steerConstraint * REKART_PHYS_STEER_BC0_BASELINE))
    : 0;
  const visualWheel = visualSteerAngle(fAA4);
  return {
    steerIn: input,
    vFwd: speed,
    maxSteerDeg: valid ? maxSteerDeg : null,
    steerConstraint: valid ? steerConstraint : null,
    bc0: REKART_PHYS_STEER_BC0_BASELINE,
    fAA4,
    fAA4Deg: fAA4 * 180 / Math.PI,
    visualWheel,
    visualWheelDeg: visualWheel * 180 / Math.PI,
    scale: REKART_PHYS_VISUAL_STEER_SCALE,
    valid,
    inputInferred,
    source,
  };
}
