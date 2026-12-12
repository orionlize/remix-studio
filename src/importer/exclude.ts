/**
 * 排除不属于正片的时间段，免得广告、片头片尾曲混进角色和台词：
 * - 手动：project.json 每集的 exclude（命令行 --exclude 写进去），人脸和台词都排除；
 * - 首尾静止段：上传者在片头片尾拼的推广图、赞助商卡，是一串画面不动的镜头（合计 60 秒以上），都排除；
 * - 静止长镜头：30 秒以上画面不动，只排除人脸（台词保留，可能是旁白配静图）；
 * - 多集重复的片段：片头曲、片尾曲（三集以上都有，或两集里出现在相近位置）每集都排除；
 *   前情提要（只和另一集重复、位置不同）只在后一集排除。
 * - 歌曲和纯配乐段：声音事件标签里连续 30 秒以上音乐为主、几乎没人说话（只导入一集也认得出片头片尾曲），
 *   人脸和台词都排除；不到 30 秒的不排除整段，只在汇总时丢掉其中说话概率很低的"台词"（歌词、配乐被误识别）。
 *
 * 画面比对用每个采样帧的 32×18 灰度缩略图（签名），差异 = 平均绝对差 / 255。
 */

export const SIG_W = 32;
export const SIG_H = 18;

export type ExcludeReason = "manual" | "static_edge" | "static_shot" | "opening_ending" | "recap" | "song";

export interface ExcludedRange {
  start: number;
  end: number;
  reason: ExcludeReason;
}

export const REASON_LABEL: Record<ExcludeReason, string> = {
  manual: "手动排除",
  static_edge: "首尾静止段（推广图、赞助商卡等）",
  static_shot: "静止长镜头（只排除人脸）",
  opening_ending: "片头曲 / 片尾曲",
  recap: "前情提要",
  song: "片头曲 / 片尾曲 / 插曲（音乐为主、没人说话）",
};

/** 只排除人脸、保留台词的原因。 */
export const facesOnly = (r: ExcludedRange) => r.reason === "static_shot";

export interface SigFrame {
  t: number;
  sig: Uint8Array;
}

/** 两张缩略图的差异（0–1）。 */
export function sigDiff(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length / 255;
}

const mean = (a: Uint8Array) => a.reduce((s, x) => s + x, 0) / a.length;

/** 几乎纯色的画面（黑场、白场）：跟什么都像，不参与比对。 */
export function isFlat(a: Uint8Array): boolean {
  const m = mean(a);
  let v = 0;
  for (const x of a) v += (x - m) ** 2;
  return Math.sqrt(v / a.length) < 6;
}

// ---------------------------------------------------------------------------
// 时间段
// ---------------------------------------------------------------------------

/** "90"、"1:30"、"1:02:03"、"1:30.5" → 秒。 */
export function parseClock(text: string): number {
  const parts = text.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) {
    throw new Error(`时间格式不对：${text}（写成 90、1:30 或 1:02:03）`);
  }
  return parts.reduce((s, p) => s * 60 + Number(p), 0);
}

export type Range = [start: number, end: number | null];

export interface ExcludeSpec {
  episode: number | null; // null 表示所有集
  ranges: Range[] | "none"; // none 表示清空
}

/**
 * 命令行 --exclude 的写法：[集号=]起-止[,起-止…]，止可以省略（到片尾），起可以省略（从片头）；
 * 写 none 清空。例：`24:30-`、`3=0-1:30,22:10-`、`3=none`。
 */
export function parseExcludeSpec(spec: string): ExcludeSpec {
  const m = /^\s*(?:(\d+)\s*=)?\s*(.+)$/.exec(spec);
  if (!m) throw new Error(`--exclude 格式不对：${spec}`);
  const episode = m[1] ? Number(m[1]) : null;
  const body = m[2]!.trim();
  if (body === "none") return { episode, ranges: "none" };
  const ranges = body.split(",").map((part): Range => {
    const r = /^\s*([\d:.]*)\s*-\s*([\d:.]*)\s*$/.exec(part);
    if (!r || (!r[1] && !r[2]))
      throw new Error(`--exclude 的时间段格式不对：${part}（写成 起-止，如 0-1:30 或 24:30-）`);
    const start = r[1] ? parseClock(r[1]) : 0;
    const end = r[2] ? parseClock(r[2]) : null;
    if (end !== null && end <= start) throw new Error(`--exclude 的时间段结束早于开始：${part}`);
    return [start, end];
  });
  return { episode, ranges };
}

