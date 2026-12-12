/**
 * 调用另一台机器（云服务器、有显卡的那台）上的解析服务（tools/analyzer：python -m sc_analyzer serve）。
 * 本机只做 ffmpeg 抽帧、抽音频和后面的聚类，模型推理全部交给服务：
 *
 * - 人脸：逐帧上传图片，服务端只返回检测框、分数、清晰度和特征；人脸小图在本机按框裁，
 *   所以服务端不存任何画面。服务端推理是串行的，这边同时发几个请求，让上传和推理重叠。
 * - 声音解析、人声分离：音频按 sha256 上传（服务端已有就跳过，重跑不重传），提交任务后轮询进度，
 *   分离出的人声再下载回来。结果格式和本地解析进程完全一样。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import * as draw from "../media/draw.ts";
import { expandBox } from "./assemble.ts";
import {
  type Analyzer,
  AnalyzerError,
  type AudioRequest,
  AudioResult,
  type Devices,
  type FaceDetection,
  type FacesRequest,
  type FacesResult,
  type ProgressFn,
  SeparatedClip,
} from "./types.ts";

const RemoteFace = z.object({
  box: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  score: z.number(),
  sharpness: z.number().nullable().default(null),
  embedding: z.array(z.number()),
});

export const RemoteFacesResponse = z.object({
  size: z.tuple([z.number(), z.number()]),
  detections: z.array(RemoteFace),
  dropped: z.number().int().default(0),
  model: z.string(),
  device: z.string().default("cpu"),
  version: z.string(),
});
export type RemoteFacesResponse = z.infer<typeof RemoteFacesResponse>;

export const ServiceHealth = z.object({
  version: z.string(),
  device: z.string(),
  kinds: z.record(z.string(), z.boolean()),
  loaded: z.record(z.string(), z.object({ model: z.string(), device: z.string() })).default({}),
  // 旧版服务（只有人脸）没有下面这些
  features: z.array(z.string()).default(["faces"]),
  audio: z.boolean().default(false),
  audio_models: z.record(z.string(), z.boolean()).default({}),
  audio_device: z.string().nullable().default(null),
  jobs: z.object({ queued: z.number(), running: z.string().nullable() }).nullable().default(null),
});
export type ServiceHealth = z.infer<typeof ServiceHealth>;

export interface RemoteOptions {
  url: string;
  token?: string | null;
  /** 同时在路上的请求数。 */
  concurrency?: number;
  /** 单个请求的超时（第一次请求要加载模型，给足）。 */
  timeoutMs?: number;
  /** 网络错误、5xx 的重试次数（推理没有副作用，重试安全）。 */
  retries?: number;
  /** 声音解析、人声分离任务的轮询间隔。 */
  pollMs?: number;
  onProgress?: ProgressFn;
  onLog?: (message: string) => void;
}

const CROP_SIZE = 160;

/** 和本地解析进程一样的人脸小图：带头发的头部区域，缩到 160×160。 */
async function saveCrop(pic: draw.Picture, box: readonly number[], out: string): Promise<void> {
  const [x0, y0, x1, y1] = expandBox(box, [pic.width, pic.height], 0.25, 0.3, 0.2);
  const c = draw.canvas([CROP_SIZE, CROP_SIZE]);
  c.getContext("2d").drawImage(
    pic,
    x0,
    y0,
    Math.max(1, x1 - x0),
    Math.max(1, y1 - y0),
    0,
    0,
    CROP_SIZE,
    CROP_SIZE,
  );
  await writeFile(out, draw.toJpeg(c, 85));
}

class Retryable extends Error {}

const JobStatus = z.object({
  status: z.enum(["queued", "running", "done", "error"]),
  progress: z.object({ stage: z.string(), done: z.number(), total: z.number() }).nullable().default(null),
  logs: z.array(z.string()).default([]),
  log_count: z.number().int().default(0),
  result: z.unknown().optional(),
  error: z.string().nullable().optional(),
});

const RemoteSeparateResult = z.object({ items: z.array(SeparatedClip) });

export class RemoteAnalyzer implements Analyzer {
  readonly name: string;
  readonly url: string;
  readonly #token: string | null;
  readonly #opts: Required<Pick<RemoteOptions, "concurrency" | "timeoutMs" | "retries" | "pollMs">> &
    RemoteOptions;
  #version: string | null = null;

