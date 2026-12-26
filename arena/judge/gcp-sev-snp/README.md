# ReKart Arena — GCP AMD SEV-SNP Confidential Channel Operator Runbook

This directory contains the end-to-end ephemeral batch infrastructure for the **Confidential Hardware Channel** (`--privacy confidential`), running once daily at **`20:00 UTC+8` (`12:00 UTC`)** on an AMD SEV-SNP Confidential VM (`c3d-standard-16` / `n2d-standard-16`) with **$0 idle cost** (unconditional VM teardown with 3x retry in `trap ... EXIT`).

## Architecture & Honest Trust-Boundary Separation

1. **Zero-Knowledge Gateway (`arena/api/worker.mjs`)**: holds **no** private decryption key. Stores encrypted envelopes in `kv-json`, `kv-binary`, or `r2` (whitelisting canonical headers `<= 6 KiB`), queues jobs into `judge_queue:confidential`, and enforces strict Bearer separation (`CONFIDENTIAL_JUDGE_SECRET` strictly distinct from `JUDGE_RUNNER_SECRET`, fail-closed `503 CONFIDENTIAL_JUDGE_SECRET_NOT_DISTINCT` on collision).
2. **Containerized CVM Execution (`cvm-bootstrap.sh` + `Dockerfile.judge`)**: `cos-stable` does not ship `node`, `gcloud`, `gsutil`, or `snpguest` on the host. `cvm-bootstrap.sh` uses **only** stock POSIX tools (`bash`, `curl`, `docker`, `mount`, `dd`, `poweroff`), pulls the verified judge container strictly by pinned `@sha256:` digest, passes OAuth tokens strictly via `curl -K -` stdin, and executes JSON parsing, pure-Node authenticated GCS pack download (`--pack-gcs-uri`), and `judge-confidential-cli.mjs` inside the digest-pinned judge container on RAM-only `tmpfs` (`/run/submission`, `/run/pack`, `/tmp:noexec`, `diskWrites = 0`). Immediately after draining `judge_queue:confidential`, `judge-confidential-cli.mjs --once` automatically runs `runConfidentialBattlePools` in the same CVM to execute all 4-round 8-car battle pools containing >= 1 `confidential` entrant (loading standard opponents in RAM via `/v1/judge/submissions/:id/package` and unwrapping retained confidential entrants via `historical-tee-measurements.json` + Cloud KMS HSM with `diskWrites = 0`), while purely `standard` battle pools skip cleanly and run on the standard CPU runner (`battle-daily.yml`).
3. **Cloud KMS HSM Key Release — Stage 1 Production vs. Staging Bring-Up**:
   - **Stage 1 Production (Organizer-Blind — REQUIRED before opening Stage 1 confidential channel)**: run the digest-pinned judge image on **GCP Confidential Space** with a dedicated **Confidential Space Workload Identity Pool (WIP)** (`GCP_WIP_AUDIENCE`). Bind `roles/cloudkms.cryptoKeyDecrypter` **ONLY** to that WIP principal with an attribute condition pinning `assertion.hwmodel == "GCP_AMD_SEV_SNP" && assertion.dbgstat == "disabled-since-boot" && assertion.submods.container.image_digest == "sha256:<pinned>"` (zero direct human or GCE SA decrypt bindings!). `judge-confidential-cli.mjs` automatically exchanges `/run/container_launcher/attestation_verifier_claims_token` via GCP STS (`sts.googleapis.com/v1/token`) and fails closed unless `protectionLevel === "HSM"`.
   - **Staging / Initial Bring-Up Only (`cos-stable` + GCE SA)**: attaching `rekart-cvm-runner` directly to the CVM validates networking, KMS HSM API plumbing, and queue drain during private staging, **but is NOT organizer-blind** because a cloud admin could attach the same SA to a modified VM. Never claim organizer-blind Stage 1 security until KMS decrypt is restricted exclusively to the Confidential Space WIP condition (and raw `/dev/sev-guest` attestation via Confidential Space or `snpguest` is active).

---

## 5-Step Production Setup Checklist

### Step 1: Enable GCP APIs & Create Least-Privilege Service Accounts

