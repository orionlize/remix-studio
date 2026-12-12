/** 阶段四到六：漫画稿 → 样片 → 成片。画质逐级提高，后一阶段以前一阶段锁定的画面作构图参考。 */

import { rm } from "node:fs/promises";
import * as draw from "../media/draw.ts";
import * as ffmpeg from "../media/ffmpeg.ts";
import { allShots, type Bible, findCharacter, type Script, sceneShots } from "../models.ts";
import type { ImageResult } from "../providers/base.ts";
import { waitForVideo } from "../providers/base.ts";
import type { RunContext } from "./context.ts";
import { assembleShot, cameraMove, characterRefs, motionPrompt, shotPrompt } from "./shots.ts";

export const COMIC_STYLE = "黑白漫画分镜草稿，线稿，构图清晰";
export const ANIMATIC_STYLE = "彩色动画风格，低清样片关键帧";
export const FINAL_STYLE = "彩色动画风格，成片关键帧，细节完整，光影统一";

export const ANIMATIC_SIZE: draw.Size = [480, 854]; // 低清
export const ANIMATIC_FPS = 8; // 低帧率
export const FINAL_SIZE: draw.Size = [720, 1280];
export const FINAL_FPS = 24;
export const FINAL_RESOLUTION = "768P";

// 由配音回填镜头时长：开头留白 + 每句时长 + 句间停顿 + 结尾留白
export const LEAD = 0.3;
export const GAP = 0.25;
export const TAIL = 0.45;
export const MIN_SHOT = 2.0;

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** 视频模型只接受整数秒（H3 为 4–15 秒），按配音时长向上取整，后期再裁。 */
export const billedSeconds = (duration: number) => Math.min(15, Math.max(4, Math.ceil(duration)));

function firstImage(result: ImageResult, what: string): Uint8Array {
  const image = result.images[0];
  if (!image) throw new Error(`${what} 生成失败：${JSON.stringify(result.failures)}`);
  return image.data;
}

// ---------------------------------------------------------------------------
// 漫画稿
// ---------------------------------------------------------------------------

export async function drawComic(ctx: RunContext, bible: Bible, script: Script): Promise<string> {
  const stage = "漫画稿";
  const items = sceneShots(script);
  const paths = await ctx.gather(items, async ([scene, shot]) => {
    const result = await ctx.providers.image.generateImage({
      prompt: shotPrompt(bible, scene, shot, COMIC_STYLE),
      references: characterRefs(ctx, bible, shot),
      aspectRatio: script.fanwork.aspect,
      area: "1K",
    });
    ctx.ledger.image(stage, `${shot.id} 分镜格`, result.images.length, "1K", result.meta);
    return ctx.saveBytes(`04_comic/panels/${shot.id}.png`, firstImage(result, `${shot.id} 分镜格`));
  });

  const panels: draw.Panel[] = [];
  for (const [i, [, shot]] of items.entries()) {
    panels.push({
      image: await draw.loadPicture(paths[i]!),
      shotId: shot.id,
      caption: `${shot.shot_size}·${shot.camera}｜${shot.description}`,
      bubbles: shot.lines.map((ln) => {
        const char = findCharacter(bible, ln.speaker);
        return { speaker: char.name, text: ln.text, color: draw.hexRgb(char.color) };
      }),
      sfx: shot.sfx ? shot.sfx.split(/[、，,]/)[0] : null,
    });
  }
  const page = await draw.savePng(
    draw.comicPage(panels, `《${script.fanwork.title}》漫画分镜稿`),
    ctx.path("04_comic/page.png"),
  );
  ctx.log(`  ${panels.length} 格 → ${ctx.rel(page)}`);
  return page;
}

// ---------------------------------------------------------------------------
// 样片
// ---------------------------------------------------------------------------

/** 逐句配音，并用配音时长回填每个镜头的时长和台词偏移。 */
export async function voiceLines(ctx: RunContext, bible: Bible, script: Script): Promise<void> {
  const stage = "样片";
  const items = allShots(script).flatMap((shot) => shot.lines.map((line, i) => ({ shot, i, line })));
  await ctx.gather(items, async ({ shot, i, line }) => {
    const char = findCharacter(bible, line.speaker);
    if (!char.voice) throw new Error(`角色 ${char.name} 还没有音色`);
    const result = await ctx.providers.tts.synthesize({
      text: line.text,
      voiceId: char.voice.voice_id,
      emotion: line.emotion,
    });
    const path = await ctx.saveBytes(
      `05_animatic/audio/${shot.id}-${i + 1}.${result.audioFormat}`,
      result.audio,
    );
    line.audio = ctx.rel(path);
    line.duration_ms = result.durationMs ?? [...line.text].length * 250;
    ctx.ledger.tts(stage, `${shot.id} 第 ${i + 1} 句`, [...line.text].length, result.meta);
  });

  for (const shot of allShots(script)) {
    if (!shot.lines.length) continue;
    let t = LEAD;
    for (const line of shot.lines) {
      line.offset = round(t, 3);
      t += (line.duration_ms ?? 0) / 1000 + GAP;
    }
    shot.duration = round(Math.max(MIN_SHOT, t - GAP + TAIL), 2);
  }
}

