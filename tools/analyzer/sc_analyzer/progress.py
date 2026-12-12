"""进度与日志：每行一个 JSON，写到 stderr，主程序据此显示进度。"""

from __future__ import annotations

import json
import sys
import time

_last = 0.0


def emit(kind: str, **fields: object) -> None:
    sys.stderr.write(json.dumps({"type": kind, **fields}, ensure_ascii=False) + "\n")
    sys.stderr.flush()


def log(message: str) -> None:
    emit("log", message=message)


def progress(stage: str, done: int, total: int, *, force: bool = False) -> None:
    """限流：最多每 0.5 秒报一次，结束时一定报。"""
    global _last
    now = time.monotonic()
    if force or done >= total or now - _last >= 0.5:
        _last = now
        emit("progress", stage=stage, done=done, total=total)
