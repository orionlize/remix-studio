/**
 * 阶段一、二：原作解析 → 资产库。
 *
 * 本地解析（镜头切分、ASR、说话人分离、人脸聚类）的产物是 SourceWork。
 * 这里用"文本优先"的方式：先逐集概括（顺带推断聚类是谁），再把梗概、聚类统计和台词表交给对话模型，
 * 绑定角色、整理设定；最后为每个角色生成设定图和音色，存进资产库。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  Bible,
  Character,
  Location,
  Look,
  needsReview,
  Persona,
  type SourceWork,
  StoryEvent,
  type Utterance,
  type VoiceSample,
  World,
} from "../models.ts";
import { ContentPolicyError, chatJson, Msg } from "../providers/base.ts";
import { audioExt } from "../providers/media.ts";
import type { RunContext } from "./context.ts";
import * as prompts from "./prompts.ts";

export const PALETTE = ["#3b6ea5", "#b8475c", "#6a4f8f", "#3f8f6b", "#c07a2c", "#4a7f9e"];

export const ExtractedCharacter = z.object({
  id: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).default([]),
  persona: Persona,
  look: Look,
  voice_description: z.string(),
});
export type ExtractedCharacter = z.infer<typeof ExtractedCharacter>;

export const ExtractResult = z.object({
  speaker_bindings: z.record(z.string(), z.string()),
  face_bindings: z.record(z.string(), z.string()),
  unbound_notes: z.record(z.string(), z.string()).default({}),
  world: World,
  characters: z.array(ExtractedCharacter),
  locations: z.array(Location),
  events: z.array(StoryEvent),
});
export type ExtractResult = z.infer<typeof ExtractResult>;

export const EpisodeSummary = z.object({
  title: z.string().default(""),
  summary: z.string(),
  events: z
    .array(
      z.object({
        start: z.number().nullable().default(null),
        summary: z.string(),
        clusters: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  cluster_notes: z.record(z.string(), z.string()).default({}),
});
export type EpisodeSummary = z.infer<typeof EpisodeSummary>;

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);

export function clock(seconds: number): string {
  const s = Math.trunc(seconds);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const lineOf = (u: Utterance) =>
  `[${u.id}] E${u.episode} ${clock(u.start)} ${u.speaker_cluster}/${u.face_cluster ?? "-"}` +
  `（置信度 ${u.confidence.toFixed(2)}）：${u.text}`;

export function transcript(source: SourceWork): string {
  return source.utterances.map(lineOf).join("\n");
}

/**
 * 台词太多时抽样：每集每个说话人先保留前 2 句（保证每个聚类都有样本），其余按时间均匀抽，
 * 总长度控制在 budget 字以内。返回保留的台词（按时间排序）和抽样说明。
 */
export function condense(
  utterances: readonly Utterance[],
  budget: number,
): { lines: Utterance[]; note: string } {
  const cost = (u: Utterance) => [...u.text].length + 40;
  const total = utterances.reduce((t, u) => t + cost(u), 0);
  if (total <= budget) return { lines: [...utterances], note: "" };
  const keep = new Set<Utterance>();
  const seen = new Map<string, number>();
  let used = 0;
  for (const u of utterances) {
    const k = `${u.episode}|${u.speaker_cluster}`;
    const n = seen.get(k) ?? 0;
    if (n < 2 && used + cost(u) <= budget) {
      keep.add(u);
      seen.set(k, n + 1);
      used += cost(u);
    }
  }
  const rest = utterances.filter((u) => !keep.has(u));
  const restCost = rest.reduce((t, u) => t + cost(u), 0);
  const stride = Math.max(1, Math.ceil(restCost / Math.max(1, budget - used)));
  for (let i = 0; i < rest.length; i += stride) {
    const u = rest[i]!;
    if (used + cost(u) > budget) break;
    keep.add(u);
    used += cost(u);
  }
  const lines = utterances.filter((u) => keep.has(u));
  return {
    lines,
    note: `（台词共 ${utterances.length} 句，这里抽样 ${lines.length} 句：每集每个说话人先留前 2 句，其余按时间均匀抽）`,
  };
}

