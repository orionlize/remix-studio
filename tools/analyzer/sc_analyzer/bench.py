"""比较动画人脸模型在各个设备上的速度和结果，决定人脸服务用哪个 --device。

    python -m sc_analyzer bench --frames 帧目录或图片 … [--devices cpu coreml coreml-ane coreml-gpu] [--limit 20]

主要给 Mac（macOS）用：CoreML 能把模型交给神经网络引擎或 GPU，但不一定比 CPU 快，得实测。
- 速度：检测每帧、特征每张脸的平均耗时，不算第一次运行（CoreML 第一次要编译模型，单独记为“加载”）
- 一致性：以 CPU 为基准，人脸框对得上的比例（IoU ≥ 0.9），特征余弦相似度的最低值
  （神经网络引擎和 GPU 用 fp16 计算，会有很小的差别；聚类阈值是 0.65，余弦 0.99 以上可以忽略）
没给 --frames 时用随机图：只能比速度和特征，比不了框。
"""

from __future__ import annotations

import time
import unicodedata
from pathlib import Path

import cv2
import numpy as np

from .faces import COREML_UNITS, AnimationFaces

IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
MAX_FACES = 32
IOU_MATCH = 0.9
MIN_COSINE = 0.99
MIN_BOX_AGREE = 0.95


def available_devices() -> list[str]:
    import onnxruntime as ort

    available = ort.get_available_providers()
    out = ["cpu"]
    if "CUDAExecutionProvider" in available:
        out.append("cuda")
    if "CoreMLExecutionProvider" in available:
        out += list(COREML_UNITS)
    return out


def _images(paths: list[str], limit: int) -> list[np.ndarray]:
    files: list[Path] = []
    for item in paths:
        p = Path(item)
        if p.is_dir():
            files += sorted(f for f in p.rglob("*") if f.suffix.lower() in IMAGE_EXT)
        elif p.is_file():
            files.append(p)
    if len(files) > limit:  # 均匀抽，不只取开头（开头常是片头）
        step = len(files) / limit
        files = [files[int(i * step)] for i in range(limit)]
    imgs = [cv2.imread(str(f)) for f in files]
    return [img for img in imgs if img is not None]


def _pad(text: str, width: int, right: bool = False) -> str:
    """按显示宽度补空格（中文占两格），表格才对得齐。"""
    shown = sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)
    fill = " " * max(0, width - shown)
    return fill + text if right else text + fill


def _iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax1, ay1, bx1, by1 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    w = max(0, min(ax1, bx1) - max(a[0], b[0]))
    h = max(0, min(ay1, by1) - max(a[1], b[1]))
    inter = w * h
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def _run(model: AnimationFaces, imgs: list[np.ndarray], crops: list) -> dict:
    model.detect(imgs[0])  # 预热：CoreML 第一次推理还要做设备上的准备，不计时
    if crops:
        model.embed(crops[:1])
    started = time.perf_counter()
    boxes = [model.detect(img) for img in imgs]
    detect_s = (time.perf_counter() - started) / len(imgs)
    started = time.perf_counter()
    vectors = np.array(model.embed(crops), dtype=np.float32) if crops else np.zeros((0, 0), dtype=np.float32)
    embed_s = (time.perf_counter() - started) / max(1, len(crops))
    return {"boxes": boxes, "vectors": vectors, "detect_s": detect_s, "embed_s": embed_s}


def _box_agreement(base: list, other: list) -> tuple[int, int]:
    matched = total = 0
    for frame_base, frame_other in zip(base, other, strict=True):
        for box, _ in frame_base:
            total += 1
            if any(_iou(box, b) >= IOU_MATCH for b, _ in frame_other):
                matched += 1
    return matched, total


