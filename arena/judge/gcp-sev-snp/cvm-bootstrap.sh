#!/usr/bin/env bash
# ReKart Arena — GCP AMD SEV-SNP Confidential VM Daily Batch Bootstrap Script
#
# Runs inside a freshly booted ephemeral GCP `c3d-standard-16` / `n2d-standard-16`
# AMD SEV-SNP Confidential VM (`--confidential-compute-type=SEV_SNP`, `cos-stable`
# or Confidential Space) as GCE startup-script. Drains `judge_queue:confidential`,
# zeroizes tmpfs/RAM, emits a completion sentinel, and powers off immediately.
#
# Security & runtime invariants:
#   - Relies ONLY on POSIX tools present on `cos-stable` (`bash`, `curl`, `docker`,
#     `mount`, `umount`, `dd`, `mktemp`, `poweroff`, `grep`, `sed`, `tr`, `find`,
#     `stat`, `rm`, `mkdir`, `mountpoint`) — ZERO host `node`, `gcloud`, `gsutil`,
#     or `snpguest` required!
#   - Fails closed unless `/dev/sev-guest` AMD SEV-SNP hardware device is present.
#   - Validates EVERY GCE metadata attribute against strict anchored regexes.
#   - Pulls the open-source judge container image strictly by pinned `@sha256:` digest
#     and verifies `RepoDigests` against `TEE_MEASUREMENT_SHA256`.
#   - Passes OAuth Bearer token to `curl` strictly via stdin `-K -` (never CLI args!)
#     and unsets `ACCESS_TOKEN` immediately after fetching `CONFIDENTIAL_JUDGE_SECRET`.
#   - Executes ALL JSON parsing, authenticated GCS pack sync (`--pack-gcs-uri`), and
#     `judge-confidential-cli.mjs` INSIDE the digest-pinned judge container with
#     RAM-only `tmpfs` mounts (`/run/submission`, `/run/pack`, `/tmp:noexec`) and
#     unconditionally scrubs & unmounts tmpfs before powering off in `EXIT` trap.

set -euo pipefail
umask 077
ulimit -c 0

readonly METADATA_BASE="http://metadata.google.internal/computeMetadata/v1"
readonly METADATA_HDR="Metadata-Flavor: Google"
readonly TMPFS_DIR="/run/submission"
readonly PACK_DIR="/run/pack"
BATCH_STATUS="FAIL"

