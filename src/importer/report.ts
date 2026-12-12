/**
 * 导入报告：校对 review.json 时对照着看。
 *
 * - import-report.html：引用项目里的图片和音频，能直接试听原声样本；
 * - import-report-compact.html：缩略图内嵌、不含音频，单文件可分享（不含原声，避免外传）。
 */

import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Bible, needsReview, type SourceEpisode, SourceWork } from "../models.ts";
import { clock } from "../pipeline/extract.ts";
import type { LedgerEntry } from "../pipeline/ledger.ts";
import { e, Media } from "../pipeline/report.ts";
import { CSS } from "../pipeline/report-css.ts";
import { Project } from "./project.ts";
import { Review } from "./review.ts";

const SOURCE_NAME: Record<string, string> = {
  external: "外挂字幕",
  embedded: "内嵌字幕",
  asr: "语音识别",
  none: "无",
};

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function optional<T>(path: string, parse: (v: unknown) => T): T | null {
  return existsSync(path) ? parse(readJson(path)) : null;
}

export type ImportStage = "analyzed" | "review" | "bible";

const REASON_SHORT: Record<string, string> = {
  manual: "手动",
  static_edge: "首尾静止段",
  static_shot: "静止长镜头·仅人脸",
  opening_ending: "片头片尾曲",
  recap: "前情提要",
  song: "歌曲 / 配乐",
};

function excludedCell(ep: SourceEpisode): string {
  const notes = [
    ep.excluded_lines ? `台词 ${ep.excluded_lines} 句没收` : "",
    ep.filtered_lines ? `另有 ${ep.filtered_lines} 句判定不是对白（歌词、配乐、赞助播报）` : "",
  ].filter(Boolean);
  if (!ep.excluded.length && !notes.length) return "-";
  const ranges = ep.excluded.map(
    (r) => `${clock(r.start)}–${clock(r.end)} ${e(REASON_SHORT[r.reason] ?? r.reason)}`,
  );
  return [...ranges, ...notes.map((n) => `<span class="sub">${n}</span>`)].join("<br>");
}

