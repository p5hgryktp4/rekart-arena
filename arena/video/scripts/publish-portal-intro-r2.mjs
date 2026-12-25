#!/usr/bin/env node
/*
 * ReKart Arena — Homepage Intro Video (zh/en/ko) CMAF HLS + R2 Publisher CLI.
 *
 * Slices `.rekart-arena-media/arena-intro-{zh,en,ko}.mp4` into static 2-tier 4s CMAF HLS
 * (`v1080p30` + `v720p30` + shared AAC `audio`) and uploads the MP4 fallback, JPEG poster,
 * and immutable HLS bundle to `rekart-arena-media` under:
 *
 *   public/intro/<buildHash16>/
 *     arena-intro-{zh,en,ko}.mp4
 *     arena-intro-{zh,en,ko}-poster.jpg
 *     arena-intro-{zh,en,ko}/master.m3u8
 *     arena-intro-{zh,en,ko}/v1080p30/{index.m3u8,init.mp4,seg_*.m4s}
 *     arena-intro-{zh,en,ko}/v720p30/{index.m3u8,init.mp4,seg_*.m4s}
 *     arena-intro-{zh,en,ko}/audio/{index.m3u8,init.mp4,seg_*.m4s}
 *
 * Every object is uploaded with `Cache-Control: public, max-age=31536000, immutable`
 * so Cloudflare Edge caches it on `media.arena.rekart.racing`.
 *
 * Usage:
 *   node arena/video/scripts/publish-portal-intro-r2.mjs --dry-run
 *   node arena/video/scripts/publish-portal-intro-r2.mjs --media-dir .rekart-arena-media
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  normalizeVideoEncoderPreference,
  packageMp4ToCmafHls,
  resolveRenderTempRoot,
} from "../../replays/video-pipeline.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const DEFAULT_MEDIA_DIR = path.join(REPO_ROOT, ".rekart-arena-media");
const INTRO_LOCALES = Object.freeze(["zh", "en", "ko"]);
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function sha256FileHex(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(2 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function resolveWranglerBin() {
  const localBin = path.join(REPO_ROOT, "arena", "api", "node_modules", ".bin", "wrangler");
  if (fs.existsSync(localBin)) return { cmd: localBin, prefix: [] };
  const rootBin = path.join(REPO_ROOT, "node_modules", ".bin", "wrangler");
  if (fs.existsSync(rootBin)) return { cmd: rootBin, prefix: [] };
  return { cmd: "npx", prefix: ["wrangler"] };
}

function defaultWranglerPut({ bucket, r2Key, absPath, contentType, cacheControl }) {
  const { cmd, prefix } = resolveWranglerBin();
  return new Promise((resolve, reject) => {
    const child = spawn(
      cmd,
      [
        ...prefix,
        "r2",
        "object",
        "put",
        "--remote",
        `${bucket}/${r2Key}`,
        "--file",
        absPath,
        "--content-type",
        contentType,
        "--cache-control",
        cacheControl,
      ],
      {
        cwd: path.join(REPO_ROOT, "arena", "api"),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`wrangler r2 object put timed out for ${r2Key}`));
    }, 120_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            `wrangler r2 object put failed for ${r2Key}: ${String(stderr || stdout || "exit " + code).trim().slice(0, 260)}`,
          ),
        );
      }
    });
  });
}

export async function publishPortalIntroMediaToR2({
  mediaDir = DEFAULT_MEDIA_DIR,
  locales = INTRO_LOCALES,
  bucket = "rekart-arena-media",
  publicBaseUrl = "https://media.arena.rekart.racing",
  encoder = "auto",
  tmpDir = "",
  concurrency = 6,
  dryRun = false,
  keepDir = "",
  packageHlsImpl = packageMp4ToCmafHls,
  putObjectImpl = defaultWranglerPut,
} = {}) {
  const cleanPublicBase = String(publicBaseUrl || "https://media.arena.rekart.racing").trim().replace(/\/+$/, "");
  const cleanMediaDir = path.resolve(mediaDir);
  const tempRoot = resolveRenderTempRoot(tmpDir);
  const workDir = keepDir
    ? path.resolve(keepDir)
    : fs.mkdtempSync(path.join(tempRoot, "rekart-intro-hls-"));
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const manifestEntries = [];
    const localeSummaries = [];

    for (const locale of locales) {
      const mp4Name = `arena-intro-${locale}.mp4`;
      const posterName = `arena-intro-${locale}-poster.jpg`;
      const mp4Abs = path.join(cleanMediaDir, mp4Name);
      const posterAbs = path.join(cleanMediaDir, posterName);
      if (!fs.existsSync(mp4Abs)) {
        throw new Error(`Missing intro MP4 for locale "${locale}": ${mp4Abs}`);
      }

      const hlsOutDir = path.join(workDir, `arena-intro-${locale}`);
      const hlsBundle = await packageHlsImpl({
        inputMp4Path: mp4Abs,
        outDir: hlsOutDir,
        ladder: "intro_1080p",
        segmentDurationSec: 4,
        encoder,
      });

      const mp4Sha = sha256FileHex(mp4Abs);
      const mp4Bytes = fs.statSync(mp4Abs).size;
      manifestEntries.push({
        relKey: mp4Name,
        absPath: mp4Abs,
        contentType: "video/mp4",
        bytes: mp4Bytes,
        sha256: mp4Sha,
        commitLast: false,
      });

      let posterBytes = 0;
      if (fs.existsSync(posterAbs)) {
        posterBytes = fs.statSync(posterAbs).size;
        manifestEntries.push({
          relKey: posterName,
          absPath: posterAbs,
          contentType: "image/jpeg",
          bytes: posterBytes,
          sha256: sha256FileHex(posterAbs),
          commitLast: false,
        });
      }

      for (const f of hlsBundle.files) {
        manifestEntries.push({
          relKey: `arena-intro-${locale}/${f.relPath}`,
          absPath: f.absPath,
          contentType: f.contentType,
          bytes: f.bytes,
          sha256: f.sha256,
          commitLast: f.relPath === "master.m3u8",
        });
      }

      localeSummaries.push({
        locale,
        mp4Bytes,
        posterBytes,
        hlsBytes: hlsBundle.totalBytes,
        hlsFiles: hlsBundle.fileCount,
        bundleId: hlsBundle.bundleId,
        encoder: hlsBundle.encoder,
        variants: hlsBundle.variants,
      });
    }

    const hash = crypto.createHash("sha256");
    for (const ent of manifestEntries.slice().sort((a, b) => a.relKey.localeCompare(b.relKey))) {
      hash.update(`${ent.relKey}:${ent.sha256}\n`);
    }
    const buildHash16 = hash.digest("hex").slice(0, 16);
    const prefix = `public/intro/${buildHash16}`;
    const introMediaBaseUrl = `${cleanPublicBase}/${prefix}`;

    const preCommit = manifestEntries.filter((e) => !e.commitLast);
    const commitLast = manifestEntries.filter((e) => e.commitLast);
    const orderedUploads = [...preCommit, ...commitLast];

    if (!dryRun) {
      const putWithRetry = async (ent) => {
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            await putObjectImpl({
              bucket,
              r2Key: `${prefix}/${ent.relKey}`,
              absPath: ent.absPath,
              contentType: ent.contentType,
              cacheControl: IMMUTABLE_CACHE_CONTROL,
            });
            return;
          } catch (err) {
            lastErr = err;
            if (attempt < 3) {
              await new Promise((r) => setTimeout(r, 400 * attempt));
            }
          }
        }
        throw lastErr;
      };
      const workers = Math.max(1, Math.min(12, Math.trunc(Number(concurrency) || 6)));
      let idx = 0;
      await Promise.all(
        Array.from({ length: Math.min(workers, Math.max(1, preCommit.length)) }, async () => {
          while (idx < preCommit.length) {
            const ent = preCommit[idx];
            idx += 1;
            await putWithRetry(ent);
          }
        }),
      );
      for (const ent of commitLast) {
        await putWithRetry(ent);
      }
    }

    const totalBytes = orderedUploads.reduce((sum, e) => sum + e.bytes, 0);
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      bucket,
      buildHash16,
      prefix,
      introMediaBaseUrl,
      totalFiles: orderedUploads.length,
      totalBytes,
      locales: localeSummaries,
    };
  } finally {
    if (!keepDir) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

function parseCliArgs(argv) {
  const args = {
    mediaDir: DEFAULT_MEDIA_DIR,
    bucket: "rekart-arena-media",
    publicBaseUrl: "https://media.arena.rekart.racing",
    encoder: normalizeVideoEncoderPreference(process.env.REKART_VIDEO_ENCODER || "auto"),
    tmpDir: process.env.REKART_RENDER_TMP_DIR || "",
    concurrency: 6,
    dryRun: false,
    keepDir: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--media-dir" && argv[i + 1]) args.mediaDir = path.resolve(argv[++i]);
    else if (a === "--bucket" && argv[i + 1]) args.bucket = argv[++i];
    else if (a === "--public-base" && argv[i + 1]) args.publicBaseUrl = argv[++i];
    else if (a === "--encoder" && argv[i + 1]) args.encoder = normalizeVideoEncoderPreference(argv[++i]);
    else if (a === "--tmp-dir" && argv[i + 1]) args.tmpDir = path.resolve(argv[++i]);
    else if (a === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Math.min(12, Math.trunc(Number(argv[++i]))));
    else if (a === "--keep-dir" && argv[i + 1]) args.keepDir = path.resolve(argv[++i]);
    else if (a === "--dry-run") args.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: node arena/video/scripts/publish-portal-intro-r2.mjs [--media-dir .rekart-arena-media] [--bucket rekart-arena-media] [--public-base https://media.arena.rekart.racing] [--encoder auto|videotoolbox|libx264] [--tmp-dir <dir>] [--dry-run]",
    );
    process.exit(0);
  }
  const res = await publishPortalIntroMediaToR2(args);
  console.log(JSON.stringify(res, null, 2));
  console.error(`\nREKART_ARENA_INTRO_MEDIA_BASE_URL=${res.introMediaBaseUrl}`);
}
