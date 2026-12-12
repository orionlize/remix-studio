"""人脸服务：把人脸检测和特征放到另一台机器（比如有显卡的那台）上跑。

    python -m sc_analyzer serve --host 0.0.0.0 --port 8765    # 令牌用 --token 或环境变量 SC_FACE_SERVICE_TOKEN
    在 Mac（macOS）上可以加 --device coreml 用神经网络引擎，先用 python -m sc_analyzer bench 比一下哪个快

接口（都要带 Authorization: Bearer <令牌>；只监听本机且没设令牌时可以不带）：
    GET  /v1/health
         → {"version", "device", "kinds": {"animation": 模型就绪?, "live_action": …}, "loaded": [...]}
    POST /v1/faces?kind=animation&min_size=40&min_score=0.5&min_sharpness=150
         请求体：一帧图片（JPEG / PNG 的原始字节）
         → {"size": [w, h], "detections": [{box, score, sharpness, embedding}], "dropped": n,
            "model", "device", "version"}

只做模型推理，不落盘任何图片；裁图、聚类都在调用方做。
没有 HTTPS：只在局域网、SSH 隧道或 Tailscale 这类私有网络里用，不要暴露到公网。
"""

from __future__ import annotations

import hmac
import ipaddress
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np

from . import __version__, models
from .faces import FaceEngine, resolve_device
from .progress import emit

KINDS = ("animation", "live_action")


