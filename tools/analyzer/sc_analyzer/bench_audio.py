"""比较声音模型在各个设备上的速度和结果，决定解析服务用哪个 --audio-device。

    python -m sc_analyzer bench --audio [音频文件] [--devices cpu coreml]

不给音频文件时，用 SenseVoice 模型自带的中英文测试音频拼一段约 30 秒的对话。
逐项计时：声音事件标签、说话人分割、语音识别、声纹、人声分离（第一次运行包含加载和 CoreML 编译，单独记）。
一致性以 CPU 为基准：识别文字是否相同，声纹余弦相似度的最低值（聚类阈值 0.55，0.99 以上可以忽略）。
"""

from __future__ import annotations

import tempfile
import time
from pathlib import Path

import numpy as np
import soundfile as sf

from . import audio, models
from .bench import _pad
from .progress import capture

MIN_COSINE = 0.99


def _resample(x: np.ndarray, sr: int, to: int) -> np.ndarray:
    if sr == to:
        return x.astype(np.float32)
    n = int(len(x) * to / sr)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


def _sample_audio(path: str | None) -> tuple[np.ndarray, str]:
    if path:
        data, sr = sf.read(path, dtype="float32", always_2d=True)
        return _resample(data.mean(axis=1), sr, audio.SR), Path(path).name
    wavs = Path(models.path("asr", "model")).parent / "test_wavs"
    parts = []
    for name in ("zh.wav", "en.wav", "zh.wav", "en.wav"):
        x, sr = audio.load_mono(str(wavs / name))
        parts += [_resample(x, sr, audio.SR), np.zeros(audio.SR // 2, dtype=np.float32)]
    return np.concatenate(parts), "SenseVoice 测试音频"


def _timed(fn):
    started = time.perf_counter()
    out = fn()
    return out, time.perf_counter() - started


def _run(samples: np.ndarray, spans: list[tuple[float, float]], stereo: str, out: str, threads: int) -> dict:
    row: dict = {}
    row["tags"], row["tags_s"] = _timed(lambda: audio.tags(samples, threads))
    turns, row["diarize_s"] = _timed(lambda: audio.diarize(samples, threads))
    row["turns"] = len(turns or [])
    segs, row["asr_s"] = _timed(lambda: audio.transcribe(samples, spans, "auto", threads))
    row["text"] = "".join(s.text for s in segs)
    (vecs, _), row["embed_s"] = _timed(lambda: audio.embeddings(samples, spans, threads))
    row["vecs"] = np.array([v for v in vecs if v is not None], dtype=np.float32)
    if models.is_ready(models.MODELS["separator"]):
        _, row["sep_s"] = _timed(lambda: audio.separate([{"input": stereo, "output": out}], threads))
    return row


def bench_audio(path: str | None, devices: list[str] | None, threads: int) -> int:
    missing = [n for n in ("vad", "asr", "speaker") if not models.is_ready(models.MODELS[n])]
    if missing:
        print(f"缺少声音模型 {', '.join(missing)}：python -m sc_analyzer models --download audio")
        return 2
    samples, label = _sample_audio(path)
    have = audio.backends()
    wanted = [audio.resolve_device(d) if d != "auto" else d for d in (devices or have)]
    order = ["cpu"] + [d for d in dict.fromkeys(wanted) if d not in ("cpu", "auto")]
    seconds = len(samples) / audio.SR
    print(f"音频：{label}，{seconds:.0f} 秒，线程 {threads}，sherpa-onnx 可用设备：{' '.join(have)}")

    with tempfile.TemporaryDirectory() as tmp:
        hi = np.repeat(_resample(samples, audio.SR, 44100)[:, None], 2, axis=1)
        stereo, short = str(Path(tmp) / "mix44k.wav"), str(Path(tmp) / "warm44k.wav")
        sf.write(stereo, hi, 44100)
        sf.write(short, hi[: 44100 * 5], 44100)
        out = str(Path(tmp) / "vocals.wav")
        audio.set_device("cpu")
        with capture(lambda _msg: None):
            spans = audio.vad(samples, threads)  # 识别和声纹都用同一组片段，结果才能逐句比
        rows: list[dict] = []
        base: dict | None = None
        for device in order:
            try:
                audio.set_device(device)
                with capture(lambda _msg: None):  # 不刷进度
                    warm, load_s = _timed(lambda: _run(samples[: audio.SR * 5], spans[:1], short, out, threads))
                    row = {"device": device, "load_s": load_s, **_run(samples, spans, stereo, out, threads)}
            except Exception as exc:  # 设备不可用、CoreML 编译失败等
                print(f"{device}：用不了（{type(exc).__name__}: {exc}）")
                continue
            del warm
            if base is None:
                base = row
            else:
                row["same_text"] = row["text"] == base["text"]
                if len(row["vecs"]) and len(row["vecs"]) == len(base["vecs"]):
                    row["cosine_min"] = float(np.min(np.sum(row["vecs"] * base["vecs"], axis=1)))
            row["total_s"] = sum(row.get(k, 0.0) for k in ("tags_s", "diarize_s", "asr_s", "embed_s", "sep_s"))
            rows.append(row)
    audio.set_device("auto")
    if not rows or base is None:
        return 1

    columns = [("设备", 8, False), ("预热", 8, True), ("标签", 8, True), ("分割", 8, True), ("识别", 8, True),
               ("声纹", 8, True), ("分离", 8, True), ("合计", 8, True), ("  文字", 8, False), ("声纹余弦最低", 12, False)]
    print(f"识别和声纹用 {len(spans)} 段语音；时间是处理这 {seconds:.0f} 秒音频的耗时\n")
    print("".join(_pad(name, w, r) for name, w, r in columns))
    for row in rows:
        def t(key: str, row: dict = row) -> str:
            return f"{row[key]:.2f}s" if key in row else "—"

        cos = row.get("cosine_min")
        cells = [row["device"], t("load_s"), t("tags_s"), t("diarize_s"), t("asr_s"), t("embed_s"), t("sep_s"), t("total_s"),
                 "  " + ("基准" if row is base else ("相同" if row["same_text"] else "不同")),
                 "基准" if row is base else (f"{cos:.4f}" if cos is not None else "—")]
        print("".join(_pad(c, w, r) for c, (_, w, r) in zip(cells, columns, strict=True)))

    good = []
    for row in rows:
        if row is base:
            continue
        if row.get("cosine_min", 1.0) >= MIN_COSINE:
            good.append(row)
            if not row["same_text"]:
                print(f"\n{row['device']} 的识别文字和 CPU 有出入（fp16 计算的正常差别，多是标点或个别字），看一下能不能接受")
        else:
            print(f"\n{row['device']} 的声纹和 CPU 差得较多（余弦 ≥ {MIN_COSINE} 才算一致），会影响说话人聚类，不建议用")
    best = min(good, key=lambda r: r["total_s"], default=None)
    per_hour = base["total_s"] / seconds * 60
    if best and best["total_s"] < base["total_s"] * 0.8:
        print(f"\n建议：serve --audio-device {best['device']}（每分钟音频约 {best['total_s'] / seconds * 60:.1f} 秒，CPU 约 {per_hour:.1f} 秒）")
    elif len(rows) == 1:
        print(f"\n只测了 cpu（每分钟音频约 {per_hour:.1f} 秒）：这台机器没有别的可用设备")
    else:
        print(f"\n建议：serve --audio-device cpu（每分钟音频约 {per_hour:.1f} 秒）；其他设备没有明显更快")
    return 0
