/**
 * 真实的本地解析进程（tools/analyzer）。默认跳过；装好之后这样跑：
 *   pnpm test:analyzer
 * 用 SenseVoice 模型自带的英文、中文测试音频拼一段两人对话，检查识别、声纹聚类和人声分离；
 * 再起一个真的解析服务，检查令牌、模型加载、接口格式，以及声音解析和人声分离走服务时和本地结果一致；
 * 最后跑一遍设备对比（bench）。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RemoteAnalyzer } from "../src/importer/remote.ts";
import { runImport } from "../src/importer/run.ts";
import { ANALYZER_DIR, findPython, models, SidecarAnalyzer } from "../src/importer/sidecar.ts";
import * as draw from "../src/media/draw.ts";
import { runFfmpeg } from "../src/media/ffmpeg.ts";
import { tmpDir } from "./helpers.ts";

const python = findPython();
const skip = !process.env.SC_ANALYZER_LIVE
  ? "设置 SC_ANALYZER_LIVE=1 才跑"
  : !python
    ? "没有装本地解析进程：pnpm sc analyzer setup"
    : false;

/** 两人对话的测试视频：0–9 秒红底 + 英文，9–17 秒蓝底 + 中文，17–26 秒红底 + 英文。 */
async function makeDialog(dir: string): Promise<string> {
  const status = await models(python!);
  const wavs = join(status.models.asr!.path, "test_wavs");
  assert.ok(existsSync(join(wavs, "en.wav")), "SenseVoice 模型目录里没有 test_wavs");
  const video = join(dir, "第1集.mp4");
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    "-f", "lavfi", "-i", "color=c=red:s=320x240:r=10:d=9",
    "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=10:d=8",
    "-f", "lavfi", "-i", "color=c=red:s=320x240:r=10:d=9",
    "-i", join(wavs, "en.wav"), "-i", join(wavs, "zh.wav"), "-i", join(wavs, "en.wav"),
    "-filter_complex",
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]adelay=1000|1000[a];[4:a]adelay=10000|10000[b];" +
      "[5:a]adelay=18000|18000[c];[a][b][c]amix=inputs=3:normalize=0,apad=whole_dur=26[out]",
    "-map", "[v]", "-map", "[out]", "-t", "26", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", video,
  );
  return video;
}

test("真实解析：两个人轮流说话", { skip, timeout: 600_000 }, async () => {
  const dir = await tmpDir();
  const video = await makeDialog(dir);
  const result = await runImport({
    projectDir: join(dir, "proj"),
    videos: [video],
    kind: "animation",
    analyzer: new SidecarAnalyzer({ python: python! }),
    until: "analyze",
    threads: 4,
    log: () => {},
  });
  const { source } = result;
  assert.equal(source.shots.length, 3);
  assert.equal(source.speaker_clusters.length, 2, JSON.stringify(source.utterances));
  const text = source.utterances.map((u) => u.text).join(" ");
  assert.match(text, /chieftain|tribal/i);
  assert.match(text, /早上|下午/);
  const en = source.utterances.filter((u) => /[a-z]/i.test(u.text));
  assert.ok(en.length >= 2 && en.every((u) => u.speaker_cluster === en[0]!.speaker_cluster));
  const sample = source.speaker_clusters[0]!.samples[0];
  assert.ok(sample && sample.snr_db !== null, "样本经过了人声分离");
});

/** 起一个真的解析服务（端口自动分配，工作目录放临时目录），返回地址。 */
async function startService(args: string[]) {
  const work = await tmpDir();
  const proc = spawn(
    python!,
    ["-m", "sc_analyzer", "serve", "--host", "127.0.0.1", "--port", "0", "--work-dir", work, ...args],
    {
      cwd: ANALYZER_DIR,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    },
  );
  const url = await new Promise<string>((ok, fail) => {
    let buf = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const m = /"type": "ready", "url": "([^"]+)"/.exec(buf);
      if (m) ok(m[1]!);
    });
    proc.on("exit", (code) => fail(new Error(`服务没起来（退出码 ${code}）：${buf}`)));
  });
  return { proc, url };
}

