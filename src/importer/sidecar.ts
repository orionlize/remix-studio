/**
 * 调用 tools/analyzer 的 Python 解析进程。
 *
 * 每次调用起一个进程：请求写进 JSON 文件，结果从 JSON 文件读回；
 * 进度和日志是 stderr 上的逐行 JSON（{"type":"progress"|"log"|"error", ...}）。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { z } from "zod";
import {
  type Analyzer,
  AnalyzerError,
  type AudioRequest,
  AudioResult,
  type Devices,
  type FacesRequest,
  FacesResult,
  type ProgressFn,
  type SeparatedClip,
  SeparateResult,
} from "./types.ts";

export const ANALYZER_DIR = resolve(import.meta.dirname, "..", "..", "tools", "analyzer");

const SETUP_HINT =
  "先运行：pnpm sc analyzer setup（或用 SC_ANALYZER_PYTHON 指定已装好 sc_analyzer 的 Python）";

/** 虚拟环境里的 Python；也可以用环境变量 SC_ANALYZER_PYTHON 指定。 */
export function venvPython(): string {
  return process.platform === "win32"
    ? join(ANALYZER_DIR, ".venv", "Scripts", "python.exe")
    : join(ANALYZER_DIR, ".venv", "bin", "python");
}

export function findPython(): string | null {
  const env = process.env.SC_ANALYZER_PYTHON;
  if (env) return env;
  const venv = venvPython();
  return existsSync(venv) ? venv : null;
}

interface RunResult {
  stdout: string;
  code: number;
  error: string | null;
  tail: string;
}

/** 起一个 python -m sc_analyzer 进程，逐行解析 stderr。 */
export function runSidecar(
  python: string,
  args: string[],
  { onProgress, onLog }: { onProgress?: ProgressFn; onLog?: (message: string) => void } = {},
): Promise<RunResult> {
  return new Promise((ok, fail) => {
    const proc = spawn(python, ["-m", "sc_analyzer", ...args], {
      cwd: ANALYZER_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    });
    let stdout = "";
    let buffer = "";
    let tail = "";
    let error: string | null = null;
    const handle = (line: string) => {
      if (!line.trim()) return;
      let msg: { type?: string; stage?: string; done?: number; total?: number; message?: string } | null =
        null;
      if (line.startsWith("{")) {
        try {
          msg = JSON.parse(line);
        } catch {
          msg = null;
        }
      }
      if (msg?.type === "progress" && msg.stage) onProgress?.(msg.stage, msg.done ?? 0, msg.total ?? 0);
      else if (msg?.type === "log" && msg.message) onLog?.(msg.message);
      else if (msg?.type === "error") error = msg.message ?? "未知错误";
      else tail = `${tail}${line}\n`.slice(-3000); // 第三方库的警告等
    };
    proc.stdout.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
    });
    proc.stderr.setEncoding("utf8").on("data", (c: string) => {
      buffer += c;
      let i = buffer.indexOf("\n");
      while (i >= 0) {
        handle(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        i = buffer.indexOf("\n");
      }
    });
    proc.on("error", (err) =>
      fail(new AnalyzerError(`无法启动解析进程 ${python}：${err.message}。${SETUP_HINT}`)),
    );
    proc.on("close", (code) => {
      handle(buffer);
      ok({ stdout, code: code ?? 1, error, tail });
    });
  });
}

export interface SidecarOptions {
  python?: string;
  onProgress?: ProgressFn;
  onLog?: (message: string) => void;
}

export class SidecarAnalyzer implements Analyzer {
  readonly name = "sc_analyzer";
  readonly python: string;
  readonly onProgress: ProgressFn | undefined;
  readonly onLog: ((message: string) => void) | undefined;
  #version: string | null = null;

  constructor(opts: SidecarOptions = {}) {
    const python = opts.python ?? findPython();
    if (!python) throw new AnalyzerError(`没有找到本地解析进程。${SETUP_HINT}`);
    this.python = python;
    this.onProgress = opts.onProgress;
    this.onLog = opts.onLog;
  }

  async #call<S extends z.ZodType>(command: string, request: unknown, schema: S): Promise<z.infer<S>> {
    const dir = await mkdtemp(join(tmpdir(), "sc-analyzer-"));
    try {
      const req = join(dir, "request.json");
      const out = join(dir, "result.json");
      await writeFile(req, JSON.stringify(request), "utf8");
      const run = await runSidecar(this.python, [command, "--request", req, "--out", out], {
        onProgress: this.onProgress,
        onLog: this.onLog,
      });
      if (run.code !== 0 || !existsSync(out)) {
        const detail = run.error ?? run.tail.trim().split("\n").slice(-5).join("\n");
        const hint = /No module named|FileNotFoundError|找不到模型|setup/.test(detail)
          ? `\n${SETUP_HINT}`
          : "";
        throw new AnalyzerError(`解析进程 ${command} 失败：${detail || `退出码 ${run.code}`}${hint}`);
      }
      return schema.parse(JSON.parse(await readFile(out, "utf8")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async version(): Promise<string> {
    if (this.#version === null) {
      const run = await runSidecar(this.python, ["version"]);
      if (run.code !== 0) throw new AnalyzerError(`解析进程无法运行：${run.tail.trim()}\n${SETUP_HINT}`);
      this.#version = String((JSON.parse(run.stdout) as { version: string }).version);
    }
    return this.#version;
  }

  /** 看 SC_FACE_DEVICE、SC_AUDIO_DEVICE（默认 auto）实际会用的设备。 */
  async devices(): Promise<Devices> {
    const run = await runSidecar(this.python, ["devices"]);
    if (run.code !== 0) throw new AnalyzerError(`设备不可用：${run.error ?? run.tail.trim()}`);
    const { faces, audio } = JSON.parse(run.stdout) as Devices;
    return { faces, audio };
  }

  audio(req: AudioRequest): Promise<AudioResult> {
    return this.#call("audio", req, AudioResult);
  }

  faces(req: FacesRequest): Promise<FacesResult> {
    return this.#call("faces", req, FacesResult);
  }

  async separate(items: { input: string; output: string }[], threads: number): Promise<SeparatedClip[]> {
    if (items.length === 0) return [];
    return (await this.#call("separate", { items, threads }, SeparateResult)).items;
  }
}

export interface ModelStatus {
  purpose: string;
  ready: boolean;
  path: string;
}

/** 查看（或下载）模型。groups 为空时只查看。 */
export async function models(
  python: string,
  download: string[] = [],
  opts: { onProgress?: ProgressFn; onLog?: (message: string) => void } = {},
): Promise<{ dir: string; models: Record<string, ModelStatus> }> {
  const args = download.length ? ["models", "--download", ...download] : ["models"];
  const run = await runSidecar(python, args, opts);
  if (run.code !== 0) throw new AnalyzerError(`模型检查失败：${run.error ?? run.tail.trim()}`);
  return JSON.parse(run.stdout);
}
