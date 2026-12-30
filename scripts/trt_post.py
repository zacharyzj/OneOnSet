"""Local TensorRT plans for the studio's pinned RIFE and Real-ESRGAN weights.

Only the installer builds plans. Rendering is offline and never accepts an
engine path, a downloaded plan or client-supplied model/precision flags.
"""
import hashlib
import json
import os
from pathlib import Path
import sys

SCRIPTS = Path(__file__).resolve().parent
HOME = SCRIPTS.parent / ".local" / "acceleration"
VERSION = "10.16.1.11"
RUNTIME = HOME / ("trt-" + VERSION)
CACHE = HOME / "plans"
FORMAT = 1
KINDS = ("interpolate", "upscale")
_dll_handles = []


def installed():
    try:
        return (RUNTIME.resolve() == RUNTIME
                and (RUNTIME / "oneonset.version").read_text().strip() == RUNTIME.name
                and (RUNTIME / "tensorrt_libs/nvinfer_10.dll").is_file()
                and (RUNTIME / "tensorrt_bindings/__init__.py").is_file())
    except OSError:
        return False


def plans():
    # Status probes never import CUDA or deserialize plans.
    if not installed() or CACHE.resolve() != CACHE:
        return []
    result = []
    for kind in KINDS:
        try:
            manifest = CACHE / (kind + ".json")
            if manifest.resolve() != manifest or not manifest.is_file() or manifest.stat().st_size > 4096:
                continue
            entry = json.loads(manifest.read_text(encoding="utf-8"))
            path = CACHE / (kind + ".plan")
            if (entry["version"] == VERSION and entry["format"] == FORMAT and entry["effect"] == kind
                    and path.resolve() == path and path.is_file()
                    and 0 < path.stat().st_size == entry["bytes"] < 512 * 1024**2):
                result.append(kind)
        except (OSError, ValueError, KeyError, TypeError):
            pass
    return result


def libraries():
    if not installed():
        raise RuntimeError("请先安装本机 TensorRT。")
    import torch
    if str(RUNTIME) not in sys.path:
        sys.path.insert(0, str(RUNTIME))
    if not _dll_handles:
        for folder in (Path(torch.__file__).parent / "lib", RUNTIME / "tensorrt_libs"):
            _dll_handles.append(os.add_dll_directory(str(folder)))
        os.environ["PATH"] = str(RUNTIME / "tensorrt_libs") + os.pathsep + os.environ.get("PATH", "")
    import tensorrt_bindings as trt
    if trt.__version__ != VERSION:
        raise RuntimeError("本机 TensorRT 版本不符。")
    return torch, trt


def identity(torch, kind):
    from postprocess import WEIGHTS
    device = torch.cuda.get_device_properties(0)
    return dict(version=VERSION, format=FORMAT, effect=kind, gpu=device.name,
                arch=[device.major, device.minor], torch=str(torch.__version__),
                cuda=str(torch.version.cuda), model=WEIGHTS[kind][2])


def read_plan(torch, kind):
    if kind not in plans():
        raise RuntimeError("请运行 npm run local:tensorrt 构建本机引擎。")
    m = CACHE / (kind + ".json")
    path = CACHE / (kind + ".plan")
    if m.resolve() != m or m.stat().st_size > 4096 or not 0 < path.stat().st_size < 512 * 1024**2:
        raise RuntimeError("本机引擎路径无效。")
    meta = json.loads(m.read_text(encoding="utf-8"))
    if any(meta.get(k) != v for k, v in identity(torch, kind).items()):
        raise RuntimeError("显卡或运行环境有变，请重新构建引擎。")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != meta.get("sha256"):
        raise RuntimeError("本机 TensorRT 引擎校验失败。")
    return data


