/**
 * 人工校对（需求文档 M1-18/19/20）：review.json。
 *
 * 对话模型给出建议的角色名和聚类绑定，用户改完把 approved 设为 true（或运行时加 --approve），
 * 才会花钱生成资产库。程序从不覆盖用户改过的 review.json：
 * 解析结果变了（例如加了新集）时，旧文件备份成 review.bak.json，新建议里保留用户改过的角色名，需要重新确认。
 */

import { existsSync } from "node:fs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { needsReview, type SourceWork, type Utterance } from "../models.ts";
import { clock, type ExtractResult } from "../pipeline/extract.ts";

export const REVIEW_FILE = "review.json";

const HELP = [
  "这是导入的人工校对文件。改完把 approved 改成 true，再运行一次 sc import <项目目录>（或直接加 --approve）。",
  "characters：每个角色的名字，以及绑定的声纹聚类（SPK_*）和人脸聚类（FACE_*）。一个角色可以绑多个聚类；删掉的角色不会进资产库。",
  "聚类长什么样、说了什么、原声样本，见 import-report.html。",
  "ignored_clusters：路人或噪声的聚类，相关台词不再算待校对。",
  "utterances：待校对的台词（低置信度或没绑定角色）。改 speaker（角色 ID，或 null）、text，或把 ignored 设为 true；不用改的保持原样。",
  "_merge_hints：可能是同一个人的聚类（只读提示）。是的话把两个聚类写进同一个角色。",
];

export const ReviewCharacter = z.object({
  id: z.string(),
  name: z.string(),
  speaker_clusters: z.array(z.string()).default([]),
  face_clusters: z.array(z.string()).default([]),
});
export type ReviewCharacter = z.infer<typeof ReviewCharacter>;

export const ReviewLine = z.object({
  speaker: z.string().nullable().optional(),
  text: z.string().optional(),
  ignored: z.boolean().optional(),
  _hint: z.string().optional(), // 只读提示：时间、聚类
});

export const Review = z.object({
  _help: z.array(z.string()).optional(),
  _merge_hints: z.array(z.string()).optional(), // 只读提示：可能是同一个人的聚类
  approved: z.boolean().default(false),
  source_hash: z.string(),
  characters: z.array(ReviewCharacter).default([]),
  ignored_clusters: z.array(z.string()).default([]),
  utterances: z.record(z.string(), ReviewLine).default({}),
});
export type Review = z.infer<typeof Review>;

/** 待校对台词最多列这么多条（按置信度从低到高），太多就看报告。 */
const MAX_LINES = 300;

/** 模型建议的说话人：只认确实存在的声纹聚类（SPK_? 不算）。建议文件和应用校对都用它，判断用户改没改。 */
function suggestedSpeaker(source: SourceWork, extracted: ExtractResult): (cluster: string) => string | null {
  const valid = new Set(source.speaker_clusters.map((c) => c.id));
  return (cluster) => (valid.has(cluster) ? (extracted.speaker_bindings[cluster] ?? null) : null);
}

/** 角色 → 聚类列表。只保留确实存在的聚类（模型可能绑了 SPK_? 或编出不存在的编号）。 */
function invert(bindings: Record<string, string>, valid: Set<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [cluster, cid] of Object.entries(bindings)) {
    if (valid.has(cluster)) out.set(cid, [...(out.get(cid) ?? []), cluster]);
  }
  return out;
}

/** 由抽取结果生成建议。 */
export function proposeReview(source: SourceWork, extracted: ExtractResult, sourceHash: string): Review {
  const suggested = suggestedSpeaker(source, extracted);
  const speakers = invert(extracted.speaker_bindings, new Set(source.speaker_clusters.map((c) => c.id)));
  const faces = invert(extracted.face_bindings, new Set(source.face_clusters.map((c) => c.id)));
  const pending = source.utterances
    .map((u) => ({ ...u, speaker: suggested(u.speaker_cluster) }))
    .filter(needsReview)
    .sort((a, b) => a.confidence - b.confidence)
    .slice(0, MAX_LINES)
    .sort((a, b) => a.episode - b.episode || a.start - b.start);
  const owner = new Map<string, string>();
  for (const [cid, list] of [...speakers, ...faces]) for (const c of list) owner.set(c, cid);
  const nameOf = (cluster: string) => {
    const cid = owner.get(cluster);
    return cid ? (extracted.characters.find((c) => c.id === cid)?.name ?? cid) : "未绑定";
  };
  const hints = source.merge_suggestions
    .filter(({ clusters: [a, b] }) => !owner.has(a) || owner.get(a) !== owner.get(b))
    .map(
      ({ clusters: [a, b], similarity }) =>
        `${a}（${nameOf(a)}）和 ${b}（${nameOf(b)}）可能是同一个人，相似度 ${similarity.toFixed(2)}`,
    );
  return {
    _help: HELP,
    ...(hints.length ? { _merge_hints: hints } : {}),
    approved: false,
    source_hash: sourceHash,
    characters: extracted.characters.map((c) => ({
      id: c.id,
      name: c.name,
      speaker_clusters: speakers.get(c.id) ?? [],
      face_clusters: faces.get(c.id) ?? [],
    })),
    ignored_clusters: [],
    utterances: Object.fromEntries(
      pending.map((u) => [
        u.id,
        {
          speaker: u.speaker,
          text: u.text,
          _hint: `E${u.episode} ${clock(u.start)} ${u.speaker_cluster}/${u.face_cluster ?? "-"} 置信度 ${u.confidence.toFixed(2)}`,
        },
      ]),
    ),
  };
}

