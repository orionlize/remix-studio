/** MiniMax 配置。密钥和默认模型从环境变量读取（可写在 .env 里）。 */

import { AuthError } from "../base.ts";

export const DEFAULT_BASE_URL = "https://api.minimax.io";

export interface MiniMaxConfigInit {
  apiKey: string;
  baseUrl?: string;
  chatModel?: string;
  speechModel?: string;
  imageModel?: string;
  videoModel?: string;
  timeoutS?: number;
  maxRetries?: number;
}

export class MiniMaxConfig {
  // 私有字段：不会出现在 JSON.stringify、console.log 或错误报告里
  readonly #apiKey: string;
  readonly baseUrl: string;
  readonly chatModel: string;
  readonly speechModel: string;
  readonly imageModel: string;
  readonly videoModel: string;
  readonly timeoutS: number;
  readonly maxRetries: number;

  constructor(init: MiniMaxConfigInit) {
    this.#apiKey = init.apiKey;
    this.baseUrl = (init.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.chatModel = init.chatModel || "MiniMax-M4";
    this.speechModel = init.speechModel || "speech-2.8-hd";
    this.imageModel = init.imageModel || "MiniMax-H3-Image";
    this.videoModel = init.videoModel || "MiniMax-H3";
    this.timeoutS = init.timeoutS ?? 120;
    this.maxRetries = init.maxRetries ?? 3;
  }

  get apiKey(): string {
    return this.#apiKey;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): MiniMaxConfig {
    const apiKey = (env.MINIMAX_API_KEY ?? "").trim();
    if (!apiKey) {
      throw new AuthError("未设置 MINIMAX_API_KEY。可以写在项目根目录的 .env 里，参考 .env.example", {
        provider: "minimax",
      });
    }
    return new MiniMaxConfig({
      apiKey,
      baseUrl: env.MINIMAX_BASE_URL,
      chatModel: env.MINIMAX_CHAT_MODEL,
      speechModel: env.MINIMAX_SPEECH_MODEL,
      imageModel: env.MINIMAX_IMAGE_MODEL,
      videoModel: env.MINIMAX_VIDEO_MODEL,
    });
  }
}