class Engine:
    def __init__(self, kind, data=None):
        self.torch, trt = libraries()
        self.logger = trt.Logger(trt.Logger.ERROR)
        self.runtime = trt.Runtime(self.logger)
        self.network = self.runtime.deserialize_cuda_engine(data if data is not None else read_plan(self.torch, kind))
        if self.network is None:
            raise RuntimeError("模型引擎与当前显卡不兼容。")
        # Reserve activations for the actual frame, not the maximum of the
        # whole dynamic profile (which includes both landscape and portrait).
        self.context = self.network.create_execution_context(trt.ExecutionContextAllocationStrategy.USER_MANAGED)
        if self.context is None:
            raise RuntimeError("显存不足，无法初始化 TensorRT。")
        self.scratch = None
        self.shape = None
        self.dtypes = {}
        for i in range(self.network.num_io_tensors):
            name = self.network.get_tensor_name(i)
            self.dtypes[name] = {trt.float32: self.torch.float32, trt.float16: self.torch.float16}[
                self.network.get_tensor_dtype(name)]
        self.factor = 4 if kind == "upscale" else 1

    def __call__(self, **inputs):
        # TensorRT and all PyTorch ops run on the same stream. Keep each
        # contiguous allocation alive until execution is enqueued.
        if set(inputs) != self.dtypes.keys() - {"frame"}:
            raise ValueError("引擎输入不匹配。")
        ctx = self.context
        h, w = next(iter(inputs.values())).shape[2:]
        changed = (h, w) != self.shape
        for name, tensor in inputs.items():
            if not tensor.is_cuda or tensor.dtype != self.dtypes[name]:
                raise ValueError("TensorRT 输入格式不匹配。")
            inputs[name] = tensor.contiguous()
            if name != "divisor" and (tensor.shape[2:] != (h, w) or
                    (changed and not ctx.set_input_shape(name, tuple(tensor.shape)))):
                raise ValueError("输入不在编译尺寸范围内。")
            if not ctx.set_tensor_address(name, inputs[name].data_ptr()):
                raise RuntimeError("TensorRT 输入绑定失败。")
        shape = tuple(ctx.get_tensor_shape("frame"))
        if shape != (1, 3, h*self.factor, w*self.factor):
            raise ValueError("引擎输出尺寸不匹配。")
        if changed:
            size = ctx.update_device_memory_size_for_shapes()
            if size <= 0:
                raise RuntimeError("TensorRT 无法计算此画幅需要的显存。")
            if self.scratch is None or self.scratch.numel() < size:
                self.scratch = self.torch.empty(size, dtype=self.torch.uint8, device="cuda")
            ctx.set_device_memory(self.scratch.data_ptr(), self.scratch.numel())
            self.shape = (h, w)
        frame = self.torch.empty(shape, device="cuda", dtype=self.dtypes["frame"])
        if (not ctx.set_tensor_address("frame", frame.data_ptr())
                or not ctx.execute_async_v3(self.torch.cuda.current_stream().cuda_stream)):
            raise RuntimeError("TensorRT 推理失败。")
        return frame


def rife_grid(torch, h, w, device):
    y, x = torch.meshgrid(torch.linspace(-1, 1, h, device=device),
                          torch.linspace(-1, 1, w, device=device), indexing="ij")
    grid = torch.stack((x, y)).unsqueeze(0)
    divisor = torch.tensor([(w - 1) / 2, (h - 1) / 2], dtype=torch.float32, device=device).view(1, 2, 1, 1)
    return {"grid": grid, "divisor": divisor}


class TiledUpscaler:
    # Same 512-pixel tiles and 32-pixel feather as the native path. Compute
    # reusable masks on the GPU, without launching a kernel for every row.
    def __init__(self, torch, height, width):
        self.torch = torch
        self.engine = Engine("upscale")
        self.tiles = []
        self.denominator = torch.zeros((1, 1, height*2, width*2), device="cuda")

        def axis(n):
            ramp = torch.arange(1, n+1, dtype=torch.float32, device="cuda").div_(64).clamp_(max=1)
            return ramp * ramp.flip(0)

        def starts(n):
            return range(0, n-32, 480) if n > 512 else [0]

        masks = {}
        for y in starts(height):
            for x in starts(width):
                h, w = min(512, height-y), min(512, width-x)
                if (h, w) not in masks:
                    masks[h, w] = axis(2*h)[:, None] * axis(2*w)[None, :]
                feather = masks[h, w]
                crop = (..., slice(y, y+h), slice(x, x+w))
                out = (..., slice(y*2, (y+h)*2), slice(x*2, (x+w)*2))
                self.denominator[out].add_(feather)
                self.tiles.append((crop, out, feather))

    def __call__(self, frame):
        output = self.torch.zeros((1, 3, *self.denominator.shape[2:]), device="cuda")
        for crop, out, feather in self.tiles:
            pixels = self.torch.nn.functional.pixel_unshuffle(frame[crop].half(), 2)
            value = self.engine(pixels=pixels)
            output[out].addcmul_(value.float(), feather)
        return output.div_(self.denominator)


