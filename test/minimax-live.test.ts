/**
 * 真实调用 MiniMax 的冒烟测试，会产生少量费用。
 * 默认跳过；运行：pnpm test:live（需要 .env 或环境变量里的 MINIMAX_API_KEY）。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadDotenv } from "../src/config.ts";
import { Msg } from "../src/providers/base.ts";
import { MiniMaxProvider } from "../src/providers/minimax/provider.ts";

loadDotenv();
const skip = !process.env.MINIMAX_LIVE
  ? "真实调用测试，用 pnpm test:live 运行"
  : !process.env.MINIMAX_API_KEY
    ? "未设置 MINIMAX_API_KEY"
    : false;

describe("MiniMax 真实调用", { skip }, () => {
  test("对话", { timeout: 300_000 }, async () => {
    const p = MiniMaxProvider.fromEnv();
    const result = await p.chat([Msg.user("只回复两个字：收到")], {
      maxTokens: 2048,
      reasoningEffort: "low",
    });
    assert.ok(result.content.trim());
  });

  test("用系统音色合成语音", { timeout: 120_000 }, async () => {
    const p = MiniMaxProvider.fromEnv();
    const voices = await p.listVoices("system");
    const voiceId = voices.system[0]?.voice_id;
    assert.ok(voiceId, "账号下没有可用的系统音色");
    const result = await p.synthesize({ text: "你好，这是一条测试语音。", voiceId: String(voiceId) });
    assert.ok(result.audio.byteLength > 1000);
    assert.ok(result.durationMs && result.durationMs > 0);
  });
});
