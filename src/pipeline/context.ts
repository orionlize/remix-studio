/** 流水线运行环境：工作目录、各能力的供应商、账单、审批记录。 */

import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
  ChatModel,
  ImageGenerator,
  SpeechSynthesizer,
  VideoGenerator,
  VoiceDesigner,
} from "../providers/base.ts";
import { Ledger } from "./ledger.ts";

/** 每项能力可以来自不同供应商，例如编剧用 MiniMax、出图用本地 ComfyUI。 */
export interface Providers {
  llm: ChatModel;
  tts: SpeechSynthesizer;
  voice: VoiceDesigner;
  image: ImageGenerator;
  video: VideoGenerator;
}

export interface Gate {
  name: string;
  status: "approved" | "auto-approved" | "pending";
  note: string;
}

export interface RunContextOptions {
  root: string;
  providers: Providers;
  log?: (message: string) => void;
  concurrency?: number;
  pollInterval?: number; // 秒
}

export class RunContext {
  readonly root: string;
  readonly providers: Providers;
  readonly ledger = new Ledger();
  readonly gates: Gate[] = [];
  readonly log: (message: string) => void;
  readonly concurrency: number;
  readonly pollInterval: number;

  constructor(opts: RunContextOptions) {
    this.root = resolve(opts.root);
    this.providers = opts.providers;
    this.log = opts.log ?? ((m) => console.log(m));
    this.concurrency = opts.concurrency ?? 4;
    this.pollInterval = opts.pollInterval ?? 10;
  }

  /** 输出目录下的路径（相对路径用 / 分隔），顺手建好父目录。 */
  path(rel: string): string {
    const p = join(this.root, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    return p;
  }

  async saveJson(rel: string, data: unknown): Promise<string> {
    const p = this.path(rel);
    await writeFile(p, JSON.stringify(data, null, 2), "utf8");
    return p;
  }

  async saveBytes(rel: string, data: Uint8Array): Promise<string> {
    const p = this.path(rel);
    await writeFile(p, data);
    return p;
  }

  /** 绝对路径 → 相对输出目录的路径（统一用 /，写进 JSON 和报告）。 */
  rel(p: string): string {
    return relative(this.root, resolve(p)).split(sep).join("/");
  }

  /** 相对输出目录的路径 → 绝对路径。 */
  abs(rel: string): string {
    return join(this.root, ...rel.split("/"));
  }

  /** 审批关。真实产品里由用户在界面上点通过；演示模式自动通过并记下来。 */
  approve(name: string, { auto, note = "" }: { auto: boolean; note?: string }): void {
    this.gates.push({ name, status: auto ? "auto-approved" : "approved", note });
    this.log(`  ✔ ${name}：${auto ? "演示自动通过" : "已通过"}${note ? `，${note}` : ""}`);
  }

  /** 限制并发地对每一项执行 fn（例如逐镜生成），结果按输入顺序返回。 */
  async gather<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!, i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, items.length) }, worker));
    return results;
  }
}
