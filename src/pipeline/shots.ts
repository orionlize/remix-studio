/** 逐镜共用的工具：组装出图提示词、找角色参考图、镜头后期。 */

import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as draw from "../media/draw.ts";
import * as ffmpeg from "../media/ffmpeg.ts";
import { type Bible, findCharacter, findLocation, lookOf, type Scene, type Shot } from "../models.ts";
import type { RunContext } from "./context.ts";

const CAMERA_COMMANDS: [string, string][] = [
  ["推", "[Push in]"],
  ["拉", "[Pull out]"],
  ["摇", "[Pan left]"],
  ["移", "[Truck left]"],
  ["跟", "[Tracking shot]"],
  ["升", "[Pedestal up]"],
  ["降", "[Pedestal down]"],
];

/** 把分镜字段组装成出图提示词。三个阶段共用同一套描述，只换风格，构图才稳定。 */
export function shotPrompt(bible: Bible, scene: Scene, shot: Shot, style: string): string {
  const loc = findLocation(bible, scene.location);
  const people = shot.characters.map((sc) => {
    const char = findCharacter(bible, sc.id);
    return `${char.name}（${lookOf(char, sc.look).description}）：${sc.action || "在画面中"}`;
  });
  return (
    `${style}。景别：${shot.shot_size}，角度：${shot.angle}，运镜：${shot.camera}。\n` +
    `场景：${loc.name}，${scene.time}。${loc.description}\n` +
    `画面：${shot.description}\n` +
    `角色：${people.join("；") || "无"}`
  );
}

/** 镜头里每个角色当前造型的设定图（绝对路径）。 */
export function characterRefs(ctx: RunContext, bible: Bible, shot: Shot): string[] {
  return shot.characters.flatMap((sc) =>
    lookOf(findCharacter(bible, sc.id), sc.look).ref_images.map((p) => ctx.abs(p)),
  );
}

export function cameraMove(camera: string): ffmpeg.Move {
  if (camera.includes("推")) return "push";
  if (camera.includes("拉")) return "pull";
  if (["摇", "移", "跟"].some((k) => camera.includes(k))) return "pan";
  return "static";
}

/** 图生视频的提示词：运镜指令（MiniMax 的方括号语法）+ 画面 + 角色动作。 */
export function motionPrompt(bible: Bible, shot: Shot): string {
  const command = CAMERA_COMMANDS.find(([key]) => shot.camera.includes(key))?.[1] ?? "[Static shot]";
  const actions = shot.characters
    .filter((c) => c.action)
    .map((c) => `${findCharacter(bible, c.id).name}${c.action}`)
    .join("；");
  return `${command} ${shot.description}。${actions}`.trim();
}

/** 镜头后期：按配音偏移排音轨，逐句叠字幕，裁到镜头时长。 */
export async function assembleShot(
  ctx: RunContext,
  bible: Bible,
  shot: Shot,
  video: string,
  out: string,
  { size, fps }: { size: draw.Size; fps: number },
): Promise<string> {
  const work = join(dirname(out), `${shot.id}-work`);
  await mkdir(work, { recursive: true });
  try {
    const audio = join(work, "audio.wav");
    const clips = shot.lines
      .filter((ln) => ln.audio)
      .map((ln): [string, number] => [ctx.abs(ln.audio!), ln.offset ?? 0]);
    await ffmpeg.placeAudio(clips, shot.duration, audio);
    const overlays: [string, number, number][] = [];
    for (const [i, line] of shot.lines.entries()) {
      const char = findCharacter(bible, line.speaker);
      const png = join(work, `sub-${i}.png`);
      await draw.savePng(draw.subtitleOverlay(size, char.name, line.text, draw.hexRgb(char.color)), png);
      const start = line.offset ?? 0;
      overlays.push([png, start, start + (line.duration_ms ?? 1500) / 1000 + 0.2]);
    }
    await ffmpeg.finishShot(video, audio, out, { durationS: shot.duration, fps, size, overlays });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return out;
}
