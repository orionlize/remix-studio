import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import {
  AuthError,
  ContentPolicyError,
  InvalidRequestError,
  QuotaError,
  RateLimitError,
  TransientError,
} from "../src/providers/base.ts";
import { MiniMaxConfig } from "../src/providers/minimax/config.ts";
import { MiniMaxProvider } from "../src/providers/minimax/provider.ts";
import { httpError, makeProvider, OK, type RecordedRequest, tmpDir } from "./helpers.ts";

describe("MiniMax 客户端", () => {
  test("带 Bearer 密钥，base_resp 里的业务码映射成错误类型", async () => {
    const { p, rec } = makeProvider([{ base_resp: { status_code: 1026, status_msg: "input sensitive" } }]);
    await assert.rejects(p.client.request("POST", "/v1/t2a_v2", { json: {} }), (err) => {
      assert.ok(err instanceof ContentPolicyError);
      assert.equal(err.code, 1026);
      return true;
    });
    assert.equal(rec.requests[0]!.headers.get("authorization"), "Bearer test-key");
    assert.equal(rec.requests[0]!.url, "https://api.minimax.io/v1/t2a_v2");
  });

  test("H3 错误信封：从 message 末尾解析业务码", async () => {
    const { p } = makeProvider([httpError(422, "output content flagged (1027)", "r-9")]);
    await assert.rejects(p.client.request("POST", "/v1/images/generations", { json: {} }), (err) => {
      assert.ok(err instanceof ContentPolicyError);
      assert.deepEqual([err.code, err.httpStatus, err.requestId], [1027, 422, "r-9"]);
      return true;
    });
  });

  for (const [status, expected] of [
    [401, AuthError],
    [402, QuotaError],
    [400, InvalidRequestError],
    [503, TransientError],
  ] as const) {
    test(`没有业务码时按 HTTP ${status} 映射`, async () => {
      const { p } = makeProvider(Array(4).fill(httpError(status, "boom")));
      await assert.rejects(p.client.request("POST", "/v2/video_generation", { json: {} }), expected);
    });
  }

  test("限流时 POST 也会重试", async () => {
    const { p, rec } = makeProvider([httpError(429, "rate limit (1002)"), { ...OK, x: 1 }]);
    const body = await p.client.request("POST", "/v1/t2a_v2", { json: {} });
    assert.equal(body.x, 1);
    assert.equal(rec.requests.length, 2);
  });

  test("限流重试次数用完后放弃", async () => {
    const rl = { base_resp: { status_code: 1002, status_msg: "rl" } };
    const { p, rec } = makeProvider([rl, rl, rl], { maxRetries: 2 });
    await assert.rejects(p.client.request("POST", "/v1/t2a_v2", { json: {} }), RateLimitError);
    assert.equal(rec.requests.length, 3);
  });

  test("服务端错误时 POST 不重试（可能已经执行并计费）", async () => {
    const { p, rec } = makeProvider([httpError(500, "unknown error (1000)")]);
    await assert.rejects(p.client.request("POST", "/v1/images/generations", { json: {} }), TransientError);
    assert.equal(rec.requests.length, 1);
  });

  test("网络错误时 POST 不重试", async () => {
    const { p, rec } = makeProvider([new TypeError("fetch failed")]);
    await assert.rejects(p.client.request("POST", "/v2/video_generation", { json: {} }), TransientError);
    assert.equal(rec.requests.length, 1);
  });

  test("GET 在服务端错误和网络错误时重试", async () => {
    const { p, rec } = makeProvider([
      httpError(500, "unknown error (1000)"),
      new DOMException("slow", "TimeoutError"),
      { task: {} },
    ]);
    await p.client.request("GET", "/v2/query/video_generation/t1");
    assert.equal(rec.requests.length, 3);
  });

  test("过载 529 时 POST 也会重试", async () => {
    const { p, rec } = makeProvider([httpError(529, "overloaded"), OK]);
    await p.client.request("POST", "/v1/chat/completions", { json: {} });
    assert.equal(rec.requests.length, 2);
  });

  test("余额不足不重试", async () => {
    const { p, rec } = makeProvider([
      { base_resp: { status_code: 1008, status_msg: "insufficient balance" } },
    ]);
    await assert.rejects(p.client.request("POST", "/v1/t2a_v2", { json: {} }), QuotaError);
    assert.equal(rec.requests.length, 1);
  });

  test("下载结果时不带 API Key", async () => {
    const cdn = (req: RecordedRequest) => {
      assert.equal(req.headers.has("authorization"), false);
      return new Response("video-bytes");
    };
    const { p } = makeProvider([cdn, cdn]);
    const dir = await tmpDir();
    const dest = await p.download("https://cdn.example.com/v.mp4", join(dir, "out", "v.mp4"));
    assert.equal(await readFile(dest, "utf8"), "video-bytes");
    assert.equal(existsSync(join(dir, "out", "v.mp4.part")), false);
    assert.equal(
      Buffer.from(await p.client.fetchBytes("https://cdn.example.com/v.mp4")).toString(),
      "video-bytes",
    );
  });

  test("下载失败时报错且不留下半截文件", async () => {
    const { p } = makeProvider([() => new Response("nope", { status: 403 })]);
    const dir = await tmpDir();
    await assert.rejects(p.download("https://cdn.example.com/v.mp4", join(dir, "v.mp4")), /HTTP 403/);
    assert.equal(existsSync(join(dir, "v.mp4")), false);
  });

  test("从环境变量读配置，密钥不出现在输出里", () => {
    assert.throws(() => MiniMaxConfig.fromEnv({}), AuthError);
    const cfg = MiniMaxConfig.fromEnv({
      MINIMAX_API_KEY: " secret-123 ",
      MINIMAX_BASE_URL: "https://x.test/",
      MINIMAX_CHAT_MODEL: "M",
    });
    assert.deepEqual([cfg.apiKey, cfg.baseUrl, cfg.chatModel], ["secret-123", "https://x.test", "M"]);
    assert.equal(cfg.videoModel, "MiniMax-H3");
    assert.ok(!inspect(cfg, { depth: 5 }).includes("secret-123"));
    assert.ok(!JSON.stringify(cfg).includes("secret-123"));
  });
});