log() {
  printf '[rekart-cvm %s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

fetch_meta() {
  local path="$1"
  local default_val="${2:-}"
  local out=""
  if out="$(curl -fsS --max-time 15 -H "${METADATA_HDR}" "${METADATA_BASE}/${path}" 2>/dev/null)"; then
    printf '%s' "${out}"
  else
    printf '%s' "${default_val}"
  fi
}

assert_regex() {
  local name="$1"
  local val="$2"
  local rx="$3"
  if [[ ! "${val}" =~ ${rx} ]]; then
    log "FATAL: Invalid metadata value for ${name}"
    exit 4
  fi
}

cleanup_and_shutdown() {
  local exit_code="$?"
  trap - EXIT
  set +e

  log "Cleaning up confidential runtime memory & tmpfs (exit=${exit_code}, status=${BATCH_STATUS})..."
  unset CONFIDENTIAL_JUDGE_SECRET ACCESS_TOKEN GCP_KMS_ACCESS_TOKEN

  for dir in "${TMPFS_DIR}" "${PACK_DIR}"; do
    if [[ -d "${dir}" ]]; then
      find "${dir}" -type f -exec sh -c '
        for f in "$@"; do
          sz=$(stat -c%s "$f" 2>/dev/null || echo 0)
          if [ "$sz" -gt 0 ]; then
            dd if=/dev/zero of="$f" bs=65536 count=$(( (sz + 65535) / 65536 )) conv=notrunc status=none 2>/dev/null || true
          fi
          rm -f "$f" 2>/dev/null || true
        done
      ' _ {} + 2>/dev/null || true
      umount -f "${dir}" 2>/dev/null || true
    fi
  done

  sync || true
  if [[ -w /proc/sys/vm/drop_caches ]]; then
    echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true
  fi

  # Machine-readable completion sentinel read by `launch-daily-batch.sh` over GCE serial console.
  echo "REKART_CONFIDENTIAL_BATCH_STATUS=${BATCH_STATUS}"

  if [[ "${SKIP_POWEROFF:-0}" != "1" ]]; then
    log "Powering off ephemeral AMD SEV-SNP CVM..."
    poweroff -f || shutdown -h now || true
  fi
}
trap cleanup_and_shutdown EXIT

# 1. Fail-closed AMD SEV-SNP hardware verification & memory hardening
if [[ ! -c /dev/sev-guest ]]; then
  log "FATAL: /dev/sev-guest not found — refusing to run confidential judge outside AMD SEV-SNP hardware"
  exit 2
fi
swapoff -a 2>/dev/null || true

# Mount dedicated RAM-only tmpfs directories (zero persistent disk writes!)
mkdir -p "${TMPFS_DIR}" "${PACK_DIR}"
if ! mountpoint -q "${TMPFS_DIR}"; then
  mount -t tmpfs -o rw,nosuid,nodev,noexec,mode=0755,size=512m tmpfs "${TMPFS_DIR}"
fi
if ! mountpoint -q "${PACK_DIR}"; then
  mount -t tmpfs -o rw,nosuid,nodev,noexec,mode=0755,size=2048m tmpfs "${PACK_DIR}"
fi
chown 65532:65532 "${TMPFS_DIR}" "${PACK_DIR}"
chmod 0700 "${TMPFS_DIR}" "${PACK_DIR}"

# 2. Load & strictly validate ALL GCE instance metadata attributes (P0-2 anchored regexes)
GCP_PROJECT="$(fetch_meta "project/project-id")"
INSTANCE_NAME="$(fetch_meta "instance/name" "rekart-cvm")"
ARENA_ENDPOINT="$(fetch_meta "instance/attributes/rekart-arena-endpoint" "https://api.arena.rekart.racing")"
GCP_KMS_KEY_VERSION="$(fetch_meta "instance/attributes/rekart-kms-key-version")"
GCP_WIP_AUDIENCE="$(fetch_meta "instance/attributes/rekart-wip-audience" "")"
JUDGE_IMAGE_REF="$(fetch_meta "instance/attributes/rekart-judge-image")"
TEE_MEASUREMENT_SHA256="$(fetch_meta "instance/attributes/rekart-measurement-sha256")"
CONFIDENTIAL_SECRET_NAME="$(fetch_meta "instance/attributes/rekart-secret-name" "rekart-confidential-judge-secret")"
PACK_GCS_URI="$(fetch_meta "instance/attributes/rekart-pack-gcs-uri" "")"
PACK_GCS_URI="${PACK_GCS_URI%/}"
PUBLISH_ATTESTATION="$(fetch_meta "instance/attributes/rekart-publish-attestation" "0")"
MAX_JOBS="$(fetch_meta "instance/attributes/rekart-max-jobs" "50")"
CONCURRENCY="$(fetch_meta "instance/attributes/rekart-concurrency" "4")"
BATCH_ID="$(fetch_meta "instance/attributes/rekart-batch-id" "batch-$(date -u +%Y%m%dT%H%M%SZ)")"

assert_regex "GCP_PROJECT" "${GCP_PROJECT}" '^[a-z][a-z0-9-]{4,62}$'
assert_regex "INSTANCE_NAME" "${INSTANCE_NAME}" '^[a-z0-9][a-z0-9-]{0,62}$'
assert_regex "ARENA_ENDPOINT" "${ARENA_ENDPOINT}" '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'
assert_regex "GCP_KMS_KEY_VERSION" "${GCP_KMS_KEY_VERSION}" '^projects/[a-z0-9-]+/locations/[a-z0-9-]+/keyRings/[A-Za-z0-9_-]+/cryptoKeys/[A-Za-z0-9_-]+/cryptoKeyVersions/[0-9]+$'
assert_regex "JUDGE_IMAGE_REF" "${JUDGE_IMAGE_REF}" '^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$'
assert_regex "TEE_MEASUREMENT_SHA256" "${TEE_MEASUREMENT_SHA256}" '^[0-9a-f]{64}$'
assert_regex "CONFIDENTIAL_SECRET_NAME" "${CONFIDENTIAL_SECRET_NAME}" '^[A-Za-z0-9_-]{1,255}$'
assert_regex "PUBLISH_ATTESTATION" "${PUBLISH_ATTESTATION}" '^[01]$'
assert_regex "MAX_JOBS" "${MAX_JOBS}" '^[1-9][0-9]{0,5}$'
assert_regex "CONCURRENCY" "${CONCURRENCY}" '^[1-9][0-9]{0,5}$'
assert_regex "BATCH_ID" "${BATCH_ID}" '^[A-Za-z0-9._-]{1,64}$'

if [[ -n "${PACK_GCS_URI}" ]]; then
  assert_regex "PACK_GCS_URI" "${PACK_GCS_URI}" '^gs://[a-z0-9][a-z0-9._-]{1,62}(/[^[:space:],]*)?$'
fi
if [[ -n "${GCP_WIP_AUDIENCE}" ]]; then
  assert_regex "GCP_WIP_AUDIENCE" "${GCP_WIP_AUDIENCE}" '^//iam\.googleapis\.com/projects/[A-Za-z0-9_-]+/locations/global/workloadIdentityPools/[A-Za-z0-9_-]+/providers/[A-Za-z0-9_-]+$'
fi

IMAGE_DIGEST_HEX="${JUDGE_IMAGE_REF##*@sha256:}"
if [[ "${IMAGE_DIGEST_HEX}" != "${TEE_MEASUREMENT_SHA256}" ]]; then
  log "FATAL: JUDGE_IMAGE_REF digest (${IMAGE_DIGEST_HEX}) does not match TEE_MEASUREMENT_SHA256 (${TEE_MEASUREMENT_SHA256})"
  exit 5
fi

# 3. Pull digest-pinned open-source judge image & verify RepoDigest BEFORE executing anything
log "Pulling digest-pinned judge image ${JUDGE_IMAGE_REF}..."
docker pull --quiet "${JUDGE_IMAGE_REF}"
PULLED_DIGEST="$(docker image inspect --format '{{index .RepoDigests 0}}' "${JUDGE_IMAGE_REF}" 2>/dev/null || true)"
if [[ "${PULLED_DIGEST}" != *"@sha256:${TEE_MEASUREMENT_SHA256}" ]]; then
  log "FATAL: Pulled Docker RepoDigest (${PULLED_DIGEST}) failed verification against ${TEE_MEASUREMENT_SHA256}"
  exit 6
fi

# 4. Fetch CONFIDENTIAL_JUDGE_SECRET via Secret Manager using stdin `-K -` (never pass token in CLI args!)
#    Parse JSON strictly inside `--network=none` verified judge container (zero host `node` dependency).
log "Fetching CONFIDENTIAL_JUDGE_SECRET from GCP Secret Manager (${CONFIDENTIAL_SECRET_NAME})..."
ACCESS_TOKEN="$(curl -fsS --max-time 15 -H "${METADATA_HDR}" "${METADATA_BASE}/instance/service-accounts/default/token" \
  | docker run --rm -i --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --ulimit core=0 \
      --user 65532:65532 --entrypoint node "${JUDGE_IMAGE_REF}" \
      -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); if(!d.access_token) process.exit(1); process.stdout.write(d.access_token);')"

CONFIDENTIAL_JUDGE_SECRET="$(printf 'header = "Authorization: Bearer %s"\n' "${ACCESS_TOKEN}" \
  | curl -fsS --max-time 15 -K - \
      "https://secretmanager.googleapis.com/v1/projects/${GCP_PROJECT}/secrets/${CONFIDENTIAL_SECRET_NAME}/versions/latest:access" \
  | docker run --rm -i --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --ulimit core=0 \
      --user 65532:65532 --entrypoint node "${JUDGE_IMAGE_REF}" \
      -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); const b=Buffer.from(d.payload.data,"base64").toString("utf8").trim(); if(b.length<16) process.exit(1); process.stdout.write(b);')"

