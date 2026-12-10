/*
 * ReKart Arena — Container, gVisor, Firecracker MicroVM & Cloud TEE Cost Specs.
 *
 * Generates reproducible, hardened 1-Car-1-Sandbox runtime profiles aligned with
 * `D-REKART-ARENA-V2` (AMD SEV-SNP Spot Scale-to-Zero, `< 10 CNY/day`, zero-network
 * per-car sandboxes with disabled core dumps and read-only tmpfs submission mounts).
 *
 * Zero external dependencies.
 */

import { ARENA_LIMITS } from "../cli/submission-spec.mjs";

export const ARENA_SANDBOX_LIMITS = Object.freeze({
  stepDtMs: ARENA_LIMITS.STEP_DT_MS,
  precomputeMs: ARENA_LIMITS.MAX_SAMPLER_PRECOMPUTE_MS,
  samplerCacheMb: Math.round(ARENA_LIMITS.MAX_SAMPLER_STATIC_CACHE_BYTES / (1024 * 1024)),
  samplerOutputKb: Math.round(ARENA_LIMITS.MAX_OBS_BYTES / 1024),
  modelMaxMacs: ARENA_LIMITS.MAX_MODEL_MACS,
  packageMaxBytes: ARENA_LIMITS.MAX_PACKAGE_BYTES,
  hiddenStateMaxBytes: ARENA_LIMITS.MAX_HIDDEN_STATE_BYTES,
  totalStepP99Ms: ARENA_LIMITS.MAX_E2E_STEP_P99_MS,
  totalStepHardTimeoutMs: ARENA_LIMITS.MAX_E2E_STEP_HARD_KILL_MS,
  sandboxMemoryMb: ARENA_LIMITS.MAX_SANDBOX_MEMORY_MB,
  maxCarsPerMatch: 8,
  submissionTmpfsMb: 128,
  dailyBudgetCny: 10.0,
});

export const CLOUD_TEE_PROFILES = Object.freeze({
  gcp_c3d_standard_8_spot: Object.freeze({
    id: "gcp_c3d_standard_8_spot",
    provider: "gcp",
    instanceType: "c3d-standard-8",
    billing: "spot",
    teeTechnology: "amd-sev-snp",
    cpuArchitecture: "AMD EPYC Genoa (AVX-512 + VNNI)",
    vcpus: 8,
    ramGb: 32,
    hourlyUsd: 0.1,
    scaleToZero: true,
    idleCostUsdPerHour: 0,
  }),
  gcp_c3d_standard_32_spot: Object.freeze({
    id: "gcp_c3d_standard_32_spot",
    provider: "gcp",
    instanceType: "c3d-standard-32",
    billing: "spot",
    teeTechnology: "amd-sev-snp",
    cpuArchitecture: "AMD EPYC Genoa (AVX-512 + VNNI)",
    vcpus: 32,
    ramGb: 128,
    hourlyUsd: 0.36,
    scaleToZero: true,
    idleCostUsdPerHour: 0,
  }),
  gcp_c3d_standard_64_spot: Object.freeze({
    id: "gcp_c3d_standard_64_spot",
    provider: "gcp",
    instanceType: "c3d-standard-64",
    billing: "spot",
    teeTechnology: "amd-sev-snp",
    cpuArchitecture: "AMD EPYC Genoa (AVX-512 + VNNI)",
    vcpus: 64,
    ramGb: 256,
    hourlyUsd: 0.72,
    scaleToZero: true,
    idleCostUsdPerHour: 0,
  }),
  azure_dc8as_v5_spot: Object.freeze({
    id: "azure_dc8as_v5_spot",
    provider: "azure",
    instanceType: "Standard_DC8as_v5",
    billing: "spot",
    teeTechnology: "amd-sev-snp",
    cpuArchitecture: "AMD EPYC Milan/Genoa SEV-SNP",
    vcpus: 8,
    ramGb: 32,
    hourlyUsd: 0.072,
    scaleToZero: true,
    idleCostUsdPerHour: 0,
  }),
});

/**
 * Build hardened Docker / gVisor CLI arguments for a single-car sandbox container.
 * Includes `--network=none --read-only --tmpfs /run/submission:ro,noexec,size=128m
 * --cap-drop=ALL --ulimit core=0 --cpus=1 --memory=1024m`.
 */