/** 聚类统计：每个声纹聚类的句数、时长、集数，以及说话时最常同框的人脸聚类。 */
export function clusterStats(source: SourceWork): string {
  const out: string[] = [];
  for (const c of source.speaker_clusters) {
    const faces = new Map<string, number>();
    const own = source.utterances.filter((u) => u.speaker_cluster === c.id);
    for (const u of own) if (u.face_cluster) faces.set(u.face_cluster, (faces.get(u.face_cluster) ?? 0) + 1);
    const top = [...faces.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
    const co = top.map(([f, n]) => `${f} ${Math.round((100 * n) / Math.max(1, own.length))}%`).join("、");
    // 导入时按提升度配好的脸优先（主角几乎每个镜头都在，单看同框次数会配错）
    const linked = c.face_cluster
      ? `；最可能是 ${c.face_cluster}（说话时同框 ${Math.round(100 * (c.face_share ?? 0))}%，是平时的 ${c.face_lift} 倍）`
      : "";
    out.push(
      `- ${c.id}：${c.lines} 句 / ${Math.round(c.seconds)} 秒，第 ${c.episodes.join("、")} 集` +
        (linked || (co ? `；说话时同框：${co}` : "")) +
        (c.uncertain ? "；【待确认：多人混合（多是喊叫），不要整个绑给一个角色】" : ""),
    );
  }
  for (const f of source.face_clusters) {
    out.push(`- ${f.id}：出镜 ${f.appearances} 帧，第 ${f.episodes.join("、")} 集`);
  }
  const unknown = source.utterances.filter((u) => u.speaker_cluster === "SPK_?").length;
  if (unknown) out.push(`- SPK_?：${unknown} 句说话人不明（太短或声纹不清）`);
  return out.join("\n");
}

/** 逐集概括（带缓存）。会回填 source.episodes 的梗概，标题为空时也回填。 */
export async function summarizeEpisodes(
  ctx: RunContext,
  source: SourceWork,
  { budget = 12000 }: { budget?: number } = {},
): Promise<Map<number, EpisodeSummary>> {
  const stage = "原作解析";
  const results = await ctx.gather(source.episodes, async (ep) => {
    const own = source.utterances.filter((u) => u.episode === ep.number);
    const { lines, note } = condense(own, budget);
    const input =
      `# 原作《${source.title}》第 ${ep.number} 集${ep.title ? `《${ep.title}》` : ""}` +
      (ep.duration ? `，时长 ${clock(ep.duration)}` : "") +
      `\n## 台词表${note}\n${lines.map(lineOf).join("\n") || "（本集没有台词）"}`;
    const key = sha(prompts.SUMMARIZE_EPISODE + input);
    const rel = `01_extract/episodes/E${String(ep.number).padStart(2, "0")}.json`;
    if (existsSync(ctx.abs(rel))) {
      const saved = JSON.parse(await readFile(ctx.abs(rel), "utf8")) as { key?: string; data?: unknown };
      if (saved.key === key) return EpisodeSummary.parse(saved.data);
    }
    const { data, result } = await chatJson(
      ctx.providers.llm,
      [Msg.system(prompts.SUMMARIZE_EPISODE), Msg.user(input)],
      { reasoningEffort: "low" },
    );
    ctx.ledger.chat(stage, `第 ${ep.number} 集梗概`, result);
    const summary = EpisodeSummary.parse(data);
    await ctx.saveJson(rel, { key, data: summary });
    return summary;
  });
  const map = new Map<number, EpisodeSummary>();
  source.episodes.forEach((ep, i) => {
    const s = results[i]!;
    ep.summary = s.summary;
    if (!ep.title) ep.title = s.title;
    map.set(ep.number, s);
  });
  return map;
}

/** 设定抽取的输入：梗概、事件、聚类统计与推断、台词表（太长就抽样）。 */
export function extractInput(
  source: SourceWork,
  { summaries, budget = 30000 }: { summaries?: Map<number, EpisodeSummary>; budget?: number } = {},
): string {
  const parts = [`# 原作《${source.title}》`];
  parts.push(
    "## 分集梗概",
    source.episodes.map((e) => `- 第${e.number}集《${e.title}》：${e.summary}`).join("\n"),
  );
  if (summaries?.size) {
    const events = source.episodes.flatMap((e) =>
      (summaries.get(e.number)?.events ?? []).map(
        (ev) =>
          `- E${e.number} ${ev.start === null ? "--:--" : clock(ev.start)}` +
          `${ev.clusters.length ? `（${ev.clusters.join("、")}）` : ""}：${ev.summary}`,
      ),
    );
    if (events.length) parts.push("## 分集事件", events.join("\n"));
    const notes = source.episodes.flatMap((e) =>
      Object.entries(summaries.get(e.number)?.cluster_notes ?? {}).map(
        ([c, n]) => `- 第${e.number}集 ${c}：${n}`,
      ),
    );
    if (notes.length) parts.push("## 各集对聚类的推断", notes.join("\n"));
  }
  if (source.speaker_clusters.length || source.face_clusters.length) {
    parts.push("## 聚类统计", clusterStats(source));
  }
  const { lines, note } = condense(source.utterances, budget);
  parts.push(`## 台词表${note}`, lines.map(lineOf).join("\n"));
  return parts.join("\n\n");
}

export interface ExtractOptions {
  summaries?: Map<number, EpisodeSummary>;
  /** 输入没变就复用上次的抽取结果（导入流程用；演示每次重跑）。 */
  cache?: boolean;
}

export async function extractStory(
  ctx: RunContext,
  source: SourceWork,
  { summaries, cache = false }: ExtractOptions = {},
): Promise<ExtractResult> {
  const stage = "原作解析";
  const input = extractInput(source, { summaries });
  const key = sha(prompts.EXTRACT_STORY + input);
  let extracted: ExtractResult | null = null;
  if (
    cache &&
    existsSync(ctx.abs("01_extract/extract.json")) &&
    existsSync(ctx.abs("01_extract/extract.key"))
  ) {
    if ((await readFile(ctx.abs("01_extract/extract.key"), "utf8")).trim() === key) {
      extracted = ExtractResult.parse(JSON.parse(await readFile(ctx.abs("01_extract/extract.json"), "utf8")));
      ctx.log("  设定抽取：输入没变，复用上次结果");
    }
  }
  if (!extracted) {
    const { data, result } = await chatJson(
      ctx.providers.llm,
      [Msg.system(prompts.EXTRACT_STORY), Msg.user(input)],
      { reasoningEffort: "medium" },
    );
    ctx.ledger.chat(stage, "绑定角色、梳理设定", result);
    extracted = ExtractResult.parse(data);
    await ctx.saveJson("01_extract/extract.json", extracted);
    await ctx.saveBytes("01_extract/extract.key", new TextEncoder().encode(key));
  }

  const known = new Set(extracted.characters.map((c) => c.id));
  for (const u of source.utterances) {
    const speaker = extracted.speaker_bindings[u.speaker_cluster];
    u.speaker = speaker && known.has(speaker) ? speaker : null;
  }
  await ctx.saveJson("01_extract/source.json", source);

  const pending = source.utterances.filter(needsReview);
  const shown = pending.slice(0, 12).map((u) => u.id);
  ctx.log(
    `  台词 ${source.utterances.length} 句，绑定角色 ${known.size} 个；` +
      `${pending.length} 句待人工校对` +
      (pending.length ? `（${shown.join(", ")}${pending.length > shown.length ? " …" : ""}）` : ""),
  );
  return extracted;
}

export interface BibleOptions {
  /** 原作类型：真人原作的设定图做风格化转绘，降低与真人的相似度（需求文档 §2）。 */
  kind?: "live_action" | "animation";
  /** 转绘风格，如"国漫动画风格"。 */
  style?: string;
  /** 上一次生成的资产库：角色外貌、音色描述没变就复用设定图和音色，不重复花钱。 */
  previous?: Bible | null;
}

function sheetPrompt(
  c: ExtractedCharacter,
  kind: BibleOptions["kind"],
  style: string,
  withRefs: boolean,
): string {
  const base = `角色设定图（正面全身，白底，供后续出图作参考）。角色：${c.name}，${c.look.description}`;
  if (kind !== "live_action") return withRefs ? `${base}。画风与参考图一致。` : base;
  return (
    `${base}。画成${style}的原创角色形象：五官风格化，不要照片质感，不要还原真人长相。` +
    (withRefs ? "参考图只用来确定发型、服装和配色。" : "")
  );
}

export async function buildBible(
  ctx: RunContext,
  source: SourceWork,
  extracted: ExtractResult,
  { kind = source.kind, style = "国漫动画风格", previous = null }: BibleOptions = {},
): Promise<Bible> {
  const stage = "资产库";
  const clustersOf = (bindings: Record<string, string>, cid: string) =>
    Object.entries(bindings)
      .filter(([, c]) => c === cid)
      .map(([cluster]) => cluster);
  const faces = new Map(source.face_clusters.map((fc) => [fc.id, fc]));
  const speakers = new Map(source.speaker_clusters.map((sc) => [sc.id, sc]));
  const before = new Map((previous?.characters ?? []).map((c) => [c.id, c]));
  let reused = 0;

  const make = async (c: ExtractedCharacter, index: number): Promise<Character> => {
    const faceIds = clustersOf(extracted.face_bindings, c.id);
    const speakerIds = clustersOf(extracted.speaker_bindings, c.id).sort(
      (a, b) => (speakers.get(b)?.seconds ?? 0) - (speakers.get(a)?.seconds ?? 0),
    );
    const refs = faceIds.flatMap((f) => faces.get(f)?.frames ?? []).slice(0, 4);
    const old = before.get(c.id);
    const oldLook = old?.looks[0];

    // 设定图
    let sheetRel: string;
    const oldSheet = oldLook?.ref_images[0];
    if (oldLook && oldSheet && oldLook.description === c.look.description && existsSync(ctx.abs(oldSheet))) {
      sheetRel = oldSheet;
      reused++;
    } else {
      const request = (withRefs: boolean) =>
        ctx.providers.image.generateImage({
          prompt: sheetPrompt(c, kind, style, withRefs),
          references: withRefs ? refs.map((f) => ctx.abs(f)) : [],
          aspectRatio: "3:4",
          area: "1K",
        });
      let image: Awaited<ReturnType<typeof request>>;
      try {
        image = await request(refs.length > 0);
      } catch (err) {
        // 带原片截图做参考可能触发内容审核（真人肖像等），退回纯文字描述
        if (!(err instanceof ContentPolicyError) || refs.length === 0) throw err;
        ctx.log(`  ${c.name}：参考图未通过内容审核，改用纯文字描述生成设定图`);
        image = await request(false);
      }
      ctx.ledger.image(stage, `${c.name} 设定图`, image.images.length, "1K", image.meta);
      const first = image.images[0];
      if (!first) throw new Error(`${c.name} 的设定图生成失败：${JSON.stringify(image.failures)}`);
      sheetRel = ctx.rel(await ctx.saveBytes(`02_bible/characters/${c.id}-${c.look.id}.png`, first.data));
    }

    // 音色：默认用"音色设计"而不是克隆，气质相近但不对应任何真人，公开发布更稳妥
    let voice: Character["voice"];
    if (old?.voice && old.voice.description === c.voice_description) {
      voice = old.voice;
    } else {
      const preview = c.persona.catchphrases[0] ?? c.name;
      const designed = await ctx.providers.voice.designVoice(c.voice_description, preview);
      ctx.ledger.voiceDesign(stage, `${c.name} 音色`, [...preview].length, designed.meta);
      let sample: string | null = null;
      if (designed.previewAudio) {
        const path = await ctx.saveBytes(
          `02_bible/voices/${c.id}.${audioExt(designed.previewAudio)}`,
          designed.previewAudio,
        );
        sample = ctx.rel(path);
      }
      voice = {
        voice_id: designed.voiceId,
        provider: designed.meta.provider,
        source: "designed",
        description: c.voice_description,
        sample,
      };
    }

    // 原声样本与克隆参考：只能本地使用
    const samples: VoiceSample[] = speakerIds
      .flatMap((s) => speakers.get(s)?.samples ?? [])
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const reference = speakerIds.map((s) => speakers.get(s)?.clone_reference).find((r) => r) ?? null;

    return Character.parse({
      id: c.id,
      name: c.name,
      aliases: c.aliases,
      color: PALETTE[index % PALETTE.length],
      speaker_cluster: speakerIds[0] ?? null,
      face_cluster: faceIds[0] ?? null,
      persona: c.persona,
      looks: [{ ...c.look, ref_images: [sheetRel] }],
      voice,
      voice_samples: samples,
      voice_reference: reference,
    });
  };

  const characters = await ctx.gather(extracted.characters, make);
  const bible = Bible.parse({
    world: extracted.world,
    characters,
    locations: extracted.locations,
    events: extracted.events,
  });
  await ctx.saveJson("02_bible/bible.json", bible);
  ctx.log(
    `  角色 ${characters.length} 个（设定图 + 音色${reused ? `，${reused} 个沿用上次的设定图` : ""}），` +
      `场景 ${bible.locations.length} 个`,
  );
  return bible;
}
