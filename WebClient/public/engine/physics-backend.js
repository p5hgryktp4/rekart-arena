/*
 * Physics backend seam -- public barrel.
 *
 * One interface (`PhysicsBackend`: init/step/reset/loadTrack/setInput/
 * setPose/respawn/snapshot/health/diagnostics/dispose):
 *
 *   - `physics-gate.js`   product gate (`resolvePhysicsGate`) + shared helpers;
 *   - `rekart-phys-backend.js`  `rekart_physBackend`, the pinned ABI 7 physics core.
 */
export {
  DEFAULT_PHYSICS_MODE,
  PHYSICS_MODES,
  PHYSICS_FAIL_VALUES,
  resolvePhysicsGate,
  physicsGateRequestsRekartPhys,
  PhysicsBackendError,
} from "./physics-gate.js";
export * from "./rekart-phys-backend.js";
