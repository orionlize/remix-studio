/** 原片处理（ffmpeg / ffprobe）：探测、镜头切分、抽帧、抽音频、内嵌字幕、切音频片段。 */

import { spawn } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { FFmpegError, runFfmpeg } from "./ffmpeg.ts";

function capture(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((ok, fail) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
    });
    proc.stderr.setEncoding("utf8").on("data", (c: string) => {
      stderr += c;
    });
    proc.on("error", (err) => fail(new FFmpegError(`无法启动 ${cmd}：${err.message}`)));
    proc.on("close", (code) => {
      if (code === 0) ok({ stdout, stderr });
      else fail(new FFmpegError(`${cmd} 失败：${stderr.slice(-1200)}`));
    });
  });
}

export interface SubtitleStream {
  index: number; // 在字幕流里的序号（-map 0:s:N）
  codec: string;
  language: string | null;
  title: string | null;
}

export interface VideoInfo {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  subtitles: SubtitleStream[];
}

// 能直接转成 srt 的文字字幕；图形字幕（PGS、DVD）需要 OCR，暂不支持
const TEXT_SUBTITLE_CODECS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);

export async function probe(video: string): Promise<VideoInfo> {
  const { stdout } = await capture("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    video,
  ]);
  const data = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: {
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      duration?: string;
      tags?: { language?: string; title?: string };
    }[];
  };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  if (!v) throw new FFmpegError(`${video} 里没有视频流`);
  const [num, den] = (v.avg_frame_rate ?? "0/1").split("/").map(Number);
  const subtitles = streams
    .filter((s) => s.codec_type === "subtitle")
    .map((s, index) => ({
      index,
      codec: s.codec_name ?? "",
      language: s.tags?.language ?? null,
      title: s.tags?.title ?? null,
    }));
  return {
    duration: Number(data.format?.duration ?? v.duration ?? 0),
    width: v.width ?? 0,
    height: v.height ?? 0,
    fps: den ? num! / den : 0,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    subtitles: subtitles.filter((s) => TEXT_SUBTITLE_CODECS.has(s.codec)),
  };
}

/**
 * 逐帧的场景变化分数（ffmpeg scene 指标，0–1）。镜头切分用 detectCuts 在这串分数上找峰值。
 * 缩到 320 宽再算，一次解码。
 */
export async function sceneScores(video: string): Promise<[t: number, score: number][]> {
  // biome-ignore format: 参数成对排列更好读
  const { stderr } = await capture("ffmpeg", [
    "-hide_banner", "-nostats", "-loglevel", "info", "-i", video, "-an", "-sn", "-dn",
    "-vf", "scale=320:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score", "-f", "null", "-",
  ]);
  const out: [number, number][] = [];
  let t: number | null = null;
  for (const line of stderr.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line);
    if (time) t = Number(time[1]);
    const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score && t !== null) {
      out.push([t, Number(score[1])]);
      t = null;
    }
  }
  return out;
}

/** 长边不超过 maxSide 的缩放表达式（横竖屏都适用）。 */
const fit = (maxSide: number) =>
  `scale='if(gt(iw,ih),min(${maxSide},iw),-2)':'if(gt(iw,ih),-2,min(${maxSide},ih))'`;

/**
 * 等间隔抽帧：第 k 张（从 1 开始）对应 (k-1)×interval 秒。返回 [文件路径, 秒] 列表。
 * 一次解码完成，比逐帧定位快得多。
 */
export async function sampleFrames(
  video: string,
  dir: string,
  interval: number,
  maxSide = 960,
): Promise<[path: string, t: number][]> {
  await mkdir(dir, { recursive: true });
  await runFfmpeg(
    "-i",
    video,
    "-an",
    "-sn",
    "-dn",
    "-vf",
    `fps=1/${interval},${fit(maxSide)}`,
    "-q:v",
    "3",
    join(dir, "f%05d.jpg"),
  );
  const files = (await readdir(dir)).filter((f) => /^f\d{5}\.jpg$/.test(f)).sort();
  return files.map((f) => [join(dir, f), (Number(f.slice(1, 6)) - 1) * interval]);
}

/** 精确抽一帧。 */
export async function frameAt(video: string, t: number, out: string, maxSide = 960): Promise<void> {
  await runFfmpeg("-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", fit(maxSide), "-q:v", "3", out);
}

/** 抽音频：rate 采样率，channels 声道数，输出 WAV（或按扩展名推断的格式）。 */
export async function extractAudio(
  input: string,
  out: string,
  rate: number,
  channels: number,
): Promise<void> {
  await runFfmpeg("-i", input, "-vn", "-sn", "-dn", "-ac", String(channels), "-ar", String(rate), out);
}

/** 把内嵌的文字字幕导出成 srt。 */
export async function extractSubtitle(video: string, index: number, out: string): Promise<void> {
  await runFfmpeg("-i", video, "-map", `0:s:${index}`, "-c:s", "srt", out);
}

/** 切一段音频。 */
export async function cutAudio(input: string, start: number, end: number, out: string): Promise<void> {
  await runFfmpeg("-ss", start.toFixed(3), "-to", end.toFixed(3), "-i", input, "-ac", "1", out);
}

/** 把几段音频（[文件, 开始, 结束]）按顺序拼起来，段间留 gap 秒静音。 */
export async function joinAudio(parts: [string, number, number][], out: string, gap = 0.3): Promise<void> {
  const inputs = parts.flatMap(([file, start, end]) => [
    "-ss",
    start.toFixed(3),
    "-to",
    end.toFixed(3),
    "-i",
    file,
  ]);
  const chains = parts.map((_, i) => `[${i}:a]aformat=channel_layouts=mono,apad=pad_dur=${gap}[a${i}]`);
  const graph = `${chains.join(";")};${parts.map((_, i) => `[a${i}]`).join("")}concat=n=${parts.length}:v=0:a=1[out]`;
  await runFfmpeg(...inputs, "-filter_complex", graph, "-map", "[out]", out);
}

/** 切一段音频，保留采样率和声道（人声分离要 44.1kHz 立体声）。 */
export async function cutClip(
  input: string,
  start: number,
  end: number,
  out: string,
  rate = 44100,
  channels = 2,
): Promise<void> {
  await runFfmpeg(
    "-ss",
    start.toFixed(3),
    "-to",
    end.toFixed(3),
    "-i",
    input,
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    String(channels),
    "-ar",
    String(rate),
    out,
  );
}
