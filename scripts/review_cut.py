"""Offline checks for a CFR edit. Coordinates and frame numbers are zero-based."""
import argparse
import hashlib
import json
import sys
from fractions import Fraction
from pathlib import Path

import av
import numpy as np

try:
    import cv2
except ModuleNotFoundError:
    # The portable Python installs OpenCV separately with the KEEP tools.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import keep_setup
    sys.path.pop(0)
    if not keep_setup.matches(keep_setup.SITE / 'cv2.pyd', *keep_setup.SITE_FILES['cv2.pyd']):
        raise ImportError('需要 OpenCV 或项目中已校验的 KEEP 版 cv2')
    sys.path.append(str(keep_setup.SITE))
    import cv2
    sys.path.pop()


# Two independent tracking areas. Override them for other compositions. Values
# are fractions of frame width and height, not coordinates in the contact sheet.
BANDS = {"upper": (.13, .07, .94, .38), "lower": (.04, .64, .95, .97)}


def open_cut(file):
    if not file.is_file():
        raise ValueError(f'找不到视频文件 {file}')
    return av.open(str(file), options={
        'format_whitelist': 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
        'protocol_whitelist': 'file',
    })


def projection(matrix, points):
    return points @ matrix[:, :2].T + matrix[:, 2]


class Track:
    """Integrate short-baseline measurements independently in each layer."""
    def __init__(self, image, box):
        h, w = image.shape
        x, y, r, b = np.rint(np.array(box) * [w, h, w, h]).astype(int)
        self.roi = np.s_[y:b, x:r]
        if min(r - x, b - y) < 24:
            raise ValueError('跟踪区域短边不足 24 像素')
        self.origin = (x, y)
        self.previous = image
        self.transform = np.eye(3)
        self.first_points = None
        self.failed = None
        self.edges = self.detail(image)
        self.samples = []

    def detail(self, image):
        area = image[self.roi]
        return float(cv2.magnitude(cv2.Sobel(area, cv2.CV_32F, 1, 0),
                                   cv2.Sobel(area, cv2.CV_32F, 0, 1)).mean())

    def add(self, image, frame):
        if self.failed is not None:
            return
        self.failed = frame
        # Acquire new texture on every step. A single warp fitted between
        # the first and last flowers breaks down under parallax on a push-in.
        points = cv2.goodFeaturesToTrack(
            self.previous[self.roi], maxCorners=180, qualityLevel=.012, minDistance=10)
        if points is None or len(points) < 8 or self.edges < 1:
            return
        points += self.origin
        if self.first_points is None:
            self.first_points = points[:, 0]
        params = dict(winSize=(29, 29), maxLevel=3)
        q, valid, err = cv2.calcOpticalFlowPyrLK(self.previous, image, points, None, **params)
        back, ok, _ = cv2.calcOpticalFlowPyrLK(image, self.previous, q, None, **params)
        use = ((valid != 0) & (ok != 0) & (err < 18)
               & (np.linalg.norm(back - points, axis=2) < 1.2)).ravel()
        if use.sum() < 8:
            return
        p = points[use, 0]
        target = q[use, 0]
        matrix, inliers = cv2.estimateAffinePartial2D(p, target, ransacReprojThreshold=1.6)
        if matrix is None or inliers.sum() < max(8, .45 * len(points)):
            return
        step = float(np.median(np.linalg.norm(projection(matrix, p) - p, axis=1)))
        self.transform = np.vstack((matrix, (0., 0., 1.))) @ self.transform
        total = self.transform[:2]
        delta = projection(total, self.first_points) - self.first_points
        shift = float(np.median(np.linalg.norm(delta, axis=1)))
        self.samples.append((frame, total, shift, step, self.detail(image) / self.edges))
        self.previous = image
        self.failed = None

    def result(self, mode, count, pixel_scale):
        flags = []
        out = dict(tracked=len(self.samples), frames=count, flags=flags)
        if count < 2 or len(self.samples) != count:
            flags.append('insufficient_tracking')
            out['lost_at'] = self.failed
        if not self.samples:
            return out
        peak = max(self.samples, key=lambda row: row[2])
        step = max(self.samples, key=lambda row: row[3])
        detail = max(self.samples, key=lambda row: abs(row[4] - 1))
        scale = np.linalg.norm(self.samples[-1][1][:, 0])
        out.update(
            max_shift_px=round(peak[2] * pixel_scale, 2), shift_frame=peak[0],
            max_step_px=round(step[3] * pixel_scale, 2), step_frame=step[0],
            max_edge_change_pct=round((detail[4] - 1) * 100, 2), edge_frame=detail[0],
            scale_change_pct=round(float((scale - 1) * 100), 3),
        )
        # These are prompts to inspect, not a judgement about physical motion.
        # Thresholds are expressed on the analysis image, at most 720px wide.
        if mode == 'locked':
            if peak[2] > 2:
                flags.append('drift')
            if abs(detail[4] - 1) > .2:
                flags.append('detail_change')
        if mode == 'push' and scale < 1.003:
            flags.append('push_unconfirmed')
        if step[3] > max(2.5, 5 * np.median([s[3] for s in self.samples])):
            flags.append('jump')
        return out


