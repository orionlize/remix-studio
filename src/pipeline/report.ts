/**
 * 运行报告：把各阶段的产物排成一页 HTML，方便逐步检查。
 *
 * - report.html：引用同目录下的图片和视频，在浏览器里打开；
 * - report-compact.html：缩略图内嵌、不含视频，单文件可分享。
 */

import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as draw from "../media/draw.ts";
import { allShots, Bible, needsReview, Script, SourceWork } from "../models.ts";
import type { Gate } from "./context.ts";
import { clock } from "./extract.ts";
import type { LedgerEntry } from "./ledger.ts";
import { CSS } from "./report-css.ts";

const STAGES = ["原作解析", "资产库", "编剧", "漫画稿", "样片", "成片"];
const GATE_AFTER: Record<string, number> = { 编剧: 0, 漫画稿: 1, 样片: 2 };

interface RunInfo {
  source: string;
  fanwork: string;
  provider: string;
  timings_s: Record<string, number>;
  gates: Gate[];
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#x27;",
};

export function e(value: unknown): string {
  return (value === null || value === undefined ? "" : String(value)).replace(
    /[&<>"']/g,
    (ch) => ESCAPES[ch]!,
  );
}

/** Python 的 {:g}：去掉多余的小数位。 */
const g = (x: number) => String(Number(x.toPrecision(6)));

export class Media {
  readonly root: string;
  readonly compact: boolean;

  constructor(root: string, compact: boolean) {
    this.root = root;
    this.compact = compact;
  }

  img(rel: string, width: number, quality = 70): string {
    if (!this.compact) return e(rel);
    let pic: draw.Picture = draw.decode(readFileSync(join(this.root, rel)));
    if (pic.width > width) pic = draw.resize(pic, [width, Math.round((pic.height * width) / pic.width)]);
    // JPEG 没有透明通道：先铺白底
    const flat = draw.canvas([pic.width, pic.height], [255, 255, 255]);
    flat.getContext("2d").drawImage(pic, 0, 0);
    return `data:image/jpeg;base64,${draw.toJpeg(flat, quality).toString("base64")}`;
  }

  video(rel: string, poster: string): string {
    if (this.compact) {
      return (
        `<div class="vid-note"><img src="${this.img(poster, 200)}" alt="">` +
        `<div>视频未内嵌。本地文件：<code>${e(rel)}</code><br>` +
        `用完整版 <code>report.html</code> 可直接播放。</div></div>`
      );
    }
    return `<video controls preload="metadata" src="${e(rel)}" poster="${e(poster)}"></video>`;
  }

  audio(rel: string): string {
    if (this.compact) return `<code class="aud">${e(rel)}</code>`;
    return `<audio controls preload="none" src="${e(rel)}"></audio>`;
  }
}

function readJson(root: string, rel: string): unknown {
  return JSON.parse(readFileSync(join(root, rel), "utf8"));
}

export function buildReport(root: string, compact: boolean): string {
  const media = new Media(root, compact);
  const source = SourceWork.parse(readJson(root, "01_extract/source.json"));
  const extracted = readJson(root, "01_extract/extract.json") as { unbound_notes?: Record<string, string> };
  const bible = Bible.parse(readJson(root, "02_bible/bible.json"));
  const planned = Script.parse(readJson(root, "03_script/script.json"));
  const script = Script.parse(readJson(root, "05_animatic/script.json"));
  const ledger = readJson(root, "ledger.json") as LedgerEntry[];
  const run = readJson(root, "run.json") as RunInfo;
  const chars = new Map(bible.characters.map((c) => [c.id, c]));

  const who = (cid: string | null | undefined): string => {
    const c = cid ? chars.get(cid) : undefined;
    if (!c) return '<span class="tag bad">未绑定</span>';
    return `<span class="who" style="background:${e(c.color)}">${e(c.name)}</span>`;
  };

  const costByStage = new Map(STAGES.map((s) => [s, 0]));
  for (const x of ledger) costByStage.set(x.stage, (costByStage.get(x.stage) ?? 0) + x.cost_usd);
  const total = [...costByStage.values()].reduce((a, b) => a + b, 0);
  const pending = source.utterances.filter(needsReview);
  const shots = allShots(script);
  const plannedDur = new Map(allShots(planned).map((s) => [s.id, s.duration]));
  const totalDur = shots.reduce((t, s) => t + s.duration, 0);
  const billedSeconds = ledger.filter((x) => x.kind === "视频").reduce((t, x) => t + x.quantity, 0);
  const firstShot = shots[0]!;

  const out: string[] = [];
  const add = (s: string) => out.push(s);

  add(`<div class="r"><h1>《${e(run.fanwork)}》流水线演示</h1>`);
  add(
    `<div class="sub">模拟原作《${e(run.source)}》 → 二创补结局。所有模型调用由离线的` +
      ` <code>${e(run.provider)}</code> 供应商完成，流水线代码与真实运行相同；` +
      "画面是占位图，配音是提示音。</div>",
  );
  add('<div class="chips">');
  for (const [label, value] of [
    ["原作台词", `${source.utterances.length} 句`],
    ["待校对", `${pending.length} 句`],
    ["角色", `${bible.characters.length} 个`],
    ["镜头", `${shots.length} 个`],
    ["成片时长", `${totalDur.toFixed(1)} 秒`],
    ["估算成本", `$${total.toFixed(2)}`],
  ]) {
    add(`<span class="chip">${label} <b>${value}</b></span>`);
  }
  add("</div>");

  // 流程总览
  const outputs: Record<string, string> = {
    原作解析: `${source.utterances.length} 句台词绑定到角色`,
    资产库: `${bible.characters.length} 张设定图 + ${bible.characters.length} 个音色`,
    编剧: `${script.scenes.length} 场 ${shots.length} 镜，${script.review.length} 条审稿意见`,
    漫画稿: `${shots.length} 格 1K 黑白草稿`,
    样片: `${shots.reduce((t, s) => t + s.lines.length, 0)} 句配音，480p 8fps`,
    成片: `${shots.length} 段 768P 视频 + AI 标识`,
  };
  const gates = run.gates ?? [];
  add('<h2>流程总览</h2><div class="flow">');
  for (const stage of STAGES) {
    // 审批关画在它所把守的阶段卡片底部：这一阶段的产物确认后，才进入下一阶段
    const gi = GATE_AFTER[stage];
    const gate = gi === undefined ? undefined : gates[gi];
    add(
      `<div class="step"><div class="t">${stage}</div><div class="o">${e(outputs[stage])}</div>` +
        `<div class="m">$${(costByStage.get(stage) ?? 0).toFixed(3)} · ${run.timings_s[stage] ?? 0}s</div>` +
        (gate ? `<div class="gate" title="${e(gate.note)}">${e(gate.name)} ✓</div>` : "") +
        "</div>",
    );
  }
  add("</div>");
  add(
    '<div class="sub">审批关在真实产品里由你在界面上确认；演示中自动通过。' +
      "每过一关就锁定一层决定，贵的步骤只花在已确认的镜头上。</div>",
  );

  // 1 原作解析
  add('<h2><span class="num">1</span>原作解析</h2>');
  add(
    '<div class="sub">本地工具（ASR、说话人分离、人脸聚类）产出带聚类编号的台词表，' +
      "对话模型据此把聚类绑定到角色。低置信度或未绑定的句子进入人工校对。</div>",
  );
  add(
    '<div class="scroll"><table><tr><th>ID</th><th>时间</th><th>声纹 / 人脸</th>' +
      "<th>角色</th><th>台词</th><th>置信度</th></tr>",
  );
  for (const u of source.utterances) {
    const review = needsReview(u);
    add(
      `<tr${review ? ' class="warn"' : ""}><td>${e(u.id)}</td><td>E${u.episode} ${clock(u.start)}</td>` +
        `<td><code>${e(u.speaker_cluster)} / ${e(u.face_cluster ?? "-")}</code></td>` +
        `<td>${who(u.speaker)}</td><td>${e(u.text)}</td><td>${u.confidence.toFixed(2)}` +
        `${review ? ' <span class="tag bad">待校对</span>' : ""}</td></tr>`,
    );
  }
  add("</table></div>");
  for (const [cluster, note] of Object.entries(extracted.unbound_notes ?? {})) {
    add(`<div class="issue"><b>${e(cluster)}</b>：${e(note)}</div>`);
  }
  add("<h3>人脸聚类代表帧</h3><div class='frames'>");
  for (const fc of source.face_clusters) {
    const owner = bible.characters.find((c) => c.face_cluster === fc.id);
    for (const f of fc.frames) {
      add(
        `<figure><img src="${media.img(f, 220)}" alt="">` +
          `${e(fc.id)} → ${e(owner ? owner.name : "未绑定")} · 出镜 ${fc.appearances} 次</figure>`,
      );
    }
  }
  add("</div>");

  // 2 资产库
  add('<h2><span class="num">2</span>资产库</h2>');
  add(`<div><b>世界观</b>：${e(bible.world.summary)}</div><ul>`);
  add(`${bible.world.rules.map((r) => `<li>${e(r)}</li>`).join("")}</ul>`);
  add('<div class="grid">');
  for (const c of bible.characters) {
    const p = c.persona;
    const look = c.looks[0]!;
    const sheet = look.ref_images[0] ? media.img(look.ref_images[0], 200) : "";
    const voice = c.voice;
    add(
      `<div class="card char"><img src="${sheet}" alt=""><div>` +
        `<div>${who(c.id)} <span class="sub">${e(c.aliases.join("、"))}</span></div>` +
        `<div class="kv"><span>人设</span> ${e(p.personality)}</div>` +
        `<div class="kv"><span>说话</span> ${e(p.speech_style)}</div>` +
        `<div class="kv"><span>口头禅</span> ${e(p.catchphrases.join("、"))}</div>` +
        `<div class="kv"><span>原作结局</span> ${e(p.status_at_end)}</div>` +
        `<div class="kv"><span>造型</span> ${e(look.name)}：${e(look.description)}</div>` +
        `<div class="kv"><span>音色</span> <span class="tag ok">音色设计</span> ` +
        `${e(voice?.description)} <code>${e(voice?.voice_id)}</code></div>` +
        `<div class="kv"><span>聚类</span> <code>${e(c.speaker_cluster)} / ${e(c.face_cluster)}</code></div>` +
        "</div></div>",
    );
  }
  add("</div>");

  // 3 编剧
  const fw = script.fanwork;
  const ep = script.episodes[0];
  add('<h2><span class="num">3</span>编剧</h2><div class="cols">');
  add(
    `<div class="card"><div class="kv"><span>分叉点</span> ${e(fw.branch_point)}</div>` +
      `<div class="kv"><span>意图</span> ${e(fw.intent)}</div>` +
      `<div class="kv"><span>基调</span> ${e(fw.tone)}</div>` +
      `<div class="kv"><span>篇幅</span> ${fw.episodes} 集 × ${fw.episode_seconds} 秒，${e(fw.aspect)}</div></div>`,
  );
  add(
    `<div class="card"><div class="kv"><span>大纲</span> ${e(script.outline)}</div>` +
      `<div class="kv"><span>钩子</span> ${e(ep?.hook)}</div>` +
      `<div class="kv"><span>卡点</span> ${e(ep?.cliffhanger)}</div></div></div>`,
  );
  add(
    '<h3>分镜表</h3><div class="scroll"><table><tr><th>格</th><th>镜号</th><th>景别·角度·运镜</th>' +
      "<th>画面</th><th>台词</th><th>节奏</th><th>时长<br>预估→配音</th></tr>",
  );
  for (const s of shots) {
    const lines = s.lines
      .map(
        (ln) =>
          `${who(ln.speaker)} ${e(ln.text)} <span class='sub'>（${e(ln.delivery || ln.emotion)}）</span>`,
      )
      .join("<br>");
    add(
      `<tr><td><img class="panel-thumb" src="${media.img(`04_comic/panels/${s.id}.png`, 96)}" alt=""></td>` +
        `<td><code>${e(s.id)}</code></td><td>${e(s.shot_size)}·${e(s.angle)}·${e(s.camera)}</td>` +
        `<td>${e(s.description)}</td><td>${lines}</td><td>${e(s.beat)}</td>` +
        `<td>${(plannedDur.get(s.id) ?? 0).toFixed(1)}→<b>${s.duration.toFixed(1)}</b>s</td></tr>`,
    );
  }
  add("</table></div>");
  add(
    `<h3>审稿 <span class="tag ${script.redline_passed ? "ok" : "bad"}">红线检查${script.redline_passed ? "通过" : "未通过"}</span></h3>` +
      `<div class="sub">${e(script.review_summary)}</div>`,
  );
  for (const issue of script.review) {
    add(
      `<div class="issue"><code>${e(issue.shot ?? "全局")}</code> ` +
        `<span class="tag">${e(issue.kind)} · ${e(issue.severity)}</span> ${e(issue.note)}` +
        `<br><b>建议</b>：${e(issue.suggestion)}</div>`,
    );
  }

  // 4-6 渲染
  add(
    '<h2><span class="num">4</span>漫画稿 → <span class="num">5</span>样片 → <span class="num">6</span>成片</h2>',
  );
  add(
    '<div class="sub">同一个镜头的三次渲染：后一阶段以前一阶段锁定的画面作构图参考，' +
      "角色设定图作人物参考，所以构图和人物保持一致，只有画质和成本逐级提高。</div>",
  );
  add(`<div class="ladder" style="--n:${shots.length}"><div></div>`);
  add(shots.map((s) => `<div class="h">${e(s.id.slice(-3))}</div>`).join(""));
  for (const [label, folder] of [
    ["漫画稿 1K", "04_comic/panels"],
    ["样片 1K", "05_animatic/keyframes"],
    ["成片 2K", "06_final/keyframes"],
  ]) {
    add(`<div>${label}</div>`);
    add(shots.map((s) => `<img src="${media.img(`${folder}/${s.id}.png`, 120)}" alt="">`).join(""));
  }
  add("</div>");

  add('<div class="cols" style="margin-top:16px">');
  add(
    `<div><h3>漫画分镜稿</h3><div class="page"><img src="${media.img("04_comic/page.png", 560, 62)}" alt=""></div></div>`,
  );
  add(
    "<div><h3>样片（480p · 8fps · 配音回填时长）</h3>" +
      media.video("05_animatic/animatic.mp4", `05_animatic/keyframes/${firstShot.id}.png`) +
      "<h3>成片（720p · 24fps · 右上角 AI 标识）</h3>" +
      media.video("06_final/final.mp4", `06_final/keyframes/${firstShot.id}.png`) +
      '<div class="sub" style="margin-top:8px">视频模型只接受整数秒，按配音时长向上取整后再裁：' +
      `计费 ${billedSeconds.toFixed(0)} 秒，实际使用 ${totalDur.toFixed(1)} 秒。` +
      "文件元数据里写了隐式标识（AIGC）。</div></div>",
  );
  add("</div>");

  // 成本
  add("<h2>成本估算</h2>");
  add(
    '<div class="sub">单价是需求文档 §9 的假设值（<code>src/pipeline/ledger.ts</code>），不是供应商报价；' +
      "演示中每镜只抽 1 次卡，真实使用按 2–3 次估算。</div>",
  );
  const top = Math.max(...costByStage.values()) || 1;
  add('<table><tr><th>阶段</th><th style="width:50%"></th><th>费用</th><th>占比</th></tr>');
  for (const stage of STAGES) {
    const cost = costByStage.get(stage) ?? 0;
    add(
      `<tr><td>${stage}</td><td><div class="bar${cost === top ? " hot" : ""}" style="width:${((cost / top) * 100).toFixed(1)}%"></div></td>` +
        `<td>$${cost.toFixed(3)}</td><td>${(total ? (cost / total) * 100 : 0).toFixed(0)}%</td></tr>`,
    );
  }
  add(`<tr><th>合计</th><td></td><th>$${total.toFixed(3)}</th><td></td></tr></table>`);
  add(`<details><summary>全部 ${ledger.length} 笔调用</summary><div class='scroll'><table>`);
  add("<tr><th>阶段</th><th>类型</th><th>内容</th><th>用量</th><th>费用</th><th>模型</th></tr>");
  for (const x of ledger) {
    add(
      `<tr><td>${e(x.stage)}</td><td>${e(x.kind)}</td><td>${e(x.detail)}</td>` +
        `<td>${g(x.quantity)} ${e(x.unit)}</td><td>$${x.cost_usd.toFixed(4)}</td>` +
        `<td><code>${e(x.provider)}/${e(x.model)}</code></td></tr>`,
    );
  }
  add("</table></div></details>");

  add("<h2>产物目录</h2><table>");
  for (const [rel, desc] of [
    ["01_extract/", "绑定后的台词表、模型抽取结果"],
    ["02_bible/", "设定集 bible.json、角色设定图、音色试听"],
    ["03_script/", "script.json、storyboard.md（人读的分镜表）"],
    ["04_comic/", "逐格草稿 panels/、漫画页 page.png"],
    ["05_animatic/", "配音 audio/、关键帧、样片 animatic.mp4、回填时长后的 script.json"],
    ["06_final/", "高清关键帧、模型原始视频 raw/、成片 final.mp4"],
    ["ledger.json", "每一笔模型调用的用量与估算费用"],
  ]) {
    add(`<tr><td><code>${e(rel)}</code></td><td>${e(desc)}</td></tr>`);
  }
  add("</table></div>");

  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>流水线演示</title><style>${CSS}` +
    "body{margin:0;background:var(--background,#fff)}</style></head>" +
    `<body>${out.join("")}</body></html>`
  );
}

export async function writeReports(root: string): Promise<{ full: string; compact: string }> {
  const full = join(root, "report.html");
  await writeFile(full, buildReport(root, false), "utf8");
  const compact = join(root, "report-compact.html");
  await writeFile(compact, buildReport(root, true), "utf8");
  return { full, compact };
}
