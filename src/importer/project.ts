/**
 * 导入项目：一个目录对应一部原作，project.json 记着有哪些集、每集的视频和字幕。
 *
 * 目录结构（相对项目目录）：
 *   project.json                 原作信息与分集列表
 *   analysis/E01/…               每集的本地解析结果（逐步缓存，可以删掉重跑）
 *   00_source/source.json        汇总后的原作数据：台词、镜头、声纹聚类、人脸聚类
 *   00_source/{frames,faces,voices}/  代表帧、人脸小图、原声样本（原声仅限本地使用）
 *   01_extract/…                 分集梗概与设定抽取（对话模型）
 *   review.json                  人工校对：角色名、聚类绑定、台词修正，确认后才生成资产库
 *   02_bible/…                   资产库：设定图、音色
 *   import-report.html           导入报告
 */

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { type ExcludeSpec, mergeRanges } from "./exclude.ts";

export const PROJECT_FILE = "project.json";

export const ProjectEpisode = z.object({
  number: z.number().int(),
  video: z.string(), // 绝对路径
  subtitles: z.string().nullable().default(null), // 外挂字幕的绝对路径
  title: z.string().default(""),
  // 不属于正片的时间段（秒）：[起, 止]，止为 null 表示到片尾。人脸和台词都排除
  exclude: z.array(z.tuple([z.number(), z.number().nullable()])).default([]),
});
export type ProjectEpisode = z.infer<typeof ProjectEpisode>;

export const Project = z.object({
  version: z.literal(1).default(1),
  title: z.string(),
  kind: z.enum(["live_action", "animation"]),
  language: z.string().nullable().default(null), // 台词语言，如 zh / ja；空表示自动识别
  style: z.string().default("国漫动画风格"), // 真人原作生成设定图时的转绘风格
  // 自动排除首尾静止段（推广图等）、静止长镜头、多集重复的片头片尾曲和前情提要
  auto_exclude: z.boolean().default(true),
  episodes: z.array(ProjectEpisode).default([]),
});
export type Project = z.infer<typeof Project>;

export const VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".flv", ".ts", ".m4v", ".wmv"]);
export const SUBTITLE_EXTS = [".srt", ".ass", ".ssa", ".vtt"];

export const episodeKey = (n: number) => `E${String(n).padStart(2, "0")}`;

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** 一到九百九十九的中文数字。 */
export function chineseNumber(text: string): number | null {
  if (!/^[零〇一二两三四五六七八九十百]+$/.test(text)) return null;
  let total = 0;
  let digit = 0;
  for (const ch of text) {
    if (ch === "百") {
      total += (digit || 1) * 100;
      digit = 0;
    } else if (ch === "十") {
      total += (digit || 1) * 10;
      digit = 0;
    } else digit = CN_DIGITS[ch] ?? 0;
  }
  return total + digit || null;
}

// 分辨率、编码、年份等容易被误认成集数的数字
const NOT_EPISODE = new Set([264, 265, 360, 480, 540, 576, 720]);

/** 从文件名猜集数。猜不出返回 null。 */
export function episodeNumber(filename: string): number | null {
  const name = basename(filename, extname(filename));
  // 只有数字编号、其中有长 ID 的（B 站缓存 43101128762-1-192.mp4：视频 ID-分P-清晰度），看不出集数
  if (/^[\d_\-\s]+$/.test(name) && /\d{6,}/.test(name)) return null;
  const patterns: RegExp[] = [
    /S\d{1,2}\s*E(\d{1,3})(?!\d)/i,
    /第\s*(\d{1,3})\s*[集话話回]/,
    /(?:^|[^a-z])(?:EP?|episode)[\s._-]*(\d{1,3})(?!\d)/i,
    /\[(\d{1,3})(?:v\d)?\]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(name);
    if (m) return Number(m[1]);
  }
  const cn = /第\s*([零〇一二两三四五六七八九十百]+)\s*[集话話回]/.exec(name);
  if (cn) return chineseNumber(cn[1]!);
  // 兜底：独立的 1–3 位数字，取最后一个（"剧名 2 - 05" 是第 5 集）
  const plain = [...name.matchAll(/(?:^|[\s_.\-[(（【])(\d{1,3})(?:v\d)?(?=$|[\s_.\-\])）】])/gi)]
    .map((m) => Number(m[1]))
    .filter((n) => !NOT_EPISODE.has(n));
  return plain.length ? plain[plain.length - 1]! : null;
}

