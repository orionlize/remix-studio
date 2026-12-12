import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detectCuts, shotsFromCuts } from "../src/importer/analyze.ts";
import {
  absorbSmall,
  cleanAsrText,
  dissolveJunk,
  durationScore,
  expandBox,
  linkFaces,
  mergeByFaces,
  pickSamples,
  pullByFaces,
  reassign,
  sampleScore,
  settleWeak,
  splitByFaces,
  suggestMerges,
  windowSpans,
} from "../src/importer/assemble.ts";
import {
  averageLinkage,
  clusterBatches,
  confidence,
  normalize,
  toVec,
  type Vec,
} from "../src/importer/cluster.ts";
import {
  dropCovered,
  findRepeats,
  lineDrop,
  mainLanguage,
  musicRuns,
  parseClock,
  parseExcludeSpec,
  SIG_H,
  SIG_W,
  type SigFrame,
  staticEdges,
  staticLongShots,
  staticShots,
} from "../src/importer/exclude.ts";
import {
  addEpisodes,
  applyExcludes,
  chineseNumber,
  episodeNumber,
  Project,
} from "../src/importer/project.ts";
import { RemoteAnalyzer } from "../src/importer/remote.ts";
import { applyReview, loadReview, proposeReview, Review } from "../src/importer/review.ts";
import { runImport } from "../src/importer/run.ts";
import { decodeSubtitleFile, parseSubtitles, parseTime, pickLanguage } from "../src/importer/subtitles.ts";
import type {
  Analyzer,
  AudioRequest,
  AudioResult,
  FacesRequest,
  FacesResult,
  SeparatedClip,
} from "../src/importer/types.ts";
import * as draw from "../src/media/draw.ts";
import { runFfmpeg } from "../src/media/ffmpeg.ts";
import { Bible, SourceWork, type Utterance } from "../src/models.ts";
import { condense, type ExtractResult } from "../src/pipeline/extract.ts";
import type { LedgerEntry } from "../src/pipeline/ledger.ts";
import { MockProvider } from "../src/providers/mock/provider.ts";
import { tmpDir } from "./helpers.ts";

const hasFfmpeg = !spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).error;
const quiet = () => {};
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// ---------------------------------------------------------------------------
// 字幕
// ---------------------------------------------------------------------------

describe("字幕解析", () => {
  test("时间格式", () => {
    assert.equal(parseTime("00:01:02,500"), 62.5);
    assert.equal(parseTime("01:02.250"), 62.25);
    assert.equal(parseTime("0:01:02.50"), 62.5);
    assert.equal(parseTime("1:00:00.000"), 3600);
    assert.equal(parseTime("abc"), null);
  });

  test("SRT：去标签、合并多行、跳过空字幕", () => {
    const srt =
      "﻿1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>你好</i>\r\n世界\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n\r\n";
    assert.deepEqual(parseSubtitles(srt), [{ start: 1, end: 2.5, text: "你好 世界" }]);
  });

  test("WebVTT：时间行后面的位置设置不影响解析", () => {
    const vtt = "WEBVTT\n\n00:01.000 --> 00:02.000 align:start position:10%\n<c.yellow>Hi</c> there\n";
    assert.deepEqual(parseSubtitles(vtt), [{ start: 1, end: 2, text: "Hi there" }]);
  });

  test("ASS：跳过歌词和注释样式、去特效标签、合并重叠的重复字幕", () => {
    const ass = [
      "[Script Info]",
      "Title: x",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\an8}他说：\\N等等，我来了",
      "Dialogue: 0,0:00:02.90,0:00:04.00,Default,,0,0,0,,{\\fad(0,200)}他说： 等等，我来了",
      "Dialogue: 0,0:00:05.00,0:00:06.00,OP-JP,,0,0,0,,{\\k20}ra{\\k20}la",
      "Dialogue: 0,0:00:05.00,0:00:06.00,注释,,0,0,0,,本集出现的地名",
      "Comment: 0,0:00:07.00,0:00:08.00,Default,,0,0,0,,不是台词",
      "Dialogue: 0,0:00:09.00,0:00:10.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0",
    ].join("\n");
    assert.deepEqual(parseSubtitles(ass), [{ start: 1, end: 4, text: "他说： 等等，我来了" }]);
  });

  test("双语字幕按项目语言只留一种", () => {
    assert.deepEqual(pickLanguage(["你好", "Hello"], "zh"), ["你好"]);
    assert.deepEqual(pickLanguage(["你好", "Hello"], "en"), ["Hello"]);
    assert.deepEqual(pickLanguage(["你好", "Hello"], null), ["你好", "Hello"]);
    assert.deepEqual(pickLanguage(["第一行", "第二行"], "zh"), ["第一行", "第二行"]);
  });

  test("老字幕的 GB18030 编码", () => {
    // "你好" 的 GBK 编码
    assert.equal(decodeSubtitleFile(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3])), "你好");
    assert.equal(decodeSubtitleFile(new TextEncoder().encode("你好")), "你好");
  });
});

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------

describe("项目与集数", () => {
  test("从文件名猜集数", () => {
    const cases: [string, number | null][] = [
      ["Show.S01E03.1080p.WEB-DL.mkv", 3],
      ["某剧 第12集.mp4", 12],
      ["某剧 第十二集.mp4", 12],
      ["某剧第二十话.mkv", 20],
      ["[Group] Title - 05 [1080p][x264].mkv", 5],
      ["[Group][Title][07][BIG5].mp4", 7],
      ["Title EP08.mp4", 8],
      ["Title 2 - 11v2.mkv", 11],
      ["花絮.mp4", null],
      ["Movie 720p.mp4", null],
      ["43101128762-1-192.mp4", null], // B 站缓存：视频 ID-分P-清晰度
    ];
    for (const [name, n] of cases) assert.equal(episodeNumber(name), n, name);
    assert.equal(chineseNumber("一百零五"), 105);
    assert.equal(chineseNumber("十"), 10);
  });

  test("集数重复或猜不出时按顺序编号", async () => {
    const project = Project.parse({ title: "t", kind: "animation" });
    await addEpisodes(project, ["/x/第3集.mp4", "/x/第1集.mp4"]);
    assert.deepEqual(
      project.episodes.map((e) => [e.number, e.video]),
      [
        [1, "/x/第1集.mp4"],
        [3, "/x/第3集.mp4"],
      ],
    );
    const notes = await addEpisodes(project, ["/x/花絮a.mp4", "/x/花絮b.mp4"]);
    assert.equal(notes.length, 1);
    assert.deepEqual(
      project.episodes.map((e) => e.number),
      [1, 3, 4, 5],
    );
    // 同一个视频再加一次不会重复
    await addEpisodes(project, ["/x/第1集.mp4"]);
    assert.equal(project.episodes.length, 4);
  });
});

// ---------------------------------------------------------------------------
// 聚类
// ---------------------------------------------------------------------------

/** 确定性的伪随机数，测试可复现。 */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 2 ** 32;
    return s / 2 ** 32;
  };
}

function blobs(centers: number, perCenter: number, dim: number, noise: number, seed: number) {
  const rand = rng(seed);
  const cs = Array.from({ length: centers }, () =>
    normalize(Float32Array.from({ length: dim }, () => rand() - 0.5)),
  );
  const points: { v: Vec; truth: number }[] = [];
  for (let c = 0; c < centers; c++) {
    for (let i = 0; i < perCenter; i++) {
      points.push({ v: normalize(cs[c]!.map((x) => x + (rand() - 0.5) * noise)), truth: c });
    }
  }
  return points;
}

/** 两个标签数组是否描述同一个划分。 */
function samePartition(a: number[], b: number[]): boolean {
  const ab = new Map<number, number>();
  const ba = new Map<number, number>();
  return a.every((x, i) => {
    const y = b[i]!;
    if ((ab.has(x) && ab.get(x) !== y) || (ba.has(y) && ba.get(y) !== x)) return false;
    ab.set(x, y);
    ba.set(y, x);
    return true;
  });
}

