/**
 * 演示：模拟原作《雨夜剑歌》→ 二创补结局《剑契未断》，离线跑完整条流水线。
 *
 * 流水线代码和真实运行完全一样，只是各项能力由 MockProvider 提供。
 * 把 Providers 换成 MiniMaxProvider 就是真实调用。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as draw from "../media/draw.ts";
import * as ffmpeg from "../media/ffmpeg.ts";
import { Fanwork, SourceWork } from "../models.ts";
import { RunContext } from "../pipeline/context.ts";
import { buildBible, extractStory } from "../pipeline/extract.ts";
import { drawComic, makeAnimatic, makeFinal } from "../pipeline/render.ts";
import { writeReports } from "../pipeline/report.ts";
import { writeScript } from "../pipeline/script.ts";
import { MockProvider } from "../providers/mock/provider.ts";

export const FIXTURES = join(import.meta.dirname, "fixtures");
const MARKER = "run.json";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

export function replies(): Record<string, unknown> {
  const folder = join(FIXTURES, "replies");
  return Object.fromEntries(
    readdirSync(folder)
      .filter((f) => f.endsWith(".json"))
      .map((f) => [f.slice(0, -".json".length), fixture(`replies/${f}`)]),
  );
}

/** 只清理上一次演示的输出，避免误删别的目录。 */
async function prepareDir(out: string): Promise<void> {
  if (existsSync(out) && (await readdir(out)).length > 0) {
    if (!existsSync(join(out, MARKER))) {
      throw new Error(`${out} 不是空目录，也不是之前的演示输出，换一个输出目录`);
    }
    await rm(out, { recursive: true, force: true });
  }
  await mkdir(out, { recursive: true });
}

/** 画模拟的原片代表帧。真实流程里它们来自人脸聚类挑出的原片截图。 */
async function sourceFrames(ctx: RunContext, source: SourceWork): Promise<void> {
  const spec = fixture("frames.json") as Record<string, { color: string; scene: string; label: string }[]>;
  for (const cluster of source.face_clusters) {
    for (const [i, frame] of (spec[cluster.id] ?? []).entries()) {
      const path = ctx.path(`00_source/frames/${cluster.id}-${i + 1}.png`);
      await draw.savePng(draw.sourceFrame(draw.hexRgb(frame.color), frame.scene, frame.label), path);
      cluster.frames.push(ctx.rel(path));
    }
  }
  await ctx.saveJson("00_source/source.json", source);
}

export interface DemoOptions {
  log?: (message: string) => void;
  pollInterval?: number;
}

export async function runDemo(outDir: string, { log = console.log, pollInterval = 0.05 }: DemoOptions = {}) {
  const out = resolve(outDir);
  ffmpeg.ensureFfmpeg();
  if (!draw.cjkFontPath()) log("提示：没找到中文字体，画面里的中文会显示成方块");
  await prepareDir(out);
  await writeFile(join(out, MARKER), "{}", "utf8");

  const mock = new MockProvider(join(out, ".mock"), replies());
  const ctx = new RunContext({
    root: out,
    providers: { llm: mock, tts: mock, voice: mock, image: mock, video: mock },
    log,
    pollInterval,
  });
  const source = SourceWork.parse(fixture("source.json"));
  const fanwork = Fanwork.parse(fixture("fanwork.json"));
  const timings: Record<string, number> = {};

  const step = async <T>(name: string, title: string, fn: () => Promise<T>): Promise<T> => {
    log(title);
    const started = performance.now();
    const result = await fn();
    timings[name] = Math.round((performance.now() - started) / 10) / 100;
    return result;
  };

  log(`模拟原作《${source.title}》→ 二创《${fanwork.title}》，输出到 ${out}`);
  await sourceFrames(ctx, source);
  const extracted = await step("原作解析", "[1/6] 原作解析：台词绑定角色、梳理设定", () =>
    extractStory(ctx, source),
  );
  const bible = await step("资产库", "[2/6] 资产库：角色设定图 + 音色", () =>
    buildBible(ctx, source, extracted),
  );
  const script = await step("编剧", "[3/6] 编剧：大纲 → 分镜 → 审稿", () => writeScript(ctx, bible, fanwork));
  ctx.approve("审批① 剧本", { auto: true, note: `${script.review.length} 条审稿意见未处理` });
  await step("漫画稿", "[4/6] 漫画稿：逐格低清出图 + 排版", () => drawComic(ctx, bible, script));
  ctx.approve("审批② 构图与表演", { auto: true });
  await step("样片", "[5/6] 样片：配音 → 回填时长 → 动态分镜", () => makeAnimatic(ctx, bible, script));
  ctx.approve("审批③ 节奏与时长", { auto: true });
  await step("成片", "[6/6] 成片：高清关键帧 → 图生视频 → 后期", () => makeFinal(ctx, bible, script));

  await ctx.ledger.save(join(out, "ledger.json"));
  await ctx.saveJson(MARKER, {
    source: source.title,
    fanwork: fanwork.title,
    provider: mock.name,
    timings_s: timings,
    gates: ctx.gates,
  });
  await rm(join(out, ".mock"), { recursive: true, force: true });
  const { full, compact } = await writeReports(out);

  log("\n成本估算（假设单价，见 src/pipeline/ledger.ts）：");
  for (const [stage, cost] of ctx.ledger.byStage()) log(`  ${stage.padEnd(6, "　")} $${cost.toFixed(3)}`);
  log(`  ${"合计".padEnd(6, "　")} $${ctx.ledger.total().toFixed(3)}`);
  log(`\n报告：${full}\n精简版（内嵌缩略图，可单独分享）：${compact}`);
  return out;
}
