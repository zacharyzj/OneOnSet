"""Run via the portable Python or Python with PyAV, NumPy and OpenCV."""
import sys
import unittest
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory

import av
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from review_cut import BANDS, Track, audit, cv2, needs_review, revision, span


def texture():
    rng = np.random.default_rng(16)
    sky = rng.integers(20, 230, (480, 320), dtype=np.uint8)
    return cv2.GaussianBlur(sky, (5, 5), 1.2)


def measure(frames, camera='locked'):
    tracks = {k: Track(frames[0], box) for k, box in BANDS.items()}
    for i, frame in enumerate(frames):
        for track in tracks.values():
            track.add(frame, i)
    return {k: v.result(camera, len(frames), 1) for k, v in tracks.items()}


def write_clip(path, edit=-1, sound=0):
    base = texture()
    with av.open(str(path), 'w') as container:
        s = container.add_stream('libx264', rate=24)
        s.width, s.height = 320, 480
        s.pix_fmt = 'yuv420p'
        s.options = {'preset': 'ultrafast', 'qp': '15', 'g': '1'}
        audio = container.add_stream('aac', rate=48000)
        audio.layout = 'mono'
        for i in range(12):
            pic = 255 - base if i == edit else base
            v = av.VideoFrame.from_ndarray(pic, format='gray')
            v.pts, v.time_base = i, Fraction(1, 24)
            for packet in s.encode(v):
                container.mux(packet)
            buf = np.zeros((1, 2000), dtype=np.float32)
            buf[0, 0] = sound
            a = av.AudioFrame.from_ndarray(buf, format='fltp', layout='mono')
            a.sample_rate, a.pts, a.time_base = 48000, i*2000, Fraction(1, 48000)
            for packet in audio.encode(a):
                container.mux(packet)
        for stream in (s, audio):
            for packet in stream.encode():
                container.mux(packet)


class Review(unittest.TestCase):
    def test_foreground_drift_then_freeze(self):
        frame = texture()
        frames = []
        for i in range(20):
            a = frame.copy()
            a[270:] = np.roll(frame[270:], min(i, 9), axis=1)
            frames.append(a)
        r = measure(frames)
        self.assertEqual(r['upper']['flags'], [])
        self.assertIn('drift', r['lower']['flags'])
        self.assertAlmostEqual(r['lower']['max_shift_px'], 9, delta=.3)

    def test_deliberate_push_is_not_a_lock(self):
        frame = texture()
        frames = [cv2.warpAffine(frame, cv2.getRotationMatrix2D((160, 240), 0, 1+i*.002),
                                 (320, 480)) for i in range(24)]
        for area in measure(frames, 'push').values():
            self.assertEqual(area['flags'], [])
        for area in measure(frames).values():
            self.assertIn('drift', area['flags'])
        for area in measure([frame]*8, 'push').values():
            self.assertIn('push_unconfirmed', area['flags'])

    def test_missing_features_and_discontinuity(self):
        blank = np.zeros((480, 320), np.uint8)
        self.assertIn('insufficient_tracking', measure([blank]*5)['upper']['flags'])
        frame = texture()
        self.assertIn('insufficient_tracking', measure([frame])['upper']['flags'])
        cut = measure([frame]*6 + [np.roll(frame, 8, axis=1)]*6)
        self.assertIn('jump', cut['lower']['flags'])
        self.assertEqual(cut['lower']['step_frame'], 6)
        softer = cv2.GaussianBlur(frame, (7, 7), 2.5)
        self.assertIn('detail_change', measure([frame]*6 + [softer]*6)['upper']['flags'])

    def test_frame_ownership_decode_and_packets(self):
        with TemporaryDirectory() as tmp:
            base, changed, altered = [Path(tmp)/name for name in ('old.mp4', 'new.mp4', 'audio.mp4')]
            write_clip(base)
            write_clip(changed, edit=6)
            write_clip(altered, sound=.5)
            good = audit(changed, span('0:6'), 'locked', BANDS, base)
            good['revision'] = revision(changed, base, [(6, 7)])
            self.assertEqual(good['revision']['compared_outside'], 11)
            self.assertFalse(needs_review(good))
            bad = audit(changed, span('6:10'), 'locked', BANDS, base)
            self.assertEqual(bad['original']['first_difference'], 6)
            self.assertEqual(bad['original']['different'], 1)
            self.assertTrue(needs_review(bad))
            self.assertEqual(revision(changed, base, [(0, 6)])['first_unexpected'], 6)
            self.assertFalse(revision(altered, base, [(5, 7)])['audio_identical'])
            with self.assertRaises(ValueError):
                audit(base, (6, 13), 'locked', BANDS)
            with self.assertRaises(ValueError):
                span('10:10')


if __name__ == '__main__':
    cv2.setNumThreads(2)
    unittest.main()
