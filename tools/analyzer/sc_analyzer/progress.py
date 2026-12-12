"""进度与日志：每行一个 JSON，写到 stderr，主程序据此显示进度。

解析服务里跑任务时，用 capture() 把这一线程的进度和日志转给任务（客户端轮询时取走），不写 stderr。
"""

from __future__ import annotations

import json
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager

_last = 0.0
_local = threading.local()


def emit(kind: str, **fields: object) -> None:
    sink: Callable[[dict], None] | None = getattr(_local, "sink", None)
    if sink is not None:
        sink({"type": kind, **fields})
        return
    sys.stderr.write(json.dumps({"type": kind, **fields}, ensure_ascii=False) + "\n")
    sys.stderr.flush()


@contextmanager
def capture(sink: Callable[[dict], None]) -> Iterator[None]:
    """这一线程里 emit 的消息交给 sink。"""
    old = getattr(_local, "sink", None)
    _local.sink = sink
    try:
        yield
    finally:
        _local.sink = old


def log(message: str) -> None:
    emit("log", message=message)


def progress(stage: str, done: int, total: int, *, force: bool = False) -> None:
    """限流：最多每 0.5 秒报一次，结束时一定报。"""
    global _last
    now = time.monotonic()
    if force or done >= total or now - _last >= 0.5:
        _last = now
        emit("progress", stage=stage, done=done, total=total)