  constructor(opts: RemoteOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    if (!/^https?:\/\//.test(this.url)) throw new AnalyzerError(`解析服务地址要以 http:// 开头：${opts.url}`);
    this.name = `解析服务 ${this.url}`;
    this.#token = opts.token || null;
    this.#opts = { concurrency: 3, timeoutMs: 180_000, retries: 2, pollMs: 1000, ...opts };
  }

  async #fetch(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    try {
      return await fetch(`${this.url}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          ...(this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).name;
      throw new Retryable(`连不上解析服务 ${this.url}（${cause}）：确认服务端已启动、地址端口对、防火墙放行`);
    }
  }

  async #check(res: Response): Promise<void> {
    if (res.ok) return;
    const text = await res.text();
    let message = text.slice(0, 200);
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? message;
    } catch {
      // 不是 JSON
    }
    if (res.status === 401)
      throw new AnalyzerError(
        "解析服务拒绝了请求：令牌不对。.env 里的 SC_ANALYZER_SERVICE_TOKEN（只用人脸服务时是 SC_FACE_SERVICE_TOKEN）要和服务端一致",
      );
    if (res.status >= 500 && res.status !== 503)
      throw new Retryable(`解析服务出错（${res.status}）：${message}`);
    throw new AnalyzerError(`解析服务（${res.status}）：${message}`);
  }

  async #request(path: string, init: RequestInit = {}, timeoutMs = this.#opts.timeoutMs): Promise<unknown> {
    const res = await this.#fetch(path, init, timeoutMs);
    await this.#check(res);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new AnalyzerError(`解析服务返回的不是 JSON：${text.slice(0, 200)}`);
    }
  }

  async #withRetry<T>(what: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await what();
      } catch (err) {
        if (!(err instanceof Retryable)) throw err;
        if (attempt >= this.#opts.retries) throw new AnalyzerError(err.message);
        this.#opts.onLog?.(`${err.message}，${attempt + 1} 秒后重试`);
        await new Promise((ok) => setTimeout(ok, 1000 * (attempt + 1)));
      }
    }
  }

  async health(): Promise<ServiceHealth> {
    const data = await this.#withRetry(() => this.#request("/v1/health"));
    const parsed = ServiceHealth.safeParse(data);
    if (!parsed.success) throw new AnalyzerError(`解析服务的版本对不上（/v1/health 格式不同）：${this.url}`);
    return parsed.data;
  }

  async version(): Promise<string> {
    this.#version ??= (await this.health()).version;
    return this.#version;
  }

  async devices(): Promise<Devices> {
    const h = await this.health();
    return { faces: h.device, audio: h.features.includes("audio") ? (h.audio_device ?? "cpu") : null };
  }

  /** 声音解析、人声分离要用：旧版服务只有人脸，缺模型时也在这里报。 */
  async #requireAudio(model: "audio" | "separator"): Promise<void> {
    const h = await this.health();
    if (!h.features.includes("audio"))
      throw new AnalyzerError(
        `${this.url} 是旧版的人脸服务，不能做声音解析：服务端更新 tools/analyzer 后重启 python -m sc_analyzer serve`,
      );
    const ok = model === "audio" ? h.audio : h.audio_models.separator;
    if (!ok)
      throw new AnalyzerError(
        `解析服务上没有${model === "audio" ? "声音解析" : "人声分离"}的模型：在服务端运行 python -m sc_analyzer models --download audio`,
      );
  }

  /** 上传一个文件（服务端已有就跳过），返回它的 id（sha256）。 */
  async upload(path: string): Promise<string> {
    const bytes = await readFile(path);
    const id = createHash("sha256").update(bytes).digest("hex");
    const exists = await this.#withRetry(async () => {
      const res = await this.#fetch(`/v1/files/${id}`, { method: "HEAD" }, this.#opts.timeoutMs);
      if (res.status === 404) return false;
      await this.#check(res);
      return true;
    });
    if (exists) return id;
    // 慢网络上几百 MB 的音频：按 512KB/s 再加时间
    const timeout = this.#opts.timeoutMs + Math.ceil(bytes.length / 512);
    const mb = (bytes.length / (1 << 20)).toFixed(0);
    this.#opts.onLog?.(`上传 ${mb}MB 音频到解析服务…`);
    await this.#withRetry(() =>
      this.#request(
        `/v1/files/${id}`,
        { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes },
        timeout,
      ),
    );
    return id;
  }

  async #download(id: string, out: string): Promise<void> {
    await this.#withRetry(async () => {
      const res = await this.#fetch(`/v1/files/${id}`, {}, this.#opts.timeoutMs * 4);
      await this.#check(res);
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, new Uint8Array(await res.arrayBuffer()));
    });
  }

  /** 提交任务，轮询到结束；进度和日志转给 onProgress、onLog。 */
  async #job(command: "audio" | "separate", request: unknown): Promise<unknown> {
    const { id } = z.object({ id: z.string() }).parse(
      await this.#withRetry(() =>
        this.#request("/v1/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ command, request }),
        }),
      ),
    );
    let since = 0;
    let queued = false;
    for (;;) {
      const data = await this.#withRetry(() => this.#request(`/v1/jobs/${id}?since=${since}`));
      const job = JobStatus.parse(data);
      for (const m of job.logs) this.#opts.onLog?.(m);
      since = job.log_count;
      if (job.status === "queued" && !queued) {
        queued = true;
        this.#opts.onLog?.("解析服务上还有别的任务在跑，排队中…");
      }
      if (job.progress)
        this.#opts.onProgress?.(`${job.progress.stage}（远程）`, job.progress.done, job.progress.total);
      if (job.status === "done") return job.result;
      if (job.status === "error")
        throw new AnalyzerError(`解析服务 ${command} 失败：${job.error ?? "未知错误"}`);
      await new Promise((ok) => setTimeout(ok, this.#opts.pollMs));
    }
  }

  async audio(req: AudioRequest): Promise<AudioResult> {
    await this.#requireAudio("audio");
    const mix = await this.upload(req.mix);
    const vocals = req.vocals ? await this.upload(req.vocals) : null;
    const result = await this.#job("audio", {
      mix,
      vocals,
      segments: req.segments ?? null,
      language: req.language ?? null,
    });
    const parsed = AudioResult.safeParse(result);
    if (!parsed.success)
      throw new AnalyzerError(`解析服务的声音结果格式对不上：${parsed.error.message.slice(0, 300)}`);
    return parsed.data;
  }

  async separate(items: { input: string; output: string }[], _threads: number): Promise<SeparatedClip[]> {
    if (items.length === 0) return [];
    await this.#requireAudio("separator");
    const inputs: string[] = [];
    for (const [i, item] of items.entries()) {
      inputs.push(await this.upload(item.input));
      this.#opts.onProgress?.("上传音频", i + 1, items.length);
    }
    const parsed = RemoteSeparateResult.safeParse(
      await this.#job("separate", { items: inputs.map((input) => ({ input })) }),
    );
    if (!parsed.success || parsed.data.items.length !== items.length)
      throw new AnalyzerError("解析服务的人声分离结果格式对不上");
    const out: SeparatedClip[] = [];
    for (const [i, r] of parsed.data.items.entries()) {
      await this.#download(r.output, items[i]!.output);
      out.push({ ...r, output: items[i]!.output });
      this.#opts.onProgress?.("下载人声", i + 1, items.length);
    }
    return out;
  }

  /** 一帧：上传 → 检测结果。 */
  async detect(image: Uint8Array, req: Omit<FacesRequest, "frames" | "crops_dir" | "threads">) {
    const query = new URLSearchParams({
      kind: req.kind,
      min_size: String(req.min_size),
      min_score: String(req.min_score),
      min_sharpness: String(req.min_sharpness),
    });
    const data = await this.#withRetry(() =>
      this.#request(`/v1/faces?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: image,
      }),
    );
    const parsed = RemoteFacesResponse.safeParse(data);
    if (!parsed.success)
      throw new AnalyzerError(`解析服务的人脸结果格式对不上：${parsed.error.message.slice(0, 300)}`);
    return parsed.data;
  }

  async faces(req: FacesRequest): Promise<FacesResult> {
    await mkdir(req.crops_dir, { recursive: true });
    const health = await this.health();
    if (!health.kinds[req.kind]) {
      throw new AnalyzerError(
        `解析服务上没有 ${req.kind} 的人脸模型：在服务端运行 python -m sc_analyzer models --download ${req.kind}`,
      );
    }
    const perFrame: FaceDetection[][] = new Array(req.frames.length);
    let dropped = 0;
    let model = "";
    let device = "";
    let next = 0;
    let done = 0;
    let failed: unknown = null;
    const worker = async () => {
      while (failed === null && next < req.frames.length) {
        const i = next++;
        const frame = req.frames[i]!;
        try {
          const bytes = await readFile(frame.path);
          const res = await this.detect(bytes, req);
          dropped += res.dropped;
          model = res.model;
          device = res.device;
          const pic = res.detections.length ? draw.decode(bytes) : null;
          perFrame[i] = [];
          for (const [j, d] of res.detections.entries()) {
            const crop = join(req.crops_dir, `${frame.id}-${j}.jpg`);
            await saveCrop(pic!, d.box, crop);
            perFrame[i].push({ frame: frame.id, ...d, size: res.size, crop });
          }
        } catch (err) {
          failed ??= err;
          return;
        }
        this.#opts.onProgress?.("人脸检测（远程）", ++done, req.frames.length);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.#opts.concurrency) }, worker));
    if (failed !== null) throw failed;
    if (device) this.#opts.onLog?.(`解析服务的人脸模型用的是 ${device}`);
    return { detections: perFrame.flat(), dropped, model };
  }
}

/** 人脸、声音、人声分离都交给服务：环境变量 SC_ANALYZER_SERVICE（地址）、SC_ANALYZER_SERVICE_TOKEN（令牌）。没设地址返回 null。 */
export function analyzerServiceFromEnv(
  url: string | undefined = process.env.SC_ANALYZER_SERVICE,
  opts: Omit<RemoteOptions, "url"> = {},
): RemoteAnalyzer | null {
  if (!url) return null;
  return new RemoteAnalyzer({ url, token: process.env.SC_ANALYZER_SERVICE_TOKEN ?? null, ...opts });
}

/** 只把人脸交给服务（旧配置）：环境变量 SC_FACE_SERVICE、SC_FACE_SERVICE_TOKEN。没设地址返回 null。 */
export function faceServiceFromEnv(
  url: string | undefined = process.env.SC_FACE_SERVICE,
  opts: Omit<RemoteOptions, "url"> = {},
): RemoteAnalyzer | null {
  if (!url) return null;
  const token = process.env.SC_FACE_SERVICE_TOKEN ?? process.env.SC_ANALYZER_SERVICE_TOKEN ?? null;
  return new RemoteAnalyzer({ url, token, ...opts });
}
