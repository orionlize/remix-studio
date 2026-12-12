/**
 * 模型供应商抽象层。
 *
 * 流水线（提取、编剧、漫画稿、样片、成片）只依赖这里定义的请求/结果类型、
 * 能力接口和错误类型。每家供应商（MiniMax，以及之后的 ComfyUI 本地模型等）
 * 各自实现其中的若干能力，换供应商不需要改流水线代码。
 */

import { setTimeout as delay } from "node:timers/promises";
import { extractJson } from "./text.ts";

/** 图片输入：本地路径、http(s) URL、data URI、mm_file://id，或原始字节。 */
export type ImageSource = string | Uint8Array;

// ---------------------------------------------------------------------------
// 溯源
// ---------------------------------------------------------------------------

/** 每次调用的溯源信息：用了哪个模型、花了多少用量、多久。用量原样保留，计费换算在上层做。 */
export interface GenerationMeta {
  provider: string;
  model: string;
  requestId: string | null;
  usage: Record<string, unknown>;
  elapsedS: number;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

export interface ErrorDetails {
  provider?: string;
  code?: number | null;
  httpStatus?: number | null;
  requestId?: string | null;
  cause?: unknown;
}

/** 供应商调用失败。子类表示调用方需要区别处理的几类情况。 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly code: number | null;
  readonly httpStatus: number | null;
  readonly requestId: string | null;

  constructor(message: string, details: ErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = new.target.name;
    this.provider = details.provider ?? "";
    this.code = details.code ?? null;
    this.httpStatus = details.httpStatus ?? null;
    this.requestId = details.requestId ?? null;
  }

  /** 是否可以原样重试（请求没有被执行）。 */
  get retryable(): boolean {
    return false;
  }

