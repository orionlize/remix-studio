"""人脸：检测 + 特征。真人用 YuNet + SFace，动画用 deepghs 的 YOLO 动画人脸检测 + CCIP 角色特征。

只输出每帧的检测框、分数、清晰度、特征向量和裁图；聚类在主程序里做。
分数或清晰度不够的检测在算特征之前就丢掉（模糊、背景小人、误检），既省时间也少噪声。
FaceEngine 是本地命令（faces）和人脸服务（serve）共用的部分。
动画模型可以用 CUDA（onnxruntime-gpu）或 macOS 上的 CoreML（神经网络引擎 / GPU），见 providers()。
"""

from __future__ import annotations

import os
from pathlib import Path

import cv2
import numpy as np

from . import models
from .progress import log, progress

CROP_SIZE = 160

Detection = tuple[tuple[int, int, int, int], float]


def _normalize(vec: np.ndarray) -> list[float]:
    vec = vec.astype(np.float32).ravel()
    vec /= max(float(np.linalg.norm(vec)), 1e-9)
    return [round(float(x), 5) for x in vec]


def _expand(box: tuple[int, int, int, int], w: int, h: int, sx: float, up: float, down: float) -> tuple[int, int, int, int]:
    """以人脸框为基准扩展：左右各 sx 倍宽，向上 up 倍高，向下 down 倍高。"""
    x, y, bw, bh = box
    x0 = max(0, int(x - bw * sx))
    x1 = min(w, int(x + bw * (1 + sx)))
    y0 = max(0, int(y - bh * up))
    y1 = min(h, int(y + bh * (1 + down)))
    return x0, y0, x1, y1


def _head(img: np.ndarray, box: tuple[int, int, int, int]) -> np.ndarray:
    """带头发的头部区域：动画角色靠发型发色认人，只框脸不够。"""
    h, w = img.shape[:2]
    x0, y0, x1, y1 = _expand(box, w, h, 0.25, 0.3, 0.2)
    return img[y0:y1, x0:x1]