describe("真实 fetch（本地假服务）", () => {
  test("multipart 上传、JSON 请求、流式下载都走通，下载不带密钥", async () => {
    const seen: { url: string; auth?: string; type?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("latin1");
        seen.push({
          url: req.url ?? "",
          auth: req.headers.authorization,
          type: req.headers["content-type"],
          body,
        });
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/files/upload") res.end(JSON.stringify({ ...OK, file: { file_id: 7 } }));
        else if (req.url === "/v1/voice_clone") res.end(JSON.stringify(OK));
        else if (req.url === "/files/v.mp4") res.end(Buffer.alloc(256 * 1024, 1));
        else res.writeHead(404).end("{}");
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;
      const p = new MiniMaxProvider(new MiniMaxConfig({ apiKey: "k-local", baseUrl: base }));
      const dir = await tmpDir();
      const audio = join(dir, "a.wav");
      await writeFile(audio, "RIFF....WAVE");
      await p.cloneVoice(audio, "LocalVoice01");
      const dest = await p.download(`${base}/files/v.mp4`, join(dir, "v.mp4"));

      const [upload, clone, download] = seen;
      assert.equal(upload!.auth, "Bearer k-local");
      assert.match(upload!.type!, /^multipart\/form-data; boundary=/);
      assert.match(upload!.body, /name="purpose"\r\n\r\nvoice_clone/);
      assert.match(upload!.body, /name="file"; filename="a.wav"\r\nContent-Type: audio\/wav/);
      assert.equal(JSON.parse(clone!.body).file_id, 7);
      assert.equal(clone!.type, "application/json");
      assert.equal(download!.auth, undefined);
      assert.equal((await readFile(dest)).length, 256 * 1024);
    } finally {
      server.close();
    }
  });
});
