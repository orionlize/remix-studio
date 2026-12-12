/**
 * 汇总各集的解析结果，得到整部原作的 SourceWork：
 * - 声纹两级聚类 → 说话人 SPK_0…（按总时长排序），每句台词的归属置信度；
 * - 排除不属于正片的时间段（广告、片头片尾曲、前情提要，见 exclude.ts），落在里面的台词和人脸不参与聚类；
 * - 人脸两级聚类 → FACE_0…（按出镜帧数排序），至少出现在 3 个采样帧、2 个镜头里；挑代表帧和人脸小图；
 * - 相似度略低于阈值、又从没同框的两个聚类，记为"可能是同一个人"，校对时参考；
 * - 每句台词关联同时出镜、画面占比最大的人脸聚类；
 * - 每个说话人挑 3–10 秒的原声样本，拼一段 10 秒以上的克隆参考音频（只能本地使用）。
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import * as draw from "../media/draw.ts";
import * as video from "../media/video.ts";
import {
  FaceCluster,
  type MergeSuggestion,
  SourceWork,
  SpeakerCluster,
  type Utterance,
  type VoiceSample,
} from "../models.ts";
import { clock } from "../pipeline/extract.ts";
import type { EpisodeAnalysis, SeparateMode } from "./analyze.ts";
import { addInto, clusterBatches, confidence, dot, normalize, toVec, type Vec } from "./cluster.ts";
import {
  dropCovered,
  type ExcludedRange,
  facesOnly,
  findRepeats,
  inRanges,
  LINE_DROP_LABEL,
  type LineDrop,
  lineDrop,
  REASON_LABEL,
} from "./exclude.ts";
import type { Project } from "./project.ts";
import type { Analyzer, FaceDetection } from "./types.ts";

export interface AssembleOptions {
  projectDir: string;
  speakerThreshold: number;
  faceThreshold: number;
  minFaceAppearances: number;
  minFaceShots: number;
  /** 多集比对找片头片尾曲、前情提要。 */
  autoExclude: boolean;
  separate: SeparateMode;
  analyzer: Analyzer | null;
  threads: number;
  samplesPerSpeaker: number;
  candidatesPerSpeaker: number;
  maxVoiceSpeakers: number;
  log: (message: string) => void;
}

export const UNKNOWN_SPEAKER = "SPK_?";

// SenseVoice 的情绪标签 → 配音用的情绪
const EMOTION: Record<string, string> = {
  NEUTRAL: "calm",
  HAPPY: "happy",
  SAD: "sad",
  ANGRY: "angry",
  FEARFUL: "fearful",
  DISGUSTED: "disgusted",
  SURPRISED: "surprised",
};

export const mapEmotion = (tag: string | null | undefined) =>
  tag ? (EMOTION[tag.toUpperCase()] ?? null) : null;

interface Line {
  ep: EpisodeAnalysis;
  id: string;
  start: number;
  end: number;
  text: string;
  emotion: string | null;
  vec: Vec | null;
  snr: number | null;
  cluster: string;
  confidence: number;
  face: string | null;
}

const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

/** 原声样本的时长得分：4–8 秒最好。 */
export function durationScore(d: number): number {
  if (d < 4) return Math.max(0, 1 - (4 - d) / 3);
  if (d > 8) return Math.max(0, 1 - (d - 8) / 8);
  return 1;
}

/** 样本总分：时长、信噪比（没有分离结果时按中等算）、说话人归属置信度。 */
export function sampleScore(duration: number, snr: number | null, conf: number): number {
  const snrScore = snr === null ? 0.5 : Math.min(1, Math.max(0, snr / 20));
  return round(0.4 * durationScore(duration) + 0.3 * snrScore + 0.3 * conf, 3);
}

/**
 * 从候选里挑样本：第一个优先平静语气（分数不低于最高分的 80%），其余优先不同情绪，再按分数补齐。
 */
export function pickSamples<T extends { score: number; emotion: string | null }>(
  cands: T[],
  count: number,
): T[] {
  const sorted = [...cands].sort((a, b) => b.score - a.score);
  if (sorted.length === 0) return [];
  const top = sorted[0]!.score;
  const calm = sorted.find((c) => (c.emotion === "calm" || c.emotion === null) && c.score >= top * 0.8);
  const picked: T[] = [calm ?? sorted[0]!];
  const emotions = new Set(picked.map((c) => c.emotion));
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (!picked.includes(c) && !emotions.has(c.emotion)) {
      picked.push(c);
      emotions.add(c.emotion);
    }
  }
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked;
}