def sharpness(img: np.ndarray, box: tuple[int, int, int, int]) -> float:
    """人脸区域缩到 96×96 后拉普拉斯算子的方差。实测模糊脸 < 150，清晰的动画脸上千。"""
    x, y, bw, bh = box
    face = img[max(0, y) : y + bh, max(0, x) : x + bw]
    if face.size == 0:
        return 0.0
    gray = cv2.cvtColor(cv2.resize(face, (96, 96), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def _save_crop(img: np.ndarray, box: tuple[int, int, int, int], path: Path) -> str:
    """人脸小图（校对用）。半身参考图由主程序只给代表帧裁，避免每个检测都存一张大图。"""
    face = cv2.resize(_head(img, box), (CROP_SIZE, CROP_SIZE), interpolation=cv2.INTER_AREA)
    cv2.imwrite(str(path), face, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return str(path)


class LiveActionFaces:
    model = "yunet+sface"
    device = "cpu"  # OpenCV DNN，CPU 上已经够快

    def __init__(self) -> None:
        self.detector = cv2.FaceDetectorYN.create(models.path("face_detect"), "", (320, 320), 0.8, 0.3, 50)
        self.recognizer = cv2.FaceRecognizerSF.create(models.path("face_embed"), "")
        self._faces: dict[tuple[int, int, int, int], np.ndarray] = {}

    def detect(self, img: np.ndarray) -> list[Detection]:
        h, w = img.shape[:2]
        self.detector.setInputSize((w, h))
        _, faces = self.detector.detect(img)
        out = []
        self._faces = {}
        for face in faces if faces is not None else []:
            box = (max(0, int(face[0])), max(0, int(face[1])), int(face[2]), int(face[3]))
            self._faces[box] = face
            out.append((box, float(face[-1])))
        return out

    def embed(self, items: list[tuple[np.ndarray, tuple[int, int, int, int]]]) -> list[list[float]]:
        # SFace 要用检测时的五点关键点对齐，所以只能嵌入刚检测过的那一帧
        return [_normalize(self.recognizer.feature(self.recognizer.alignCrop(img, self._faces[box]))) for img, box in items]


DEVICES = ("auto", "cpu", "cuda", "coreml", "coreml-ane", "coreml-gpu")
# CoreML 的计算单元。ALL：由 CoreML 在神经网络引擎（ANE）、GPU、CPU 之间自己分配
COREML_UNITS = {"coreml": "ALL", "coreml-ane": "CPUAndNeuralEngine", "coreml-gpu": "CPUAndGPU"}


def default_device() -> str:
    return os.environ.get("SC_FACE_DEVICE") or "auto"


def providers(device: str = "auto") -> list:
    """onnxruntime 的执行后端。

    - auto：有 CUDA 用 CUDA（装的是 onnxruntime-gpu），macOS 上用 CoreML（神经网络引擎、GPU、CPU 由 CoreML 分配），
      否则 CPU。CoreML 在个别机器上可能反而慢，用 bench 比一下，慢就指定 cpu。
    - coreml / coreml-ane / coreml-gpu：macOS 上经 CoreML 用神经网络引擎或 GPU，CoreML 不支持的算子回落到 CPU。
    """
    import onnxruntime as ort

    if device not in DEVICES:
        raise RuntimeError(f"不认识的设备 {device}，可选：{' / '.join(DEVICES)}")
    available = ort.get_available_providers()
    if device == "cpu":
        return ["CPUExecutionProvider"]
    if device == "auto" and "CUDAExecutionProvider" not in available and "CoreMLExecutionProvider" in available:
        device = "coreml"
    if device in COREML_UNITS:
        if "CoreMLExecutionProvider" not in available:
            raise RuntimeError(
                "没有 CoreML 后端：只有 macOS 上的 onnxruntime 带 CoreML。"
                "Linux（包括装在 Mac 上的 Asahi Linux）用不了 Apple 的神经网络引擎"
            )
        # 转换好的 CoreML 模型缓存起来，第二次启动不用再编译。缓存按模型路径区分，
        # onnxruntime 不检查模型是否换过，所以目录名带上 onnxruntime 的版本
        cache = models.models_dir() / "coreml-cache" / f"ort-{ort.__version__}"
        cache.mkdir(parents=True, exist_ok=True)
        options = {
            "ModelFormat": "MLProgram",
            "MLComputeUnits": COREML_UNITS[device],
            "RequireStaticInputShapes": "1",  # 神经网络引擎只跑固定形状，输入尺寸在建会话时固定
            "ModelCacheDirectory": str(cache),
        }
        return [("CoreMLExecutionProvider", options), "CPUExecutionProvider"]
    if device == "cuda" and "CUDAExecutionProvider" not in available:
        raise RuntimeError("没有 CUDA 后端：卸载 onnxruntime 后安装 onnxruntime-gpu，并确认 CUDA / cuDNN 版本匹配")
    if "CUDAExecutionProvider" in available:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def _provider_name(entry: str | tuple[str, dict]) -> str:
    return entry if isinstance(entry, str) else entry[0]


def resolve_device(device: str) -> str:
    """动画模型实际会用的设备：cuda、coreml…（原样返回）或 cpu。设备不可用时抛 RuntimeError。"""
    first = _provider_name(providers(device)[0])
    return {"CUDAExecutionProvider": "cuda", "CoreMLExecutionProvider": _coreml_name(device)}.get(first, "cpu")


def _coreml_name(device: str) -> str:
    return device if device in COREML_UNITS else "coreml"


class AnimationFaces:
    """deepghs/anime_face_detection（YOLOv8）+ deepghs/ccip_onnx（CCIP 角色特征，官方判同一角色的阈值是余弦 0.643，聚类默认用 0.72）。"""

    model = "anime-face-yolo-v1.4s+ccip-caformer-24"
    DETECT_SIZE = 640
    CONF = 0.25  # 先放宽，分数过滤交给调用方的 min_score
    IOU = 0.7
    EMBED_SIZE = 384
    BATCH = 8
    MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)[:, None, None]
    STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)[:, None, None]

    def __init__(self, threads: int, device: str = "auto", static: bool | None = None) -> None:
        import onnxruntime as ort

        use = providers(device)
        coreml = _provider_name(use[0]) == "CoreMLExecutionProvider"
        # CoreML（尤其神经网络引擎）要固定形状：检测固定 1×3×640×640，特征固定一次一张。
        # 两个模型导出时的动态维度名是 batch / height / width
        self.static = coreml if static is None else static

        def session(name: str, dims: dict[str, int]) -> ort.InferenceSession:
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = threads
            for dim, value in dims.items() if self.static else ():
                opts.add_free_dimension_override_by_name(dim, value)
            return ort.InferenceSession(models.path(name), opts, providers=use)

        size = self.DETECT_SIZE
        self.detector = session("anime_detect", {"batch": 1, "height": size, "width": size})
        self.embedder = session("anime_embed", {"batch": 1})
        self.batch = 1 if self.static else self.BATCH
        first = self.embedder.get_providers()[0]
        self.device = {"CUDAExecutionProvider": "cuda", "CoreMLExecutionProvider": _coreml_name(device)}.get(first, "cpu")
        self.det_input = self.detector.get_inputs()[0].name
        self.emb_input = self.embedder.get_inputs()[0].name

    def detect(self, img: np.ndarray) -> list[Detection]:
        # 和 imgutils 的推理一致：拉伸到 640×640、RGB、/255；输出 (1, 5, anchors)：cx, cy, w, h, score
        h, w = img.shape[:2]
        size = self.DETECT_SIZE
        rgb = cv2.cvtColor(cv2.resize(img, (size, size), interpolation=cv2.INTER_LINEAR), cv2.COLOR_BGR2RGB)
        x = (rgb.astype(np.float32) / 255.0).transpose(2, 0, 1)[None]
        out = self.detector.run(None, {self.det_input: x})[0][0]
        out = out[:, out[4] > self.CONF].T
        if len(out) == 0:
            return []
        cx, cy, bw, bh, score = out.T
        boxes = np.stack([cx - bw / 2, cy - bh / 2, bw, bh], axis=1)
        keep = cv2.dnn.NMSBoxes(boxes.tolist(), score.tolist(), self.CONF, self.IOU)
        sx, sy = w / size, h / size
        result = []
        for i in np.array(keep).ravel():
            x0, y0, bw_, bh_ = boxes[i]
            box = (max(0, int(x0 * sx)), max(0, int(y0 * sy)), int(bw_ * sx), int(bh_ * sy))
            result.append((box, float(score[i])))
        return result

    def embed(self, items: list[tuple[np.ndarray, tuple[int, int, int, int]]]) -> list[list[float]]:
        out: list[list[float]] = []
        for i in range(0, len(items), self.batch):
            batch = []
            for img, box in items[i : i + self.batch]:
                head = cv2.resize(_head(img, box), (self.EMBED_SIZE, self.EMBED_SIZE), interpolation=cv2.INTER_LINEAR)
                rgb = cv2.cvtColor(head, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
                batch.append((rgb.transpose(2, 0, 1) - self.MEAN) / self.STD)
            feats = self.embedder.run(None, {self.emb_input: np.stack(batch).astype(np.float32)})[0]
            out.extend(_normalize(f) for f in feats)
        return out


class FaceEngine:
    """按原作类型加载模型，逐帧检测 → 过滤 → 特征。"""

    def __init__(self, kind: str, threads: int = 4, device: str = "auto") -> None:
        cv2.setNumThreads(threads)
        self.kind = kind
        self.model = AnimationFaces(threads, device) if kind == "animation" else LiveActionFaces()

    @property
    def name(self) -> str:
        return self.model.model

    @property
    def device(self) -> str:
        return self.model.device

    def process(
        self, img: np.ndarray, min_size: int = 40, min_score: float = 0, min_sharpness: float = 0
    ) -> tuple[list[dict], int]:
        """一帧的检测结果（框、分数、清晰度、特征）和被丢掉的检测数。"""
        kept = []
        dropped = 0
        for box, score in self.model.detect(img):
            sharp = sharpness(img, box)
            if min(box[2], box[3]) < min_size or score < min_score or sharp < min_sharpness:
                dropped += 1
                continue
            kept.append((box, score, sharp))
        vectors = self.model.embed([(img, box) for box, _, _ in kept])
        out = [
            {"box": list(box), "score": round(score, 3), "sharpness": round(sharp, 1), "embedding": vec}
            for (box, score, sharp), vec in zip(kept, vectors, strict=True)
        ]
        return out, dropped


def analyze(request: dict) -> dict:
    """请求：frames（[{id, path}]）、kind（live_action / animation）、crops_dir、min_size、min_score、
    min_sharpness、threads、device（默认取环境变量 SC_FACE_DEVICE，再默认 auto）。"""
    engine = FaceEngine(
        request.get("kind") or "live_action", int(request.get("threads") or 4), request.get("device") or default_device()
    )
    crops_dir = Path(request["crops_dir"])
    crops_dir.mkdir(parents=True, exist_ok=True)
    params = {
        "min_size": int(request.get("min_size") or 40),
        "min_score": float(request.get("min_score") or 0),
        "min_sharpness": float(request.get("min_sharpness") or 0),
    }
    frames = request["frames"]
    detections = []
    dropped = 0
    for i, frame in enumerate(frames):
        img = cv2.imread(frame["path"])
        if img is None:
            log(f"读不了帧 {frame['path']}，跳过")
            continue
        h, w = img.shape[:2]
        found, n = engine.process(img, **params)
        dropped += n
        for j, d in enumerate(found):
            crop = _save_crop(img, tuple(d["box"]), crops_dir / f"{frame['id']}-{j}.jpg")
            detections.append({"frame": frame["id"], **d, "size": [w, h], "crop": crop})
        progress("人脸检测", i + 1, len(frames))
    return {"detections": detections, "dropped": dropped, "model": engine.name}
