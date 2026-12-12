/**
 * 汇总各集的解析结果，得到整部原作的 SourceWork：
 * - 声纹两级聚类，碎片按中心重分，再参考画面拆分、合并 → 说话人 SPK_0…（按总时长排序），每句台词的归属置信度；
 * - 排除不属于正片的时间段（广告、片头片尾曲、前情提要，见 exclude.ts），落在里面的台词和人脸不参与聚类；
 * - 人脸两级聚类 → FACE_0…（按出镜帧数排序），至少出现在 3 个采样帧、2 个镜头里；挑代表帧和人脸小图；
 * - 相似度略低于阈值、又从没同框的两个聚类，记为"可能是同一个人"，校对时参考；
 * - 说话人按提升度配人脸（linkFaces）；每句台词优先关联这个说话人配的脸；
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
  mainLanguage,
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
  /** 说话前后 0.5 秒内出现的人脸聚类 → 画面占比之和 */
  present: Map<string, number>;
  /** 长句的滑窗声纹和逐字时间（见 windowSpans） */
  windows: LineWindows | null;
  /** 按滑窗从一句里切出来的（切点可能差零点几秒，挑原声样本时排在后面） */
  piece?: boolean;
}

export interface LineWindows {
  size: number;
  starts: number[];
  vecs: Vec[];
  tokens: string[];
  tokenTimes: number[];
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

export interface FaceLink {
  face: string;
  /** 这个人说话时，这张脸在画面里的台词占比 */
  share: number;
  /** share ÷ 这张脸在所有台词里的出镜占比：大于 1 说明他说话时这张脸比平时更常出现 */
  lift: number;
}

/**
 * 说话人 ↔ 人脸：不能只数"说话时最常同框"——主角几乎每个镜头都在，按次数数会把一半的说话人都配给主角。
 * 看提升度：这个人说话时某张脸出现的比例，除以这张脸平时出现的比例（加平滑，句数少时不乱跳）。
 * 至少同框 minLines 句、占这个人台词的 minShare 以上才算；提升度都不到 minLift 时（比如独白配别人的画面），
 * 退回占比最高的脸，但占比要到 fallbackShare。
 * 几张脸提升度都很高（≥ strongLift）时选同框最多的：只在一场戏里出现的配角提升度会虚高
 * （燃堂对着高桥说了一场戏的话，高桥那张脸的提升度比燃堂自己的还高）。
 */
export function linkFaces(
  lines: readonly { cluster: string; present: ReadonlyMap<string, number> }[],
  { minLines = 2, minShare = 0.2, minLift = 1.3, fallbackShare = 0.4, prior = 1, strongLift = 2 } = {},
): Map<string, FaceLink> {
  const total = lines.length || 1;
  const base = new Map<string, number>();
  const per = new Map<string, { n: number; faces: Map<string, number> }>();
  for (const l of lines) {
    const c = per.get(l.cluster) ?? { n: 0, faces: new Map<string, number>() };
    c.n++;
    for (const f of l.present.keys()) {
      base.set(f, (base.get(f) ?? 0) + 1);
      c.faces.set(f, (c.faces.get(f) ?? 0) + 1);
    }
    per.set(l.cluster, c);
  }
  const out = new Map<string, FaceLink>();
  for (const [cluster, { n, faces }] of per) {
    let best: FaceLink | null = null;
    let common: FaceLink | null = null;
    for (const [face, k] of faces) {
      const share = k / n;
      const expected = (n * (base.get(face) ?? 0)) / total;
      const link = { face, share: round(share, 2), lift: round((k + prior) / (expected + prior), 2) };
      if (!common || share > common.share) common = link;
      if (k < minLines || share < minShare || link.lift < minLift) continue;
      const better = !best
        ? true
        : link.lift >= strongLift && best.lift >= strongLift
          ? share > best.share || (share === best.share && link.lift > best.lift)
          : link.lift > best.lift || (link.lift === best.lift && share > best.share);
      if (better) best = link;
    }
    const pick =
      best ??
      (common && common.share >= fallbackShare && faces.get(common.face)! >= minLines ? common : null);
    if (pick) out.set(cluster, pick);
  }
  return out;
}

/** 至少这么多句的声纹簇才当核心，更小的碎片按声纹重新分给最近的核心。 */
const SPEAKER_MIN_CORE = 3;
/** 和最近的核心中心相似度不到这么多的台词不硬分，记为未知。 */
const SPEAKER_ASSIGN_MIN = 0.35;

function centroidSum(group: readonly { vec: Vec | null }[]): Vec {
  const sum = new Float32Array(group[0]?.vec?.length ?? 0);
  for (const l of group) if (l.vec) addInto(sum, l.vec);
  return sum;
}

/**
 * 按中心重新分配（类似 k-means 的几轮迭代）：每句台词分给中心最近的簇，相似度不到 minSim 的不分；
 * 空了的簇去掉。groups 里的簇当初始中心，items 是所有要分的台词。
 */
export function reassign<T extends { vec: Vec | null }>(
  groups: readonly T[][],
  items: readonly T[],
  minSim: number,
  iterations = 4,
): T[][] {
  let current = groups.filter((g) => g.length > 0);
  for (let it = 0; it < iterations && current.length > 0; it++) {
    const cs = current.map((g) => normalize(centroidSum(g)));
    const next: T[][] = cs.map(() => []);
    for (const x of items) {
      if (!x.vec) continue;
      let best = -1;
      let bestS = minSim;
      cs.forEach((c, k) => {
        const s = dot(x.vec!, c);
        if (s >= bestS) {
          best = k;
          bestS = s;
        }
      });
      if (best >= 0) next[best]!.push(x);
    }
    const changed = next.some(
      (g, k) => g.length !== current[k]!.length || g.some((x, i) => x !== current[k]![i]),
    );
    current = next.filter((g) => g.length > 0);
    if (!changed) break;
  }
  return current;
}

/** 两分（2-means）：初始中心取离整体中心最远的一句、再取离它最远的一句。 */
export function bisect<T extends { vec: Vec | null }>(group: readonly T[], iterations = 10): [T[], T[]] {
  const items = group.filter((x) => x.vec);
  if (items.length < 2) return [[...items], []];
  const c = normalize(centroidSum(items));
  const far = (ref: Vec) => items.reduce((p, x) => (dot(x.vec!, ref) < dot(p.vec!, ref) ? x : p));
  const a0 = far(c);
  let ca = a0.vec!;
  let cb = far(a0.vec!).vec!;
  let parts: [T[], T[]] = [[], []];
  for (let it = 0; it < iterations; it++) {
    parts = [[], []];
    for (const x of items) (dot(x.vec!, ca) >= dot(x.vec!, cb) ? parts[0] : parts[1]).push(x);
    if (!parts[0].length || !parts[1].length) break;
    ca = normalize(centroidSum(parts[0]));
    cb = normalize(centroidSum(parts[1]));
  }
  return parts;
}

interface SpeakerLine {
  vec: Vec | null;
  cluster: string;
  present: Map<string, number>;
}

/** 按临时分组给台词打标签后配脸（提升度的基准用全部台词）。 */
function linksFor<T extends SpeakerLine>(groups: readonly T[][], all: readonly T[]): Map<number, FaceLink> {
  const saved = all.map((l) => l.cluster);
  for (const l of all) l.cluster = UNKNOWN_SPEAKER;
  groups.forEach((g, k) => {
    for (const l of g) l.cluster = `G${k}`;
  });
  const links = linkFaces(all.filter((l) => l.cluster !== UNKNOWN_SPEAKER));
  all.forEach((l, i) => {
    l.cluster = saved[i]!;
  });
  return new Map([...links].map(([id, link]) => [Number(id.slice(1)), link]));
}

/** 画面证据够强：配到的脸至少同框 minCount 句、占三成，提升度不低于 minLift。 */
const strongLink = (link: FaceLink | undefined, n: number, minLift = 1.5, minCount = 3): link is FaceLink =>
  !!link && link.lift >= minLift && link.share >= 0.3 && Math.round(link.share * n) >= minCount;

/**
 * 按画面拆：一簇对半分开后，两半各自配到不同的脸、提升度都不低于 minLift、两半声纹中心相似度低于 maxSim，就拆开。
 * 实测：母亲和照桥（两个女声）并成的一簇，两半声纹相似度 0.82，提升度 2.6 / 5.6；
 * 主角独白那簇两半相似度也是 0.82，但独白配的是别人的画面，提升度只有 1.2，靠 minLift 挡住。不拆小簇。
 */
export function splitByFaces<T extends SpeakerLine>(
  groups: readonly T[][],
  all: readonly T[],
  log: (m: string) => void = () => {},
  { minLines = 8, maxSim = 0.88, minLift = 2 } = {},
): T[][] {
  const out: T[][] = [];
  const queue = [...groups];
  while (queue.length) {
    const g = queue.shift()!;
    if (g.length < minLines) {
      out.push(g);
      continue;
    }
    const [a, b] = bisect(g);
    const sim = a.length && b.length ? dot(normalize(centroidSum(a)), normalize(centroidSum(b))) : 1;
    const others = [...out, ...queue];
    const links = linksFor([...others, a, b], all);
    const la = links.get(others.length);
    const lb = links.get(others.length + 1);
    if (
      sim < maxSim &&
      strongLink(la, a.length, minLift) &&
      strongLink(lb, b.length, minLift) &&
      la.face !== lb.face
    ) {
      log(
        `  声纹：${g.length} 句的一簇按画面拆成两簇（${la.face} ${a.length} 句 / ${lb.face} ${b.length} 句，声纹相似度 ${sim.toFixed(2)}）`,
      );
      queue.push(a, b);
    } else out.push(g);
  }
  return out;
}

/** 按画面合：两簇配到同一张脸（证据都够强）、声纹中心相似度不低于 minSim，合并。 */
export function mergeByFaces<T extends SpeakerLine>(
  groups: readonly T[][],
  all: readonly T[],
  log: (m: string) => void = () => {},
  { minSim = 0.6 } = {},
): T[][] {
  let current = groups.map((g) => [...g]);
  for (;;) {
    const links = linksFor(current, all);
    const cs = current.map((g) => normalize(centroidSum(g)));
    let best: [number, number, number] | null = null;
    for (let i = 0; i < current.length; i++) {
      for (let j = i + 1; j < current.length; j++) {
        const li = links.get(i);
        const lj = links.get(j);
        // 小簇同框句数少：提升度到 2 以上时，同框 2 句也算；8 句以下的小簇并进证据够强的大簇时，同框 1 句就行
        const ok = (l: FaceLink | undefined, n: number) => strongLink(l, n) || strongLink(l, n, 2, 2);
        const tiny = (l: FaceLink | undefined, n: number) => n < 8 && strongLink(l, n, 2, 1);
        const [ni, nj] = [current[i]!.length, current[j]!.length];
        const pass =
          (ok(li, ni) && ok(lj, nj)) || (ok(li, ni) && tiny(lj, nj)) || (tiny(li, ni) && ok(lj, nj));
        if (!pass || li!.face !== lj!.face) continue;
        const sim = dot(cs[i]!, cs[j]!);
        // 小簇的声纹本来就不稳，画面证据够强时声纹门槛放低一点
        const need = tiny(li, ni) || tiny(lj, nj) ? minSim - 0.05 : minSim;
        if (sim >= need && (!best || sim > best[2])) best = [i, j, sim];
      }
    }
    if (!best) return current;
    const [i, j, sim] = best;
    log(
      `  声纹：两簇（${current[i]!.length} 句 + ${current[j]!.length} 句）都配到 ${links.get(i)!.face}、声纹相似度 ${sim.toFixed(2)}，合并`,
    );
    current[i] = [...current[i]!, ...current[j]!];
    current = current.filter((_, k) => k !== j);
  }
}

/**
 * 小簇并进大簇：句数少于 maxLines 的簇，声纹中心和最近的大簇相似度不低于 minSim、
 * 又比第二近的高出 margin，就并过去。主角的旁白配的是别人的画面，按画面合并不了，碎片靠这一步收回；
 * 实测：主角旁白碎片和主角的中心相似度 0.77–0.80，母亲的碎片和母亲 0.71（比第二近的高 0.05）；
 * 真正的配角（幼儿园老师、小孩）和最近的大簇 0.69、和第二近的只差 0.01，留着。
 */
export function absorbSmall<T extends { vec: Vec | null }>(
  groups: readonly T[][],
  log: (m: string) => void = () => {},
  { maxLines = 8, minSim = 0.7, margin = 0.05 } = {},
): T[][] {
  const big = groups.filter((g) => g.length >= maxLines).map((g) => [...g]);
  const out: T[][] = [];
  if (big.length === 0) return groups.map((g) => [...g]);
  const cs = big.map((g) => normalize(centroidSum(g)));
  for (const g of groups) {
    if (g.length >= maxLines) continue;
    const c = normalize(centroidSum(g));
    const sims = cs.map((x, k) => [dot(c, x), k] as const).sort((p, q) => q[0] - p[0]);
    const [s1, k] = sims[0]!;
    const s2 = sims[1]?.[0] ?? -1;
    if (s1 >= minSim && s1 - s2 >= margin) {
      log(`  声纹：${g.length} 句的小簇并进 ${big[k]!.length} 句的一簇（声纹相似度 ${s1.toFixed(2)}）`);
      big[k]!.push(...g);
    } else out.push([...g]);
  }
  return [...big, ...out];
}

/**
 * 杂物簇：各个角色的短喊叫、识别成乱码的句子凑成的一簇——句子短（中位数不到 maxMedian 秒）、配不上脸
 * （提升度不到 1.5）。不当成一个人：每句按声纹分给最近的大簇（相似度不低于 minSim），分不了的记为未知。
 */
export function dissolveJunk<T extends SpeakerLine & { start: number; end: number }>(
  groups: readonly T[][],
  all: readonly T[],
  log: (m: string) => void = () => {},
  { minLines = 8, maxMedian = 1.6, minSim = 0.55 } = {},
): T[][] {
  const links = linksFor(groups, all);
  const median = (g: readonly T[]) => {
    const d = g.map((l) => l.end - l.start).sort((a, b) => a - b);
    return d[Math.floor(d.length / 2)] ?? 0;
  };
  const junk = new Set(
    groups
      .map((g, k) => [g, k] as const)
      .filter(([g, k]) => g.length >= minLines && median(g) < maxMedian && (links.get(k)?.lift ?? 0) < 1.5)
      .map(([, k]) => k),
  );
  if (!junk.size) return groups.map((g) => [...g]);
  const keep = groups.filter((_, k) => !junk.has(k)).map((g) => [...g]);
  const cores = keep.map((g, k) => [k, g] as const).filter(([, g]) => g.length >= SPEAKER_MIN_CORE);
  const cs = cores.map(([k, g]) => [k, normalize(centroidSum(g))] as const);
  for (const k of junk) {
    const g = groups[k]!;
    let moved = 0;
    for (const l of g) {
      if (!l.vec) continue;
      let best = -1;
      let bestS = minSim;
      for (const [i, c] of cs) {
        const sim = dot(l.vec, c);
        if (sim >= bestS) {
          best = i;
          bestS = sim;
        }
      }
      if (best >= 0) {
        keep[best]!.push(l);
        moved++;
      }
    }
    log(
      `  声纹：${g.length} 句的一簇句子短（中位数 ${median(g).toFixed(1)} 秒）、配不上脸，多半是各人的喊叫和杂音，` +
        `不当成一个人：${moved} 句分给最近的说话人，${g.length - moved} 句记为未知`,
    );
  }
  return keep;
}

/**
 * 按画面拉回：配脸证据不够的簇（比如"男声大喊"——声纹模型把喊叫的说话方式也当成了音色）里，
 * 一句台词说话时画面里正好有另一个说话人配的脸（那个说话人的画面证据够强），声纹和那个说话人也不低于 minSim，
 * 就拉过去。主角独白配的是别人的画面、本身配脸证据弱，不当拉回的目标。
 */
export function pullByFaces<T extends SpeakerLine>(
  groups: readonly T[][],
  all: readonly T[],
  log: (m: string) => void = () => {},
  { minSim = 0.55 } = {},
): T[][] {
  const out = groups.map((g) => [...g]);
  const links = linksFor(out, all);
  const targets = out
    .map((g, k) => [k, links.get(k), normalize(centroidSum(g))] as const)
    .filter(([k, l]) => strongLink(l, out[k]!.length, 2));
  if (!targets.length) return out;
  out.forEach((g, k) => {
    if (strongLink(links.get(k), g.length) || targets.some(([t]) => t === k)) return;
    const stay: T[] = [];
    let moved = 0;
    for (const l of g) {
      let best: [number, number] | null = null;
      if (l.vec) {
        for (const [t, link, c] of targets) {
          if (!l.present.has(link!.face)) continue;
          const sim = dot(l.vec, c);
          if (sim >= minSim && (!best || sim > best[1])) best = [t, sim];
        }
      }
      if (best) {
        out[best[0]]!.push(l);
        moved++;
      } else stay.push(l);
    }
    if (moved) {
      log(
        `  声纹：${g.length} 句的一簇配不上脸，其中 ${moved} 句说话时画面里是别的说话人、声纹也接近，拉过去`,
      );
      out[k] = stay;
    }
  });
  return out.filter((g) => g.length > 0);
}

/** 配脸证据够强：提升度 ≥ 1.5、同框占比 ≥ 0.3、至少 2 句同框（不到 3 句的小簇 1 句就行）。 */
export function reliableLink(link: FaceLink | undefined, n: number): boolean {
  return strongLink(link, n, 1.5, n < SPEAKER_MIN_CORE ? 1 : 2);
}

/**
 * 收尾：配脸证据不够、又不是主角（台词最多的那个）的弱簇，不当成一个人留下。
 * 1. 整簇声纹中心明显像某个可靠说话人（≥ mergeSim，且比第二像的高出 margin）：整簇并过去（同一个人的碎片）；
 * 2. 否则逐句：声纹和某个可靠说话人 ≥ minSim 的归过去（实测 0.6 时只有一半分对，0.7 以上基本都对）；
 *    说话时画面里有某个可靠说话人配的脸、他也是声纹最像的（或只差 tie 以内），且不低于 lineSim，归他；
 * 3. 剩下的记为未知，交给人校对——几个人的喊叫凑成的簇，硬当成一个"角色"比留空更糟。
 * 可靠 = 主角，或配脸证据够强（见 reliableLink）。
 */
export function settleWeak<T extends SpeakerLine & { start: number; end: number }>(
  groups: readonly T[][],
  all: readonly T[],
  log: (m: string) => void = () => {},
  { minSim = 0.7, mergeSim = 0.68, margin = 0.05, lineSim = 0.4, tie = 0.03 } = {},
): T[][] {
  const out = groups.map((g) => [...g]);
  if (out.length < 2) return out;
  const links = linksFor(out, all);
  const seconds = (g: readonly T[]) => g.reduce((t, l) => t + l.end - l.start, 0);
  const lead = out.reduce((best, g, k) => (seconds(g) > seconds(out[best]!) ? k : best), 0);
  const reliable = (k: number) => k === lead || reliableLink(links.get(k), out[k]!.length);
  const targets = out.map((g, k) => [k, normalize(centroidSum(g))] as const).filter(([k]) => reliable(k));
  // 主角几乎每个镜头都在，画面证据只对其他人有用
  const faceOf = new Map(targets.filter(([k]) => k !== lead).map(([k]) => [k, links.get(k)?.face ?? ""]));
  const drop = new Set<number>();
  out.forEach((g, k) => {
    // 两三句的小簇谈不上"几个人混在一起"，留给最后的过滤（太短的记为未知）
    if (reliable(k) || g.length < SPEAKER_MIN_CORE) return;
    const ranked = (v: Vec) => targets.map(([t, c]) => [t, dot(v, c)] as const).sort((x, y) => y[1] - x[1]);
    const whole = ranked(normalize(centroidSum(g)));
    const [first, second] = whole;
    if (first && first[1] >= mergeSim && first[1] - (second?.[1] ?? 0) >= margin) {
      out[first[0]]!.push(...g);
      drop.add(k);
      log(
        `  声纹：配不上脸的一簇（${g.length} 句）整体声纹很像另一个说话人（${first[1].toFixed(2)}），并过去`,
      );
      return;
    }
    let byVoice = 0;
    let byFace = 0;
    for (const l of g) {
      const r = l.vec ? ranked(l.vec) : [];
      const top = r[0];
      if (top && top[1] >= minSim) {
        out[top[0]]!.push(l);
        byVoice++;
        continue;
      }
      const seen = r.find(
        ([t, sim]) => top && sim >= lineSim && sim >= top[1] - tie && l.present.has(faceOf.get(t) ?? "\0"),
      );
      if (seen) {
        out[seen[0]]!.push(l);
        byFace++;
      }
    }
    drop.add(k);
    log(
      `  声纹：配不上脸的一簇（${g.length} 句）不像同一个人，拆散：${byVoice} 句声纹很接近、${byFace} 句画面里正是声纹最像的人，` +
        `分过去；${g.length - byVoice - byFace} 句记为未知`,
    );
  });
  return out.filter((g, k) => !drop.has(k) && g.length > 0);
}

/** 滑窗切句的一段：label 是 centroids 的下标，-1 表示判断不了（记为未知）。 */
export interface WindowPiece {
  start: number;
  end: number;
  /** 这段的逐字范围 [from, to) */
  from: number;
  to: number;
  label: number;
  vec: Vec | null;
}

const BREAK_TOKENS = new Set([..."。、！？!?,.，…"]);

/**
 * 长句里换了人：每个滑窗和各说话人的声纹中心比，够像（≥ minSim）且比第二像的高出 margin 才算认出来；
 * 连续 minRun 个以上认成同一个人算一段。段和段的说话人不同、或只有一段但不是这句现在归的说话人，就按段切开，
 * 切点对齐到最近的标点（± snap 秒内）或字的边界。两头没认出来的部分超过 window 秒，单独成段、按平均声纹判断。
 * 声纹中心相似度 ≥ maxPair 的两个人短窗分不清，不在他们之间切。
 * 返回 null 表示不用动。
 */
export function windowSpans(
  w: LineWindows,
  line: { start: number; end: number },
  centroids: readonly Vec[],
  own: number,
  { minSim = 0.55, margin = 0.06, minRun = 3, snap = 1.0, minPiece = 0.8, restSim = 0.5, maxPair = 0.8 } = {},
): WindowPiece[] | null {
  const n = w.starts.length;
  if (n < minRun || !centroids.length || w.tokens.length < 2) return null;
  const hop = n > 1 ? w.starts[1]! - w.starts[0]! : w.size;
  const best = (v: Vec, floor: number, gap: number) => {
    let top = -1;
    let a = -1;
    let b = -1;
    centroids.forEach((c, i) => {
      const sim = dot(v, c);
      if (sim > a) {
        b = a;
        a = sim;
        top = i;
      } else if (sim > b) b = sim;
    });
    return a >= floor && a - b >= gap ? top : -1;
  };
  // 声纹中心本来就很像的两个人（比如照桥和母亲，0.83），短窗分不清，不在他们之间切
  const same = (a: number, b: number) =>
    a === b || (a >= 0 && b >= 0 && dot(centroids[a]!, centroids[b]!) >= maxPair);
  const labels = w.vecs.map((v) => {
    const k = best(v, minSim, margin);
    return own >= 0 && k >= 0 && same(k, own) ? own : k;
  });
  // 连续 minRun 个以上同一个人的窗 → 段；相邻同一个人的段合并
  const spans: { label: number; first: number; last: number }[] = [];
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && labels[j + 1] === labels[i]) j++;
    if (labels[i]! >= 0 && j - i + 1 >= minRun) {
      const prev = spans[spans.length - 1];
      if (prev && prev.label === labels[i]) prev.last = j;
      else spans.push({ label: labels[i]!, first: i, last: j });
    }
    i = j + 1;
  }
  if (!spans.length || (spans.length === 1 && spans[0]!.label === own)) return null;
  const center = (i: number) => w.starts[i]! + w.size / 2;
  // 段的边界（时间）和每段的人；两头没认出来的部分够长就单独成段（label 待定 = -2）
  const cuts: number[] = [];
  const who: number[] = [];
  const head = w.starts[spans[0]!.first]!;
  if (head - line.start >= w.size) {
    cuts.push(center(spans[0]!.first) - hop);
    who.push(-2);
  }
  spans.forEach((sp, k) => {
    if (k > 0) cuts.push((center(spans[k - 1]!.last) + center(sp.first)) / 2);
    who.push(sp.label);
  });
  const lastSpan = spans[spans.length - 1]!;
  if (line.end - (w.starts[lastSpan.last]! + w.size) >= w.size) {
    cuts.push(center(lastSpan.last) + hop);
    who.push(-2);
  }
  // 切点对齐到字：± snap 秒内有标点就切在标点后，否则切在最近的字前
  const tt = w.tokenTimes;
  const at: number[] = cuts.map((c) => {
    let pick = -1;
    let d = Infinity;
    for (let i = 1; i < tt.length; i++) {
      if (
        BREAK_TOKENS.has(w.tokens[i - 1]!.trim()) &&
        Math.abs(tt[i]! - c) <= snap &&
        Math.abs(tt[i]! - c) < d
      ) {
        pick = i;
        d = Math.abs(tt[i]! - c);
      }
    }
    if (pick < 0)
      for (let i = 1; i < tt.length; i++)
        if (Math.abs(tt[i]! - c) < d) {
          pick = i;
          d = Math.abs(tt[i]! - c);
        }
    return pick;
  });
  // 两个切点对齐到同一个字或倒序时，保持不递减（重复的切点在下面并掉）
  for (let k = 1; k < at.length; k++) at[k] = Math.max(at[k]!, at[k - 1]!);
  let pieces: WindowPiece[] = [];
  let from = 0;
  let start = line.start;
  at.forEach((i, k) => {
    pieces.push({ start, end: tt[i]!, from, to: i, label: who[k]!, vec: null });
    from = i;
    start = tt[i]!;
  });
  pieces.push({ start, end: line.end, from, to: w.tokens.length, label: who[who.length - 1]!, vec: null });
  // 太短或没字的段并进前一段（同一个人的相邻段也合并）
  const merged: WindowPiece[] = [];
  for (const p of pieces) {
    const prev = merged[merged.length - 1];
    if (prev && (p.to <= p.from || p.end - p.start < minPiece || p.label === prev.label)) {
      prev.end = p.end;
      prev.to = p.to;
      if (prev.label === -2) prev.label = p.label;
    } else if (p.to > p.from) merged.push({ ...p });
  }
  pieces = merged;
  if (pieces[0] && pieces[0].end - pieces[0].start < minPiece && pieces.length > 1) {
    const [a, b] = pieces;
    b!.start = a!.start;
    b!.from = a!.from;
    pieces.shift();
  }
  // 每段的平均声纹；待定的段按平均声纹判断
  for (const p of pieces) {
    const sum = new Float32Array(w.vecs[0]?.length ?? 0);
    let k = 0;
    w.starts.forEach((s, i) => {
      if (s >= p.start - 0.05 && s + w.size <= p.end + 0.05) {
        addInto(sum, w.vecs[i]!);
        k++;
      }
    });
    if (!k) {
      // 段比一个窗还短：用中心最近的窗
      const mid = (p.start + p.end) / 2;
      let near = 0;
      w.starts.forEach((s, i) => {
        if (Math.abs(s + w.size / 2 - mid) < Math.abs(w.starts[near]! + w.size / 2 - mid)) near = i;
      });
      addInto(sum, w.vecs[near]!);
      k = 1;
    }
    p.vec = normalize(sum);
    if (p.label === -2) p.label = p.vec ? best(p.vec, restSim, 0.04) : -1;
  }
  // 待定段判断完后，相邻同一个人的再合并
  const final: WindowPiece[] = [];
  for (const p of pieces) {
    const prev = final[final.length - 1];
    if (prev && (prev.label === p.label || (own >= 0 && same(prev.label, p.label)))) {
      const a = prev.end - prev.start;
      const b = p.end - p.start;
      if (prev.vec && p.vec) {
        const sum = new Float32Array(prev.vec.length);
        prev.vec.forEach((x, i) => {
          sum[i] = x * a + p.vec![i]! * b;
        });
        prev.vec = normalize(sum);
      }
      prev.end = p.end;
      prev.to = p.to;
    } else final.push(p);
  }
  if (final.length === 1 && (final[0]!.label === own || (own >= 0 && same(final[0]!.label, own))))
    return null;
  return final;
}