/** 合并重叠的时间段（同一原因）。 */
export function mergeRanges<T extends { start: number; end: number }>(ranges: readonly T[], gap = 0): T[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: T[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + gap) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** 去掉被别的整段排除（台词和人脸都排除）完全盖住的段，免得报告里重复列。 */
export function dropCovered(ranges: readonly ExcludedRange[]): ExcludedRange[] {
  return ranges.filter(
    (r) =>
      !ranges.some(
        (o) =>
          o !== r &&
          !facesOnly(o) &&
          o.start <= r.start &&
          o.end >= r.end &&
          (facesOnly(r) || o.reason !== r.reason),
      ),
  );
}

export function inRanges(t: number, ranges: readonly { start: number; end: number }[]): boolean {
  return ranges.some((r) => t >= r.start && t < r.end);
}

// ---------------------------------------------------------------------------
// 静止镜头
// ---------------------------------------------------------------------------

/**
 * 每个镜头是否静止：镜头里至少 3 个采样帧，相邻帧差异的中位数低于 maxMotion。
 * 实测：插进片尾的推广图 0.004–0.008，正片里动的镜头 0.02 以上，口型动的对话镜头 0.01 左右。
 */
export function staticShots(
  shots: readonly { start: number; end: number }[],
  frames: readonly SigFrame[],
  maxMotion = 0.01,
): boolean[] {
  return shots.map((s) => {
    const inside = frames.filter((f) => f.t >= s.start && f.t < s.end);
    if (inside.length < 3) return false;
    const diffs = inside
      .slice(1)
      .map((f, i) => sigDiff(inside[i]!.sig, f.sig))
      .sort((a, b) => a - b);
    return diffs[Math.floor(diffs.length / 2)]! < maxMotion;
  });
}

/**
 * 首尾静止段：从片头（片尾）往里数，连续的静止镜头（中间夹的短于 maxGap 秒的转场也算进去），
 * 合计不少于 minRun 秒就整段排除。
 */
export function staticEdges(
  shots: readonly { start: number; end: number }[],
  still: readonly boolean[],
  { minRun = 60, maxGap = 3 } = {},
): ExcludedRange[] {
  const out: ExcludedRange[] = [];
  const scan = (order: number[]) => {
    let edge: number | null = null; // 静止段里离片中最近的一个静止镜头
    for (const i of order) {
      const s = shots[i]!;
      if (still[i]) edge = i;
      else if (s.end - s.start > maxGap) break;
    }
    return edge;
  };
  const idx = shots.map((_, i) => i);
  const head = scan(idx);
  if (head !== null) {
    const end = shots[head]!.end;
    const span = end - shots[0]!.start;
    const stillSeconds = idx
      .filter((i) => i <= head && still[i])
      .reduce((s, i) => s + shots[i]!.end - shots[i]!.start, 0);
    if (span >= minRun && stillSeconds >= minRun * 0.8)
      out.push({ start: shots[0]!.start, end, reason: "static_edge" });
  }
  const tail = scan(idx.reverse());
  if (tail !== null) {
    const start = shots[tail]!.start;
    const last = shots[shots.length - 1]!.end;
    const stillSeconds = shots
      .map((s, i) => (i >= tail && still[i] ? s.end - s.start : 0))
      .reduce((a, b) => a + b, 0);
    if (last - start >= minRun && stillSeconds >= minRun * 0.8)
      out.push({ start, end: last, reason: "static_edge" });
  }
  return mergeRanges(out);
}

/** 静止长镜头（只排除人脸）。 */
export function staticLongShots(
  shots: readonly { start: number; end: number }[],
  still: readonly boolean[],
  minLength = 30,
): ExcludedRange[] {
  return shots
    .filter((s, i) => still[i] && s.end - s.start >= minLength)
    .map((s) => ({ start: s.start, end: s.end, reason: "static_shot" as const }));
}

// ---------------------------------------------------------------------------
// 歌曲、纯配乐、非台词
// ---------------------------------------------------------------------------

export interface TagTimeline {
  hop: number;
  window: number;
  speech: readonly number[];
  music: readonly number[];
}

/**
 * 音乐为主、没人说话的连续段：每个窗口说话概率低于 maxSpeech、音乐概率不低于 minMusic，
 * 中间断开不超过 maxGap 秒（歌里的间奏、一两句旁白）也连起来，合计不少于 minRun 秒。
 * 实测（日本动画）：片头片尾曲说话概率 0.02–0.08、音乐 0.5–0.7；有配乐的对白说话概率 0.3 以上。
 */
export function musicRuns(
  tags: TagTimeline,
  { maxSpeech = 0.15, minMusic = 0.3, minRun = 30, maxGap = 4 } = {},
): ExcludedRange[] {
  const out: ExcludedRange[] = [];
  let start: number | null = null;
  let last = 0; // 最近一个音乐窗口的结束
  const close = () => {
    if (start !== null && last - start >= minRun) out.push({ start, end: last, reason: "song" });
    start = null;
  };
  tags.speech.forEach((sp, i) => {
    const t = i * tags.hop;
    const isMusic = sp < maxSpeech && (tags.music[i] ?? 0) >= minMusic;
    if (!isMusic) {
      if (start !== null && t - last > maxGap) close();
      return;
    }
    if (start === null) start = t;
    last = t + tags.window;
  });
  close();
  return out;
}

/** 识别出来的"台词"其实是歌词、配乐、音效：这句时间里说话概率太低。 */
export const MIN_SPEECH_PROB = 0.12;

/** 电视台的赞助商播报（"この番組は、ご覧のスポンサーの提供で…"、"本节目由…赞助播出"）。 */
const SPONSOR = /(スポンサー|ご覧の).{0,8}(提供|お送り)|本节目由|本節目由|赞助播出|贊助播出/;

export type LineDrop = "non_speech" | "off_language" | "sponsor";

export const LINE_DROP_LABEL: Record<LineDrop, string> = {
  non_speech: "不是对白（歌词、配乐、音效、只认出标点的喊叫）",
  off_language: "和全集语种不一致的短句（多半是音乐、音效被识别成了外语）",
  sponsor: "赞助商播报",
};

/** 一集的主语种：有语种标签的句子里占八成以上的那个；没有就是 null（双语、多语种作品不按语种过滤）。 */
export function mainLanguage(langs: readonly (string | null | undefined)[]): string | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const l of langs) {
    if (!l || l === "nospeech") continue;
    counts.set(l, (counts.get(l) ?? 0) + 1);
    total++;
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= total * 0.8 ? top[0] : null;
}