/** 以人脸框为基准扩展出的区域：左右各 sx 倍宽，向上 up 倍高，向下 down 倍高。 */
export function expandBox(
  [x, y, w, h]: readonly number[],
  [W, H]: readonly number[],
  sx: number,
  up: number,
  down: number,
): [number, number, number, number] {
  const x0 = Math.max(0, Math.floor(x! - w! * sx));
  const y0 = Math.max(0, Math.floor(y! - h! * up));
  const x1 = Math.min(W!, Math.ceil(x! + w! * (1 + sx)));
  const y1 = Math.min(H!, Math.ceil(y! + h! * (1 + down)));
  return [x0, y0, x1, y1];
}

async function cropPortrait(frame: string, d: FaceDetection, out: string, maxSide = 768): Promise<void> {
  const pic = await draw.loadPicture(frame);
  const [x0, y0, x1, y1] = expandBox(d.box, [pic.width, pic.height], 1.2, 0.6, 3.0);
  const w = x1 - x0;
  const h = y1 - y0;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const c = draw.canvas([Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))]);
  c.getContext("2d").drawImage(pic, x0, y0, w, h, 0, 0, c.width, c.height);
  await writeFile(out, draw.toJpeg(c, 90));
}

async function clearMatching(dir: string, pattern: RegExp): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) if (pattern.test(name)) await rm(join(dir, name), { force: true });
}

// 中日文字符（含假名、长音符、全角标点）
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー々〆、。！？「」『』（）…・";
const CJK_GAP = new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, "gu");

/** 语音识别（SenseVoice 日语）按词加了空格："人 と は 違 って" → "人とは違って"。拉丁字母之间的空格保留。 */
export function cleanAsrText(text: string): string {
  return text.replace(CJK_GAP, "").trim();
}

/**
 * 可能是同一个人的聚类对：平均相似度在 [阈值 - margin, 阈值) 之间，且从没在同一帧出现过
 * （同一帧里的两张脸一定是两个人）。按相似度从高到低，最多 limit 对。
 * 实测（动画，阈值 0.65）：margin 放到 0.12 会列出 20 多对、大多是长得像的路人；0.05 以内的才多半是同一角色（如本人和 Q 版）。
 */
export function suggestMerges(
  clusters: readonly { id: string; sum: Vec; count: number; frames: ReadonlySet<string> }[],
  threshold: number,
  { margin = 0.05, limit = 10, kind = "face" as MergeSuggestion["kind"] } = {},
): MergeSuggestion[] {
  const out: MergeSuggestion[] = [];
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const a = clusters[i]!;
      const b = clusters[j]!;
      const sim = dot(a.sum, b.sum) / (a.count * b.count);
      if (sim < threshold - margin || sim >= threshold) continue;
      const [small, big] = a.frames.size < b.frames.size ? [a.frames, b.frames] : [b.frames, a.frames];
      if ([...small].some((f) => big.has(f))) continue;
      out.push({ kind, clusters: [a.id, b.id], similarity: round(sim, 3) });
    }
  }
  return out.sort((p, q) => q.similarity - p.similarity).slice(0, limit);
}

