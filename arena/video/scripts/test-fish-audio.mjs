#!/usr/bin/env node
/**
 * Offline unit tests for Fish Audio S3 Pro client (`fish-audio-client.mjs`).
 * Zero network calls, zero external dependencies.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildFishTtsRequest,
  computeFishCacheKey,
  formatFishTextWithStyle,
  listFishVoices,
  loadLocalEnvFiles,
  resolveFishConfig,
  synthesizeFishCue,
} from "./fish-audio-client.mjs";

function buildMinimalWav(payloadBytes = 1024) {
  const buf = Buffer.alloc(44 + payloadBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + payloadBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(payloadBytes, 40);
  return buf;
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rekart-fish-test-"));
  try {
    // 1. Local .env.local loading (never overrides existing env vars)
    const envDir = path.join(tmpDir, "envroot");
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(
      path.join(envDir, ".env.local"),
      [
        "# comment",
        'FISH_API_KEY="fish_local_secret"',
        "FISH_VOICE_ID_ZH='voice_zh_123'",
        "FISH_AUDIO_MODEL=s3-pro",
      ].join("\n"),
      "utf8"
    );
    const fakeEnv = { FISH_AUDIO_MODEL: "s3-pro-free" };
    loadLocalEnvFiles(envDir, fakeEnv);
    assert.equal(fakeEnv.FISH_API_KEY, "fish_local_secret");
    assert.equal(fakeEnv.FISH_VOICE_ID_ZH, "voice_zh_123");
    assert.equal(fakeEnv.FISH_AUDIO_MODEL, "s3-pro-free", "existing env var must not be overwritten");

    // 2. Config resolution & request payload contract for S3 Pro
    const cfg = resolveFishConfig({
      locale: "zh",
      voiceProfile: { fishSpeed: 1.06 },
      env: {
        FISH_API_KEY: "test_key_abc",
        FISH_VOICE_ID_ZH: "ref_zh_999",
      },
    });
    assert.equal(cfg.model, "s3-pro");
    assert.equal(cfg.referenceId, "ref_zh_999");
    assert.equal(cfg.speed, 1.06);

    const req = buildFishTtsRequest({ text: "这八辆车，都不是人在开。", config: cfg });
    assert.equal(req.url, "https://api.fish.audio/v1/tts");
    assert.equal(req.headers.Authorization, "Bearer test_key_abc");
    assert.equal(req.headers.model, "s3-pro");
    assert.equal(req.body.reference_id, "ref_zh_999");
    assert.equal(req.body.format, "wav");
    assert.equal(req.body.sample_rate, 44100);
    assert.equal(req.body.latency, "normal");
    assert.equal(req.body.prosody.speed, 1.06);
    assert.equal("language" in req.body, false, "mixed-language scripts must leave language unset per Fish Audio docs");

    assert.equal(formatFishTextWithStyle("你好", "relaxed"), "[relaxed] 你好");
    assert.equal(formatFishTextWithStyle("[relaxed] 你好", "relaxed"), "[relaxed] 你好");
    assert.equal(
      formatFishTextWithStyle("手速不封顶：AI 自己决定。"),
      "手速不封顶，AI 自己决定。",
      "fullwidth colon must be rewritten to comma to prevent S3 Pro speaker-label truncation"
    );

    // 3. Cache miss -> live fetch (with 429 retry) -> cache hit
    const validWav = buildMinimalWav(44100 * 2 * 5); // 5.0 s valid PCM WAV so duration sanity check passes
    let callCount = 0;
    const mockFetch = async (url, init) => {
      callCount += 1;
      assert.equal(url, "https://api.fish.audio/v1/tts");
      assert.equal(init.headers.model, "s3-pro");
      if (callCount === 1) {
        return {
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
          headers: new Map([["retry-after", "0.01"]]),
          text: async () => JSON.stringify({ message: "rate limited" }),
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => validWav.buffer.slice(validWav.byteOffset, validWav.byteOffset + validWav.byteLength),
      };
    };

    const cacheDir = path.join(tmpDir, "cache");
    const out1 = path.join(tmpDir, "out1.wav");
    const out2 = path.join(tmpDir, "out2.wav");
    const r1 = await synthesizeFishCue({
      text: "手速不封顶：AI 自己决定隔多久换一次按键。",
      outWavPath: out1,
      config: cfg,
      cacheDir,
      fetchImpl: mockFetch,
    });
    assert.equal(r1.cacheHit, false);
    assert.equal(callCount, 2, "must retry once after HTTP 429");
    assert.equal(fs.readFileSync(out1).byteLength, validWav.byteLength);

    const r2 = await synthesizeFishCue({
      text: "手速不封顶：AI 自己决定隔多久换一次按键。",
      outWavPath: out2,
      config: cfg,
      cacheDir,
      fetchImpl: async () => {
        throw new Error("cache hit must not call fetch");
      },
    });
    assert.equal(r2.cacheHit, true);
    assert.equal(r2.cacheKey, r1.cacheKey);

    // Changing voice changes cache key
    const kOtherVoice = computeFishCacheKey({
      text: "手速不封顶：AI 自己决定隔多久换一次按键。",
      config: { ...cfg, referenceId: "another_voice" },
    });
    assert.notEqual(kOtherVoice, r1.cacheKey);

    // 4. 402 error message must guide user cleanly without retrying
    let creditCalls = 0;
    await assert.rejects(
      () =>
        synthesizeFishCue({
          text: "hello",
          outWavPath: path.join(tmpDir, "out402.wav"),
          config: cfg,
          cacheDir,
          useCache: false,
          fetchImpl: async () => {
            creditCalls += 1;
            return {
              ok: false,
              status: 402,
              statusText: "Payment Required",
              text: async () => JSON.stringify({ message: "no credits" }),
            };
          },
        }),
      /s3-pro-free/
    );
    assert.equal(creditCalls, 1, "HTTP 402 must fail fast without retrying");

    // 5. Voice listing query builder
    const listRes = await listFishVoices({
      apiKey: "test_key_abc",
      language: "zh",
      title: "科技",
      pageSize: 5,
      fetchImpl: async (url, init) => {
        assert.ok(url.startsWith("https://api.fish.audio/model?"));
        assert.ok(url.includes("language=zh"));
        assert.ok(url.includes("page_size=5"));
        assert.equal(init.headers.Authorization, "Bearer test_key_abc");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            total: 1,
            items: [
              {
                _id: "voice_id_1",
                title: "科技解说男声",
                author: { nickname: "tester" },
                languages: ["zh"],
                tags: ["male", "tech"],
                task_count: 12345,
                like_count: 99,
                licensed: true,
                description: "清晰明快",
              },
            ],
          }),
        };
      },
    });
    assert.equal(listRes.total, 1);
    assert.equal(listRes.items[0].id, "voice_id_1");
    assert.equal(listRes.items[0].title, "科技解说男声");

    console.log("PASS test-fish-audio (5/5 checks passed)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("FAIL test-fish-audio:", err);
  process.exit(1);
});
