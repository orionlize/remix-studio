/**
 * 导入：视频 → 本地解析 → 汇总聚类 → 逐集概括 + 设定抽取 → 人工校对 → 资产库。
 *
 * 前两步只在本地跑（不花钱）；对话模型那一步之后停在 review.json，确认了才生成设定图和音色。
 * 每一步都有缓存，重跑同一条命令会从停下的地方继续。
 */

import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import * as ffmpeg from "../media/ffmpeg.ts";
import { Bible, type SourceWork } from "../models.ts";
import { type Providers, RunContext } from "../pipeline/context.ts";
import { buildBible, extractStory, summarizeEpisodes } from "../pipeline/extract.ts";
import { analyzeEpisode, hash, type SeparateMode } from "./analyze.ts";
import { assemble } from "./assemble.ts";
import type { ExcludeSpec } from "./exclude.ts";
import { addEpisodes, applyExcludes, expandVideos, loadProject, Project, saveProject } from "./project.ts";
import { RemoteAnalyzer } from "./remote.ts";
import { type ImportStage, writeImportReports } from "./report.ts";
import { applyReview, loadReview, proposeReview, type ReviewState } from "./review.ts";
import type { Analyzer, FaceAnalyzer } from "./types.ts";

export type Until = "analyze" | "extract" | "bible";
export type Kind = "live_action" | "animation";

export interface ImportOptions {
  projectDir: string;
  videos?: string[];
  subtitles?: string[];
  title?: string;
  kind?: Kind;
  language?: string | null;
  style?: string;
  separate?: SeparateMode;
  analyzer: Analyzer | null;
  /** 人脸检测与特征放到别处（另一台机器上的人脸服务）；不给就用 analyzer。 */
  faceAnalyzer?: FaceAnalyzer | null;
  /** 对话、出图、音色。只做本地解析（until=analyze）时可以不给；用到时才调用。 */
  providers?: Providers | (() => Providers) | null;
  until?: Until;
  approve?: boolean;
  threads?: number;
  sceneThreshold?: number;
  frameInterval?: number;
  speakerThreshold?: number;
  faceThreshold?: number;
  /** 命令行 --exclude，写进 project.json。 */
  exclude?: ExcludeSpec[];
  log?: (message: string) => void;
}

export interface ImportResult {
  stage: ImportStage;
  project: Project;
  source: SourceWork;
  bible: Bible | null;
  review: ReviewState | null;
  reports: { full: string; compact: string };
  warnings: string[];
}

/**
 * 默认阈值（见 docs/quickstart.md 的说明）。
 * 人脸：真人（SFace）在公开人脸上实测；动画（CCIP）在两部日本动画上实测：
 * 0.65（CCIP 官方判同一角色的阈值，差异 0.178）用平均链接聚类时，零星路人会一个接一个串成一大簇，
 * 还会混进主角的簇；0.72 时路人基本分开，主角只在画风差别大（Q 版、幼年）时拆开，靠"可能是同一个人"合并；
 * 检测分数 0.5、清晰度 150 以下的多是模糊、背景小人和误检。
 * 声纹：按说话人分割切句后，0.5 会把音色相近的两个女声并成一簇，0.58 会把同一个人拆开，取 0.55。
 */
export const DEFAULTS = {
  separate: "samples" as SeparateMode,
  sceneThreshold: 0.3,
  minShot: 0.6,
  frameInterval: 2,
  speakerThreshold: 0.55,
  faceThreshold: { live_action: 0.45, animation: 0.72 } as Record<Kind, number>,
  faceMinSize: 40,
  faceMinScore: { live_action: 0.8, animation: 0.5 } as Record<Kind, number>,
  faceMinSharpness: { live_action: 0, animation: 150 } as Record<Kind, number>,
  minFaceAppearances: 3,
  minFaceShots: 2,
};

