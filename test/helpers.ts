/** 测试工具：假的 fetch（记录请求、按顺序返回预设响应）、临时目录。 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import type { FetchLike } from "../src/providers/minimax/client.ts";
import { MiniMaxConfig, type MiniMaxConfigInit } from "../src/providers/minimax/config.ts";
import { MiniMaxProvider } from "../src/providers/minimax/provider.ts";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: RequestInit["body"];
}

/** 预设响应：普通对象按 200 JSON 返回；也可以是 Response、要抛出的错误，或按请求生成响应的函数。 */
export type Reply = unknown;

export class Recorder {
  readonly responses: Reply[];
  readonly requests: RecordedRequest[] = [];

  constructor(responses: Reply[]) {
    this.responses = [...responses];
  }

  readonly fetch: FetchLike = async (input, init = {}) => {
    const req: RecordedRequest = {
      url: input,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body,
    };
    this.requests.push(req);
    if (this.responses.length === 0) throw new Error(`多出的请求：${req.method} ${req.url}`);
    const item = this.responses.shift();
    if (item instanceof Error) throw item;
    if (item instanceof Response) return item;
    if (typeof item === "function") return item(req);
    return Response.json(item);
  };

  jsonBody(index = -1): Record<string, unknown> {
    const body = this.requests.at(index)?.body;
    if (typeof body !== "string") throw new Error("请求体不是 JSON 字符串");
    return JSON.parse(body);
  }
}

export const noSleep = async (_seconds: number): Promise<void> => {};

export function makeProvider(responses: Reply[] = [], config: Partial<MiniMaxConfigInit> = {}) {
  const rec = new Recorder(responses);
  const p = new MiniMaxProvider(new MiniMaxConfig({ apiKey: "test-key", ...config }), {
    fetch: rec.fetch,
    sleep: noSleep,
  });
  return { p, rec };
}

export const OK = { base_resp: { status_code: 0, status_msg: "success" } };

export function httpError(status: number, message: string, rid = "req-1"): () => Response {
  return () =>
    Response.json(
      { type: "error", error: { type: "x", message, http_code: String(status) }, request_id: rid },
      { status },
    );
}

const dirs: string[] = [];
after(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

/** 测试结束后自动删除的临时目录。 */
export async function tmpDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "sc-test-"));
  dirs.push(d);
  return d;
}
