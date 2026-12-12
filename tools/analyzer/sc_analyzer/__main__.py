"""命令行：python -m sc_analyzer <命令> [--request 请求.json --out 结果.json]

- models [--download 组名或模型名 …]  查看或下载模型，结果打印到 stdout
- separate                           人声分离（批量：items=[{input, output}]）
- audio                              语音检测、识别、声纹、质量
- faces                              人脸检测与特征
- serve [--host --port --token …]     人脸服务（HTTP），给别的机器调用，见 server.py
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
    parser.add_argument("command", choices=["models", "separate", "audio", "faces", "serve", "version"])
    parser.add_argument("--request")
    parser.add_argument("--out")
    parser.add_argument("--download", nargs="*", help="要下载的模型组（audio / live_action / animation）或模型名")
    serve = parser.add_argument_group("serve（人脸服务）")
    serve.add_argument("--host", default="127.0.0.1", help="监听地址；给别的机器用写 0.0.0.0（必须设令牌）")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--token", help="访问令牌，也可以用环境变量 SC_FACE_SERVICE_TOKEN")
    serve.add_argument("--threads", type=int, default=min(8, os.cpu_count() or 4))
    serve.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto", help="auto：有 CUDA 用 CUDA")
    serve.add_argument("--preload", nargs="*", default=[], choices=["animation", "live_action"], help="启动时先加载的模型")
    serve.add_argument("--max-mb", type=int, default=32, help="单张图片上限")
    args = parser.parse_args(argv)

    if args.command == "serve":
        from .server import serve as run_server

        return run_server(args.host, args.port, args.token, args.threads, args.device, args.preload, args.max_mb)

    if args.command == "version":
        print(json.dumps({"version": __version__}))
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