```sh
export GCP_PROJECT="<your-gcp-project-id>"
export GCP_REGION="asia-east1"
export GCP_ZONE="asia-east1-b"

gcloud config set project "${GCP_PROJECT}"
gcloud services enable \
  compute.googleapis.com \
  cloudkms.googleapis.com \
  secretmanager.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  confidentialcomputing.googleapis.com

# 1a. GitHub Actions OIDC launcher SA (ONLY creates/deletes ephemeral CVMs)
gcloud iam service-accounts create rekart-cvm-launcher \
  --display-name="ReKart Ephemeral SEV-SNP CVM Launcher"

# 1b. CVM runtime SA (Secret Manager read + GCS pack read; staging bring-up only for KMS)
gcloud iam service-accounts create rekart-cvm-runner \
  --display-name="ReKart AMD SEV-SNP Confidential Judge Runner"

gcloud projects add-iam-policy-binding "${GCP_PROJECT}" \
  --member="serviceAccount:rekart-cvm-launcher@${GCP_PROJECT}.iam.gserviceaccount.com" \
  --role="roles/compute.instanceAdmin.v1"

gcloud iam service-accounts add-iam-policy-binding \
  "rekart-cvm-runner@${GCP_PROJECT}.iam.gserviceaccount.com" \
  --member="serviceAccount:rekart-cvm-launcher@${GCP_PROJECT}.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountUser"
```

### Step 2: Create Cloud KMS HSM Asymmetric Season Key & Workload Identity Pools

```sh
# 2a. Non-exportable HSM asymmetric decrypt key (`RSA_DECRYPT_OAEP_2048_SHA256`)
gcloud kms keyrings create rekart-arena-keyring --location="${GCP_REGION}"
gcloud kms keys create season-envelope-key \
  --keyring=rekart-arena-keyring \
  --location="${GCP_REGION}" \
  --purpose=asymmetric-encryption \
  --default-algorithm=rsa-decrypt-oaep-2048-sha256 \
  --protection-level=hsm

export GCP_KMS_KEY_VERSION="projects/${GCP_PROJECT}/locations/${GCP_REGION}/keyRings/rekart-arena-keyring/cryptoKeys/season-envelope-key/cryptoKeyVersions/1"
PROJECT_NUMBER="$(gcloud projects describe "${GCP_PROJECT}" --format='value(projectNumber)')"

# 2b. Stage 1 Production (Organizer-Blind): Confidential Space Attested WIP for Cloud KMS decrypt
gcloud iam workload-identity-pools create rekart-cs-tee-pool \
  --location="global" \
  --display-name="ReKart SEV-SNP Attestation Pool"

gcloud iam workload-identity-pools providers create-oidc rekart-cs-tee-provider \
  --location="global" \
  --workload-identity-pool="rekart-cs-tee-pool" \
  --issuer-uri="https://confidentialcomputing.googleapis.com" \
  --allowed-audiences="https://sts.googleapis.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.hwmodel=assertion.hwmodel,attribute.dbgstat=assertion.dbgstat,attribute.image_digest=assertion.submods.container.image_digest" \
  --attribute-condition="assertion.hwmodel=='GCP_AMD_SEV_SNP' && assertion.dbgstat=='disabled-since-boot' && assertion.submods.container.image_digest=='sha256:<pinned-64-hex>'"

# Bind Cloud KMS decrypt STRICTLY to the hardware-attested Confidential Space WIP principal!
gcloud kms keys add-iam-policy-binding season-envelope-key \
  --keyring=rekart-arena-keyring \
  --location="${GCP_REGION}" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/rekart-cs-tee-pool/attribute.image_digest/sha256:<pinned-64-hex>" \
  --role="roles/cloudkms.cryptoKeyDecrypter"

# Set GCP_WIP_AUDIENCE in ops repo vars:
#   //iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/rekart-cs-tee-pool/providers/rekart-cs-tee-provider

# 2c. GitHub Actions OIDC Workload Identity Pool (ZERO static JSON keys!)
gcloud iam workload-identity-pools create github-ops-pool \
  --location="global" \
  --display-name="GitHub Actions Ops Pool"

gcloud iam workload-identity-pools providers create-oidc github-ops-oidc \
  --location="global" \
  --workload-identity-pool="github-ops-pool" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='p5hgryktp4/rekart-arena-ops'"

gcloud iam service-accounts add-iam-policy-binding \
  "rekart-cvm-launcher@${GCP_PROJECT}.iam.gserviceaccount.com" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-ops-pool/attribute.repository/p5hgryktp4/rekart-arena-ops"
```

