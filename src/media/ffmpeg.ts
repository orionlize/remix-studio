/** ffmpeg 封装：动态分镜（推拉摇移）、配音排轨、字幕叠加、拼接、加标识。 */

import { spawn, spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Move = "push" | "pull" | "pan" | "static";
export type Size = [number, number];

export class FFmpegError extends Error {
  override name = "FFmpegError";
}

export function ensureFfmpeg(): void {
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) throw new FFmpegError("没有找到 ffmpeg，请先安装");
}

export function runFfmpeg(...args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const proc = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    proc.on("error", (err) => fail(new FFmpegError(`无法启动 ffmpeg：${err.message}`)));
    proc.on("close", (code) => {
      if (code === 0) ok();
      else fail(new FFmpegError(`ffmpeg 失败：${stderr.slice(-1200)}`));
    });
  });
}

const f3 = (x: number) => x.toFixed(3);

/** 模拟配音：带音节起伏的低音量提示音。 */
export async function tone(out: string, durationS: number, freq: number, sampleRate = 32000): Promise<void> {
  const fadeAt = Math.max(0, durationS - 0.08);
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    "-f", "lavfi",
    "-i", `sine=frequency=${freq.toFixed(1)}:sample_rate=${sampleRate}:duration=${f3(durationS)}`,
    "-af", `tremolo=f=5.5:d=0.8,volume=0.15,afade=t=in:d=0.05,afade=t=out:st=${f3(fadeAt)}:d=0.08`,
    "-ac", "1",
    out,
  );
}

/** 把若干段配音按偏移量（秒）排到一条音轨上，补静音到镜头时长。 */
export async function placeAudio(
  clips: [path: string, offset: number][],
  durationS: number,
  out: string,
  sampleRate = 32000,
): Promise<void> {
  if (clips.length === 0) {
    await runFfmpeg("-f", "lavfi", "-i", `anullsrc=r=${sampleRate}:cl=mono`, "-t", f3(durationS), out);
    return;
  }
  const inputs = clips.flatMap(([path]) => ["-i", path]);
  const chains = clips.map(
    ([, offset], i) =>
      `[${i}:a]aresample=${sampleRate},aformat=channel_layouts=mono,adelay=${Math.trunc(offset * 1000)}:all=1[a${i}]`,
  );
  const mixIn = clips.map((_, i) => `[a${i}]`).join("");
  const graph = `${chains.join(";")};${mixIn}amix=inputs=${clips.length}:normalize=0:duration=longest,apad=whole_dur=${f3(durationS)}[out]`;
  await runFfmpeg(...inputs, "-filter_complex", graph, "-map", "[out]", "-t", f3(durationS), out);
}

export interface KenBurnsOptions {
  durationS: number;
  size: Size;
  fps: number;
  move?: Move;
}

/** 静帧做推拉摇移，输出无声视频。 */
export async function kenBurns(
  image: string,
  out: string,
  { durationS, size, fps, move = "push" }: KenBurnsOptions,
) {
  const [w, h] = size;
  const n = Math.max(1, Math.round(durationS * fps));
  const zoom = { push: `1+0.12*on/${n}`, pull: `1.12-0.12*on/${n}`, pan: "1.12", static: "1" }[move];
  const x = move === "pan" ? `(iw-iw/zoom)*on/${n}` : "iw/2-(iw/zoom/2)";
  const sw = Math.floor((w * 1.3) / 2) * 2;
  const sh = Math.floor((h * 1.3) / 2) * 2;
  const vf =
    `scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh},` +
    `zoompan=z='${zoom}':x='${x}':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=${fps},format=yuv420p`;
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    "-loop", "1", "-framerate", String(fps), "-t", f3(durationS), "-i", image,
    "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-r", String(fps), "-an", out,
  );
}

export interface FinishOptions {
  durationS: number;
  fps: number;
  size: Size;
  /** 叠加层：[整帧透明 PNG, 开始秒, 结束秒]。 */
  overlays?: [png: string, start: number, end: number][];
}

/** 镜头后期：统一画幅，画面不够长就定格补齐，裁到配音时长，叠字幕，混入音轨。 */
export async function finishShot(
  video: string,
  audio: string,
  out: string,
  { durationS, fps, size, overlays = [] }: FinishOptions,
): Promise<void> {
  const [w, h] = size;
  const args = ["-i", video, "-i", audio];
  const graph = [
    `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,` +
      `tpad=stop_mode=clone:stop_duration=${f3(durationS)},fps=${fps}[v0]`,
  ];
  overlays.forEach(([png, start, end], i) => {
    args.push("-i", png);
    graph.push(`[v${i}][${i + 2}:v]overlay=0:0:enable='between(t,${f3(start)},${f3(end)})'[v${i + 1}]`);
  });
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    ...args, "-filter_complex", graph.join(";"), "-map", `[v${overlays.length}]`, "-map", "1:a",
    "-t", f3(durationS), "-c:v", "libx264", "-preset", "veryfast", "-crf", "24",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-ar", "32000", "-ac", "1", out,
  );
}

/** 拼接参数一致的镜头片段。 */
export async function concat(clips: string[], out: string): Promise<void> {
  const listing = `${out.replace(/\.[^./]+$/, "")}.txt`;
  await writeFile(
    listing,
    clips.map((p) => `file '${resolve(p).replaceAll("'", "'\\''")}'\n`).join(""),
    "utf8",
  );
  try {
    await runFfmpeg("-f", "concat", "-safe", "0", "-i", listing, "-c", "copy", out);
  } finally {
    await rm(listing, { force: true });
  }
}

/** 加显式 AI 标识（右上角角标）和隐式标识（文件元数据）。 */
export async function brand(video: string, badge: string, out: string, comment: string): Promise<void> {
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    "-i", video, "-i", badge,
    "-filter_complex", "[0:v][1:v]overlay=W-w-20:20",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
    "-c:a", "copy", "-metadata", `comment=${comment}`, "-movflags", "+faststart", out,
  );
}
