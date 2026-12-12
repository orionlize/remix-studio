/**
 * 离线模拟供应商。
 *
 * 实现和 MiniMax 相同的能力接口，流水线代码不需要知道自己在用模拟数据：
 * - 对话：按系统提示词里的"任务代号"返回预先写好的 JSON；
 * - 语音：按台词字数生成一段提示音，时长和真实配音同一量级；
 * - 图像：按提示词里的场景、景别画占位图，参考图里的角色剪影会贴进画面；
 * - 视频：把首帧做成推拉摇移的小视频。
 */

import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Canvas } from "@napi-rs/canvas";
import * as draw from "../../media/draw.ts";
import * as ffmpeg from "../../media/ffmpeg.ts";
import type {
  ChatMessage,
  ChatModel,
  ChatOptions,
  ChatResult,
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
import { InvalidRequestError } from "../base.ts";

const PROVIDER = "mock";
const TASK_RE = /任务代号：(\w+)/;
const LONG_SIDE: Record<string, number> = { "1K": 1024, "2K": 1920, "4K": 2560 };
const VIDEO_SIZE: Record<string, draw.Size> = { "480P": [480, 854], "768P": [720, 1280], "2K": [1080, 1920] };

function ratioOf(aspect: string | undefined): number {
  if (!aspect?.includes(":")) return 9 / 16;
  const [w, h] = aspect.split(":").map(Number);
  return w! / h!;
}

const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

interface MockJob {
  path: string;
  polls: number;
  model: string;
  req: VideoRequest;
}

export class MockProvider
  implements ChatModel, SpeechSynthesizer, VoiceCloner, VoiceDesigner, ImageGenerator, VideoGenerator
{
  readonly name = PROVIDER;
  readonly workdir: string;
  readonly chatReplies: Record<string, unknown>;
  #ids = 0;
  #videos = new Map<string, MockJob>();

  constructor(workdir: string, chatReplies: Record<string, unknown>) {
    this.workdir = resolve(workdir);
    this.chatReplies = chatReplies;
  }

  #nextId(): string {
    this.#ids += 1;
    return String(this.#ids).padStart(4, "0");
  }

  #meta(model: string, started: number, usage: Record<string, unknown>): GenerationMeta {
    return {
      provider: PROVIDER,
      model,
      requestId: `mock-${this.#nextId()}`,
      usage,
      elapsedS: Math.round(performance.now() - started) / 1000,
    };
  }

  // ------------------------------------------------------------------ 对话

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const started = performance.now();
    const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    const task = TASK_RE.exec(prompt)?.[1];
    if (!task || !(task in this.chatReplies)) {
      throw new InvalidRequestError("模拟对话没有对应的预设回复（提示词里需要'任务代号：xxx'）", {
        provider: PROVIDER,
      });
    }
    const reply = this.chatReplies[task];
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    // 中文大约 1.6 字一个 token
    const usage = {
      prompt_tokens: Math.ceil([...prompt].length / 1.6),
      completion_tokens: Math.ceil([...content].length / 1.6),
    };
    return {
      content,
      reasoning: `（模拟）按任务 ${task} 返回预设结果`,
      toolCalls: [],
      finishReason: "stop",
      meta: this.#meta(options.model ?? "mock-llm", started, usage),
    };
  }

  // ------------------------------------------------------------------ 语音

  static freq(voiceId: string): number {
    return 170 + Number(BigInt(`0x${sha1(voiceId)}`) % 160n);
  }

  async #tone(text: string, voiceId: string): Promise<{ audio: Buffer; durationMs: number }> {
    const chars = [...text.replace(/[\s，。！？、…—,.!?]/g, "")].length;
    const duration = Math.min(8, Math.max(0.8, 0.2 * chars + 0.3));
    await mkdir(this.workdir, { recursive: true });
    const tmp = await mkdtemp(join(this.workdir, "tone-"));
    try {
      const out = join(tmp, "tone.wav");
      await ffmpeg.tone(out, duration, MockProvider.freq(voiceId));
      return { audio: await readFile(out), durationMs: Math.trunc(duration * 1000) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async synthesize(req: SpeechRequest): Promise<SpeechResult> {
    const started = performance.now();
    const { audio, durationMs } = await this.#tone(req.text, req.voiceId);
    return {
      audio,
      audioFormat: "wav",
      durationMs,
      meta: this.#meta(req.model ?? "mock-tts", started, {
        usage_characters: [...req.text].length,
        audio_length: durationMs,
      }),
    };
  }

  async designVoice(description: string, previewText: string, options: { voiceId?: string } = {}) {
    const started = performance.now();
    const voiceId = options.voiceId ?? `mock_${sha1(description).slice(0, 10)}`;
    const { audio } = await this.#tone(previewText, voiceId);
    return {
      voiceId,
      previewAudio: audio,
      previewUrl: null,
      meta: this.#meta("mock-voice-design", started, { usage_characters: [...previewText].length }),
    } satisfies VoiceResult;
  }

  async cloneVoice(_audio: string, voiceId: string): Promise<VoiceResult> {
    const started = performance.now();
    return {
      voiceId,
      previewAudio: null,
      previewUrl: null,
      meta: this.#meta("mock-voice-clone", started, {}),
    };
  }

  // ------------------------------------------------------------------ 图像

  static async load(src: ImageSource): Promise<draw.Picture | null> {
    if (typeof src !== "string") return draw.decode(src);
    if (src.startsWith("data:")) return draw.decode(Buffer.from(src.slice(src.indexOf(",") + 1), "base64"));
    if (/^(https?|mm_file):\/\//.test(src)) return null;
    return draw.loadPicture(src);
  }

  #size(req: ImageRequest): draw.Size {
    if (req.size) {
      const [w, h] = req.size.toLowerCase().split("x").map(Number);
      return [w!, h!];
    }
    const ratio = ratioOf(req.aspectRatio);
    const longSide = LONG_SIDE[req.area ?? "1K"] ?? 1024;
    return ratio <= 1 ? [even(longSide * ratio), longSide] : [longSide, even(longSide / ratio)];
  }

  async generateImage(req: ImageRequest): Promise<ImageResult> {
    const started = performance.now();
    const size = this.#size(req);
    const area = req.area === undefined ? "1K" : req.area;
    const loaded = await Promise.all((req.references ?? []).map((r) => MockProvider.load(r)));
    const refs = loaded.filter((x): x is draw.Picture => x !== null);
    const label = `MOCK · ${area ?? req.size} · 参考图 ${refs.length}`;

    let images: Canvas[];
    if (req.prompt.includes("设定图") && refs[0]) {
      // 角色设定图：从原片代表帧中心取角色色，画成白底剪影
      const ref = refs[0];
      const color = draw.pixelAt(ref, ref.width / 2, ref.height / 2);
      const name = /角色：([^，,（(\s]+)/.exec(req.prompt)?.[1] ?? "";
      images = [draw.figure(color, name, size)];
    } else {
      // 角色设定图（3:4）当作人物参考贴进画面；和输出同画幅的参考图是上一阶段的构图，
      // 占位画面本身由场景和景别决定，同样的输入会得到同样的构图
      const outRatio = size[0] / size[1];
      const figures = refs.filter((r) => Math.abs(r.width / r.height - outRatio) > 0.05);
      images = Array.from({ length: req.n ?? 1 }, () =>
        draw.placeholderArt(size, req.prompt, figures, label),
      );
    }
    return {
      images: images.map((img) => ({
        data: draw.toPng(img),
        size: `${size[0]}x${size[1]}`,
        revisedPrompt: null,
      })),
      failures: [],
      meta: this.#meta(req.model ?? "mock-image", started, { generated_images: images.length, area }),
    };
  }

  // ------------------------------------------------------------------ 视频

  async submitVideo(req: VideoRequest): Promise<VideoTask> {
    const started = performance.now();
    if (req.firstFrame === undefined) {
      throw new InvalidRequestError("模拟视频只支持图生视频（需要首帧）", { provider: PROVIDER });
    }
    const first = await MockProvider.load(req.firstFrame);
    if (!first) throw new InvalidRequestError("模拟视频不支持远程首帧", { provider: PROVIDER });
    const taskId = `mockvid-${this.#nextId()}`;
    await mkdir(this.workdir, { recursive: true });
    const frame = join(this.workdir, `${taskId}.png`);
    const fc = draw.canvas([first.width, first.height]);
    fc.getContext("2d").drawImage(first, 0, 0);
    await draw.savePng(fc, frame);

    const out = join(this.workdir, `${taskId}.mp4`);
    const p = req.prompt;
    const move: ffmpeg.Move = p.includes("[Push in]")
      ? "push"
      : p.includes("[Pull out]")
        ? "pull"
        : /\[(Pan|Truck|Tracking)/.test(p)
          ? "pan"
          : "static";
    await ffmpeg.kenBurns(frame, out, {
      durationS: req.duration ?? 5,
      size: VIDEO_SIZE[req.resolution ?? "480P"] ?? [720, 1280],
      fps: 24,
      move,
    });
    const model = req.model ?? "mock-video";
    this.#videos.set(taskId, { path: out, polls: 0, model, req });
    return { taskId, status: "queued", url: null, error: null, meta: this.#meta(model, started, {}) };
  }

  async getVideo(taskId: string): Promise<VideoTask> {
    const started = performance.now();
    const job = this.#videos.get(taskId);
    if (!job) throw new InvalidRequestError(`没有这个任务：${taskId}`, { provider: PROVIDER });
    job.polls += 1;
    if (job.polls < 2) {
      // 第一次查询返回 running，模拟异步任务
      return { taskId, status: "running", url: null, error: null, meta: this.#meta(job.model, started, {}) };
    }
    return {
      taskId,
      status: "succeeded",
      url: pathToFileURL(job.path).href,
      error: null,
      meta: this.#meta(job.model, started, {
        output_seconds: job.req.duration ?? 5,
        resolution: job.req.resolution ?? "480P",
      }),
    };
  }

  async download(url: string, dest: string): Promise<string> {
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(fileURLToPath(url), dest);
    return dest;
  }
}
