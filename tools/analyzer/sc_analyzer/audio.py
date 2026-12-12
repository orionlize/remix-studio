"""声音：人声分离、声音事件标签（说话 / 唱歌 / 音乐）、说话人分割、语音识别（带情绪）、声纹特征、片段质量。"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import sherpa_onnx
import soundfile as sf

from . import models
from .progress import log, progress

SR = 16000
# 声纹特征至少要这么长才算数（秒）；更短的片段声纹不可靠
MIN_EMBED_SECONDS = 0.5

# ---------------------------------------------------------------------------
# 设备：sherpa-onnx 自带一份 onnxruntime，和人脸用的 onnxruntime 不是同一个，所以单独判断
# ---------------------------------------------------------------------------

AUDIO_DEVICES = ("auto", "cpu", "cuda", "coreml")
# 人脸那边的 coreml-ane / coreml-gpu 在这里都当 coreml：sherpa-onnx 不让选计算单元，CoreML 自己分配
_ALIASES = {"coreml-ane": "coreml", "coreml-gpu": "coreml"}
_provider: str | None = None


def backends() -> list[str]:
    """sherpa-onnx 能用的后端。CUDA 版的 sherpa-onnx 会带 libonnxruntime_providers_cuda；
    macOS 版带的是官方 onnxruntime，都编进了 CoreML。"""
    out = ["cpu"]
    pkg = Path(sherpa_onnx.__file__).parent
    if next(pkg.rglob("libonnxruntime_providers_cuda*"), None) is not None:
        out.append("cuda")
    if sys.platform == "darwin":
        out.append("coreml")
    return out


def resolve_device(device: str) -> str:
    """auto：有 CUDA 用 CUDA，macOS 上用 CoreML（神经网络引擎 + GPU），否则 CPU。指定的设备不可用时抛 RuntimeError。"""
    device = _ALIASES.get(device, device)
    if device not in AUDIO_DEVICES:
        raise RuntimeError(f"不认识的声音设备 {device}，可选：{' / '.join(AUDIO_DEVICES)}")
    have = backends()
    if device == "auto":
        return "cuda" if "cuda" in have else "coreml" if "coreml" in have else "cpu"
    if device == "cuda" and "cuda" not in have:
        raise RuntimeError(
            "sherpa-onnx 不是 CUDA 版：pip uninstall -y sherpa-onnx 后按 "
            "https://k2-fsa.github.io/sherpa/onnx/cuda.html 安装带 +cuda 的版本（要和 CUDA / cuDNN 版本匹配）"
        )
    if device == "coreml" and "coreml" not in have:
        raise RuntimeError("没有 CoreML 后端：只有 macOS 上有。Linux（包括装在 Mac 上的 Asahi Linux）用不了 Apple 的神经网络引擎")
    return device


def set_device(device: str) -> str:
    global _provider
    _provider = resolve_device(device)
    return _provider


def provider() -> str:
    """声音模型实际用的设备。默认取环境变量 SC_AUDIO_DEVICE，再默认 auto。"""
    return _provider or set_device(os.environ.get("SC_AUDIO_DEVICE") or "auto")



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
            provider=provider(),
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
# 声音事件标签：每秒一个点，说话、唱歌、音乐各自的概率
# ---------------------------------------------------------------------------

TAG_WINDOW = 2.0  # 秒
TAG_HOP = 1.0
_SPEECH = ("Speech", "Male speech, man speaking", "Female speech, woman speaking", "Child speech, kid speaking",
           "Narration, monologue", "Conversation")
_SINGING = ("Singing", "Male singing", "Female singing", "Child singing", "Choir", "Synthetic singing", "Rapping")
_MUSIC = ("Music",)


def tags(samples: np.ndarray, threads: int) -> dict | None:
    """在混音上按 2 秒窗、1 秒步长打标签。动画里对白底下几乎一直有配乐，所以看的是"说话"压没压过"音乐"：
    片头片尾曲、插曲、纯配乐段说话概率在 0.1 以下，有配乐的对白一般在 0.3 以上。没有模型时返回 None。"""
    if not models.is_ready(models.MODELS["tagger"]):
        log("缺少声音事件标签模型（tagger），认不出片头片尾曲和歌声；运行 pnpm sc analyzer setup 补上")
        return None
    tagger = sherpa_onnx.AudioTagging(
        sherpa_onnx.AudioTaggingConfig(
            model=sherpa_onnx.AudioTaggingModelConfig(ced=models.path("tagger", "model"), num_threads=threads, provider=provider()),
            labels=models.path("tagger", "labels"),
            top_k=527,
        )
    )
    win, hop = int(TAG_WINDOW * SR), int(TAG_HOP * SR)
    starts = list(range(0, max(len(samples) - win, 0) + 1, hop))
    out: dict[str, list[float]] = {"speech": [], "singing": [], "music": []}
    for i, a in enumerate(starts):
        stream = tagger.create_stream()
        stream.accept_waveform(SR, samples[a : a + win])
        prob = {e.name: e.prob for e in tagger.compute(stream)}
        for key, names in (("speech", _SPEECH), ("singing", _SINGING), ("music", _MUSIC)):
            out[key].append(round(max(prob.get(n, 0.0) for n in names), 3))
        if i % 60 == 0 or i == len(starts) - 1:
            progress("声音事件", i + 1, len(starts))
    return {"hop": TAG_HOP, "window": TAG_WINDOW, **out}


def span_probs(timeline: dict | None, start: float, end: float) -> tuple[float | None, float | None]:
    """一段时间里说话、音乐的平均概率（和这段重叠的窗口取平均）。"""
    if not timeline or not timeline["speech"]:
        return None, None
    hop, win, n = timeline["hop"], timeline["window"], len(timeline["speech"])
    # 第 i 个窗口覆盖 [i·hop, i·hop + window)
    a = min(n - 1, max(0, int(np.floor((start - win) / hop)) + 1))
    b = min(n, max(a + 1, int(np.ceil(end / hop))))
    return (
        round(float(np.mean(timeline["speech"][a:b])), 3),
        round(float(np.mean(timeline["music"][a:b])), 3),
    )


# ---------------------------------------------------------------------------
# 说话人分割：按换人说话的位置切句，一句里只有一个人，声纹才不会混
# ---------------------------------------------------------------------------

# 分割自带的聚类只用来定边界（阈值放得很细，宁可多切），谁是谁由主程序跨集聚类决定
DIARIZE_THRESHOLD = 0.5
MERGE_GAP = 0.4  # 同一个人、间隔不到这么久的相邻段合成一句
MIN_TURN = 0.3


def diarize(samples: np.ndarray, threads: int) -> list[tuple[float, float]] | None:
    """说话段（开始、结束）。没有模型时返回 None，调用方退回语音活动检测。"""
    if not models.is_ready(models.MODELS["segmentation"]):
        log("缺少说话人分割模型（segmentation），退回按停顿切句，多人连续对话会切成一句；运行 pnpm sc analyzer setup 补上")
        return None
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
                model=models.path("segmentation", "model")
            ),
            num_threads=threads,
            provider=provider(),
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=models.path("speaker"), num_threads=threads, provider=provider()),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=DIARIZE_THRESHOLD),
        min_duration_on=0.2,
        min_duration_off=0.3,
    )
    sd = sherpa_onnx.OfflineSpeakerDiarization(config)
    if sd.sample_rate != SR:
        raise RuntimeError(f"说话人分割要 {sd.sample_rate}Hz，输入是 {SR}Hz")

    def callback(done: int, total: int) -> int:
        progress("说话人分割", done, total)
        return 0

    result = sd.process(samples, callback=callback).sort_by_start_time()
    turns: list[list] = []
    for seg in result:
        last = turns[-1] if turns else None
        if last and last[2] == seg.speaker and seg.start - last[1] < MERGE_GAP:
            last[1] = max(last[1], seg.end)
        else:
            turns.append([seg.start, seg.end, seg.speaker])
    return [(float(a), float(b)) for a, b, _ in turns if b - a >= MIN_TURN]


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
    # 识别结果的逐字时间（相对片段开头，秒），切混合句时用
    tokens: tuple[str, ...] = ()
    times: tuple[float, ...] = ()


def vad(samples: np.ndarray, threads: int) -> list[tuple[float, float]]:
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = models.path("vad")
    config.silero_vad.threshold = 0.5
    config.silero_vad.min_silence_duration = 0.3
    config.silero_vad.min_speech_duration = 0.25
    config.silero_vad.max_speech_duration = 12
    config.sample_rate = SR
    config.num_threads = threads
    config.provider = provider()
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
        provider=provider(),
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
                    Segment(
                        start,
                        end,
                        text,
                        _tag(getattr(r, "lang", None)),
                        _tag(getattr(r, "emotion", None)),
                        _tag(getattr(r, "event", None)),
                        tuple(r.tokens),
                        tuple(float(t) for t in r.timestamps),
                    )
                )
        progress("语音识别", min(b + batch, len(spans)), len(spans))
    return segments


# ---------------------------------------------------------------------------
# 混合句：说话人分割没切开的换人（快速对话、抢话）
# ---------------------------------------------------------------------------

MIXED_MIN = 3.0  # 秒，短于这个的句子不查
MIXED_SIDE = 1.0  # 切开后每边至少这么长，声纹才可靠
# 前后两段声纹相似度低于这个就切。实测（日本动画）：低于 0.3 的大多确实换了人（父亲接母亲、护士接学生），
# 0.3–0.4 有一半是同一个人。误切代价小：两段声纹相近，汇总时会归回同一个说话人
MIXED_MAX_SIM = 0.3
_BREAK = set("。、！？!?,.，…")


def _join(tokens: tuple[str, ...]) -> str:
    return "".join(tokens).replace("\u2581", " ").strip()


def split_mixed(samples: np.ndarray, segments: list[Segment], threads: int) -> list[Segment]:
    """在标点或停顿处试切，前后两段声纹最不像的切点如果低于 MIXED_MAX_SIM，就切成两句（文字按逐字时间分）。"""
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=models.path("speaker"), num_threads=threads, provider=provider())
    )

    def embed(a: float, b: float) -> np.ndarray:
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=SR, waveform=samples[int(a * SR) : int(b * SR)])
        stream.input_finished()
        v = np.asarray(extractor.compute(stream), dtype=np.float32)
        return v / max(float(np.linalg.norm(v)), 1e-9)

    out: list[Segment] = []
    split = 0
    for n, seg in enumerate(segments):
        queue = [seg]
        while queue:
            cur = queue.pop(0)
            toks, ts = cur.tokens, cur.times
            if cur.end - cur.start < MIXED_MIN or len(toks) < 2 or len(ts) != len(toks):
                out.append(cur)
                continue
            best: tuple[float, int] | None = None
            for i in range(1, len(toks)):
                t = cur.start + ts[i]
                if not (toks[i - 1] in _BREAK or ts[i] - ts[i - 1] >= 0.3):
                    continue
                if t - cur.start < MIXED_SIDE or cur.end - t < MIXED_SIDE:
                    continue
                sim = float(embed(cur.start, t) @ embed(t, cur.end))
                if best is None or sim < best[0]:
                    best = (sim, i)
            if best is None or best[0] >= MIXED_MAX_SIM:
                out.append(cur)
                continue
            i = best[1]
            cut = cur.start + ts[i]
            left = Segment(cur.start, cut, _join(toks[:i]), cur.lang, cur.emotion, cur.event, toks[:i], ts[:i])
            right = Segment(
                cut, cur.end, _join(toks[i:]), cur.lang, cur.emotion, cur.event, toks[i:], tuple(t - ts[i] for t in ts[i:])
            )
            split += 1
            queue[:0] = [left, right]
        progress("混合句", n + 1, len(segments))
    if split:
        log(f"切开 {split} 处多人混在一句里的台词")
    return out


# 长句的滑窗声纹：汇总时和各说话人的声纹中心比，能找出"前半句是燃堂、后半句是齐木"这种
# 两段整体比较看不出来的换人（同是男声时前后两半的相似度差不多）
WINDOW_MIN = 3.0  # 秒，短于这个的句子不出滑窗
WINDOW = 1.2
WINDOW_HOP = 0.4


def windows(samples: np.ndarray, segments: list[Segment], threads: int) -> list[dict | None]:
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=models.path("speaker"), num_threads=threads, provider=provider())
    )
    out: list[dict | None] = []
    for n, seg in enumerate(segments):
        if seg.end - seg.start < WINDOW_MIN or not seg.tokens or len(seg.times) != len(seg.tokens):
            out.append(None)
            continue
        starts: list[float] = []
        vecs: list[list[float]] = []
        t = seg.start
        while t + WINDOW <= seg.end + 1e-6:
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=SR, waveform=samples[int(t * SR) : int((t + WINDOW) * SR)])
            stream.input_finished()
            v = np.asarray(extractor.compute(stream), dtype=np.float32)
            v /= max(float(np.linalg.norm(v)), 1e-9)
            starts.append(round(t, 3))
            vecs.append([round(float(x), 4) for x in v])
            t += WINDOW_HOP
        out.append(
            {
                "size": WINDOW,
                "starts": starts,
                "vecs": vecs,
                "tokens": list(seg.tokens),
                "token_times": [round(seg.start + x, 3) for x in seg.times],
            }
        )
        progress("长句滑窗", n + 1, len(segments))
    return out


# ---------------------------------------------------------------------------
# 声纹与质量
# ---------------------------------------------------------------------------


def embeddings(samples: np.ndarray, spans: list[tuple[float, float]], threads: int) -> tuple[list[list[float] | None], int]:
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=models.path("speaker"), num_threads=threads, provider=provider())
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
    language、threads。没有 segments 时先按说话人分割切句（没有分割模型就按停顿切），再识别。
    每句附带说话、音乐的概率，另外返回整集的声音事件时间线，主程序用它认出片头片尾曲和插曲。
    """
    threads = int(request.get("threads") or 4)
    mix, _ = load_mono(request["mix"], SR)
    voice = mix
    if request.get("vocals"):
        voice, _ = load_mono(request["vocals"], SR)
        n = min(len(voice), len(mix))
        voice, mix = voice[:n], mix[:n]
    # 标签在混音上打：分离后的人声里配乐没了，唱歌和说话反而不好分
    timeline = tags(mix, threads)
    given = request.get("segments")
    segmenter = "subtitles"
    if given is None:
        spans = diarize(voice, threads)
        segmenter = "diarization"
        if spans is None:
            spans = vad(voice, threads)
            segmenter = "vad"
        log(f"切出 {len(spans)} 段语音")
        segments = transcribe(voice, spans, request.get("language") or "auto", threads)
        segments = split_mixed(voice, segments, threads)
    else:
        segments = [Segment(float(s["start"]), float(s["end"]), s.get("text", "")) for s in given]
    spans = [(s.start, s.end) for s in segments]
    vectors, dim = embeddings(voice, spans, threads)
    wins = windows(voice, segments, threads) if given is None else [None] * len(segments)
    has_vocals = bool(request.get("vocals"))
    result = []
    for seg, vec, win in zip(segments, vectors, wins, strict=True):
        q = quality(voice, mix if has_vocals else None, seg.start, seg.end)
        speech_p, music_p = span_probs(timeline, seg.start, seg.end)
        result.append(
            {
                "start": round(seg.start, 3),
                "end": round(seg.end, 3),
                "text": seg.text,
                "lang": seg.lang,
                "emotion": seg.emotion,
                "event": seg.event,
                "embedding": vec,
                "speech_prob": speech_p,
                "music_prob": music_p,
                "windows": win,
                **q,
            }
        )
    return {
        "segments": result,
        "embedding_dim": dim,
        "asr": given is None,
        "segmenter": segmenter,
        "tags": timeline,
    }
