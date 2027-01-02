# ReKart Arena BYOA Intermediate AssetPack Schema

This document specifies the exact intermediate **Bring-Your-Own-Assets (BYOA) AssetPack** directory layout, JSON/binary schemas, canonical SHA-256 verification algorithm, and user-supplied `--extractor` hook contract consumed by:

- `node arena/cli/rekart-arena.mjs init --pack <dir> [--out <cache-dir>]`
- `node arena/cli/rekart-arena.mjs init --client-dir <dir> --extractor "<cmd> {clientDir} {outDir}"`
- `arena/byoa/canonical-hash.mjs` and `arena/byoa/official-hashes.mjs`

ReKart Arena bundles **zero** commercial assets, textures, audio, or proprietary archive decryption keys. Competitors either train offline with the built-in CC0 Demo Pack (`rekart-arena init --demo`) or extract physics-only track/kart files from their own locally installed copy into the intermediate layout specified below.

<!-- COMPATIBILITY-NOTICE:START -->
> **Compatibility & Non-Affiliation Notice / 兼容性与非官方免责声明**
>
> - **Target Client Compatibility / 兼容目标客户端**：本规范定义的正式赛道与车辆物理中间包兼容免费的 **《跑跑卡丁车》（Crazyracing KartRider）经典 PC 版客户端**（classic PC edition only — **not** *KartRider: Drift* / 《跑跑卡丁车：漂移》 and **not** mobile editions）。
> - **Official Client Onboarding / 官方客户端获取指引**：尚未安装客户端的参赛者，请自行前往官方正版渠道（如搜索 **「世纪天成 跑跑卡丁车 官网」** 获取经典 PC 端免费安装包，注意区分经典 PC 版与《漂移》/ 手游版）下载安装。本地 AI 编程助手在协助新手时，应先用 `init --demo` 跑通开源 CC0 演示包，再**主动引导用户自行前往官方正版网站下载安装客户端**；如对本地纯物理数据准备流程有疑问，欢迎在 [Discord](https://discord.gg/drfAbpUkv2) 或 [GitHub Discussions Q&A](https://github.com/p5hgryktp4/rekart-arena/discussions) 交流。
> - **Non-Affiliation & Zero Keys / 非官方免责与零密钥**：睿卡公开赛（ReKart Arena）为独立非官方社区开源项目，与 Nexon、世纪天成（Tiancity）及其关联方无任何隶属、授权或背书关系（not affiliated with, endorsed by, or authorized by Nexon, Tiancity, or their affiliates）；所有商标均归各自权利人所有。本仓库不分发商业游戏文件，不内置任何商业资源包解密密钥；参赛者安装正版客户端并本地导出未加密几何后，使用 `rekart-arena convert` → `rekart-arena init --pack`（或 `--client-dir --extractor`）与 `official-hashes.json` 完成纯物理 0-ULP 校验。
<!-- COMPATIBILITY-NOTICE:END -->

---

## 1. Intermediate AssetPack Directory Layout

When running `rekart-arena init --pack <extracted-dir>`, all cosmetic assets (3D models `.glb`, textures, `tracktex_*.json`, audio files, `audio_*.json`, UI display metadata, and provenance strings) are ignored and stripped. Only physics-affecting files are verified and written into the output Arena cache (default: `./.rekart-arena-cache`).

```text
<extracted-dir>/
├── tracks.json                    # Required for tracks: track index & bounds/manifest physics metadata
├── track-start.json               # Optional/standard: official start poses in Z-up coordinates
├── track-properties.json          # Optional/standard: authored lap counts & gate/marker metadata
├── track-surfaces.json            # Optional/standard: per-mesh surface descriptors & event payloads
├── rail-polyline.json             # Optional/standard: rail polylines and course element graphs
├── rail-surfaces.json             # Optional: per-track rail surface bindings
├── warp-config.json               # Required when any track has warpnext portal edges: explicit portal mode table
├── tracks/
│   ├── <trackId>.ktkz             # Required per non-procedural track: compressed KTRK v2 mesh
│   ├── graph_<trackId>.json       # Optional/standard: course graph elements, gates & tangents
│   └── obs_<trackId>.obsz         # Optional/standard: dynamic collidable obstacle hierarchy
└── karts/
    └── <kartId>.json              # Required per kart: core + runtime + geometry physics parameters
```

---

## 2. Track File & JSON Schemas

### 2.1 `tracks.json`

Top-level object containing `default` (string track ID), `mirrorX` (boolean), and `tracks` (map of `trackId -> TrackManifestEntry`).

```json
{
  "default": "village_R01",
  "mirrorX": true,
  "tracks": {
    "village_R01": {
      "mode": "speed",
      "ktkz": "tracks/village_R01.ktkz",
      "meshCount": 375,
      "vertexCount": 34030,
      "triangleCount": 17697,
      "collidableMeshCount": 55,
      "bounds": {
        "min": [-36.535, -111.333, 2.850],
        "max": [1239.292, 1600.784, 106.829]
      },
      "cMin": [-36.535, -111.333, 2.850],
      "cMax": [1239.292, 1600.784, 106.829],
      "cGroundZ": 26.850,
      "mirrorX": true,
      "legacyCourse": true
    }
  }
}
```

Exact physics allowlist hashed by `extractPhysicsTrackManifest` (`TRACK_MANIFEST_PHYSICS_FIELDS`):

| Field | Type | Description |
|---|---|---|
| `bounds` | `{ min: [x,y,z], max: [x,y,z] }` | Axis-aligned mesh bounds |
| `cGroundZ` | `number` | Reference ground Z plane offset |
| `cMax` | `[x, y, z]` | Collision transform upper corner |
| `cMin` | `[x, y, z]` | Collision transform lower corner |
| `collidableMeshCount` | `uint32` | Number of collidable track meshes |
| `laps` | `uint32` (optional) | Lap count for procedural demo tracks |
| `legacyCourse` | `boolean` | Legacy course flag |
| `meshCount` | `uint32` | Total mesh count inside `.ktkz` |
| `mirrorX` | `boolean` | X-axis mirroring transform flag |
| `procedural` | `boolean` (optional) | `true` for CC0 demo procedural tracks (`ktkz: null`) |
| `triangleCount` | `uint32` | Total triangle count |
| `vertexCount` | `uint32` | Total vertex count |

Cosmetic/provenance fields (`display`, `displayOriginal`, `textures`, `archive`, `difficulty`, `converted`, `courseGraph`) are stripped before hashing.

### 2.2 `tracks/<trackId>.ktkz` (Track Geometry Container)

Binary container storing static track collision/road geometry in Z-up space:

1. **8-byte KTKZ header**:
   - Bytes `0..3`: ASCII magic `"KTKZ"`
   - Bytes `4..7`: little-endian `uint32` uncompressed byte length
   - Bytes `8..end`: raw RFC 1951 deflate stream (`zlib.inflateRawSync`)
2. **Uncompressed KTRK v2 payload**:
   - 44-byte header: ASCII `"KTRK"`, `uint32` version (`2`), `uint32` meshCount, `uint32` totalVertices, `uint32` totalTriangles, `float32[3]` bMin, `float32[3]` bMax.
   - Repeated mesh records: 204-byte mesh header (name, material/texture label, collidable flag `uint32`, vertexCount `uint32`, indexCount `uint32`), followed by `vertexCount * 5` `float32` values `(x, y, z, u, v)` and `indexCount` `uint32` triangle indices.

Hashed via decompressed canonical geometry (`extractCanonicalTrackBinary("ktkz", bytes)` -> SHA-256 of uncompressed `KTRK v2` bytes; invariant to deflate compression level).

### 2.3 `tracks/graph_<trackId>.json` (Course Graph)

JSON object describing the directed course topology and gate frames used for progress tracking, reset triangles, and `queryCourseNearest`:

```json
{
  "graphVersion": 2,
  "elementCount": 64,
  "startElementId": 51,
  "finishElementId": 51,
  "elements": [
    {
      "childIndex": 52,
      "flags": { "official": true, "hasRail": false, "branchFork": false },
      "gate": {
        "tangent": [0.0, 1.0, 0.0],
        "triA": [[0, 0, 0], [10, 0, 20], [10, 0, 0]],
        "triB": [[10, 0, 20], [0, 0, 0], [0, 0, 20]]
      }
    }
  ]
}
```

Hashed via `sha256Hex(canonicalStringify(graphJson))`.

### 2.4 `tracks/obs_<trackId>.obsz` (Dynamic Collidable Obstacles)

Binary container storing dynamic obstacle node hierarchies and collidable triangle meshes:

- Bytes `0..3`: ASCII magic `"KOBS"`
- Bytes `4..end`: zlib stream (`zlib.inflateSync`) decoding to UTF-8 JSON containing `obstacles` (animated node trees with collidable mesh triangles and transform channels) and optional `staticMeshIndices`.

Hashed via decompressed canonical JSON (`extractCanonicalTrackBinary("obs", bytes)` -> `canonicalStringify` -> SHA-256; invariant to zlib compression level and key ordering).

### 2.5 `track-start.json`

Map `{ "version": 1, "tracks": { "<trackId>": TrackStartRecord } }`. Exact allowlisted physics fields (`TRACK_START_PHYSICS_FIELDS`):

- `forward`: `[fx, fy, fz]` (Z-up unit forward vector)
- `mirrorX`: `boolean`
- `orientation`: `[w, x, y, z]` (unit quaternion)
- `position`: `[x, y, z]` (Z-up world coordinates)
- `right`: `[rx, ry, rz]`
- `status`: `"official"`
- `up`: `[ux, uy, uz]`

Provenance notes (`frameNote`, `frameSource`, `courseStartSource`, `sourceArchiveSha256`, `referenceVisualStart`) are stripped.

### 2.6 `track-properties.json`

Map `{ "version": 1, "defaultLapCount": 3, "tracks": { "<trackId>": TrackPropertiesRecord } }`. Exact allowlisted physics fields (`TRACK_PROPERTIES_PHYSICS_FIELDS`):

- `checkPointMarkers`: integer count
- `courseGates`: boolean
- `courseMarkers`: integer count
- `courseReverseMarkers`: integer count
- `lapCount`: integer lap count

### 2.7 `track-surfaces.json`

Map `{ "version": 4, "tracks": { "<trackId>": { "meshes": [ ... ] } } }`.

Each entry in `meshes` carries mesh `index`, `name`, `surface` / `surfaceCode` (`0..8`), `descriptorKind` (`"code" | "non-code" | "absent"`), optional `collidableOverride`, `movable`, `specialSurface`, `eventKind`, and `eventV`. Hashed via `canonicalStringify({ meshes })`.

### 2.8 `rail-polyline.json` (and optional `rail-surfaces.json`)

- `rail-polyline.json`: `{ "version": 8, "tracks": { "<trackId>": { ... } }, "elementGraphs": { "<trackId>": { ... } } }`
  - `tracks[trackId]` is hashed as component `railPolyline`.
  - `elementGraphs[trackId]` is hashed as component `railGraph`.
- `rail-surfaces.json`: `{ "version": 1, "tracks": { "<trackId>": { ... } } }`
  - `tracks[trackId]` is hashed as component `railSurfaces`.

### 2.9 `warp-config.json` (Portal Physics Mode Table)

`{ "version": 2, "tracks": { "<trackId>": { "inType": "fairy" | "", "outType": "fairy" | "", "outTime": number, "outFovAdjust": boolean, "outFovBase": number } } }`

- Extracted from per-track `track.bml` / `track.xml` (`<warp .../>`) during `rekart-arena convert` and preserved/merged by `rekart-arena init --pack` (including `--merge` subset updates and `warpnext-cameras.json` asset packs). When a `warpnext` track ships without `track.bml` / `track.xml` in the client archive (such as `ice_R01` or `desert_R06`) and its `track.1s` defines a `"warpnextcamera_cam"` cutaway camera object, `convert` automatically emits the explicit deferred cutaway entry (`inType: ""`, `outType: ""`, `outTime: 0`, `outFovAdjust: false`, `outFovBase: 0`); if neither `track.{bml,xml}` nor `"warpnextcamera_cam"` is present, `convert` still fails closed.
- **Zero `null` ambiguity**: Every track whose course graph (`tracks/graph_<id>.json`) contains `warpnext` portal edges MUST have an explicit entry in `warp-config.json.tracks`:
  - `inType: "fairy"`: instant `0 ms` speed-preserving portal teleport (`zeroVel = false`, `flag14C = true`).
  - `inType: ""`: explicit 3-second deferred cutaway portal lock (`zeroVel = true` at `3000 ms`, `flag14C = false` through `4000 ms`).
- **Fail-closed verification**: Both `verifyByoaPack` (strict and tolerant) and runtime `inspectArenaTrackWiring` (`WARPNEXT_MISSING_WARP_CONFIG`, enforced via `strictWiring: true` in Standard/Confidential Judge and `export-rkpack`) reject any `warpnext` portal track missing its `warp-config.json` entry rather than silently guessing between instant and 3-second deferred physics.

---

## 3. Kart File Schema (`karts/<kartId>.json`)

Each kart file is a JSON object whose filename stem (`<kartId>`) is the kart identifier. `extractPhysicsOnlyKart` enforces an **explicit physics-only allowlist** shared by both `rekart_phys` and `kartsim`, stripping all cosmetic/model/HUD/provenance fields (`name`, `nameCn`, `model`, `transformSpec`, `fieldSources`, `boosterType`, `runtime.tachometer`, `runtime.boosterWaveType`, `runtime.characterAniType`, `runtime.onCharacterSize`, `geometry.source`, `geometry.bboxMin`, `geometry.bboxMax`, `geometry.rawHalfWidth`).

### 3.1 Top-Level Optional Physics Metadata

| Field | Type | Required |
|---|---|---|
| `core` | `object` | **Yes** (must contain recognized core physics fields) |
| `runtime` | `object` | **Yes** (must contain recognized runtime physics fields) |
| `geometry` | `object` | Optional (`halfLength`, `halfWidth`) |
| `paramStatus` | `string` | Optional (included if non-empty string) |
| `itemId` | `integer` | Optional (included if integer) |
| `speedSlotCapacity` | `number` | Optional (included if finite number) |

### 3.2 `core` Allowlist (18 Fields — `KART_CORE_PHYSICS_FIELDS`)

```text
air, backward, cornerDraw, drag, driftEscape, driftLean, driftSlip,
driftTrigger, driftTriggerTime, forward, frontGrip, grip, mass,
maxSteer, rearGrip, slip, steerConstraint, steerLean
```

### 3.3 `runtime` Allowlist (56 Fields — `KART_RUNTIME_PHYSICS_FIELDS`)

```text
animalBoosterTimeMs, antiCollideBalance, autoChargeLowSpeed,
autoChargeLowSpeedKmh, boostAccelFactor, chargeAntiCollideBalance,
chargeBoostBySpeed, chargeBoostBySpeedAdded,
chargeInstAccelGaugeByBoost, chargeInstAccelGaugeByBoostAdded,
chargeInstAccelGaugeByGrip, chargeInstAccelGaugeByWall,
chargeInstAccelGaugeByWallAdded, chargerEligible, chargerSystemUseTime,
chargerSystemboosterUseCount, draftMul, draftTick, driftBoostMul,
driftBoostTickMs, driftGaugeFactor, driftGaugeReset, driftMaxGauge,
dualBoosterSetAuto, dualBoosterSetAutoOption, dualMul, dualTickMax,
dualTickMin, dualTransLowSpeed, dualTransLowSpeedKmh, engineSound,
gaugePreservePercent, instAccelGaugeCooldownTime, instAccelGaugeLength,
instAccelGaugeMinUsable, instAccelGaugeMinVelBound,
instAccelGaugeMinVelLoss, instMul, isTransformAutoCharge,
itemBoosterTimeMs, motorcycleType, normalBoosterTimeMs,
startBoosterTimeItemMs, startBoosterTimeMs, startMul,
teamBoosterTimeMs, transAccelFactor, transformTimeMs,
untransformTimeMs, useExtendedAfterBooster,
useExtendedAfterBoosterMore, useTransformBooster,
wallCollGaugeCooldownTime, wallCollGaugeMaxVelLoss,
wallCollGaugeMinVelBound, wallCollGaugeMinVelLoss
```

### 3.4 `geometry` Allowlist (2 Fields — `KART_GEOMETRY_PHYSICS_FIELDS`)

```text
halfLength, halfWidth
```

For the subset of vehicles whose official live collision envelope is calibrated server-side rather than derived solely from local `model.1s` bounds, `official-hashes.json` carries a privacy-preserving `kartCollisionBoundsByIdHash` table (`sha256(lowercase(kartId)) -> { halfWidth, halfLength }`, IEEE-754 float32 with the official `0.98 m` half-width cap, zero plaintext kart IDs). Similarly, `kartEngineMetaByIdHash` (`sha256(lowercase(kartId)) -> { engineGrade, itemId? }`, retaining only physics-sentinel `itemId`s) supplies explicit engine-generation metadata to `rekart-phys-backend.js` without shipping `catalog-metadata.json` or mutating global catalog state, and `kartItemIdByIdHash` / `characterItemIdByIdHash` (`sha256(lowercase(id)) -> numeric itemId`) supply exact official numeric `.ksv` replay equipment IDs inside air-gapped Judge containers (`lookupOfficialKartItemId` / `lookupOfficialCharacterItemId`, zero plaintext IDs). The zero-key converter (`convert`) and pack initializer (`init --pack`) apply `applyOfficialKartCollisionBounds`, while all runtime loaders (`verify` / `train` / `replay` / `compare-ksvx` / Open Judge) call `resolveOfficialKartRuntimeSpec` from `arena/byoa/official-hashes.mjs` so local training and server judging always share exact 0-ULP collision dimensions and engine-generation rules.

### 3.5 Minimal Valid `karts/<kartId>.json` Example

```json
{
  "speedSlotCapacity": 2,
  "core": {
    "mass": 100,
    "air": 3,
    "drag": 0.67,
    "forward": 2300,
    "backward": 1825,
    "grip": 2070,
    "slip": 1415,
    "maxSteer": 10,
    "steerConstraint": 24.6,
    "frontGrip": 5,
    "rearGrip": 5,
    "driftTrigger": 0.2,
    "driftTriggerTime": 0.2,
    "driftSlip": 0.2,
    "driftEscape": 4500,
    "cornerDraw": 0.25,
    "driftLean": 0.06,
    "steerLean": 0.01
  },
  "runtime": {
    "driftMaxGauge": 3750,
    "normalBoosterTimeMs": 2950,
    "boostAccelFactor": 1.494,
    "transAccelFactor": 1.85
  },
  "geometry": {
    "halfWidth": 0.85,
    "halfLength": 1.2
  }
}
```

---

## 4. Canonical JSON & SHA-256 Verification Algorithm

Implemented with zero external dependencies in `arena/byoa/canonical-hash.mjs`.

### 4.1 `canonicalStringify(value)`

1. Recursively normalize `value`:
   - `null`, `boolean`, `string`: unchanged.
   - `number`: reject `NaN`, `+Infinity`, `-Infinity` with `TypeError`; normalize `-0` to `0`.
   - `Array` / `TypedArray`: normalize elements in index order (`undefined` becomes `null`).
   - Plain `Object`: sort own enumerable keys strictly by raw ASCII/UTF-16 code point order (`a < b ? -1 : a > b ? 1 : 0`, locale-independent), omit properties whose value is `undefined`, recursively normalize values.
   - Any other type (`function`, `symbol`, `bigint`): throw `TypeError`.
2. Serialize with compact UTF-8 `JSON.stringify(normalized)` (no whitespace).

### 4.2 Kart Verification (`kartsByIdHash`)

Legal kart IDs are **never** stored in plaintext inside `official-hashes.json`:

```text
kartIdHash      = sha256_hex(utf8(kartId.trim().toLowerCase()))
kartPhysicsHash = sha256_hex(utf8(canonicalStringify(extractPhysicsOnlyKart(kartJson))))
```

Verification succeeds if and only if:

1. `official-hashes.json.kartsByIdHash[kartIdHash]` (or an accepted legacy alternate in `kartsAltByIdHash[kartIdHash]`) exists and equals `kartPhysicsHash` (0-ULP exact match). When `kartCollisionBoundsByIdHash[kartIdHash]` is present, `convert` and `init --pack` apply those server-calibrated `{ halfWidth, halfLength }` bounds before hashing and writing `<out>/karts/<kartId>.json`.
2. `evaluateKartBlacklist(kartId, kartJson, banned-karts.json).banned === false` (not listed in `bannedIds` and does not violate any broken-physics or placeholder predicate rule).

### 4.3 Track Verification (`tracks[trackId]`)

For each non-excluded track, `collectTrackPhysicsComponents` gathers all present physics components from the subset:

`graph`, `ktkz`, `manifest`, `obs`, `properties`, `railGraph`, `railPolyline`, `railSurfaces`, `startPose`, `surfaces`.

Each component is hashed individually:

- Binary geometry & obstacle containers (`ktkz`, `obs`): **decompressed canonical geometry hashing** (`extractCanonicalTrackBinary` in `canonical-hash.mjs`) — `KTKZ` is raw-deflate decompressed to raw `KTRK v2` geometry bytes before SHA-256, and `KOBS` is zlib-decompressed, stripped of render-only visual metadata (UV animations, materials, alpha animations, textures, billboards), and canonicalized via `canonicalStringify` before SHA-256. Hashes are therefore **100% invariant to zlib compression level, render metadata, and JSON key ordering**, while remaining 0-ULP bit-exact on every physics vertex and obstacle field.
- Allowlisted / provenance-stripped JSON objects (`manifest`, `startPose`, `properties` incl. `lapSource`, `surfaces`, `graph`, `railGraph`): `sha256Hex(canonicalStringify(extractPhysics...(obj)))`.
- Remaining structured JSON components (`railPolyline`, `railSurfaces`): `sha256Hex(canonicalStringify(obj))`.

The final track digest is computed over the canonical component envelope:

```json
{
  "schema": "rekart-arena-track-physics/v2",
  "components": {
    "graph": "<64-hex>",
    "ktkz": "<64-hex>",
    "manifest": "<64-hex>"
  }
}
```

```text
trackPhysicsHash = sha256_hex(utf8(canonicalStringify(envelope)))
```

Multi-version classic clients are supported seamlessly:

- **Latest & legacy exact match**: `tracks[trackId].sha256` tracks the classic PC client baseline verified up to the **`2026-11-26`** release, and optional `tracks[trackId].acceptedSha256` (plus `kartsAltByIdHash`) accepts earlier classic client digests. Both pass even under `--strict`.
- **Version-tolerant local training (default `init --pack`)**: Because competitors may install older, current, or future classic client patches, default `rekart-arena init --pack` automatically excludes crossover IP tracks and blacklisted karts, verifies all matching tracks/karts cleanly, and mounts structurally valid version-drifted or newer-client extra tracks/karts with explicit non-blocking warnings (while still failing closed on corrupt binaries, invalid kart JSON, encrypted archives, or empty packs). Official server judging always runs on the canonical season baseline. Pass `--strict` to require 100% exact hash match with zero drift or unlisted items.

### 4.4 Excluded Licensed / Crossover Themes

Third-party licensed crossover theme prefixes (`transformer`) are excluded completely from `official-hashes.json` and `track-pools.json`. During `rekart-arena init --pack`, excluded crossover tracks present in a full local extraction are automatically skipped unless explicitly requested via `--tracks` (which fails closed). Any excluded crossover track found during `verifyByoaPack` is rejected. Official track-name catalog entries (without distributing any commercial track geometry, textures, or audio) cover all **141 normal speed tracks** across 32 themes, plus the official 12-track `classic_speed` and 19-track `grip4_speed` random groups and the 22-track `popular_speed` (Popular Tracks / 热门赛道) curated speed pool.

---

## 5. User-Supplied `--extractor` Hook Contract

When initializing directly from a locally installed client directory:

```sh
node arena/cli/rekart-arena.mjs init \
  --client-dir /path/to/local/client \
  --extractor "my-local-extractor --in {clientDir} --out {outDir}" \
  --out ./.rekart-arena-cache
```

### Zero-Key Open-Source Unpacked Geometry & Kart Converter (`rekart-arena convert`)

> **Encrypted Archive Formats (`.lpk` vs legacy `.rho`)**: ReKart Arena ships **zero archive decryption keys or proprietary archive unpackers** and refuses directories containing unextracted `.lpk` or `.rho` archive files. Newer 64-bit classic PC client builds package game data in `.lpk` archives (older classic builds used `.rho`); legacy `.rho`-only unpackers will not open `.lpk` files. First unpack your legally owned client archives locally into a plaintext directory using a compatible third-party unpacker — if you need community help choosing or using a local unpacker, ask in [Discord](https://discord.gg/drfAbpUkv2) or [GitHub Discussions](https://github.com/p5hgryktp4/rekart-arena/discussions).

Once unpacked locally, pass your **already-unpacked** directory directly to `rekart-arena init --pack` (auto-converts in one step) or `rekart-arena convert` (`.1s` track scenes in `track/` and `track_/`, common track metadata, vehicle `param*.{xml,kml,bml,eml}` + `model.1s` collision bounds in `kart_/` or `kart/`, `.ktrk` raw geometry, or open JSON triangle meshes). Flat roots (`track/`, `kart_/`), nested wrapper directories (`Data/track/`, `extracted/track/`), and per-archive split directories (`<archiveDir>/track/`, `<archiveDir>/kart_/`) are all discovered automatically:

```sh
# 1. One-step auto-convert + verify from any locally unpacked plaintext directory (recommended)
#    Tip: add `--pool classic_speed` (12 tracks) or `--tracks village_R01` for fast subset setup
#    Subset runs (`--tracks` / `--pool`) automatically merge into an existing official `--out` cache
#    (preserving previously mounted tracks & karts); pass `--replace` to overwrite cleanly.
node arena/cli/rekart-arena.mjs init --pack ./my-unpacked-dir --out ./.rekart-arena-cache

# Or run conversion and verification as two explicit steps:
node arena/cli/rekart-arena.mjs convert --in ./my-unpacked-dir --out ./my-byoa-pack
node arena/cli/rekart-arena.mjs init --pack ./my-byoa-pack --out ./.rekart-arena-cache
```

#### Unpacked Files Needed for Physics vs Optional Local 3D Replay Art

- **Physics-only training cache (`convert` → `init --pack`)**: requires `track/<id>/track.1s` (or `track_/<id>/track.1s`), per-track `track/<id>/track.{bml,xml}` on `<warp>` portal tracks (camera-cutaway `warpnext` tracks without `track.{bml,xml}` fall back automatically via `"warpnextcamera_cam"` in `track.1s`), optional `track/common/track@zz.{xml,bml}`, and `kart_/<id>/param*.{xml,kml,bml,eml}` + `model.1s`. All textures and visual files are excluded from the verified physics cache.
- **Optional Local 3D Replay Studio (`rekart-arena dashboard --art-dir ./my-unpacked-dir`)**: to render official visuals locally (instead of falling back per layer to white-box geometry), keep the unpacked visual directories intact alongside `track.1s` — specifically `track/<id>/{track.1s, skydome.1s, *.dds|png|tga}`, `theme/<theme>/texture/`, `theme/common/texture/`, and `kart_/<id>/{model.1s, 0.png, 1.png, 2.png?, shadow.png?}`. See [`arena/dashboard/README.md`](../dashboard/README.md) for the full partial-fallback matrix, `/api/art/*` query parameters (`track`, `kart`, `slot`, `name`), and WebGL Z-up / UV orientation rules.

### Contract Guarantees

1. **Zero bundled keys or extractors**: ReKart Arena ships zero proprietary archive decoders or decryption keys. If `--client-dir` does not already contain an extracted `tracks.json` / `karts/` layout and `--extractor` is omitted, `init` fails closed.
2. **Command template placeholders & environment variables**:
   - `{clientDir}` is replaced with the shell-quoted absolute path of `--client-dir`.
   - `{outDir}` is replaced with the shell-quoted absolute path of a freshly created temporary staging directory.
   - The child process also receives environment variables `REKART_CLIENT_DIR` and `REKART_EXTRACT_OUT` set to the raw unquoted absolute paths.
3. **Exit code & accepted `{outDir}` layout**:
   - Exit code `0` indicates extraction succeeded. `{outDir}` only needs to contain the **raw unpacked plaintext folders** (`track/` / `track_/` + `kart_/`, flat, nested, or per-archive split) — `init` automatically runs the built-in zero-key converter so you do **not** need to write a custom geometry/JSON converter. Pre-converted Section 1 AssetPacks (`tracks.json` + `karts/`) are also accepted directly.
   - Any non-zero exit code fails closed immediately and prints the extractor's diagnostic output.
4. **Post-extraction verification & cleanup**:
   - `init` strips all non-physics files from `{outDir}`, verifies every track and kart SHA-256 against `official-hashes.json`, excludes blacklisted karts (`banned-karts.json`) and excluded crossover themes, emits the physics-only cache + `arena-pack.json` to `--out` (default `./.rekart-arena-cache`), re-verifies the written cache end-to-end, and unconditionally deletes the temporary `{outDir}` staging directory.

---

## 6. Emitted Cache Manifest (`arena-pack.json`)

Schema: `rekart-arena-pack/v1`. Written to `<outDir>/arena-pack.json` (default `./.rekart-arena-cache/arena-pack.json`) after post-write SHA-256 verification succeeds:

- `schema`: `"rekart-arena-pack/v1"`
- `mode`: `"demo"` or `"official"`
- `engineTargets`: `["rekart_phys", "kartsim"]`
- `coordSystem`: `"z-up"`
- `stepDtMs`: `16`
- `verified`: `true`
- `counts`: `{ tracks, karts, bannedKartsExcluded, crossoverTracksExcluded? }`
- `files`: relative paths to emitted physics-only JSON/asset tables
- `tracks`: verified track digest index (`sha256`, `mode`, `hashScope`, `ktkz`, `graph`, `obs`, `laps`)
- `kartsByIdHash`: sorted map of `sha256(lowercase(kartId)) -> kartPhysicsSha256`
