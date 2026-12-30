"""One model per private stdin/stdout pipe. No network listener or command dispatch."""
from contextlib import redirect_stdout
from functools import cache
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import sys

TOOLS = {
    "qwen": "qwen-tts", "clone": "qwen-tts", "design": "qwen-tts",
    "instructed": "qwen-tts", "align": "qwen-tts", "kokoro": "kokoro",
    "muse": "musetalk", "latent": "musetalk", "music": "ace-music",
    "trt": "postprocess", "klein": "sdcpp_images", "zimage": "sdcpp_images",
}


def load(key):
    script = Path(__file__).resolve().with_name(TOOLS[key] + ".py")
    spec = spec_from_file_location("_local_" + key, script)
    tool = module_from_spec(spec)
    spec.loader.exec_module(tool)
    home = (tool.LOCAL / "ComfyUI_windows_portable/python_embeded" if key in ("klein", "zimage") else
            tool.COMFY.parent / "python_embeded" if key == "trt" else
            tool.ALIGN_VENV if key == "align" else
            tool.PY.parents[1] if key == "music" else tool.VENV)
    if not sys.flags.isolated or Path(sys.prefix).resolve() != home.resolve():
        raise RuntimeError("需要本机独立运行环境。")
    if key == "music":
        tool.configure()
    elif key == "muse":
        # Single-shot mode may evict Whisper before loading the larger UNet.
        tool.whisper_model = cache(tool.whisper_model)
    if key == "kokoro":
        ready, detail = tool.status(verify=True)
        if not ready:
            raise ValueError(detail)
    return tool


def execute(tool, key, raw):
    if key in ("klein", "zimage"):
        tool.generate(key, raw)
        return {}
    if key == "trt":
        args = tool.read_request(raw)
        if len(args) != 5 or args[-1] != "tensorrt" or "restoreFaces" in args[2]:
            raise tool.JobError("请检查本机后期引擎。")
        # The process keeps CUDA and the TensorRT runtime warm. Only the
        # current shot owns video data, bindings and dynamic workspaces.
        result = tool.enhance(*args)
        import torch
        torch.cuda.empty_cache()
        return result
    if key == "music":
        tool.run(raw)
        return {}
    if key == "kokoro":
        args = tool.request(raw)
        return {"seconds": tool.synthesize(tool.voice_model(), *args)}
    if key in ("muse", "latent"):
        if len(raw) > 16384:
            raise tool.JobError("口型请求过大。")
        paths = tool.job_paths(raw)
        req = json.loads(raw)
        timing = tool.timing_settings(req)
        segments = tool.segment_settings(req)
        if timing[0] != ("musetalk" if key == "muse" else "latentsync"):
            raise tool.JobError("请重新选择口型模型。")
        ready, detail = tool.status()
        if not ready:
            raise tool.JobError(detail)
        if key == "muse":
            tool.verify_muse()
        tool.render(*paths, timing=timing, segments=segments)
        return {}
    if key == "align":
        request = tool.read_alignment(raw)
        ready, detail = tool.status(align=True)
        if not ready:
            raise ValueError(detail)
        return {"words": tool.align_words(**request)}
    request = tool.read_request(raw)
    variant = ("clone" if "reference" in request else "design" if request.get("design")
               else "instructed" if request.get("instruct") else "qwen")
    if key != variant:
        raise ValueError("配音模型与任务不匹配。")
    ready, detail = tool.status(clone=key == "clone", instructed=key == "instructed", design=key == "design")
    if not ready:
        raise ValueError(detail)
    return {"seconds": tool.synthesize(**request)}


def answer(task, **fields):
    # Some native libraries also write to stdout. Frame our bounded reply on a fresh line.
    line = json.dumps(dict(id=task, **fields), ensure_ascii=False, allow_nan=False)
    sys.stdout.buffer.write(("\nONEONSET/1 " + line + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


def serve(key):
    tool = None
    previous = 0
    while True:
        line = sys.stdin.buffer.readline(65560)
        if not line:
            return 0
        head, _, raw = line.rstrip(b"\r\n").partition(b" ")
        if (not line.endswith(b"\n") or not re.fullmatch(rb"[0-9]{1,16}", head)
                or int(head) <= previous or len(raw) > 65536):
            return 1
        previous = int(head)
        try:
            if tool is None:
                tool = load(key)
            with redirect_stdout(sys.stderr):
                result = execute(tool, key, raw)
            answer(previous, ok=True, **result)
            del line, raw, result
        except Exception as exc:
            # A failed job can leave CUDA and model state unusable. End this process.
            if isinstance(exc, MemoryError) or re.search("out of memory|allocation failed|paging file", str(exc), re.I):
                detail = "显存或内存不足，请释放资源后重试。"
            elif tool and isinstance(exc, getattr(tool, "JobError", ())):
                detail = str(exc)[:300]
            else:
                detail = "本机组件处理失败，请检查模型安装和输入素材。"
            retry = key == "trt" and tool and isinstance(exc, tool.EngineError)
            answer(previous, ok=False, detail=detail, retryNative=bool(retry))
            return 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(serve(sys.argv[1]))
