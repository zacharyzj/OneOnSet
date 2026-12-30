"""Private image generation using the C API of the pinned 400a530 CUDA build."""
import atexit
import ctypes as c
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent.parent
LOCAL = ROOT / ".local"
RUNTIME = LOCAL / "acceleration" / "sd-400a530"
MODELS = LOCAL / "ComfyUI_windows_portable/ComfyUI/models"
JOBS = LOCAL / "jobs"
PRESETS = {
    "klein": ("flux-2-klein-4b-fp8.safetensors", "flux2-vae.safetensors"),
    "zimage": ("z_image_turbo_int8_convrot.safetensors", "ae.safetensors"),
}


def api():
    if RUNTIME.resolve() != RUNTIME:
        raise RuntimeError("Invalid runtime directory")
    # The parent verifies every DLL and disallows extra plugins before each job.
    os.environ["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")
    global _dll
    _dll = os.add_dll_directory(str(RUNTIME))
    lib = c.CDLL(str(RUNTIME / "stable-diffusion.dll"))
    ptr, text, number, size = c.c_void_p, c.c_char_p, c.c_int64, c.c_size_t

    def func(name, result, *args):
        call = getattr(lib, "sd_" + name)
        call.argtypes, call.restype = args, result

    func("get_last_error", text)
    func("ctx_opt_create", ptr)
    func("img_gen_opt_create", ptr)
    func("opt_free", None, ptr)
    for name, value in [("string", text), ("int", number), ("float", c.c_double), ("bool", c.c_bool)]:
        func("opt_set_" + name, c.c_int, ptr, text, value)
    func("opt_set_tensors", c.c_int, ptr, text, c.POINTER(ptr), size)
    func("ctx_create", c.c_int, ptr, c.POINTER(ptr))
    func("ctx_free", None, ptr)
    func("generate_image", c.c_int, ptr, ptr, c.POINTER(ptr))
    func("result_get_image_count", size, ptr)
    func("result_get_image", ptr, ptr, size)
    func("result_free", None, ptr)
    func("tensor_create", ptr, c.c_int32, size, c.POINTER(number), ptr, size)
    func("tensor_free", None, ptr)
    func("tensor_type", c.c_int32, ptr)
    func("tensor_rank", size, ptr)
    func("tensor_dim", number, ptr, size)
    func("tensor_byte_size", size, ptr)
    func("tensor_data", ptr, ptr)
    return lib


