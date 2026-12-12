import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FIXTURES, replies, runDemo } from "../src/demo/runner.ts";
import * as draw from "../src/media/draw.ts";
import { allShots, Bible, Script } from "../src/models.ts";
import { Ledger, type LedgerEntry } from "../src/pipeline/ledger.ts";
import { billedSeconds } from "../src/pipeline/render.ts";
import { checkReferences } from "../src/pipeline/script.ts";
import { cameraMove, motionPrompt } from "../src/pipeline/shots.ts";
import { type GenerationMeta, InvalidRequestError, Msg } from "../src/providers/base.ts";
import { MockProvider } from "../src/providers/mock/provider.ts";
import { tmpDir } from "./helpers.ts";

const hasFfmpeg = !spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).error;
const quiet = () => {};
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

describe("演示流水线", () => {
  test("离线跑通全流程", { skip: !hasFfmpeg && "需要 ffmpeg", timeout: 300_000 }, async () => {
    const out = join(await tmpDir(), "demo");
    await runDemo(out, { log: quiet, pollInterval: 0 });

    for (const rel of [
      "01_extract/source.json",
      "02_bible/bible.json",
      "03_script/storyboard.md",
      "04_comic/page.png",
      "05_animatic/animatic.mp4",
      "06_final/final.mp4",
      "report.html",
      "report-compact.html",
    ]) {
      assert.ok(existsSync(join(out, rel)), rel);
    }
    assert.equal(existsSync(join(out, ".mock")), false);

    // 待校对：低置信度的 u08、未绑定的 u10
    const source = readJson(join(out, "01_extract/source.json"));
    const pending = source.utterances
      .filter((u: { confidence: number; speaker: string | null }) => u.confidence < 0.8 || !u.speaker)
      .map((u: { id: string }) => u.id);
    assert.deepEqual(pending, ["u08", "u10"]);

    // 样片阶段用配音时长回填了镜头时长和台词偏移
    const planned = Script.parse(readJson(join(out, "03_script/script.json")));
    const filled = Script.parse(readJson(join(out, "05_animatic/script.json")));
    for (const shot of allShots(filled)) {
      for (const ln of shot.lines) assert.ok(ln.audio && ln.duration_ms && ln.offset !== null, shot.id);
    }
    assert.notDeepEqual(
      allShots(filled).map((s) => s.duration),
      allShots(planned).map((s) => s.duration),
    );

    // 成片时长 ≈ 回填后的镜头时长之和，且带隐式 AI 标识
    const probe = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:format_tags=comment",
        "-of",
        "json",
        join(out, "06_final/final.mp4"),
      ],
      { encoding: "utf8" },
    );
    const fmt = JSON.parse(probe).format;
    const total = allShots(filled).reduce((t, s) => t + s.duration, 0);
    assert.ok(Math.abs(Number(fmt.duration) - total) < 0.5, `${fmt.duration} vs ${total}`);
    assert.ok(fmt.tags.comment.startsWith("AIGC"));

    // 成本集中在成片阶段；精简版报告能内嵌展示
    const ledger: LedgerEntry[] = readJson(join(out, "ledger.json"));
    const byStage = new Map<string, number>();
    for (const x of ledger) byStage.set(x.stage, (byStage.get(x.stage) ?? 0) + x.cost_usd);
    const top = [...byStage].sort((a, b) => b[1] - a[1])[0]!;
    assert.equal(top[0], "成片");
    assert.ok(statSync(join(out, "report-compact.html")).size < 512 * 1024);
    assert.equal(readFileSync(join(out, "report-compact.html"), "utf8").includes("<video"), false);

    // 再跑一次会覆盖上次的演示输出
    await runDemo(out, { log: quiet, pollInterval: 0 });
  });

  test("拒绝清理不是演示输出的目录", async () => {
    const dir = await tmpDir();
    await writeFile(join(dir, "keep.txt"), "x");
    await assert.rejects(runDemo(dir, { log: quiet }), /不是空目录/);
    assert.ok(existsSync(join(dir, "keep.txt")));
  });
});

function fixtureBible(): Bible {
  const extracted = replies().extract_story as {
    world: unknown;
    characters: { look: unknown }[];
    locations: unknown;
    events: unknown;
  };
  return Bible.parse({
    world: extracted.world,
    characters: extracted.characters.map((c) => ({ ...c, looks: [c.look] })),
    locations: extracted.locations,
    events: extracted.events,
  });
}

