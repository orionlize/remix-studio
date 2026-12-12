"""解析服务：把模型推理（人脸、声音、人声分离）放到另一台机器上跑，比如云服务器或有显卡的那台。

    python -m sc_analyzer serve --host 0.0.0.0 --port 8765    # 令牌用 --token 或环境变量 SC_ANALYZER_SERVICE_TOKEN
    在 Mac（macOS）上可以加 --device coreml 用神经网络引擎，先用 python -m sc_analyzer bench 比一下哪个快

接口（都要带 Authorization: Bearer <令牌>；只监听本机且没设令牌时可以不带）：
    GET  /v1/health
         → {"version", "device", "kinds": {"animation": 模型就绪?, …}, "loaded", "features",
            "audio": 声音模型就绪?, "audio_models": {…}, "audio_device", "jobs": {"queued", "running"}}

    人脸（逐帧、同步）：
    POST /v1/faces?kind=animation&min_size=40&min_score=0.5&min_sharpness=150
         请求体：一帧图片（JPEG / PNG 的原始字节）
         → {"size": [w, h], "detections": [{box, score, sharpness, embedding}], "dropped": n,
            "model", "device", "version"}

    文件（按内容的 sha256 存，同一份音频只传一次）：
    HEAD /v1/files/<sha256>      → 200 已有 / 404 没有
    PUT  /v1/files/<sha256>      请求体：文件字节；服务端校验 sha256 → {"id", "size"}
    GET  /v1/files/<sha256>      → 文件字节（人声分离的结果）

    任务（声音解析、人声分离要跑几分钟，异步）：
    POST /v1/jobs   {"command": "audio", "request": {"mix": <id>, "vocals": <id>|null, "segments", "language"}}
                    {"command": "separate", "request": {"items": [{"input": <id>}]}}
         → {"id"}
    GET  /v1/jobs/<id>?since=<已取走的日志条数>
         → {"status": queued|running|done|error, "progress": {stage, done, total}|null,
            "logs": [新日志], "log_count", "result"（done 时）, "error"（error 时）}
         人声分离的 result.items[i].output 是结果文件的 id，用 GET /v1/files 取回。

人脸只做推理，不落盘任何图片；音频文件和分离结果放在工作目录里，超过 --keep-hours 自动删除。
裁图、聚类、出报告都在调用方做。
没有 HTTPS：只在局域网、SSH 隧道或 Tailscale 这类私有网络里用；放在云服务器上时用 SSH 隧道，不要直接暴露到公网。
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
import uuid
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np

from . import __version__, models
from .faces import FaceEngine, resolve_device
from .progress import capture, emit

KINDS = ("animation", "live_action")
# 声音解析必需的模型；segmentation、tagger 缺了会降级（按停顿切句、认不出歌曲），separator 只有人声分离要
AUDIO_REQUIRED = ("vad", "asr", "speaker")
AUDIO_OPTIONAL = ("segmentation", "tagger", "separator")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
CHUNK = 1 << 20


def _say(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", file=sys.stderr, flush=True)


def is_loopback(host: str) -> bool:
    if host in ("localhost", ""):
        return host == "localhost"
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _ready(name: str) -> bool:
    return models.is_ready(models.MODELS[name])


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------------------
# 文件：按 sha256 存
# ---------------------------------------------------------------------------


class FileStore:
    def __init__(self, root: Path, keep_hours: float) -> None:
        self.root = root
        self.keep = keep_hours * 3600
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.last_sweep = 0.0

    def path(self, file_id: str) -> Path:
        if not SHA256.match(file_id):
            raise HttpError(400, f"文件 id 要是 64 位十六进制的 sha256：{file_id[:80]}")
        return self.root / file_id

    def has(self, file_id: str) -> bool:
        p = self.path(file_id)
        if p.exists():
            p.touch()  # 刚用过，清理时往后排
            return True
        return False

    def require(self, file_id: object, what: str) -> Path:
        if not isinstance(file_id, str) or not self.has(file_id):
            raise HttpError(400, f"{what} 的文件不在服务端（{str(file_id)[:16]}…）：先 PUT /v1/files 上传")
        return self.path(file_id)

    def receive(self, file_id: str, stream, length: int) -> int:
        """边收边算 sha256，对得上才存。"""
        dest = self.path(file_id)
        digest = hashlib.sha256()
        fd, tmp = tempfile.mkstemp(dir=self.root, prefix=".part-")
        try:
            with os.fdopen(fd, "wb") as out:
                left = length
                while left > 0:
                    chunk = stream.read(min(CHUNK, left))
                    if not chunk:
                        raise HttpError(400, f"上传中断：还差 {left} 字节")
                    digest.update(chunk)
                    out.write(chunk)
                    left -= len(chunk)
            if digest.hexdigest() != file_id:
                raise HttpError(400, "上传的内容和 sha256 对不上")
            os.replace(tmp, dest)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        self.sweep()
        return length

    def add(self, src: Path) -> str:
        """把服务端生成的文件（人声分离结果）收进来。"""
        digest = hashlib.sha256()
        with open(src, "rb") as f:
            while chunk := f.read(CHUNK):
                digest.update(chunk)
        file_id = digest.hexdigest()
        os.replace(src, self.root / file_id)
        return file_id

    def sweep(self) -> None:
        """删掉 keep_hours 没用过的文件；最多每 10 分钟扫一次。"""
        now = time.time()
        with self.lock:
            if now - self.last_sweep < 600:
                return
            self.last_sweep = now
        for p in self.root.iterdir():
            try:
                if now - p.stat().st_mtime > self.keep:
                    p.unlink()
            except OSError:
                pass


# ---------------------------------------------------------------------------
# 任务：声音解析、人声分离。一个工作线程串行跑，免得几个任务抢同一批 CPU / 显存
# ---------------------------------------------------------------------------


@dataclass
class Job:
    id: str
    command: str
    request: dict
    status: str = "queued"
    progress: dict | None = None
    logs: list[str] = field(default_factory=list)
    result: dict | None = None
    error: str | None = None
    finished: float | None = None


class JobRunner:
    KEEP_DONE = 3600  # 跑完的任务留一小时，客户端断线重连还能取到结果

    def __init__(self, store: FileStore, threads: int, work: Path) -> None:
        self.store = store
        self.threads = threads
        self.work = work
        self.work.mkdir(parents=True, exist_ok=True)
        self.jobs: dict[str, Job] = {}
        self.lock = threading.Lock()
        self.queue: queue.Queue[Job] = queue.Queue()
        self.running: str | None = None
        threading.Thread(target=self._loop, name="jobs", daemon=True).start()

    def submit(self, body: dict) -> Job:
        command = body.get("command")
        request = body.get("request")
        if command not in ("audio", "separate"):
            raise HttpError(400, "command 只能是 audio / separate")
        if not isinstance(request, dict):
            raise HttpError(400, "request 要是对象")
        missing = [n for n in (AUDIO_REQUIRED if command == "audio" else ("separator",)) if not _ready(n)]
        if missing:
            raise HttpError(503, f"服务端缺少模型 {', '.join(missing)}：在服务端运行 python -m sc_analyzer models --download audio")
        # 提交时就确认文件都在，免得排了半天队才报错
        if command == "audio":
            self.store.require(request.get("mix"), "mix")
            if request.get("vocals"):
                self.store.require(request["vocals"], "vocals")
        else:
            items = request.get("items")
            if not isinstance(items, list) or not items:
                raise HttpError(400, "items 要是非空数组")
            for i, item in enumerate(items):
                self.store.require((item or {}).get("input"), f"items[{i}]")
        job = Job(uuid.uuid4().hex, command, request)
        with self.lock:
            self._forget_old()
            self.jobs[job.id] = job
        self.queue.put(job)
        _say(f"收到任务 {command} {job.id[:8]}（排队 {self.queue.qsize()}）")
        return job

    def get(self, job_id: str, since: int) -> dict:
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                raise HttpError(404, "没有这个任务：可能服务端重启过，或任务结束超过一小时；重跑导入即可")
            out: dict = {
                "status": job.status,
                "progress": job.progress,
                "logs": job.logs[max(0, since) :],
                "log_count": len(job.logs),
            }
            if job.status == "done":
                out["result"] = job.result
            if job.status == "error":
                out["error"] = job.error
            return out

    def stats(self) -> dict:
        return {"queued": self.queue.qsize(), "running": self.running}

    def _forget_old(self) -> None:
        now = time.monotonic()
        for k in [k for k, j in self.jobs.items() if j.finished and now - j.finished > self.KEEP_DONE]:
            del self.jobs[k]

    def _loop(self) -> None:
        while True:
            job = self.queue.get()
            self.running = job.id
            with self.lock:
                job.status = "running"
            started = time.monotonic()

            def sink(msg: dict, job: Job = job) -> None:
                with self.lock:
                    if msg.get("type") == "progress":
                        job.progress = {k: msg.get(k) for k in ("stage", "done", "total")}
                    elif msg.get("type") == "log":
                        job.logs.append(str(msg.get("message", "")))

            try:
                with capture(sink):
                    result = self._run(job)
                result["elapsed_s"] = round(time.monotonic() - started, 2)
                result["version"] = __version__
                with self.lock:
                    job.result, job.status = result, "done"
                _say(f"任务 {job.command} {job.id[:8]} 完成，{time.monotonic() - started:.0f} 秒")
            except Exception as exc:  # 报给客户端，服务继续跑
                _say(f"任务 {job.command} {job.id[:8]} 失败：{type(exc).__name__}: {exc}\n{traceback.format_exc()[-1500:]}")
                with self.lock:
                    job.error, job.status = f"{type(exc).__name__}: {exc}", "error"
            finally:
                with self.lock:
                    job.finished = time.monotonic()
                self.running = None

    def _run(self, job: Job) -> dict:
        from . import audio  # sherpa-onnx 加载慢，用到时才导入

        req = job.request
        if job.command == "audio":
            local = {
                "mix": str(self.store.require(req.get("mix"), "mix")),
                "vocals": str(self.store.require(req["vocals"], "vocals")) if req.get("vocals") else None,
                "segments": req.get("segments"),
                "language": req.get("language"),
                "threads": self.threads,
            }
            return audio.analyze(local)
        tmp = Path(tempfile.mkdtemp(dir=self.work, prefix=f"{job.id[:8]}-"))
        try:
            items = [
                {"input": str(self.store.require(it.get("input"), f"items[{i}]")), "output": str(tmp / f"{i}.wav")}
                for i, it in enumerate(req["items"])
            ]
            results = audio.separate(items, self.threads)
            for r in results:
                r["output"] = self.store.add(Path(r["output"]))
            return {"items": results}
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------
# 人脸：同步，一帧一个请求
# ---------------------------------------------------------------------------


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
                missing = [n for n in models.GROUPS[kind] if not _ready(n)]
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


class Service:
    def __init__(self, faces: FaceService, store: FileStore, jobs: JobRunner, audio_device: str) -> None:
        self.faces = faces
        self.store = store
        self.jobs = jobs
        self.audio_device = audio_device

    def health(self) -> dict:
        return {
            "version": __version__,
            "device": self.faces.actual_device(),
            "features": ["faces", "audio", "separate"],
            "kinds": {k: all(_ready(n) for n in models.GROUPS[k]) for k in KINDS},
            "loaded": {k: {"model": e.name, "device": e.device} for k, e in self.faces.engines.items()},
            "audio": all(_ready(n) for n in AUDIO_REQUIRED),
            "audio_models": {n: _ready(n) for n in AUDIO_REQUIRED + AUDIO_OPTIONAL},
            "audio_device": self.audio_device,
            "jobs": self.jobs.stats(),
        }


def make_handler(service: Service, token: str | None, max_bytes: int, max_upload: int) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # 保持连接，逐帧请求不用反复握手
        server_version = "sc-analyzer-service"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass  # 默认每个请求一行，太吵；错误单独打印

        def _send(self, status: int, data: dict) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _send_file(self, path: Path) -> None:
            size = path.stat().st_size
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, CHUNK)

        def _authorized(self) -> bool:
            if not token:
                return True
            given = self.headers.get("Authorization", "")
            return hmac.compare_digest(given.encode(), f"Bearer {token}".encode())

        def _handle(self, method: str) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            url = urlparse(self.path)
            parts = url.path.strip("/").split("/")
            upload = method == "PUT" and len(parts) == 3 and parts[:2] == ["v1", "files"]
            try:
                if length > (max_upload if upload else max_bytes):
                    self.close_connection = True
                    limit = (max_upload if upload else max_bytes) >> 20
                    raise HttpError(413, f"请求体超过 {limit}MB")
                if not self._authorized():
                    self.close_connection = True  # 请求体没读，连接不能复用
                    raise HttpError(401, "令牌不对：客户端的 SC_ANALYZER_SERVICE_TOKEN 要和服务端一致")
                if upload:
                    size = service.store.receive(parts[2], self.rfile, length)
                    self._send(200, {"id": parts[2], "size": size})
                    return
                body = self.rfile.read(length) if length else b""
                if method == "GET" and url.path == "/v1/health":
                    self._send(200, service.health())
                elif method == "POST" and url.path == "/v1/faces":
                    self._send(200, service.faces.faces(parse_qs(url.query), body))
                elif method in ("GET", "HEAD") and len(parts) == 3 and parts[:2] == ["v1", "files"]:
                    if not service.store.has(parts[2]):
                        raise HttpError(404, "服务端没有这个文件（可能已过期清理）")
                    if method == "HEAD":
                        self._send(200, {"id": parts[2]})
                    else:
                        self._send_file(service.store.path(parts[2]))
                elif method == "POST" and url.path == "/v1/jobs":
                    try:
                        payload = json.loads(body or b"{}")
                    except ValueError as exc:
                        raise HttpError(400, "请求体不是 JSON") from exc
                    self._send(200, {"id": service.jobs.submit(payload).id})
                elif method == "GET" and len(parts) == 3 and parts[:2] == ["v1", "jobs"]:
                    try:
                        since = int(parse_qs(url.query).get("since", ["0"])[0])
                    except ValueError as exc:
                        raise HttpError(400, "since 不是整数") from exc
                    self._send(200, service.jobs.get(parts[2], since))
                else:
                    raise HttpError(404, f"没有这个接口：{method} {url.path}")
            except HttpError as exc:
                if exc.status >= 500 or exc.status == 401:
                    _say(f"{exc.status} {self.client_address[0]} {self.path}：{exc}")
                self._send(exc.status, {"error": str(exc)})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except Exception as exc:  # 模型推理出错：报给客户端，服务继续跑
                _say(f"500 {self.path}：{type(exc).__name__}: {exc}")
                self._send(500, {"error": f"{type(exc).__name__}: {exc}"})

        def do_GET(self) -> None:  # noqa: N802
            self._handle("GET")

        def do_HEAD(self) -> None:  # noqa: N802
            self._handle("HEAD")

        def do_POST(self) -> None:  # noqa: N802
            self._handle("POST")

        def do_PUT(self) -> None:  # noqa: N802
            self._handle("PUT")

    return Handler


def service_dir() -> Path:
    return Path(os.environ.get("SC_SERVICE_DIR") or Path.home() / ".cache" / "second-create" / "service")


def serve(
    host: str,
    port: int,
    token: str | None,
    threads: int,
    device: str,
    preload: list[str],
    max_mb: int,
    *,
    audio_device: str = "auto",
    max_upload_mb: int = 4096,
    keep_hours: float = 24,
    work_dir: str | None = None,
) -> int:
    token = token or os.environ.get("SC_ANALYZER_SERVICE_TOKEN") or os.environ.get("SC_FACE_SERVICE_TOKEN") or None
    if not token and not is_loopback(host):
        _say(
            f"监听 {host} 时必须设令牌：--token 或环境变量 SC_ANALYZER_SERVICE_TOKEN。"
            '生成一个：python -c "import secrets; print(secrets.token_urlsafe(24))"'
        )
        return 2
    from . import audio

    try:
        resolve_device(device)
        audio_device = audio.set_device(audio_device)
    except RuntimeError as exc:
        _say(str(exc))
        return 2
    root = Path(work_dir) if work_dir else service_dir()
    store = FileStore(root / "files", keep_hours)
    service = Service(FaceService(threads, device), store, JobRunner(store, threads, root / "work"), audio_device)
    for kind in preload:
        service.faces.engine(kind)
    server = ThreadingHTTPServer((host, port), make_handler(service, token, max_mb << 20, max_upload_mb << 20))
    server.daemon_threads = True
    actual = server.server_address[1]
    h = service.health()
    faces = "、".join(k for k, ok in h["kinds"].items() if ok) or "无"
    voice = "就绪" if h["audio"] else "缺模型"
    _say(
        f"解析服务已启动：http://{host}:{actual}　人脸：{faces}（{h['device']}）　声音：{voice}（{audio_device}）　"
        f"令牌：{'已设置' if token else '未设置（仅本机）'}　工作目录：{root}"
    )
    if h["device"] == "cpu" and audio_device == "cpu":
        _say(
            "人脸和声音都在 CPU 上跑：这台机器没有可用的 CUDA，也不是 macOS（只有 macOS 能用神经网络引擎）。"
            "有 NVIDIA 显卡时装 onnxruntime-gpu 和 CUDA 版 sherpa-onnx，见 docs/quickstart.md 4.8"
        )
    if not h["audio"] or not all(h["kinds"].values()):
        _say("缺的模型在服务端运行：python -m sc_analyzer models --download audio animation live_action")
    emit("ready", url=f"http://{host}:{actual}", port=actual)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        _say("已停止")
    finally:
        server.server_close()
    return 0
