/**
 * MiniMax 供应商：对话、语音合成、音色克隆与设计、图像、视频。
 *
 * 能力与流水线环节的对应关系：
 * - 对话（MiniMax-M4 等）：原作剧情梳理、编剧、分镜脚本、OOC 检查
 * - 语音合成（speech-2.8 等）：样片和成片的配音
 * - 音色克隆 / 音色设计：角色音色资产
 * - 图像（H3-Image，支持最多 16 张参考图）：设定图、漫画格、关键帧
 * - 视频（H3，480P 到 2K，支持首尾帧和最多 9 张参考图）：样片试拍、成片
 *
 * 接口说明见 https://platform.minimax.io/docs
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type {
  ChatMessage,
  ChatModel,
  ChatOptions,
  ChatResult,
  CloneOptions,
  GeneratedImage,
  GenerationMeta,
  ImageGenerator,
  ImageRequest,
  ImageResult,
  ImageSource,
  SpeechRequest,
  SpeechResult,
  SpeechSynthesizer,
  VideoGenerator,
  VideoRequest,
  VideoTask,
  VoiceCloner,
  VoiceDesigner,
  VoiceResult,
} from "../base.ts";
import { ProviderError } from "../base.ts";
import { guessMime, isRemoteRef, readImage, toDataUri } from "../media.ts";
import { splitThink } from "../text.ts";
import { type ClientOptions, type Json, MiniMaxClient, PROVIDER } from "./client.ts";
import { MiniMaxConfig } from "./config.ts";

// 本地图片不超过这个大小时直接内联成 data URI，更大的先上传再引用
const INLINE_IMAGE_LIMIT = 8 * 1024 * 1024;
// H3 图像接口服务端最多等 600 秒
const IMAGE_TIMEOUT_S = 660;
// 高推理强度下长回复可能要几分钟
const CHAT_TIMEOUT_S = 600;

const VOICE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{6,254}[A-Za-z0-9]$/;

export type FilePurpose =
  | "voice_clone"
  | "prompt_audio"
  | "t2a_async_input"
  | "video_understanding"
  | "video_generation_input"
  | "image_generation_input";
export type VoiceType = "system" | "voice_cloning" | "voice_generation" | "all";

/** 音色 ID 规则：8–256 位，英文字母开头，只含字母、数字、- 和 _，不能以 - 或 _ 结尾。 */
export function validateVoiceId(voiceId: string): void {
  if (!VOICE_ID_RE.test(voiceId)) {
    throw new Error(
      `音色 ID ${JSON.stringify(voiceId)} 不合法：需 8–256 位、英文字母开头、只含字母数字和 - _、且不能以 - 或 _ 结尾`,
    );
  }
}

const obj = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (v === undefined || v === null || v === "" ? null : String(v));