def bench(frames: list[str], devices: list[str] | None, limit: int, threads: int) -> int:
    imgs = _images(frames, limit)
    synthetic = not imgs
    if synthetic:
        if frames:
            print(f"在 {' '.join(frames)} 里没找到能读的图片")
            return 2
        rng = np.random.default_rng(0)
        imgs = [rng.integers(0, 256, (720, 1280, 3), dtype=np.uint8) for _ in range(5)]
    wanted = devices or available_devices()
    order = ["cpu"] + [d for d in wanted if d != "cpu"]  # CPU 是基准，总要跑

    print(f"图片 {len(imgs)} 张{'（随机图）' if synthetic else ''}，线程 {threads}，可用设备：{' '.join(available_devices())}")
    rows: list[dict] = []
    crops: list = []
    faces_per_frame = 1.0
    base: dict | None = None
    for device in order:
        started = time.perf_counter()
        try:
            model = AnimationFaces(threads, device)
        except Exception as exc:  # 设备不可用、CoreML 编译失败等
            print(f"{device}：用不了（{type(exc).__name__}: {exc}）")
            continue
        load_s = time.perf_counter() - started
        if base is None:
            # 用 CPU 的检测结果给所有设备裁同样的脸，这样特征才能逐张比较
            found = [(img, box) for img, dets in zip(imgs, [model.detect(img) for img in imgs], strict=True)
                     for box, score in dets if score >= 0.5 and min(box[2], box[3]) >= 40]
            if found:
                crops = found[:MAX_FACES]
                faces_per_frame = len(found) / len(imgs)
            else:  # 随机图或没有脸：在画面中间裁一块，照样能比特征
                crops = [(img, (img.shape[1] // 3, img.shape[0] // 4, img.shape[1] // 3, img.shape[0] // 2)) for img in imgs]
        result = _run(model, imgs, crops)
        row = {"device": model.device, "load_s": load_s, **result}
        if base is None:
            base = row
        else:
            if not synthetic:
                row["boxes_agree"] = _box_agreement(base["boxes"], result["boxes"])
            if len(crops):
                row["cosine_min"] = float(np.min(np.sum(base["vectors"] * result["vectors"], axis=1)))
        row["per_frame_s"] = row["detect_s"] + row["embed_s"] * faces_per_frame
        rows.append(row)
        if device != "cpu" and model.device == "cpu":
            print(f"{device}：会话建好了，但没用上 CoreML/CUDA，实际在 CPU 上跑")

    if not rows:
        return 1
    print(f"特征对比用 {len(crops)} 张脸；按平均每帧 {faces_per_frame:.1f} 张脸估算每帧总耗时\n")
    columns = [("设备", 12, False), ("加载", 8, True), ("检测/帧", 10, True), ("特征/张", 10, True),
               ("每帧合计", 10, True), ("  框一致", 10, False), ("特征余弦最低", 12, False)]
    print("".join(_pad(name, w, r) for name, w, r in columns))
    for row in rows:
        agree = row.get("boxes_agree")
        cos = row.get("cosine_min")
        cells = [
            row["device"],
            f"{row['load_s']:.1f}s",
            f"{row['detect_s']:.3f}s",
            f"{row['embed_s']:.3f}s",
            f"{row['per_frame_s']:.3f}s",
            "  " + ("基准" if row is base else (f"{agree[0]}/{agree[1]}" if agree else "—")),
            "基准" if row is base else (f"{cos:.4f}" if cos is not None else "—"),
        ]
        print("".join(_pad(c, w, r) for c, (_, w, r) in zip(cells, columns, strict=True)))

    assert base is not None
    good = []
    for row in rows:
        if row is base:
            continue
        agree = row.get("boxes_agree")
        ok_boxes = not agree or agree[1] == 0 or agree[0] / agree[1] >= MIN_BOX_AGREE
        ok_cos = row.get("cosine_min") is None or row["cosine_min"] >= MIN_COSINE
        if ok_boxes and ok_cos:
            good.append(row)
        else:
            print(f"\n{row['device']} 和 CPU 的结果差得较多（框一致 ≥ {MIN_BOX_AGREE:.0%}、余弦 ≥ {MIN_COSINE} 才算一致），不建议用")
    best = min(good, key=lambda r: r["per_frame_s"], default=None)
    minutes = base["per_frame_s"] * 1000 / 60
    if best and best["per_frame_s"] < base["per_frame_s"] * 0.8:
        print(
            f"\n建议：serve --device {best['device']}"
            f"（每 1000 帧约 {best['per_frame_s'] * 1000 / 60:.1f} 分钟，CPU 约 {minutes:.1f} 分钟）"
        )
    elif len(rows) == 1:
        print(f"\n只测了 cpu（每 1000 帧约 {minutes:.1f} 分钟）：这台机器没有别的可用设备")
    else:
        print(f"\n建议：继续用 cpu（每 1000 帧约 {minutes:.1f} 分钟）；其他设备没有明显更快")
    return 0
