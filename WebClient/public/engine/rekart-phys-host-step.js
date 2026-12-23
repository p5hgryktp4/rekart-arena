/*
 * Shared pure per-physics-step host orchestration state machine for ReKart.
 *
 * Single source of truth for:
 *   - Caller-data control lock overlay (`AUX_BLOCKED` + `CONTROL_LOCK`) for
 *     both `warpnext` lock phases and post-finish coasting/braking;
 *   - Pre-step host orchestration (`beginStep`): `setAutoResetEnabled`,
 *     `setResetLock`, single frame-level `grantGaugeItem`, fast-path gating;
 *   - Post-step host orchestration (`finishStep`): unconditional core reset
 *     latch draining (`press-reset`, `reset-surface`, `off-track`), core and
 *     external finish cancellation, `warpnext` 4 s / immediate sequences,
 *     unified 1 s locked course respawn (`fall`, `reset-surface`, `reset-gate`,
 *     `off-track`, `auto-reset`, `press-reset`, custom caller reason), and
 *     configurable restore-failure handling (`fail-closed` vs `delegate`);
 *   - Manual course reset (`requestManualReset`) and item inventory capacity
 *     normalization (`1..255`, default `2`);
 *   - Official obstacle clock step ordering (`t_{i-1}` movable pre-step,
 *     `t_{i-1}` obstacles post-step, then advance to `t_i = t_{i-1} + dtMs`).
 *
 * Zero DOM, zero `window`, zero rendering, zero external dependencies.
 */

import {
  computeCourseFloorZ,
  computeCourseRespawnPose,
  computeFallRespawnZ,
  computeWarpnextPose,
  courseGraphToWorld,
  createCourseRespawnSequencer,
  createWarpnextSequencer,
  findCourseResetTriangleHit,
  REKART_PHYS_BOOST_FLAG_CONTROL_LOCK,
} from "./rekart-phys-course-actions.js";

export const DEFAULT_ITEM_INVENTORY_MAX = 2;
export const MIN_ITEM_INVENTORY_MAX = 1;
export const MAX_ITEM_INVENTORY_MAX = 255;

const DEFAULT_FALL_RESPAWN_Z = -30;
const VALID_RESTORE_POLICIES = new Set(["fail-closed", "delegate"]);

export function normalizeItemInventoryMax(cap, fallback = DEFAULT_ITEM_INVENTORY_MAX) {
  const safeFallback =
    typeof fallback === "number" &&
    Number.isInteger(fallback) &&
    fallback >= MIN_ITEM_INVENTORY_MAX &&
    fallback <= MAX_ITEM_INVENTORY_MAX
      ? fallback
      : DEFAULT_ITEM_INVENTORY_MAX;
  if (cap === null || cap === undefined || typeof cap === "boolean" || cap === "") {
    return safeFallback;
  }
  const n = Number(cap);
  if (Number.isInteger(n) && n >= MIN_ITEM_INVENTORY_MAX && n <= MAX_ITEM_INVENTORY_MAX) {
    return n;
  }
  return safeFallback;
}

export function hasWarpnextElements(graph) {
  if (!graph || !Array.isArray(graph.elements) || graph.elements.length === 0) {
    return false;
  }
  return graph.elements.some(
    (el) =>
      el &&
      typeof el.name === "string" &&
      (el.name === "warpnext" || el.name.startsWith("warpnext:")),
  );
}

/**
 * Official obstacle scene clock state (`t_{i-1}` evaluation, `t_i` advance).
 * Movable surfaces update BEFORE `backend.step(dtMs)` at `t_{i-1}`, dynamic
 * obstacles update AFTER `backend.step(dtMs)` at `t_{i-1}`, and the clock then
 * advances to `t_i = t_{i-1} + dtMs`.
 */
export function createObstacleClock(initialMs = 0) {
  const startMs = Number.isFinite(Number(initialMs)) ? Number(initialMs) : 0;
  return {
    timeMs: startMs,
    lastEvalMs: startMs,
    reset(ms = 0) {
      const next = Number.isFinite(Number(ms)) ? Number(ms) : 0;
      this.timeMs = next;
      this.lastEvalMs = next;
      return next;
    },
  };
}

export function runObstacleClockStep(
  clock,
  dtMs,
  {
    hasRuntime = true,
    syncMovable = null,
    stepCore = null,
    syncObstacles = null,
  } = {},
) {
  const stepDt = Number.isFinite(Number(dtMs)) && Number(dtMs) > 0 ? Number(dtMs) : 0;
  const evalMs = clock ? clock.timeMs : 0;
  if (hasRuntime && typeof syncMovable === "function") {
    syncMovable(evalMs);
  }
  const stepResult = typeof stepCore === "function" ? stepCore() : undefined;
  if (hasRuntime) {
    if (typeof syncObstacles === "function") {
      syncObstacles(evalMs);
    }
    if (clock) {
      clock.lastEvalMs = evalMs;
      clock.timeMs = evalMs + stepDt;
    }
  }
  return {
    evalMs,
    nextTimeMs: clock ? clock.timeMs : evalMs + stepDt,
    stepResult,
  };
}