export function lineDrop(
  line: { text: string; speech_prob?: number | null; lang?: string | null; start?: number; end?: number },
  mainLang: string | null = null,
): LineDrop | null {
  if (line.speech_prob != null && line.speech_prob < MIN_SPEECH_PROB) return "non_speech";
  if (line.lang === "nospeech") return "non_speech";
  // 只认出了标点（喊叫、喘气、音效）
  if (!/[\p{L}\p{N}]/u.test(line.text)) return "non_speech";
  // 日语动画里冒出来的 "The."、"再一更神奥"：3 秒以下、语种和全集不一致
  const short = line.start != null && line.end != null && line.end - line.start < 3;
  if (mainLang && line.lang && line.lang !== mainLang && short) return "off_language";
  if (SPONSOR.test(line.text.replace(/\s+/g, ""))) return "sponsor";
  return null;
}

// ---------------------------------------------------------------------------
// 多集重复片段
// ---------------------------------------------------------------------------

export interface SigEpisode {
  number: number;
  duration: number;
  frames: SigFrame[];
}

interface Indexed {
  t: number;
  sig: Uint8Array;
  mean: number;
  coarse: Float32Array; // 8×6 块均值，先粗比再细比
  flat: boolean;
}

function index(frames: readonly SigFrame[]): Indexed[] {
  const bw = SIG_W / 8;
  const bh = SIG_H / 6;
  return frames.map((f) => {
    const coarse = new Float32Array(48);
    for (let y = 0; y < SIG_H; y++)
      for (let x = 0; x < SIG_W; x++)
        coarse[Math.floor(y / bh) * 8 + Math.floor(x / bw)]! += f.sig[y * SIG_W + x]!;
    for (let k = 0; k < 48; k++) coarse[k]! /= bw * bh;
    return { t: f.t, sig: f.sig, mean: mean(f.sig), coarse, flat: isFlat(f.sig) };
  });
}

/** b 里和 a 的每一帧相似的帧的时间。块均值差是逐像素差的下界，粗比过不了的一定不像。 */
function matches(a: Indexed[], b: Indexed[], maxDiff: number): number[][] {
  const limit = maxDiff * 255;
  const byMean = b.filter((x) => !x.flat).sort((p, q) => p.mean - q.mean);
  const means = byMean.map((x) => x.mean);
  return a.map((x) => {
    if (x.flat) return [];
    const out: number[] = [];
    let lo = 0;
    let hi = means.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (means[mid]! < x.mean - limit) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < byMean.length && byMean[k]!.mean <= x.mean + limit; k++) {
      const y = byMean[k]!;
      let c = 0;
      for (let i = 0; i < 48; i++) c += Math.abs(x.coarse[i]! - y.coarse[i]!);
      if (c / 48 > limit) continue;
      if (sigDiff(x.sig, y.sig) <= maxDiff) out.push(y.t);
    }
    return out;
  });
}

export interface RepeatRun {
  start: number; // a 里的时间
  end: number;
  offset: number; // b 里的时间 = a 里的时间 + offset
}