### Step 3: Provision Dedicated `CONFIDENTIAL_JUDGE_SECRET` & Ops Workflow

Generate a fresh 32-byte secret **strictly distinct from `JUDGE_RUNNER_SECRET`** (gateway fails closed `503 CONFIDENTIAL_JUDGE_SECRET_NOT_DISTINCT` if they ever match):

```sh
CONF_SECRET="$(openssl rand -hex 32)"

# 3a. Store in Cloudflare Workers Gateway
cd arena/api && printf '%s' "${CONF_SECRET}" | npx wrangler secret put CONFIDENTIAL_JUDGE_SECRET

# 3b. Store in GCP Secret Manager (grant read-only access to CVM runner SA)
printf '%s' "${CONF_SECRET}" | gcloud secrets create rekart-confidential-judge-secret --data-file=-
gcloud secrets add-iam-policy-binding rekart-confidential-judge-secret \
  --member="serviceAccount:rekart-cvm-runner@${GCP_PROJECT}.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
unset CONF_SECRET
```

Copy `arena/judge/gcp-sev-snp/judge-confidential-gcp.yml` into `p5hgryktp4/rekart-arena-ops/.github/workflows/` (pinning action commit SHAs before production!) and set repo secrets/vars (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_LAUNCHER_SERVICE_ACCOUNT`, `GCP_CVM_SERVICE_ACCOUNT`, `GCP_PROJECT`, `GCP_KMS_KEY_VERSION`, `GCP_WIP_AUDIENCE`, `CONFIDENTIAL_JUDGE_IMAGE_REF`, `TEE_MEASUREMENT_SHA256`, `OFFICIAL_PACK_GCS_URI`).

### Step 4: Staging Dry-Run & Publish First Live Hardware Attestation Snapshot

1. Validate command locally first: `DRY_RUN=1 ./arena/judge/gcp-sev-snp/launch-daily-batch.sh`.
2. During staging (`ENCLAVE_MODE = "gateway_prep"` + temporary `ALLOW_PREP_CONFIDENTIAL = "1"`), run one batch with `PUBLISH_ATTESTATION=1` (using a Confidential Space image or an image with `snpguest` baked in for `/dev/sev-guest`).
   - `POST /v1/judge/confidential/attestation/publish` verifies the raw >= 1184-byte AMD SEV-SNP report (policy bit 19 `debugDisabled`, bytes 144..192 matching `launchMeasurementSha384`) and writes `confidential:active_attestation` into KV.
   - Because `ALLOW_PREP_CONFIDENTIAL = "1"` serves published KV snapshots immediately, verify `GET /v1/attestation` returns the hardware `snpReportBase64` + `vcekCertChainPem` + verbatim `publicKeyPem`.
3. Submit one test confidential package, run one batch drain, verify the score lands on `GET /v1/leaderboard` with `diskWrites = 0`, and confirm `gcloud compute instances list` shows 0 running CVMs.

### Step 5: Open Stage 1 Confidential Channel (`ENCLAVE_MODE = "sev_snp_live"`)

Once Step 4 passes end-to-end with Confidential Space WIP KMS binding:
1. Update `arena/api/wrangler.toml`: set `ENCLAVE_MODE = "sev_snp_live"` (and `SEASON_PHASE = "phase1_live"` when opening Stage 1; remove any temporary `ALLOW_PREP_CONFIDENTIAL`).
   - Note: `sev_snp_live` **fails closed (`503 LIVE_ATTESTATION_NOT_PUBLISHED`)** if KV `confidential:active_attestation` is absent — it never silently falls back to static `TEE_PUBLIC_KEY_PEM`.
2. Deploy gateway: `cd arena/api && npx wrangler deploy`.
3. Verify `curl -fsS https://api.arena.rekart.racing/v1/health` reports `enclaveMode: "sev_snp_live"`, `confidentialChannelReady: true`, `confidentialSecretDistinct: true`, and `liveHardwareAttestationPublished: true`.