export function buildDockerSandboxArgs({
  image = "ghcr.io/rekart-arena/rekart-judge:pinned",
  carSlotIndex = 0,
  runtime = null,
  submissionTmpfsMb = ARENA_SANDBOX_LIMITS.submissionTmpfsMb,
  cpuPinIndex = null,
  memoryLimitMb = ARENA_SANDBOX_LIMITS.sandboxMemoryMb,
  pidsLimit = 64,
  user = "65532:65532",
  command = ["node", "/app/arena/judge/sandbox-worker.mjs"],
} = {}) {
  const slot = Number.isInteger(carSlotIndex) && carSlotIndex >= 0 ? carSlotIndex : 0;
  const tmpfsMb = Math.max(16, Math.min(256, Math.trunc(Number(submissionTmpfsMb) || ARENA_SANDBOX_LIMITS.submissionTmpfsMb)));
  const memMb = Math.max(128, Math.trunc(Number(memoryLimitMb) || ARENA_SANDBOX_LIMITS.sandboxMemoryMb));
  const pids = Math.max(16, Math.trunc(Number(pidsLimit) || 64));

  const args = ["run", "--rm", "--interactive"];
  if (runtime) {
    args.push(`--runtime=${String(runtime)}`);
  }
  args.push(
    "--network=none",
    "--read-only",
    "--tmpfs",
    `/run/submission:ro,noexec,size=${tmpfsMb}m`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--ulimit",
    "core=0",
    "--cpus=1",
    `--memory=${memMb}m`,
    `--memory-swap=${memMb}m`,
    `--pids-limit=${pids}`,
    "--ipc=private",
    "--pid=private",
    `--user=${String(user)}`,
    "--env",
    `REKART_SANDBOX_CAR_SLOT=${slot}`,
    "--env",
    "REKART_SANDBOX_ISOLATED=1",
    "--env",
    "NODE_NO_WARNINGS=1"
  );
  if (Number.isInteger(cpuPinIndex) && cpuPinIndex >= 0) {
    args.push(`--cpuset-cpus=${cpuPinIndex}`);
  }
  args.push(String(image), ...command);
  return args;
}

/**
 * Build a complete gVisor (`runsc`) 1-Car-1-Sandbox runtime specification.
 */
export function buildGVisorRuntimeSpec(options = {}) {
  const slot = Number.isInteger(options.carSlotIndex) ? options.carSlotIndex : 0;
  const args = buildDockerSandboxArgs({ ...options, runtime: "runsc", carSlotIndex: slot });
  return {
    schema: "rekart-sandbox-spec/v1",
    isolator: "gvisor",
    runtime: "runsc",
    carSlotIndex: slot,
    singleCarOnly: true,
    network: "none",
    readOnlyRootfs: true,
    submissionMount: `/run/submission:ro,noexec,size=${options.submissionTmpfsMb || ARENA_SANDBOX_LIMITS.submissionTmpfsMb}m`,
    capabilitiesDropped: ["ALL"],
    coreDumpLimitBytes: 0,
    vcpuLimit: 1,
    gpuAccess: false,
    ipcContract: {
      inbound: ["PublicFrameState/v2", "TrackWorld/v3(RKW3)", "DynamicWorld/v1(RKD1)", "in-sandbox zero-IPC optional geometry helpers"],
      outbound: ["mask7Bit(0..127)"],
      maxOutboundActionBytes: 256,
      stepHardTimeoutMs: ARENA_SANDBOX_LIMITS.totalStepHardTimeoutMs,
    },
    dockerArgs: args,
    commandLine: `docker ${args.join(" ")}`,
  };
}

/**
 * Build a Firecracker MicroVM 1-Car-1-Sandbox JSON configuration.
 * Features 0 network interfaces, read-only rootfs, 1 dedicated vCPU,
 * disabled core dumps, and narrow vsock IPC only.
 */