async function openProject(opts: ImportOptions, log: (m: string) => void): Promise<Project> {
  const dir = opts.projectDir;
  await mkdir(dir, { recursive: true });
  let project = await loadProject(dir);
  if (!project) {
    if (!opts.kind)
      throw new Error("新项目需要指定原作类型：--kind animation（动画）或 --kind live_action（真人）");
    project = Project.parse({ title: opts.title ?? basename(dir), kind: opts.kind });
    log(`新建项目《${project.title}》：${dir}`);
  }
  if (opts.title) project.title = opts.title;
  if (opts.kind && opts.kind !== project.kind) {
    log(`原作类型改为 ${opts.kind}（人脸要重新解析）`);
    project.kind = opts.kind;
  }
  if (opts.language !== undefined) project.language = opts.language;
  if (opts.style) project.style = opts.style;
  if (opts.videos?.length) {
    const videos = await expandVideos(opts.videos);
    if (opts.subtitles?.length && opts.subtitles.length !== videos.length) {
      throw new Error(`--subs 给了 ${opts.subtitles.length} 个字幕，视频有 ${videos.length} 个，要一一对应`);
    }
    for (const note of await addEpisodes(project, videos, { subtitles: opts.subtitles }))
      log(`提示：${note}`);
  }
  if (project.episodes.length === 0) {
    throw new Error("项目里还没有视频：sc import <项目目录> <视频文件或目录…>");
  }
  if (opts.exclude?.length) for (const note of applyExcludes(project, opts.exclude)) log(note);
  await saveProject(dir, project);
  return project;
}

/** 打印人脸、声音模型实际用的设备；全在 CPU 上时提示怎么用上显卡或神经网络引擎。 */
async function logDevices(
  analyzer: Analyzer | null,
  faceAnalyzer: FaceAnalyzer | null,
  log: (m: string) => void,
): Promise<void> {
  const audio = (await analyzer?.devices?.())?.audio ?? null;
  const faces = faceAnalyzer ? ((await faceAnalyzer.devices?.())?.faces ?? null) : null;
  const parts = [faces && `人脸 ${faces}`, audio && `声音 ${audio}`].filter(Boolean);
  if (parts.length === 0) return;
  log(`推理设备：${parts.join("，")}`);
  if ([faces, audio].every((d) => !d || d === "cpu")) {
    log(
      "  提示：模型在 CPU 上跑。要用显卡或 Mac 的神经网络引擎，在有 NVIDIA 显卡的机器或 macOS 上起解析服务，" +
        "见 docs/quickstart.md 4.8（Linux 上包括 Asahi 都用不了神经网络引擎）",
    );
  }
}