export function buildImportReport(root: string, compact: boolean, stage: ImportStage): string {
  const media = new Media(root, compact);
  const project = Project.parse(readJson(join(root, "project.json")));
  const source = SourceWork.parse(readJson(join(root, "00_source", "source.json")));
  // 只做了本地解析时，01_extract 里可能是上一次的旧结果，不用
  const bound =
    stage === "analyzed"
      ? null
      : optional(join(root, "01_extract", "source.json"), (v) => SourceWork.parse(v));
  const review = optional(join(root, "review.json"), (v) => Review.parse(v));
  const bible =
    stage === "bible" ? optional(join(root, "02_bible", "bible.json"), (v) => Bible.parse(v)) : null;
  const ledger = optional(join(root, "ledger.json"), (v) => v as LedgerEntry[]) ?? [];
  const extracted = optional(
    join(root, "01_extract", "extract.json"),
    (v) => v as { unbound_notes?: Record<string, string> },
  );
  const summaries = new Map(
    (bound ?? source).episodes.map((ep) => [ep.number, { title: ep.title, summary: ep.summary }]),
  );

  // 聚类 → 角色名（以 review.json 为准）
  const owner = new Map<string, string>();
  for (const c of review?.characters ?? []) {
    for (const s of [...c.speaker_clusters, ...c.face_clusters]) owner.set(s, c.name);
  }
  const ignored = new Set(review?.ignored_clusters ?? []);
  const tagFor = (cluster: string) =>
    ignored.has(cluster)
      ? '<span class="tag">已忽略</span>'
      : owner.has(cluster)
        ? `<span class="tag ok">${e(owner.get(cluster))}</span>`
        : '<span class="tag bad">未绑定</span>';
  const faceById = new Map(source.face_clusters.map((f) => [f.id, f]));
  const utterances = (bound ?? source).utterances;
  const pending = utterances.filter((u) =>
    bound ? needsReview(u) : u.confidence < 0.8 || u.speaker_cluster === "SPK_?",
  );
  const cost = ledger.reduce((t, x) => t + x.cost_usd, 0);
  const duration = source.episodes.reduce((t, ep) => t + (ep.duration ?? 0), 0);

  const out: string[] = [];
  const add = (s: string) => out.push(s);
  add(`<div class="r"><h1>《${e(project.title)}》导入报告</h1>`);
  add(
    `<div class="sub">${project.kind === "live_action" ? "真人" : "动画"}原作 · ` +
      `台词语言 ${e(project.language ?? "自动识别")} · 项目目录 <code>${e(root)}</code></div>`,
  );
  add('<div class="chips">');
  for (const [label, value] of [
    ["集数", `${source.episodes.length}`],
    ["总时长", clock(duration)],
    ["镜头", `${source.shots.length}`],
    ["台词", `${utterances.length} 句`],
    ["说话人", `${source.speaker_clusters.length}`],
    ["人脸", `${source.face_clusters.length}`],
    ["待校对", `${pending.length} 句`],
    ["累计成本", `$${cost.toFixed(3)}`],
  ]) {
    add(`<span class="chip">${label} <b>${e(value)}</b></span>`);
  }
  add("</div>");

  // 下一步
  const dir = JSON.stringify(root);
  const next: Record<ImportStage, [string, string]> = {
    analyzed: [
      "本地解析完成（没有调用任何付费接口）。下一步让对话模型概括剧情、给聚类起名：",
      `pnpm sc import ${dir} --until extract`,
    ],
    review: [
      "对话模型给出了角色和聚类绑定的建议，写在 review.json 里。对照本报告改好后确认，才会生成资产库（设定图和音色要花钱）：",
      `编辑 ${join(root, "review.json")}\npnpm sc import ${dir} --approve`,
    ],
    bible: [
      "资产库已生成：02_bible/bible.json。改了 review.json 可以重跑，没变的角色会沿用已生成的设定图和音色。",
      "",
    ],
  };
  const [text, cmd] = next[stage];
  add(`<div class="next"><b>下一步</b>　${e(text)}${cmd ? `<pre>${e(cmd)}</pre>` : ""}</div>`);

  // 1 分集
  add('<h2><span class="num">1</span>分集</h2><div class="scroll"><table>');
  add(
    "<tr><th>集</th><th>文件</th><th>时长</th><th>镜头</th><th>台词来源</th><th>台词</th><th>排除段</th><th>梗概</th></tr>",
  );
  for (const ep of source.episodes) {
    const key = `E${String(ep.number).padStart(2, "0")}`;
    const t = optional(
      join(root, "analysis", key, "transcript.json"),
      (v) => v as { data?: { source?: string } },
    );
    const s = summaries.get(ep.number);
    add(
      `<tr><td>${ep.number}</td><td><code>${e(basename(ep.video ?? ""))}</code></td>` +
        `<td>${clock(ep.duration ?? 0)}</td><td>${source.shots.filter((x) => x.episode === ep.number).length}</td>` +
        `<td>${e(SOURCE_NAME[t?.data?.source ?? ""] ?? "-")}</td>` +
        `<td>${utterances.filter((u) => u.episode === ep.number).length}</td>` +
        `<td>${excludedCell(ep)}</td>` +
        `<td>${s?.title ? `<b>${e(s.title)}</b> ` : ""}${e(s?.summary ?? "") || '<span class="sub">（还没概括）</span>'}</td></tr>`,
    );
  }
  add("</table></div>");
  if (source.episodes.some((ep) => ep.excluded.length)) {
    add(
      '<div class="sub">排除段里的台词和人脸不参与聚类。判断错了可以在 project.json 里改：' +
        "每集的 <code>exclude</code> 是手动排除段，<code>auto_exclude: false</code> 关掉自动排除；" +
        "也可以用 <code>--exclude</code> 追加（如 <code>--exclude 0-1:30</code>）。</div>",
    );
  }

  // 2 说话人
  add('<h2><span class="num">2</span>说话人（声纹聚类）</h2>');
  add(
    '<div class="sub">同一个人的台词按声纹归成一簇。原声样本与克隆参考音频<b>只能本地使用</b>；' +
      "资产库默认用“音色设计”生成不对应真人的音色。" +
      (compact ? "精简版不含音频。" : "") +
      "</div>",
  );
  const mixed = source.speaker_clusters.filter((c) => c.uncertain).map((c) => c.id);
  if (mixed.length)
    add(
      `<div class="sub">⚠ ${e(mixed.join("、"))} 标了“待确认”：配不上任何一张脸，声音也不像同一个人，` +
        "多半是几个人的喊叫、尖叫被归到了一起。不要把它整个绑给一个角色，校对时逐句改。</div>",
    );
  add('<div class="grid">');
  for (const c of source.speaker_clusters) {
    const own = utterances.filter((u) => u.speaker_cluster === c.id);
    const co = new Map<string, number>();
    for (const u of own) if (u.face_cluster) co.set(u.face_cluster, (co.get(u.face_cluster) ?? 0) + 1);
    const topFace = [...co.entries()].sort((a, b) => b[1] - a[1])[0];
    const face = faceById.get(c.face_cluster ?? topFace?.[0] ?? "");
    add(
      `<div class="card"><div><b>${e(c.id)}</b> ${tagFor(c.id)}` +
        (c.uncertain ? ' <span class="tag bad">待确认（多人混合）</span>' : "") +
        "</div>",
    );
    add(
      `<div class="kv"><span>台词</span> ${c.lines} 句 / ${Math.round(c.seconds)} 秒 · ` +
        `<span>集</span> ${c.episodes.join("、")}</div>`,
    );
    if (face?.crops[0]) {
      add(
        `<div class="kv"><span>${c.face_cluster ? "最可能是" : "说话时常同框"}</span> ${e(face.id)}（` +
          (c.face_cluster
            ? `同框 ${Math.round(100 * (c.face_share ?? 0))}%，平时的 ${c.face_lift} 倍`
            : `${Math.round((100 * (co.get(face.id) ?? 0)) / Math.max(1, own.length))}%`) +
          `）` +
          ` <img class="panel-thumb" src="${media.img(face.crops[0], 64)}" alt=""></div>`,
      );
    }
    for (const s of c.samples) {
      add(
        `<div class="sample">${media.audio(s.path)}<div>E${s.episode} ${clock(s.start)} · ` +
          `${e(s.emotion ?? "-")} · ${s.snr_db === null ? "" : `信噪比 ${s.snr_db}dB · `}得分 ${s.score}</div>` +
          `<div>“${e(s.text)}”</div></div>`,
      );
    }
    if (c.clone_reference)
      add(`<div class="kv"><span>克隆参考（本地）</span> ${media.audio(c.clone_reference)}</div>`);
    const lines = own.slice(0, 4).map((u) => `<li>${e(u.text)}</li>`);
    if (lines.length) add(`<details><summary>台词举例</summary><ul>${lines.join("")}</ul></details>`);
    add("</div>");
  }
  add("</div>");
  if (source.speaker_clusters.length === 0)
    add('<div class="sub">没有声纹聚类（没启用本地解析，或视频没有音轨）。</div>');

  // 3 人脸
  add('<h2><span class="num">3</span>人脸聚类</h2>');
  const merges = source.merge_suggestions;
  if (merges.length) {
    const thumb = (id: string) => {
      const crop = faceById.get(id)?.crops[0];
      return crop ? ` <img class="panel-thumb" src="${media.img(crop, 64)}" alt="">` : "";
    };
    add(
      '<div class="next"><b>可能是同一个人</b>　相似度略低于阈值、又从没同框的聚类。是同一个角色的话，' +
        "在 review.json 里把它们都写进这个角色的 <code>face_clusters</code>（或 <code>speaker_clusters</code>）。<ul>",
    );
    for (const m of merges) {
      const [a, b] = m.clusters;
      add(
        `<li>${m.kind === "face" ? "人脸" : "声纹"} <b>${e(a)}</b>${m.kind === "face" ? thumb(a) : ""} ${tagFor(a)} 和 ` +
          `<b>${e(b)}</b>${m.kind === "face" ? thumb(b) : ""} ${tagFor(b)} · 相似度 ${m.similarity.toFixed(2)}</li>`,
      );
    }
    add("</ul></div>");
  }
  add(
    '<div class="sub">小图用来认人；半身代表帧会作为设定图的参考' +
      (project.kind === "live_action" ? "（真人原作会风格化转绘，不还原真人长相）" : "") +
      "。</div>",
  );
  add('<div class="grid">');
  for (const f of source.face_clusters) {
    add(`<div class="card"><div><b>${e(f.id)}</b> ${tagFor(f.id)}</div>`);
    add(
      `<div class="kv"><span>出镜</span> ${f.appearances} 帧 / ${f.shots} 个镜头 · <span>集</span> ${f.episodes.join("、")}</div>`,
    );
    add(`<div class="crops">${f.crops.map((p) => `<img src="${media.img(p, 112)}" alt="">`).join("")}</div>`);
    if (!compact || f.frames.length) {
      add(
        `<div class="portraits">${f.frames
          .slice(0, compact ? 2 : 4)
          .map((p) => `<img src="${media.img(p, 180)}" alt="">`)
          .join("")}</div>`,
      );
    }
    add("</div>");
  }
  add("</div>");
  if (source.face_clusters.length === 0) add('<div class="sub">没有人脸聚类。</div>');

  // 4 校对
  add('<h2><span class="num">4</span>角色与校对</h2>');
  if (review) {
    add(
      `<div class="kv"><span>review.json</span> ${review.approved ? '<span class="tag ok">已确认</span>' : '<span class="tag bad">待确认</span>'}</div>`,
    );
    add(
      '<div class="scroll"><table><tr><th>角色 ID</th><th>名字</th><th>声纹聚类</th><th>人脸聚类</th></tr>',
    );
    for (const c of review.characters) {
      add(
        `<tr><td><code>${e(c.id)}</code></td><td>${e(c.name)}</td>` +
          `<td>${e(c.speaker_clusters.join("、") || "-")}</td><td>${e(c.face_clusters.join("、") || "-")}</td></tr>`,
      );
    }
    add("</table></div>");
  } else {
    add('<div class="sub">还没有 review.json：先运行到设定抽取（--until extract）。</div>');
  }
  for (const [cluster, note] of Object.entries(extracted?.unbound_notes ?? {})) {
    add(`<div class="issue"><b>${e(cluster)}</b>：${e(note)}</div>`);
  }
  if (pending.length) {
    add(
      `<details${stage === "review" ? " open" : ""}><summary>待校对台词 ${pending.length} 句（最多列 200 句）</summary>`,
    );
    add(
      '<div class="scroll"><table><tr><th>ID</th><th>时间</th><th>声纹 / 人脸</th><th>台词</th><th>置信度</th></tr>',
    );
    for (const u of pending.slice(0, 200)) {
      add(
        `<tr><td><code>${e(u.id)}</code></td><td>E${u.episode} ${clock(u.start)}</td>` +
          `<td><code>${e(u.speaker_cluster)} / ${e(u.face_cluster ?? "-")}</code></td>` +
          `<td>${e(u.text)}</td><td>${u.confidence.toFixed(2)}</td></tr>`,
      );
    }
    add("</table></div></details>");
  }

  // 5 资产库
  if (bible) {
    add('<h2><span class="num">5</span>资产库</h2>');
    add(`<div><b>世界观</b>：${e(bible.world.summary)}</div>`);
    add('<div class="grid">');
    for (const c of bible.characters) {
      const sheet = c.looks[0]?.ref_images[0];
      add(`<div class="card char">${sheet ? `<img src="${media.img(sheet, 192)}" alt="">` : ""}<div>`);
      add(
        `<div><span class="who" style="background:${e(c.color)}">${e(c.name)}</span> <code>${e(c.id)}</code></div>`,
      );
      add(`<div class="kv"><span>人设</span> ${e(c.persona.personality)}</div>`);
      add(`<div class="kv"><span>外貌</span> ${e(c.looks[0]?.description)}</div>`);
      add(`<div class="kv"><span>音色</span> ${e(c.voice?.description ?? "-")}</div>`);
      if (c.voice?.sample)
        add(`<div class="kv"><span>设计音色试听</span> ${media.audio(c.voice.sample)}</div>`);
      add(
        `<div class="kv"><span>原声样本（本地）</span> ${c.voice_samples.length} 段` +
          `${c.voice_reference ? " + 克隆参考" : ""}</div>`,
      );
      add("</div></div>");
    }
    add("</div>");
  }

  // 6 镜头
  add(`<h2><span class="num">${bible ? 6 : 5}</span>镜头关键帧</h2>`);
  const perEpisode = compact ? 12 : 60;
  for (const ep of source.episodes) {
    const shots = source.shots.filter((s) => s.episode === ep.number && s.keyframe);
    if (shots.length === 0) continue;
    const step = Math.max(1, Math.ceil(shots.length / perEpisode));
    const shown = shots.filter((_, i) => i % step === 0);
    add(
      `<details${ep === source.episodes[0] ? " open" : ""}><summary>第 ${ep.number} 集：${shots.length} 个镜头` +
        `${step > 1 ? `（每 ${step} 个显示 1 个）` : ""}</summary><div class="strip">`,
    );
    for (const s of shown)
      add(`<figure><img src="${media.img(s.keyframe!, 120, 60)}" alt="">${clock(s.start)}</figure>`);
    add("</div></details>");
  }

  add(
    '<h2>合规提示</h2><div class="sub">原声样本、克隆参考音频、原片截图只用于本地创作参考，不要随作品发布。' +
      "公开发布的作品要带 AI 生成标识；真人原作的角色形象做风格化转绘，不还原真人长相。</div>",
  );
  add("</div>");
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${e(project.title)} 导入报告</title><style>${CSS}` +
    "body{margin:0;background:var(--background,#fff)}</style></head>" +
    `<body>${out.join("")}</body></html>`
  );
}

export async function writeImportReports(
  root: string,
  stage: ImportStage,
): Promise<{ full: string; compact: string }> {
  const full = join(root, "import-report.html");
  await writeFile(full, buildImportReport(root, false, stage), "utf8");
  const compact = join(root, "import-report-compact.html");
  await writeFile(compact, buildImportReport(root, true, stage), "utf8");
  return { full, compact };
}
