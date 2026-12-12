/**
 * 调用另一台机器上的人脸服务（tools/analyzer：python -m sc_analyzer serve）。
 *
 * 逐帧上传图片，服务端只返回检测框、分数、清晰度和特征；人脸小图在本机按框裁，
 * 所以服务端不存任何画面，网络上也只多传一份原帧。
 * 服务端推理是串行的，这边同时发几个请求，让上传和推理重叠。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import * as draw from "../media/draw.ts";
import { expandBox } from "./assemble.ts";
import {
  AnalyzerError,
  type FaceAnalyzer,
  type FaceDetection,
  type FacesRequest,
  type FacesResult,
  type ProgressFn,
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

export class RemoteFaceAnalyzer implements FaceAnalyzer {
  readonly name: string;
  readonly url: string;
  readonly #token: string | null;
  readonly #opts: Required<Pick<RemoteOptions, "concurrency" | "timeoutMs" | "retries">> & RemoteOptions;
  #version: string | null = null;

  constructor(opts: RemoteOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    if (!/^https?:\/\//.test(this.url)) throw new AnalyzerError(`人脸服务地址要以 http:// 开头：${opts.url}`);
    this.name = `人脸服务 ${this.url}`;
    this.#token = opts.token || null;
    this.#opts = { concurrency: 3, timeoutMs: 180_000, retries: 2, ...opts };
  }

  async #request(path: string, init: RequestInit = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.url}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          ...(this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
        },
        signal: AbortSignal.timeout(this.#opts.timeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).name;
      throw new Retryable(`连不上人脸服务 ${this.url}（${cause}）：确认服务端已启动、地址端口对、防火墙放行`);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    const message = (data as { error?: string } | null)?.error ?? text.slice(0, 200);
    if (res.status === 401)
      throw new AnalyzerError(`人脸服务拒绝了请求：令牌不对。.env 里的 SC_FACE_SERVICE_TOKEN 要和服务端一致`);
    if (res.status >= 500 && res.status !== 503)
      throw new Retryable(`人脸服务出错（${res.status}）：${message}`);
    if (!res.ok) throw new AnalyzerError(`人脸服务（${res.status}）：${message}`);
    if (data === null) throw new AnalyzerError(`人脸服务返回的不是 JSON：${text.slice(0, 200)}`);
    return data;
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
    if (!parsed.success) throw new AnalyzerError(`人脸服务的版本对不上（/v1/health 格式不同）：${this.url}`);
    return parsed.data;
  }

  async version(): Promise<string> {
    this.#version ??= (await this.health()).version;
    return this.#version;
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
      throw new AnalyzerError(`人脸服务的返回格式对不上：${parsed.error.message.slice(0, 300)}`);
    return parsed.data;
  }

  async faces(req: FacesRequest): Promise<FacesResult> {
    await mkdir(req.crops_dir, { recursive: true });
    const health = await this.health();
    if (!health.kinds[req.kind]) {
      throw new AnalyzerError(
        `人脸服务上没有 ${req.kind} 的模型：在服务端运行 python -m sc_analyzer models --download ${req.kind}`,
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
    if (device) this.#opts.onLog?.(`人脸服务用的是 ${device}`);
    return { detections: perFrame.flat(), dropped, model };
  }
}

/** 环境变量 SC_FACE_SERVICE（地址）、SC_FACE_SERVICE_TOKEN（令牌）。没设地址返回 null。 */
export function faceServiceFromEnv(
  url: string | undefined = process.env.SC_FACE_SERVICE,
  opts: Omit<RemoteOptions, "url"> = {},
): RemoteFaceAnalyzer | null {
  if (!url) return null;
  return new RemoteFaceAnalyzer({ url, token: process.env.SC_FACE_SERVICE_TOKEN ?? null, ...opts });
}
