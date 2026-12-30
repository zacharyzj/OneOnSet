"""Offline builder. Exports only the two verified weights from setup-postprocess."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time

from trt_post import CACHE, KINDS, Engine, identity, libraries, rife_grid


def networks(kind, torch):
    from postprocess import MODELS, WEIGHTS, verified
    path = MODELS / WEIGHTS[kind][0]
    if not verified(path, kind):
        raise RuntimeError("请先运行 npm run local:postprocess 安装并校验后期权重。")
    if kind == "upscale":
        from spandrel import ModelLoader
        desc = ModelLoader().load_from_state_dict(torch.load(path, map_location="cpu", weights_only=True))
        if desc.scale != 2 or desc.model.shuffle_factor != 2:
            raise RuntimeError("预期 Real-ESRGAN x2 模型。")
        # All accepted input/tile sizes are even. Unshuffle on the same CUDA
        # stream before binding, avoiding shape-dependent ONNX padding.
        return desc.model.model.eval().half(), {"pixels": 12}

    from safetensors.torch import load_file
    from comfy_extras.frame_interpolation_models.ifnet import IFNet, detect_rife_config

    class DynamicRife(IFNet):
        """Provide the grid at runtime instead of baking the trace resolution into IFNet."""

        def _build_warp_grids(self, *args):
            pass

        def warp(self, image, flow):
            # IFNet divides each FP16 channel by a scalar before summing in FP32.
            offset = (flow.float() / self.divisor).to(flow.dtype).float()
            coords = (self.grid + offset).permute(0, 2, 3, 1)
            return torch.nn.functional.grid_sample(image.float(), coords, mode="bilinear",
                                                   padding_mode="border", align_corners=True).to(image.dtype)

        def forward(self, left, right, grid, divisor):
            self.grid, self.divisor = grid, divisor
            return super().forward(left, right, timestep=torch.full_like(left[:, :1], 0.5))

    state = load_file(str(path), device="cpu")
    head, channels = detect_rife_config(state)
    model = DynamicRife(head, channels, operations=torch.nn)
    model.load_state_dict(state, strict=True)
    return model.eval().half(), {"left": 3, "right": 3, "grid": 2, "divisor": 2}


def example(torch, kind, height, width, device):
    def sample(channels):
        return torch.rand(1, channels, height, width, device=device, dtype=torch.float16)

    if kind == "upscale":
        return {"pixels": sample(12)}
    return {"left": sample(3), "right": sample(3), **rife_grid(torch, height, width, device)}


def export(kind, target, torch):
    model, channels = networks(kind, torch)
    # No graph breaks, compilation caches or dynamo data are installed into ComfyUI.
    axes = {name: {2: "height", 3: "width"} for name in channels if name != "divisor"}
    axes["frame"] = {2: "out_h", 3: "out_w"}
    h,w=(20,24) if kind=='upscale' else (64,64)
    args = tuple(example(torch, kind, h,w, "cpu").values())

    def lerp(g, a, b, weight):
        return g.op("Add", a, g.op("Mul", weight, g.op("Sub", b, a)))

    def residual(g, x, y, z, factor):
        # The legacy exporter promotes the default scalar in addcmul to
        # FP32, leaving a mismatched half-precision ConvTranspose kernel.
        # IFNet's residual blocks always use the unit multiplier.
        from torch.onnx.symbolic_helper import _get_const
        if _get_const(factor, "f", "value") != 1:
            raise ValueError("Unexpected RIFE residual scale")
        return g.op("Add", x, g.op("Mul", y, z))

    torch.onnx.register_custom_op_symbolic("aten::lerp", lerp, 17)
    torch.onnx.register_custom_op_symbolic("aten::addcmul", residual, 17)
    with torch.inference_mode():
        torch.onnx.export(model, args, target, input_names=list(channels), output_names=["frame"],
                          opset_version=17, dynamic_axes=axes, dynamo=False, external_data=False)
    import onnx
    onnx.checker.check_model(str(target), full_check=True)
    return model, channels


def compile_plan(trt, path, kind, channels):
    logger = trt.Logger(trt.Logger.WARNING)
    builder = trt.Builder(logger)
    # Keep RIFE resampling and grid arithmetic in FP32. Convolutions and
    # image tensors in the exported graph are explicitly FP16.
    net = builder.create_network(1 << int(trt.NetworkDefinitionCreationFlag.STRONGLY_TYPED))
    parser = trt.OnnxParser(net, logger)
    if not parser.parse(path.read_bytes()):
        raise RuntimeError("\n".join(str(parser.get_error(i)) for i in range(parser.num_errors)))
    config = builder.create_builder_config()
    config.set_memory_pool_limit(trt.MemoryPoolType.WORKSPACE, 1024**3)
    config.builder_optimization_level = 3
    profile = builder.create_optimization_profile()
    sizes = ((17, 17), (240, 256), (256, 256)) if kind == "upscale" else (
        (64, 64), (512, 896), (1920, 1920))
    for name, n in channels.items():
        if name != "divisor":
            profile.set_shape(name, *((1, n, h, w) for h, w in sizes))
    config.add_optimization_profile(profile)
    plan = builder.build_serialized_network(net, config)
    if plan is None:
        raise RuntimeError("TensorRT 无法构建此网络。")
    return bytes(plan)


def build(kind):
    if kind not in KINDS:
        raise ValueError("Invalid effect")
    torch, trt = libraries()
    if not torch.cuda.is_available():
        raise RuntimeError("请检查 NVIDIA CUDA 环境。")
    torch.set_num_threads(4)
    torch.manual_seed(71)
    start = time.perf_counter()
    CACHE.mkdir(parents=True, exist_ok=True)
    if CACHE.resolve() != CACHE:
        raise RuntimeError("请使用本机引擎目录。")
    with tempfile.TemporaryDirectory(dir=CACHE) as temp:
        work = Path(temp)
        onnx = work / "network.onnx"
        model, channels = export(kind, onnx, torch)
        print(kind, "ONNX", onnx.stat().st_size, "bytes", round(time.perf_counter()-start, 2), "s", flush=True)
        data = compile_plan(trt, onnx, kind, channels)
        checked = {}
        with torch.inference_mode():
            runner = Engine(kind, data)
            model.cuda()
            for h, w in ([(17, 32), (128, 64), (240, 256)] if kind == "upscale" else
                         [(64, 64), (192, 128), (512, 896)]):
                inputs = example(torch, kind, h, w, "cuda")
                probes = {"pixels": inputs}
                if kind == "interpolate":
                    # Motion estimation is ill-posed for independent noise fields.
                    # Exercise both static and translated, changing content on
                    # all grids. Hard cuts take the native path in trt_post.
                    a = inputs["left"]
                    texture = torch.nn.functional.avg_pool2d(a, 5, 1, 2)
                    shifted = texture.roll((2, -3), (-2, -1)) * .95 + inputs["right"] * .05
                    probes = {"static": dict(inputs, right=a),
                              "motion": dict(inputs, left=texture, right=shifted)}
                for tag, pair in probes.items():
                    expected = model(*pair.values())
                    predicted = runner(**pair)
                    error = float((predicted.float() - expected.float()).abs().mean().item())
                    if (tuple(expected.shape) != tuple(predicted.shape) or not 0 <= error < 0.012
                            or not torch.isfinite(predicted).all()):
                        raise RuntimeError(f"引擎输出校验未通过 {tag} {h}×{w}，平均误差 {error}。")
                    checked[f"{tag}-{h}x{w}"] = error
        meta = dict(identity(torch, kind), bytes=len(data), sha256=hashlib.sha256(data).hexdigest(),
                    checked=checked, buildSeconds=round(time.perf_counter()-start, 3))
        engine = work / "engine.plan"
        engine.write_bytes(data)
        manifest = work / "manifest.json"
        manifest.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(engine, CACHE / (kind + ".plan"))
        os.replace(manifest, CACHE / (kind + ".json"))
        print(json.dumps(meta, ensure_ascii=False), flush=True)
