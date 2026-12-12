/** 媒体输入的通用处理：判断远程引用、识别 MIME、生成 data URI。 */

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ImageSource } from "./base.ts";

const REMOTE_PREFIXES = ["http://", "https://", "data:", "mm_file://"];

const SUFFIX_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".txt": "text/plain",
};

const MIME_EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };

/** 已经是供应商能直接使用的引用（URL、data URI、已上传文件），不需要再处理。 */
export function isRemoteRef(value: unknown): value is string {
  return typeof value === "string" && REMOTE_PREFIXES.some((p) => value.startsWith(p));
}

export function sniffImageMime(data: Uint8Array): string | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function guessMime(name: string): string {
  return SUFFIX_MIME[extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** 读取本地图片或图片字节，返回字节、MIME、文件名。 */
export async function readImage(src: ImageSource): Promise<{ data: Uint8Array; mime: string; name: string }> {
  if (typeof src !== "string") {
    const mime = sniffImageMime(src);
    if (!mime) throw new Error("无法识别的图片字节，只支持 PNG / JPEG / WebP");
    return { data: src, mime, name: `image${MIME_EXT[mime] ?? ""}` };
  }
  const data = await readFile(src);
  return { data, mime: sniffImageMime(data) ?? guessMime(src), name: basename(src) };
}

export function toDataUri(data: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(data).toString("base64")}`;
}

/** 按文件头判断音频格式（mock 生成 wav，MiniMax 默认 mp3）。 */
export function audioExt(data: Uint8Array): string {
  const head = Buffer.from(data.subarray(0, 4)).toString("latin1");
  if (head === "RIFF") return "wav";
  if (head === "fLaC") return "flac";
  return "mp3";
}
