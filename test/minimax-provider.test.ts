import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { chatJson, GenerationFailedError, Msg, waitForVideo } from "../src/providers/base.ts";
import { extractJson } from "../src/providers/text.ts";
import { makeProvider, noSleep, OK, tmpDir } from "./helpers.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

describe("对话", () => {
  test("请求体和结果解析", async () => {
    const { p, rec } = makeProvider([
      {
        ...OK,
        id: "chat-1",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "好的",
              reasoning_content: "先想一想",
              tool_calls: [
                { id: "c1", type: "function", function: { name: "lookup", arguments: '{"q": "林"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    ]);
    const result = await p.chat([Msg.system("你是编剧"), Msg.user("写一句台词")], {
      maxTokens: 256,
      reasoningEffort: "low",
    });
    const body = rec.jsonBody();
    assert.ok(rec.requests[0]!.url.endsWith("/v1/chat/completions"));
    assert.equal(body.model, "MiniMax-M4");
    assert.equal(body.reasoning_split, true);
    assert.equal(body.max_completion_tokens, 256);
    assert.equal(body.reasoning_effort, "low");
    assert.deepEqual((body.messages as unknown[])[0], { role: "system", content: "你是编剧" });
    assert.equal(result.content, "好的");
    assert.equal(result.reasoning, "先想一想");
    assert.equal(result.toolCalls[0]!.name, "lookup");
    assert.equal(result.finishReason, "tool_calls");
    assert.equal(result.meta.usage.total_tokens, 15);
    assert.equal(result.meta.requestId, "chat-1");
  });

  test("拆出正文里的 <think> 标签", async () => {
    const { p } = makeProvider([{ ...OK, choices: [{ message: { content: "<think>推理</think>\n正文" } }] }]);
    const result = await p.chat([Msg.user("hi")]);
    assert.deepEqual([result.content, result.reasoning], ["正文", "推理"]);
  });

  test("chatJson 从代码块里取 JSON", async () => {
    const reply = '下面是结果：\n```json\n{"shots": [1, 2]}\n```';
    const { p } = makeProvider([{ ...OK, choices: [{ message: { content: reply } }] }]);
    const { data, result } = await chatJson(p, [Msg.user("分镜")]);
    assert.deepEqual(data, { shots: [1, 2] });
    assert.equal(result.content, reply);
  });

  for (const [text, expected] of [
    ['{"a": 1}', { a: 1 }],
    ["```\n[1, 2]\n```", [1, 2]],
    ['好的。{"a": {"b": "}"}} 以上', { a: { b: "}" } }],
    ['先给个例子 {坏的} 再给结果 {"ok": true}', { ok: true }],
  ] as const) {
    test(`extractJson: ${JSON.stringify(text)}`, () => {
      assert.deepEqual(extractJson(text), expected);
    });
  }

  test("extractJson 找不到 JSON 时报错", () => {
    assert.throws(() => extractJson("没有结构化内容"), /没有找到合法的 JSON/);
  });
});

describe("语音", () => {
  test("语音合成", async () => {
    const { p, rec } = makeProvider([
      {
        ...OK,
        data: { audio: "494433", status: 2 },
        extra_info: { audio_length: 1234, audio_format: "mp3", usage_characters: 6 },
        trace_id: "t-1",
      },
    ]);
    const result = await p.synthesize({
      text: "你好",
      voiceId: "voice_a",
      emotion: "sad",
      language: "Chinese",
    });
    const body = rec.jsonBody();
    assert.equal(body.model, "speech-2.8-hd");
    assert.equal(body.output_format, "hex");
    assert.deepEqual(body.voice_setting, { voice_id: "voice_a", speed: 1, vol: 1, pitch: 0, emotion: "sad" });
    assert.equal(body.language_boost, "Chinese");
    assert.equal(Buffer.from(result.audio).toString(), "ID3");
    assert.equal(result.durationMs, 1234);
    assert.equal(result.meta.requestId, "t-1");
    assert.equal(result.meta.usage.usage_characters, 6);
  });

  test("克隆音色：先上传，再克隆", async () => {
    const dir = await tmpDir();
    const audio = join(dir, "lin.wav");
    const prompt = join(dir, "lin_short.wav");
    await writeFile(audio, "RIFF....WAVE");
    await writeFile(prompt, "RIFF....WAVE");
    const { p, rec } = makeProvider([
      { ...OK, file: { file_id: 111 } },
      { ...OK, file: { file_id: 222 } },
      { ...OK, demo_audio: "https://cdn.example.com/demo.mp3" },
    ]);
    const result = await p.cloneVoice(audio, "LinVoice01", {
      previewText: "试听",
      promptAudio: prompt,
      promptText: "你好。",
    });
    const upload = rec.requests[0]!;
    assert.ok(upload.url.endsWith("/v1/files/upload"));
    assert.ok(upload.body instanceof FormData);
    assert.equal(upload.body.get("purpose"), "voice_clone");
    assert.equal((upload.body.get("file") as File).name, "lin.wav");
    assert.equal((upload.body.get("file") as File).type, "audio/wav");
    assert.equal((rec.requests[1]!.body as FormData).get("purpose"), "prompt_audio");
    const body = rec.jsonBody(2);
    assert.equal(body.file_id, 111);
    assert.deepEqual(body.clone_prompt, { prompt_audio: 222, prompt_text: "你好。" });
    assert.equal(body.voice_id, "LinVoice01");
    assert.equal(body.need_noise_reduction, true);
    assert.deepEqual([body.text, body.model], ["试听", "speech-2.8-hd"]);
    assert.equal(result.voiceId, "LinVoice01");
    assert.equal(result.previewUrl, "https://cdn.example.com/demo.mp3");
  });

  for (const bad of ["short", "1abcdefgh", "abcdefgh_", "abc def gh"]) {
    test(`音色 ID ${JSON.stringify(bad)} 在发请求前就被拒绝`, async () => {
      const { p, rec } = makeProvider();
      await assert.rejects(p.cloneVoice("/nonexistent/x.wav", bad), /音色 ID/);
      assert.equal(rec.requests.length, 0);
    });
  }

  test("示例音频必须配逐字文本", async () => {
    const { p, rec } = makeProvider();
    await assert.rejects(
      p.cloneVoice("/nonexistent/x.wav", "LinVoice01", { promptAudio: "/nonexistent/y.wav" }),
    );
    assert.equal(rec.requests.length, 0);
  });

  test("音色设计", async () => {
    const { p, rec } = makeProvider([{ ...OK, voice_id: "gen_abc", trial_audio: "4944" }]);
    const result = await p.designVoice("清冷的青年男声", "你好");
    assert.deepEqual(rec.jsonBody(), { prompt: "清冷的青年男声", preview_text: "你好" });
    assert.equal(result.voiceId, "gen_abc");
    assert.equal(Buffer.from(result.previewAudio!).toString(), "ID");
  });

  test("列出音色", async () => {
    const { p } = makeProvider([
      { ...OK, system_voice: [{ voice_id: "s1" }], voice_cloning: null, voice_generation: [] },
    ]);
    assert.deepEqual(await p.listVoices(), { system: [{ voice_id: "s1" }], cloned: [], designed: [] });
  });
});

describe("图像", () => {
  const imageResponse = (...items: unknown[]) => ({
    created: 1,
    data: items,
    usage: { generated_images: items.length },
    request_id: "img-1",
  });

  test("纯文生图，部分失败单独列出", async () => {
    const { p, rec } = makeProvider([
      imageResponse(
        { b64_json: PNG.toString("base64"), size: "1024x1024", revised_prompt: "rp" },
        { error: { code: "1027", message: "blocked" } },
      ),
    ]);
    const result = await p.generateImage({ prompt: "少年剑客", n: 2, aspectRatio: "9:16" });
    assert.ok(rec.requests[0]!.url.endsWith("/v1/images/generations"));
    const body = rec.jsonBody();
    assert.equal(body.response_format, "b64_json");
    assert.deepEqual([body.area, body.aspect_ratio], ["1K", "9:16"]);
    assert.equal("images" in body, false);
    assert.deepEqual(
      result.images.map((img) => Buffer.from(img.data)),
      [PNG],
    );
    assert.deepEqual(result.failures, [{ code: "1027", message: "blocked" }]);
    assert.equal(result.meta.requestId, "img-1");
  });

  test("带本地参考图时走编辑接口，本地图内联成 data URI", async () => {
    const dir = await tmpDir();
    const ref = join(dir, "lin.png");
    await writeFile(ref, PNG);
    const { p, rec } = makeProvider([imageResponse({ b64_json: PNG.toString("base64") })]);
    await p.generateImage({ prompt: "同一个角色，侧脸", references: [ref, "https://x.test/a.jpg"] });
    assert.ok(rec.requests[0]!.url.endsWith("/v1/images/edits"));
    const images = rec.jsonBody().images as { image_url: string }[];
    assert.ok(images[0]!.image_url.startsWith("data:image/png;base64,"));
    assert.equal(images[1]!.image_url, "https://x.test/a.jpg");
  });

  test("参数校验在发请求前完成", async () => {
    const { p, rec } = makeProvider();
    await assert.rejects(p.generateImage({ prompt: "x", size: "1024x1024", aspectRatio: "1:1" }));
    await assert.rejects(p.generateImage({ prompt: "x", enhancePrompt: false }));
    assert.equal(rec.requests.length, 0);
  });
});

describe("视频", () => {
  test("文生视频必须指定画幅", async () => {
    const { p, rec } = makeProvider();
    await assert.rejects(p.submitVideo({ prompt: "雨夜天台" }), /ratio/);
    assert.equal(rec.requests.length, 0);
  });

  test("首尾帧与参考图不能混用", async () => {
    const { p, rec } = makeProvider();
    await assert.rejects(
      p.submitVideo({ prompt: "x", firstFrame: PNG, referenceImages: ["https://x.test/r.png"] }),
      /不能混用/,
    );
    assert.equal(rec.requests.length, 0);
  });

  test("图生视频请求体", async () => {
    const { p, rec } = makeProvider([{ task_id: "task-1" }]);
    const task = await p.submitVideo({
      prompt: "[Push in] 林转身",
      firstFrame: PNG,
      lastFrame: "https://x.test/end.png",
      ratio: "9:16",
    });
    assert.ok(rec.requests[0]!.url.endsWith("/v2/video_generation"));
    const body = rec.jsonBody();
    const content = body.content as Record<string, unknown>[];
    assert.equal(body.model, "MiniMax-H3");
    assert.deepEqual([body.resolution, body.duration, body.generate_audio], ["480P", 5, false]);
    assert.equal("ratio" in body, false); // 图生视频的画幅跟随首帧
    assert.deepEqual(content[0], { type: "text", text: "[Push in] 林转身" });
    assert.equal(content[1]!.role, "first_frame");
    assert.ok((content[1]!.image_url as { url: string }).url.startsWith("data:image/png;base64,"));
    assert.deepEqual(content[2], {
      type: "image_url",
      image_url: { url: "https://x.test/end.png" },
      role: "last_frame",
    });
    assert.deepEqual([task.taskId, task.status], ["task-1", "queued"]);
  });

  test("参考生视频请求体", async () => {
    const { p, rec } = makeProvider([{ task_id: "task-2" }]);
    await p.submitVideo({
      prompt: "两人对峙",
      referenceImages: ["https://x.test/a.png", "https://x.test/b.png"],
      ratio: "9:16",
      resolution: "768P",
    });
    const body = rec.jsonBody();
    assert.equal(body.ratio, "9:16");
    assert.deepEqual(
      (body.content as { role?: string }[]).slice(1).map((c) => c.role),
      ["reference_image", "reference_image"],
    );
  });

  test("轮询到成功", async () => {
    const { p, rec } = makeProvider([
      { task: { id: "t1", status: "queued" } },
      { task: { id: "t1", status: "running" } },
      {
        task: {
          id: "t1",
          model: "MiniMax-H3",
          status: "succeeded",
          content: { url: "https://cdn.example.com/t1.mp4" },
          usage: { output_seconds: 5 },
        },
      },
    ]);
    const seen: string[] = [];
    const task = await waitForVideo(p, "t1", {
      pollInterval: 0,
      sleep: noSleep,
      onUpdate: (t) => seen.push(t.status),
    });
    assert.deepEqual(seen, ["queued", "running", "succeeded"]);
    assert.equal(task.url, "https://cdn.example.com/t1.mp4");
    assert.deepEqual(task.meta.usage, { output_seconds: 5 });
    assert.ok(rec.requests[0]!.url.endsWith("/v2/query/video_generation/t1"));
  });

  test("任务失败时抛 GenerationFailedError", async () => {
    const { p } = makeProvider([
      { task: { id: "t1", status: "failed", error: { code: "1027", message: "blocked" } } },
    ]);
    await assert.rejects(waitForVideo(p, "t1", { pollInterval: 0, sleep: noSleep }), (err) => {
      assert.ok(err instanceof GenerationFailedError);
      assert.match(err.message, /blocked/);
      return true;
    });
  });

  test("超时", async () => {
    const { p } = makeProvider([{ task: { id: "t1", status: "running" } }]);
    await assert.rejects(waitForVideo(p, "t1", { pollInterval: 0, timeout: 0, sleep: noSleep }), /仍未完成/);
  });
});
