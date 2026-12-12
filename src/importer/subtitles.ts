/**
 * 字幕解析：SRT / WebVTT / ASS(SSA)。
 *
 * 有字幕时台词文本直接用字幕（比语音识别准），时间段交给解析进程算声纹。
 * 字幕组常见的双语字幕（一行中文一行外文）按项目语言只留一种；
 * ASS 里片头片尾歌词、画面注释一类的样式跳过，不算台词。
 */

export interface Cue {
  start: number;
  end: number;
  text: string;
}

const CJK = /[぀-ヿ㐀-鿿가-힯豈-﫿]/;

/** 00:01:02,500 / 00:01:02.500 / 01:02.500 / 0:01:02.50 → 秒 */
export function parseTime(value: string): number | null {
  const m = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\s*$/.exec(value);
  if (!m) return null;
  const [, h, min, s, frac] = m;
  const fraction = frac ? Number(frac) / 10 ** frac.length : 0;
  return Number(h ?? 0) * 3600 + Number(min) * 60 + Number(s) + fraction;
}

/**
 * 双语字幕只留一种语言：项目是中日韩语时留含中日韩文字的行，否则留不含的行。
 * 单语字幕原样返回。
 */
export function pickLanguage(lines: string[], language: string | null): string[] {
  if (lines.length < 2 || !language) return lines;
  const cjk = lines.filter((l) => CJK.test(l));
  if (cjk.length === 0 || cjk.length === lines.length) return lines;
  const wantCjk = /^(zh|ja|ko|yue|cmn|chi|zho|jpn|kor)/i.test(language);
  return wantCjk ? cjk : lines.filter((l) => !CJK.test(l));
}

function clean(text: string): string {
  return text
    .replace(/<[^>]+>/g, "") // <i> <font> <c.xxx> 等
    .replace(/\{[^}]*\}/g, "") // ASS 特效标签
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function finish(cues: Cue[], language: string | null): Cue[] {
  const out: Cue[] = [];
  for (const cue of cues.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const lines = pickLanguage(
      cue.text
        .split("\n")
        .map(clean)
        .filter((l) => l.length > 0),
      language,
    );
    const text = lines.join(" ").replace(/\s+/g, " ").trim();
    if (!text || cue.end <= cue.start) continue;
    const prev = out[out.length - 1];
    // ASS 做特效时常把同一句拆成几条重叠的字幕
    if (prev && prev.text === text && cue.start <= prev.end + 0.05) {
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }
    out.push({ start: cue.start, end: cue.end, text });
  }
  return out;
}

/** SRT 和 WebVTT：空行分块，块里找 "开始 --> 结束" 行，后面是文本。 */
function parseBlocks(content: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of content.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    const [a, b] = lines[at]!.split("-->");
    const start = parseTime(a ?? "");
    const end = parseTime((b ?? "").trim().split(/\s+/)[0] ?? ""); // WebVTT 时间后面可能跟位置设置
    if (start === null || end === null) continue;
    cues.push({ start, end, text: lines.slice(at + 1).join("\n") });
  }
  return cues;
}

// 片头片尾歌词、画面文字注释、制作人员等，不是台词
const NON_DIALOGUE_STYLE =
  /(^|[\s_-])(op|ed|song|lyrics?|karaoke|sign|title|staff|credit|note|logo)s?($|[\s_\d-])|注释|注解|歌词|片头|片尾|标题|制作/i;

function parseAss(content: string): Cue[] {
  const cues: Cue[] = [];
  let format: string[] | null = null;
  let inEvents = false;
  for (const raw of content.replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inEvents = line.toLowerCase() === "[events]";
      continue;
    }
    if (!inEvents) continue;
    if (line.toLowerCase().startsWith("format:")) {
      format = line
        .slice(7)
        .split(",")
        .map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!line.toLowerCase().startsWith("dialogue:") || !format) continue;
    // 最后一个字段是 Text，里面可以有逗号
    const parts = line.slice(9).split(",");
    const fields = [...parts.slice(0, format.length - 1), parts.slice(format.length - 1).join(",")];
    const get = (name: string) => fields[format!.indexOf(name)]?.trim() ?? "";
    const text = get("text");
    if (NON_DIALOGUE_STYLE.test(get("style"))) continue;
    if (/\\p[1-9]/.test(text)) continue; // 矢量绘图，不是文字
    const start = parseTime(get("start"));
    const end = parseTime(get("end"));
    if (start === null || end === null) continue;
    cues.push({ start, end, text: text.replace(/\\[Nn]/g, "\n").replace(/\\h/g, " ") });
  }
  return cues;
}

export type SubtitleFormat = "srt" | "vtt" | "ass";

export function detectFormat(content: string, filename = ""): SubtitleFormat {
  const head = content.replace(/^﻿/, "").trimStart();
  if (head.startsWith("WEBVTT")) return "vtt";
  if (/^\[script info\]/i.test(head) || /\n\[events\]/i.test(content)) return "ass";
  if (/\.(ass|ssa)$/i.test(filename)) return "ass";
  if (/\.vtt$/i.test(filename)) return "vtt";
  return "srt";
}

export function parseSubtitles(
  content: string,
  { filename = "", language = null as string | null } = {},
): Cue[] {
  const text = content.replace(/^﻿/, "");
  const cues = detectFormat(text, filename) === "ass" ? parseAss(text) : parseBlocks(text);
  return finish(cues, language);
}

/** 字幕文件常见编码：UTF-8（含 BOM）、UTF-16、GB18030（老的简体字幕）。 */
export function decodeSubtitleFile(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("gb18030").decode(data);
  }
}
