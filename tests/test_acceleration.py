"""CPU checks of local acceleration gates. Never deserialize a plan here."""
import hashlib
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import postprocess
import resident_worker
import sdcpp_images
import trt_post


class LocalPlans(unittest.TestCase):
    def test_damaged_foreign_and_stale_plans(self):
        with TemporaryDirectory() as tmp, patch.object(trt_post, "installed", return_value=True):
            cache = Path(tmp).resolve()
            data = b"plan fixture"
            info = {"effect": "upscale", "version": trt_post.VERSION, "format": trt_post.FORMAT,
                    "gpu": "test", "model": "pinned"}
            meta = {**info, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            path, manifest = cache / "upscale.plan", cache / "upscale.json"
            with patch.object(trt_post, "CACHE", cache), patch.object(trt_post, "identity", return_value=info):
                self.assertEqual(trt_post.plans(), [])
                path.write_bytes(data)
                for invalid in ["?", "null", "[]", " " * 4097, json.dumps(dict(meta, version="old")),
                                json.dumps(dict(meta, effect="interpolate")), json.dumps(dict(meta, bytes=0))]:
                    manifest.write_text(invalid, encoding="utf-8")
                    self.assertEqual(trt_post.plans(), [])
                manifest.write_text(json.dumps(meta), encoding="utf-8")
                self.assertEqual(trt_post.plans(), ["upscale"])
                self.assertEqual(trt_post.read_plan(None, "upscale"), data)
                manifest.write_text(json.dumps(dict(meta, gpu="other")), encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "重新构建"):
                    trt_post.read_plan(None, "upscale")
                manifest.write_text(json.dumps(meta), encoding="utf-8")
                path.write_bytes(b"X" * len(data))
                with self.assertRaisesRegex(RuntimeError, "校验失败"):
                    trt_post.read_plan(None, "upscale")
                with self.assertRaises(RuntimeError):
                    trt_post.read_plan(None, "../upscale")

    def test_private_postprocess_request_never_selects_a_partial_plan(self):
        with TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            src, dst = home / "input.mp4", home / "result.mp4"
            src.touch()
            request = dict(input=str(src), output=str(dst), upscale=True, interpolate=True)
            state = dict(upscale=True, interpolate=True, tensorrt=["upscale"])
            with (patch.object(postprocess, "JOBS", home), patch.object(postprocess, "status", return_value=state)):
                def read(**params):
                    return postprocess.read_request(json.dumps({**request, **params}).encode("utf-8"))

                self.assertEqual(len(read()), 4)
                with self.assertRaises(postprocess.EngineError):
                    read(backend="tensorrt")
                state["tensorrt"].append("interpolate")
                self.assertEqual(read(backend="tensorrt")[-1], "tensorrt")
                with self.assertRaises(postprocess.JobError):
                    read(backend="../../external.plan")
                with self.assertRaises(postprocess.JobError):
                    read(output=str(home.parent / "outside.mp4"))
                with self.assertRaises(postprocess.JobError):
                    postprocess.read_request(b" " * 8193)
                with self.assertRaises(postprocess.JobError):
                    resident_worker.execute(postprocess, "trt", json.dumps(request).encode("utf-8"))
                self.assertFalse(dst.exists())

    def test_preflight_only_rejects_large_pixel_changes_and_precedes_cuda(self):
        try:
            import av
            import numpy as np
        except ImportError:
            self.skipTest("Needs the portable postprocessing runtime")
        with TemporaryDirectory() as tmp:
            for dark, light, cut in [(95, 105, False), (16, 220, True)]:
                path = str(Path(tmp) / ("cut.mp4" if cut else "similar.mp4"))
                with av.open(path, "w") as output:
                    stream = output.add_stream("libx264", rate=16)
                    stream.width, stream.height, stream.pix_fmt = 96, 64, "yuv420p"
                    stream.options = {"g": "1", "threads": "1"}
                    for value in [dark, dark, light, light]:
                        frame = av.VideoFrame.from_ndarray(np.full((64,96,3),value,np.uint8), format="rgb24")
                        for packet in stream.encode(frame):
                            output.mux(packet)
                    for packet in stream.encode():
                        output.mux(packet)
                self.assertEqual(trt_post.has_obvious_cut(path), cut)
                if cut:
                    with av.open(path) as source, patch.object(trt_post, "libraries") as cuda:
                        with self.assertRaisesRegex(RuntimeError, "原生补帧"):
                            next(trt_post.frames(source, {"interpolate", "upscale"}))
                        cuda.assert_not_called()

    def test_image_worker_rejects_paths_profile_changes_and_model_changes(self):
        request = dict(job="sdcpp-a1B2", seed=12, w=1280, h=720, refs=0, vram=11, ram=21)
        with (patch.object(sdcpp_images, "_generator", None),
              patch.object(sdcpp_images, "Generator") as create,
              patch.object(sdcpp_images.atexit, "register") as register):
            for override in [dict(job="../sdcpp-abc"), dict(job="sdcpp-A/.."), dict(job=1),
                             dict(path="C:/dir"), dict(prompt="raw prompt")]:
                with self.assertRaises(ValueError):
                    sdcpp_images.generate("klein", json.dumps(dict(request, **override)))
            create.assert_not_called()
            worker = create.return_value
            worker.settings = ("klein", 11, 21)
            for seed in (8, 9):
                payload = json.dumps(dict(request, seed=seed)).encode()
                self.assertEqual(resident_worker.execute(sdcpp_images, "klein", payload), {})
                worker.run.assert_called_with(sdcpp_images.JOBS / request["job"], seed, 1280, 720, 0)
            for model, budget in [("zimage", 11), ("klein", 7.5)]:
                with self.assertRaises(ValueError):
                    sdcpp_images.generate(model, json.dumps(dict(request, vram=budget)))
            create.assert_called_once_with("klein", 11, 21)
            register.assert_called_once_with(worker.close)
            self.assertEqual(worker.run.call_count, 2)

    def test_resident_protocol_rejects_replay_and_stops_after_an_error(self):
        def serve(data, fail=False):
            with (patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(data))),
                  patch.object(resident_worker, "load", return_value=postprocess),
                  patch.object(resident_worker, "execute", return_value={},
                               side_effect=postprocess.EngineError() if fail else None) as execute,
                  patch.object(resident_worker, "answer") as answer):
                self.assertEqual(resident_worker.serve("trt"), 1)
                return execute, answer

        for bad in (b"0 {}\n", b"-1 {}\n", b"1 no-newline", b"1 " + b" " * 65537 + b"\n"):
            run, _ = serve(bad)
            run.assert_not_called()
        run, answer = serve(b"1 {}\n1 {}\n")
        self.assertEqual(run.call_count, 1)
        answer.assert_called_once_with(1, ok=True)
        run, answer = serve(b"1 {}\n2 {}\n", fail=True)
        self.assertEqual(run.call_count, 1)
        self.assertTrue(answer.call_args.kwargs["retryNative"])


if __name__ == "__main__":
    unittest.main()
