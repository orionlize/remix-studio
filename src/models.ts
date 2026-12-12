/**
 * 领域数据模型（对应需求文档 §6、§7）。
 *
 * 模型的结构化输出也用这些 schema 校验：字段对不上就直接报错，不让脏数据流进下游。
 * 字段名保持 snake_case，和落盘的 JSON、提示词里的结构示意一致。
 */

import { z } from "zod";

const strList = () => z.array(z.string()).default([]);
const strMap = () => z.record(z.string(), z.string()).default({});

// ---------------------------------------------------------------------------
// 原作解析
// ---------------------------------------------------------------------------

/** 一句台词。声纹聚类、人脸聚类来自本地解析，speaker 由模型绑定后回填。 */
export const Utterance = z.object({
  id: z.string(),
  episode: z.number().int(),
  start: z.number(),
  end: z.number(),
  text: z.string(),
  speaker_cluster: z.string(),
  face_cluster: z.string().nullable().default(null),
  confidence: z.number().default(1),
  speaker: z.string().nullable().default(null), // 绑定后的角色 ID
  emotion: z.string().nullable().default(null), // 语音识别给出的情绪标签，如 NEUTRAL / HAPPY
  ignored: z.boolean().default(false), // 校对时标成路人、不需要绑定角色
});
export type Utterance = z.infer<typeof Utterance>;

export function needsReview(u: Utterance): boolean {
  return !u.ignored && (u.confidence < 0.8 || u.speaker === null);
}

export const FaceCluster = z.object({
  id: z.string(),
  appearances: z.number().int(), // 出现在多少个采样帧里
  shots: z.number().int().default(0), // 出现在多少个镜头里
  frames: strList(), // 代表帧（半身图），生成设定图时作参考；路径相对输出目录
  crops: strList(), // 人脸小图，校对时看
  episodes: z.array(z.number().int()).default([]),
});
export type FaceCluster = z.infer<typeof FaceCluster>;

/** 一段可以当音色参考的原作语音。只能本地使用，见需求文档 §2。 */
export const VoiceSample = z.object({
  path: z.string(),
  episode: z.number().int(),
  start: z.number(),
  end: z.number(),
  text: z.string(),
  emotion: z.string().nullable().default(null),
  snr_db: z.number().nullable().default(null),
  score: z.number(),
});
export type VoiceSample = z.infer<typeof VoiceSample>;

/** 声纹聚类：同一个人的所有台词。 */
export const SpeakerCluster = z.object({
  id: z.string(),
  lines: z.number().int(),
  seconds: z.number(),
  episodes: z.array(z.number().int()).default([]),
  samples: z.array(VoiceSample).default([]), // 3–10 秒的最佳片段，按质量排序
  clone_reference: z.string().nullable().default(null), // 拼好的 10 秒以上参考音频，供本地克隆
  // 这个人说话时最可能是哪张脸（按提升度配，见 importer/assemble.ts 的 linkFaces），以及同框占比和提升度
  face_cluster: z.string().nullable().default(null),
  face_share: z.number().nullable().default(null),
  face_lift: z.number().nullable().default(null),
  // 待确认：配脸证据不够、声音像几个人混在一起（多是喊叫、尖叫），不当成一个角色，校对时按台词分给各人
  uncertain: z.boolean().default(false),
});
export type SpeakerCluster = z.infer<typeof SpeakerCluster>;

/** 原片镜头。 */
export const SourceShot = z.object({
  id: z.string(),
  episode: z.number().int(),
  start: z.number(),
  end: z.number(),
  keyframe: z.string().nullable().default(null),
});
export type SourceShot = z.infer<typeof SourceShot>;

export const SourceEpisode = z.object({
  number: z.number().int(),
  title: z.string(),
  summary: z.string().default(""),
  video: z.string().nullable().default(null),
  duration: z.number().nullable().default(null),
  // 不属于正片、没参与聚类的时间段（广告、片头片尾曲等），reason 见 importer/exclude.ts
  excluded: z.array(z.object({ start: z.number(), end: z.number(), reason: z.string() })).default([]),
  excluded_lines: z.number().int().default(0), // 落在排除段里、没收进来的台词数
  filtered_lines: z.number().int().default(0), // 不在排除段里、但判定不是对白的（歌词、配乐、赞助商播报）
});
export type SourceEpisode = z.infer<typeof SourceEpisode>;

/** 可能是同一个人的两个聚类（相似度略低于阈值、从没同框），校对时参考。 */
export const MergeSuggestion = z.object({
  kind: z.enum(["face", "speaker"]),
  clusters: z.tuple([z.string(), z.string()]),
  similarity: z.number(),
});
export type MergeSuggestion = z.infer<typeof MergeSuggestion>;

/** 原作。本地解析（镜头切分、ASR、说话人分离、人脸聚类）的产物。 */
export const SourceWork = z.object({
  title: z.string(),
  kind: z.enum(["live_action", "animation"]),
  episodes: z.array(SourceEpisode),
  utterances: z.array(Utterance),
  face_clusters: z.array(FaceCluster),
  speaker_clusters: z.array(SpeakerCluster).default([]),
  shots: z.array(SourceShot).default([]),
  merge_suggestions: z.array(MergeSuggestion).default([]),
});
export type SourceWork = z.infer<typeof SourceWork>;

// ---------------------------------------------------------------------------
// 资产库（设定集）
// ---------------------------------------------------------------------------

export const Persona = z.object({
  personality: z.string(),
  speech_style: z.string(),
  catchphrases: strList(),
  relationships: strMap(),
  status_at_end: z.string(), // 原作结局时的状态，续写从这里接
});
export type Persona = z.infer<typeof Persona>;

export const Look = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  ref_images: strList(),
});
export type Look = z.infer<typeof Look>;