test("真实的解析服务：声音解析、人声分离和本地结果一致", { skip, timeout: 900_000 }, async () => {
  const dir = await tmpDir();
  const video = await makeDialog(dir);
  const base = {
    videos: [video],
    kind: "animation" as const,
    until: "analyze" as const,
    threads: 4,
    log: () => {},
  };
  const local = await runImport({
    ...base,
    projectDir: join(dir, "local"),
    analyzer: new SidecarAnalyzer({ python: python! }),
  });
  const { proc, url } = await startService(["--token", "live"]);
  try {
    const remote = new RemoteAnalyzer({ url, token: "live" });
    const health = await remote.health();
    assert.ok(health.features.includes("audio") && health.audio, JSON.stringify(health));
    const result = await runImport({ ...base, projectDir: join(dir, "remote"), analyzer: remote });
    const pick = (r: typeof local) =>
      r.source.utterances.map((u) => [u.text, u.speaker_cluster, u.face_cluster]);
    assert.deepEqual(pick(result), pick(local));
    assert.equal(result.source.speaker_clusters.length, 2);
    const sample = result.source.speaker_clusters[0]!.samples[0];
    assert.ok(sample && sample.snr_db !== null, "样本经过了服务端的人声分离");
    assert.ok(existsSync(join(dir, "remote", sample.path)));
  } finally {
    proc.kill();
  }
});

test("真实的人脸服务：令牌、加载模型、接口格式", { skip, timeout: 300_000 }, async () => {
  const { proc, url } = await startService(["--token", "live"]);
  try {
    await assert.rejects(new RemoteAnalyzer({ url, token: "nope" }).version(), /令牌不对/);
    const remote = new RemoteAnalyzer({ url, token: "live" });
    const health = await remote.health();
    assert.equal(health.kinds.animation, true);
    const dir = await tmpDir();
    const frame = join(dir, "f.jpg");
    await writeFile(frame, draw.toJpeg(draw.canvas([640, 360], [90, 140, 200]), 90));
    const result = await remote.faces({
      frames: [{ id: "E01-f00001", path: frame }],
      kind: "animation",
      crops_dir: join(dir, "crops"),
      min_size: 40,
      min_score: 0.5,
      min_sharpness: 150,
      threads: 2,
    });
    assert.deepEqual(result.detections, []); // 纯色图没有脸
    assert.match(result.model, /ccip/);
  } finally {
    proc.kill();
  }
});

test("设备对比：人脸和声音的 bench 跑通，没有 CoreML 时拒绝 coreml", { skip, timeout: 300_000 }, async () => {
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string }>((ok) => {
      const proc = spawn(python!, ["-m", "sc_analyzer", ...args], {
        cwd: ANALYZER_DIR,
        env: { ...process.env, PYTHONUNBUFFERED: "1", SC_FACE_DEVICE: "" },
      });
      let out = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      proc.on("exit", (code) => ok({ code, out }));
    });
  const bench = await run(["bench", "--devices", "cpu", "--threads", "2"]);
  assert.equal(bench.code, 0, bench.out);
  assert.match(bench.out, /随机图/);
  assert.match(bench.out, /cpu\s+[\d.]+s\s+[\d.]+s/);
  if (process.platform !== "darwin") {
    const serve = await run(["serve", "--port", "0", "--device", "coreml"]);
    assert.equal(serve.code, 2, serve.out);
    assert.match(serve.out, /没有 CoreML 后端/);
    const audio = await run(["serve", "--port", "0", "--audio-device", "coreml"]);
    assert.equal(audio.code, 2, audio.out);
    assert.match(audio.out, /没有 CoreML 后端/);
  }
  const audioBench = await run(["bench", "--audio", "--devices", "cpu", "--threads", "2"]);
  assert.equal(audioBench.code, 0, audioBench.out);
  assert.match(audioBench.out, /cpu\s+[\d.]+s\s+[\d.]+s\s+[\d.]+s\s+[\d.]+s/);
  assert.doesNotMatch(audioBench.out, /"type": "progress"/);
});