const storyboard = () => Script.shape.scenes.parse((replies().storyboard as { scenes: unknown }).scenes);

describe("编剧校验", () => {
  test("预设分镜引用的 ID 都在资产库里", () => {
    checkReferences(fixtureBible(), storyboard());
  });

  test("报告未知的场景、角色和说话人", () => {
    const data = structuredClone(replies().storyboard) as {
      scenes: {
        location: string;
        shots: { characters: { id: string }[]; lines: { speaker: string }[] }[];
      }[];
    };
    data.scenes[0]!.location = "moon";
    data.scenes[0]!.shots[0]!.characters[0]!.id = "ghost";
    data.scenes[0]!.shots[1]!.lines[0]!.speaker = "nobody";
    const scenes = Script.shape.scenes.parse(data.scenes);
    assert.throws(
      () => checkReferences(fixtureBible(), scenes),
      (err: Error) => ["moon", "ghost", "nobody"].every((k) => err.message.includes(k)),
    );
  });

  test("预设数据前后一致", () => {
    const fanwork = readJson(join(FIXTURES, "fanwork.json"));
    assert.ok(["9:16", "16:9"].includes(fanwork.aspect));
    const frames = readJson(join(FIXTURES, "frames.json"));
    for (const fc of readJson(join(FIXTURES, "source.json")).face_clusters) assert.ok(fc.id in frames, fc.id);
  });
});

describe("逐镜工具", () => {
  test("运镜映射到动态分镜和视频指令", () => {
    assert.equal(cameraMove("缓推"), "push");
    assert.equal(cameraMove("缓拉"), "pull");
    assert.equal(cameraMove("跟拍"), "pan");
    assert.equal(cameraMove("固定"), "static");
    const shot = storyboard()[0]!.shots[0]!;
    assert.equal(shot.camera, "缓推");
    assert.equal(
      motionPrompt(fixtureBible(), shot),
      `[Push in] ${shot.description}。苏晚${shot.characters[0]!.action}`,
    );
  });

  test("视频计费秒数取整并夹在 4–15 秒", () => {
    assert.deepEqual([1.2, 4.01, 9, 22].map(billedSeconds), [4, 5, 9, 15]);
  });
});

describe("账单", () => {
  test("按阶段汇总", () => {
    const ledger = new Ledger();
    const meta: GenerationMeta = { provider: "p", model: "m", requestId: null, usage: {}, elapsedS: 0 };
    ledger.image("漫画稿", "x", 2, "1K", meta);
    ledger.video("成片", "y", 5, "768P", meta);
    const byStage = ledger.byStage();
    assert.ok(close(byStage.get("漫画稿")!, 0.06));
    assert.ok(close(byStage.get("成片")!, 0.5));
    assert.ok(close(ledger.total(), 0.56));
    assert.throws(() => ledger.image("漫画稿", "x", 1, "8K", meta), /单价/);
  });
});

describe("模拟供应商", () => {
  test("对话只认识预设的任务代号", async () => {
    const mock = new MockProvider(await tmpDir(), { known: { ok: true } });
    await assert.rejects(mock.chat([Msg.user("没有任务代号")]), InvalidRequestError);
    const result = await mock.chat([Msg.system("任务代号：known"), Msg.user("hi")]);
    assert.deepEqual(JSON.parse(result.content), { ok: true });
    assert.ok((result.meta.usage.prompt_tokens as number) > 0);
  });

  test("设定图从参考帧中心取角色色", async () => {
    const mock = new MockProvider(await tmpDir(), {});
    const frame = draw.toPng(draw.sourceFrame([59, 110, 165], "断崖", "E12 03:10"));
    const result = await mock.generateImage({
      prompt: "角色设定图。角色：林舟，青衫",
      references: [frame],
      aspectRatio: "3:4",
    });
    const sheet = draw.decode(result.images[0]!.data);
    assert.deepEqual([sheet.width, sheet.height], [768, 1024]);
    assert.deepEqual(draw.pixelAt(sheet, sheet.width / 2, sheet.height / 2), [59, 110, 165]);
  });
});
