/**
 * 单集本地解析：探测 → 镜头切分 → 抽帧 → 画面签名（找静止镜头、排除时间段）→ 关键帧 → 抽音频 → 台词来源
 * → （整集人声分离）→ 声音解析 → 人脸。
 *
 * 每一步的结果存在 analysis/E01/<步骤>.json，带缓存键（视频路径、大小、修改时间、相关参数、解析进程版本）。
 * 键没变就直接复用，所以中途失败、改了校对文件、加了新集，重跑都只做必要的部分。
 * JSON 里的文件路径都相对这一集的目录，项目目录整体搬走也能用。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import * as draw from "../media/draw.ts";
import * as video from "../media/video.ts";
import { clock } from "../pipeline/extract.ts";
import {
  dropCovered,
  type ExcludedRange,
  facesOnly,
  inRanges,
  mergeRanges,
  musicRuns,
  type Range,
  REASON_LABEL,
  SIG_H,
  SIG_W,
  type SigFrame,
  staticEdges,
  staticLongShots,
  staticShots,
} from "./exclude.ts";
import { episodeKey, type ProjectEpisode } from "./project.ts";
import { type Cue, decodeSubtitleFile, parseSubtitles } from "./subtitles.ts";
import type { Analyzer, AudioResult, FaceAnalyzer, FaceDetection } from "./types.ts";

/** 改了解析逻辑、需要让旧缓存失效时加一。 */
const PIPELINE_VERSION = 2;
/** 只让人脸缓存失效（换模型、改过滤）时加一，不用重跑语音识别。 */
const FACES_VERSION = 2;
/** 只让声音解析缓存失效（改切句、加标签）时加一，不用重跑人脸。 */
const AUDIO_VERSION = 4;

export type SeparateMode = "full" | "samples" | "off";

export interface AnalyzeOptions {
  analyzer: Analyzer | null;
  /** 人脸检测与特征另找地方做（另一台机器上的人脸服务）；不给就用 analyzer。 */
  faceAnalyzer?: FaceAnalyzer | null;
  kind: "live_action" | "animation";
  language: string | null;
  separate: SeparateMode;
  threads: number;
  sceneThreshold: number;
  minShot: number;
  frameInterval: number;
  faceMinSize: number;
  faceMinScore: number;
  faceMinSharpness: number;
  /** 自动排除首尾静止段和静止长镜头。 */
  autoExclude: boolean;
  log: (message: string) => void;
}

export interface Frame {
  id: string; // E01-f00001
  path: string; // 绝对路径
  t: number;
}

export interface ShotSpan {
  start: number;
  end: number;
  keyframe: string | null; // 绝对路径
  still: boolean; // 画面基本不动
}

export type TranscriptSource = "external" | "embedded" | "asr" | "none";

export interface Transcript {
  source: TranscriptSource;
  file: string | null;
  cues: Cue[];
}

export interface EpisodeAnalysis {
  number: number;
  key: string; // E01
  dir: string;
  video: string;
  info: video.VideoInfo;
  shots: ShotSpan[];
  frames: Frame[];
  transcript: Transcript;
  mix: string | null; // 16kHz 单声道混音
  vocals: string | null; // 整集分离出的 44.1kHz 人声（--separate full）
  audio: AudioResult | null;
  faces: FaceDetection[] | null;
  facesDropped: number; // 分数、清晰度、大小不够被丢掉的检测
  signatures: SigFrame[];
  /** 本集自己能判断的排除段（手动、首尾静止段、静止长镜头、歌曲）；多集重复的片头片尾在汇总时再加。 */
  excluded: ExcludedRange[];
}

export const hash = (value: unknown) =>
  createHash("sha1")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);

async function fingerprint(file: string): Promise<string> {
  const st = await stat(file);
  return `${resolve(file)}|${st.size}|${Math.trunc(st.mtimeMs)}`;
}

interface Cached<T> {
  key: string;
  data: T;
}

/** 带缓存的一步。valid 用来确认缓存引用的文件还在。 */
async function step<T>(
  dir: string,
  name: string,
  parts: unknown,
  compute: () => Promise<T>,
  valid: (data: T) => boolean = () => true,
): Promise<{ data: T; key: string; cached: boolean }> {
  const key = hash({ v: PIPELINE_VERSION, parts });
  const file = join(dir, `${name}.json`);
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(await readFile(file, "utf8")) as Cached<T>;
      if (saved.key === key && valid(saved.data)) return { data: saved.data, key, cached: true };
    } catch {
      // 缓存损坏就重算
    }
  }
  const data = await compute();
  await writeFile(file, JSON.stringify({ key, data }), "utf8");
  return { data, key, cached: false };
}