export const Voice = z.object({
  voice_id: z.string(),
  provider: z.string(),
  source: z.enum(["designed", "cloned", "licensed"]),
  description: z.string(),
  sample: z.string().nullable().default(null),
});
export type Voice = z.infer<typeof Voice>;

export const Character = z.object({
  id: z.string(),
  name: z.string(),
  aliases: strList(),
  color: z.string().default("#888888"), // 界面里区分角色用
  speaker_cluster: z.string().nullable().default(null),
  face_cluster: z.string().nullable().default(null),
  persona: Persona,
  looks: z.array(Look).min(1),
  voice: Voice.nullable().default(null),
  // 从原作切出的语音片段与克隆参考音频。只能本地使用，公开发布用设计音色（voice）
  voice_samples: z.array(VoiceSample).default([]),
  voice_reference: z.string().nullable().default(null),
});
export type Character = z.infer<typeof Character>;

export const Location = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
});
export type Location = z.infer<typeof Location>;

export const World = z.object({
  summary: z.string(),
  rules: strList(),
  factions: strList(),
  glossary: strMap(),
});

export const StoryEvent = z.object({
  id: z.string(),
  episode: z.number().int(),
  start: z.number().nullable().default(null), // 原片时间码（秒）
  summary: z.string(),
  characters: strList(),
});

export const Bible = z.object({
  world: World,
  characters: z.array(Character),
  locations: z.array(Location),
  events: z.array(StoryEvent),
});
export type Bible = z.infer<typeof Bible>;

export function findCharacter(bible: Bible, id: string): Character {
  const c = bible.characters.find((x) => x.id === id);
  if (!c) throw new Error(`资产库里没有角色 ${JSON.stringify(id)}`);
  return c;
}

export function findLocation(bible: Bible, id: string): Location {
  const loc = bible.locations.find((x) => x.id === id);
  if (!loc) throw new Error(`资产库里没有场景 ${JSON.stringify(id)}`);
  return loc;
}

/** 镜头里指定的造型；找不到就退回角色的第一个造型。 */
export function lookOf(c: Character, lookId: string): Look {
  return c.looks.find((lk) => lk.id === lookId) ?? c.looks[0]!;
}

// ---------------------------------------------------------------------------
// 二创企划与分镜
// ---------------------------------------------------------------------------

export const Fanwork = z.object({
  title: z.string(),
  branch_point: z.string(), // 从原作哪里分叉
  intent: z.string(),
  tone: z.string(),
  episodes: z.number().int().default(1),
  episode_seconds: z.number().int().default(60),
  aspect: z.enum(["9:16", "16:9"]).default("9:16"),
});
export type Fanwork = z.infer<typeof Fanwork>;

export const EMOTIONS = ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm"] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const Line = z.object({
  speaker: z.string(), // 角色 ID
  text: z.string(),
  emotion: z.enum(EMOTIONS).nullable().default(null), // 直接传给 TTS
  delivery: z.string().nullable().default(null), // 表演提示，如"压着怒火，慢"
  audio: z.string().nullable().default(null), // 样片阶段回填
  duration_ms: z.number().int().nullable().default(null),
  offset: z.number().nullable().default(null), // 在镜头内的起始秒数，样片阶段回填
});
export type Line = z.infer<typeof Line>;

export const ShotCharacter = z.object({
  id: z.string(),
  look: z.string(),
  action: z.string().default(""),
});

export const SHOT_SIZES = ["远景", "全景", "中景", "近景", "特写"] as const;
export const BEATS = ["钩子", "冲突", "反转", "卡点", "铺垫"] as const;

/** 一个镜头。字段对应需求文档 §6 的分镜表。 */
export const Shot = z.object({
  id: z.string(),
  duration: z.number(), // 秒。写剧本时是估计值，样片阶段由配音回填
  shot_size: z.enum(SHOT_SIZES),
  angle: z.string().default("平视"),
  camera: z.string().default("固定"),
  description: z.string(),
  characters: z.array(ShotCharacter).default([]),
  lines: z.array(Line).default([]),
  narration: z.string().nullable().default(null),
  sfx: z.string().nullable().default(null),
  transition: z.string().default("切"),
  beat: z.enum(BEATS).nullable().default(null),
  source_ref: z.string().nullable().default(null),
});
export type Shot = z.infer<typeof Shot>;

export const Scene = z.object({
  id: z.string(),
  location: z.string(),
  time: z.string(),
  summary: z.string(),
  shots: z.array(Shot),
});
export type Scene = z.infer<typeof Scene>;

export const EpisodePlan = z.object({
  number: z.number().int(),
  title: z.string(),
  synopsis: z.string(),
  hook: z.string(),
  cliffhanger: z.string(),
});

export const ReviewIssue = z.object({
  shot: z.string().nullable().default(null),
  kind: z.enum(["ooc", "redline", "continuity", "pacing"]),
  severity: z.enum(["low", "medium", "high"]),
  note: z.string(),
  suggestion: z.string().nullable().default(null),
});

export const Script = z.object({
  fanwork: Fanwork,
  outline: z.string(),
  episodes: z.array(EpisodePlan),
  scenes: z.array(Scene),
  review: z.array(ReviewIssue).default([]),
  review_summary: z.string().default(""),
  redline_passed: z.boolean().default(true),
});
export type Script = z.infer<typeof Script>;

export function allShots(script: Script): Shot[] {
  return script.scenes.flatMap((scene) => scene.shots);
}

/** 按顺序列出 [场, 镜]，逐镜生成时用。 */
export function sceneShots(script: Script): [Scene, Shot][] {
  return script.scenes.flatMap((scene) => scene.shots.map((shot): [Scene, Shot] => [scene, shot]));
}