function resolveElement(backend, resolveElementId, forceRefresh) {
  if (typeof resolveElementId === "function") {
    const resolved = resolveElementId(Boolean(forceRefresh));
    if (Number.isInteger(resolved) && resolved >= 0) return resolved;
  }
  if (backend && typeof backend.currentCourseElement === "function") {
    const direct = backend.currentCourseElement();
    if (Number.isInteger(direct) && direct >= 0) return direct;
  }
  return null;
}

function clonePoseForBackend(pose) {
  return {
    position: pose.position.slice(),
    orientation: Array.isArray(pose.orientation) ? pose.orientation.slice() : pose.orientation,
    right: Array.isArray(pose.right) ? pose.right.slice() : null,
    up: Array.isArray(pose.up) ? pose.up.slice() : null,
    forward: Array.isArray(pose.forward) ? pose.forward.slice() : null,
  };
}

export function createKartHostStepController({
  restoreFailurePolicy = "fail-closed",
  includeFinishLock1C0 = true,
  itemInventoryMax: initialItemCap = DEFAULT_ITEM_INVENTORY_MAX,
  allowFallWhenInactive = false,
  requireWorldGraphForRespawn = false,
  seedLastValidCourseElement = undefined,
  useLastValidElementFallback = undefined,
} = {}) {
  const policy = VALID_RESTORE_POLICIES.has(restoreFailurePolicy)
    ? restoreFailurePolicy
    : "fail-closed";
  const useFinishLock1C0 = Boolean(includeFinishLock1C0);
  const allowInactiveFall = Boolean(allowFallWhenInactive);
  const requireGraphForRespawn = Boolean(requireWorldGraphForRespawn);
  const seedLastValidElement =
    seedLastValidCourseElement !== undefined
      ? Boolean(seedLastValidCourseElement)
      : policy === "fail-closed";
  const fallbackToLastValidElement =
    useLastValidElementFallback !== undefined
      ? Boolean(useLastValidElementFallback)
      : policy === "fail-closed";

  const warpSeq = createWarpnextSequencer(null);
  const respawnSeq = createCourseRespawnSequencer({});

  let worldCourseGraph = null;
  let hasWarpEdges = false;
  let courseFloorZ = 0;
  let floorGroundZ = 0;
  let fallRespawnZ = DEFAULT_FALL_RESPAWN_Z;
  let itemInventoryMax = normalizeItemInventoryMax(initialItemCap);
  let lastWarpElementId = null;
  let lastCourseResetPos = null;
  let lastValidCourseElement = null;
  let lock1C0Written = false;
  let raceFinished = false;
  let stepFinishLocked = false;
  let respawnRestoreFailed = false;
  let fairyFovRamp = null;
  let pendingReset = null;
  let justTriggeredBeforeStep = false;
  let pendingBeginEvents = [];
  let pendingBeginPoseJumped = false;
  let pendingBeginRestoreFailed = false;

  function setWorldCourseGraphInternal(graph) {
    worldCourseGraph =
      graph && Array.isArray(graph.elements) && graph.elements.length > 0
        ? graph
        : null;
    hasWarpEdges = hasWarpnextElements(worldCourseGraph);
    if (
      seedLastValidElement &&
      worldCourseGraph &&
      Number.isInteger(worldCourseGraph.startElementId)
    ) {
      lastValidCourseElement = worldCourseGraph.startElementId;
    } else if (!worldCourseGraph || !seedLastValidElement) {
      lastValidCourseElement = null;
    }
  }

  function applyWarpPoseInternal(backend, pose, zeroVel) {
    let applied = null;
    if (backend && typeof backend.warpPose === "function") {
      applied = backend.warpPose(pose, { zeroVel });
    } else if (backend && typeof backend.respawn === "function") {
      applied = backend.respawn(pose);
    }
    if (applied && applied.ok === true) {
      if (typeof backend.consumeResetSurface === "function") {
        backend.consumeResetSurface();
      }
      if (typeof backend.consumePressReset === "function") {
        backend.consumePressReset();
      }
      lastCourseResetPos = null;
      return true;
    }
    warpSeq.reset();
    fairyFovRamp = null;
    return false;
  }

  function applyItemInventoryCap(backend) {
    if (!backend || typeof backend.setItemInventoryMax !== "function") return false;
    const res = backend.setItemInventoryMax(itemInventoryMax);
    return Boolean(res && res.ok === true && res.applied === true);
  }

  function setItemInventoryMax(cap, backend = null) {
    itemInventoryMax = normalizeItemInventoryMax(cap);
    if (backend) return applyItemInventoryCap(backend);
    return true;
  }

  function configureCourse(config = null) {
    warpSeq.reset();
    respawnSeq.reset();
    lastWarpElementId = null;
    lastCourseResetPos = null;
    lastValidCourseElement = null;
    lock1C0Written = false;
    raceFinished = false;
    stepFinishLocked = false;
    respawnRestoreFailed = false;
    fairyFovRamp = null;
    pendingReset = null;
    justTriggeredBeforeStep = false;
    pendingBeginEvents = [];
    pendingBeginPoseJumped = false;
    pendingBeginRestoreFailed = false;
    worldCourseGraph = null;
    hasWarpEdges = false;
    courseFloorZ = 0;
    floorGroundZ = 0;
    fallRespawnZ = DEFAULT_FALL_RESPAWN_Z;

    if (!config || typeof config !== "object") {
      warpSeq.configure(null);
      return {
        worldCourseGraph,
        hasWarpEdges,
        courseFloorZ,
        fallRespawnZ,
      };
    }

    const transform =
      config.transform && typeof config.transform === "object"
        ? config.transform
        : { centerX: 0, centerY: 0, groundZ: 0, mirrorX: false };

    let wg = null;
    if (
      config.worldCourseGraph &&
      Array.isArray(config.worldCourseGraph.elements) &&
      config.worldCourseGraph.elements.length > 0
    ) {
      wg = config.worldCourseGraph;
    } else if (
      config.courseGraph &&
      Array.isArray(config.courseGraph.elements) &&
      config.courseGraph.elements.length > 0
    ) {
      wg = courseGraphToWorld(config.courseGraph, transform);
    }

    setWorldCourseGraphInternal(wg);
    warpSeq.configure(config.warpConfig || null);

    const gZ = Number.isFinite(Number(config.groundZ))
      ? Number(config.groundZ)
      : (Number.isFinite(Number(transform.groundZ)) ? Number(transform.groundZ) : 0);
    floorGroundZ = gZ;

    const floorGraph = config.floorGraph || wg || null;
    const hasTrackMinZ =
      config.trackMinZ !== undefined &&
      config.trackMinZ !== null &&
      Number.isFinite(Number(config.trackMinZ));
    if (floorGraph || hasTrackMinZ) {
      const floorOpts = {
        graph: floorGraph,
        groundZ: 0,
      };
      if (hasTrackMinZ) floorOpts.trackMinZ = Number(config.trackMinZ);
      if (config.legacyFallback !== undefined) {
        floorOpts.legacyFallback = Boolean(config.legacyFallback);
      }
      courseFloorZ = computeCourseFloorZ(floorOpts);
      fallRespawnZ = computeFallRespawnZ(courseFloorZ, gZ);
    }

    return {
      worldCourseGraph,
      hasWarpEdges,
      courseFloorZ,
      fallRespawnZ,
    };
  }

  function resetWarp({ clearLockWritten = false } = {}) {
    warpSeq.reset();
    fairyFovRamp = null;
    lastWarpElementId = null;
    lastCourseResetPos = null;
    if (clearLockWritten) lock1C0Written = false;
  }

  function resetRespawn(backend = null) {
    respawnSeq.reset();
    pendingReset = null;
    justTriggeredBeforeStep = false;
    pendingBeginEvents = [];
    pendingBeginPoseJumped = false;
    pendingBeginRestoreFailed = false;
    if (backend && typeof backend.setResetLock === "function") {
      backend.setResetLock(false);
    }
    lastCourseResetPos = null;
  }

  function reset(backend = null) {
    warpSeq.reset();
    respawnSeq.reset();
    lastWarpElementId = null;
    lastCourseResetPos = null;
    lastValidCourseElement =
      seedLastValidElement &&
      worldCourseGraph &&
      Number.isInteger(worldCourseGraph.startElementId)
        ? worldCourseGraph.startElementId
        : null;
    lock1C0Written = false;
    raceFinished = false;
    stepFinishLocked = false;
    respawnRestoreFailed = false;
    fairyFovRamp = null;
    pendingReset = null;
    justTriggeredBeforeStep = false;
    pendingBeginEvents = [];
    pendingBeginPoseJumped = false;
    pendingBeginRestoreFailed = false;
    if (backend) {
      if (typeof backend.setResetLock === "function") {
        backend.setResetLock(false);
      }
      applyItemInventoryCap(backend);
    }
  }

  function isLock1C0Active(finishLockedOverride = undefined) {
    const warpLock1C0 = Boolean(warpSeq.snapshot().flag1C0);
    const finishLocked =
      finishLockedOverride !== undefined
        ? Boolean(finishLockedOverride)
        : Boolean(raceFinished || stepFinishLocked);
    return warpLock1C0 || (useFinishLock1C0 && finishLocked);
  }

  function applyCallerLockOverlay(data, { finishLocked = undefined } = {}) {
    if (!data || typeof data !== "object") return data;
    const lockActive = isLock1C0Active(finishLocked);
    if (lockActive) {
      const out = { ...data };
      out.AUX_BLOCKED = 1;
      out.RESERVED_FLAG_0 =
        ((Number(out.RESERVED_FLAG_0) || 0) | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0;
      out.RESERVED_FLAG_1 =
        ((Number(out.RESERVED_FLAG_1) || 0) | REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0;
      lock1C0Written = true;
      return out;
    }
    if (lock1C0Written) {
      const out = { ...data };
      out.AUX_BLOCKED = Number(out.AUX_BLOCKED) || 0;
      out.RESERVED_FLAG_0 =
        ((Number(out.RESERVED_FLAG_0) || 0) & ~REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0;
      out.RESERVED_FLAG_1 =
        ((Number(out.RESERVED_FLAG_1) || 0) & ~REKART_PHYS_BOOST_FLAG_CONTROL_LOCK) >>> 0;
      lock1C0Written = false;
      return out;
    }
    return data;
  }

  function applyRespawnTeleportPose(backend, pose) {
    if (!backend || !pose) return false;
    const cloned = clonePoseForBackend(pose);
    let applied = null;
    let usedFallbackRespawn = false;
    if (typeof backend.warpPose === "function") {
      applied = backend.warpPose(cloned, { zeroVel: true });
    } else if (typeof backend.respawn === "function") {
      applied = backend.respawn(cloned);
      usedFallbackRespawn = true;
    }
    if (applied && applied.ok === true) {
      if (usedFallbackRespawn && typeof backend.setResetLock === "function") {
        backend.setResetLock(true);
      }
      lastCourseResetPos = null;
      return true;
    }
    return false;
  }

  function beginStep(
    backend,
    {
      dtMs = 0,
      activeRaceStage = true,
      finishLocked: finishLockedOpt = false,
      skipGrant = false,
      released = true,
      hasCoreState = true,
      resolveElementId = null,
    } = {},
  ) {
    const dt = Number.isFinite(Number(dtMs)) && Number(dtMs) > 0 ? Number(dtMs) : 0;
    const warpSnap = warpSeq.snapshot();
    const warpBlocks = Boolean(warpSnap.blocksStageAction);
    const warpLock1C0 = Boolean(warpSnap.flag1C0);
    const finishLocked = Boolean(raceFinished || finishLockedOpt);
    stepFinishLocked = finishLocked;
    const events = [];
    let poseJumped = false;
    pendingBeginEvents = [];
    pendingBeginPoseJumped = false;
    pendingBeginRestoreFailed = false;

    const canRunRespawn = !requireGraphForRespawn || Boolean(worldCourseGraph);

    // Cancel any active or queued respawn if stage is finished, pre-GO, warping,
    // or lacks core state.
    if (finishLocked || !released || warpBlocks || !hasCoreState) {
      pendingReset = null;
      justTriggeredBeforeStep = false;
      if (respawnSeq.snapshot().active) {
        respawnSeq.reset();
        if (backend && typeof backend.setResetLock === "function") {
          backend.setResetLock(false);
        }
        lastCourseResetPos = null;
        events.push({
          type: "respawn-cancelled",
          reason: finishLocked
            ? "finished"
            : (!released ? "not-released" : (warpBlocks ? "warp" : "no-core")),
        });
      }
    } else if (canRunRespawn && backend) {
      // Slot 1: RespawnSM (stamp on frame after trigger, >500 teleport, >1000 unfreeze, >2000 ghost end).
      if (justTriggeredBeforeStep) {
        justTriggeredBeforeStep = false;
      } else if (respawnSeq.snapshot().active && dt > 0) {
        const prevReason = respawnSeq.snapshot().reason;
        const rs = respawnSeq.advance(dt);
        let teleportFailed = false;
        if (rs.shouldTeleport) {
          let el = resolveElement(backend, resolveElementId, true);
          if (
            el === null &&
            fallbackToLastValidElement &&
            Number.isInteger(lastValidCourseElement) &&
            lastValidCourseElement >= 0
          ) {
            el = lastValidCourseElement;
          }
          const pose =
            worldCourseGraph && Number.isInteger(el) && el >= 0
              ? computeCourseRespawnPose(worldCourseGraph, el)
              : null;
          if (pose && applyRespawnTeleportPose(backend, pose)) {
            lastValidCourseElement = el;
            poseJumped = true;
            events.push({
              type: "respawn-teleported",
              reason: prevReason || rs.reason || rs.completedReason,
              elementId: el,
              pose,
              respawnSnapshot: respawnSeq.snapshot(),
            });
          } else {
            teleportFailed = true;
            pendingBeginRestoreFailed = true;
            pendingReset = null;
            lastCourseResetPos = null;
            if (typeof backend.setResetLock === "function") {
              backend.setResetLock(false);
            }
            if (policy === "fail-closed") {
              respawnRestoreFailed = true;
              respawnSeq.reset();
            } else {
              respawnSeq.completeLockToGhost();
            }
            events.push({
              type: "respawn-restore-failed",
              reason: prevReason || rs.reason || rs.completedReason,
              elementId: el,
            });
          }
        }
        if (!teleportFailed && rs.shouldUnfreeze && (respawnSeq.snapshot().phase !== 0 || rs.ghostEnded)) {
          if (typeof backend.setResetLock === "function") {
            backend.setResetLock(false);
          }
          events.push({
            type: "respawn-unfrozen",
            reason: rs.completedReason || prevReason,
            respawnSnapshot: respawnSeq.snapshot(),
          });
        }
        if (!teleportFailed && rs.ghostEnded) {
          events.push({
            type: "respawn-ghost-ended",
            reason: rs.completedReason || prevReason,
            respawnSnapshot: respawnSeq.snapshot(),
          });
        }
      }

      // Slot 2: consume the course-reset trigger latched by the previous frame.
      if (pendingReset !== null && !respawnRestoreFailed) {
        const trig = pendingReset;
        pendingReset = null;
        // Course resets only settle the reset gauge when entering from phase 0.
        // Fall-recovery re-entry from phase 3 is a host safety extension, so it
        // suppresses duplicate gauge settlement when prevPhase !== 0.
        const prevPhase = respawnSeq.snapshot().phase;
        if (respawnSeq.trigger(trig.reason, { bypassCooldown: Boolean(trig.bypassCooldown) })) {
          if (typeof backend.setResetLock === "function") {
            backend.setResetLock(true);
          }
          if (prevPhase === 0 && typeof backend.settleResetGauge === "function") {
            backend.settleResetGauge(false);
          }
          lastCourseResetPos = null;
          events.push({
            type: "respawn-triggered",
            reason: trig.reason,
            bypassCooldown: Boolean(trig.bypassCooldown),
            respawnSnapshot: respawnSeq.snapshot(),
          });
        }
      }
    }

    const respawnSnap = respawnSeq.snapshot();
    const respawnLocked = Boolean(respawnSnap.locked);
    const lock1C0 = warpLock1C0 || (useFinishLock1C0 && finishLocked);
    const inputBlocked = warpBlocks || finishLocked;
    const actionBlocked = warpBlocks || respawnLocked || finishLocked;
    const canUseFastPath = !lock1C0 && !lock1C0Written;

    if (backend) {
      if (typeof backend.setAutoResetEnabled === "function") {
        backend.setAutoResetEnabled(Boolean(activeRaceStage) && !finishLocked);
      }
      if (respawnLocked && !finishLocked) {
        if (
          typeof backend.setResetLock === "function" &&
          (typeof backend.resetLock !== "function" || !backend.resetLock())
        ) {
          backend.setResetLock(true);
        }
      }
      if (!inputBlocked && !skipGrant) {
        if (typeof backend.grantGaugeItem === "function") {
          backend.grantGaugeItem();
        }
      }
    }

    pendingBeginEvents = events;
    pendingBeginPoseJumped = poseJumped;

    return {
      warpBlocks,
      warpLock1C0,
      respawnLocked,
      finishLocked,
      lock1C0,
      inputBlocked,
      actionBlocked,
      canUseFastPath,
      poseJumped,
      events,
      respawnSnapshot: respawnSnap,
    };
  }

  function requestManualReset(
    backend,
    {
      released = false,
      finishLocked: finishLockedOpt = false,
      hasCoreState = true,
      hasFallbackPose = false,
      resolveElementId = null,
      reason = "manual-reset",
      bypassCooldown = false,
      consumeIfBlocked = true,
    } = {},
  ) {
    const finishLocked = Boolean(raceFinished || finishLockedOpt);
    if (!backend || !released || finishLocked || !hasCoreState) {
      return { consumed: false, triggered: false, reason: null, respawnSnapshot: respawnSeq.snapshot() };
    }
    if (warpSeq.snapshot().blocksStageAction) {
      return {
        consumed: Boolean(consumeIfBlocked),
        triggered: false,
        reason: "warp-blocked",
        respawnSnapshot: respawnSeq.snapshot(),
      };
    }
    const rSnap = respawnSeq.snapshot();
    if (pendingReset !== null) {
      return {
        consumed: Boolean(consumeIfBlocked),
        triggered: false,
        reason: "pending-reset",
        respawnSnapshot: rSnap,
      };
    }
    if (rSnap.locked || (!bypassCooldown && rSnap.active)) {
      return {
        consumed: Boolean(consumeIfBlocked),
        triggered: false,
        reason: rSnap.locked ? "already-active" : "cooldown",
        respawnSnapshot: rSnap,
      };
    }
    if (!hasFallbackPose) {
      const el = resolveElement(backend, resolveElementId, true);
      const effectiveEl =
        Number.isInteger(el) && el >= 0
          ? el
          : (fallbackToLastValidElement ? lastValidCourseElement : null);
      const pose =
        worldCourseGraph && Number.isInteger(effectiveEl) && effectiveEl >= 0
          ? computeCourseRespawnPose(worldCourseGraph, effectiveEl)
          : null;
      if (!pose) {
        return {
          consumed: false,
          triggered: false,
          reason: "no-pose",
          respawnSnapshot: respawnSeq.snapshot(),
        };
      }
    }
    if (!respawnSeq.trigger(reason, { bypassCooldown: Boolean(bypassCooldown) })) {
      return {
        consumed: Boolean(consumeIfBlocked),
        triggered: false,
        reason: "rejected",
        respawnSnapshot: respawnSeq.snapshot(),
      };
    }
    pendingReset = null;
    justTriggeredBeforeStep = true;
    if (typeof backend.setResetLock === "function") {
      backend.setResetLock(true);
    }
    if (typeof backend.settleResetGauge === "function") {
      backend.settleResetGauge(true);
    }
    lastCourseResetPos = null;
    return {
      consumed: true,
      triggered: true,
      reason,
      zeroMotionSnapshot: true,
      respawnSnapshot: respawnSeq.snapshot(),
    };
  }

  function triggerCourseReset(
    backend,
    reason,
    {
      released = false,
      finishLocked: finishLockedOpt = false,
      hasCoreState = true,
      bypassCooldown = false,
    } = {},
  ) {
    const finishLocked = Boolean(raceFinished || finishLockedOpt);
    if (!backend || !released || finishLocked || !hasCoreState) {
      return { triggered: false, respawnSnapshot: respawnSeq.snapshot() };
    }
    if (warpSeq.snapshot().blocksStageAction) {
      return { triggered: false, respawnSnapshot: respawnSeq.snapshot() };
    }
    const prevPhase = respawnSeq.snapshot().phase;
    if (!respawnSeq.trigger(reason, { bypassCooldown: Boolean(bypassCooldown) })) {
      return { triggered: false, respawnSnapshot: respawnSeq.snapshot() };
    }
    pendingReset = null;
    justTriggeredBeforeStep = true;
    if (typeof backend.setResetLock === "function") {
      backend.setResetLock(true);
    }
    const isManualReset = reason === "manual-reset";
    if (typeof backend.settleResetGauge === "function" && (isManualReset || prevPhase === 0)) {
      backend.settleResetGauge(isManualReset);
    }
    lastCourseResetPos = null;
    return {
      triggered: true,
      reason,
      zeroMotionSnapshot: true,
      respawnSnapshot: respawnSeq.snapshot(),
    };
  }

  function finishStep(
    backend,
    frameView,
    {
      dtMs = 0,
      activeRaceStage = true,
      finishLocked: finishLockedOpt = false,
      throttleDown = false,
      reverseDown = false,
      extraResetReason = null,
      resolveElementId = null,
      hasCoreState = true,
    } = {},
  ) {
    const events = pendingBeginEvents.length > 0 ? pendingBeginEvents.slice() : [];
    const beginPoseJumped = pendingBeginPoseJumped;
    const beginRestoreFailed = pendingBeginRestoreFailed;
    pendingBeginEvents = [];
    pendingBeginPoseJumped = false;
    pendingBeginRestoreFailed = false;
    const dt = Number.isFinite(Number(dtMs)) && Number(dtMs) > 0 ? Number(dtMs) : 0;
    const makeResult = (poseJumped = false, zeroMotionSnapshot = false, finishTriggered = false) => ({
      poseJumped: Boolean(poseJumped || beginPoseJumped),
      zeroMotionSnapshot,
      finishTriggered,
      events,
      warpSnapshot: warpSeq.snapshot(),
      respawnSnapshot: respawnSeq.snapshot(),
      fairyFovRamp,
    });

    if (!backend || !frameView) {
      return makeResult(false, false, false);
    }

    // 1. Always drain core one-shot reset latches once per physics step so
    // pre-GO / finish / warp / lock / ghost never retain a stale trigger.
    const hitPressReset =
      Boolean(hasCoreState) &&
      typeof backend.consumePressReset === "function" &&
      Boolean(backend.consumePressReset());
    const hitResetSurface =
      Boolean(hasCoreState) &&
      typeof backend.consumeResetSurface === "function" &&
      Boolean(backend.consumeResetSurface());
    const hitOffTrack =
      Boolean(hasCoreState) &&
      typeof backend.consumeOffTrackLatch610 === "function" &&
      Boolean(backend.consumeOffTrackLatch610());

    // Track last valid course element observed from live frames (when caller
    // already decoded `courseElementId` into `frameView`).
    if (
      frameView.courseElementId !== undefined &&
      frameView.courseElementId !== null
    ) {
      const elNum = Number(frameView.courseElementId);
      if (Number.isInteger(elNum) && elNum >= 0) {
        lastValidCourseElement = elNum;
      }
    }

    // 2. Core finish has highest priority: process BEFORE warp/respawn so a
    // finish crossing while locked/warping is never dropped and never applies
    // a post-finish pose.
    if (frameView.finished === true) {
      const newlyFinished = !raceFinished;
      raceFinished = true;
      stepFinishLocked = true;
      pendingReset = null;
      justTriggeredBeforeStep = false;
      if (typeof backend.setAutoResetEnabled === "function") {
        backend.setAutoResetEnabled(false);
      }
      const hadRespawn = respawnSeq.snapshot().active;
      respawnSeq.reset();
      if (typeof backend.setResetLock === "function") {
        backend.setResetLock(false);
      }
      if (hadRespawn) {
        events.push({ type: "respawn-cancelled", reason: "finished" });
      }
      const hadWarp = warpSeq.snapshot().active;
      warpSeq.reset();
      fairyFovRamp = null;
      if (hadWarp) {
        events.push({ type: "warp-cancelled", reason: "finished" });
      }
      lastWarpElementId = null;
      lastCourseResetPos = null;
      if (newlyFinished) {
        events.push({ type: "finished" });
      }
      return makeResult(false, false, newlyFinished);
    }

    // 3. External or existing finish lock cancels any active warp/respawn.
    const finishLocked = Boolean(raceFinished || finishLockedOpt);
    if (finishLocked) {
      stepFinishLocked = true;
      pendingReset = null;
      justTriggeredBeforeStep = false;
      if (warpSeq.snapshot().active) {
        warpSeq.reset();
        fairyFovRamp = null;
        events.push({ type: "warp-cancelled", reason: "finished" });
      }
      lastWarpElementId = null;
      if (respawnSeq.snapshot().active) {
        respawnSeq.reset();
        if (typeof backend.setResetLock === "function") {
          backend.setResetLock(false);
        }
        events.push({ type: "respawn-cancelled", reason: "finished" });
      }
      lastCourseResetPos = null;
      return makeResult(false, false, false);
    }

    const released = frameView.released === true;
    const respawnSnapPre = respawnSeq.snapshot();
    const respawnLockedPre = Boolean(respawnSnapPre.locked);
    const warpSnapPre = warpSeq.snapshot();
    const warpActivePre = Boolean(warpSnapPre.active);
    const warpBlocksPre = Boolean(warpSnapPre.blocksStageAction);

    // 4. `warpnext` 4 s / immediate sequence (runs before respawn handling).
    // While respawn is locked, only an already-active blocking warp may advance.
    if (
      released &&
      hasCoreState &&
      worldCourseGraph &&
      (warpActivePre || hasWarpEdges) &&
      (!respawnLockedPre || warpBlocksPre)
    ) {
      if (warpActivePre) {
        const ws = warpSeq.advance(dt);
        fairyFovRamp = ws.fairyFovRamp || null;
        if (ws.teleportPose) {
          const ok = applyWarpPoseInternal(backend, ws.teleportPose, true);
          if (ok) {
            fairyFovRamp = null;
            events.push({
              type: "warp-applied",
              zeroVel: true,
              fairyFovRamp: null,
              elementId: lastWarpElementId,
              pose: ws.teleportPose,
            });
            return makeResult(true, false, false);
          }
          events.push({
            type: "warp-failed",
            zeroVel: true,
            elementId: lastWarpElementId,
          });
        }
      } else if (!respawnLockedPre && hasWarpEdges) {
        fairyFovRamp = null;
        const curEl = resolveElement(backend, resolveElementId, false);
        if (curEl !== null) {
          lastValidCourseElement = curEl;
        }
        if (curEl !== null && curEl !== lastWarpElementId) {
          lastWarpElementId = null;
          const wp = computeWarpnextPose(worldCourseGraph, curEl);
          if (wp && warpSeq.trigger(curEl, wp)) {
            lastWarpElementId = curEl;
            const imm = warpSeq.consumeImmediateWarp();
            if (imm) {
              const ok = applyWarpPoseInternal(backend, imm, false);
              if (ok) {
                fairyFovRamp = warpSeq.snapshot().fairyFovRamp || null;
                events.push({
                  type: "warp-applied",
                  zeroVel: false,
                  fairyFovRamp,
                  elementId: curEl,
                  pose: imm,
                });
                return makeResult(true, false, false);
              }
              events.push({
                type: "warp-failed",
                zeroVel: false,
                elementId: curEl,
              });
            } else if (warpSeq.snapshot().blocksStageAction) {
              lastCourseResetPos = null;
              events.push({
                type: "warp-started",
                elementId: curEl,
              });
            }
          }
        }
      }
    }

    const warpBlocksPost = Boolean(warpSeq.snapshot().blocksStageAction);
    const warpBlockedNow = warpBlocksPre || warpBlocksPost;

    // 5. Course respawn cancellation & next-frame CheckKartReset trigger latch.
    const canRunRespawn = !requireGraphForRespawn || Boolean(worldCourseGraph);
    if (!canRunRespawn) {
      return makeResult(false, false, false);
    }

    if (!released || warpBlockedNow || !hasCoreState) {
      pendingReset = null;
      justTriggeredBeforeStep = false;
      if (respawnSeq.snapshot().active) {
        respawnSeq.reset();
        if (typeof backend.setResetLock === "function") {
          backend.setResetLock(false);
        }
        lastCourseResetPos = null;
        events.push({
          type: "respawn-cancelled",
          reason: !released ? "not-released" : (warpBlockedNow ? "warp" : "no-core"),
        });
      }
      if (!warpBlockedNow && !warpSeq.snapshot().active) {
        lastCourseResetPos = null;
      }
      return makeResult(false, false, false);
    }

    if (beginRestoreFailed) {
      pendingReset = null;
      lastCourseResetPos = null;
      return makeResult(false, false, false);
    }

    const rSnap = respawnSeq.snapshot();
    if (!respawnRestoreFailed && !rSnap.locked) {
      const pos = frameView.position;
      const hasPos = Array.isArray(pos) && pos.length >= 3;
      const hitFall =
        (Boolean(activeRaceStage) || allowInactiveFall) &&
        hasPos &&
        pos[2] < fallRespawnZ;

      let reason = null;
      if (hitFall) {
        reason = "fall";
      } else if (activeRaceStage && hasCoreState) {
        const hitAutoReset =
          typeof backend.pollAutoReset === "function" &&
          backend.pollAutoReset(
            Number(frameView.timeMs) || 0,
            Boolean(throttleDown),
            Boolean(reverseDown),
            true,
            !frameView.grounded,
          ) === true;
        const hitResetGate = Boolean(
          worldCourseGraph &&
            lastCourseResetPos &&
            hasPos &&
            findCourseResetTriangleHit(worldCourseGraph, lastCourseResetPos, pos) !== null,
        );
        if (hitResetSurface) reason = "reset-surface";
        else if (hitResetGate) reason = "reset-gate";
        else if (hitOffTrack) reason = "off-track";
        else if (hitAutoReset) reason = "auto-reset";
        else if (hitPressReset) reason = "press-reset";
        else if (typeof extraResetReason === "string" && extraResetReason) {
          reason = extraResetReason;
        }
      }

      if (reason) {
        const bypassCooldown = reason === "fall";
        if (rSnap.phase === 0 || (rSnap.phase === 3 && bypassCooldown)) {
          pendingReset = { reason, bypassCooldown };
          lastCourseResetPos = null;
          return makeResult(false, false, false);
        }
      }

      lastCourseResetPos = hasPos ? pos.slice(0, 3) : null;
    } else {
      lastCourseResetPos = null;
    }

    return makeResult(false, false, false);
  }

  return {
    configureCourse,
    configureWarp(warpConfig) {
      warpSeq.configure(warpConfig || null);
    },
    setItemInventoryMax,
    applyItemInventoryCap,
    reset,
    resetWarp,
    resetRespawn,
    applyCallerLockOverlay,
    isLock1C0Active,
    isLock1C0ActiveOrPending(finishLockedOverride = undefined) {
      return isLock1C0Active(finishLockedOverride) || lock1C0Written;
    },
    beginStep,
    finishStep,
    requestManualReset,
    triggerCourseReset,
    getWarpSnapshot() {
      return warpSeq.snapshot();
    },
    getRespawnSnapshot() {
      return respawnSeq.snapshot();
    },
    isWarpBlockingAction() {
      return Boolean(warpSeq.snapshot().blocksStageAction);
    },
    isRespawnLocked() {
      return Boolean(respawnSeq.snapshot().locked);
    },
    isFinished() {
      return raceFinished;
    },
    isRestoreFailed() {
      return respawnRestoreFailed;
    },
    getItemInventoryMax() {
      return itemInventoryMax;
    },
    getFallRespawnZ() {
      return fallRespawnZ;
    },
    getCourseFloorZ() {
      return courseFloorZ;
    },
    get warpSequencer() {
      return warpSeq;
    },
    get respawnSequencer() {
      return respawnSeq;
    },
    get worldCourseGraph() {
      return worldCourseGraph;
    },
    set worldCourseGraph(g) {
      setWorldCourseGraphInternal(g);
    },
    get hasWarpEdges() {
      return hasWarpEdges;
    },
    get courseFloorZ() {
      return courseFloorZ;
    },
    set courseFloorZ(v) {
      const next =
        v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v))
          ? Number(v)
          : 0;
      courseFloorZ = next;
      fallRespawnZ = computeFallRespawnZ(courseFloorZ, floorGroundZ);
    },
    get fallRespawnZ() {
      return fallRespawnZ;
    },
    set fallRespawnZ(v) {
      if (v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v))) {
        fallRespawnZ = Number(v);
      }
    },
    get lastWarpElementId() {
      return lastWarpElementId;
    },
    set lastWarpElementId(v) {
      lastWarpElementId = Number.isInteger(v) ? v : null;
    },
    get lastCourseResetPos() {
      return lastCourseResetPos;
    },
    set lastCourseResetPos(v) {
      lastCourseResetPos = Array.isArray(v) && v.length >= 3 ? v.slice(0, 3) : null;
    },
    get lastValidCourseElement() {
      return lastValidCourseElement;
    },
    set lastValidCourseElement(v) {
      lastValidCourseElement = Number.isInteger(v) && v >= 0 ? v : null;
    },
    get lock1C0Written() {
      return lock1C0Written;
    },
    set lock1C0Written(v) {
      lock1C0Written = Boolean(v);
    },
    get fairyFovRamp() {
      return fairyFovRamp;
    },
    set fairyFovRamp(v) {
      fairyFovRamp = v || null;
    },
    get raceFinished() {
      return raceFinished;
    },
    set raceFinished(v) {
      raceFinished = Boolean(v);
      if (!raceFinished) stepFinishLocked = false;
    },
  };
}
