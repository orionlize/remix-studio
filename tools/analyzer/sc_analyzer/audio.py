"""声音：人声分离、语音活动检测、语音识别（带情绪）、声纹特征、片段质量。"""

from __future__ import annotations

import re
from dataclasses import dataclass

import numpy as np
import sherpa_onnx
import soundfile as sf

from . import models
from .progress import log, progress

SR = 16000
# 声纹特征至少要这么长才算数（秒）；更短的片段声纹不可靠
MIN_EMBED_SECONDS = 0.5


def load_mono(path: str, expect_sr: int | None = None) -> tuple[np.ndarray, int]:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    if expect_sr is not None and sr != expect_sr:
        raise ValueError(f"{path} 的采样率是 {sr}，需要 {expect_sr}")
    return data.mean(axis=1), sr


# ---------------------------------------------------------------------------
# 人声分离
# ---------------------------------------------------------------------------


def _separator(threads: int) -> sherpa_onnx.OfflineSourceSeparation:
    config = sherpa_onnx.OfflineSourceSeparationConfig(
        model=sherpa_onnx.OfflineSourceSeparationModelConfig(
            uvr=sherpa_onnx.OfflineSourceSeparationUvrModelConfig(model=models.path("separator")),
            num_threads=threads,
        )
    )
    return sherpa_onnx.OfflineSourceSeparation(config)


def _separate_one(sep, samples: np.ndarray, sr: int, chunk_s: float, overlap_s: float, tick) -> np.ndarray:
    """samples 是 (声道, 采样点)；分块处理，块间交叉淡化，返回同形状的人声。"""
    n = samples.shape[1]
    chunk = int(chunk_s * sr)
    overlap = int(overlap_s * sr)
    out = np.zeros_like(samples)
    weight = np.zeros(n, dtype=np.float32)
    for start in range(0, max(n - overlap, 1), chunk - overlap):
        end = min(n, start + chunk)
        result = sep.process(sample_rate=sr, samples=np.ascontiguousarray(samples[:, start:end]))
        if result.sample_rate != sr:
            raise RuntimeError(f"分离模型输出采样率 {result.sample_rate}，输入是 {sr}")
        # UVR 的 stems[0] 是人声，stems[1] 是伴奏
        vocals = np.asarray(result.stems[0].data, dtype=np.float32)[:, : end - start]
        # 交叉淡化窗：块首尾 overlap 长度内线性升降，整段的首尾不淡化
        w = np.ones(end - start, dtype=np.float32)
        ramp = min(overlap, (end - start) // 2)
        if ramp > 0 and start > 0:
            w[:ramp] = np.linspace(0, 1, ramp, dtype=np.float32)
        if ramp > 0 and end < n:
            w[-ramp:] = np.linspace(1, 0, ramp, dtype=np.float32)
        out[:, start:end] += vocals * w
        weight[start:end] += w
        tick(end - start - (overlap if end < n else 0))
    return out / np.maximum(weight, 1e-6)


def separate(items: list[dict], threads: int, chunk_s: float = 30.0, overlap_s: float = 1.0) -> list[dict]:
    """用 UVR 模型分出人声。items：[{input, output}]，输入一般是 44.1kHz 立体声，输出同采样率单声道人声。

    每项返回人声音量和信噪比（人声能量 / 混音减去人声后的能量），用来给声音样本打分。
    """
    sep = _separator(threads)
    total = sum(sf.info(item["input"]).frames for item in items) or 1
    done = 0

    def tick(n: int) -> None:
        nonlocal done
        done += n
        progress("人声分离", min(done, total), total)

    results = []
    for item in items:
        data, sr = sf.read(item["input"], dtype="float32", always_2d=True)
        if data.shape[1] == 1:
            data = np.repeat(data, 2, axis=1)
        samples = np.ascontiguousarray(data[:, :2].T)
        vocals = _separate_one(sep, samples, sr, chunk_s, overlap_s, tick)
        voice, mix = vocals.mean(axis=0), samples.mean(axis=0)
        ev = float(np.mean(voice**2)) if len(voice) else 0.0
        er = float(np.mean((mix - voice) ** 2)) if len(voice) else 0.0
        sf.write(item["output"], voice, sr, subtype="PCM_16")
        results.append(
            {
                "output": item["output"],
                "duration": round(len(voice) / sr, 3),
                "vocals_rms_db": _db(ev),
                "snr_db": round(_db(ev) - _db(er), 1),
            }
        )
    return results  # 最后一块处理完时 tick 已经报过 100%


# ---------------------------------------------------------------------------
# 语音活动检测 + 识别
# ---------------------------------------------------------------------------


@dataclass
class Segment:
    start: float
    end: float
    text: str = ""
    lang: str | None = None
    emotion: str | None = None
    event: str | None = None


def vad(samples: np.ndarray, threads: int) -> list[tuple[float, float]]:
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = models.path("vad")
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.3
    config.silero_vad.min_speech_duration = 0.25
    config.silero_vad.max_speech_duration = 12
    config.sample_rate = SR
    config.num_threads = threads
    detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)
    window = config.silero_vad.window_size
    spans: list[tuple[float, float]] = []

    def drain() -> None:
        while not detector.empty():
            seg = detector.front
            start = seg.start / SR
            spans.append((start, start + len(seg.samples) / SR))
            detector.pop()

    total = len(samples)
    for i in range(0, total, window):
        detector.accept_waveform(samples[i : i + window])
        drain()
        if i % (SR * 30) < window:
            progress("语音检测", i, total)
    detector.flush()
    drain()
    progress("语音检测", total, total, force=True)
    return spans