export async function runImport(options: ImportOptions): Promise<ImportResult> {
  const opts = { ...options, projectDir: resolve(options.projectDir) };
  const log = opts.log ?? ((m: string) => console.log(m));
  const until = opts.until ?? "bible";
  const warnings: string[] = [];
  ffmpeg.ensureFfmpeg();

  const project = await openProject(opts, log);
  const root = opts.projectDir;
  const threads = opts.threads ?? 4;
  const separate = opts.separate ?? DEFAULTS.separate;
  const faceAnalyzer = opts.faceAnalyzer ?? opts.analyzer;
  if (!opts.analyzer) {
    log(
      faceAnalyzer
        ? "提示：没有启用声音解析（--analyzer none），只用字幕做台词，没有声纹和原声样本；人脸用人脸服务"
        : "提示：没有启用解析（--analyzer none），只用字幕做台词，没有声纹、人脸聚类和原声样本",
    );
  } else if (opts.analyzer instanceof RemoteAnalyzer) {
    // 先连一次：地址或令牌不对时马上报错，不用等抽帧、抽音频
    await opts.analyzer.version();
    log(`模型推理（声音、人声分离${opts.faceAnalyzer ? "" : "、人脸"}）用${opts.analyzer.name}`);
  }
  if (opts.faceAnalyzer) {
    await opts.faceAnalyzer.version();
    log(`人脸检测与特征用${opts.faceAnalyzer.name}`);
  }
  await logDevices(opts.analyzer, faceAnalyzer, log);

  // 1. 逐集解析
  log(`[1/4] 解析：${project.episodes.length} 集`);
  const analyses = [];
  for (const ep of project.episodes) {
    analyses.push(
      await analyzeEpisode(ep, root, {
        analyzer: opts.analyzer,
        faceAnalyzer,
        kind: project.kind,
        language: project.language,
        separate,
        threads,
        sceneThreshold: opts.sceneThreshold ?? DEFAULTS.sceneThreshold,
        minShot: DEFAULTS.minShot,
        frameInterval: opts.frameInterval ?? DEFAULTS.frameInterval,
        faceMinSize: DEFAULTS.faceMinSize,
        faceMinScore: DEFAULTS.faceMinScore[project.kind],
        faceMinSharpness: DEFAULTS.faceMinSharpness[project.kind],
        autoExclude: project.auto_exclude,
        log,
      }),
    );
  }

  // 2. 汇总：聚类、代表帧、原声样本
  log("[2/4] 汇总：声纹聚类、人脸聚类、原声样本");
  const source = await assemble(project, analyses, {
    projectDir: root,
    speakerThreshold: opts.speakerThreshold ?? DEFAULTS.speakerThreshold,
    faceThreshold: opts.faceThreshold ?? DEFAULTS.faceThreshold[project.kind],
    minFaceAppearances: DEFAULTS.minFaceAppearances,
    minFaceShots: DEFAULTS.minFaceShots,
    autoExclude: project.auto_exclude,
    separate,
    analyzer: opts.analyzer,
    threads,
    samplesPerSpeaker: 3,
    candidatesPerSpeaker: 4,
    maxVoiceSpeakers: 12,
    log,
  });
  const sourceHash = hash(source);

  const finish = async (stage: ImportStage, bible: Bible | null, review: ReviewState | null) => {
    const reports = await writeImportReports(root, stage);
    log(`\n导入报告：${reports.full}\n精简版（内嵌缩略图、不含音频）：${reports.compact}`);
    return { stage, project, source, bible, review, reports, warnings };
  };
  if (until === "analyze") return finish("analyzed", null, null);

  // 3. 对话模型：逐集概括 → 设定抽取 → 校对文件
  let providers: Providers | null | undefined;
  try {
    providers = typeof opts.providers === "function" ? opts.providers() : opts.providers;
    if (!providers) throw new Error("设定抽取需要对话模型");
  } catch (err) {
    // 本地解析可能跑了很久，先把结果和报告留下
    const reports = await writeImportReports(root, "analyzed");
    log(
      `本地解析已完成并缓存，报告：${reports.full}\n配置好 MINIMAX_API_KEY 后重跑同一条命令即可继续（或用 --until analyze 只做本地解析）`,
    );
    throw err;
  }
  const ctx = new RunContext({ root, providers, log });
  log("[3/4] 设定抽取：逐集概括 → 绑定角色、整理设定");
  const summaries = await summarizeEpisodes(ctx, source);
  const extracted = await extractStory(ctx, source, { summaries, cache: true });
  const state = await loadReview(root, proposeReview(source, extracted, sourceHash), {
    approve: opts.approve,
  });
  await ctx.ledger.append(join(root, "ledger.json"));
  ctx.ledger.entries.length = 0;

  if (state.status === "stale") {
    log(
      "  解析结果和 review.json 对不上（例如加了新集）。旧文件已备份为 review.bak.json，" +
        "按新结果重新生成了 review.json（保留了改过的角色名；逐句的修改需要对照备份重新改），请重新确认",
    );
  }
  if (until === "extract" || state.status !== "approved") {
    log(
      `\n请校对 ${state.path}：角色名、聚类绑定、待校对台词。\n` +
        `确认后把 approved 改成 true 再运行一次，或直接运行：pnpm sc import ${JSON.stringify(root)} --approve`,
    );
    return finish("review", null, state);
  }

  // 4. 资产库
  log("[4/4] 资产库：角色设定图 + 音色");
  const applied = applyReview(source, extracted, state.review);
  for (const w of applied.warnings) log(`  注意：${w}`);
  warnings.push(...applied.warnings);
  await ctx.saveJson("01_extract/source.json", applied.source);
  const biblePath = join(root, "02_bible", "bible.json");
  const previous = existsSync(biblePath) ? Bible.parse(JSON.parse(await readFile(biblePath, "utf8"))) : null;
  const bible = await buildBible(ctx, applied.source, applied.extracted, {
    kind: project.kind,
    style: project.style,
    previous,
  });
  await ctx.ledger.append(join(root, "ledger.json"));
  const withSamples = bible.characters.filter((c) => c.voice_samples.length).length;
  if (withSamples) {
    log(
      `  ${withSamples} 个角色附带了原声样本（00_source/voices）：仅限本地参考，` +
        "公开发布请用设计音色；克隆真人声音前确认已获授权",
    );
  }
  return finish("bible", bible, state);
}