def has_obvious_cut(path):
    """Find likely edit boundaries before CUDA initialization or expensive upscaling."""
    import av
    # An intra frame can be coded without a keyframe flag inside a short GOP.
    # Packet size only shortlists timestamps. It never decides the backend.
    candidates = set()
    first = None
    with av.open(path) as check:
        for i, packet in enumerate(check.demux(video=0)):
            if i >= 4096:
                break
            if packet.pts is None or not packet.size:
                continue
            if first is None:
                first = packet.size
            elif packet.is_keyframe or packet.size >= first * .7:
                candidates.add(packet.pts)
    if not candidates:
        return False
    import numpy as np
    with av.open(path) as check:
        stream = check.streams.video[0]
        stream.codec_context.thread_count = 2
        previous = None
        for i, frame in enumerate(check.decode(stream)):
            if i >= 4096:
                break
            if (frame.width, frame.height) != (stream.width, stream.height) or max(frame.width, frame.height) > 1920:
                return True
            if previous is not None and frame.pts in candidates:
                if (frame.width, frame.height) != (previous.width, previous.height):
                    return True
                a = previous.to_ndarray(format="rgb24")[::4, ::4].astype("f")
                b = frame.to_ndarray(format="rgb24")[::4, ::4].astype("f")
                if np.abs(a - b).mean() > 255 * .201:
                    return True
                candidates.discard(frame.pts)
                if not candidates:
                    break
            previous = frame
    return False


def frames(source, enabled):
    """Decode once. Both models and intermediate tensors stay on the same CUDA stream."""
    import av
    if "interpolate" in enabled and has_obvious_cut(source.name):
        raise RuntimeError("检测到明显切换，改用原生补帧。")
    torch, _ = libraries()
    track = source.streams.video[0]
    w, h = track.width, track.height
    with torch.inference_mode():
        rife = Engine("interpolate") if "interpolate" in enabled else None
        scale = TiledUpscaler(torch, h, w) if "upscale" in enabled else None
        if rife:
            pad = (0, -w % 64, 0, -h % 64)
            grid = rife_grid(torch, h + pad[3], w + pad[1], "cuda")

        def pixel_data(image):
            if scale:
                image = scale(image)
            if not torch.isfinite(image).all():
                raise RuntimeError("TensorRT 输出异常。")
            return image.float().clamp_(0, 1).mul_(255).round_().byte()[0].permute(1, 2, 0).contiguous().cpu().numpy()

        def encode(data):
            return av.VideoFrame.from_ndarray(data, format="rgb24").reformat(
                format="yuv420p", dst_colorspace="ITU709")

        left = None
        for frame in source.decode(video=0):
            if (frame.width, frame.height) != (w, h):
                raise ValueError("视频分辨率有变化。")
            cpu = torch.from_numpy(frame.to_ndarray(format="rgb24"))
            anchor = cpu.to("cuda").permute(2, 0, 1).unsqueeze(0).float().div_(255)
            if rife:
                right = torch.nn.functional.pad(anchor.half(), pad, mode="reflect")
                if left is not None:
                    # For unrelated frames the optical flow is ambiguous and
                    # even small FP16 deviations can change it substantially.
                    if (left[:, :, :h:4, :w:4] - right[:, :, :h:4, :w:4]).abs().mean().item() > 0.2:
                        raise RuntimeError("镜头变化较大，改用原生补帧。")
                    mid = rife(left=left, right=right, **grid)[:, :, :h, :w]
                    yield encode(pixel_data(mid))
                left = right
            last = pixel_data(anchor)
            yield encode(last)
        if left is not None:
            # Preserve N/fps, including the final half interval and one-frame shots.
            yield encode(last)


if __name__ == "__main__":
    sys.path.insert(0, str(SCRIPTS))
    sys.modules.setdefault("trt_post", sys.modules[__name__])
    torch, trt = libraries()
    import onnx
    print("TensorRT", trt.__version__, "ONNX", onnx.__version__, "torch", torch.__version__, flush=True)
    if sys.argv[1] == "build":
        from trt_build import build
        for effect in sys.argv[2:] or KINDS:
            if effect not in KINDS:
                raise ValueError("Invalid effect")
            build(effect)