export interface ReviewState {
  review: Review;
  status: "new" | "pending" | "approved" | "stale";
  path: string;
}

/**
 * 读取或创建 review.json。
 * - 不存在：写入建议，状态 new；
 * - 存在且对应当前解析结果：按用户的文件，approved 决定状态；--approve 时把 approved 写回 true；
 * - 存在但解析结果变了：备份旧文件，写入新建议（保留角色名），状态 stale。
 */
export async function loadReview(
  dir: string,
  proposal: Review,
  { approve = false }: { approve?: boolean } = {},
): Promise<ReviewState> {
  const path = join(dir, REVIEW_FILE);
  const write = (r: unknown) => writeFile(path, JSON.stringify(r, null, 2), "utf8");
  if (!existsSync(path)) {
    const review = { ...proposal, approved: approve };
    await write(review);
    return { review, status: approve ? "approved" : "new", path };
  }
  const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  let current: Review;
  try {
    current = Review.parse(raw);
  } catch (err) {
    throw new Error(
      `${path} 格式不对，改正或删掉后重跑：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (current.source_hash !== proposal.source_hash) {
    await copyFile(path, join(dir, "review.bak.json"));
    const names = new Map(current.characters.map((c) => [c.id, c.name]));
    const review = {
      ...proposal,
      characters: proposal.characters.map((c) => ({ ...c, name: names.get(c.id) ?? c.name })),
      approved: false,
    };
    await write(review);
    return { review, status: "stale", path };
  }
  if (approve && !current.approved) {
    raw.approved = true; // 只改这一个字段，保留用户文件里的其他内容和顺序
    await write(raw);
    current.approved = true;
  }
  return { review: current, status: current.approved ? "approved" : "pending", path };
}

/**
 * 把校对结果应用到原作数据和抽取结果上（都返回新对象）：
 * 角色改名、删角色、改绑定、忽略聚类、逐句改说话人和文本。
 */
export function applyReview(
  source: SourceWork,
  extracted: ExtractResult,
  review: Review,
): { source: SourceWork; extracted: ExtractResult; warnings: string[] } {
  const warnings: string[] = [];
  const suggested = suggestedSpeaker(source, extracted);
  const known = new Map(extracted.characters.map((c) => [c.id, c]));
  const kept = review.characters.filter((rc) => {
    if (known.has(rc.id)) return true;
    warnings.push(`review.json 里的角色 ${rc.id} 不在抽取结果里（新角色需要人设，暂不支持手动添加），已跳过`);
    return false;
  });
  const speakerBindings: Record<string, string> = {};
  const faceBindings: Record<string, string> = {};
  const clusters = new Set([
    ...source.speaker_clusters.map((c) => c.id),
    ...source.face_clusters.map((c) => c.id),
  ]);
  for (const rc of kept) {
    for (const c of rc.speaker_clusters) {
      if (!clusters.has(c)) warnings.push(`${rc.name} 绑定的 ${c} 不存在`);
      else if (speakerBindings[c]) warnings.push(`${c} 同时绑给了 ${speakerBindings[c]} 和 ${rc.id}，按前者`);
      else speakerBindings[c] = rc.id;
    }
    for (const c of rc.face_clusters) {
      if (!clusters.has(c)) warnings.push(`${rc.name} 绑定的 ${c} 不存在`);
      else if (faceBindings[c]) warnings.push(`${c} 同时绑给了 ${faceBindings[c]} 和 ${rc.id}，按前者`);
      else faceBindings[c] = rc.id;
    }
  }
  const ids = new Set(kept.map((rc) => rc.id));
  const ignored = new Set(review.ignored_clusters);
  const utterances: Utterance[] = source.utterances.map((u) => {
    const out: Utterance = {
      ...u,
      speaker: speakerBindings[u.speaker_cluster] ?? null,
      ignored: ignored.has(u.speaker_cluster),
    };
    const edit = review.utterances[u.id];
    if (!edit) return out;
    if (edit.text !== undefined && edit.text !== u.text) out.text = edit.text;
    if (edit.ignored !== undefined) out.ignored = edit.ignored;
    // 文件里预填的是模型建议的说话人；和建议一样说明用户没改这一句，跟随聚类绑定（用户可能改了整个聚类的绑定）
    const proposed = suggested(u.speaker_cluster);
    if (edit.speaker !== undefined && edit.speaker !== proposed && edit.speaker !== out.speaker) {
      if (edit.speaker !== null && !ids.has(edit.speaker)) {
        warnings.push(`${u.id} 的说话人 ${edit.speaker} 不是 review.json 里的角色，已忽略`);
      } else {
        out.speaker = edit.speaker;
        out.confidence = 1; // 人工确认过
      }
    }
    return out;
  });
  return {
    source: { ...source, utterances },
    extracted: {
      ...extracted,
      speaker_bindings: speakerBindings,
      face_bindings: faceBindings,
      characters: kept.map((rc) => {
        const c = known.get(rc.id)!;
        const renamed = rc.name.trim() && rc.name !== c.name;
        return renamed ? { ...c, name: rc.name, aliases: [...new Set([...c.aliases, c.name])] } : c;
      }),
    },
    warnings,
  };
}
