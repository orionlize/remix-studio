/**
 * 成本账单：每次模型调用记一笔，按阶段汇总。
 *
 * 单价是需求文档 §9 的假设值，不是任何供应商的实际报价。拿到真实价格后改 PRICES。
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { ChatResult, GenerationMeta } from "../providers/base.ts";

/** 假设单价（美元）。视频按每秒计。 */
export const PRICES = {
  chat: { input_mtok: 0.3, output_mtok: 1.2 },
  tts: { kchar: 0.1 },
  voice_design: { kchar: 0.03 },
  image: { "1K": 0.03, "2K": 0.05, "4K": 0.08 } as Record<string, number>,
  video: { "480P": 0.05, "768P": 0.1, "2K": 0.15 } as Record<string, number>,
};

/** 落盘到 ledger.json 的一笔记录（字段名和 JSON 一致）。 */
export interface LedgerEntry {
  stage: string;
  kind: string;
  detail: string;
  quantity: number;
  unit: string;
  cost_usd: number;
  provider: string;
  model: string;
  request_id: string | null;
}

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
const num = (v: unknown) => (typeof v === "number" ? v : 0);

function price(table: Record<string, number>, key: string): number {
  const p = table[key];
  if (p === undefined) throw new Error(`没有 ${key} 的单价`);
  return p;
}

export class Ledger {
  readonly entries: LedgerEntry[] = [];

  #add(
    stage: string,
    kind: string,
    detail: string,
    quantity: number,
    unit: string,
    cost: number,
    meta: GenerationMeta,
  ) {
    this.entries.push({
      stage,
      kind,
      detail,
      quantity: round(quantity, 3),
      unit,
      cost_usd: round(cost, 5),
      provider: meta.provider,
      model: meta.model,
      request_id: meta.requestId,
    });
  }

  chat(stage: string, detail: string, result: ChatResult): void {
    const tin = num(result.meta.usage.prompt_tokens);
    const tout = num(result.meta.usage.completion_tokens);
    const cost = (tin / 1e6) * PRICES.chat.input_mtok + (tout / 1e6) * PRICES.chat.output_mtok;
    this.#add(stage, "对话", detail, tin + tout, "token", cost, result.meta);
  }

  tts(stage: string, detail: string, chars: number, meta: GenerationMeta): void {
    this.#add(stage, "配音", detail, chars, "字", (chars / 1000) * PRICES.tts.kchar, meta);
  }

  voiceDesign(stage: string, detail: string, chars: number, meta: GenerationMeta): void {
    this.#add(stage, "音色设计", detail, chars, "字", (chars / 1000) * PRICES.voice_design.kchar, meta);
  }

  image(stage: string, detail: string, count: number, area: string, meta: GenerationMeta): void {
    this.#add(stage, "图像", `${detail}（${area}）`, count, "张", count * price(PRICES.image, area), meta);
  }

  video(stage: string, detail: string, seconds: number, resolution: string, meta: GenerationMeta): void {
    const cost = seconds * price(PRICES.video, resolution);
    this.#add(stage, "视频", `${detail}（${resolution}）`, seconds, "秒", cost, meta);
  }

  total(): number {
    return this.entries.reduce((sum, e) => sum + e.cost_usd, 0);
  }

  /** 按阶段汇总，保持阶段第一次出现的顺序。 */
  byStage(): Map<string, number> {
    const totals = new Map<string, number>();
    for (const e of this.entries) totals.set(e.stage, (totals.get(e.stage) ?? 0) + e.cost_usd);
    return totals;
  }

  async save(path: string): Promise<void> {
    await writeFile(path, JSON.stringify(this.entries, null, 2), "utf8");
  }

  /** 追加到已有的账单文件（导入项目会多次运行，账单累计）。 */
  async append(path: string): Promise<void> {
    const old: LedgerEntry[] = existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : [];
    await writeFile(path, JSON.stringify([...old, ...this.entries], null, 2), "utf8");
  }
}
