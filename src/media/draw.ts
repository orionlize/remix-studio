/** 画面合成（@napi-rs/canvas）：漫画排版、对白气泡、字幕、AI 标识，以及模拟模型用的占位画面。 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { type Canvas, createCanvas, GlobalFonts, Image, type SKRSContext2D } from "@napi-rs/canvas";

export type Color = [number, number, number];
export type Size = [number, number];
/** 可以画到画布上的图：画布或解码后的图片。 */
export type Picture = Canvas | Image;

const FONT_CANDIDATES = [
  "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
  "/System/Library/Fonts/PingFang.ttc",
  "C:/Windows/Fonts/msyh.ttc",
];
const FONT_FAMILY = "SecondCreateCJK";

let fontPath: string | null | undefined;

/** 找一个中文字体：常见路径，找不到再问 fc-match。 */
export function cjkFontPath(): string | null {
  if (fontPath !== undefined) return fontPath;
  fontPath = FONT_CANDIDATES.find((p) => existsSync(p)) ?? null;
  if (!fontPath) {
    try {
      const found = execFileSync("fc-match", ["-f", "%{file}", "sans-serif:lang=zh"], {
        encoding: "utf8",
        timeout: 5000,
      }).trim();
      if (found && existsSync(found)) fontPath = found;
    } catch {
      // 没有 fc-match
    }
  }
  if (fontPath) GlobalFonts.registerFromPath(fontPath, FONT_FAMILY);
  return fontPath;
}

/** CSS 字体串。没有中文字体时退回 sans-serif（中文可能显示成方块）。 */
export function font(size: number): string {
  return cjkFontPath() ? `${size}px ${FONT_FAMILY}, sans-serif` : `${size}px sans-serif`;
}

const measurer = createCanvas(4, 4).getContext("2d");

export function textWidth(text: string, size: number): number {
  measurer.font = font(size);
  return measurer.measureText(text).width;
}