  /** 带上供应商、业务码、HTTP 状态、request_id 的完整描述。 */
  describe(): string {
    const details = (
      [
        ["provider", this.provider],
        ["code", this.code],
        ["http", this.httpStatus],
        ["request_id", this.requestId],
      ] as const
    )
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`);
    return details.length ? `${this.message} (${details.join(", ")})` : this.message;
  }
}

/** 密钥无效、未授权，或账号没有该功能的权限。 */
export class AuthError extends ProviderError {}

/** 余额、额度或套餐不足。重试没有用，需要充值或换模型。 */
export class QuotaError extends ProviderError {}

/** 触发限流。请求被拒绝、没有执行，可以稍后重试。 */
export class RateLimitError extends ProviderError {
  override get retryable(): boolean {
    return true;
  }
}

/** 输入或输出被内容审核拦截。需要改输入，重试没有用。 */
export class ContentPolicyError extends ProviderError {}

/** 参数不合法。 */
export class InvalidRequestError extends ProviderError {}

/** 服务端临时故障或网络错误。只有幂等请求才适合自动重试。 */
export class TransientError extends ProviderError {
  override get retryable(): boolean {
    return true;
  }
}

/** 异步生成任务（如视频）以失败或取消结束。 */
export class GenerationFailedError extends ProviderError {}

// ---------------------------------------------------------------------------
// 文本对话
// ---------------------------------------------------------------------------

export type Role = "system" | "user" | "assistant" | "tool";

/** 纯文本，或多模态内容片段（如 {type: "image_url", ...}）。 */
export type MessageContent = string | Record<string, unknown>[];

export interface ChatMessage {
  role: Role;
  content: MessageContent;
  toolCallId?: string;
  toolCalls?: Record<string, unknown>[];
}

export const Msg = {
  system: (text: string): ChatMessage => ({ role: "system", content: text }),
  user: (content: MessageContent): ChatMessage => ({ role: "user", content }),
  assistant: (text: string): ChatMessage => ({ role: "assistant", content: text }),
};

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // 模型给出的 JSON 字符串，原样保留
}

export interface ChatResult {
  content: string;
  reasoning: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
  meta: GenerationMeta;
}

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ChatOptions {
  model?: string;
  tools?: Record<string, unknown>[];
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
}

export interface ChatModel {
  chat(messages: ChatMessage[], options?: ChatOptions): Promise<ChatResult>;
}

/**
 * 调用对话模型并把回复解析成 JSON。
 * 提示词里要明确要求"只输出 JSON"。回复不是合法 JSON 时抛错。
 */
export async function chatJson(
  llm: ChatModel,
  messages: ChatMessage[],
  options?: ChatOptions,
): Promise<{ data: unknown; result: ChatResult }> {
  const result = await llm.chat(messages, options);
  return { data: extractJson(result.content), result };
}

// ---------------------------------------------------------------------------
// 语音
// ---------------------------------------------------------------------------

export interface SpeechRequest {
  text: string;
  voiceId: string;
  model?: string;
  speed?: number; // 默认 1
  volume?: number; // 默认 1
  pitch?: number; // 默认 0
  emotion?: string | null; // 如 happy / sad / angry / calm，取值以供应商为准
  language?: string; // 语种增强，如 "Chinese"、"Japanese"
  audioFormat?: string; // 默认 mp3
  sampleRate?: number; // 默认 32000
}

export interface SpeechResult {
  audio: Uint8Array;
  audioFormat: string;
  durationMs: number | null; // 样片阶段用它回填镜头时长
  meta: GenerationMeta;
}

export interface VoiceResult {
  voiceId: string;
  previewAudio: Uint8Array | null;
  previewUrl: string | null;
  meta: GenerationMeta;
}

export interface SpeechSynthesizer {
  synthesize(req: SpeechRequest): Promise<SpeechResult>;
}

export interface CloneOptions {
  previewText?: string;
  previewModel?: string;
  promptAudio?: string; // 8 秒以内的示例音频
  promptText?: string; // 示例音频的逐字文本，以标点结尾
  noiseReduction?: boolean;
  volumeNormalization?: boolean;
  language?: string;
}

export interface VoiceCloner {
  cloneVoice(audio: string, voiceId: string, options?: CloneOptions): Promise<VoiceResult>;
}

export interface VoiceDesigner {
  designVoice(description: string, previewText: string, options?: { voiceId?: string }): Promise<VoiceResult>;
}

// ---------------------------------------------------------------------------
// 图像
// ---------------------------------------------------------------------------

export type ImageArea = "1K" | "2K" | "4K";

export interface ImageRequest {
  prompt: string;
  model?: string;
  /** 参考图（角色设定图、上一阶段锁定的画面等），用于保持一致性。 */
  references?: ImageSource[];
  n?: number; // 默认 1
  aspectRatio?: string; // 如 "9:16"
  size?: string; // 如 "1088x1920"，与 aspectRatio / area 互斥
  /** 漫画稿、样片用 1K 省钱；成片关键帧用 2K / 4K。不传默认 1K，传 null 表示交给服务端默认。 */
  area?: ImageArea | null;
  outputFormat?: string; // 默认 png
  enhancePrompt?: boolean; // 默认 true
}

export interface GeneratedImage {
  data: Uint8Array;
  size: string | null;
  revisedPrompt: string | null;
}

export interface ImageResult {
  images: GeneratedImage[];
  /** 部分失败的条目（例如单张被内容审核拦截），每项含 code / message。 */
  failures: Record<string, unknown>[];
  meta: GenerationMeta;
}

export interface ImageGenerator {
  generateImage(req: ImageRequest): Promise<ImageResult>;
}

// ---------------------------------------------------------------------------
// 视频
// ---------------------------------------------------------------------------

export type VideoStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
const VIDEO_TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export interface VideoRequest {
  prompt: string;
  model?: string;
  resolution?: string; // 默认 480P（样片低清）
  duration?: number; // 默认 5
  ratio?: string; // 文生视频必填；图生视频由首帧决定
  firstFrame?: ImageSource;
  lastFrame?: ImageSource;
  referenceImages?: ImageSource[];
  generateAudio?: boolean; // 默认 false，配音由我们自己的 TTS 负责
}

export interface VideoTask {
  taskId: string;
  status: string;
  meta: GenerationMeta;
  url: string | null;
  error: string | null;
}

export function isDone(task: VideoTask): boolean {
  return VIDEO_TERMINAL.has(task.status);
}

export interface VideoGenerator {
  submitVideo(req: VideoRequest): Promise<VideoTask>;
  getVideo(taskId: string): Promise<VideoTask>;
  /** 下载生成结果，返回保存路径。 */
  download(url: string, dest: string): Promise<string>;
}

export interface WaitOptions {
  pollInterval?: number; // 秒，默认 10
  timeout?: number; // 秒，默认 1800
  sleep?: (seconds: number) => Promise<void>;
  onUpdate?: (task: VideoTask) => void;
}

export const sleepSeconds = (seconds: number): Promise<void> => delay(seconds * 1000);

/** 轮询视频任务直到结束。成功返回带 url 的任务，失败或取消抛 GenerationFailedError。 */
export async function waitForVideo(
  gen: VideoGenerator,
  taskId: string,
  { pollInterval = 10, timeout = 1800, sleep = sleepSeconds, onUpdate }: WaitOptions = {},
): Promise<VideoTask> {
  const deadline = performance.now() + timeout * 1000;
  for (;;) {
    const task = await gen.getVideo(taskId);
    onUpdate?.(task);
    if (task.status === "succeeded") {
      if (!task.url) {
        throw new GenerationFailedError(`视频任务 ${taskId} 显示成功，但没有返回下载地址`, {
          provider: task.meta.provider,
        });
      }
      return task;
    }
    if (isDone(task)) {
      throw new GenerationFailedError(
        `视频任务 ${taskId} 状态为 ${task.status}：${task.error || "无错误信息"}`,
        { provider: task.meta.provider, requestId: task.meta.requestId },
      );
    }
    if (performance.now() >= deadline) {
      throw new Error(`视频任务 ${taskId} 超过 ${Math.round(timeout)} 秒仍未完成`);
    }
    await sleep(pollInterval);
  }
}
