/**
 * MiniMax 开放平台的 HTTP 客户端：鉴权、错误映射、限流重试、结果下载。
 *
 * MiniMax 的错误有两种形态，这里统一映射成 base.ts 里的错误类型：
 * - 大多数接口：HTTP 200，错误放在 body 的 base_resp.status_code / status_msg；
 * - H3 图像、视频接口：用 HTTP 状态码表示错误，body 为
 *   {"type": "error", "error": {"message": "... (1026)"}, "request_id": ...}，
 *   业务码在 message 末尾的括号里。
 */

import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  AuthError,
  ContentPolicyError,
  type ErrorDetails,
  InvalidRequestError,
  ProviderError,
  QuotaError,
  RateLimitError,
  sleepSeconds,
  TransientError,
} from "../base.ts";
import type { MiniMaxConfig } from "./config.ts";

export const PROVIDER = "minimax";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (seconds: number) => Promise<void>;
export type Json = Record<string, unknown>;

type ErrorClass = new (message: string, details?: ErrorDetails) => ProviderError;

// 业务码 → 错误类型（见官方错误码表）
const CODE_ERRORS = new Map<number, ErrorClass>();
for (const [cls, codes] of [
  [RateLimitError, [1002, 1039, 1041, 1045, 2045, 2046, 2047]],
  [QuotaError, [1008, 2052, 2053, 2056, 2061, 2062, 2067, 2068]],
  [AuthError, [1004, 2038, 2049, 2057]],
  [ContentPolicyError, [1026, 1027, 1040, 1046]],
  [TransientError, [1000, 1001, 1024, 1033, 2064, 2066, 2160]],
] as const) {
  for (const code of codes) CODE_ERRORS.set(code, cls);
}

const HTTP_ERRORS: Record<number, ErrorClass> = {
  400: InvalidRequestError,
  401: AuthError,
  402: QuotaError,
  403: AuthError,
  404: InvalidRequestError,
  413: InvalidRequestError,
  422: InvalidRequestError,
  429: RateLimitError,
};

const TRAILING_CODE = /\((\d{4,5})\)\s*$/;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export function errorFromResponse(status: number, body: unknown, text: string): ProviderError {
  let code: number | null = null;
  let message = text.trim().slice(0, 500) || `HTTP ${status}`;
  let requestId: string | null = null;
  if (isObject(body)) {
    const rid = body.request_id || body.trace_id || body.id;
    requestId = rid ? String(rid) : null;
    const err = body.error;
    if (isObject(err) && err.message) {
      message = String(err.message);
      const match = TRAILING_CODE.exec(message);
      if (match) code = Number(match[1]);
    }
    const base = body.base_resp;
    if (isObject(base) && base.status_code) {
      code = Number(base.status_code);
      message = String(base.status_msg || message);
    }
  }
  const cls =
    (code !== null ? CODE_ERRORS.get(code) : undefined) ??
    HTTP_ERRORS[status] ??
    (status >= 500 ? TransientError : InvalidRequestError);
  return new cls(message, { provider: PROVIDER, code, httpStatus: status, requestId });
}

export interface RequestOptions {
  json?: unknown;
  form?: FormData;
  timeoutS?: number;
}

export interface ClientOptions {
  fetch?: FetchLike;
  sleep?: Sleep;
}

export class MiniMaxClient {
  readonly config: MiniMaxConfig;
  readonly #fetch: FetchLike;
  readonly #sleep: Sleep;

  constructor(config: MiniMaxConfig, { fetch: fetchImpl, sleep }: ClientOptions = {}) {
    this.config = config;
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
    this.#sleep = sleep ?? sleepSeconds;
  }

  /**
   * 发请求，返回解析后的 JSON body；失败时抛 ProviderError 的子类。
   *
   * 重试策略：
   * - 限流（请求被拒绝、没有执行）和服务过载（HTTP 529）：所有请求都重试；
   * - 其他临时故障和网络错误：只重试 GET。生成类 POST 不是幂等的，
   *   请求可能已经被执行，重试会重复计费。
   */
  async request(method: string, path: string, { json, form, timeoutS }: RequestOptions = {}): Promise<Json> {
    const idempotent = method.toUpperCase() === "GET";
    const headers: Record<string, string> = { Authorization: `Bearer ${this.config.apiKey}` };
    let body: string | FormData | undefined;
    if (form) {
      body = form; // multipart 边界由 fetch 自动生成
    } else if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    const url = this.config.baseUrl + path;

    for (let attempt = 1; ; attempt++) {
      let resp: Response;
      let text: string;
      try {
        resp = await this.#fetch(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout((timeoutS ?? this.config.timeoutS) * 1000),
        });
        text = await resp.text();
      } catch (exc) {
        if (idempotent && attempt <= this.config.maxRetries) {
          await this.#sleep(backoff(attempt));
          continue;
        }
        throw new TransientError(`网络错误：${describeCause(exc)}`, { provider: PROVIDER, cause: exc });
      }
      try {
        return parse(path, resp.status, text);
      } catch (err) {
        if (err instanceof ProviderError && attempt <= this.config.maxRetries && retryable(err, idempotent)) {
          await this.#sleep(backoff(attempt));
          continue;
        }
        throw err;
      }
    }
  }

  /** 下载生成结果到内存。结果在第三方存储上，不带鉴权头，避免把 API Key 发出去。 */
  async fetchBytes(url: string): Promise<Uint8Array> {
    const resp = await this.#plainGet(url);
    return new Uint8Array(await resp.arrayBuffer());
  }

  /** 流式下载生成结果到文件（不带鉴权头）。先写临时文件，完成后再改名。 */
  async download(url: string, dest: string): Promise<string> {
    await mkdir(dirname(dest), { recursive: true });
    const resp = await this.#plainGet(url);
    if (!resp.body) throw new ProviderError("下载失败：响应没有内容", { provider: PROVIDER });
    const tmp = `${dest}.part`;
    try {
      await pipeline(Readable.fromWeb(resp.body as WebReadableStream<Uint8Array>), createWriteStream(tmp));
    } catch (exc) {
      await rm(tmp, { force: true });
      throw exc;
    }
    await rename(tmp, dest);
    return dest;
  }

  async #plainGet(url: string): Promise<Response> {
    const resp = await this.#fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(this.config.timeoutS * 1000 * 5),
    });
    if (resp.status >= 400) {
      await resp.body?.cancel();
      throw new ProviderError(`下载失败：HTTP ${resp.status}`, {
        provider: PROVIDER,
        httpStatus: resp.status,
      });
    }
    return resp;
  }
}

function retryable(err: ProviderError, idempotent: boolean): boolean {
  if (err instanceof RateLimitError || err.httpStatus === 529) return true;
  return idempotent && err instanceof TransientError;
}

function backoff(attempt: number): number {
  return Math.min(30, 2 ** (attempt - 1)) * (1 + Math.random() * 0.25);
}

function parse(path: string, status: number, text: string): Json {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (status >= 400) throw errorFromResponse(status, body, text);
  if (!isObject(body)) {
    throw new ProviderError(`${path} 返回的不是 JSON 对象`, { provider: PROVIDER, httpStatus: status });
  }
  const base = body.base_resp;
  if (
    isObject(base) &&
    base.status_code !== undefined &&
    base.status_code !== null &&
    base.status_code !== 0
  ) {
    throw errorFromResponse(status, body, text);
  }
  return body;
}

function describeCause(exc: unknown): string {
  if (exc instanceof Error) {
    const cause = exc.cause instanceof Error ? `（${exc.cause.message}）` : "";
    return `${exc.name}: ${exc.message}${cause}`;
  }
  return String(exc);
}
