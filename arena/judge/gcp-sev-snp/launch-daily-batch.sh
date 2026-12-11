#!/usr/bin/env bash
# ReKart Arena — Ephemeral GCP AMD SEV-SNP Daily Batch Launcher ($0 Idle Cost)
#
# Creates a short-lived AMD SEV-SNP Confidential VM (`c3d-standard-16` or
# `n2d-standard-16`), waits for `cvm-bootstrap.sh` to drain `judge_queue:confidential`
# and self-power-off, and UNCONDITIONALLY deletes the VM in `trap ... EXIT` (with
# 3x retry & loud failure if teardown fails) so idle CVM cost is strictly $0.
#
# Usage:
#   GCP_PROJECT=my-proj CVM_SERVICE_ACCOUNT=rekart-cvm@my-proj.iam.gserviceaccount.com \
#   GCP_KMS_KEY_VERSION=projects/my-proj/locations/asia-east1/keyRings/rekart/cryptoKeys/season/cryptoKeyVersions/1 \
#   JUDGE_IMAGE_REF=ghcr.io/org/rekart-judge@sha256:<64-hex> \
#   TEE_MEASUREMENT_SHA256=<64-hex> \
#   ./arena/judge/gcp-sev-snp/launch-daily-batch.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOTSTRAP_SCRIPT="${SCRIPT_DIR}/cvm-bootstrap.sh"

: "${GCP_PROJECT:?GCP_PROJECT is required}"
: "${CVM_SERVICE_ACCOUNT:?CVM_SERVICE_ACCOUNT is required}"
: "${GCP_KMS_KEY_VERSION:?GCP_KMS_KEY_VERSION is required}"
: "${JUDGE_IMAGE_REF:?JUDGE_IMAGE_REF (@sha256:<64-hex>) is required}"
: "${TEE_MEASUREMENT_SHA256:?TEE_MEASUREMENT_SHA256 (64-hex) is required}"

GCP_ZONE="${GCP_ZONE:-asia-east1-b}"
CVM_LAUNCH_MODE="${CVM_LAUNCH_MODE:-confidential-space}"
CVM_MACHINE_TYPE="${CVM_MACHINE_TYPE:-n2d-standard-16}"
if [[ -z "${CVM_CONFIDENTIAL_TYPE:-}" ]]; then
  if [[ "${CVM_MACHINE_TYPE}" == c3-* ]]; then
    CVM_CONFIDENTIAL_TYPE="TDX"
  elif [[ "${CVM_MACHINE_TYPE}" == n2d-* && "${CVM_LAUNCH_MODE}" == "confidential-space" ]]; then
    CVM_CONFIDENTIAL_TYPE="SEV"
  else
    CVM_CONFIDENTIAL_TYPE="SEV_SNP"
  fi
fi
CVM_PROVISIONING_MODEL="${CVM_PROVISIONING_MODEL:-STANDARD}"
CVM_BOOT_DISK_SIZE="${CVM_BOOT_DISK_SIZE:-60GB}"
if [[ "${CVM_LAUNCH_MODE}" == "confidential-space" ]]; then
  CVM_IMAGE_FAMILY="${CVM_IMAGE_FAMILY:-confidential-space}"
  CVM_IMAGE_PROJECT="${CVM_IMAGE_PROJECT:-confidential-space-images}"
else
  CVM_IMAGE_FAMILY="${CVM_IMAGE_FAMILY:-cos-stable}"
  CVM_IMAGE_PROJECT="${CVM_IMAGE_PROJECT:-cos-cloud}"
fi
ARENA_ENDPOINT="${ARENA_ENDPOINT:-https://api.arena.rekart.racing}"
CONFIDENTIAL_SECRET_NAME="${CONFIDENTIAL_SECRET_NAME:-rekart-confidential-judge-secret}"
GCP_WIP_AUDIENCE="${GCP_WIP_AUDIENCE:-}"
PACK_GCS_URI="${PACK_GCS_URI:-}"
PACK_GCS_URI="${PACK_GCS_URI%/}"
PUBLISH_ATTESTATION="${PUBLISH_ATTESTATION:-0}"
MAX_JOBS="${MAX_JOBS:-50}"
CONCURRENCY="${CONCURRENCY:-4}"
BATCH_TIMEOUT_SEC="${BATCH_TIMEOUT_SEC:-2700}"
POLL_INTERVAL_SEC="${POLL_INTERVAL_SEC:-15}"
DRY_RUN="${DRY_RUN:-0}"