export async function makeAnimatic(ctx: RunContext, bible: Bible, script: Script): Promise<string> {
  const stage = "样片";
  const total = () => sum(allShots(script).map((s) => s.duration));
  const estimated = total();
  await voiceLines(ctx, bible, script);
  await ctx.saveJson("05_animatic/script.json", script); // 03_script 里保留编剧阶段的预估时长
  ctx.log(
    `  配音 ${sum(allShots(script).map((s) => s.lines.length))} 句，` +
      `镜头时长按配音回填：${estimated.toFixed(1)}s → ${total().toFixed(1)}s`,
  );

  const clips = await ctx.gather(sceneShots(script), async ([scene, shot]) => {
    const result = await ctx.providers.image.generateImage({
      prompt: shotPrompt(bible, scene, shot, ANIMATIC_STYLE),
      references: [ctx.abs(`04_comic/panels/${shot.id}.png`), ...characterRefs(ctx, bible, shot)],
      aspectRatio: script.fanwork.aspect,
      area: "1K",
    });
    ctx.ledger.image(stage, `${shot.id} 关键帧`, result.images.length, "1K", result.meta);
    const keyframe = await ctx.saveBytes(
      `05_animatic/keyframes/${shot.id}.png`,
      firstImage(result, `${shot.id} 关键帧`),
    );

    const moving = ctx.path(`05_animatic/clips/${shot.id}-move.mp4`);
    await ffmpeg.kenBurns(keyframe, moving, {
      durationS: shot.duration,
      size: ANIMATIC_SIZE,
      fps: ANIMATIC_FPS,
      move: cameraMove(shot.camera),
    });
    const out = ctx.path(`05_animatic/clips/${shot.id}.mp4`);
    await assembleShot(ctx, bible, shot, moving, out, { size: ANIMATIC_SIZE, fps: ANIMATIC_FPS });
    await rm(moving);
    return out;
  });
  const animatic = ctx.path("05_animatic/animatic.mp4");
  await ffmpeg.concat(clips, animatic);
  ctx.log(`  动态分镜 ${ANIMATIC_SIZE[0]}x${ANIMATIC_SIZE[1]} ${ANIMATIC_FPS}fps → ${ctx.rel(animatic)}`);
  return animatic;
}

// ---------------------------------------------------------------------------
// 成片
// ---------------------------------------------------------------------------

export async function makeFinal(ctx: RunContext, bible: Bible, script: Script): Promise<string> {
  const stage = "成片";
  const video = ctx.providers.video;

  const clips = await ctx.gather(sceneShots(script), async ([scene, shot]) => {
    const image = await ctx.providers.image.generateImage({
      prompt: shotPrompt(bible, scene, shot, FINAL_STYLE),
      references: [ctx.abs(`05_animatic/keyframes/${shot.id}.png`), ...characterRefs(ctx, bible, shot)],
      aspectRatio: script.fanwork.aspect,
      area: "2K",
    });
    ctx.ledger.image(stage, `${shot.id} 高清关键帧`, image.images.length, "2K", image.meta);
    const keyframe = await ctx.saveBytes(
      `06_final/keyframes/${shot.id}.png`,
      firstImage(image, `${shot.id} 高清关键帧`),
    );

    const seconds = billedSeconds(shot.duration);
    const task = await video.submitVideo({
      prompt: motionPrompt(bible, shot),
      firstFrame: keyframe,
      resolution: FINAL_RESOLUTION,
      duration: seconds,
    });
    const done = await waitForVideo(video, task.taskId, { pollInterval: ctx.pollInterval });
    ctx.ledger.video(stage, `${shot.id} 图生视频`, seconds, FINAL_RESOLUTION, done.meta);
    const raw = await video.download(done.url!, ctx.path(`06_final/raw/${shot.id}.mp4`));
    const out = ctx.path(`06_final/clips/${shot.id}.mp4`);
    return assembleShot(ctx, bible, shot, raw, out, { size: FINAL_SIZE, fps: FINAL_FPS });
  });

  const joined = ctx.path("06_final/joined.mp4");
  await ffmpeg.concat(clips, joined);
  const badge = await draw.savePng(draw.aigcBadge(), ctx.path("06_final/aigc-badge.png"));
  const final = ctx.path("06_final/final.mp4");
  await ffmpeg.brand(
    joined,
    badge,
    final,
    `AIGC; 非官方二创《${script.fanwork.title}》; 生成工具 second-create`,
  );
  await rm(joined);
  await rm(badge);
  const shots = allShots(script);
  const billed = sum(shots.map((s) => billedSeconds(s.duration)));
  const used = sum(shots.map((s) => s.duration));
  ctx.log(
    `  ${clips.length} 段图生视频（计费 ${billed} 秒，实际使用 ${used.toFixed(1)} 秒） → ${ctx.rel(final)}`,
  );
  return final;
}