export class MiniMaxProvider
  implements ChatModel, SpeechSynthesizer, VoiceCloner, VoiceDesigner, ImageGenerator, VideoGenerator
{
  readonly name = PROVIDER;
  readonly config: MiniMaxConfig;
  readonly client: MiniMaxClient;

  constructor(config: MiniMaxConfig, options: ClientOptions = {}) {
    this.config = config;
    this.client = new MiniMaxClient(config, options);
  }

  static fromEnv(): MiniMaxProvider {
    return new MiniMaxProvider(MiniMaxConfig.fromEnv());
  }

  #meta(model: string, body: Json, started: number, usage?: Record<string, unknown>): GenerationMeta {
    return {
      provider: PROVIDER,
      model,
      requestId: str(body.request_id || body.trace_id || body.id),
      usage: usage ?? obj(body.usage),
      elapsedS: Math.round(performance.now() - started) / 1000,
    };
  }

  // ------------------------------------------------------------------ 文件

  /** 上传文件，返回 file_id。 */
  async uploadFile(src: string | Uint8Array, purpose: FilePurpose, filename?: string): Promise<number> {
    let data: Uint8Array;
    let name: string;
    if (typeof src === "string") {
      data = await readFile(src);
      name = filename ?? basename(src);
    } else {
      data = src;
      name = filename ?? "upload.bin";
    }
    const form = new FormData();
    form.set("purpose", purpose);
    form.set("file", new Blob([data as Uint8Array<ArrayBuffer>], { type: guessMime(name) }), name);
    const body = await this.client.request("POST", "/v1/files/upload", { form });
    return Number(obj(body.file).file_id);
  }

  /** 把图片输入转成接口接受的引用：URL / data URI 原样使用，本地小图内联，大图先上传。 */
  async #imageRef(src: ImageSource, purpose: FilePurpose): Promise<string> {
    if (isRemoteRef(src)) return src;
    const { data, mime, name } = await readImage(src);
    if (data.byteLength <= INLINE_IMAGE_LIMIT) return toDataUri(data, mime);
    const fileId = await this.uploadFile(data, purpose, name);
    return `mm_file://${fileId}`;
  }

  download(url: string, dest: string): Promise<string> {
    return this.client.download(url, dest);
  }

  // ------------------------------------------------------------------ 对话

  /**
   * OpenAI 兼容接口。M4 / M3.1-Flash 总会思考，思考内容放在 reasoning 里。
   *
   * reasoningEffort 可选 low / medium / high / xhigh / max，服务端默认 max。
   * 批量的抽取类任务建议传 low 或 medium，省时间也省钱。
   * temperature 在这些模型上固定为 1，所以这里不提供。
   */
  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const model = options.model ?? this.config.chatModel;
    const payload: Json = {
      model,
      messages: messages.map(messageDict),
      reasoning_split: true,
    };
    if (options.tools?.length) payload.tools = options.tools;
    if (options.maxTokens) payload.max_completion_tokens = options.maxTokens;
    if (options.reasoningEffort) payload.reasoning_effort = options.reasoningEffort;

    const started = performance.now();
    const body = await this.client.request("POST", "/v1/chat/completions", {
      json: payload,
      timeoutS: CHAT_TIMEOUT_S,
    });
    const choice = list(body.choices)[0];
    if (choice === undefined) throw new ProviderError("对话接口没有返回 choices", { provider: PROVIDER });
    const message = obj(obj(choice).message);
    let content = String(message.content ?? "");
    let reasoning = str(message.reasoning_content);
    if (message.reasoning_content === undefined || message.reasoning_content === null) {
      [content, reasoning] = splitThink(content);
    }
    const toolCalls = list(message.tool_calls).map((raw) => {
      const tc = obj(raw);
      const fn = obj(tc.function);
      return { id: String(tc.id ?? ""), name: String(fn.name ?? ""), arguments: String(fn.arguments ?? "") };
    });
    return {
      content,
      reasoning,
      toolCalls,
      finishReason: str(obj(choice).finish_reason),
      meta: this.#meta(model, body, started),
    };
  }

  // ------------------------------------------------------------------ 语音

  /** 同步语音合成，单次文本不超过 10000 字。 */
  async synthesize(req: SpeechRequest): Promise<SpeechResult> {
    const model = req.model ?? this.config.speechModel;
    const audioFormat = req.audioFormat ?? "mp3";
    const voiceSetting: Json = {
      voice_id: req.voiceId,
      speed: req.speed ?? 1,
      vol: req.volume ?? 1,
      pitch: req.pitch ?? 0,
    };
    if (req.emotion) voiceSetting.emotion = req.emotion;
    const payload: Json = {
      model,
      text: req.text,
      stream: false,
      output_format: "hex",
      voice_setting: voiceSetting,
      audio_setting: { format: audioFormat, sample_rate: req.sampleRate ?? 32000, channel: 1 },
    };
    if (req.language) payload.language_boost = req.language;

    const started = performance.now();
    const body = await this.client.request("POST", "/v1/t2a_v2", { json: payload });
    const audioHex = obj(body.data).audio;
    if (!audioHex) throw new ProviderError("语音合成没有返回音频", { provider: PROVIDER });
    const extra = obj(body.extra_info);
    return {
      audio: Buffer.from(String(audioHex), "hex"),
      audioFormat: str(extra.audio_format) ?? audioFormat,
      durationMs: typeof extra.audio_length === "number" ? extra.audio_length : null,
      meta: this.#meta(model, body, started, extra),
    };
  }

  /**
   * 克隆音色。
   *
   * audio：10 秒到 5 分钟的 mp3 / m4a / wav，不超过 20MB。
   * promptAudio + promptText：可选的 8 秒以内示例音频及其逐字文本（以标点结尾），用来提升相似度。
   * 原作素材多半带背景音乐，所以降噪和音量归一默认打开。
   *
   * 注意：克隆的音色 7 天内没被使用就会被服务端删除，
   * 参考音频必须保存在资产库里，需要时重新克隆。
   */
  async cloneVoice(audio: string, voiceId: string, options: CloneOptions = {}): Promise<VoiceResult> {
    validateVoiceId(voiceId);
    if (options.promptAudio && !options.promptText) {
      throw new Error("提供 promptAudio 时必须同时提供 promptText（与音频逐字一致，以标点结尾）");
    }
    const payload: Json = {
      file_id: await this.uploadFile(audio, "voice_clone"),
      voice_id: voiceId,
      need_noise_reduction: options.noiseReduction ?? true,
      need_volume_normalization: options.volumeNormalization ?? true,
    };
    if (options.promptAudio) {
      payload.clone_prompt = {
        prompt_audio: await this.uploadFile(options.promptAudio, "prompt_audio"),
        prompt_text: options.promptText,
      };
    }
    const model = options.previewModel ?? this.config.speechModel;
    if (options.previewText) {
      payload.text = options.previewText;
      payload.model = model;
    }
    if (options.language) payload.language_boost = options.language;

    const started = performance.now();
    const body = await this.client.request("POST", "/v1/voice_clone", { json: payload });
    return {
      voiceId,
      previewAudio: null,
      previewUrl: str(body.demo_audio),
      meta: this.#meta(model, body, started, obj(body.extra_info)),
    };
  }

  /** 用文字描述生成新音色（不依赖任何真人录音），返回 voiceId 和试听音频。 */
  async designVoice(
    description: string,
    previewText: string,
    options: { voiceId?: string } = {},
  ): Promise<VoiceResult> {
    const payload: Json = { prompt: description, preview_text: previewText };
    if (options.voiceId) {
      validateVoiceId(options.voiceId);
      payload.voice_id = options.voiceId;
    }
    const started = performance.now();
    const body = await this.client.request("POST", "/v1/voice_design", { json: payload });
    if (!body.voice_id) throw new ProviderError("音色设计没有返回 voice_id", { provider: PROVIDER });
    const trial = str(body.trial_audio);
    return {
      voiceId: String(body.voice_id),
      previewAudio: trial ? Buffer.from(trial, "hex") : null,
      previewUrl: null,
      meta: this.#meta("voice_design", body, started),
    };
  }

  /** 列出音色。克隆和设计的音色要成功合成过一次才会出现在列表里。 */
  async listVoices(voiceType: VoiceType = "all"): Promise<Record<"system" | "cloned" | "designed", Json[]>> {
    const body = await this.client.request("POST", "/v1/get_voice", { json: { voice_type: voiceType } });
    return {
      system: list(body.system_voice).map(obj),
      cloned: list(body.voice_cloning).map(obj),
      designed: list(body.voice_generation).map(obj),
    };
  }

  /** 删除音色。删除后这个 voiceId 不能再用。 */
  async deleteVoice(voiceId: string, voiceType: "voice_cloning" | "voice_generation"): Promise<void> {
    await this.client.request("POST", "/v1/delete_voice", {
      json: { voice_type: voiceType, voice_id: voiceId },
    });
  }

  // ------------------------------------------------------------------ 图像

  /**
   * 有参考图时走编辑接口（最多 16 张），否则走文生图。
   * 生成接口不是幂等的，失败不会自动重试（重试会重复计费）。
   */
  async generateImage(req: ImageRequest): Promise<ImageResult> {
    const model = req.model ?? this.config.imageModel;
    const area = req.area === undefined ? "1K" : req.area;
    const payload: Json = {
      model,
      prompt: req.prompt,
      n: req.n ?? 1,
      output_format: req.outputFormat ?? "png",
      response_format: "b64_json",
    };
    if (req.size) {
      if (req.aspectRatio) throw new Error("size 与 aspectRatio 不能同时指定");
      payload.size = req.size;
    } else {
      if (req.aspectRatio) payload.aspect_ratio = req.aspectRatio;
      if (area) payload.area = area;
    }

    let path: string;
    const refs = req.references ?? [];
    if (refs.length) {
      if (refs.length > 16) throw new Error("参考图最多 16 张");
      const images = [];
      for (const ref of refs) images.push({ image_url: await this.#imageRef(ref, "image_generation_input") });
      payload.images = images;
      path = "/v1/images/edits"; // 编辑接口总会做提示词增强
    } else {
      if (req.enhancePrompt === false) {
        if (!req.size && !req.aspectRatio) throw new Error("关闭提示词增强时必须指定 size 或 aspectRatio");
        payload.disable_prompt_enhanced = true;
      }
      path = "/v1/images/generations";
    }

    const started = performance.now();
    const body = await this.client.request("POST", path, { json: payload, timeoutS: IMAGE_TIMEOUT_S });
    const images: GeneratedImage[] = [];
    const failures: Record<string, unknown>[] = [];
    for (const raw of list(body.data)) {
      const item = obj(raw);
      if (item.error) {
        failures.push(obj(item.error));
        continue;
      }
      let data: Uint8Array;
      if (item.b64_json) data = Buffer.from(String(item.b64_json), "base64");
      else if (item.url) data = await this.client.fetchBytes(String(item.url));
      else {
        failures.push({ message: "返回条目既没有图片数据也没有地址" });
        continue;
      }
      images.push({ data, size: str(item.size), revisedPrompt: str(item.revised_prompt) });
    }
    return { images, failures, meta: this.#meta(model, body, started) };
  }

  // ------------------------------------------------------------------ 视频

  /**
   * 提交视频任务（异步），用 getVideo 或 waitForVideo 取结果。
   *
   * 三种模式：
   * - 文生视频：只有 prompt，必须指定 ratio；
   * - 图生视频：firstFrame / lastFrame，画幅跟随首帧；
   * - 参考生视频：referenceImages（最多 9 张），可指定 ratio。
   * 图生视频与参考生视频不能混用。
   * 分辨率：MiniMax-H3 支持 480P / 768P / 2K，其他 H3 型号以文档为准。
   */
  async submitVideo(req: VideoRequest): Promise<VideoTask> {
    const model = req.model ?? this.config.videoModel;
    const refs = req.referenceImages ?? [];
    const hasFrames = req.firstFrame !== undefined || req.lastFrame !== undefined;
    if (hasFrames && refs.length) throw new Error("首尾帧（图生视频）与参考图（参考生视频）不能混用");
    if (refs.length > 9) throw new Error("参考图最多 9 张");
    if (!hasFrames && !refs.length && (!req.ratio || req.ratio === "adaptive")) {
      throw new Error("文生视频必须指定画幅 ratio，例如 9:16");
    }

    const content: Json[] = [{ type: "text", text: req.prompt }];
    if (req.firstFrame !== undefined) content.push(await this.#videoImage(req.firstFrame, "first_frame"));
    if (req.lastFrame !== undefined) content.push(await this.#videoImage(req.lastFrame, "last_frame"));
    for (const ref of refs) content.push(await this.#videoImage(ref, "reference_image"));

    const payload: Json = {
      model,
      content,
      resolution: req.resolution ?? "480P",
      duration: req.duration ?? 5,
      generate_audio: req.generateAudio ?? false,
    };
    if (req.ratio && !hasFrames) payload.ratio = req.ratio;

    const started = performance.now();
    const body = await this.client.request("POST", "/v2/video_generation", { json: payload });
    const taskId = body.task_id || obj(body.task).id;
    if (!taskId) throw new ProviderError("视频接口没有返回 task_id", { provider: PROVIDER });
    return {
      taskId: String(taskId),
      status: "queued",
      url: null,
      error: null,
      meta: this.#meta(model, body, started),
    };
  }

  async #videoImage(src: ImageSource, role: string): Promise<Json> {
    const url = await this.#imageRef(src, "video_generation_input");
    return { type: "image_url", image_url: { url }, role };
  }

  /** 查询视频任务（只能查最近 7 天的任务）。 */
  async getVideo(taskId: string): Promise<VideoTask> {
    const started = performance.now();
    const body = await this.client.request("GET", `/v2/query/video_generation/${encodeURIComponent(taskId)}`);
    const task = typeof body.task === "object" && body.task !== null ? obj(body.task) : body;
    let error = task.error;
    if (typeof error === "object" && error !== null) {
      const e = obj(error);
      error = [e.code, e.message].filter(Boolean).join(" ");
    }
    return {
      taskId: String(task.id || taskId),
      status: String(task.status || "queued"),
      url: contentUrl(task.content),
      error: str(error),
      meta: this.#meta(String(task.model || this.config.videoModel), body, started, obj(task.usage)),
    };
  }
}

function messageDict(m: ChatMessage): Json {
  const d: Json = { role: m.role, content: m.content };
  if (m.toolCallId) d.tool_call_id = m.toolCallId;
  if (m.toolCalls?.length) d.tool_calls = m.toolCalls;
  return d;
}

function contentUrl(content: unknown): string | null {
  if (Array.isArray(content)) {
    for (const item of content) {
      const url = str(obj(item).url);
      if (url) return url;
    }
    return null;
  }
  return str(obj(content).url);
}