unset ACCESS_TOKEN
export CONFIDENTIAL_JUDGE_SECRET

# 5. Execute confidential batch consumer INSIDE the verified digest-pinned judge container
#    (zero host `node`/`gcloud`/`gsutil`; RAM-only tmpfs `/run/submission` & `/run/pack`;
#     secret passed via `-e CONFIDENTIAL_JUDGE_SECRET` from env, never on CLI argv!)
DOCKER_ARGS=(
  run --rm
  --read-only
  --cap-drop=ALL
  --security-opt=no-new-privileges
  --ulimit core=0
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=512m
  --mount "type=bind,source=${TMPFS_DIR},target=/run/submission"
  --mount "type=bind,source=${PACK_DIR},target=/run/pack"
  --device /dev/sev-guest:/dev/sev-guest:rw
  -e HOME=/tmp
  -e CONFIDENTIAL_JUDGE_SECRET
)
if [[ -f /run/container_launcher/attestation_verifier_claims_token ]]; then
  DOCKER_ARGS+=(--mount "type=bind,source=/run/container_launcher,target=/run/container_launcher,readonly")
fi
if [[ -n "${GCP_WIP_AUDIENCE}" ]]; then
  export GCP_WIP_AUDIENCE
  DOCKER_ARGS+=(-e GCP_WIP_AUDIENCE)
fi

CLI_FLAGS=(
  /app/arena/judge/judge-confidential-cli.mjs
  --mode gcp-sev-snp
  --once
  --endpoint "${ARENA_ENDPOINT}"
  --runner-id "${INSTANCE_NAME}"
  --kms-key-version "${GCP_KMS_KEY_VERSION}"
  --measurement-sha256 "${TEE_MEASUREMENT_SHA256}"
  --tmpfs-dir /run/submission
  --max-jobs "${MAX_JOBS}"
  --concurrency "${CONCURRENCY}"
  --batch-id "${BATCH_ID}"
  --json
)
if [[ -n "${PACK_GCS_URI}" ]]; then
  CLI_FLAGS+=(--pack /run/pack --pack-gcs-uri "${PACK_GCS_URI}")
fi
if [[ "${PUBLISH_ATTESTATION}" == "1" ]]; then
  CLI_FLAGS+=(--publish-attestation)
fi

log "Draining confidential judge queue inside digest-pinned container (batchId=${BATCH_ID}, endpoint=${ARENA_ENDPOINT})..."
docker "${DOCKER_ARGS[@]}" --entrypoint node "${JUDGE_IMAGE_REF}" "${CLI_FLAGS[@]}"

BATCH_STATUS="OK"
log "Confidential batch ${BATCH_ID} completed successfully."