def _say(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", file=sys.stderr, flush=True)


def is_loopback(host: str) -> bool:
    if host in ("localhost", ""):
        return host == "localhost"
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class FaceService:
    """模型按原作类型懒加载；推理串行（一次一帧），并发请求在排队时可以先把图片传上来。"""

    def __init__(self, threads: int, device: str) -> None:
        self.threads = threads
        self.device = device
        self.engines: dict[str, FaceEngine] = {}
        self.load_lock = threading.Lock()
        self.run_lock = threading.Lock()
        self.stats = {"frames": 0, "seconds": 0.0, "since": time.monotonic()}

    def engine(self, kind: str) -> FaceEngine:
        with self.load_lock:
            if kind not in self.engines:
                missing = [n for n in models.GROUPS[kind] if not models.is_ready(models.MODELS[n])]
                if missing:
                    raise HttpError(503, f"服务端缺少模型 {', '.join(missing)}：在服务端运行 python -m sc_analyzer models --download {kind}")
                started = time.monotonic()
                self.engines[kind] = FaceEngine(kind, self.threads, self.device)
                engine = self.engines[kind]
                _say(f"已加载 {kind} 模型 {engine.name}（{engine.device}，{time.monotonic() - started:.1f} 秒）")
            return self.engines[kind]

    def actual_device(self) -> str:
        """动画模型实际会用的设备（真人模型总是 CPU）。启动时已经检查过设备可用。"""
        return resolve_device(self.device)

    def health(self) -> dict:
        return {
            "version": __version__,
            "device": self.actual_device(),
            "kinds": {k: all(models.is_ready(models.MODELS[n]) for n in models.GROUPS[k]) for k in KINDS},
            "loaded": {k: {"model": e.name, "device": e.device} for k, e in self.engines.items()},
        }

    def faces(self, query: dict[str, list[str]], body: bytes) -> dict:
        def num(name: str, default: float) -> float:
            try:
                return float(query.get(name, [default])[0])
            except ValueError as exc:
                raise HttpError(400, f"参数 {name} 不是数字") from exc

        kind = query.get("kind", ["live_action"])[0]
        if kind not in KINDS:
            raise HttpError(400, f"kind 只能是 {' / '.join(KINDS)}")
        img = cv2.imdecode(np.frombuffer(body, dtype=np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            raise HttpError(400, "请求体不是能解码的图片（JPEG / PNG）")
        engine = self.engine(kind)
        with self.run_lock:
            started = time.monotonic()
            found, dropped = engine.process(
                img,
                min_size=int(num("min_size", 40)),
                min_score=num("min_score", 0),
                min_sharpness=num("min_sharpness", 0),
            )
            self.stats["frames"] += 1
            self.stats["seconds"] += time.monotonic() - started
            self._report()
        h, w = img.shape[:2]
        return {
            "size": [w, h],
            "detections": found,
            "dropped": dropped,
            "model": engine.name,
            "device": engine.device,
            "version": __version__,
        }

    def _report(self) -> None:
        """每分钟汇报一次处理量，不逐帧刷屏。"""
        if time.monotonic() - self.stats["since"] < 60:
            return
        n = self.stats["frames"]
        _say(f"近一分钟处理 {n} 帧，平均 {self.stats['seconds'] / max(1, n):.2f} 秒/帧")
        self.stats = {"frames": 0, "seconds": 0.0, "since": time.monotonic()}


def make_handler(service: FaceService, token: str | None, max_bytes: int) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # 保持连接，逐帧请求不用反复握手
        server_version = "sc-face-service"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass  # 默认每个请求一行，太吵；错误单独打印

        def _send(self, status: int, data: dict) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self) -> bool:
            if not token:
                return True
            given = self.headers.get("Authorization", "")
            return hmac.compare_digest(given.encode(), f"Bearer {token}".encode())

        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            try:
                if length > max_bytes:
                    self.close_connection = True
                    raise HttpError(413, f"图片超过 {max_bytes // (1 << 20)}MB")
                body = self.rfile.read(length) if length else b""
                if not self._authorized():
                    raise HttpError(401, "令牌不对：客户端的 SC_FACE_SERVICE_TOKEN 要和服务端一致")
                url = urlparse(self.path)
                if method == "GET" and url.path == "/v1/health":
                    self._send(200, service.health())
                elif method == "POST" and url.path == "/v1/faces":
                    self._send(200, service.faces(parse_qs(url.query), body))
                else:
                    raise HttpError(404, f"没有这个接口：{method} {url.path}")
            except HttpError as exc:
                if exc.status >= 500 or exc.status == 401:
                    _say(f"{exc.status} {self.client_address[0]} {self.path}：{exc}")
                self._send(exc.status, {"error": str(exc)})
            except Exception as exc:  # 模型推理出错：报给客户端，服务继续跑
                _say(f"500 {self.path}：{type(exc).__name__}: {exc}")
                self._send(500, {"error": f"{type(exc).__name__}: {exc}"})

        def do_GET(self) -> None:  # noqa: N802
            self._handle("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._handle("POST")

    return Handler


def serve(host: str, port: int, token: str | None, threads: int, device: str, preload: list[str], max_mb: int) -> int:
    token = token or os.environ.get("SC_FACE_SERVICE_TOKEN") or None
    if not token and not is_loopback(host):
        _say(
            f"监听 {host} 时必须设令牌：--token 或环境变量 SC_FACE_SERVICE_TOKEN。"
            '生成一个：python -c "import secrets; print(secrets.token_urlsafe(24))"'
        )
        return 2
    try:
        resolve_device(device)
    except RuntimeError as exc:
        _say(str(exc))
        return 2
    service = FaceService(threads, device)
    for kind in preload:
        service.engine(kind)
    server = ThreadingHTTPServer((host, port), make_handler(service, token, max_mb << 20))
    server.daemon_threads = True
    actual = server.server_address[1]
    kinds = service.health()["kinds"]
    ready = "、".join(k for k, ok in kinds.items() if ok) or "无（先下载模型）"
    _say(
        f"人脸服务已启动：http://{host}:{actual}　可用：{ready}　设备：{service.actual_device()}　"
        f"令牌：{'已设置' if token else '未设置（仅本机）'}"
    )
    emit("ready", url=f"http://{host}:{actual}", port=actual)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        _say("已停止")
    finally:
        server.server_close()
    return 0
