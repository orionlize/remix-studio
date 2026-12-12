#!/usr/bin/env node
/**
 * 命令行入口：
 * - `sc demo` 离线演示整条流水线；
 * - `sc import` 导入原作视频，生成资产库；`sc analyzer` 安装和检查本地解析进程；
 * - `sc minimax <子命令>` 单独试用各项模型能力。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import { loadDotenv } from "./config.ts";
import { runDemo } from "./demo/runner.ts";
import { parseExcludeSpec } from "./importer/exclude.ts";
import { analyzerServiceFromEnv, faceServiceFromEnv } from "./importer/remote.ts";
import { DEFAULTS, runImport } from "./importer/run.ts";
import { ANALYZER_DIR, findPython, models, SidecarAnalyzer, venvPython } from "./importer/sidecar.ts";
import { AnalyzerError, type ProgressFn } from "./importer/types.ts";
import {
  type ChatMessage,
  type GenerationMeta,
  Msg,
  ProviderError,
  type ReasoningEffort,
  type VideoTask,
  waitForVideo,
} from "./providers/base.ts";
import { MiniMaxProvider } from "./providers/minimax/provider.ts";

const OUTPUT_DIR = join("outputs", "minimax");

const VOICE_NOTICE =
  "提示：克隆音色仅限本地私用。公开发布含真人可识别声音的作品前，请确认已获授权" +
  "（见 docs/requirements-research.md §2）。克隆的音色 7 天不用会被服务端删除，请保留好参考音频。";

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const defaultOutput = (kind: string, ext: string) => join(OUTPUT_DIR, `${kind}-${stamp()}.${ext}`);

async function save(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

function printMeta(meta: GenerationMeta): void {
  const usage = Object.keys(meta.usage).length ? JSON.stringify(meta.usage) : "-";
  console.error(
    `[${meta.provider}/${meta.model}] 耗时 ${meta.elapsedS}s · 用量 ${usage}` +
      (meta.requestId ? ` · request_id ${meta.requestId}` : ""),
  );
}

const float = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new InvalidArgumentError("需要数字");
  return n;
};
const int = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new InvalidArgumentError("需要整数");
  return n;
};
const collect = (v: string, prev: string[] = []) => [...prev, v];

async function downloadVideo(p: MiniMaxProvider, task: VideoTask, output?: string): Promise<void> {
  const out = output ?? defaultOutput("video", "mp4");
  await p.download(task.url!, out);
  console.log(`已保存：${out}`);
  printMeta(task.meta);
}

/** 进度：终端里原地刷新一行，重定向到文件时每 25% 打一行。 */
function progressPrinter(): { progress: ProgressFn; log: (message: string) => void } {
  const tty = process.stderr.isTTY;
  let active = false;
  let lastStage = "";
  let lastPct = -100;
  const clear = () => {
    if (active) process.stderr.write("\r\x1b[2K");
    active = false;
  };
  return {
    log: (message) => {
      clear();
      console.log(message);
    },
    progress: (stage, done, total) => {
      const pct = total ? Math.min(100, Math.floor((100 * done) / total)) : 0;
      if (tty) {
        process.stderr.write(`\r\x1b[2K    ${stage} ${pct}%`);
        active = true;
        if (done >= total) clear();
      } else if (stage !== lastStage || pct >= lastPct + 25 || done >= total) {
        console.error(`    ${stage} ${pct}%`);
        lastStage = stage;
        lastPct = pct;
      }
    },
  };
}

