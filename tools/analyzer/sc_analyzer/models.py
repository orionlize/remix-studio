"""模型清单与下载。模型放在 SC_MODELS_DIR（默认 ~/.cache/second-create/models）。"""

from __future__ import annotations

import hashlib
import os
import shutil
import tarfile
import tempfile
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

from .progress import log, progress

SHERPA = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
ZOO = "https://github.com/opencv/opencv_zoo/raw/main/models"
HF = "https://huggingface.co"


@dataclass(frozen=True)
class ModelSpec:
    name: str
    purpose: str
    url: str
    # 解压后的子目录（压缩包）或文件名（单文件）
    target: str
    # 用到的文件：键 → 相对 target 的路径
    files: dict[str, str] = field(default_factory=dict)
    archive: bool = False
    # 单文件模型的校验和（有就校验，下载不完整或被替换时报错）
    sha256: str | None = None


# 注意：2025-09-09 版是粤语微调（WSYue），多语种要用 2024-07-17 版
SENSE_VOICE = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"

MODELS: dict[str, ModelSpec] = {
    m.name: m
    for m in (
        ModelSpec("vad", "语音活动检测（Silero VAD）", f"{SHERPA}/asr-models/silero_vad.onnx", "silero_vad.onnx"),
        ModelSpec(
            "asr",
            "语音识别 + 情绪（SenseVoice，中英日韩粤）",
            f"{SHERPA}/asr-models/{SENSE_VOICE}.tar.bz2",
            SENSE_VOICE,
            {"model": "model.int8.onnx", "tokens": "tokens.txt"},
            archive=True,
        ),
        # 注意：sherpa-onnx 的发布标签本身就拼成 recongition（上游笔误），改成 recognition 反而 404
        ModelSpec(
            "speaker",
            "声纹特征（3D-Speaker CAM++，中英）",
            f"{SHERPA}/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
            "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
        ),
        ModelSpec(
            "segmentation",
            "说话人分割（pyannote segmentation 3.0，MIT）：找出换人说话的位置",
            f"{SHERPA}/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
            "sherpa-onnx-pyannote-segmentation-3-0",
            {"model": "model.onnx"},
            archive=True,
        ),
        ModelSpec(
            "tagger",
            "声音事件标签（CED mini，AudioSet 527 类）：区分说话、唱歌、纯音乐",
            f"{SHERPA}/audio-tagging-models/sherpa-onnx-ced-mini-audio-tagging-2024-04-19.tar.bz2",
            "sherpa-onnx-ced-mini-audio-tagging-2024-04-19",
            {"model": "model.int8.onnx", "labels": "class_labels_indices.csv"},
            archive=True,
        ),
        ModelSpec(
            "separator",
            "人声分离（UVR MDX-Net Voc_FT）",
            f"{SHERPA}/source-separation-models/UVR-MDX-NET-Voc_FT.onnx",
            "UVR-MDX-NET-Voc_FT.onnx",
        ),
        ModelSpec(
            "face_detect",
            "真人人脸检测（YuNet）",
            f"{ZOO}/face_detection_yunet/face_detection_yunet_2023mar.onnx",
            "face_detection_yunet_2023mar.onnx",
        ),
        ModelSpec(
            "face_embed",
            "真人人脸特征（SFace）",
            f"{ZOO}/face_recognition_sface/face_recognition_sface_2021dec.onnx",
            "face_recognition_sface_2021dec.onnx",
        ),
        ModelSpec(
            "anime_detect",
            "动画人脸检测（deepghs face_detect_v1.4_s，YOLOv8，MIT）",
            f"{HF}/deepghs/anime_face_detection/resolve/main/face_detect_v1.4_s/model.onnx",
            "anime_face_detect_v1.4_s.onnx",
            sha256="403b5bc93b6ff789b7d183418df4a1364049bac00c24acd927604a7ff6891483",
        ),
        ModelSpec(
            "anime_embed",
            "动画角色特征（deepghs CCIP caformer，OpenRAIL）",
            f"{HF}/deepghs/ccip_onnx/resolve/main/ccip-caformer-24-randaug-pruned/model_feat.onnx",
            "ccip-caformer-24-randaug-pruned.onnx",
            sha256="4ea118d16496274f4f6e08d3afc768cc592389e8f7f32f8732ce2215c228ac5f",
        ),
    )
}

GROUPS: dict[str, tuple[str, ...]] = {
    "audio": ("vad", "asr", "speaker", "segmentation", "tagger", "separator"),
    "live_action": ("face_detect", "face_embed"),
    "animation": ("anime_detect", "anime_embed"),
}


def models_dir() -> Path:
    return Path(os.environ.get("SC_MODELS_DIR") or Path.home() / ".cache" / "second-create" / "models")


def target_path(spec: ModelSpec) -> Path:
    return models_dir() / spec.target


def is_ready(spec: ModelSpec) -> bool:
    base = target_path(spec)
    if spec.files:
        return all((base / f).is_file() for f in spec.files.values())
    return base.is_file()


def path(name: str, key: str | None = None) -> str:
    """模型文件的绝对路径。没下载时报错并提示怎么下载。"""
    spec = MODELS[name]
    if not is_ready(spec):
        raise FileNotFoundError(f"缺少模型 {name}（{spec.purpose}）。先运行：pnpm sc analyzer setup")
    base = target_path(spec)
    return str(base / spec.files[key]) if key else str(base)


def _fetch(url: str, dest: Path, label: str) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "second-create-analyzer"})
    try:
        resp = urllib.request.urlopen(req, timeout=60)
    except OSError as exc:  # HTTPError / URLError / 超时都是 OSError
        raise RuntimeError(f"下载 {label} 失败：{exc}\n地址：{url}\n连不上可以手动下载，放到 {models_dir()}") from exc
    with resp, dest.open("wb") as fh:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        while chunk := resp.read(1 << 20):
            fh.write(chunk)
            done += len(chunk)
            if total:
                progress(f"下载 {label}", done, total)


def _sha256(file: Path) -> str:
    h = hashlib.sha256()
    with file.open("rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def download(name: str) -> None:
    spec = MODELS[name]
    if is_ready(spec):
        return
    root = models_dir()
    root.mkdir(parents=True, exist_ok=True)
    log(f"下载 {name}：{spec.purpose}")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        part = Path(tmp) / "download"
        _fetch(spec.url, part, name)
        if spec.archive:
            with tarfile.open(part, "r:*") as tar:
                tar.extractall(tmp, filter="data")
            extracted = Path(tmp) / spec.target
            if not extracted.is_dir():
                raise RuntimeError(f"{name} 压缩包里没有目录 {spec.target}")
            shutil.rmtree(target_path(spec), ignore_errors=True)
            extracted.rename(target_path(spec))
        else:
            if spec.sha256 and _sha256(part) != spec.sha256:
                raise RuntimeError(f"{name} 校验和不对，下载可能不完整，重试一次：pnpm sc analyzer setup")
            part.rename(target_path(spec))
    if not is_ready(spec):
        raise RuntimeError(f"{name} 下载后文件不完整：{target_path(spec)}")


def status() -> dict[str, object]:
    return {
        "dir": str(models_dir()),
        "models": {
            name: {"purpose": spec.purpose, "ready": is_ready(spec), "path": str(target_path(spec))}
            for name, spec in MODELS.items()
        },
        "groups": {g: list(names) for g, names in GROUPS.items()},
    }