describe("聚类", () => {
  test("平均链接按阈值切开", () => {
    const v = (...xs: number[]) => ({ sum: normalize(Float32Array.from(xs)), count: 1 });
    const groups = [v(1, 0, 0), v(0.95, 0.05, 0), v(0, 1, 0), v(0.05, 0.95, 0), v(0, 0, 1)];
    assert.deepEqual(averageLinkage(groups, 0.5), [0, 0, 1, 1, 2]);
    assert.deepEqual(averageLinkage(groups, 1.01), [0, 1, 2, 3, 4]);
    assert.deepEqual(averageLinkage(groups, -1), [0, 0, 0, 0, 0]);
    assert.deepEqual(averageLinkage([], 0.5), []);
  });

  test("簇之间分得开时，两级聚类和一次性聚类结果一致", () => {
    // 噪声 0.3：同簇两两相似度都 ≥ 0.65，异簇都 ≤ 0.43，阈值 0.5 夹在中间
    const points = blobs(6, 30, 32, 0.3, 7);
    const flat = averageLinkage(
      points.map((p) => ({ sum: p.v, count: 1 })),
      0.5,
    );
    // 打乱后分成 4 批（模拟 4 集）
    const order = points.map((_, i) => i).sort((a, b) => ((a * 7919) % 181) - ((b * 7919) % 181));
    const batches = [0, 1, 2, 3].map((k) => order.filter((_, j) => j % 4 === k));
    const two = clusterBatches(
      batches.map((idx) => idx.map((i) => points[i]!.v)),
      0.5,
    );
    const twoFlat = new Array<number>(points.length);
    batches.forEach((idx, b) => {
      idx.forEach((i, j) => {
        twoFlat[i] = two[b]![j]!;
      });
    });
    assert.ok(samePartition(flat, twoFlat));
    assert.ok(
      samePartition(
        flat,
        points.map((p) => p.truth),
      ),
    );
  });

  test("归属置信度：离别的簇越远越高，低于阈值打折", () => {
    const centroids = [toVec([1, 0]), toVec([0, 1])];
    assert.equal(confidence(normalize(toVec([1, 0.05])), 0, centroids, 0.5), 1);
    const between = confidence(normalize(toVec([1, 0.9])), 0, centroids, 0.5);
    assert.ok(between > 0.5 && between < 0.8, String(between));
    const far = confidence(normalize(toVec([0.3, -1])), 0, centroids, 0.5);
    assert.ok(far < 0.6 * 1.01, String(far));
  });
});

// ---------------------------------------------------------------------------
// 镜头、样本、校对
// ---------------------------------------------------------------------------

describe("镜头切分", () => {
  const series = (values: number[]): [number, number][] => values.map((s, i) => [i / 24, s]);

  test("构图相近的切换（分数低但远高于前后）也能切出来", () => {
    const flat = Array.from({ length: 48 }, () => 0.002);
    flat[24] = 0.14;
    assert.deepEqual(detectCuts(series(flat)), [1]);
  });

  test("镜头运动时每帧分数都偏高，不误切", () => {
    const pan = Array.from({ length: 48 }, (_, i) => 0.06 + 0.02 * Math.sin(i));
    assert.deepEqual(detectCuts(series(pan)), []);
  });

  test("硬切一定切；淡入淡出只留最高的一帧", () => {
    const s = Array.from({ length: 96 }, () => 0.01);
    s[10] = 0.5;
    s[60] = 0.2;
    s[61] = 0.35;
    s[62] = 0.25;
    assert.deepEqual(detectCuts(series(s)), [10 / 24, 61 / 24]);
  });

  test("太短的镜头并进前一个镜头（片头的并进后一个）", () => {
    assert.deepEqual(shotsFromCuts([0.2, 5, 5.3, 9], 12, 0.6), [
      { start: 0, end: 5.3 },
      { start: 5.3, end: 9 },
      { start: 9, end: 12 },
    ]);
  });
});

const seedOf = (key: string) =>
  [...key].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
/** 某个画面（key）的签名，加一点逐帧噪声。 */
function sigOf(key: string, noiseSeed: number, noise = 3): Uint8Array {
  const base = rng(seedOf(key));
  const jitter = rng(noiseSeed);
  return Uint8Array.from({ length: SIG_W * SIG_H }, () =>
    Math.max(0, Math.min(255, Math.round(base() * 255 + (jitter() - 0.5) * 2 * noise))),
  );
}