export function buildFirecrackerMicroVmSpec({
  carSlotIndex = 0,
  kernelImagePath = "/opt/rekart-judge/vmlinux.bin",
  rootfsPath = "/opt/rekart-judge/judge-rootfs.ext4",
  memSizeMib = ARENA_SANDBOX_LIMITS.sandboxMemoryMb,
  vsockCidBase = 100,
} = {}) {
  const slot = Number.isInteger(carSlotIndex) && carSlotIndex >= 0 ? carSlotIndex : 0;
  return {
    schema: "rekart-firecracker-spec/v1",
    isolator: "firecracker",
    carSlotIndex: slot,
    singleCarOnly: true,
    "boot-source": {
      kernel_image_path: String(kernelImagePath),
      boot_args: "console=ttyS0 reboot=k panic=1 pci=off rekart.core_limit=0",
    },
    drives: [
      {
        drive_id: "rootfs",
        path_on_host: String(rootfsPath),
        is_root_device: true,
        is_read_only: true,
      },
    ],
    "machine-config": {
      vcpu_count: 1,
      mem_size_mib: Math.max(128, Math.trunc(Number(memSizeMib) || ARENA_SANDBOX_LIMITS.sandboxMemoryMb)),
      smt: false,
    },
    "network-interfaces": [],
    vsock: {
      vsock_id: `car_slot_${slot}`,
      guest_cid: vsockCidBase + slot,
      uds_path: `/run/rekart-judge/vsock-car-${slot}.sock`,
    },
    security: {
      networkDisabled: true,
      coreDumpLimitBytes: 0,
      submissionTmpfs: `/run/submission:ro,noexec,size=${ARENA_SANDBOX_LIMITS.submissionTmpfsMb}m`,
      gpuAccess: false,
      teeMemoryEncrypted: true,
    },
  };
}

/**
 * Estimate daily operating cost for Scale-to-Zero AMD SEV-SNP Spot evaluation.
 * Verifies against the ReKart Arena `< 10 CNY/day` budget target.
 */
export function estimateDailyCost({
  profileId = "azure_dc8as_v5_spot",
  activeHoursPerDay = null,
  matchesPerDay = null,
  avgSecondsPerMatch = 5,
  fxUsdToCny = 7.2,
  budgetCnyPerDay = ARENA_SANDBOX_LIMITS.dailyBudgetCny,
} = {}) {
  const profile = CLOUD_TEE_PROFILES[profileId];
  if (!profile) {
    throw new Error(
      `sandbox-spec: unknown Cloud TEE profile "${profileId}" (expected: ${Object.keys(CLOUD_TEE_PROFILES).join(", ")})`
    );
  }
  const secPerMatch = Math.max(0.5, Number(avgSecondsPerMatch) || 5);
  let hours = 0;
  let estMatches = 0;
  const hasMatches =
    matchesPerDay !== null &&
    matchesPerDay !== undefined &&
    Number.isFinite(Number(matchesPerDay)) &&
    Number(matchesPerDay) >= 0;
  const hasHours =
    activeHoursPerDay !== null &&
    activeHoursPerDay !== undefined &&
    Number.isFinite(Number(activeHoursPerDay));
  if (hasMatches) {
    estMatches = Number(matchesPerDay);
    hours = (estMatches * secPerMatch) / 3600;
  } else {
    hours = hasHours ? Math.max(0, Number(activeHoursPerDay)) : 8;
    estMatches = Math.floor((hours * 3600) / secPerMatch);
  }

  const hourlyCny = profile.hourlyUsd * fxUsdToCny;
  const dailyUsd = hours * profile.hourlyUsd;
  const dailyCny = hours * hourlyCny;
  const costPerMatchCny = estMatches > 0 ? dailyCny / estMatches : 0;

  return {
    profileId: profile.id,
    provider: profile.provider,
    instanceType: profile.instanceType,
    teeTechnology: profile.teeTechnology,
    scaleToZero: profile.scaleToZero,
    activeHoursPerDay: Number(hours.toFixed(4)),
    idleHoursPerDay: Number(Math.max(0, 24 - hours).toFixed(4)),
    estimatedMatchesPerDay: estMatches,
    avgSecondsPerMatch: secPerMatch,
    hourlyUsd: profile.hourlyUsd,
    hourlyCny: Number(hourlyCny.toFixed(4)),
    dailyUsd: Number(dailyUsd.toFixed(4)),
    dailyCny: Number(dailyCny.toFixed(4)),
    costPerMatchCny: Number(costPerMatchCny.toFixed(6)),
    budgetCnyPerDay,
    withinBudget: dailyCny < budgetCnyPerDay,
  };
}