_TAG = re.compile(r"<\|([^|]*)\|>")


def _tag(value: str | None) -> str | None:
    if not value:
        return None
    m = _TAG.search(value)
    return (m.group(1) if m else value).strip() or None


def transcribe(samples: np.ndarray, spans: list[tuple[float, float]], language: str, threads: int) -> list[Segment]:
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=models.path("asr", "model"),
        tokens=models.path("asr", "tokens"),
        num_threads=threads,
        language=language or "auto",
        use_itn=True,
    )
    segments: list[Segment] = []
    batch = 16
    for b in range(0, len(spans), batch):
        streams = []
        for start, end in spans[b : b + batch]:
            stream = recognizer.create_stream()
            stream.accept_waveform(SR, samples[int(start * SR) : int(end * SR)])
            streams.append(stream)
        recognizer.decode_streams(streams)
        for (start, end), stream in zip(spans[b : b + batch], streams, strict=True):
            r = stream.result
            text = r.text.strip()
            if text:
                segments.append(
                    Segment(start, end, text, _tag(getattr(r, "lang", None)), _tag(getattr(r, "emotion", None)), _tag(getattr(r, "event", None)))
                )
        progress("语音识别", min(b + batch, len(spans)), len(spans))
    return segments


# ---------------------------------------------------------------------------
# 声纹与质量
# ---------------------------------------------------------------------------


def embeddings(samples: np.ndarray, spans: list[tuple[float, float]], threads: int) -> tuple[list[list[float] | None], int]:
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=models.path("speaker"), num_threads=threads)
    )
    out: list[list[float] | None] = []
    for i, (start, end) in enumerate(spans):
        if end - start < MIN_EMBED_SECONDS:
            out.append(None)
        else:
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=SR, waveform=samples[int(start * SR) : int(end * SR)])
            stream.input_finished()
            if extractor.is_ready(stream):
                vec = np.asarray(extractor.compute(stream), dtype=np.float32)
                vec /= max(float(np.linalg.norm(vec)), 1e-9)
                out.append([round(float(x), 5) for x in vec])
            else:
                out.append(None)
        progress("声纹特征", i + 1, len(spans))
    return out, extractor.dim


def _db(energy: float) -> float:
    return round(10 * np.log10(max(energy, 1e-12)), 1)


def quality(voice: np.ndarray, mix: np.ndarray | None, start: float, end: float) -> dict[str, float | None]:
    """片段的音量（dBFS）和信噪比估计：分离出的人声能量 / 混音里剩下的部分。"""
    a, b = int(start * SR), int(end * SR)
    v = voice[a:b]
    if len(v) == 0:
        return {"rms_db": None, "snr_db": None}
    ev = float(np.mean(v**2))
    snr = None
    if mix is not None:
        m = mix[a:b][: len(v)]
        residual = float(np.mean((m - v[: len(m)]) ** 2)) if len(m) else 0.0
        snr = round(_db(ev) - _db(residual), 1)
    return {"rms_db": _db(ev), "snr_db": snr}


def analyze(request: dict) -> dict:
    """一集的声音解析。

    请求：mix（16k 单声道混音）、vocals（可选，16k 单声道人声）、segments（可选，字幕给出的时间段和文本）、
    language、threads。没有 segments 时先做语音检测和识别。
    """
    threads = int(request.get("threads") or 4)
    mix, _ = load_mono(request["mix"], SR)
    voice = mix
    if request.get("vocals"):
        voice, _ = load_mono(request["vocals"], SR)
        n = min(len(voice), len(mix))
        voice, mix = voice[:n], mix[:n]
    given = request.get("segments")
    if given is None:
        spans = vad(voice, threads)
        log(f"检测到 {len(spans)} 段语音")
        segments = transcribe(voice, spans, request.get("language") or "auto", threads)
    else:
        segments = [Segment(float(s["start"]), float(s["end"]), s.get("text", "")) for s in given]
    spans = [(s.start, s.end) for s in segments]
    vectors, dim = embeddings(voice, spans, threads)
    has_vocals = bool(request.get("vocals"))
    result = []
    for seg, vec in zip(segments, vectors, strict=True):
        q = quality(voice, mix if has_vocals else None, seg.start, seg.end)
        result.append(
            {
                "start": round(seg.start, 3),
                "end": round(seg.end, 3),
                "text": seg.text,
                "lang": seg.lang,
                "emotion": seg.emotion,
                "event": seg.event,
                "embedding": vec,
                **q,
            }
        )
    return {"segments": result, "embedding_dim": dim, "asr": given is None}