def pictures(file, start, end):
    """Decode the actual displayed images, including the last frame before a cut."""
    with open_cut(file) as video:
        if len(video.streams.video) != 1:
            raise ValueError('请选择仅含一条视频轨的文件')
        s = video.streams.video[0]
        fps = s.average_rate
        if not fps or s.start_time not in (0, None):
            raise ValueError('需要零起点、固定帧率的成片')
        s.thread_count = 4
        video.seek(int(Fraction(start, 1) / fps / s.time_base), stream=s)
        expected = start
        for frame in video.decode(video=0):
            if frame.pts is None:
                raise ValueError('画面缺少时间戳')
            index = frame.pts * frame.time_base * fps
            if index < start:
                continue
            if index != expected:
                raise ValueError(f'画面时间戳不连续，预期第 {expected} 帧')
            yield expected, fps, frame
            expected += 1
            if expected == end:
                return
        raise ValueError(f'视频不足 {end} 帧')


def signature(frame):
    # Compare decoded samples without chroma subsampling or resizing the source.
    return (frame.format.name, frame.width, frame.height,
            hashlib.sha256(frame.to_ndarray()).digest())


def audit(file, span, mode, boxes, original=None):
    start, end = span
    if not 0 <= start < end or not boxes:
        raise ValueError('需要有效的帧范围和跟踪区域')
    tracks = {}
    mismatch = []
    reference = pictures(original, start, end) if original else None
    for i, fps, frame in pictures(file, start, end):
        if reference:
            ref_i, ref_fps, ref = next(reference)
            if (i, fps, signature(frame)) != (ref_i, ref_fps, signature(ref)):
                mismatch.append(i)
        width = min(frame.width, 720)
        factor = frame.width / width
        gray = frame.reformat(width=width, height=round(frame.height / factor),
                              format='gray', interpolation='LANCZOS').to_ndarray()
        if i == start:
            tracks = {k: Track(gray, rect) for k, rect in boxes.items()}
        for track in tracks.values():
            track.add(gray, i)
    result = dict(video=file.name, fps=str(fps), start_frame=start, end_frame=end,
                  camera=mode, regions={k: v.result(mode, end - start, factor) for k, v in tracks.items()})
    if reference:
        result['original'] = dict(video=original.name, compared=end-start, different=len(mismatch),
                                  first_difference=mismatch[0] if mismatch else None)
    return result


