"""Bounded CPU media IO for sd-cli. The model and sampler run entirely in C++."""
from pathlib import Path
import math
import re
import sys

JOBS = Path(__file__).resolve().parent.parent / ".local/jobs"


def local_input(path):
    if not path.is_file() or path.resolve() != path or not 0 < path.stat().st_size <= 36 * 1024**2:
        raise ValueError("Invalid local image")
    return path


def prepare(folder, count, w, h, image):
    from PIL import Image, ImageOps
    for index in range(count):
        raw = folder / f"source{index}"
        out = folder / f"input{index}.png"
        with Image.open(local_input(raw), formats=("PNG", "JPEG", "WEBP")) as data:
            if min(data.size) < 1 or max(data.size) > 16384 or data.width * data.height > 40_000_000:
                raise ValueError("Unsupported image dimensions")
            rgb = ImageOps.exif_transpose(data).convert("RGB")
            if image:
                # Klein uses a shared one-megapixel reference budget.
                factor = math.sqrt(1_000_000 / (count * rgb.width * rgb.height))
                size = tuple(max(16, round(value * factor / 16) * 16) for value in rgb.size)
                if max(size) > 4096:
                    raise ValueError("Unsupported reference ratio")
                rgb = rgb.resize(size, Image.Resampling.NEAREST)
            else:
                rgb = ImageOps.fit(rgb, (w, h), method=Image.Resampling.BILINEAR)
            with out.open("xb") as f:
                rgb.save(f, format="PNG", compress_level=2)


def encode(folder, frames, fps, sw, sh, width, height):
    import av
    from fractions import Fraction
    from PIL import Image, ImageOps

    # Wan reconstructs 4n+1 frames. Match the studio timeline by trimming
    # exactly the extra terminal frame after decode.
    files = list(folder.glob("frame_*.png"))
    if len(files) != frames + 1:
        raise ValueError("Unexpected frame count")
    dest = folder / "output.mp4"
    with dest.open("xb") as f, av.open(f, mode="w", format="mp4", options={"movflags": "+faststart"}) as out:
        track = out.add_stream("libx264", rate=fps)
        track.width, track.height, track.pix_fmt = width, height, "yuv420p"
        track.codec_context.colorspace = 1
        track.codec_context.color_range = 1
        track.options = {"crf": "17", "preset": "fast", "threads": "4", "x264-params": "colormatrix=bt709"}
        for index in range(frames + 1):
            with Image.open(local_input(folder / f"frame_{index:03}.png"), formats=("PNG",)) as frame:
                if frame.size != (sw, sh):
                    raise ValueError("Unexpected sampling grid")
                if index == frames:
                    frame.verify()
                    continue
                rgb = ImageOps.fit(frame.convert("RGB"), (width, height), method=Image.Resampling.BILINEAR)
                if not rgb.getbbox():
                    raise ValueError("Empty frame from decoder")
                picture = av.VideoFrame.from_image(rgb).reformat(format="yuv420p", dst_colorspace="ITU709")
                picture.pts = index
                picture.time_base = Fraction(1, fps)
                for packet in track.encode(picture):
                    out.mux(packet)
        for packet in track.encode():
            out.mux(packet)
    with av.open(str(dest), options={"format_whitelist": "mov,mp4,m4a,3gp,3g2,mj2"}) as video:
        track = video.streams.video[0]
        if (track.frames != frames or track.width != width or track.height != height
                or track.average_rate != fps or track.duration * track.time_base != Fraction(frames, fps)):
            raise ValueError("Unexpected encoded video properties")


def main():
    folder = Path.cwd()
    if (folder.parent != JOBS or folder.resolve() != folder
            or not re.fullmatch("sdcpp-[a-zA-Z0-9_-]{1,80}", folder.name)):
        raise ValueError("Invalid job directory")
    action = sys.argv[1]
    count, fps, sw, sh, w, h = map(int, sys.argv[2:])
    if not all(64 <= n <= 1920 and n % 2 == 0 for n in (sw, sh, w, h)):
        raise ValueError("Invalid size")
    if action == "prepare" and 1 <= count <= 2:
        prepare(folder, count, sw, sh, fps == 0)
    elif action == "encode" and fps in (16, 24) and count in (3*fps, 4*fps, 5*fps):
        encode(folder, count, fps, sw, sh, w, h)
    else:
        raise ValueError("Invalid media operation")


if __name__ == "__main__":
    main()