const relTo = (dir: string, p: string) => relative(dir, p).split(sep).join("/");
const absIn = (dir: string, rel: string) => join(dir, ...rel.split("/"));

/**
 * 在逐帧场景分数上找切点（自适应，思路同 PySceneDetect 的 AdaptiveDetector）：
 * - 分数不低于 threshold 的一定是切点（硬切、画面完全不同）；
 * - 分数不低于 threshold/4、且是前后各 window 帧平均值的 ratio 倍以上的也算（构图相近的正反打对话）；
 *   镜头运动时每帧分数都偏高，比值上不去，不会误切；
 * - minGap 秒内只留分数最高的一个（淡入淡出会连着几帧都高）。
 */
export function detectCuts(
  scores: readonly [t: number, score: number][],
  { threshold = 0.3, ratio = 4, window = 12, minGap = 0.5 } = {},
): number[] {
  const cand: [number, number][] = [];
  for (let i = 1; i < scores.length; i++) {
    const s = scores[i]![1];
    if (s < threshold / 4) continue;
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, i - window); k <= Math.min(scores.length - 1, i + window); k++) {
      if (k === i) continue;
      sum += scores[k]![1];
      n++;
    }
    const mean = n ? sum / n : 0;
    if (s >= threshold || s >= ratio * Math.max(mean, 0.005)) cand.push(scores[i]!);
  }
  const cuts: [number, number][] = [];
  for (const c of cand) {
    const last = cuts[cuts.length - 1];
    if (last && c[0] - last[0] < minGap) {
      if (c[1] > last[1]) cuts[cuts.length - 1] = c;
    } else cuts.push(c);
  }
  return cuts.map(([t]) => t);
}

/** 切点 → 镜头；短于 minShot 的镜头并进前一个（片头第一个并进后一个）。 */
export function shotsFromCuts(
  cuts: number[],
  duration: number,
  minShot: number,
): { start: number; end: number }[] {
  const bounds = [0, ...cuts.filter((t) => t > 0 && t < duration), duration];
  const shots: { start: number; end: number }[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const start = bounds[i]!;
    const end = bounds[i + 1]!;
    const prev = shots[shots.length - 1];
    if (prev && end - start < minShot) prev.end = end;
    else if (prev && prev.end - prev.start < minShot) prev.end = end;
    else shots.push({ start, end });
  }
  return shots.map((s) => ({
    start: Math.round(s.start * 1000) / 1000,
    end: Math.round(s.end * 1000) / 1000,
  }));
}

/** 内嵌字幕流里挑一条：优先项目语言。 */
export function pickSubtitleStream(
  streams: video.SubtitleStream[],
  language: string | null,
): video.SubtitleStream | null {
  if (streams.length === 0) return null;
  if (language) {
    const want = language.startsWith("zh")
      ? /^(zh|chi|zho|chs|cht|cmn)|中文|简|繁/i
      : new RegExp(`^${language.slice(0, 2)}`, "i");
    const hit = streams.find((s) => want.test(s.language ?? "") || want.test(s.title ?? ""));
    if (hit) return hit;
  }
  return streams[0]!;
}

async function clearDir(dir: string, pattern: RegExp): Promise<void> {
  if (!existsSync(dir)) return;
  for (const name of await readdir(dir)) if (pattern.test(name)) await rm(join(dir, name), { force: true });
}

/** 一帧的画面签名：32×18 灰度缩略图。 */
export async function frameSignature(path: string): Promise<Uint8Array> {
  const c = draw.resize(await draw.loadPicture(path), [SIG_W, SIG_H]);
  const rgba = c.getContext("2d").getImageData(0, 0, SIG_W, SIG_H).data;
  const out = new Uint8Array(SIG_W * SIG_H);
  for (let i = 0; i < out.length; i++)
    out[i] = Math.round(0.299 * rgba[i * 4]! + 0.587 * rgba[i * 4 + 1]! + 0.114 * rgba[i * 4 + 2]!);
  return out;
}