class Generator:
    def __init__(self, model, vram, ram):
        if (model not in PRESETS or type(vram) not in (int, float) or type(ram) is not int
                or not 5 <= vram <= 13 or not 6 <= ram <= 28):
            raise ValueError("Invalid profile")
        self.settings = (model, vram, ram)
        self.model = model
        diffusion, vae = PRESETS[model]
        self.ctx = c.c_void_p()
        self.lib = api()
        settings = {
            "backend": "cuda0", "n_threads": 6, "rng_type": "cpu",
            "max_vram": str(vram), "max_ram": str(ram), "enable_mmap": True,
            "disable_prefetch": True, "attn_type": "flash", "run_once": False,
            "conditioning_cache_size": 0,
            "diffusion_model_path": str(MODELS / "diffusion_models" / diffusion),
            "llm_path": str(MODELS / "text_encoders/qwen_3_4b.safetensors"),
            "vae_path": str(MODELS / "vae" / vae),
        }
        with self.options(self.lib.sd_ctx_opt_create, settings) as setup:
            self.check(self.lib.sd_ctx_create(setup, c.byref(self.ctx)))

    def check(self, code):
        if code != 0:
            raise RuntimeError(self.lib.sd_get_last_error() or b"Generation failed")

    @contextmanager
    def options(self, create, values):
        obj = create()
        if not obj:
            raise MemoryError()
        try:
            for k, value in values.items():
                kind = {bool: "bool", int: "int", float: "float", str: "string"}[type(value)]
                param = value.encode("utf-8") if kind == "string" else value
                self.check(getattr(self.lib, "sd_opt_set_"+kind)(obj, k.encode("ascii"), param))
            yield obj
        finally:
            self.lib.sd_opt_free(obj)

    def references(self, opts, files):
        from PIL import Image
        data = []
        try:
            for path in files:
                if path.resolve() != path or not path.is_file():
                    raise ValueError("Invalid reference")
                with Image.open(path, formats=("PNG",)) as img:
                    if img.mode != "RGB" or max(img.size) > 4096 or img.width*img.height > 1_200_000:
                        raise ValueError("Invalid reference")
                    shape = (c.c_int64 * 3)(3, img.width, img.height)
                    content = img.tobytes()
                    tensor = self.lib.sd_tensor_create(1, 3, shape, content, len(content))
                    if not tensor:
                        raise MemoryError()
                    data.append(tensor)
            tensors = (c.c_void_p * len(data))(*data)
            self.check(self.lib.sd_opt_set_tensors(opts, b"ref_images", tensors, len(data)))
        finally:
            for t in data:
                self.lib.sd_tensor_free(t)

    def run(self, folder, seed, w, h, refs):
        from PIL import Image
        if (folder.parent != JOBS or folder.resolve() != folder or
                not re.fullmatch("sdcpp-[a-zA-Z0-9_-]{1,80}", folder.name)):
            raise ValueError("Invalid job")
        klein = self.model == "klein"
        if (any(type(n) is not int for n in (seed,w,h,refs)) or not 0 <= seed < 2**53
                or not 0 <= refs <= (2 if klein else 0) or not 64 <= min(w,h) <= max(w,h) <= 1920
                or w*h > 1_048_576 or w % 16 or h % 16):
            raise ValueError("Invalid image parameters")
        text = folder / "prompt.txt"
        if text.resolve() != text or not 0 < text.stat().st_size <= 1024**2:
            raise ValueError("Invalid prompt")
        prompt = text.read_text(encoding="utf-8")
        if "\x00" in prompt or re.search(r"<\s*lora\s*:", prompt, re.I):
            raise ValueError("Invalid prompt")
        spec = {"prompt": prompt, "height":h,"width":w,"seed":seed,
                "sample.steps":4 if klein else 8, "sample.guidance.txt_cfg":1.,
                "sample.method":"euler" if klein else "res_multistep",
                "sample.scheduler":"flux2" if klein else "simple"}
        if not klein:
            spec["sample.flow_shift"] = 3.
        result = c.c_void_p()
        try:
            with self.options(self.lib.sd_img_gen_opt_create, spec) as opts:
                if refs:
                    self.references(opts, [folder / f"input{i}.png" for i in range(refs)])
                self.check(self.lib.sd_generate_image(self.ctx, opts, c.byref(result)))
            if not result or self.lib.sd_result_get_image_count(result) != 1:
                raise ValueError("Invalid output count")
            tensor = self.lib.sd_result_get_image(result, 0)
            if (not tensor or self.lib.sd_tensor_type(tensor) != 1 or self.lib.sd_tensor_rank(tensor)!=3
                    or [self.lib.sd_tensor_dim(tensor, i) for i in range(3)] != [3,w,h]
                    or self.lib.sd_tensor_byte_size(tensor) != 3*w*h):
                raise ValueError("Invalid output shape")
            addr = self.lib.sd_tensor_data(tensor)
            if not addr:
                raise ValueError("Invalid output")
            image = Image.frombytes("RGB", (w,h), c.string_at(addr, 3*w*h))
            if not image.getbbox():
                raise ValueError("Empty image")
            with (folder / "output.png").open("xb") as f:
                image.save(f, format="PNG", compress_level=3)
        finally:
            if result:
                self.lib.sd_result_free(result)

    def close(self):
        if self.ctx:
            self.lib.sd_ctx_free(self.ctx)
            self.ctx = None


_generator = None


def generate(key, raw):
    """Own one exact model/profile per process. All per-shot buffers are freed in run()."""
    global _generator
    data = json.loads(raw)
    if (not isinstance(data, dict) or set(data) != {"job", "seed", "w", "h", "refs", "vram", "ram"}
            or not isinstance(data["job"], str)
            or not re.fullmatch("sdcpp-[a-zA-Z0-9_-]{1,80}", data["job"])):
        raise ValueError("Invalid job")
    settings = key, data["vram"], data["ram"]
    if _generator is None:
        _generator = Generator(*settings)
        atexit.register(_generator.close)
    if settings != _generator.settings:
        raise ValueError("Profile changed")
    _generator.run(JOBS / data["job"], data["seed"], data["w"], data["h"], data["refs"])
