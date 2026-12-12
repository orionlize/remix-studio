/** 阶段三：编剧。企划 → 大纲与分集梗概 → 分镜脚本 → 审稿。 */

import { writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  allShots,
  type Bible,
  EpisodePlan,
  type Fanwork,
  findCharacter,
  ReviewIssue,
  Scene,
  Script,
} from "../models.ts";
import { chatJson, Msg } from "../providers/base.ts";
import type { RunContext } from "./context.ts";
import * as prompts from "./prompts.ts";

const PlanResult = z.object({ outline: z.string(), episodes: z.array(EpisodePlan) });
const StoryboardResult = z.object({ scenes: z.array(Scene) });
const ReviewResult = z.object({
  redline_passed: z.boolean(),
  summary: z.string(),
  issues: z.array(ReviewIssue),
});

/** 给编剧模型看的设定集摘要。 */
export function bibleBrief(bible: Bible): string {
  const lines = [
    `世界观：${bible.world.summary}`,
    "规则：",
    ...bible.world.rules.map((r) => `- ${r}`),
    "角色：",
  ];
  for (const c of bible.characters) {
    const p = c.persona;
    const looks = c.looks.map((lk) => `${lk.id}=${lk.name}`).join("、");
    lines.push(
      `- ${c.id}｜${c.name}：${p.personality}；说话风格：${p.speech_style}；` +
        `口头禅：${p.catchphrases.join("、") || "无"}；原作结局时：${p.status_at_end}；造型：${looks}`,
    );
  }
  lines.push("场景：", ...bible.locations.map((loc) => `- ${loc.id}｜${loc.name}：${loc.description}`));
  lines.push("原作关键事件：", ...bible.events.map((e) => `- 第${e.episode}集：${e.summary}`));
  return lines.join("\n");
}

/** 模型写出的角色、造型、场景 ID 必须都在资产库里，否则下游出图找不到参考。 */
export function checkReferences(bible: Bible, scenes: Scene[]): void {
  const chars = new Map(bible.characters.map((c) => [c.id, new Set(c.looks.map((lk) => lk.id))]));
  const locs = new Set(bible.locations.map((loc) => loc.id));
  const errors: string[] = [];
  for (const scene of scenes) {
    if (!locs.has(scene.location)) errors.push(`${scene.id}：未知场景 ${scene.location}`);
    for (const shot of scene.shots) {
      for (const sc of shot.characters) {
        const looks = chars.get(sc.id);
        if (!looks) errors.push(`${shot.id}：未知角色 ${sc.id}`);
        else if (!looks.has(sc.look)) errors.push(`${shot.id}：角色 ${sc.id} 没有造型 ${sc.look}`);
      }
      for (const line of shot.lines) {
        if (!chars.has(line.speaker)) errors.push(`${shot.id}：未知说话人 ${line.speaker}`);
      }
    }
  }
  if (errors.length) throw new Error(`分镜引用了资产库里没有的内容：\n${errors.join("\n")}`);
}

export async function writeScript(ctx: RunContext, bible: Bible, fanwork: Fanwork): Promise<Script> {
  const stage = "编剧";
  const llm = ctx.providers.llm;
  const brief = bibleBrief(bible);

  const r1 = await chatJson(
    llm,
    [
      Msg.system(prompts.PLAN_FANWORK),
      Msg.user(`## 设定集\n${brief}\n\n## 二创企划\n${JSON.stringify(fanwork, null, 1)}`),
    ],
    { reasoningEffort: "high" },
  );
  ctx.ledger.chat(stage, "大纲与分集梗概", r1.result);
  const plan = PlanResult.parse(r1.data);

  const r2 = await chatJson(
    llm,
    [
      Msg.system(prompts.STORYBOARD),
      Msg.user(
        `## 设定集\n${brief}\n\n## 画幅\n${fanwork.aspect}\n\n## 分集梗概\n${JSON.stringify(plan, null, 1)}`,
      ),
    ],
    { reasoningEffort: "high" },
  );
  ctx.ledger.chat(stage, "分镜脚本", r2.result);
  const { scenes } = StoryboardResult.parse(r2.data);
  checkReferences(bible, scenes);

  const r3 = await chatJson(
    llm,
    [
      Msg.system(prompts.REVIEW_SCRIPT),
      Msg.user(`## 设定集\n${brief}\n\n## 分镜\n${scenes.map((s) => JSON.stringify(s)).join("\n")}`),
    ],
    { reasoningEffort: "medium" },
  );
  ctx.ledger.chat(stage, "审稿（OOC / 连贯性 / 节奏 / 红线）", r3.result);
  const review = ReviewResult.parse(r3.data);

  const script = Script.parse({
    fanwork,
    outline: plan.outline,
    episodes: plan.episodes,
    scenes,
    review: review.issues,
    review_summary: review.summary,
    redline_passed: review.redline_passed,
  });
  await ctx.saveJson("03_script/script.json", script);
  await writeFile(ctx.path("03_script/storyboard.md"), storyboardMarkdown(bible, script), "utf8");
  const shots = allShots(script);
  ctx.log(
    `  ${scenes.length} 场 ${shots.length} 镜，预估 ${shots.reduce((t, s) => t + s.duration, 0).toFixed(1)} 秒；` +
      `审稿意见 ${review.issues.length} 条，红线检查${review.redline_passed ? "通过" : "未通过"}`,
  );
  return script;
}

/** 人读的分镜表（需求文档 §6 的字段）。 */
export function storyboardMarkdown(bible: Bible, script: Script): string {
  const rows = [
    `# 《${script.fanwork.title}》分镜表\n`,
    "| 镜号 | 时长 | 景别 | 角度 | 运镜 | 画面 | 角色 | 台词 | 音效 | 节奏 |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const shot of allShots(script)) {
    const chars = shot.characters.map((c) => `${findCharacter(bible, c.id).name}：${c.action}`).join("、");
    const lines = shot.lines
      .map(
        (ln) => `${findCharacter(bible, ln.speaker).name}：${ln.text}（${ln.delivery || ln.emotion || ""}）`,
      )
      .join("<br>");
    rows.push(
      `| ${shot.id} | ${shot.duration.toFixed(1)}s | ${shot.shot_size} | ${shot.angle} | ${shot.camera} ` +
        `| ${shot.description} | ${chars} | ${lines} | ${shot.sfx ?? ""} | ${shot.beat ?? ""} |`,
    );
  }
  return `${rows.join("\n")}\n`;
}