export function hexRgb(value: string): Color {
  const v = value.replace(/^#/, "");
  return [
    Number.parseInt(v.slice(0, 2), 16),
    Number.parseInt(v.slice(2, 4), 16),
    Number.parseInt(v.slice(4, 6), 16),
  ];
}

export function css([r, g, b]: Color, alpha = 1): string {
  return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha})`;
}

/** 同一段文字总得到同一个柔和的颜色。 */
export function colorFor(text: string): Color {
  const d = createHash("sha1").update(text).digest();
  return [70 + (d[0]! % 110), 70 + (d[1]! % 110), 80 + (d[2]! % 110)];
}

export function mix(a: Color, b: Color, t: number): Color {
  return [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as Color;
}

const WHITE: Color = [255, 255, 255];
const BLACK: Color = [0, 0, 0];

/** 按像素宽度逐字换行（中文没有空格可断）。 */
export function wrap(text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const ch of text) {
    if (ch === "\n") {
      lines.push(current);
      current = "";
      continue;
    }
    if (current && textWidth(current + ch, size) > maxWidth) {
      lines.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function canvas([w, h]: Size, fill?: Color): Canvas {
  const c = createCanvas(w, h);
  if (fill) {
    const ctx = c.getContext("2d");
    ctx.fillStyle = css(fill);
    ctx.fillRect(0, 0, w, h);
  }
  return c;
}

function ctx2d(c: Canvas): SKRSContext2D {
  const ctx = c.getContext("2d");
  ctx.textBaseline = "top";
  return ctx;
}

interface TextStyle {
  size: number;
  fill: string;
  stroke?: { width: number; color: string };
}

function text(ctx: SKRSContext2D, value: string, x: number, y: number, style: TextStyle): void {
  ctx.font = font(style.size);
  if (style.stroke) {
    ctx.lineJoin = "round";
    ctx.lineWidth = style.stroke.width * 2;
    ctx.strokeStyle = style.stroke.color;
    ctx.strokeText(value, x, y);
  }
  ctx.fillStyle = style.fill;
  ctx.fillText(value, x, y);
}

export function toPng(c: Canvas): Buffer {
  return c.toBuffer("image/png");
}

export function toJpeg(c: Canvas, quality: number): Buffer {
  return c.toBuffer("image/jpeg", quality);
}

export async function savePng(c: Canvas, path: string): Promise<string> {
  await writeFile(path, toPng(c));
  return path;
}

/** 同步解码 PNG / JPEG / WebP。 */
export function decode(data: Uint8Array): Image {
  const img = new Image();
  img.src = Buffer.from(data);
  return img;
}

export async function loadPicture(path: string): Promise<Image> {
  return decode(await readFile(path));
}

/** 缩放到指定尺寸（返回新画布）。 */
export function resize(src: Picture, [w, h]: Size): Canvas {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, w, h);
  return c;
}

export function pixelAt(src: Picture, x: number, y: number): Color {
  const c = createCanvas(src.width, src.height);
  const ctx = c.getContext("2d");
  ctx.drawImage(src, 0, 0);
  const d = ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}

function gradient([w, h]: Size, top: Color, bottom: Color): Canvas {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, css(top));
  g.addColorStop(1, css(bottom));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  return c;
}

const luma = (r: number, g: number, b: number) => (r * 299 + g * 587 + b * 114) / 1000;

/** 把接近白色的背景抠成透明。 */
export function keyWhite(src: Picture, threshold = 236): Canvas {
  const c = createCanvas(src.width, src.height);
  const ctx = c.getContext("2d");
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (luma(d[i]!, d[i + 1]!, d[i + 2]!) >= threshold) d[i + 3] = 0;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** 灰度后只保留高 bits 位，做出线稿草图的色阶感。 */
function grayPosterize(c: Canvas, bits = 3): void {
  const ctx = c.getContext("2d");
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const mask = (0xff << (8 - bits)) & 0xff;
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.round(luma(d[i]!, d[i + 1]!, d[i + 2]!)) & mask;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
}

// ---------------------------------------------------------------------------
// 角色剪影（占位）
// ---------------------------------------------------------------------------

/** 白底的角色剪影：头 + 身体 + 名牌。身体正好盖住画面中心，取中心像素就能拿到角色色。 */
export function figure(color: Color, name: string, [w, h]: Size = [600, 800]): Canvas {
  const c = canvas([w, h], WHITE);
  const ctx = ctx2d(c);
  const headR = Math.floor(w * 0.14);
  const cx = Math.floor(w / 2);
  ctx.fillStyle = css(mix(color, [255, 236, 220], 0.7));
  ctx.beginPath();
  ctx.ellipse(cx, Math.floor(h * 0.12) + headR, headR, headR, 0, 0, Math.PI * 2);
  ctx.fill();
  const [x0, y0, x1, y1] = [
    Math.floor(w * 0.28),
    Math.floor(h * 0.42),
    Math.floor(w * 0.72),
    Math.floor(h * 0.86),
  ];
  ctx.beginPath();
  ctx.roundRect(x0, y0, x1 - x0, y1 - y0, Math.floor(w * 0.12));
  ctx.fillStyle = css(color);
  ctx.fill();
  ctx.lineWidth = Math.max(2, Math.floor(w / 120));
  ctx.strokeStyle = css(mix(color, BLACK, 0.35));
  ctx.stroke();
  const size = Math.max(14, Math.floor(w / 12));
  text(ctx, name, cx - textWidth(name, size) / 2, Math.floor(h * 0.88), {
    size,
    fill: css(mix(color, BLACK, 0.4)),
  });
  return c;
}

/** 模拟的原片截图：场景色背景 + 角色剪影居中 + 时间码标签。 */
export function sourceFrame(color: Color, scene: string, label: string, [w, h]: Size = [640, 360]): Canvas {
  const base = colorFor(scene);
  const c = gradient([w, h], mix(base, WHITE, 0.25), mix(base, BLACK, 0.35));
  const ctx = ctx2d(c);
  const figH = Math.floor(h * 0.92);
  const fig = keyWhite(figure(color, "", [Math.floor(figH * 0.75), figH]));
  ctx.drawImage(fig, Math.floor((w - fig.width) / 2), Math.floor((h - fig.height) / 2));
  const size = Math.max(12, Math.floor(h / 18));
  ctx.beginPath();
  ctx.roundRect(8, 8, 8 + textWidth(label, size), 8 + size, 6);
  ctx.fillStyle = "#000";
  ctx.fill();
  text(ctx, label, 12, 10, { size, fill: "#fff" });
  return c;
}

// ---------------------------------------------------------------------------
// 模拟模型的占位画面
// ---------------------------------------------------------------------------

/** 景别 → [人物高度占画面比例, 脚底位置]。 */
const SHOT_SCALE: [string, number, number][] = [
  ["特写", 1.55, 1.3],
  ["近景", 1.05, 1.08],
  ["中景", 0.72, 0.96],
  ["全景", 0.48, 0.93],
  ["远景", 0.26, 0.9],
];

/** 按提示词画一张占位图：场景决定背景色，景别决定人物大小，参考图里的角色剪影贴进画面。 */
export function placeholderArt([w, h]: Size, prompt: string, figures: Picture[], label: string): Canvas {
  const scene = /场景：([^，,。\n]+)/.exec(prompt);
  const base = colorFor(scene ? scene[1]! : [...prompt].slice(0, 20).join(""));
  const c = gradient([w, h], mix(base, WHITE, 0.35), mix(base, BLACK, 0.45));
  const ctx = ctx2d(c);
  ctx.fillStyle = css(mix(base, BLACK, 0.55));
  ctx.fillRect(0, Math.floor(h * 0.78), w, h - Math.floor(h * 0.78));

  const [, scale, anchor] = SHOT_SCALE.find(([key]) => prompt.includes(`景别：${key}`)) ?? ["", 0.8, 0.95];
  if (figures.length) {
    const slot = w / figures.length;
    figures.forEach((fig, i) => {
      const fh = Math.floor(h * scale);
      const fw = Math.floor((fh * fig.width) / fig.height);
      const cut = keyWhite(resize(fig, [fw, fh]));
      ctx.drawImage(cut, Math.floor(slot * i + slot / 2 - fw / 2), Math.floor(h * anchor - fh));
    });
  }

  if (prompt.includes("黑白")) grayPosterize(c);

  // 底部：模拟标签 + 提示词摘要（看得出这张图是按什么要求画的）
  const bodySize = Math.max(12, Math.floor(w / 34));
  const lines = wrap(prompt.replace(/\s+/g, " "), bodySize, w - 40).slice(0, 3);
  const boxH = (bodySize + 6) * lines.length + 16;
  ctx.fillStyle = "rgba(0,0,0,0.59)";
  ctx.fillRect(0, h - boxH, w, boxH);
  lines.forEach((line, i) => {
    text(ctx, line, 20, h - boxH + 8 + i * (bodySize + 6), { size: bodySize, fill: "rgb(235,235,235)" });
  });
  const labelSize = Math.max(12, Math.floor(w / 30));
  const top = h - boxH - labelSize - 18;
  ctx.beginPath();
  ctx.roundRect(12, top, 12 + textWidth(label, labelSize), labelSize + 10, 6);
  ctx.fillStyle = "rgb(20,20,20)";
  ctx.fill();
  text(ctx, label, 18, top + 3, { size: labelSize, fill: "#fff" });
  return c;
}

// ---------------------------------------------------------------------------
// 漫画排版
// ---------------------------------------------------------------------------

export interface Bubble {
  speaker: string;
  text: string;
  color: Color;
}

export interface Panel {
  image: Picture;
  shotId: string;
  caption: string;
  bubbles: Bubble[];
  sfx?: string | null;
}

function drawBubble(
  ctx: SKRSContext2D,
  b: Bubble,
  x0: number,
  y: number,
  maxW: number,
  right: boolean,
): number {
  const nameSize = 15;
  const textSize = 19;
  const lines = wrap(b.text, textSize, maxW - 28);
  const w = Math.floor(
    Math.max(textWidth(b.speaker, nameSize), ...lines.map((s) => textWidth(s, textSize))) + 28,
  );
  const h = nameSize + 6 + lines.length * (textSize + 5) + 16;
  const x = right ? x0 + maxW - w : x0;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 16);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#000";
  ctx.stroke();
  // 尾巴：先画白色三角，再盖住和气泡相接的那段边线
  const tailX = x + (right ? w - 30 : 30);
  ctx.beginPath();
  ctx.moveTo(tailX - 8, y + h - 1);
  ctx.lineTo(tailX, y + h + 14);
  ctx.lineTo(tailX + 8, y + h - 1);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillRect(tailX - 7, y + h - 3, 14, 4);
  text(ctx, b.speaker, x + 14, y + 8, { size: nameSize, fill: css(b.color) });
  lines.forEach((line, i) => {
    text(ctx, line, x + 14, y + 8 + nameSize + 6 + i * (textSize + 5), { size: textSize, fill: "#000" });
  });
  return h + 18;
}

/** 把镜头排成漫画页：网格排版，程序加对白气泡和拟声字（不让模型画字，方便改）。 */
export function comicPage(panels: Panel[], title: string, columns = 2, panelWidth = 420): Canvas {
  const gutter = 24;
  const header = 86;
  const first = panels[0];
  const ratio = first ? first.image.height / first.image.width : 16 / 9;
  const panelH = Math.floor(panelWidth * ratio);
  const captionH = 34;
  const rows = Math.ceil(panels.length / columns);
  const pageW = columns * panelWidth + (columns + 1) * gutter;
  const pageH = header + rows * (panelH + captionH + gutter) + gutter;
  const page = canvas([pageW, pageH], [250, 248, 243]);
  const ctx = ctx2d(page);
  text(ctx, title, gutter, 24, { size: 30, fill: "rgb(20,20,20)" });

  panels.forEach((panel, i) => {
    const r = Math.floor(i / columns);
    const col = i % columns;
    const x = gutter + col * (panelWidth + gutter);
    const y = header + r * (panelH + captionH + gutter);
    ctx.drawImage(panel.image, x, y, panelWidth, panelH);
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#000";
    ctx.strokeRect(x, y, panelWidth, panelH);
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, textWidth(panel.shotId, 16) + 16, 26);
    text(ctx, panel.shotId, x + 8, y + 3, { size: 16, fill: "#fff" });
    let by = y + 40;
    panel.bubbles.forEach((bubble, j) => {
      by += drawBubble(ctx, bubble, x + 12, by, Math.floor(panelWidth * 0.78), j % 2 === 1);
    });
    if (panel.sfx) {
      const sx = x + panelWidth - textWidth(panel.sfx, 28) - 16;
      text(ctx, panel.sfx, sx, y + panelH - 150, {
        size: 28,
        fill: "#fff",
        stroke: { width: 4, color: "#000" },
      });
    }
    const caption = wrap(panel.caption, 15, panelWidth)[0] ?? "";
    text(ctx, caption, x, y + panelH + 8, { size: 15, fill: "rgb(80,80,80)" });
  });
  return page;
}

// ---------------------------------------------------------------------------
// 样片 / 成片的叠加层
// ---------------------------------------------------------------------------

/** 整帧透明的字幕层：角色名用角色色，台词白字黑边。 */
export function subtitleOverlay([w, h]: Size, speaker: string, line: string, color: Color): Canvas {
  const c = canvas([w, h]);
  const ctx = ctx2d(c);
  const textSize = Math.max(16, Math.floor(w / 22));
  const nameSize = Math.max(12, Math.floor(w / 30));
  const stroke = { width: 3, color: "#000" };
  const y = Math.floor(h * 0.8);
  text(ctx, speaker, (w - textWidth(speaker, nameSize)) / 2, y - nameSize - 8, {
    size: nameSize,
    fill: css(color),
    stroke,
  });
  wrap(line, textSize, w * 0.86).forEach((ln, i) => {
    text(ctx, ln, (w - textWidth(ln, textSize)) / 2, y + i * (textSize + 6), {
      size: textSize,
      fill: "#fff",
      stroke,
    });
  });
  return c;
}

/** 显式标识（《人工智能生成合成内容标识办法》要求）。 */
export function aigcBadge(label = "AI 生成 · 非官方二创", height = 40): Canvas {
  const size = Math.floor(height * 0.5);
  const w = Math.floor(textWidth(label, size) + height);
  const c = canvas([w, height]);
  const ctx = ctx2d(c);
  ctx.beginPath();
  ctx.roundRect(0, 0, w - 1, height - 1, Math.floor(height / 2));
  ctx.fillStyle = "rgba(0,0,0,0.59)";
  ctx.fill();
  text(ctx, label, Math.floor(height / 2), Math.floor((height - size) / 2) - 1, {
    size,
    fill: "rgba(255,255,255,0.92)",
  });
  return c;
}
