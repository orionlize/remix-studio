/**
 * 本地解析进程（tools/analyzer，Python）的接口。
 *
 * 主程序只通过这个接口调用模型推理：声音（语音检测、识别、声纹）、人脸（检测、特征）、人声分离。
 * 结果用 zod 校验，解析进程版本对不上时直接报错，不让脏数据流进聚类。
 */

import { z } from "zod";

export const AudioSegment = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
  lang: z.string().nullable().default(null),
  emotion: z.string().nullable().default(null),
  event: z.string().nullable().default(null),
  embedding: z.array(z.number()).nullable(),
  rms_db: z.number().nullable().default(null),
  snr_db: z.number().nullable().default(null),
  // 这句时间里"说话""音乐"的平均概率（声音事件标签）：歌词、纯配乐被误识别成台词时说话概率很低
  speech_prob: z.number().nullable().default(null),
  music_prob: z.number().nullable().default(null),
  // 长句（≥ 3 秒，语音识别出来的）的滑窗声纹和逐字时间：汇总时用来找句子中间换了人的地方
  windows: z
    .object({
      size: z.number(),
      starts: z.array(z.number()),
      vecs: z.array(z.array(z.number())),
      tokens: z.array(z.string()),
      token_times: z.array(z.number()),
    })
    .nullable()
    .default(null),
});
export type AudioSegment = z.infer<typeof AudioSegment>;

/** 整集的声音事件时间线：第 i 个点是 [i·hop, i·hop + window) 秒里各类声音的概率。 */
export const AudioTags = z.object({
  hop: z.number(),
  window: z.number(),
  speech: z.array(z.number()),
  singing: z.array(z.number()),
  music: z.array(z.number()),
});
export type AudioTags = z.infer<typeof AudioTags>;

export const AudioResult = z.object({
  segments: z.array(AudioSegment),
  embedding_dim: z.number().int(),
  asr: z.boolean(),
  // 怎么切的句：subtitles 字幕 / diarization 说话人分割 / vad 按停顿（没有分割模型时）
  segmenter: z.enum(["subtitles", "diarization", "vad"]).nullable().default(null),
  tags: AudioTags.nullable().default(null),
});
export type AudioResult = z.infer<typeof AudioResult>;

export interface AudioRequest {
  mix: string; // 16kHz 单声道混音
  vocals?: string | null; // 16kHz 单声道人声（整集分离时才有）
  segments?: { start: number; end: number; text: string }[] | null; // 有字幕时直接用字幕的时间段，跳过识别
  language?: string | null;
  threads: number;
}

export const FaceDetection = z.object({
  frame: z.string(),
  box: z.tuple([z.number(), z.number(), z.number(), z.number()]), // x, y, w, h（像素）
  size: z.tuple([z.number(), z.number()]), // 帧的宽高
  score: z.number(),
  sharpness: z.number().nullable().default(null), // 拉普拉斯方差，越大越清晰
  embedding: z.array(z.number()),
  crop: z.string(), // 人脸小图
});
export type FaceDetection = z.infer<typeof FaceDetection>;

export const FacesResult = z.object({
  detections: z.array(FaceDetection),
  dropped: z.number().int().default(0), // 分数、清晰度、大小不够被丢掉的检测
  model: z.string(),
});
export type FacesResult = z.infer<typeof FacesResult>;

export interface FacesRequest {
  frames: { id: string; path: string }[];
  kind: "live_action" | "animation";
  crops_dir: string;
  min_size: number;
  min_score: number;
  min_sharpness: number;
  threads: number;
}

export const SeparatedClip = z.object({
  output: z.string(),
  duration: z.number(),
  vocals_rms_db: z.number(),
  snr_db: z.number(),
});
export type SeparatedClip = z.infer<typeof SeparatedClip>;

export const SeparateResult = z.object({ items: z.array(SeparatedClip) });

/** 人脸检测与特征：本地解析进程，或另一台机器上的人脸服务（remote.ts）。 */
export interface FaceAnalyzer {
  readonly name: string;
  /** 参与缓存键：解析进程升级后，旧的解析结果自动失效。 */
  version(): Promise<string>;
  faces(req: FacesRequest): Promise<FacesResult>;
  /** 模型实际用的设备（cpu / cuda / coreml…），导入开始时打印出来。 */
  devices?(): Promise<Devices>;
}

export interface Devices {
  faces: string;
  audio: string | null;
}

export interface Analyzer extends FaceAnalyzer {
  audio(req: AudioRequest): Promise<AudioResult>;
  /** 人声分离（批量）。输入一般是 44.1kHz 立体声片段，输出同采样率单声道人声。 */
  separate(items: { input: string; output: string }[], threads: number): Promise<SeparatedClip[]>;
}

export type ProgressFn = (stage: string, done: number, total: number) => void;

export class AnalyzerError extends Error {
  override name = "AnalyzerError";
}