/** 有序数组里第一个 >= x 的位置。 */
function lowerBound(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export async function assemble(
  project: Project,
  analyses: EpisodeAnalysis[],
  opts: AssembleOptions,
): Promise<SourceWork> {
  const root = opts.projectDir;
  const rel = (p: string) => relative(root, p).split(sep).join("/");

  // ------------------------------------------------------------ 排除段
  const excluded = new Map<number, ExcludedRange[]>(analyses.map((a) => [a.number, [...a.excluded]]));
  if (opts.autoExclude && analyses.length >= 2) {
    const interval =
      analyses[0]!.frames.length > 1 ? analyses[0]!.frames[1]!.t - analyses[0]!.frames[0]!.t : 2;
    const repeats = findRepeats(
      analyses.map((a) => ({ number: a.number, duration: a.info.duration, frames: a.signatures })),
      { interval },
    );
    for (const a of analyses) {
      for (const r of repeats.get(a.number) ?? []) {
        opts.log(`  ${a.key} 排除 ${clock(r.start)}–${clock(r.end)}：${REASON_LABEL[r.reason]}`);
        excluded.get(a.number)!.push(r);
      }
      excluded.set(
        a.number,
        dropCovered(excluded.get(a.number)!).sort((p, q) => p.start - q.start),
      );
    }
  }
  const lineExcluded = (a: EpisodeAnalysis) => (excluded.get(a.number) ?? []).filter((r) => !facesOnly(r));
  const droppedLines = new Map<number, number>();
  // 不在排除段里、但判定不是对白的"台词"（歌词、配乐、赞助商播报）
  const filteredLines = new Map<number, number>();
  const filteredBy = new Map<LineDrop, number>();

  // ------------------------------------------------------------ 台词
  const lines: Line[] = [];
  for (const a of analyses) {
    const asr = a.transcript.source === "asr";
    const raw = a.audio
      ? a.audio.segments.map((s) => ({
          start: s.start,
          end: s.end,
          text: asr ? cleanAsrText(s.text) : s.text,
          emotion: mapEmotion(s.emotion),
          vec: s.embedding ? toVec(s.embedding) : null,
          snr: s.snr_db,
          speech_prob: s.speech_prob,
        }))
      : a.transcript.cues.map((c) => ({ ...c, emotion: null, vec: null, snr: null, speech_prob: null }));
    const skip = lineExcluded(a);
    raw.forEach((r, i) => {
      // 编号先按原始顺序给，排除段改了也不影响其他台词的 ID
      if (inRanges((r.start + r.end) / 2, skip)) {
        droppedLines.set(a.number, (droppedLines.get(a.number) ?? 0) + 1);
        return;
      }
      if (!r.text.trim()) return;
      // 字幕给的台词不过滤（字幕作者已经挑过），只过滤语音识别出来的
      const drop = asr ? lineDrop(r) : null;
      if (drop) {
        filteredLines.set(a.number, (filteredLines.get(a.number) ?? 0) + 1);
        filteredBy.set(drop, (filteredBy.get(drop) ?? 0) + 1);
        return;
      }
      lines.push({
        ...r,
        ep: a,
        id: `${a.key}-${String(i + 1).padStart(4, "0")}`,
        cluster: UNKNOWN_SPEAKER,
        confidence: 0,
        face: null,
      });
    });
  }

  // ------------------------------------------------------------ 声纹聚类
  const voiced = analyses.map((a) => lines.filter((l) => l.ep === a && l.vec));
  const speakerLabels = clusterBatches(
    voiced.map((ls) => ls.map((l) => l.vec!)),
    opts.speakerThreshold,
  );
  interface Spk {
    label: number;
    lines: Line[];
    seconds: number;
    sum: Vec;
  }
  const spk = new Map<number, Spk>();
  voiced.forEach((ls, b) => {
    ls.forEach((l, i) => {
      const label = speakerLabels[b]![i]!;
      let s = spk.get(label);
      if (!s) {
        s = { label, lines: [], seconds: 0, sum: new Float32Array(l.vec!.length) };
        spk.set(label, s);
      }
      s.lines.push(l);
      s.seconds += l.end - l.start;
      addInto(s.sum, l.vec!);
    });
  });
  // 只出现一次、又很短的簇多半是噪声或路人，归到"未知"
  const speakers = [...spk.values()]
    .filter((s) => s.lines.length >= 2 || s.seconds >= 4)
    .sort((a, b) => b.seconds - a.seconds);
  const centroids = speakers.map((s) => normalize(s.sum));
  speakers.forEach((s, i) => {
    for (const l of s.lines) {
      l.cluster = `SPK_${i}`;
      l.confidence = confidence(l.vec!, i, centroids, opts.speakerThreshold);
    }
  });
  const speakerSuggestions = suggestMerges(
    speakers.map((s, i) => ({
      id: `SPK_${i}`,
      sum: s.sum,
      count: s.lines.length,
      frames: new Set<string>(),
    })),
    opts.speakerThreshold,
    { kind: "speaker", margin: 0.06, limit: 5 },
  );

  // ------------------------------------------------------------ 人脸聚类
  interface Det {
    ep: EpisodeAnalysis;
    d: FaceDetection;
    t: number;
    frame: string;
    shot: number;
    vec: Vec;
  }
  const frameTime = new Map(analyses.flatMap((a) => a.frames.map((f) => [f.id, f] as const)));
  const shotOf = (a: EpisodeAnalysis, t: number) => {
    const i = lowerBound(
      a.shots.map((s) => s.start),
      t + 1e-6,
    );
    return Math.max(0, i - 1);
  };
  // 多集重复的片头片尾在解析时还不知道，这里再滤一遍
  const faceDets: Det[][] = analyses.map((a) => {
    const skip = excluded.get(a.number) ?? [];
    return (a.faces ?? []).flatMap((d) => {
      const f = frameTime.get(d.frame);
      if (!f || inRanges(f.t, skip)) return [];
      return [{ ep: a, d, t: f.t, frame: f.path, shot: shotOf(a, f.t), vec: toVec(d.embedding) }];
    });
  });
  const faceLabels = clusterBatches(
    faceDets.map((ds) => ds.map((x) => x.vec)),
    opts.faceThreshold,
  );
  const faceGroups = new Map<number, Det[]>();
  faceDets.forEach((ds, b) => {
    ds.forEach((x, i) => {
      const label = faceLabels[b]![i]!;
      faceGroups.set(label, [...(faceGroups.get(label) ?? []), x]);
    });
  });
  const appearances = (dets: Det[]) => new Set(dets.map((x) => x.d.frame)).size;
  // 同一个静止镜头里的几十帧只算一次出镜：要求出现在不同镜头里，插图、广告图、背景海报进不来
  const shotCount = (dets: Det[]) => new Set(dets.map((x) => `${x.ep.key}/${x.shot}`)).size;
  const faces = [...faceGroups.values()]
    .filter((dets) => appearances(dets) >= opts.minFaceAppearances && shotCount(dets) >= opts.minFaceShots)
    .sort((a, b) => appearances(b) - appearances(a));
  const faceSuggestions = suggestMerges(
    faces.map((dets, i) => {
      const sum = new Float32Array(dets[0]!.vec.length);
      for (const x of dets) addInto(sum, x.vec);
      return { id: `FACE_${i}`, sum, count: dets.length, frames: new Set(dets.map((x) => x.d.frame)) };
    }),
    opts.faceThreshold,
  );

  // 每帧里每个人脸聚类的画面占比
  const perFrame = new Map<string, Map<string, number>>();
  faces.forEach((dets, i) => {
    for (const x of dets) {
      const area = (x.d.box[2] * x.d.box[3]) / (x.d.size[0] * x.d.size[1] || 1);
      const m = perFrame.get(x.d.frame) ?? new Map<string, number>();
      m.set(`FACE_${i}`, (m.get(`FACE_${i}`) ?? 0) + area);
      perFrame.set(x.d.frame, m);
    }
  });
  // 台词 ↔ 人脸：说话前后 0.5 秒内的采样帧里，画面占比最大的人脸聚类
  for (const a of analyses) {
    const times = a.frames.map((f) => f.t);
    for (const l of lines) {
      if (l.ep !== a) continue;
      const total = new Map<string, number>();
      for (let k = lowerBound(times, l.start - 0.5); k < a.frames.length && times[k]! <= l.end + 0.5; k++) {
        for (const [id, area] of perFrame.get(a.frames[k]!.id) ?? [])
          total.set(id, (total.get(id) ?? 0) + area);
      }
      let best: string | null = null;
      let bestArea = 0;
      for (const [id, area] of total) {
        if (area > bestArea) {
          best = id;
          bestArea = area;
        }
      }
      l.face = best;
    }
  }

  // 代表帧和人脸小图
  const framesDir = join(root, "00_source", "frames");
  const cropsDir = join(root, "00_source", "faces");
  await clearMatching(framesDir, /^FACE_\d+-\d+\.jpg$/);
  await clearMatching(cropsDir, /^FACE_\d+-\d+\.jpg$/);
  const quality = (x: Det) => x.d.score * Math.min(1, Math.min(x.d.box[2], x.d.box[3]) / 120);
  const spread = (dets: Det[], count: number, gap: number) => {
    const chosen: Det[] = [];
    for (const x of [...dets].sort((p, q) => quality(q) - quality(p))) {
      if (chosen.length >= count) break;
      if (chosen.every((c) => c.ep !== x.ep || Math.abs(c.t - x.t) >= gap)) chosen.push(x);
    }
    return chosen;
  };
  const faceClusters: FaceCluster[] = [];
  for (const [i, dets] of faces.entries()) {
    const id = `FACE_${i}`;
    const portraits: string[] = [];
    for (const [k, x] of spread(dets, 4, 20).entries()) {
      const out = join(framesDir, `${id}-${k + 1}.jpg`);
      await cropPortrait(x.frame, x.d, out);
      portraits.push(rel(out));
    }
    const crops: string[] = [];
    for (const [k, x] of spread(dets, 8, 5).entries()) {
      const out = join(cropsDir, `${id}-${k + 1}.jpg`);
      await copyFile(x.d.crop, out);
      crops.push(rel(out));
    }
    faceClusters.push(
      FaceCluster.parse({
        id,
        appearances: appearances(dets),
        shots: shotCount(dets),
        frames: portraits,
        crops,
        episodes: [...new Set(dets.map((x) => x.ep.number))].sort((p, q) => p - q),
      }),
    );
  }

  // ------------------------------------------------------------ 原声样本
  const voicesDir = join(root, "00_source", "voices");
  await clearMatching(voicesDir, /^SPK_\d+-(\d+|ref)\.wav$/);
  const mode: SeparateMode = opts.analyzer ? opts.separate : "off";
  interface Cand {
    line: Line;
    file: string;
    snr: number | null;
    score: number;
    emotion: string | null;
  }
  const pickCandidates = (s: Spk) =>
    s.lines
      .filter((l) => l.end - l.start >= 2.5 && l.end - l.start <= 12 && [...l.text].length >= 2)
      .map((l) => ({ l, pre: 0.6 * durationScore(l.end - l.start) + 0.4 * l.confidence }))
      .sort((a, b) => b.pre - a.pre)
      .slice(0, opts.candidatesPerSpeaker)
      .map((x) => x.l);

  const voiceSpeakers = speakers.slice(0, opts.maxVoiceSpeakers);
  const candidates = new Map<Spk, Cand[]>();
  const pending: { input: string; output: string; meta: string }[] = [];
  for (const s of voiceSpeakers) {
    const list: Cand[] = [];
    for (const l of pickCandidates(s)) {
      const clipsDir = join(l.ep.dir, "clips");
      await mkdir(clipsDir, { recursive: true });
      const stem = join(clipsDir, `${Math.round(l.start * 1000)}-${Math.round(l.end * 1000)}`);
      let file: string;
      let snr: number | null = null;
      if (mode === "samples") {
        file = `${stem}.vocals.wav`;
        const meta = `${stem}.json`;
        if (existsSync(file) && existsSync(meta)) {
          snr = (JSON.parse(await readFile(meta, "utf8")) as { snr_db: number }).snr_db;
        } else {
          await video.cutClip(l.ep.video, l.start, l.end, `${stem}.wav`);
          pending.push({ input: `${stem}.wav`, output: file, meta });
        }
      } else if (mode === "full" && l.ep.vocals) {
        file = `${stem}.vocals.wav`;
        if (!existsSync(file)) await video.cutClip(l.ep.vocals, l.start, l.end, file, 44100, 1);
        snr = l.snr;
      } else {
        file = `${stem}.mix.wav`;
        if (!existsSync(file)) await video.cutClip(l.ep.video, l.start, l.end, file, 44100, 1);
      }
      list.push({ line: l, file, snr, score: 0, emotion: l.emotion });
    }
    candidates.set(s, list);
  }
  if (pending.length && opts.analyzer) {
    const seconds = Math.round(
      [...candidates.values()].flat().reduce((t, c) => t + (c.line.end - c.line.start), 0),
    );
    opts.log(`  人声分离：${pending.length} 段候选样本，约 ${seconds} 秒音频（CPU 上大约同样久）`);
    const results = await opts.analyzer.separate(
      pending.map(({ input, output }) => ({ input, output })),
      opts.threads,
    );
    for (const [i, r] of results.entries()) {
      const p = pending[i]!;
      await writeFile(p.meta, JSON.stringify({ snr_db: r.snr_db, vocals_rms_db: r.vocals_rms_db }), "utf8");
      await rm(p.input, { force: true });
      for (const list of candidates.values()) {
        for (const c of list) if (c.file === p.output) c.snr = r.snr_db;
      }
    }
  }

  const speakerClusters: SpeakerCluster[] = [];
  for (const [i, s] of speakers.entries()) {
    const id = `SPK_${i}`;
    const list = candidates.get(s) ?? [];
    for (const c of list) c.score = sampleScore(c.line.end - c.line.start, c.snr, c.line.confidence);
    const chosen = pickSamples(list, opts.samplesPerSpeaker);
    const samples: VoiceSample[] = [];
    for (const [k, c] of chosen.entries()) {
      const out = join(voicesDir, `${id}-${k + 1}.wav`);
      await copyFile(c.file, out);
      samples.push({
        path: rel(out),
        episode: c.line.ep.number,
        start: round(c.line.start),
        end: round(c.line.end),
        text: c.line.text,
        emotion: c.emotion,
        snr_db: c.snr,
        score: c.score,
      });
    }
    // 克隆参考：按分数拼到 15 秒左右（不超过 30 秒），不足 10 秒就不拼
    let total = 0;
    const parts: [string, number, number][] = [];
    for (const c of [...list].sort((a, b) => b.score - a.score)) {
      const d = c.line.end - c.line.start;
      if (total >= 15 || total + d > 30) break;
      parts.push([c.file, 0, d]);
      total += d;
    }
    let reference: string | null = null;
    if (total >= 10) {
      const out = join(voicesDir, `${id}-ref.wav`);
      await video.joinAudio(parts, out);
      reference = rel(out);
    }
    speakerClusters.push(
      SpeakerCluster.parse({
        id,
        lines: s.lines.length,
        seconds: round(s.seconds, 1),
        episodes: [...new Set(s.lines.map((l) => l.ep.number))].sort((p, q) => p - q),
        samples,
        clone_reference: reference,
      }),
    );
  }

  // ------------------------------------------------------------ 汇总
  const utterances: Utterance[] = lines.map((l) => ({
    id: l.id,
    episode: l.ep.number,
    start: round(l.start),
    end: round(l.end),
    text: l.text,
    speaker_cluster: l.cluster,
    face_cluster: l.face,
    confidence: l.confidence,
    speaker: null,
    emotion: l.emotion,
    ignored: false,
  }));
  const titles = new Map(project.episodes.map((ep) => [ep.number, ep.title]));
  const source = SourceWork.parse({
    title: project.title,
    kind: project.kind,
    episodes: analyses.map((a) => ({
      number: a.number,
      title: titles.get(a.number) ?? "",
      video: a.video,
      duration: round(a.info.duration, 2),
      excluded: (excluded.get(a.number) ?? []).map((r) => ({
        start: round(r.start, 2),
        end: round(r.end, 2),
        reason: r.reason,
      })),
      excluded_lines: droppedLines.get(a.number) ?? 0,
      filtered_lines: filteredLines.get(a.number) ?? 0,
    })),
    utterances,
    face_clusters: faceClusters,
    speaker_clusters: speakerClusters,
    shots: analyses.flatMap((a) => {
      const skip = lineExcluded(a);
      return a.shots.flatMap((s, i) =>
        inRanges((s.start + s.end) / 2, skip)
          ? []
          : [
              {
                id: `${a.key}-S${String(i + 1).padStart(4, "0")}`,
                episode: a.number,
                start: s.start,
                end: s.end,
                keyframe: s.keyframe ? rel(s.keyframe) : null,
              },
            ],
      );
    }),
    merge_suggestions: [...faceSuggestions, ...speakerSuggestions],
  });
  await mkdir(join(root, "00_source"), { recursive: true });
  await writeFile(join(root, "00_source", "source.json"), JSON.stringify(source, null, 2), "utf8");
  const unknown = utterances.filter((u) => u.speaker_cluster === UNKNOWN_SPEAKER).length;
  const dropped = [...droppedLines.values()].reduce((a, b) => a + b, 0);
  opts.log(
    `  说话人 ${speakerClusters.length} 个，人脸 ${faceClusters.length} 个，台词 ${utterances.length} 句` +
      (unknown ? `（${unknown} 句太短或声纹不明，记为 ${UNKNOWN_SPEAKER}）` : "") +
      (dropped ? `；排除段里的台词 ${dropped} 句没收` : ""),
  );
  if (filteredBy.size)
    opts.log(
      `  判定不是对白、没收：` + [...filteredBy].map(([k, n]) => `${LINE_DROP_LABEL[k]} ${n} 句`).join("，"),
    );
  if (source.merge_suggestions.length)
    opts.log(`  有 ${source.merge_suggestions.length} 对聚类可能是同一个人，见报告的"可能是同一个人"`);
  return source;
}