describe("排除段", () => {
  test("歌曲段：连续 30 秒以上音乐为主、没人说话；短的配乐和带配乐的对白不算", () => {
    // 每秒一个点：0–90 片头曲（中间 3 秒间奏像说话）、90–600 有配乐的对白、600–620 转场配乐、1300–1390 片尾曲
    const n = 1400;
    const speech = Array.from({ length: n }, (_, t) => {
      if (t < 90) return t >= 40 && t < 43 ? 0.3 : 0.05;
      if (t >= 600 && t < 620) return 0.04;
      if (t >= 1300 && t < 1390) return 0.06;
      return 0.45;
    });
    const music = Array.from({ length: n }, (_, t) => (t < 90 || t >= 1300 ? 0.6 : 0.4));
    const runs = musicRuns({ hop: 1, window: 2, speech, music });
    assert.deepEqual(
      runs.map((r) => [r.start, r.end, r.reason]),
      [
        [0, 91, "song"],
        [1300, 1391, "song"],
      ],
    );
    // 没人说话但也没音乐（静音、环境声）不算
    assert.deepEqual(
      musicRuns({ hop: 1, window: 2, speech: Array(100).fill(0), music: Array(100).fill(0.1) }),
      [],
    );
  });

  test("不是对白的台词：说话概率太低、赞助商播报；没有概率时不误伤", () => {
    assert.equal(lineDrop({ text: "優しい嘘ならいとルールを決めていた", speech_prob: 0.07 }), "non_speech");
    assert.equal(lineDrop({ text: "逃げるぞ。", speech_prob: 0.25 }), null);
    assert.equal(
      lineDrop({ text: "この 番組 は、ご覧 の スポンサー の 提供 で お 送り し ます。", speech_prob: 0.4 }),
      "sponsor",
    );
    assert.equal(lineDrop({ text: "本节目由以下单位赞助播出", speech_prob: null }), "sponsor");
    assert.equal(lineDrop({ text: "你好", speech_prob: null }), null);
    // 只认出标点；日语为主的一集里冒出来的英文、中文短句
    assert.equal(lineDrop({ text: "。", speech_prob: 0.5 }), "non_speech");
    assert.equal(mainLanguage(["ja", "ja", "ja", "ja", "ja", "ja", "ja", "ja", "en", "zh", null]), "ja");
    assert.equal(mainLanguage(["ja", "zh", "ja", "zh"]), null);
    assert.equal(lineDrop({ text: "The.", lang: "en", start: 0, end: 0.8 }, "ja"), "off_language");
    assert.equal(lineDrop({ text: "The meeting starts now", lang: "en", start: 0, end: 4 }, "ja"), null);
    assert.equal(lineDrop({ text: "The.", lang: "en", start: 0, end: 0.8 }, null), null);
  });

  test("--exclude 的写法", () => {
    assert.equal(parseClock("1:30"), 90);
    assert.equal(parseClock("1:02:03.5"), 3723.5);
    assert.throws(() => parseClock("1m30"), /时间格式/);
    assert.deepEqual(parseExcludeSpec("24:30-"), { episode: null, ranges: [[1470, null]] });
    assert.deepEqual(parseExcludeSpec("3=0-1:30,22:10-"), {
      episode: 3,
      ranges: [
        [0, 90],
        [1330, null],
      ],
    });
    assert.deepEqual(parseExcludeSpec("-1:30"), { episode: null, ranges: [[0, 90]] });
    assert.deepEqual(parseExcludeSpec("2=none"), { episode: 2, ranges: "none" });
    assert.throws(() => parseExcludeSpec("5-3"), /结束早于开始/);

    const project = Project.parse({
      title: "t",
      kind: "animation",
      episodes: [
        { number: 1, video: "/a.mp4" },
        { number: 2, video: "/b.mp4" },
      ],
    });
    applyExcludes(project, [parseExcludeSpec("0-1:30"), parseExcludeSpec("2=1:00-2:00,20:00-")]);
    assert.deepEqual(project.episodes[0]!.exclude, [[0, 90]]);
    assert.deepEqual(project.episodes[1]!.exclude, [
      [0, 120],
      [1200, null],
    ]);
    applyExcludes(project, [parseExcludeSpec("2=none")]);
    assert.deepEqual(project.episodes[1]!.exclude, []);
    assert.throws(() => applyExcludes(project, [parseExcludeSpec("9=0-1")]), /第 9 集/);
  });

  test("静止镜头：首尾拼接的推广图整段排除，片中的静止长镜头只排除人脸", () => {
    // 0–100 正片（每帧都不同）；100–160 静止；160–163 转场；163–300 静止（片尾推广图）
    const shots = [
      { start: 0, end: 100 },
      { start: 100, end: 160 },
      { start: 160, end: 163 },
      { start: 163, end: 300 },
    ];
    const frames: SigFrame[] = [];
    for (let t = 0; t < 300; t += 2) {
      const key = t < 100 ? `move-${t}` : t < 160 ? "still-a" : t < 163 ? `fade-${t}` : "still-b";
      frames.push({ t, sig: sigOf(key, t, 2) });
    }
    const still = staticShots(shots, frames);
    assert.deepEqual(still, [false, true, false, true]);
    assert.deepEqual(staticEdges(shots, still), [{ start: 100, end: 300, reason: "static_edge" }]);
    assert.deepEqual(
      staticLongShots(shots, still).map((r) => [r.start, r.end]),
      [
        [100, 160],
        [163, 300],
      ],
    );
    // 被首尾静止段整段盖住的静止长镜头不再单独列
    assert.deepEqual(
      dropCovered([...staticEdges(shots, still), ...staticLongShots(shots, still)]).map((r) => r.reason),
      ["static_edge"],
    );
    // 首尾的静止段太短（几秒的标题卡）不排除
    assert.deepEqual(
      staticEdges(
        [
          { start: 0, end: 8 },
          { start: 8, end: 100 },
        ],
        [true, false],
      ),
      [],
    );
  });

  test("多集比对：片头片尾曲每集都排除，前情提要只排除后一集", () => {
    // 每 3 秒一个画面；片头曲 90 秒、片尾曲 60 秒，各集位置和采样时刻都不同
    const scene = (prefix: string, tau: number) => `${prefix}-${Math.floor(tau / 3)}`;
    const make = (n: number, parts: [from: number, to: number, content: (t: number) => string][]) => {
      const frames: SigFrame[] = [];
      for (let t = 0; t < 600; t += 2) {
        const part = parts.find(([a, b]) => t >= a && t < b);
        frames.push({ t, sig: sigOf(part ? part[2](t) : scene(`ep${n}`, t), n * 10_000 + t) });
      }
      return { number: n, duration: 600, frames };
    };
    const op = (start: number) =>
      [start, start + 90, (t: number) => scene("op", t - start)] as [number, number, (t: number) => string];
    const ed = [540, 600, (t: number) => scene("ed", t - 540)] as [number, number, (t: number) => string];
    const episodes = [
      make(1, [op(30), ed]),
      make(2, [op(0.7), ed]),
      // 第 3 集开头 30 秒是第 2 集 400–430 秒的回顾
      make(3, [[0, 30, (t) => scene("ep2", t + 400)], op(61.3), ed]),
    ];
    const found = findRepeats(episodes);
    const near = (got: { start: number; end: number }, [a, b]: [number, number], tol = 5) =>
      Math.abs(got.start - a) <= tol && Math.abs(got.end - b) <= tol;
    const of = (n: number, reason: string) => (found.get(n) ?? []).filter((r) => r.reason === reason);

    for (const [n, start] of [
      [1, 30],
      [2, 0.7],
      [3, 61.3],
    ] as const) {
      const oe = of(n, "opening_ending");
      assert.ok(
        oe.some((r) => near(r, [start, start + 90])),
        `第 ${n} 集片头：${JSON.stringify(oe)}`,
      );
      assert.ok(
        oe.some((r) => near(r, [540, 600])),
        `第 ${n} 集片尾：${JSON.stringify(oe)}`,
      );
    }
    assert.ok(near(of(3, "recap")[0]!, [0, 30]), JSON.stringify(of(3, "recap")));
    assert.deepEqual(of(2, "recap"), []); // 被回顾的原片段不排除
    assert.deepEqual(of(1, "recap"), []);
    // 片头片尾和回顾之外的正片不排除
    for (const [n, ranges] of found) {
      const total = ranges.reduce((s, r) => s + r.end - r.start, 0);
      assert.ok(total < (n === 3 ? 190 : 160), `第 ${n} 集排除了 ${total} 秒`);
    }
  });

  test("说话人配人脸看提升度：主角到处都在时，不把配角的台词配给主角", () => {
    const line = (cluster: string, ...faces: string[]) => ({
      cluster,
      present: new Map(faces.map((f) => [f, 0.1] as const)),
    });
    const lines = [
      // 主角 A 的独白：一半画面是 A，一半是别人
      ...Array.from({ length: 20 }, (_, i) => line("SPK_0", ...(i % 2 ? ["FACE_A"] : ["FACE_B"]))),
      // 配角 C 说话：主角 A 也在画面里（6 句），C 只露脸 4 句——按次数会配给 A
      ...Array.from({ length: 8 }, (_, i) =>
        line("SPK_1", ...(i < 6 ? ["FACE_A"] : []), ...(i % 2 ? ["FACE_C"] : [])),
      ),
      // 其他场景 A 也常在
      ...Array.from({ length: 20 }, () => line("SPK_2", "FACE_A", "FACE_D")),
      // 只出声、几乎不露脸
      line("SPK_3"),
      line("SPK_3", "FACE_A"),
      line("SPK_3"),
    ];
    const links = linkFaces(lines);
    assert.equal(links.get("SPK_1")?.face, "FACE_C");
    assert.ok((links.get("SPK_1")?.lift ?? 0) > 2);
    assert.equal(links.get("SPK_2")?.face, "FACE_D");
    // 独白：提升度都不高，退回占比最高的（A、B 各半，取先到的任一个都行，但不能没有）
    assert.ok(["FACE_A", "FACE_B"].includes(links.get("SPK_0")?.face ?? ""));
    assert.equal(links.has("SPK_3"), false);

    // 燃堂（FACE_N）对着只在一场戏里出现的高桥（FACE_T）说话：高桥的提升度虚高，
    // 两张脸提升度都够强时选同框最多的
    const scene = [
      ...Array.from({ length: 10 }, (_, i) => line("SPK_N", "FACE_N", ...(i < 6 ? ["FACE_T"] : []))),
      ...Array.from({ length: 30 }, (_, i) => line("SPK_X", "FACE_X", ...(i < 4 ? ["FACE_N"] : []))),
    ];
    const n = linkFaces(scene).get("SPK_N")!;
    assert.equal(n.face, "FACE_N");
    assert.ok(n.lift >= 2);
  });

  test("声纹碎片按中心收回；音色相近的两人按画面拆开；同一张脸的两簇合并", () => {
    // 8 维单位向量：甲在第 0 维附近，乙、丙（音色相近）在第 1 维附近但略有差别
    const vec = (main: number, side: number, j: number) => {
      const v = new Float32Array(8);
      v[main] = 1;
      v[side] = 0.45;
      v[(j % 4) + 4] = 0.25;
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    const mk = (who: string, v: Float32Array, ...faces: string[]) => ({
      who,
      vec: v,
      cluster: "SPK_?",
      present: new Map(faces.map((f) => [f, 0.1] as const)),
    });
    const jia = Array.from({ length: 12 }, (_, j) => mk("甲", vec(0, 2, j), "FACE_A"));
    const yi = Array.from({ length: 10 }, (_, j) => mk("乙", vec(1, 2, j), "FACE_B"));
    const bing = Array.from({ length: 10 }, (_, j) => mk("丙", vec(1, 3, j), "FACE_C"));
    const all = [...jia, ...yi, ...bing];

    // 碎片：甲的 3 句被单独分出来，按中心收回甲
    const regrouped = reassign([jia.slice(3), [...yi, ...bing]], all, 0.35);
    assert.equal(regrouped.length, 2);
    assert.equal(regrouped.find((g) => g.includes(jia[0]!))?.length, 12);

    // 乙丙并在一簇：两半配到不同的脸，拆开
    const split = splitByFaces(regrouped, all);
    assert.equal(split.length, 3);
    for (const who of ["乙", "丙"]) {
      const g = split.find((x) => x.some((l) => l.who === who))!;
      assert.ok(
        g.every((l) => l.who === who),
        `${who} 没拆干净`,
      );
    }

    // 甲被拆成两簇、都配到 FACE_A、声纹接近：合并
    const merged = mergeByFaces([jia.slice(0, 6), jia.slice(6), yi, bing], all);
    assert.equal(merged.length, 3);
  });

  test("声纹：小簇按中心并进大簇、杂物簇解散、配不上脸的台词按画面拉回", () => {
    const vec = (main: number, j: number, side = -1, w = 0) => {
      const v = new Float32Array(10);
      v[main] = 1;
      if (side >= 0) v[side] = w;
      v[(j % 3) + 7] = 0.3;
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    const mk = (who: string, v: Float32Array, dur: number, ...faces: string[]) => ({
      who,
      vec: v,
      start: 0,
      end: dur,
      cluster: "SPK_?",
      present: new Map(faces.map((f) => [f, 0.1] as const)),
    });
    // 甲 12 句（FACE_A）；甲的旁白碎片 4 句（声纹同甲、配别人的画面）；乙 10 句（FACE_B）
    const jia = Array.from({ length: 12 }, (_, j) => mk("甲", vec(0, j), 3, "FACE_A"));
    const frag = Array.from({ length: 4 }, (_, j) => mk("甲", vec(0, j + 1, 1, 0.2), 3, "FACE_B"));
    const yi = Array.from({ length: 10 }, (_, j) => mk("乙", vec(1, j), 3, "FACE_B"));
    // 配角丙 3 句：声纹和谁都不像
    const bing = Array.from({ length: 3 }, (_, j) => mk("丙", vec(2, j), 3));
    const absorbed = absorbSmall([jia, yi, frag, bing]);
    assert.equal(absorbed.length, 3);
    assert.equal(absorbed.find((g) => g.includes(jia[0]!))?.length, 16);

    // 杂物簇：8 句以上、都很短、配不上脸 → 解散，声纹像乙的分给乙，其余记为未知
    const junk = [
      ...Array.from({ length: 4 }, (_, j) => mk("乙", vec(1, j), 1)),
      ...Array.from({ length: 5 }, (_, j) => mk("?", vec(3 + (j % 3), j), 0.8)),
    ];
    const all1 = [...jia, ...yi, ...junk];
    const dissolved = dissolveJunk([jia, yi, junk], all1);
    assert.equal(dissolved.length, 2);
    assert.equal(dissolved.find((g) => g.includes(yi[0]!))?.length, 14);

    // 配不上脸的"大喊"簇：说话时画面里是乙（FACE_B）、声纹也接近乙的台词拉回乙；画面里没有证据的留下
    const shout = [
      ...Array.from({ length: 4 }, (_, j) => mk("乙", vec(1, j, 4, 0.8), 3, "FACE_B")),
      ...Array.from({ length: 6 }, (_, j) => mk("?", vec(4, j), 3, "FACE_A")),
    ];
    const all2 = [...jia, ...yi, ...shout];
    const pulled = pullByFaces([jia, yi, shout], all2);
    assert.equal(pulled.find((g) => g.includes(yi[0]!))?.length, 14);
    assert.equal(pulled.find((g) => g.includes(shout[9]!))?.length, 6);

    // 配脸证据不够的弱簇（几个人的喊叫凑成的）：不留成一个"人"
    //   声纹和乙 ≥ 0.7 的归乙；画面里是乙、乙也是声纹最像的归乙；其余记为未知
    const weak = [
      mk("乙", vec(1, 0, 5, 0.5), 3),
      mk("乙", vec(5, 1, 1, 0.9), 3, "FACE_B"),
      ...Array.from({ length: 2 }, (_, j) => mk("?", vec(5, j, 0, 0.9), 3)),
      ...Array.from({ length: 2 }, (_, j) => mk("?", vec(5, j + 1, 1, 0.9), 3)),
    ];
    const all3 = [...jia, ...yi, ...weak];
    const settled = settleWeak([jia, yi, weak], all3);
    assert.equal(settled.length, 2);
    assert.equal(settled.find((g) => g.includes(yi[0]!))?.length, 12);
    assert.ok(settled.find((g) => g.includes(weak[1]!)));
    assert.equal(settled.find((g) => g.includes(jia[0]!))?.length, 12); // 主角配脸弱也不动
    // 整簇声纹中心明显像乙（同一个人的碎片，比如没露脸的几句）：整簇并过去
    const frag2 = Array.from({ length: 4 }, (_, j) => mk("乙", vec(1, j, 6, 0.6), 3));
    const merged = settleWeak([jia, yi, frag2], [...jia, ...yi, ...frag2]);
    assert.equal(merged.length, 2);
    assert.equal(merged.find((g) => g.includes(yi[0]!))?.length, 14);
  });

  test("长句滑窗：中间换了人就切开，切在标点；分不清的两个人不切", () => {
    const unit = (...xs: number[]) => normalize(toVec(xs));
    const A = unit(1, 0, 0);
    const B = unit(0, 1, 0);
    // 8 秒的句子：前 4 秒像 A，后 4 秒像 B；"……だ。" 在 4.1 秒
    const starts = Array.from({ length: 18 }, (_, i) => 10 + i * 0.4);
    const w = (pick: (t: number) => Vec) => ({
      size: 1.2,
      starts,
      vecs: starts.map((t) => pick(t + 0.6)),
      tokens: ["お", "前", "だ", "。", "い", "や", "違", "う"],
      tokenTimes: [10, 11, 12, 13.8, 14.1, 15, 16, 17],
    });
    const line = { start: 10, end: 18 };
    const mixed = windowSpans(
      w((t) => (t < 14 ? A : B)),
      line,
      [A, B],
      0,
    );
    assert.deepEqual(
      mixed?.map((p) => [p.label, p.from, p.to, p.start]),
      [
        [0, 0, 4, 10],
        [1, 4, 8, 14.1],
      ],
    );
    // 整句都像 B、却归在 A：不切，整句改归 B
    assert.deepEqual(
      windowSpans(
        w(() => B),
        line,
        [A, B],
        0,
      )?.map((p) => p.label),
      [1],
    );
    // 整句都像自己：不动
    assert.equal(
      windowSpans(
        w(() => A),
        line,
        [A, B],
        0,
      ),
      null,
    );
    // 两个人的声纹中心本来就很像（0.85，比如照桥和母亲）：短窗分不清，不切
    const A2 = unit(0.85, Math.sqrt(1 - 0.85 ** 2), 0);
    const close = windowSpans(
      w((t) => (t < 14 ? unit(1, 0, 0.3) : unit(0.85, 0.53, -0.3))),
      line,
      [A, A2],
      0,
    );
    assert.equal(close, null);
    // 窗都认不出来：不动
    assert.equal(
      windowSpans(
        w(() => unit(0, 0, 1)),
        line,
        [A, B],
        0,
      ),
      null,
    );
  });

  test("语音识别的日语去掉词间空格，拉丁字母之间保留", () => {
    assert.equal(cleanAsrText("人 と は 違合って た 君 の 周り の。"), "人とは違合ってた君の周りの。");
    assert.equal(cleanAsrText("この 番組 は、ご覧 の スポンサー"), "この番組は、ご覧のスポンサー");
    assert.equal(cleanAsrText("I love 東京 タワー so much"), "I love 東京タワー so much");
  });

  test("可能是同一个人：略低于阈值、从没同框", () => {
    const v = (x: number, y: number) => normalize(toVec([x, y, 0]));
    const cluster = (id: string, vec: Vec, frames: string[]) => ({
      id,
      sum: vec,
      count: 1,
      frames: new Set(frames),
    });
    const a = cluster("FACE_0", v(1, 0), ["f1", "f2"]);
    const b = cluster("FACE_1", v(1, 0.8), ["f3"]); // 余弦约 0.78
    const c = cluster("FACE_2", v(1, 0.8), ["f1"]); // 一样像，但和 FACE_0 同框过
    const d = cluster("FACE_3", v(0, 1), ["f4"]); // 不像
    const out = suggestMerges([a, b, c, d], 0.8);
    assert.deepEqual(
      out.map((m) => m.clusters),
      [["FACE_0", "FACE_1"]],
    );
    assert.ok(out[0]!.similarity > 0.75 && out[0]!.similarity < 0.8);
    assert.deepEqual(suggestMerges([a, cluster("FACE_1", v(1, 0.9), ["f3"])], 0.8), []); // 0.74：差得多，不提
  });
});

describe("原声样本", () => {
  test("4–8 秒最好，信噪比和置信度加分", () => {
    assert.equal(durationScore(6), 1);
    assert.ok(durationScore(3) < 1 && durationScore(3) > durationScore(2.5));
    assert.ok(durationScore(12) < durationScore(9));
    assert.ok(sampleScore(6, 25, 1) > sampleScore(6, 5, 1));
    assert.ok(sampleScore(6, null, 0.9) > sampleScore(6, 0, 0.9));
  });

  test("第一个优先平静语气，其余优先不同情绪", () => {
    const c = (score: number, emotion: string | null) => ({ score, emotion });
    const picked = pickSamples(
      [c(0.9, "angry"), c(0.85, "calm"), c(0.84, "angry"), c(0.6, "sad"), c(0.8, "calm")],
      3,
    );
    assert.deepEqual(
      picked.map((p) => [p.score, p.emotion]),
      [
        [0.85, "calm"],
        [0.9, "angry"],
        [0.6, "sad"],
      ],
    );
    // 平静的分数太低时不强求
    assert.equal(pickSamples([c(0.9, "angry"), c(0.5, "calm")], 1)[0]!.emotion, "angry");
  });

  test("半身参考图的取景不越界", () => {
    assert.deepEqual(expandBox([100, 50, 40, 40], [320, 240], 1.2, 0.6, 3), [52, 26, 188, 210]);
    assert.deepEqual(expandBox([0, 0, 40, 40], [100, 100], 1.2, 0.6, 3), [0, 0, 88, 100]);
  });
});

const utt = (id: string, cluster: string, text = "台词", confidence = 0.95): Utterance => ({
  id,
  episode: 1,
  start: Number(id.slice(-2)),
  end: Number(id.slice(-2)) + 2,
  text,
  speaker_cluster: cluster,
  face_cluster: null,
  confidence,
  speaker: null,
  emotion: null,
  ignored: false,
});

describe("台词抽样", () => {
  test("每个说话人都有样本，总长不超预算", () => {
    const lines = [
      ...Array.from({ length: 200 }, (_, i) =>
        utt(`E01-${String(i).padStart(4, "0")}`, "SPK_0", "很长的一句台词".repeat(3)),
      ),
      utt("E01-0999", "SPK_7", "唯一一句"),
    ];
    const { lines: kept, note } = condense(lines, 3000);
    assert.ok(note.includes("抽样"));
    assert.ok(kept.some((u) => u.speaker_cluster === "SPK_7"));
    assert.ok(kept.reduce((t, u) => t + [...u.text].length + 40, 0) <= 3000);
    assert.deepEqual(condense(lines.slice(0, 3), 3000).lines.length, 3);
  });
});

function sampleSource(): SourceWork {
  return SourceWork.parse({
    title: "t",
    kind: "animation",
    episodes: [{ number: 1, title: "" }],
    utterances: [utt("E01-0001", "SPK_0"), utt("E01-0002", "SPK_1", "低置信", 0.5), utt("E01-0003", "SPK_?")],
    face_clusters: [{ id: "FACE_0", appearances: 9 }],
    speaker_clusters: [
      { id: "SPK_0", lines: 1, seconds: 2 },
      { id: "SPK_1", lines: 1, seconds: 2 },
    ],
  });
}

function sampleExtract(): ExtractResult {
  const persona = {
    personality: "",
    speech_style: "",
    catchphrases: [],
    relationships: {},
    status_at_end: "",
  };
  const look = { id: "default", name: "", description: "", ref_images: [] };
  return {
    speaker_bindings: { SPK_0: "a", SPK_1: "a" },
    face_bindings: { FACE_0: "a" },
    unbound_notes: {},
    world: { summary: "", rules: [], factions: [], glossary: {} },
    characters: [
      { id: "a", name: "甲", aliases: [], persona, look, voice_description: "" },
      { id: "b", name: "乙", aliases: [], persona, look, voice_description: "" },
    ],
    locations: [],
    events: [],
  };
}

describe("人工校对", () => {
  test("建议里列出待校对台词，改绑整个聚类时没改过的句子跟着走", () => {
    const source = sampleSource();
    const extracted = sampleExtract();
    extracted.speaker_bindings["SPK_?"] = "b"; // 模型绑了"说话人不明"和不存在的聚类
    extracted.face_bindings.FACE_9 = "b";
    const review = proposeReview(source, extracted, "h1");
    assert.deepEqual(structuredClone(review.characters[1]), {
      id: "b",
      name: "乙",
      speaker_clusters: [],
      face_clusters: [],
    });
    assert.deepEqual(Object.keys(review.utterances), ["E01-0002", "E01-0003"]);
    assert.equal(review.utterances["E01-0002"]!.speaker, "a");

    // 用户：SPK_1 其实是乙；E01-0003 指定给甲；乙改名
    review.characters[0]!.speaker_clusters = ["SPK_0"];
    review.characters[1]!.speaker_clusters = ["SPK_1"];
    review.characters[1]!.name = "乙哥";
    review.utterances["E01-0003"]!.speaker = "a";
    const { source: s, extracted: x, warnings } = applyReview(source, extracted, review);
    assert.deepEqual(warnings, []);
    const by = new Map(s.utterances.map((u) => [u.id, u]));
    assert.equal(by.get("E01-0002")!.speaker, "b"); // 预填的 a 没改过，跟随新的聚类绑定
    assert.equal(by.get("E01-0003")!.speaker, "a");
    assert.equal(by.get("E01-0003")!.confidence, 1);
    assert.equal(x.characters[1]!.name, "乙哥");
    assert.deepEqual(x.characters[1]!.aliases, ["乙"]);
    assert.deepEqual(x.speaker_bindings, { SPK_0: "a", SPK_1: "b" });
  });

  test("可能是同一个人的聚类写进只读提示，已绑到同一角色的不提", () => {
    const source = sampleSource();
    source.face_clusters.push({
      id: "FACE_1",
      appearances: 4,
      shots: 2,
      frames: [],
      crops: [],
      episodes: [1],
    });
    source.merge_suggestions = [
      { kind: "face", clusters: ["FACE_0", "FACE_1"], similarity: 0.6 },
      { kind: "speaker", clusters: ["SPK_0", "SPK_1"], similarity: 0.45 }, // 模型已经都绑给甲
    ];
    const review = proposeReview(source, sampleExtract(), "h1");
    assert.deepEqual(review._merge_hints, ["FACE_0（甲）和 FACE_1（未绑定）可能是同一个人，相似度 0.60"]);
    assert.equal(proposeReview(sampleSource(), sampleExtract(), "h1")._merge_hints, undefined);
  });

  test("删角色、忽略聚类、引用不存在的东西给出警告", () => {
    const source = sampleSource();
    const extracted = sampleExtract();
    const review = proposeReview(source, extracted, "h1");
    review.characters = [{ id: "a", name: "甲", speaker_clusters: ["SPK_0", "SPK_9"], face_clusters: [] }];
    review.characters.push({ id: "ghost", name: "鬼", speaker_clusters: [], face_clusters: [] });
    review.ignored_clusters = ["SPK_1"];
    const { source: s, extracted: x, warnings } = applyReview(source, extracted, review);
    assert.deepEqual(
      x.characters.map((c) => c.id),
      ["a"],
    );
    assert.equal(warnings.length, 2);
    assert.ok(s.utterances.find((u) => u.id === "E01-0002")!.ignored);
  });

  test("不覆盖用户的文件；解析结果变了就备份并重新确认", async () => {
    const dir = await tmpDir();
    const source = sampleSource();
    const proposal = proposeReview(source, sampleExtract(), "h1");
    assert.equal((await loadReview(dir, proposal)).status, "new");

    const path = join(dir, "review.json");
    const edited = readJson(path);
    edited.characters[0].name = "甲哥";
    edited.my_note = "用户自己加的字段";
    await writeFile(path, JSON.stringify(edited));
    assert.equal((await loadReview(dir, proposal)).status, "pending");
    const approved = await loadReview(dir, proposal, { approve: true });
    assert.equal(approved.status, "approved");
    assert.equal(readJson(path).my_note, "用户自己加的字段");
    assert.equal(readJson(path).characters[0].name, "甲哥");

    const stale = await loadReview(dir, { ...proposal, source_hash: "h2" });
    assert.equal(stale.status, "stale");
    assert.equal(stale.review.approved, false);
    assert.equal(stale.review.characters[0]!.name, "甲哥");
    assert.equal(readJson(join(dir, "review.bak.json")).my_note, "用户自己加的字段");
    Review.parse(readJson(path));
  });
});

// ---------------------------------------------------------------------------
// 整条导入流程（假的解析进程 + 模拟供应商）
// ---------------------------------------------------------------------------

const unit = (k: number, dim: number, jitter: number) =>
  Array.from({ length: dim }, (_, i) => (i === k ? 1 : 0) + jitter * Math.sin(i * 7 + k * 3));

/** 按台词开头的"甲/乙"给声纹，按时间给人脸：0–5 秒和 10 秒以后是甲，5–10 秒（两个镜头）是乙。 */
class FakeAnalyzer implements Analyzer {
  readonly name = "fake";
  readonly calls = { audio: 0, faces: 0, separate: 0 };
  readonly interval: number;

  constructor(interval: number) {
    this.interval = interval;
  }

  async version() {
    return "fake-1";
  }

  async audio(req: AudioRequest): Promise<AudioResult> {
    this.calls.audio++;
    return {
      segments: (req.segments ?? []).map((s, i) => ({
        ...s,
        lang: "zh",
        emotion: "NEUTRAL",
        event: "Speech",
        embedding: unit(s.text.startsWith("乙") ? 1 : 0, 8, 0.02 * (i + 1)),
        rms_db: -20,
        snr_db: null,
        speech_prob: null,
        music_prob: null,
        windows: null,
      })),
      embedding_dim: 8,
      asr: false,
      segmenter: "subtitles",
      tags: null,
    };
  }

  async faces(req: FacesRequest): Promise<FacesResult> {
    this.calls.faces++;
    await mkdir(req.crops_dir, { recursive: true });
    const detections = [];
    for (const f of req.frames) {
      const t = (Number(f.id.split("-f")[1]) - 1) * this.interval;
      const who = t >= 5 && t < 10 ? 1 : 0;
      const crop = join(req.crops_dir, `${f.id}-0.jpg`);
      await copyFile(f.path, crop);
      detections.push({
        frame: f.id,
        box: [120, 60, 80, 100] as [number, number, number, number],
        size: [320, 240] as [number, number],
        score: 0.95,
        sharpness: 500,
        embedding: unit(who + 4, 8, 0.01),
        crop,
      });
    }
    return { detections, dropped: 0, model: "fake" };
  }

  async separate(items: { input: string; output: string }[]): Promise<SeparatedClip[]> {
    this.calls.separate++;
    for (const it of items) await copyFile(it.input, it.output);
    return items.map((it) => ({ output: it.output, duration: 1, vocals_rms_db: -20, snr_db: 18 }));
  }
}

const SRT = `1
00:00:00,300 --> 00:00:04,700
甲：今天的风有点大。

2
00:00:05,300 --> 00:00:09,700
乙：那就早点回去吧。

3
00:00:10,200 --> 00:00:15,900
甲：再等一会儿，他说过会来的。
`;

const persona = (name: string) => ({
  personality: `${name}的性格`,
  speech_style: "短句",
  catchphrases: [`我是${name}`],
  relationships: {},
  status_at_end: "",
});

const REPLIES = {
  summarize_episode: {
    title: "等人",
    summary: "甲和乙在风里等一个人。",
    events: [{ start: 0.3, summary: "甲说风大", clusters: ["SPK_0"] }],
    cluster_notes: { SPK_0: "自称甲" },
  },
  extract_story: {
    speaker_bindings: { SPK_0: "jia", SPK_1: "yi" },
    face_bindings: { FACE_0: "jia", FACE_1: "yi" },
    unbound_notes: {},
    world: { summary: "现代都市", rules: [], factions: [], glossary: {} },
    characters: [
      {
        id: "jia",
        name: "甲",
        persona: persona("甲"),
        look: { id: "default", name: "常服", description: "短发，灰色风衣" },
        voice_description: "青年男声，低沉",
      },
      {
        id: "yi",
        name: "乙",
        persona: persona("乙"),
        look: { id: "default", name: "常服", description: "长发，红色围巾" },
        voice_description: "青年女声，清亮",
      },
    ],
    locations: [{ id: "street", name: "街口", description: "" }],
    events: [{ id: "e1", episode: 1, start: 0.3, summary: "等人", characters: ["jia", "yi"] }],
  },
};

async function makeEpisode(dir: string, name: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  // biome-ignore format: 参数成对排列更好读
  await runFfmpeg(
    "-f", "lavfi", "-i", "color=c=red:s=320x240:r=10:d=5",
    "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=10:d=2.5",
    "-f", "lavfi", "-i", "color=c=white:s=320x240:r=10:d=2.5", // 场景分数只看亮度：别用和红色亮度相同的绿色
    "-f", "lavfi", "-i", "color=c=red:s=320x240:r=10:d=6",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=16",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
    "-map", "[v]", "-map", "4:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    join(dir, `${name}.mp4`),
  );
  await writeFile(join(dir, `${name}.srt`), SRT, "utf8");
}

// ---------------------------------------------------------------------------
// 解析服务（另一台机器上的 python -m sc_analyzer serve）
// ---------------------------------------------------------------------------

interface FakeService {
  url: string;
  seen: { method: string; path: string; auth: string | undefined }[];
  files: Map<string, Buffer>;
  close: () => Promise<void>;
}

/**
 * 假的解析服务。人脸：红色画面是甲、其他颜色是乙；failFirst 个人脸请求先回 500。
 * 声音和人声分离交给 FakeAnalyzer，结果和本地一样；legacy 模拟只有人脸的旧版服务。
 */
async function fakeService({
  token = "t0k",
  failFirst = 0,
  kinds = { animation: true, live_action: true },
  legacy = false,
  failJob = false,
} = {}) {
  const seen: FakeService["seen"] = [];
  const files = new Map<string, Buffer>();
  const jobs = new Map<string, { polls: number; result?: unknown; error?: string }>();
  const backend = new FakeAnalyzer(1);
  const work = await tmpDir();
  let failures = failFirst;
  const body = (req: IncomingMessage) =>
    new Promise<Buffer>((ok) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => ok(Buffer.concat(chunks)));
    });
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const runJob = async (command: string, request: Record<string, unknown>) => {
    if (failJob) return { error: "RuntimeError: 模型炸了" };
    if (command === "audio") {
      const mix = join(work, "mix.wav");
      await writeFile(mix, files.get(request.mix as string)!);
      return {
        result: {
          ...(await backend.audio({ ...(request as unknown as AudioRequest), mix, threads: 1 })),
          version: "fake-1",
        },
      };
    }
    const items = request.items as { input: string }[];
    return {
      result: {
        items: items.map((it) => ({ output: it.input, duration: 1, vocals_rms_db: -20, snr_db: 18 })),
      },
    };
  };
  const server = createServer(async (req, res) => {
    const data = await body(req);
    const url = req.url ?? "";
    seen.push({ method: req.method ?? "", path: url, auth: req.headers.authorization });
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "令牌不对" });
    if (url === "/v1/health")
      return send(
        200,
        legacy
          ? { version: "fake-1", device: "cpu", kinds }
          : {
              version: "fake-1",
              device: "cpu",
              kinds,
              features: ["faces", "audio", "separate"],
              audio: true,
              audio_models: { vad: true, asr: true, speaker: true, separator: true },
              audio_device: "cuda",
              jobs: { queued: 0, running: null },
            },
      );
    const file = /^\/v1\/files\/([0-9a-f]{64})$/.exec(url);
    if (file && !legacy) {
      const id = file[1]!;
      if (req.method === "PUT") {
        if (sha(data) !== id) return send(400, { error: "sha256 对不上" });
        files.set(id, data);
        return send(200, { id, size: data.length });
      }
      if (!files.has(id)) return send(404, { error: "没有" });
      if (req.method === "HEAD") return send(200, { id });
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(files.get(id));
    }
    if (url === "/v1/jobs" && req.method === "POST" && !legacy) {
      const { command, request } = JSON.parse(data.toString());
      const id = `job${jobs.size + 1}`;
      jobs.set(id, { polls: 0, ...(await runJob(command, request)) });
      return send(200, { id });
    }
    const job = /^\/v1\/jobs\/(\w+)\?since=(\d+)$/.exec(url);
    if (job && !legacy) {
      const j = jobs.get(job[1]!);
      if (!j) return send(404, { error: "没有这个任务" });
      // 第一次轮询：还在跑，带进度和一条日志
      if (j.polls++ === 0)
        return send(200, {
          status: "running",
          progress: { stage: "语音识别", done: 1, total: 2 },
          logs: ["切出 3 段语音"].slice(Number(job[2])),
          log_count: 1,
        });
      return send(200, {
        status: j.error ? "error" : "done",
        progress: null,
        logs: [],
        log_count: 1,
        result: j.result,
        error: j.error,
      });
    }
    if (!url.startsWith("/v1/faces")) return send(404, { error: "没有这个接口" });
    if (failures-- > 0) return send(500, { error: "暂时出错" });
    const pic = draw.decode(data);
    const [r, g] = draw.pixelAt(pic, 5, 5);
    const who = r > 180 && g < 90 ? 0 : 1;
    send(200, {
      size: [pic.width, pic.height],
      detections: [
        { box: [120, 60, 80, 100], score: 0.95, sharpness: 500, embedding: unit(who + 4, 8, 0.01) },
      ],
      dropped: 1,
      model: "fake-remote",
      device: "cuda",
      version: "fake-1",
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    seen,
    files,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  } satisfies FakeService;
}

describe("解析服务：声音和人声分离", () => {
  test("音频按 sha256 上传、已有就跳过；轮询任务，转发进度和日志", async () => {
    const dir = await tmpDir();
    const mix = join(dir, "mix16k.wav");
    await writeFile(mix, Buffer.from("RIFF-fake-audio"));
    const svc = await fakeService();
    const logs: string[] = [];
    const stages: string[] = [];
    try {
      const remote = new RemoteAnalyzer({
        url: svc.url,
        token: "t0k",
        pollMs: 5,
        onLog: (m) => logs.push(m),
        onProgress: (stage) => stages.push(stage),
      });
      const req = {
        mix,
        segments: [
          { start: 0.3, end: 4.7, text: "甲：今天的风有点大。" },
          { start: 5.3, end: 9.7, text: "乙：那就早点回去吧。" },
        ],
        language: "zh",
        threads: 1,
      };
      const r1 = await remote.audio(req);
      assert.equal(r1.segments.length, 2);
      assert.equal(r1.segmenter, "subtitles");
      assert.equal(r1.segments[1]!.embedding!.indexOf(Math.max(...r1.segments[1]!.embedding!)), 1);
      assert.ok(logs.includes("切出 3 段语音"), logs.join("\n"));
      assert.ok(stages.includes("语音识别（远程）"), stages.join(","));
      const puts = () => svc.seen.filter((x) => x.method === "PUT").length;
      assert.equal(puts(), 1);
      await remote.audio(req); // 同一份音频：只问一下，不再上传
      assert.equal(puts(), 1);
      assert.equal(svc.seen.filter((x) => x.method === "HEAD").length, 2);
    } finally {
      await svc.close();
    }
  });

  test("人声分离：上传片段、下载人声到指定位置", async () => {
    const dir = await tmpDir();
    const items = [];
    for (const i of [0, 1]) {
      const input = join(dir, `${i}.wav`);
      await writeFile(input, Buffer.from(`clip-${i}`));
      items.push({ input, output: join(dir, "out", `${i}.vocals.wav`) });
    }
    const svc = await fakeService();
    try {
      const remote = new RemoteAnalyzer({ url: svc.url, token: "t0k", pollMs: 5 });
      const result = await remote.separate(items, 4);
      assert.deepEqual(
        result.map((r) => [r.output, r.snr_db]),
        items.map((it) => [it.output, 18]),
      );
      assert.equal(readFileSync(items[1]!.output, "utf8"), "clip-1");
      assert.deepEqual(await remote.separate([], 4), []);
    } finally {
      await svc.close();
    }
  });

  test("旧版服务、任务失败都给出明确的错误", async () => {
    const dir = await tmpDir();
    const mix = join(dir, "mix16k.wav");
    await writeFile(mix, Buffer.from("RIFF"));
    const req = { mix, segments: null, language: null, threads: 1 };
    const old = await fakeService({ legacy: true });
    try {
      await assert.rejects(new RemoteAnalyzer({ url: old.url, token: "t0k" }).audio(req), /旧版的人脸服务/);
    } finally {
      await old.close();
    }
    const broken = await fakeService({ failJob: true });
    try {
      await assert.rejects(
        new RemoteAnalyzer({ url: broken.url, token: "t0k", pollMs: 5 }).audio(req),
        /解析服务 audio 失败：RuntimeError: 模型炸了/,
      );
    } finally {
      await broken.close();
    }
  });
});

describe("人脸服务", () => {
  test("逐帧上传、本机裁小图、结果按帧顺序；5xx 自动重试", async () => {
    const dir = await tmpDir();
    const frames = [];
    for (const [i, color] of (
      [
        [220, 20, 20],
        [20, 20, 220],
        [220, 20, 20],
      ] as draw.Color[]
    ).entries()) {
      const path = join(dir, `f${i}.jpg`);
      await writeFile(path, draw.toJpeg(draw.canvas([320, 240], color), 90));
      frames.push({ id: `E01-f0000${i + 1}`, path });
    }
    const svc = await fakeService({ failFirst: 1 });
    const logs: string[] = [];
    try {
      const remote = new RemoteAnalyzer({
        url: svc.url,
        token: "t0k",
        concurrency: 2,
        onLog: (m) => logs.push(m),
      });
      assert.equal(await remote.version(), "fake-1");
      const result = await remote.faces({
        frames,
        kind: "animation",
        crops_dir: join(dir, "crops"),
        min_size: 40,
        min_score: 0.5,
        min_sharpness: 150,
        threads: 1,
      });
      assert.deepEqual(
        result.detections.map((d) => [d.frame, d.embedding.indexOf(Math.max(...d.embedding))]),
        [
          ["E01-f00001", 4],
          ["E01-f00002", 5],
          ["E01-f00003", 4],
        ],
      );
      assert.equal(result.dropped, 3);
      assert.equal(result.model, "fake-remote");
      const crop = await draw.loadPicture(result.detections[0]!.crop);
      assert.deepEqual([crop.width, crop.height], [160, 160]);
      assert.ok(
        svc.seen.some((x) => x.path.includes("min_sharpness=150") && x.path.includes("kind=animation")),
      );
      assert.ok(svc.seen.every((x) => x.auth === "Bearer t0k"));
      assert.ok(
        logs.some((m) => m.includes("重试")),
        logs.join("\n"),
      );
      assert.ok(logs.some((m) => m.includes("cuda")));
    } finally {
      await svc.close();
    }
  });

  test("令牌不对、连不上、服务端缺模型都给出明确的错误", async () => {
    const svc = await fakeService({ kinds: { animation: false, live_action: true } });
    try {
      await assert.rejects(new RemoteAnalyzer({ url: svc.url, token: "wrong" }).version(), /令牌不对/);
      const req = {
        frames: [],
        kind: "animation" as const,
        crops_dir: await tmpDir(),
        min_size: 40,
        min_score: 0,
        min_sharpness: 0,
        threads: 1,
      };
      await assert.rejects(
        new RemoteAnalyzer({ url: svc.url, token: "t0k" }).faces(req),
        /没有 animation 的人脸模型/,
      );
    } finally {
      await svc.close();
    }
    await assert.rejects(new RemoteAnalyzer({ url: svc.url, retries: 0 }).version(), /连不上解析服务/);
    assert.throws(() => new RemoteAnalyzer({ url: "192.168.1.2:8765" }), /http:\/\//);
  });
});

describe("导入流程", () => {
  test("新项目要指定原作类型", async () => {
    const dir = await tmpDir();
    await assert.rejects(
      runImport({ projectDir: join(dir, "p"), videos: [], analyzer: null, log: quiet }),
      /--kind/,
    );
  });

  test("本地解析 → 校对关 → 资产库，重跑走缓存", {
    skip: !hasFfmpeg && "需要 ffmpeg",
    timeout: 300_000,
  }, async () => {
    const dir = await tmpDir();
    const videos = join(dir, "videos");
    await makeEpisode(videos, "ep01");
    const projectDir = join(dir, "proj");
    const analyzer = new FakeAnalyzer(1);
    const mock = new MockProvider(join(dir, ".mock"), REPLIES);
    const providers = { llm: mock, tts: mock, voice: mock, image: mock, video: mock };
    const base = { projectDir, analyzer, frameInterval: 1, log: quiet };

    // 1. 只做本地解析：不碰对话模型
    const r1 = await runImport({
      ...base,
      videos: [videos],
      kind: "live_action",
      title: "测试剧",
      until: "analyze",
      providers: () => {
        throw new Error("只做本地解析时不该调用模型");
      },
    });
    assert.equal(r1.stage, "analyzed");
    const source = SourceWork.parse(readJson(join(projectDir, "00_source", "source.json")));
    assert.deepEqual(
      source.utterances.map((u) => [u.id, u.speaker_cluster, u.face_cluster, u.emotion]),
      [
        ["E01-0001", "SPK_0", "FACE_0", "calm"],
        ["E01-0002", "SPK_1", "FACE_1", "calm"],
        ["E01-0003", "SPK_0", "FACE_0", "calm"],
      ],
    );
    assert.equal(source.shots.length, 4);
    assert.ok(Math.abs(source.shots[1]!.start - 5) < 0.2, String(source.shots[1]!.start));
    assert.deepEqual(
      source.face_clusters.map((f) => [f.id, f.shots]),
      [
        ["FACE_0", 2],
        ["FACE_1", 2],
      ],
    );
    const spk0 = source.speaker_clusters[0]!;
    assert.equal(spk0.lines, 2);
    assert.equal(spk0.samples.length, 2);
    assert.equal(spk0.samples[0]!.snr_db, 18);
    assert.ok(spk0.clone_reference && existsSync(join(projectDir, spk0.clone_reference)));
    assert.equal(source.speaker_clusters[1]!.clone_reference, null); // 只有 4.4 秒，不够拼参考
    assert.ok(source.face_clusters[0]!.frames.length > 0);
    for (const f of source.face_clusters.flatMap((c) => [...c.frames, ...c.crops])) {
      assert.ok(existsSync(join(projectDir, f)), f);
    }
    assert.equal(readJson(join(projectDir, "analysis", "E01", "transcript.json")).data.source, "external");
    assert.ok(existsSync(join(projectDir, "import-report.html")));
    assert.equal(existsSync(join(projectDir, "review.json")), false);

    // 2. 设定抽取后停在校对关
    const r2 = await runImport({ ...base, providers });
    assert.equal(r2.stage, "review");
    assert.deepEqual(analyzer.calls, { audio: 1, faces: 1, separate: 1 }); // 本地解析全走缓存
    const review = readJson(join(projectDir, "review.json"));
    assert.equal(review.approved, false);
    assert.deepEqual(
      review.characters.map((c: { id: string; speaker_clusters: string[] }) => [c.id, c.speaker_clusters]),
      [
        ["jia", ["SPK_0"]],
        ["yi", ["SPK_1"]],
      ],
    );
    assert.equal(existsSync(join(projectDir, "02_bible", "bible.json")), false);
    assert.match(readFileSync(join(projectDir, "import-report.html"), "utf8"), /review\.json/);

    // 3. 改名并确认 → 资产库
    review.characters[0].name = "甲哥";
    await writeFile(join(projectDir, "review.json"), JSON.stringify(review));
    const r3 = await runImport({ ...base, providers, approve: true });
    assert.equal(r3.stage, "bible");
    const bible = Bible.parse(readJson(join(projectDir, "02_bible", "bible.json")));
    const jia = bible.characters.find((c) => c.id === "jia")!;
    assert.equal(jia.name, "甲哥");
    assert.deepEqual(jia.aliases, ["甲"]);
    assert.equal(jia.face_cluster, "FACE_0");
    assert.equal(jia.voice?.source, "designed");
    assert.equal(jia.voice_samples.length, 2);
    assert.ok(jia.voice_reference);
    assert.ok(existsSync(join(projectDir, jia.looks[0]!.ref_images[0]!)));
    assert.equal(bible.events[0]!.start, 0.3);
    const ledger: LedgerEntry[] = readJson(join(projectDir, "ledger.json"));
    assert.deepEqual(ledger.map((x) => x.kind).sort(), [
      "图像",
      "图像",
      "对话",
      "对话",
      "音色设计",
      "音色设计",
    ]);

    // 4. 什么都没变：不再花钱
    const r4 = await runImport({ ...base, providers });
    assert.equal(r4.stage, "bible");
    assert.equal(readJson(join(projectDir, "ledger.json")).length, ledger.length);
    const compact = readFileSync(join(projectDir, "import-report-compact.html"), "utf8");
    assert.equal(compact.includes("<audio"), false);
    assert.ok(compact.includes("甲哥"));

    // 5. 加一集：解析结果变了，校对文件备份后重新确认，改过的角色名保留
    await makeEpisode(videos, "ep02");
    const r5 = await runImport({ ...base, providers, videos: [join(videos, "ep02.mp4")] });
    assert.equal(r5.stage, "review");
    assert.equal(r5.review?.status, "stale");
    assert.equal(r5.project.episodes.length, 2);
    assert.equal(readJson(join(projectDir, "review.bak.json")).approved, true);
    const again = readJson(join(projectDir, "review.json"));
    assert.equal(again.approved, false);
    assert.equal(again.characters[0].name, "甲哥");
    assert.equal(analyzer.calls.audio, 2);
  });

  test("本机不装 Python，人脸交给另一台机器", {
    skip: !hasFfmpeg && "需要 ffmpeg",
    timeout: 120_000,
  }, async () => {
    const dir = await tmpDir();
    await makeEpisode(dir, "ep01");
    const svc = await fakeService();
    try {
      const result = await runImport({
        projectDir: join(dir, "proj"),
        videos: [join(dir, "ep01.mp4")],
        kind: "animation",
        analyzer: null,
        faceAnalyzer: new RemoteAnalyzer({ url: svc.url, token: "t0k" }),
        frameInterval: 1,
        until: "analyze",
        log: quiet,
      });
      assert.deepEqual(
        result.source.utterances.map((u) => [u.speaker_cluster, u.face_cluster]),
        [
          ["SPK_?", "FACE_0"],
          ["SPK_?", "FACE_1"],
          ["SPK_?", "FACE_0"],
        ],
      );
      for (const f of result.source.face_clusters.flatMap((c) => [...c.frames, ...c.crops]))
        assert.ok(existsSync(join(dir, "proj", f)), f);
      // 地址或令牌不对：一开始就报错
      await assert.rejects(
        runImport({
          projectDir: join(dir, "proj"),
          analyzer: null,
          faceAnalyzer: new RemoteAnalyzer({ url: svc.url, token: "wrong" }),
          until: "analyze",
          log: quiet,
        }),
        /令牌不对/,
      );
    } finally {
      await svc.close();
    }
  });

  test("模型推理全部交给解析服务：声纹、人脸、人声分离和本地一样", {
    skip: !hasFfmpeg && "需要 ffmpeg",
    timeout: 120_000,
  }, async () => {
    const dir = await tmpDir();
    await makeEpisode(dir, "ep01");
    const svc = await fakeService();
    try {
      const remote = new RemoteAnalyzer({ url: svc.url, token: "t0k", pollMs: 5 });
      const opts = {
        projectDir: join(dir, "proj"),
        analyzer: remote,
        frameInterval: 1,
        until: "analyze" as const,
        log: quiet,
      };
      const result = await runImport({ ...opts, videos: [join(dir, "ep01.mp4")], kind: "animation" });
      assert.deepEqual(
        result.source.utterances.map((u) => [u.speaker_cluster, u.face_cluster]),
        [
          ["SPK_0", "FACE_0"],
          ["SPK_1", "FACE_1"],
          ["SPK_0", "FACE_0"],
        ],
      );
      const samples = result.source.speaker_clusters.flatMap((c) => c.samples);
      assert.ok(samples.length > 0 && samples.every((x) => x.snr_db === 18));
      for (const x of samples) assert.ok(existsSync(join(dir, "proj", x.path)), x.path);
      assert.ok(svc.seen.some((x) => x.path.startsWith("/v1/faces")));
      // 重跑全走缓存：不再提交任务
      const jobs = () => svc.seen.filter((x) => x.method === "POST" && x.path === "/v1/jobs").length;
      const before = jobs();
      assert.equal(before, 2); // 声音解析 + 样本分离
      await runImport(opts);
      assert.equal(jobs(), before);
    } finally {
      await svc.close();
    }
  });

  test("不启用本地解析时只用字幕", { skip: !hasFfmpeg && "需要 ffmpeg", timeout: 120_000 }, async () => {
    const dir = await tmpDir();
    await makeEpisode(dir, "第1集");
    const result = await runImport({
      projectDir: join(dir, "proj"),
      videos: [join(dir, "第1集.mp4")],
      kind: "animation",
      analyzer: null,
      until: "analyze",
      log: quiet,
    });
    assert.deepEqual(
      result.source.utterances.map((u) => [u.text.slice(0, 2), u.speaker_cluster]),
      [
        ["甲：", "SPK_?"],
        ["乙：", "SPK_?"],
        ["甲：", "SPK_?"],
      ],
    );
    assert.equal(result.source.speaker_clusters.length, 0);
    assert.equal(result.source.shots.length, 4);

    // 手动排除 10 秒以后：第三句台词和最后一个镜头不收，ID 不变
    const again = await runImport({
      projectDir: join(dir, "proj"),
      analyzer: null,
      until: "analyze",
      exclude: [parseExcludeSpec("0:10-")],
      log: quiet,
    });
    assert.deepEqual(again.project.episodes[0]!.exclude, [[10, null]]);
    assert.deepEqual(
      again.source.utterances.map((u) => u.id),
      ["E01-0001", "E01-0002"],
    );
    assert.equal(again.source.episodes[0]!.excluded_lines, 1);
    assert.equal(again.source.episodes[0]!.excluded[0]!.reason, "manual");
    assert.equal(again.source.shots.length, 3);
  });
});
