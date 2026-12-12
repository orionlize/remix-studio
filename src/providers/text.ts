/** 模型回复的文本处理：剥离思考内容、提取 JSON。 */

const THINK_RE = /<think>([\s\S]*?)<\/think>/g;
const FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/g;

/** 把混在正文里的 <think>…</think> 拆出来，返回 [正文, 思考内容]。 */
export function splitThink(text: string): [string, string | null] {
  const parts = [...text.matchAll(THINK_RE)].map((m) => m[1]!.trim());
  if (parts.length === 0) return [text, null];
  return [text.replace(THINK_RE, "").trim(), parts.join("\n")];
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** 从 start（一个 { 或 [）开始找到配平的结束位置；字符串里的括号不算。找不到返回 -1。 */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * 从模型回复里取出 JSON。
 * 依次尝试：整段文本、``` 代码块、从第一个 { 或 [ 开始的完整片段。
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed, ...[...trimmed.matchAll(FENCE_RE)].map((m) => m[1]!)];
  for (const candidate of candidates) {
    const parsed = tryParse(candidate.trim());
    if (parsed.ok) return parsed.value;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = balancedEnd(trimmed, i);
    if (end < 0) continue;
    const parsed = tryParse(trimmed.slice(i, end));
    if (parsed.ok) return parsed.value;
  }
  throw new Error("模型回复中没有找到合法的 JSON");
}