/**
 * a、b 两集之间重复的片段：按时间差投票找候选偏移，再沿 a 的时间轴扫，
 * 断开不超过 maxGap 秒、长度不少于 minRun 秒、命中帧占比不低于 minHit 的算一段。
 * 两集的采样时刻对不齐（差最多一个间隔），快切的画面会漏配，所以容忍断开、只要求部分命中。
 */
export function repeatRuns(
  a: readonly SigFrame[],
  b: readonly SigFrame[],
  { interval = 2, maxDiff = 0.05, minRun = 20, maxGap = 8, minHit = 0.35 } = {},
): RepeatRun[] {
  const ia = index(a);
  const ib = index(b);
  const m = matches(ia, ib, maxDiff);
  const tol = interval * 1.5;
  const votes = new Map<number, number>();
  m.forEach((ts, i) => {
    const seen = new Set<number>();
    for (const tb of ts) {
      const bin = Math.round((tb - ia[i]!.t) / interval);
      if (!seen.has(bin)) votes.set(bin, (votes.get(bin) ?? 0) + 1);
      seen.add(bin);
    }
  });
  const runs: RepeatRun[] = [];
  const minVotes = Math.max(3, Math.floor((minRun / interval) * minHit));
  for (const [bin, n] of votes) {
    if (n < minVotes) continue;
    const offset = bin * interval;
    let start: number | null = null;
    let last = 0;
    let hits = 0;
    let seen = 0; // 从段首到最近一次命中，非纯色的帧数
    let total = 0;
    const close = () => {
      if (start !== null && last - start + interval >= minRun && hits / Math.max(1, seen) >= minHit)
        runs.push({ start, end: last + interval, offset });
      start = null;
    };
    ia.forEach((x, i) => {
      const hit = m[i]!.some((tb) => Math.abs(tb - x.t - offset) <= tol);
      if (start !== null && !x.flat) total++;
      if (!hit) return;
      if (start !== null && x.t - last > maxGap) close();
      if (start === null) {
        start = x.t;
        hits = 0;
        total = 1;
      }
      last = x.t;
      hits++;
      seen = total;
    });
    close();
  }
  // 不同偏移找到的同一段合并
  return mergeRanges(runs.sort((p, q) => p.end - p.start - (q.end - q.start)).reverse());
}

/**
 * 所有集两两比对，给每集标出片头片尾曲和前情提要。
 * - 在三集以上出现过（和至少两集重复）→ 片头曲 / 片尾曲；
 * - 只和一集重复：两边在片中的相对位置相近（差 15% 以内）也当片头片尾曲；否则是前情提要，只排除后一集的。
 */
export function findRepeats(
  episodes: readonly SigEpisode[],
  opts: { interval?: number; maxDiff?: number; minRun?: number } = {},
): Map<number, ExcludedRange[]> {
  interface Hit {
    start: number;
    end: number;
    other: number;
    relA: number;
    relB: number;
  }
  const hits = new Map<number, Hit[]>(episodes.map((e) => [e.number, []]));
  for (let i = 0; i < episodes.length; i++) {
    for (let j = i + 1; j < episodes.length; j++) {
      const A = episodes[i]!;
      const B = episodes[j]!;
      for (const r of repeatRuns(A.frames, B.frames, opts)) {
        const mid = (r.start + r.end) / 2;
        const relA = mid / (A.duration || 1);
        const relB = (mid + r.offset) / (B.duration || 1);
        hits.get(A.number)!.push({ start: r.start, end: r.end, other: B.number, relA, relB });
        hits.get(B.number)!.push({
          start: r.start + r.offset,
          end: r.end + r.offset,
          other: A.number,
          relA: relB,
          relB: relA,
        });
      }
    }
  }
  const out = new Map<number, ExcludedRange[]>();
  for (const e of episodes) {
    const list = hits.get(e.number)!;
    const ranges: ExcludedRange[] = [];
    for (const h of list) {
      const overlapping = list.filter((x) => x.start < h.end && x.end > h.start);
      const others = new Set(overlapping.map((x) => x.other));
      if (others.size >= 2 || Math.abs(h.relA - h.relB) <= 0.15) {
        ranges.push({ start: h.start, end: h.end, reason: "opening_ending" });
      } else if (e.number > h.other) {
        ranges.push({ start: h.start, end: h.end, reason: "recap" });
      }
    }
    const oe = mergeRanges(ranges.filter((r) => r.reason === "opening_ending"));
    const recap = mergeRanges(ranges.filter((r) => r.reason === "recap")).filter(
      (r) => !oe.some((o) => o.start <= r.start && o.end >= r.end),
    );
    out.set(
      e.number,
      [...oe, ...recap].sort((p, q) => p.start - q.start),
    );
  }
  return out;
}