/** project.json 里的手动排除段 → 时间段（止为空表示到片尾）。 */
export function manualRanges(ranges: readonly Range[], duration: number): ExcludedRange[] {
  return mergeRanges(
    ranges.map(([start, end]) => ({
      start,
      end: Math.min(end ?? duration, duration),
      reason: "manual" as const,
    })),
  ).filter((r) => r.end > r.start);
}

export async function analyzeEpisode(
  ep: ProjectEpisode,
  projectDir: string,
  opts: AnalyzeOptions,
): Promise<EpisodeAnalysis> {
  const key = episodeKey(ep.number);
  const dir = join(projectDir, "analysis", key);
  await mkdir(dir, { recursive: true });
  if (!existsSync(ep.video)) throw new Error(`第 ${ep.number} 集的视频不见了：${ep.video}`);
  const fp = await fingerprint(ep.video);
  const version = opts.analyzer ? await opts.analyzer.version() : "none";
  const say = (msg: string, cached: boolean) => opts.log(`  ${key} ${msg}${cached ? "（缓存）" : ""}`);

  // 1. 探测
  const probe = await step(dir, "probe", { fp }, () => video.probe(ep.video));
  const info = probe.data;
  say(`时长 ${Math.round(info.duration)} 秒，${info.width}×${info.height}`, probe.cached);

  // 2. 镜头切分
  const cuts = await step(dir, "shots", { fp, t: opts.sceneThreshold, m: opts.minShot }, async () =>
    shotsFromCuts(
      detectCuts(await video.sceneScores(ep.video), { threshold: opts.sceneThreshold }),
      info.duration,
      opts.minShot,
    ),
  );
  say(`镜头 ${cuts.data.length} 个`, cuts.cached);

  // 3. 等间隔抽帧（一次解码）
  const framesDir = join(dir, "frames");
  const frames = await step(
    dir,
    "frames",
    { fp, i: opts.frameInterval },
    async () => {
      await clearDir(framesDir, /^f\d+\.jpg$/);
      const list = await video.sampleFrames(ep.video, framesDir, opts.frameInterval);
      return list.map(([p, t]) => ({ file: relTo(dir, p), t }));
    },
    (data) => data.length > 0 && existsSync(absIn(dir, data[0]!.file)),
  );
  const frameList: Frame[] = frames.data.map((f) => ({
    id: `${key}-${f.file.replace(/^.*\/f(\d+)\.jpg$/, "f$1")}`,
    path: absIn(dir, f.file),
    t: f.t,
  }));
  say(`抽帧 ${frameList.length} 张（每 ${opts.frameInterval} 秒）`, frames.cached);

  // 3b. 画面签名：找静止镜头（插在首尾的推广图、赞助商卡）和多集重复的片头片尾
  const sigs = await step(dir, "signatures", { f: frames.key }, async () => {
    const out: string[] = [];
    for (const f of frameList) out.push(Buffer.from(await frameSignature(f.path)).toString("base64"));
    return out;
  });
  const signatures: SigFrame[] = frameList.map((f, i) => ({
    t: f.t,
    sig: new Uint8Array(Buffer.from(sigs.data[i] ?? "", "base64")),
  }));

  // 4. 每个镜头的关键帧：镜头中点附近的采样帧；镜头太短没有采样帧时单独抽一帧
  const keyframes = await step(
    dir,
    "keyframes",
    { c: cuts.key, f: frames.key },
    async () => {
      const out: { start: number; end: number; keyframe: string }[] = [];
      for (const [i, shot] of cuts.data.entries()) {
        const mid = (shot.start + shot.end) / 2;
        let best: { file: string; t: number } | null = null;
        for (const f of frames.data) {
          if (f.t < shot.start || f.t >= shot.end) continue;
          if (!best || Math.abs(f.t - mid) < Math.abs(best.t - mid)) best = f;
        }
        let file = best?.file;
        if (!file) {
          const p = join(dir, "keyframes", `S${String(i + 1).padStart(4, "0")}.jpg`);
          await mkdir(join(dir, "keyframes"), { recursive: true });
          await video.frameAt(ep.video, mid, p);
          file = relTo(dir, p);
        }
        out.push({ ...shot, keyframe: file });
      }
      return out;
    },
    (data) => data.every((s) => existsSync(absIn(dir, s.keyframe))),
  );
  const still = staticShots(keyframes.data, signatures);
  const shots: ShotSpan[] = keyframes.data.map((s, i) => ({
    ...s,
    keyframe: absIn(dir, s.keyframe),
    still: still[i]!,
  }));

  // 本集的排除段：手动 + 首尾静止段 + 静止长镜头（只排除人脸）；歌曲段等声音解析完再加
  let excluded = dropCovered([
    ...manualRanges(ep.exclude, info.duration),
    ...(opts.autoExclude ? [...staticEdges(shots, still), ...staticLongShots(shots, still)] : []),
  ]).sort((a, b) => a.start - b.start);
  for (const r of excluded) say(`排除 ${clock(r.start)}–${clock(r.end)}：${REASON_LABEL[r.reason]}`, false);

  // 5. 台词来源：外挂字幕 > 内嵌文字字幕 > 语音识别
  const subsFp = ep.subtitles && existsSync(ep.subtitles) ? await fingerprint(ep.subtitles) : null;
  const transcript = await step(dir, "transcript", { fp, subsFp, lang: opts.language }, async () => {
    if (ep.subtitles && subsFp) {
      const content = decodeSubtitleFile(await readFile(ep.subtitles));
      const cues = parseSubtitles(content, { filename: ep.subtitles, language: opts.language });
      return { source: "external" as TranscriptSource, file: ep.subtitles, cues };
    }
    const stream = pickSubtitleStream(info.subtitles, opts.language);
    if (stream) {
      const out = join(dir, "embedded.srt");
      await video.extractSubtitle(ep.video, stream.index, out);
      const cues = parseSubtitles(await readFile(out, "utf8"), { filename: out, language: opts.language });
      if (cues.length > 0) return { source: "embedded" as TranscriptSource, file: relTo(dir, out), cues };
    }
    return { source: (opts.analyzer ? "asr" : "none") as TranscriptSource, file: null, cues: [] };
  });
  const sourceName = {
    external: "外挂字幕",
    embedded: "内嵌字幕",
    asr: "语音识别",
    none: "无（未启用本地解析）",
  };
  say(
    `台词来源：${sourceName[transcript.data.source]}` +
      (transcript.data.cues.length ? `，${transcript.data.cues.length} 条` : ""),
    transcript.cached,
  );

  // 6. 16kHz 单声道混音（识别和声纹都在混音上做，分离只用在挑出来的样本片段上）
  let mix: string | null = null;
  let mixKey = "";
  if (info.hasAudio && opts.analyzer) {
    const m = await step(
      dir,
      "mix",
      { fp },
      async () => {
        await video.extractAudio(ep.video, join(dir, "mix16k.wav"), 16000, 1);
        return { file: "mix16k.wav" };
      },
      (data) => existsSync(absIn(dir, data.file)),
    );
    mix = absIn(dir, m.data.file);
    mixKey = m.key;
  }

  // 7. 整集人声分离（可选：CPU 上大约和片长一样久）
  let vocals: string | null = null;
  let vocals16k: string | null = null;
  if (mix && opts.analyzer && opts.separate === "full") {
    const analyzer = opts.analyzer;
    const v = await step(
      dir,
      "vocals",
      { fp, version },
      async () => {
        const stereo = join(dir, "mix44k.wav");
        await video.extractAudio(ep.video, stereo, 44100, 2);
        say("整集人声分离中（CPU 上约等于片长）…", false);
        await analyzer.separate([{ input: stereo, output: join(dir, "vocals44k.wav") }], opts.threads);
        await rm(stereo, { force: true });
        await video.extractAudio(join(dir, "vocals44k.wav"), join(dir, "vocals16k.wav"), 16000, 1);
        return { full: "vocals44k.wav", low: "vocals16k.wav" };
      },
      (data) => existsSync(absIn(dir, data.full)) && existsSync(absIn(dir, data.low)),
    );
    vocals = absIn(dir, v.data.full);
    vocals16k = absIn(dir, v.data.low);
    if (v.cached) say("人声分离", true);
  }

  // 8. 声音解析：没有字幕时做语音检测 + 识别；有字幕时只按字幕时间段算声纹
  let audio: AudioResult | null = null;
  if (mix && opts.analyzer) {
    const analyzer = opts.analyzer;
    const cues = transcript.data.cues;
    const a = await step(
      dir,
      "audio",
      {
        mixKey,
        t: transcript.key,
        sep: opts.separate === "full",
        lang: opts.language,
        version,
        av: AUDIO_VERSION,
      },
      () =>
        analyzer.audio({
          mix: mix!,
          vocals: vocals16k,
          segments: cues.length ? cues : null,
          language: opts.language,
          threads: opts.threads,
        }),
    );
    audio = a.data;
    const voiced = audio.segments.filter((s) => s.embedding).length;
    const how = { subtitles: "按字幕", diarization: "按说话人分割", vad: "按停顿" }[audio.segmenter ?? "vad"];
    say(`台词 ${audio.segments.length} 句（${how}切句，${voiced} 句有声纹）`, a.cached);

    // 歌曲、纯配乐段（只导入一集也能认出片头片尾曲）：人脸检测之前加进排除段，这些帧不用送去检测
    if (opts.autoExclude && audio.tags) {
      const songs = musicRuns(audio.tags).filter(
        (r) => !excluded.some((o) => !facesOnly(o) && o.start <= r.start && o.end >= r.end),
      );
      for (const r of songs) say(`排除 ${clock(r.start)}–${clock(r.end)}：${REASON_LABEL[r.reason]}`, false);
      excluded = dropCovered([...excluded, ...songs]).sort((p, q) => p.start - q.start);
    }
  }

  // 9. 人脸检测与特征：排除段里的帧不送去检测；按帧缓存，改了排除段只补算新加进来的帧
  let faces: FaceDetection[] | null = null;
  let facesDropped = 0;
  const faceAnalyzer = opts.faceAnalyzer ?? opts.analyzer;
  if (faceAnalyzer) {
    const analyzer = faceAnalyzer;
    // 本地和服务端跑的是同一份代码时版本号相同，缓存可以互用
    const faceVersion = faceAnalyzer === opts.analyzer ? version : await faceAnalyzer.version();
    const facesDir = join(dir, "faces");
    const key = hash({
      v: PIPELINE_VERSION,
      fv: FACES_VERSION,
      f: frames.key,
      kind: opts.kind,
      min: opts.faceMinSize,
      score: opts.faceMinScore,
      sharp: opts.faceMinSharpness,
      version: faceVersion,
    });
    const file = join(dir, "faces.json");
    interface FacesCache {
      frames: Record<string, FaceDetection[]>;
      dropped: number;
    }
    let cache: FacesCache = { frames: {}, dropped: 0 };
    try {
      const saved = JSON.parse(await readFile(file, "utf8")) as { key: string; data: FacesCache };
      const first = Object.values(saved.data.frames).flat()[0];
      if (saved.key === key && saved.data.frames && (!first || existsSync(absIn(dir, first.crop))))
        cache = saved.data;
    } catch {
      // 没有缓存或已损坏：重算
    }
    if (Object.keys(cache.frames).length === 0) await clearDir(facesDir, /\.jpg$/);
    const wanted = frameList.filter((fr) => !inRanges(fr.t, excluded));
    const missing = wanted.filter((fr) => !(fr.id in cache.frames));
    if (missing.length > 0) {
      const result = await analyzer.faces({
        frames: missing.map((fr) => ({ id: fr.id, path: fr.path })),
        kind: opts.kind,
        crops_dir: facesDir,
        min_size: opts.faceMinSize,
        min_score: opts.faceMinScore,
        min_sharpness: opts.faceMinSharpness,
        threads: opts.threads,
      });
      for (const fr of missing) cache.frames[fr.id] = [];
      for (const d of result.detections) cache.frames[d.frame]!.push({ ...d, crop: relTo(dir, d.crop) });
      cache.dropped += result.dropped;
      await writeFile(file, JSON.stringify({ key, data: cache }), "utf8");
    }
    faces = wanted.flatMap((fr) => cache.frames[fr.id]!.map((d) => ({ ...d, crop: absIn(dir, d.crop) })));
    facesDropped = cache.dropped;
    const skipped = frameList.length - wanted.length;
    say(
      `人脸 ${faces.length} 个（检测 ${wanted.length} 帧` +
        (skipped ? `，排除段里 ${skipped} 帧没检测` : "") +
        (facesDropped ? `；模糊、太小或不像脸丢掉 ${facesDropped} 个` : "") +
        "）",
      missing.length === 0,
    );
  }

  return {
    number: ep.number,
    key,
    dir,
    video: ep.video,
    info,
    shots,
    frames: frameList,
    transcript: {
      ...transcript.data,
      file:
        transcript.data.file && transcript.data.source === "embedded"
          ? absIn(dir, transcript.data.file)
          : transcript.data.file,
    },
    mix,
    vocals,
    audio,
    faces,
    facesDropped,
    signatures,
    excluded,
  };
}