function exec(cmd: string, args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const proc = spawn(cmd, args, { stdio: "inherit" });
    proc.on("error", (err) => fail(new Error(`无法运行 ${cmd}：${err.message}`)));
    proc.on("close", (code) =>
      code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(" ")} 失败（退出码 ${code}）`)),
    );
  });
}

function minimaxProviders() {
  const p = MiniMaxProvider.fromEnv();
  return { llm: p, tts: p, voice: p, image: p, video: p };
}

export function buildProgram(): Command {
  const program = new Command("sc").description("二创工作台命令行").showHelpAfterError();

  program
    .command("demo")
    .description("用模拟数据离线跑完整条流水线（不调用 API、不花钱）")
    .option("-o, --output <dir>", "输出目录", "outputs/demo")
    .action(async (opts: { output: string }) => {
      await runDemo(opts.output);
    });

  program
    .command("import")
    .description("导入原作视频：本地解析 → 设定抽取 → 人工校对 → 资产库（重跑会从停下的地方继续）")
    .argument("<project>", "项目目录（一部原作一个目录）")
    .argument("[videos...]", "视频文件或目录；已导入的项目可以不给")
    .option("--subs <file>", "外挂字幕，按顺序对应每个视频（可重复）；不给时自动找同名字幕", collect)
    .option("--title <title>", "原作名，默认用项目目录名")
    .addOption(new Option("--kind <kind>", "原作类型（新项目必填）").choices(["animation", "live_action"]))
    .option("--lang <code>", "台词语言：zh / yue / ja / ko / en，默认自动识别")
    .option("--style <style>", "真人原作生成设定图时的转绘风格，默认“国漫动画风格”")
    .addOption(
      new Option("--separate <mode>", "人声分离：samples 只分离挑出的样本 / full 整集分离（慢）/ off 不分离")
        .choices(["samples", "full", "off"])
        .default(DEFAULTS.separate),
    )
    .addOption(
      new Option(
        "--analyzer <mode>",
        "模型推理在哪跑：local 本机的 tools/analyzer / remote 解析服务（云服务器、有显卡的机器）/ none 只用字幕；" +
          "默认设了 SC_ANALYZER_SERVICE 就用 remote，否则 local",
      ).choices(["local", "remote", "none"]),
    )
    .option(
      "--analyzer-service <url>",
      "解析服务地址：人脸、声音解析、人声分离都交给它（默认读 SC_ANALYZER_SERVICE；令牌放 .env 的 SC_ANALYZER_SERVICE_TOKEN）",
    )
    .addOption(
      new Option(
        "--until <step>",
        "做到哪一步：analyze 只做本地解析（不花钱）/ extract 到校对文件 / bible 到资产库",
      )
        .choices(["analyze", "extract", "bible"])
        .default("bible"),
    )
    .option("--approve", "确认 review.json（等同于把 approved 改成 true）")
    .option("--threads <n>", "本地解析线程数", int, Math.min(8, availableParallelism()))
    .option("--scene-threshold <x>", `镜头切分灵敏度，越小切得越碎（默认 ${DEFAULTS.sceneThreshold}）`, float)
    .option("--frame-interval <s>", `抽帧间隔秒数（默认 ${DEFAULTS.frameInterval}）`, float)
    .option(
      "--speaker-threshold <x>",
      `声纹聚类阈值，越大分得越细（默认 ${DEFAULTS.speakerThreshold}）`,
      float,
    )
    .option(
      "--face-threshold <x>",
      `人脸聚类阈值，越大分得越细（默认真人 ${DEFAULTS.faceThreshold.live_action}、动画 ${DEFAULTS.faceThreshold.animation}）`,
      float,
    )
    .option(
      "--face-service <url>",
      "只把人脸检测与特征交给另一台机器上的服务，声音仍按 --analyzer（默认读 SC_FACE_SERVICE；令牌放 .env 的 SC_FACE_SERVICE_TOKEN）",
    )
    .option(
      "--exclude <ranges>",
      "排除不属于正片的时间段（广告、片头片尾曲），写进 project.json：[集号=]起-止[,起-止]，" +
        "如 24:30-（所有集 24:30 到片尾）、3=0-1:30（第 3 集）、3=none（清空）；可重复",
      collect,
    )
    .action(async (projectDir: string, videos: string[], opts) => {
      const printer = progressPrinter();
      const hooks = { onProgress: printer.progress, onLog: (m: string) => printer.log(`    ${m}`) };
      const serviceUrl: string | undefined = opts.analyzerService ?? process.env.SC_ANALYZER_SERVICE;
      const mode: string = opts.analyzer ?? (serviceUrl ? "remote" : "local");
      if (mode === "remote" && !serviceUrl)
        throw new Error(
          "--analyzer remote 需要解析服务地址：--analyzer-service http://… 或 .env 里的 SC_ANALYZER_SERVICE",
        );
      const analyzer =
        mode === "none"
          ? null
          : mode === "remote"
            ? analyzerServiceFromEnv(serviceUrl, hooks)
            : new SidecarAnalyzer(hooks);
      const lang = opts.lang === undefined ? undefined : opts.lang === "auto" ? null : String(opts.lang);
      const faceAnalyzer = faceServiceFromEnv(opts.faceService ?? process.env.SC_FACE_SERVICE, hooks);
      await runImport({
        projectDir,
        videos,
        subtitles: opts.subs,
        title: opts.title,
        kind: opts.kind,
        language: lang,
        style: opts.style,
        separate: opts.separate,
        analyzer,
        faceAnalyzer,
        providers: minimaxProviders,
        until: opts.until,
        approve: Boolean(opts.approve),
        threads: opts.threads,
        sceneThreshold: opts.sceneThreshold,
        frameInterval: opts.frameInterval,
        speakerThreshold: opts.speakerThreshold,
        faceThreshold: opts.faceThreshold,
        exclude: (opts.exclude as string[] | undefined)?.map(parseExcludeSpec),
        log: printer.log,
      });
    });

  const an = program
    .command("analyzer")
    .description("解析进程（Python：语音识别、声纹、人脸、人声分离），本机跑或做成解析服务给别的机器用");

  an.command("setup")
    .description(
      "创建虚拟环境、安装依赖、下载模型（约 400MB，存在 SC_MODELS_DIR，默认 ~/.cache/second-create/models）",
    )
    .option(
      "--python <cmd>",
      "用来创建虚拟环境的 Python（3.10+）",
      process.platform === "win32" ? "python" : "python3",
    )
    .option("--models <groups...>", "要下载的模型组：audio / live_action / animation", [
      "audio",
      "live_action",
      "animation",
    ])
    .action(async (opts: { python: string; models: string[] }) => {
      const venv = join(ANALYZER_DIR, ".venv");
      if (!existsSync(venvPython())) {
        console.log(`创建虚拟环境：${venv}`);
        await exec(opts.python, ["-m", "venv", venv]);
      }
      console.log("安装依赖：sherpa-onnx、onnxruntime、opencv、numpy、soundfile …");
      await exec(venvPython(), [
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "-q",
        "-e",
        ANALYZER_DIR,
      ]);
      console.log(`下载模型：${opts.models.join("、")} …`);
      const printer = progressPrinter();
      const status = await models(venvPython(), opts.models, {
        onProgress: printer.progress,
        onLog: printer.log,
      });
      const missing = Object.entries(status.models).filter(([, m]) => !m.ready);
      console.log(`模型目录：${status.dir}`);
      console.log(missing.length ? `还缺：${missing.map(([n]) => n).join("、")}` : "本地解析已就绪。");
    });

  an.command("status")
    .description("检查本地解析进程和模型；设了 SC_ANALYZER_SERVICE / SC_FACE_SERVICE 时也检查解析服务")
    .option("--analyzer-service <url>", "检查这个解析服务（默认读 SC_ANALYZER_SERVICE）")
    .option("--face-service <url>", "检查这个人脸服务（默认读 SC_FACE_SERVICE）")
    .action(async (opts) => {
      const services = [
        ["解析服务", analyzerServiceFromEnv(opts.analyzerService ?? process.env.SC_ANALYZER_SERVICE)],
        ["人脸服务", faceServiceFromEnv(opts.faceService ?? process.env.SC_FACE_SERVICE)],
      ] as const;
      let remoteOnly = false;
      for (const [label, service] of services) {
        if (!service) continue;
        try {
          const h = await service.health();
          const mark = (ok: boolean | undefined) => (ok ? "✔" : "✘");
          const kinds = Object.entries(h.kinds)
            .map(([k, ok]) => `${mark(ok)} ${k}`)
            .join("  ");
          console.log(`${label}：${service.url}　版本 ${h.version}`);
          console.log(`  人脸（${h.device}）：${kinds}`);
          if (h.features.includes("audio")) {
            const audio = Object.entries(h.audio_models)
              .map(([k, ok]) => `${mark(ok)} ${k}`)
              .join("  ");
            const busy = h.jobs ? `　排队 ${h.jobs.queued}${h.jobs.running ? "，有任务在跑" : ""}` : "";
            console.log(`  声音（${h.audio_device ?? "cpu"}）：${audio}${busy}`);
          } else console.log("  声音：旧版服务只有人脸，更新服务端 tools/analyzer 后重启");
          if (label === "解析服务") remoteOnly = true;
        } catch (err) {
          console.log(`✘ ${(err as Error).message}`);
          process.exitCode = 1;
        }
      }
      const python = findPython();
      if (!python && remoteOnly) {
        console.log("本机没有装解析进程：导入时模型推理全部走解析服务");
        return;
      }
      if (!python) {
        console.log("没有找到本地解析进程。运行：pnpm sc analyzer setup");
        process.exitCode = 1;
        return;
      }
      const local = new SidecarAnalyzer({ python });
      const version = await local.version();
      const status = await models(python);
      console.log(`Python：${python}\nsc_analyzer：${version}\n模型目录：${status.dir}`);
      try {
        const d = await local.devices();
        console.log(`本地推理设备：人脸 ${d.faces}，声音 ${d.audio}`);
      } catch (err) {
        console.log(`✘ ${(err as Error).message}`);
        process.exitCode = 1;
      }
      for (const [name, m] of Object.entries(status.models)) {
        console.log(`  ${m.ready ? "✔" : "✘"} ${name.padEnd(12)} ${m.purpose}`);
      }
      if (Object.values(status.models).some((m) => !m.ready)) {
        console.log("缺的模型运行 pnpm sc analyzer setup 下载");
        process.exitCode = 1;
      }
    });

  const mm = program.command("minimax").description("试用 MiniMax 的各项能力");

  mm.command("chat")
    .description("文本对话")
    .argument("<prompt>")
    .option("--system <text>")
    .option("--model <name>")
    .addOption(new Option("--effort <level>").choices(["low", "medium", "high", "xhigh", "max"]))
    .option("--show-reasoning")
    .action(async (prompt: string, opts) => {
      const messages: ChatMessage[] = [];
      if (opts.system) messages.push(Msg.system(opts.system));
      messages.push(Msg.user(prompt));
      const result = await MiniMaxProvider.fromEnv().chat(messages, {
        model: opts.model,
        reasoningEffort: opts.effort as ReasoningEffort | undefined,
      });
      if (opts.showReasoning && result.reasoning) {
        console.error(`—— 思考 ——\n${result.reasoning}\n—— 回复 ——`);
      }
      console.log(result.content);
      printMeta(result.meta);
    });

  mm.command("tts")
    .description("语音合成")
    .argument("<text>")
    .requiredOption("--voice <id>", "音色 ID，可用 `sc minimax voices` 查看")
    .option("--model <name>")
    .option("--speed <n>", "语速 0.5–2", float, 1)
    .option("--emotion <name>", "happy / sad / angry / fearful / disgusted / surprised / calm")
    .option("--language <name>", "语种增强，如 Chinese、Japanese")
    .addOption(new Option("--format <fmt>").choices(["mp3", "wav", "flac"]).default("mp3"))
    .option("-o, --output <file>")
    .action(async (text: string, opts) => {
      const result = await MiniMaxProvider.fromEnv().synthesize({
        text,
        voiceId: opts.voice,
        model: opts.model,
        speed: opts.speed,
        emotion: opts.emotion,
        language: opts.language,
        audioFormat: opts.format,
      });
      const out = opts.output ?? defaultOutput("tts", result.audioFormat);
      await save(out, result.audio);
      console.log(`已保存：${out}（时长 ${result.durationMs} ms）`);
      printMeta(result.meta);
    });

  mm.command("voices")
    .description("列出音色")
    .addOption(
      new Option("--type <type>")
        .choices(["all", "system", "voice_cloning", "voice_generation"])
        .default("all"),
    )
    .action(async (opts) => {
      const voices = await MiniMaxProvider.fromEnv().listVoices(opts.type);
      for (const [group, items] of Object.entries(voices)) {
        if (!items.length) continue;
        console.log(`## ${group}（${items.length}）`);
        for (const v of items) {
          const desc = Array.isArray(v.description) ? v.description.join("；") : "";
          console.log(`  ${v.voice_id}  ${v.voice_name ?? ""}  ${desc}`.trimEnd());
        }
      }
    });

  mm.command("clone")
    .description("克隆音色（10 秒到 5 分钟的干净人声）")
    .argument("<audio>")
    .requiredOption("--voice-id <id>")
    .option("--preview-text <text>", "生成一段试听")
    .option("--prompt-audio <file>", "可选：8 秒以内的示例音频，提升相似度")
    .option("--prompt-text <text>", "示例音频的逐字文本，以标点结尾")
    .option("--language <name>")
    .action(async (audio: string, opts) => {
      console.error(VOICE_NOTICE);
      const result = await MiniMaxProvider.fromEnv().cloneVoice(audio, opts.voiceId, {
        previewText: opts.previewText,
        promptAudio: opts.promptAudio,
        promptText: opts.promptText,
        language: opts.language,
      });
      console.log(`音色已克隆：${result.voiceId}`);
      if (result.previewUrl) console.log(`试听地址（有时效）：${result.previewUrl}`);
      printMeta(result.meta);
    });

  mm.command("design")
    .description("用文字描述生成音色")
    .argument("<description>", "例如：二十岁出头的青年男声，清冷，语速偏慢")
    .requiredOption("--preview-text <text>")
    .option("--voice-id <id>")
    .option("-o, --output <file>")
    .action(async (description: string, opts) => {
      const result = await MiniMaxProvider.fromEnv().designVoice(description, opts.previewText, {
        voiceId: opts.voiceId,
      });
      console.log(`音色已生成：${result.voiceId}`);
      if (result.previewAudio) {
        const out = opts.output ?? defaultOutput("voice-design", "mp3");
        await save(out, result.previewAudio);
        console.log(`试听已保存：${out}`);
      }
      printMeta(result.meta);
    });

  mm.command("image")
    .description("生成图片（可带参考图）")
    .argument("<prompt>")
    .option("--ref <file>", "参考图，可重复，最多 16 张", collect)
    .option("--model <name>")
    .option("-n <count>", "张数", int, 1)
    .option("--aspect <ratio>", "画幅，如 9:16")
    .addOption(new Option("--area <area>").choices(["1K", "2K", "4K"]).default("1K"))
    .addOption(new Option("--format <fmt>").choices(["png", "jpeg", "webp"]).default("png"))
    .option("-o, --output <dir>", "输出目录")
    .action(async (prompt: string, opts) => {
      const result = await MiniMaxProvider.fromEnv().generateImage({
        prompt,
        model: opts.model,
        references: opts.ref ?? [],
        n: opts.n,
        aspectRatio: opts.aspect,
        area: opts.area,
        outputFormat: opts.format,
      });
      const dir = opts.output ?? OUTPUT_DIR;
      const ext = opts.format === "jpeg" ? "jpg" : opts.format;
      const s = stamp();
      for (const [i, image] of result.images.entries()) {
        const path = join(dir, `image-${s}-${i + 1}.${ext}`);
        await save(path, image.data);
        console.log(`已保存：${path}（${image.size}）`);
      }
      for (const failure of result.failures) console.error(`有一张生成失败：${JSON.stringify(failure)}`);
      printMeta(result.meta);
      if (!result.images.length) process.exitCode = 1;
    });

  mm.command("video")
    .description("生成视频（默认 480P 草稿）")
    .argument("<prompt>")
    .option("--first <file>", "首帧图片")
    .option("--last <file>", "尾帧图片")
    .option("--ref <file>", "参考图，可重复，最多 9 张", collect)
    .option("--model <name>")
    .addOption(new Option("--resolution <res>").choices(["480P", "768P", "2K"]).default("480P"))
    .option("--duration <s>", "时长（整数秒）", int, 5)
    .option("--ratio <ratio>", "画幅，文生视频必填，如 9:16")
    .option("--audio", "让模型生成音频（默认关闭）")
    .option("--no-wait", "只提交，不等结果")
    .option("--poll <s>", "轮询间隔（秒）", float, 10)
    .option("--timeout <s>", "最长等待（秒）", float, 1800)
    .option("-o, --output <file>")
    .action(async (prompt: string, opts) => {
      const p = MiniMaxProvider.fromEnv();
      const task = await p.submitVideo({
        prompt,
        model: opts.model,
        resolution: opts.resolution,
        duration: opts.duration,
        ratio: opts.ratio,
        firstFrame: opts.first,
        lastFrame: opts.last,
        referenceImages: opts.ref ?? [],
        generateAudio: Boolean(opts.audio),
      });
      console.log(`已提交视频任务：${task.taskId}`);
      if (!opts.wait) {
        console.log(`之后用 \`sc minimax video-status ${task.taskId}\` 查询并下载`);
        return;
      }
      let last = "";
      const done = await waitForVideo(p, task.taskId, {
        pollInterval: opts.poll,
        timeout: opts.timeout,
        onUpdate: (t) => {
          if (t.status !== last) {
            last = t.status;
            console.error(`  状态：${t.status}`);
          }
        },
      });
      await downloadVideo(p, done, opts.output);
    });

  mm.command("video-status")
    .description("查询视频任务，成功则下载")
    .argument("<taskId>")
    .option("-o, --output <file>")
    .action(async (taskId: string, opts) => {
      const p = MiniMaxProvider.fromEnv();
      const task = await p.getVideo(taskId);
      console.log(`任务 ${task.taskId}：${task.status}${task.error ? `（${task.error}）` : ""}`);
      if (task.status === "succeeded" && task.url) await downloadVideo(p, task, opts.output);
    });

  return program;
}

export async function main(argv = process.argv): Promise<number> {
  loadDotenv();
  try {
    await buildProgram().parseAsync(argv);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (err) {
    if (err instanceof ProviderError) console.error(`[${err.name}] ${err.describe()}`);
    else if (err instanceof AnalyzerError) console.error(`[本地解析] ${err.message}`);
    else if (err instanceof Error) console.error(`错误：${err.message}`);
    else console.error(`错误：${String(err)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