/**
 * 按滑窗把一句里换了人的台词切开（见 windowSpans），各段分给认出来的说话人；认不出的记为未知。
 * 整句都认成另一个人的，直接改归过去。lines 里原句换成切开后的几句。
 */
function splitByWindows(
  groups: Line[][],
  lines: Line[],
  log: (m: string) => void,
  presentOf: (l: Line, start: number, end: number) => Map<string, number>,
): Line[][] {
  const out = groups.map((g) => [...g]);
  const cores = out.map((g, k) => [k, g] as const).filter(([, g]) => g.length >= SPEAKER_MIN_CORE);
  const centroids = cores.map(([, g]) => normalize(centroidSum(g)));
  const groupOf = new Map<Line, number>();
  out.forEach((g, k) => {
    for (const l of g) groupOf.set(l, k);
  });
  let cut = 0;
  let moved = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const l = lines[idx]!;
    if (!l.windows) continue;
    const g = groupOf.get(l);
    const own = cores.findIndex(([k]) => k === g);
    const pieces = windowSpans(l.windows, l, centroids, own);
    if (!pieces) continue;
    if (g !== undefined) out[g] = out[g]!.filter((x) => x !== l);
    if (pieces.length === 1) {
      const p = pieces[0]!;
      if (p.label >= 0) out[cores[p.label]![0]]!.push(l);
      moved++;
      continue;
    }
    const made = pieces.map((p, k) => {
      const text = cleanAsrText(l.windows!.tokens.slice(p.from, p.to).join("").replaceAll("▁", " ").trim());
      const piece: Line = {
        ...l,
        id: `${l.id}-${k + 1}`,
        start: round(p.start),
        end: round(p.end),
        text,
        vec: p.vec,
        windows: null,
        piece: true,
        present: presentOf(l, p.start, p.end),
      };
      if (p.label >= 0) out[cores[p.label]![0]]!.push(piece);
      return piece;
    });
    lines.splice(idx, 1, ...made);
    idx += made.length - 1;
    cut++;
  }
  if (cut || moved)
    log(`  声纹：按长句滑窗，${cut} 句中间换了人、切开；${moved} 句整句其实是另一个人的，改归过去`);
  return out.filter((g) => g.length > 0);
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
          windows: s.windows
            ? {
                size: s.windows.size,
                starts: s.windows.starts,
                vecs: s.windows.vecs.map((v) => toVec(v)),
                tokens: s.windows.tokens,
                tokenTimes: s.windows.token_times,
              }
            : null,
          snr: s.snr_db,
          speech_prob: s.speech_prob,
          lang: s.lang,
        }))
      : a.transcript.cues.map((c) => ({
          ...c,
          emotion: null,
          vec: null,
          windows: null,
          snr: null,
          speech_prob: null,
          lang: null,
        }));
    const mainLang = a.audio ? mainLanguage(a.audio.segments.map((s) => s.lang)) : null;
    const skip = lineExcluded(a);
    raw.forEach((r, i) => {
      // 编号先按原始顺序给，排除段改了也不影响其他台词的 ID
      if (inRanges((r.start + r.end) / 2, skip)) {
        droppedLines.set(a.number, (droppedLines.get(a.number) ?? 0) + 1);
        return;
      }
      if (!r.text.trim()) return;
      // 字幕给的台词不过滤（字幕作者已经挑过），只过滤语音识别出来的
      const drop = asr ? lineDrop(r, mainLang) : null;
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
        present: new Map(),
      });
    });
  }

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
  // 台词 ↔ 人脸：先记下说话前后 0.5 秒内出现的人脸聚类；再按说话人整体看配哪张脸（提升度，见 linkFaces）；
  // 每句台词的人脸：这个说话人配的脸在画面里就用它，否则用画面占比最大的
  const frameTimes = new Map(analyses.map((a) => [a, a.frames.map((f) => f.t)] as const));
  const presentOf = (a: EpisodeAnalysis, start: number, end: number) => {
    const out = new Map<string, number>();
    const times = frameTimes.get(a)!;
    for (let k = lowerBound(times, start - 0.5); k < a.frames.length && times[k]! <= end + 0.5; k++) {
      for (const [id, area] of perFrame.get(a.frames[k]!.id) ?? []) out.set(id, (out.get(id) ?? 0) + area);
    }
    return out;
  };
  for (const l of lines) l.present = presentOf(l.ep, l.start, l.end);
  // ------------------------------------------------------------ 声纹聚类
  // 1. 每集平均链接聚类，再跨集合并（clusterBatches）
  // 2. 碎片重分：至少 minCore 句的簇当核心，所有台词按声纹重新分给最近的核心（迭代几轮）。
  //    配乐底下的声纹比较散，平均链接会把同一个人切出很多两三句的碎片；按中心分配能把它们收回来
  // 3. 按画面拆：音色相近的两个人（比如两个女声）会并成一簇；对半分开后两半配到不同的脸、声纹也有差别就拆开
  // 4. 按画面合：两簇配到同一张脸、声纹也接近，合并
  const voiced = analyses.map((a) => lines.filter((l) => l.ep === a && l.vec));
  const speakerLabels = clusterBatches(
    voiced.map((ls) => ls.map((l) => l.vec!)),
    opts.speakerThreshold,
  );
  const raw = new Map<number, Line[]>();
  voiced.forEach((ls, b) => {
    ls.forEach((l, i) => {
      const label = speakerLabels[b]![i]!;
      raw.set(label, [...(raw.get(label) ?? []), l]);
    });
  });
  const allVoiced = voiced.flat();
  const rawGroups = [...raw.values()];
  // 分不到任何核心的台词（台词少的配角、路人）留在原来的小簇里
  const keepLeftovers = (gs: Line[][]) => {
    const taken = new Set(gs.flat());
    const rest = rawGroups.map((g) => g.filter((l) => !taken.has(l))).filter((g) => g.length > 0);
    return [...gs, ...rest];
  };
  let groups = keepLeftovers(
    reassign(
      rawGroups.filter((g) => g.length >= SPEAKER_MIN_CORE),
      allVoiced,
      SPEAKER_ASSIGN_MIN,
    ),
  );
  groups = splitByFaces(groups, lines, opts.log);
  groups = mergeByFaces(groups, lines, opts.log);
  const cores = groups.filter((g) => g.length >= SPEAKER_MIN_CORE);
  groups = absorbSmall(keepLeftovers(reassign(cores, allVoiced, SPEAKER_ASSIGN_MIN)), opts.log);
  groups = dissolveJunk(groups, lines, opts.log);
  groups = pullByFaces(groups, lines, opts.log);
  // 收回碎片、解散杂物簇后各簇的画面证据变了，再按画面拆、合一轮
  groups = mergeByFaces(splitByFaces(groups, lines, opts.log), lines, opts.log);
  groups = settleWeak(groups, lines, opts.log);
  groups = splitByWindows(groups, lines, opts.log, (l, start, end) => presentOf(l.ep, start, end));
  interface Spk {
    lines: Line[];
    seconds: number;
    sum: Vec;
  }
  for (const l of lines) l.cluster = UNKNOWN_SPEAKER;
  // 不到 3 句、合计又不到 4 秒的簇多半是噪声或误切的碎片，归到"未知"
  const speakers: Spk[] = groups
    .map((g) => ({
      lines: g,
      seconds: g.reduce((t, l) => t + l.end - l.start, 0),
      sum: centroidSum(g),
    }))
    .filter((s) => s.lines.length >= 3 || s.seconds >= 4)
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

  const faceLinks = linkFaces(lines.filter((l) => l.cluster !== UNKNOWN_SPEAKER));
  for (const l of lines) {
    const linked = faceLinks.get(l.cluster)?.face;
    if (linked && l.present.has(linked)) l.face = linked;
    else l.face = [...l.present].sort((p, q) => q[1] - p[1])[0]?.[0] ?? null;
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
      // 切出来的句子边界可能带进别人的半个字，排在完整的句子后面
      .map((l) => ({ l, pre: 0.6 * durationScore(l.end - l.start) + 0.4 * l.confidence - (l.piece ? 1 : 0) }))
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
        face_cluster: faceLinks.get(id)?.face ?? null,
        face_share: faceLinks.get(id)?.share ?? null,
        face_lift: faceLinks.get(id)?.lift ?? null,
        // 配脸证据不够、又不是主角：多半是几个人的喊叫、尖叫凑成的（声纹模型把喊叫的方式当成了音色），待人工确认
        uncertain:
          i > 0 && s.lines.length >= SPEAKER_MIN_CORE && !reliableLink(faceLinks.get(id), s.lines.length),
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
      `  判定不是对白、没收：${[...filteredBy].map(([k, n]) => `${LINE_DROP_LABEL[k]} ${n} 句`).join("，")}`,
    );
  if (source.merge_suggestions.length)
    opts.log(`  有 ${source.merge_suggestions.length} 对聚类可能是同一个人，见报告的"可能是同一个人"`);
  return source;
}