assert_regex() {
  local name="$1"
  local val="$2"
  local rx="$3"
  if [[ ! "${val}" =~ ${rx} ]]; then
    echo "ERROR: Invalid ${name} value (failed anchored regex validation)" >&2
    exit 1
  fi
}

assert_no_meta_delims() {
  local name="$1"
  local val="$2"
  local allow_at="${3:-0}"
  if [[ "${val}" == *"|"* || "${val}" == *","* || "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
    echo "ERROR: Forbidden metadata delimiter character (|, comma, CR, LF) in ${name}" >&2
    exit 1
  fi
  if [[ "${allow_at}" != "1" && "${val}" == *"@"* ]]; then
    echo "ERROR: Forbidden '@' character in ${name}" >&2
    exit 1
  fi
}

if [[ ! -f "${BOOTSTRAP_SCRIPT}" ]]; then
  echo "ERROR: Missing bootstrap script at ${BOOTSTRAP_SCRIPT}" >&2
  exit 1
fi

# Strict anchored regex validation for ALL parameters BEFORE constructing gcloud args (P0-2)
assert_regex "CVM_LAUNCH_MODE" "${CVM_LAUNCH_MODE}" '^(confidential-space|cos-stable)$'
assert_regex "GCP_PROJECT" "${GCP_PROJECT}" '^[a-z][a-z0-9-]{4,62}$'
assert_regex "GCP_ZONE" "${GCP_ZONE}" '^[a-z]+-[a-z]+[0-9]+-[a-z]$'
assert_regex "CVM_MACHINE_TYPE" "${CVM_MACHINE_TYPE}" '^(c3|c3d|n2d)-[a-z]+-[0-9]+$'
assert_regex "CVM_CONFIDENTIAL_TYPE" "${CVM_CONFIDENTIAL_TYPE}" '^(TDX|SEV_SNP|SEV)$'
assert_regex "CVM_PROVISIONING_MODEL" "${CVM_PROVISIONING_MODEL}" '^(STANDARD|SPOT)$'
assert_regex "CVM_BOOT_DISK_SIZE" "${CVM_BOOT_DISK_SIZE}" '^[1-9][0-9]{0,3}GB$'
assert_regex "CVM_IMAGE_FAMILY" "${CVM_IMAGE_FAMILY}" '^[a-z0-9][a-z0-9-]{1,62}$'
assert_regex "CVM_IMAGE_PROJECT" "${CVM_IMAGE_PROJECT}" '^[a-z][a-z0-9-]{4,62}$'
assert_regex "CVM_SERVICE_ACCOUNT" "${CVM_SERVICE_ACCOUNT}" '^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$'
assert_regex "ARENA_ENDPOINT" "${ARENA_ENDPOINT}" '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'
assert_regex "CONFIDENTIAL_SECRET_NAME" "${CONFIDENTIAL_SECRET_NAME}" '^[A-Za-z0-9_-]{1,255}$'
assert_regex "GCP_KMS_KEY_VERSION" "${GCP_KMS_KEY_VERSION}" '^projects/[a-z0-9-]+/locations/[a-z0-9-]+/keyRings/[A-Za-z0-9_-]+/cryptoKeys/[A-Za-z0-9_-]+/cryptoKeyVersions/[0-9]+$'
assert_regex "JUDGE_IMAGE_REF" "${JUDGE_IMAGE_REF}" '^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$'
assert_regex "TEE_MEASUREMENT_SHA256" "${TEE_MEASUREMENT_SHA256}" '^[0-9a-f]{64}$'
assert_regex "PUBLISH_ATTESTATION" "${PUBLISH_ATTESTATION}" '^[01]$'
assert_regex "MAX_JOBS" "${MAX_JOBS}" '^[1-9][0-9]{0,5}$'
assert_regex "CONCURRENCY" "${CONCURRENCY}" '^[1-9][0-9]{0,5}$'
assert_regex "BATCH_TIMEOUT_SEC" "${BATCH_TIMEOUT_SEC}" '^[1-9][0-9]{0,5}$'
assert_regex "POLL_INTERVAL_SEC" "${POLL_INTERVAL_SEC}" '^[1-9][0-9]{0,5}$'
assert_regex "DRY_RUN" "${DRY_RUN}" '^[01]$'

if [[ -n "${PACK_GCS_URI}" ]]; then
  assert_regex "PACK_GCS_URI" "${PACK_GCS_URI}" '^gs://[a-z0-9][a-z0-9._-]{1,62}(/[^[:space:],]*)?$'
fi
if [[ -n "${GCP_WIP_AUDIENCE}" ]]; then
  assert_regex "GCP_WIP_AUDIENCE" "${GCP_WIP_AUDIENCE}" '^//iam\.googleapis\.com/projects/[A-Za-z0-9_-]+/locations/global/workloadIdentityPools/[A-Za-z0-9_-]+/providers/[A-Za-z0-9_-]+$'
fi
if [[ "${JUDGE_IMAGE_REF##*@sha256:}" != "${TEE_MEASUREMENT_SHA256}" ]]; then
  echo "ERROR: JUDGE_IMAGE_REF digest does not match TEE_MEASUREMENT_SHA256" >&2
  exit 1
fi

BATCH_STAMP="$(date -u +%Y%m%d-%H%M%S)"
RAND_SUFFIX="$(od -An -tx1 -N3 /dev/urandom | tr -d ' \n')"
BATCH_ID="${BATCH_ID:-batch-${BATCH_STAMP}-${RAND_SUFFIX}}"
assert_regex "BATCH_ID" "${BATCH_ID}" '^[A-Za-z0-9._-]{1,64}$'

TEE_LABEL_SLUG="$(printf '%s' "${CVM_CONFIDENTIAL_TYPE}" | tr '[:upper:]_' '[:lower:]-')"
INSTANCE_NAME="rekart-tee-${BATCH_STAMP}-${RAND_SUFFIX}"
INSTANCE_CREATED=0

cleanup() {
  local rc="$?"
  # Clear all traps immediately so INT/TERM cannot double-invoke cleanup (P1-2)
  trap - EXIT INT TERM
  set +e
  if [[ "${INSTANCE_CREATED}" == "1" ]]; then
    echo "[launch-daily-batch] Unconditionally deleting ephemeral CVM ${INSTANCE_NAME} (${GCP_ZONE})..."
    local deleted=0
    local attempt=1
    local del_err=""
    while (( attempt <= 3 )); do
      del_err="$(gcloud compute instances delete "${INSTANCE_NAME}" \
        --project="${GCP_PROJECT}" \
        --zone="${GCP_ZONE}" \
        --quiet 2>&1)"
      local del_rc="$?"
      if (( del_rc == 0 )) || printf '%s' "${del_err}" | grep -qiE 'NOT_FOUND|was not found'; then
        deleted=1
        break
      fi
      echo "[launch-daily-batch] WARN: delete attempt ${attempt}/3 failed for ${INSTANCE_NAME}: ${del_err}" >&2
      sleep 5
      attempt="$((attempt + 1))"
    done
    if (( deleted == 1 )); then
      echo "[launch-daily-batch] Ephemeral CVM ${INSTANCE_NAME} deleted (\$0 idle guarantee)."
    else
      echo "CRITICAL: FAILED TO DELETE EPHEMERAL CVM ${INSTANCE_NAME} (${GCP_ZONE}) AFTER 3 ATTEMPTS — MANUAL TEARDOWN REQUIRED!" >&2
      if (( rc == 0 )); then
        rc=99
      fi
    fi
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

# Validate zero metadata delimiters (|, comma, CR, LF, and @ on non-image values)
# before building `^|^`-delimited gcloud metadata (P0-2).
# Note: `JUDGE_IMAGE_REF` legitimately contains exactly one `@sha256:<64-hex>`
# (already enforced by anchored regex above), so `^|^` is the custom gcloud delimiter.
assert_no_meta_delims "ARENA_ENDPOINT" "${ARENA_ENDPOINT}"
assert_no_meta_delims "GCP_KMS_KEY_VERSION" "${GCP_KMS_KEY_VERSION}"
assert_no_meta_delims "JUDGE_IMAGE_REF" "${JUDGE_IMAGE_REF}" 1
assert_no_meta_delims "TEE_MEASUREMENT_SHA256" "${TEE_MEASUREMENT_SHA256}"
assert_no_meta_delims "CONFIDENTIAL_SECRET_NAME" "${CONFIDENTIAL_SECRET_NAME}"
assert_no_meta_delims "BATCH_ID" "${BATCH_ID}"
assert_no_meta_delims "PACK_GCS_URI" "${PACK_GCS_URI}"
assert_no_meta_delims "GCP_WIP_AUDIENCE" "${GCP_WIP_AUDIENCE}"

if [[ "${CVM_LAUNCH_MODE}" == "confidential-space" ]]; then
  # GCP Confidential Space hardened launch: ZERO custom startup-script, ZERO SSH daemon,
  # image digest hardware-measured by AMD SEV-SNP + Google Cloud Attestation Service.
  METADATA_ITEMS=(
    "serial-port-logging-enable=true"
    "tee-image-reference=${JUDGE_IMAGE_REF}"
    "tee-restart-policy=Never"
    "tee-container-log-redirect=true"
    'tee-cmd=["/app/arena/judge/judge-confidential-cli.mjs","--mode","gcp-sev-snp","--once","--json"]'
    "tee-env-CONFIDENTIAL_JUDGE_MODE=gcp-sev-snp"
    "tee-env-REKART_ARENA_ENDPOINT=${ARENA_ENDPOINT}"
    "tee-env-GCP_PROJECT=${GCP_PROJECT}"
    "tee-env-GCP_KMS_KEY_VERSION=${GCP_KMS_KEY_VERSION}"
    "tee-env-TEE_MEASUREMENT_SHA256=${TEE_MEASUREMENT_SHA256}"
    "tee-env-CONFIDENTIAL_SECRET_NAME=${CONFIDENTIAL_SECRET_NAME}"
    "tee-env-CONFIDENTIAL_PUBLISH_ATTESTATION=${PUBLISH_ATTESTATION}"
    "tee-env-CONFIDENTIAL_MAX_JOBS=${MAX_JOBS}"
    "tee-env-CONFIDENTIAL_CONCURRENCY=${CONCURRENCY}"
    "tee-env-CONFIDENTIAL_BATCH_ID=${BATCH_ID}"
    "tee-env-CONFIDENTIAL_RUNNER_ID=${TEE_LABEL_SLUG}-${INSTANCE_NAME}"
  )
  if [[ -n "${PACK_GCS_URI}" ]]; then
    METADATA_ITEMS+=("tee-env-REKART_ARENA_PACK_GCS_URI=${PACK_GCS_URI}")
  fi
  if [[ -n "${GCP_WIP_AUDIENCE}" ]]; then
    METADATA_ITEMS+=("tee-env-GCP_WIP_AUDIENCE=${GCP_WIP_AUDIENCE}")
  fi
else
  METADATA_ITEMS=(
    "block-project-ssh-keys=true"
    "enable-oslogin=FALSE"
    "serial-port-logging-enable=true"
    "rekart-arena-endpoint=${ARENA_ENDPOINT}"
    "rekart-kms-key-version=${GCP_KMS_KEY_VERSION}"
    "rekart-judge-image=${JUDGE_IMAGE_REF}"
    "rekart-measurement-sha256=${TEE_MEASUREMENT_SHA256}"
    "rekart-secret-name=${CONFIDENTIAL_SECRET_NAME}"
    "rekart-publish-attestation=${PUBLISH_ATTESTATION}"
    "rekart-max-jobs=${MAX_JOBS}"
    "rekart-concurrency=${CONCURRENCY}"
    "rekart-batch-id=${BATCH_ID}"
  )
  if [[ -n "${PACK_GCS_URI}" ]]; then
    METADATA_ITEMS+=("rekart-pack-gcs-uri=${PACK_GCS_URI}")
  fi
  if [[ -n "${GCP_WIP_AUDIENCE}" ]]; then
    METADATA_ITEMS+=("rekart-wip-audience=${GCP_WIP_AUDIENCE}")
  fi
fi
METADATA_JOINED="^|^$(IFS='|'; echo "${METADATA_ITEMS[*]}")"

CREATE_CMD=(
  gcloud compute instances create "${INSTANCE_NAME}"
  --project="${GCP_PROJECT}"
  --zone="${GCP_ZONE}"
  --machine-type="${CVM_MACHINE_TYPE}"
  --confidential-compute-type="${CVM_CONFIDENTIAL_TYPE}"
  --maintenance-policy=TERMINATE
  --provisioning-model="${CVM_PROVISIONING_MODEL}"
  --shielded-secure-boot
  --shielded-vtpm
  --shielded-integrity-monitoring
  --image-family="${CVM_IMAGE_FAMILY}"
  --image-project="${CVM_IMAGE_PROJECT}"
  --boot-disk-size="${CVM_BOOT_DISK_SIZE}"
  --boot-disk-type=pd-balanced
  --boot-disk-auto-delete
  --service-account="${CVM_SERVICE_ACCOUNT}"
  --scopes=https://www.googleapis.com/auth/cloud-platform
  --labels="app=rekart-arena,channel=confidential,tee=${TEE_LABEL_SLUG},ephemeral=true"
  --metadata="${METADATA_JOINED}"
)
if [[ "${CVM_MACHINE_TYPE}" == c3-* ]]; then
  CREATE_CMD+=(--network-interface="nic-type=GVNIC,network-tier=PREMIUM")
fi
if [[ "${CVM_LAUNCH_MODE}" != "confidential-space" ]]; then
  CREATE_CMD+=(--metadata-from-file="startup-script=${BOOTSTRAP_SCRIPT}")
fi

if [[ "${DRY_RUN}" == "1" ]]; then
  echo "[launch-daily-batch] DRY_RUN=1 — would execute:"
  printf '  %q' "${CREATE_CMD[@]}"
  printf '\n'
  exit 0
fi

echo "[launch-daily-batch] Booting ephemeral ${CVM_CONFIDENTIAL_TYPE} CVM ${INSTANCE_NAME} (${CVM_MACHINE_TYPE}, ${GCP_ZONE}, mode=${CVM_LAUNCH_MODE}, batchId=${BATCH_ID})..."
# Arm teardown BEFORE create so interrupts mid-creation NEVER leak a billable CVM (P1-2)
INSTANCE_CREATED=1
"${CREATE_CMD[@]}"

START_EPOCH="$(date +%s)"
while true; do
  NOW_EPOCH="$(date +%s)"
  ELAPSED="$((NOW_EPOCH - START_EPOCH))"
  if (( ELAPSED >= BATCH_TIMEOUT_SEC )); then
    echo "ERROR: Ephemeral CVM ${INSTANCE_NAME} exceeded ${BATCH_TIMEOUT_SEC}s wall-clock timeout!" >&2
    exit 124
  fi

  VM_STATUS="$(gcloud compute instances describe "${INSTANCE_NAME}" \
    --project="${GCP_PROJECT}" \
    --zone="${GCP_ZONE}" \
    --format='value(status)' 2>/dev/null || printf 'UNKNOWN')"

  echo "[launch-daily-batch] t=${ELAPSED}s instance=${INSTANCE_NAME} status=${VM_STATUS}"
  if [[ "${VM_STATUS}" == "TERMINATED" || "${VM_STATUS}" == "STOPPED" ]]; then
    break
  fi
  sleep "${POLL_INTERVAL_SEC}"
done

# Inspect serial port output AND Confidential Space Cloud Logging strictly for our status marker
# (zero submission plaintext is ever logged). Wait briefly for Cloud Logging ingestion after stop.
SERIAL_OUT="$(gcloud compute instances get-serial-port-output "${INSTANCE_NAME}" \
  --project="${GCP_PROJECT}" \
  --zone="${GCP_ZONE}" 2>/dev/null || true)"

CLOUD_LOGS=""
if [[ "${CVM_LAUNCH_MODE}" == "confidential-space" ]]; then
  sleep 8
  CLOUD_LOGS="$(gcloud logging read \
    "logName=\"projects/${GCP_PROJECT}/logs/confidential-space-launcher\" AND jsonPayload._HOSTNAME=\"${INSTANCE_NAME}\"" \
    --project="${GCP_PROJECT}" \
    --order=asc \
    --limit=300 \
    --format='value(jsonPayload.MESSAGE)' 2>/dev/null || true)"
fi

if printf '%s\n%s\n' "${SERIAL_OUT}" "${CLOUD_LOGS}" | grep -q "REKART_CONFIDENTIAL_BATCH_STATUS=OK"; then
  echo "[launch-daily-batch] PASS confidential batch ${BATCH_ID} completed cleanly."
  printf '%s\n' "${CLOUD_LOGS}" | grep -E "confidential-judge|REKART_CONFIDENTIAL_BATCH_STATUS" | tail -n 20 || true
  exit 0
fi

echo "ERROR: Confidential batch ${BATCH_ID} did not report REKART_CONFIDENTIAL_BATCH_STATUS=OK." >&2
if [[ -n "${CLOUD_LOGS}" ]]; then
  echo "--- confidential-space-launcher Cloud Logging tail ---" >&2
  printf '%s\n' "${CLOUD_LOGS}" | tail -n 45 >&2 || true
fi
echo "--- GCE serial port tail ---" >&2
printf '%s\n' "${SERIAL_OUT}" | grep -E "rekart-cvm|confidential-judge|FAIL judge-confidential|REKART_CONFIDENTIAL_BATCH_STATUS|launcher|tee" | tail -n 40 >&2 || true
exit 1