def encoded(file):
    # This check is intentionally strict. Use it on remuxed revisions, not on
    # delivery transcodes. B-frames must be compared in presentation order.
    with open_cut(file) as mux:
        if len(mux.streams.video) != 1 or len(mux.streams.audio) != 1 or len(mux.streams) != 2:
            raise ValueError('局部替换校验要求单视频、单音轨且无独立字幕轨')
        v = mux.streams.video[0]
        a = mux.streams.audio[0].codec_context
        config = v.codec_context
        fps = v.average_rate
        packets = {'audio': [], 'video': []}
        for packet in mux.demux():
            if not packet.size:
                continue
            if packet.pts is None or packet.duration is None:
                raise ValueError('无法核对音画数据包的时间戳或时长')
            packets[packet.stream.type].append((
                packet.pts * packet.time_base, packet.duration * packet.time_base,
                hashlib.sha256(bytes(packet)).digest()))
        video = sorted(packets['video'])
        if not video or not packets['audio'] or not fps or any(
                row[0] * fps != i for i, row in enumerate(video)):
            raise ValueError('音画数据缺失或不是零起点固定帧率成片')
        profile = (fps, v.width, v.height, len(video), config.name, config.extradata,
                   config.color_range, config.colorspace, config.color_primaries, config.color_trc)
        audio = (a.name, a.sample_rate, a.layout.name, a.extradata, packets['audio'])
        return profile, audio, video


def revision(file, baseline, edits):
    profile, audio, video = encoded(file)
    before, old_audio, old_video = encoded(baseline)
    if before != profile or any(end > len(video) for _, end in edits):
        raise ValueError('修订前后的规格、片长不一致或修改范围越界')
    changed = [i for i, (a, b) in enumerate(zip(video, old_video))
               if a != b and not any(lo <= i < hi for lo, hi in edits)]
    return dict(baseline=baseline.name, edits=edits, audio_identical=audio == old_audio,
                compared_outside=sum(not any(lo <= i < hi for lo, hi in edits) for i in range(len(video))),
                changed_outside=len(changed), first_unexpected=changed[0] if changed else None)


def needs_review(report):
    change = report.get('revision', {})
    return bool(any(row['flags'] for row in report['regions'].values())
                or report.get('original', {}).get('different') or change.get('changed_outside')
                or not change.get('audio_identical', True))


def span(text):
    a, b = map(int, text.split(':'))
    if not 0 <= a < b:
        raise ValueError('帧范围为 [起始, 结束)')
    return a, b


def region(text):
    name, box = text.split('=', 1)
    x, y, r, b = map(float, box.split(','))
    if not name or not (0 <= x < r <= 1 and 0 <= y < b <= 1):
        raise ValueError('区域请输入 名称=左,上,右,下（0 至 1）')
    return name, (x, y, r, b)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('video', type=Path)
    p.add_argument('--frames', required=True, type=span, help='first:end (exclusive)')
    p.add_argument('--camera', choices=['locked', 'push'], required=True)
    p.add_argument('--region', type=region, action='append', help='name=left,top,right,bottom, fractions of dimensions')
    p.add_argument('--original', type=Path, help='compare decoded frames at the same timestamps')
    p.add_argument('--baseline', type=Path, help='prior master, to check audio and untouched packets')
    p.add_argument('--edit', type=span, action='append', help='allowed change first:end, repeatable')
    opts = p.parse_args()
    if bool(opts.baseline) != bool(opts.edit):
        p.error('--baseline and --edit must be supplied together')
    if opts.region and len(dict(opts.region)) != len(opts.region):
        p.error('each region needs a distinct name')
    cv2.setNumThreads(3)
    try:
        result = audit(opts.video, opts.frames, opts.camera, dict(opts.region) if opts.region else BANDS, opts.original)
        if opts.baseline:
            result['revision'] = revision(opts.video, opts.baseline, opts.edit)
    except (ValueError, OSError, av.error.FFmpegError) as exc:
        p.error(str(exc))
    result['needs_review'] = needs_review(result)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(result['needs_review'])


if __name__ == '__main__':
    raise SystemExit(main())
