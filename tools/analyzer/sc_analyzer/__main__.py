"""命令行：python -m sc_analyzer <命令> [--request 请求.json --out 结果.json]

- models [--download 组名或模型名 …]  查看或下载模型，结果打印到 stdout
- separate                           人声分离（批量：items=[{input, output}]）
- audio                              语音检测、识别、声纹、质量
- faces                              人脸检测与特征
- serve [--host --port --token …]     解析服务（HTTP）：人脸、声音、人声分离都能交给它，见 server.py
- bench [--frames … --devices …]      比较动画人脸模型在 CPU / CUDA / CoreML 上的速度和结果，见 bench.py
- bench --audio [音频文件]            比较声音模型（标签、分割、识别、声纹、人声分离）在各设备上的速度和结果
- devices                            本地解析实际会用的设备
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
from pathlib import Path

from . import __version__, models
from .progress import emit


def _write_json(path: str, data: object) -> None:
    tmp = Path(path + ".part")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="sc_analyzer")
    parser.add_argument("command", choices=["models", "separate", "audio", "faces", "serve", "bench", "version", "devices"])
    parser.add_argument("--request")
    parser.add_argument("--out")
    parser.add_argument("--download", nargs="*", help="要下载的模型组（audio / live_action / animation）或模型名")
    serve = parser.add_argument_group("serve（解析服务）")
    serve.add_argument("--host", default="127.0.0.1", help="监听地址；给别的机器用写 0.0.0.0（必须设令牌）")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--token", help="访问令牌，也可以用环境变量 SC_ANALYZER_SERVICE_TOKEN（旧名 SC_FACE_SERVICE_TOKEN 也认）")
    serve.add_argument("--threads", type=int, default=min(8, os.cpu_count() or 4))
    serve.add_argument(
        "--device",
        default=os.environ.get("SC_FACE_DEVICE") or "auto",
        help="人脸模型用什么算：auto（默认：有 CUDA 用 CUDA，macOS 上用 CoreML，否则 CPU）/ cpu / cuda / coreml / coreml-ane / coreml-gpu（后三个只在 macOS 上有）；"
        "也可以用环境变量 SC_FACE_DEVICE",
    )
    serve.add_argument("--preload", nargs="*", default=[], choices=["animation", "live_action"], help="启动时先加载的模型")
    serve.add_argument("--max-mb", type=int, default=32, help="单张图片、单个 JSON 请求的上限")
    serve.add_argument(
        "--audio-device",
        default=os.environ.get("SC_AUDIO_DEVICE") or "auto",
        help="声音模型（识别、声纹、分割、人声分离）用什么算：auto（默认：有 CUDA 用 CUDA，macOS 上用 CoreML，否则 CPU）"
        "/ cpu / cuda（要装 CUDA 版 sherpa-onnx）/ coreml（只在 macOS 上有）；也可以用环境变量 SC_AUDIO_DEVICE",
    )
    serve.add_argument("--max-upload-mb", type=int, default=4096, help="单个上传音频的上限")
    serve.add_argument("--keep-hours", type=float, default=24, help="上传的音频和分离结果多久没用就删")
    serve.add_argument("--work-dir", help="存放上传音频的目录，默认 SC_SERVICE_DIR 或 ~/.cache/second-create/service")
    bench = parser.add_argument_group("bench（设备对比）")
    bench.add_argument("--frames", nargs="*", default=[], help="用来测的帧：图片或目录；不给就用随机图（比不了人脸框）")
    bench.add_argument("--devices", nargs="*", help="要比较的设备，默认本机能用的全部")
    bench.add_argument("--limit", type=int, default=20, help="最多用多少张图（从给的帧里均匀抽）")
    bench.add_argument("--audio", nargs="?", const="", default=None, metavar="音频文件",
                       help="改成比较声音模型；不给文件就用模型自带的测试音频")
    args = parser.parse_args(argv)

    if args.command == "bench" and args.audio is not None:
        from .bench_audio import bench_audio

        try:
            return bench_audio(args.audio or None, args.devices, args.threads)
        except RuntimeError as exc:
            print(exc)
            return 2
    if args.command == "bench":
        from .bench import bench as run_bench

        return run_bench(args.frames, args.devices, args.limit, args.threads)

    if args.command == "serve":
        from .server import serve as run_server

        return run_server(
            args.host,
            args.port,
            args.token,
            args.threads,
            args.device,
            args.preload,
            args.max_mb,
            audio_device=args.audio_device,
            max_upload_mb=args.max_upload_mb,
            keep_hours=args.keep_hours,
            work_dir=args.work_dir,
        )

    if args.command == "version":
        print(json.dumps({"version": __version__}))
        return 0
    if args.command == "devices":
        # 本地解析实际会用的设备（看 SC_FACE_DEVICE、SC_AUDIO_DEVICE），设备不可用时报错
        from . import audio
        from .faces import default_device, resolve_device

        try:
            out = {"faces": resolve_device(default_device()), "audio": audio.provider(), "audio_backends": audio.backends()}
        except RuntimeError as exc:
            emit("error", message=str(exc))
            return 1
        print(json.dumps(out))
        return 0
    if args.command == "models":
        for item in args.download or []:
            for name in models.GROUPS.get(item, (item,)):
                if name not in models.MODELS:
                    parser.error(f"没有这个模型或模型组：{item}")
                try:
                    models.download(name)
                except Exception as exc:  # 网络问题等，交给主程序展示
                    emit("error", message=f"下载 {name} 失败：{type(exc).__name__}: {exc}", trace=traceback.format_exc()[-2000:])
                    return 1
        print(json.dumps(models.status(), ensure_ascii=False))
        return 0

    if not args.request or not args.out:
        parser.error("需要 --request 和 --out")
    request = json.loads(Path(args.request).read_text(encoding="utf-8"))
    started = time.monotonic()
    try:
        if args.command == "separate":
            from .audio import separate

            result: dict = {"items": separate(request["items"], int(request.get("threads") or 4))}
        elif args.command == "audio":
            from .audio import analyze

            result = analyze(request)
        else:
            from .faces import analyze

            result = analyze(request)
    except Exception as exc:  # 交给主程序展示
        emit("error", message=f"{type(exc).__name__}: {exc}", trace=traceback.format_exc()[-2000:])
        return 1
    result["elapsed_s"] = round(time.monotonic() - started, 2)
    result["version"] = __version__
    _write_json(args.out, result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