/** 视频旁边同名的字幕文件（剧名.srt、剧名.zh.ass、剧名.chs.srt…）。有多个时优先项目语言。 */
export async function findSubtitles(video: string, language: string | null): Promise<string | null> {
  const dir = dirname(video);
  const stem = basename(video, extname(video));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const found = names
    .filter((n) => n.startsWith(stem) && SUBTITLE_EXTS.includes(extname(n).toLowerCase()))
    .sort();
  if (found.length === 0) return null;
  const prefer = language?.startsWith("zh")
    ? /[.\-_](zh|chs|sc|chi|zho|cn|简|gb)/i
    : language
      ? new RegExp(`[.\\-_]${language}`, "i")
      : null;
  const best = (prefer && found.find((n) => prefer.test(n.slice(stem.length)))) || found[0]!;
  return join(dir, best);
}

/** 展开参数里的目录：目录下的视频文件按文件名排序。 */
export async function expandVideos(inputs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const input of inputs) {
    const p = resolve(input);
    if (!existsSync(p)) throw new Error(`找不到 ${input}`);
    const entries = await readdir(p, { withFileTypes: true }).catch(() => null);
    if (entries) {
      const videos = entries
        .filter((d) => d.isFile() && VIDEO_EXTS.has(extname(d.name).toLowerCase()))
        .map((d) => join(p, d.name))
        .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
      if (videos.length === 0) throw new Error(`${input} 里没有视频文件`);
      out.push(...videos);
    } else out.push(p);
  }
  return out;
}

/**
 * 把视频加进项目。集数从文件名猜；猜不出或重复时，按顺序接在已有集数后面。
 * 已在项目里的视频（同一路径）只更新字幕。返回提示信息。
 */
export async function addEpisodes(
  project: Project,
  videos: string[],
  { subtitles = [] as string[] } = {},
): Promise<string[]> {
  const notes: string[] = [];
  const guessed = videos.map((v) => episodeNumber(v));
  const taken = new Set(project.episodes.filter((ep) => !videos.includes(ep.video)).map((ep) => ep.number));
  const unique = guessed.every((n, i) => n !== null && guessed.indexOf(n) === i && !taken.has(n));
  let next = Math.max(0, ...project.episodes.map((ep) => ep.number)) + 1;
  if (!unique && videos.length > 1)
    notes.push("有的文件名里看不出集数（或集数重复），按文件顺序编号；不对的话改 project.json");

  for (const [i, video] of videos.entries()) {
    const subs = subtitles[i] ? resolve(subtitles[i]) : await findSubtitles(video, project.language);
    const existing = project.episodes.find((ep) => ep.video === video);
    if (existing) {
      if (subs) existing.subtitles = subs;
      continue;
    }
    const number = unique ? guessed[i]! : next;
    taken.add(number);
    next = Math.max(next, number + 1);
    project.episodes.push(ProjectEpisode.parse({ number, video, subtitles: subs }));
  }
  project.episodes.sort((a, b) => a.number - b.number);
  return notes;
}

export async function loadProject(dir: string): Promise<Project | null> {
  const file = join(dir, PROJECT_FILE);
  if (!existsSync(file)) return null;
  return Project.parse(JSON.parse(await readFile(file, "utf8")));
}

export async function saveProject(dir: string, project: Project): Promise<void> {
  await writeFile(join(dir, PROJECT_FILE), JSON.stringify(project, null, 2), "utf8");
}

/** 把命令行 --exclude 写进 project.json：指定集号的只改那一集，没指定的改所有集；none 清空。 */
export function applyExcludes(project: Project, specs: readonly ExcludeSpec[]): string[] {
  const notes: string[] = [];
  for (const spec of specs) {
    const targets =
      spec.episode === null ? project.episodes : project.episodes.filter((e) => e.number === spec.episode);
    if (targets.length === 0) throw new Error(`--exclude 指定的第 ${spec.episode} 集不在项目里`);
    for (const ep of targets) {
      if (spec.ranges === "none") {
        ep.exclude = [];
        continue;
      }
      const merged = mergeRanges(
        [...ep.exclude, ...spec.ranges].map(([start, end]) => ({
          start,
          end: end ?? Number.POSITIVE_INFINITY,
        })),
      );
      ep.exclude = merged.map((r) => [r.start, Number.isFinite(r.end) ? r.end : null]);
    }
    notes.push(
      `排除时间段已写进 project.json（${spec.episode === null ? "所有集" : `第 ${spec.episode} 集`}）`,
    );
  }
  return notes;
}
