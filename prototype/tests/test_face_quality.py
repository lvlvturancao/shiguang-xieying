"""人脸质量预过滤的回归测试。

测试使用假检测器和假识别器，只验证过滤边界和调用顺序，不需要加载 ONNX 模型。
运行：
    python -m unittest discover -s prototype/tests -v
"""

import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT / 'work' / 'python-deps'))
sys.path.insert(0, str(PROJECT_ROOT / 'prototype'))

import cv2  # noqa: E402
import numpy as np  # noqa: E402

from face_pipeline import _face_quality, detect  # noqa: E402


def _face(x, y, width, height, score=0.99):
    """构造 YuNet 兼容的 15 字段检测结果。"""
    return [x, y, width, height, *([0.0] * 10), score]


def _texture(height=320, width=480):
    """生成稳定的高频纹理，使清晰度测试不依赖摄像头或样例文件。"""
    values = np.arange(height * width, dtype=np.uint32).reshape(height, width)
    gray = ((values * 37 + values // 11) % 256).astype(np.uint8)
    return cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)


class FakeDetector:
    def __init__(self, faces):
        self.faces = np.asarray(faces, dtype=np.float32)
        self.input_sizes = []

    def setInputSize(self, size):
        self.input_sizes.append(tuple(size))

    def detect(self, _frame):
        return 1, self.faces


class FakeRecognizer:
    def __init__(self):
        self.align_calls = 0
        self.feature_calls = 0

    def alignCrop(self, frame, _face):
        self.align_calls += 1
        return frame

    def feature(self, _aligned):
        self.feature_calls += 1
        return np.arange(128, dtype=np.float32)


class FaceQualityFilterTests(unittest.TestCase):
    def test_clear_face_is_embedded_and_stats_are_consistent(self):
        frame = _texture()
        detector = FakeDetector([_face(100, 90, 120, 140)])
        recognizer = FakeRecognizer()

        faces, stats = detect(frame, detector, recognizer)

        self.assertEqual(len(faces), 1)
        self.assertEqual(recognizer.align_calls, 1)
        self.assertEqual(recognizer.feature_calls, 1)
        self.assertEqual(stats['detected'], 1)
        self.assertEqual(stats['accepted'], 1)
        self.assertEqual(stats['filtered'], 0)
        self.assertEqual(stats['detected'], stats['accepted'] + stats['filtered'] + stats['embeddingErrors'])
        self.assertGreaterEqual(faces[0]['quality']['sharpness'], 12)

    def test_gaussian_blur_is_filtered_before_feature_extraction(self):
        frame = cv2.GaussianBlur(_texture(), (51, 51), 0)
        detector = FakeDetector([_face(100, 90, 120, 140)])
        recognizer = FakeRecognizer()

        faces, stats = detect(frame, detector, recognizer)

        self.assertEqual(faces, [])
        self.assertEqual(recognizer.align_calls, 0)
        self.assertEqual(recognizer.feature_calls, 0)
        self.assertEqual(stats['detected'], 1)
        self.assertEqual(stats['accepted'], 0)
        self.assertEqual(stats['filtered'], 1)
        self.assertEqual(stats['filteredBlurry'], 1)
        self.assertEqual(stats['filteredSmall'], 0)
        self.assertEqual(stats['detected'], stats['accepted'] + stats['filtered'] + stats['embeddingErrors'])

    def test_low_proportion_face_is_filtered_before_feature_extraction(self):
        frame = _texture(1000, 1600)
        # 40 px < max(48 px, 1000 * 2.5% = 25 px)，应按绝对下限过滤。
        detector = FakeDetector([_face(10, 12, 40, 40)])
        recognizer = FakeRecognizer()

        faces, stats = detect(frame, detector, recognizer)

        self.assertEqual(faces, [])
        self.assertEqual(recognizer.feature_calls, 0)
        self.assertEqual(stats['filteredSmall'], 1)
        self.assertEqual(stats['filteredBlurry'], 0)

    def test_original_resolution_and_border_box_are_preserved(self):
        frame = _texture(1000, 1600)
        # 不缩放原图；48 px 恰好达到默认绝对下限，且脸框贴着左上边界。
        detector = FakeDetector([_face(0, 0, 48, 48)])
        recognizer = FakeRecognizer()

        faces, stats = detect(frame, detector, recognizer)

        # 首帧按原图尺寸送检（不缩放）；末尾记录是 crop_face_score 二次送检的裁剪尺寸，故取首项。
        self.assertEqual(detector.input_sizes[0], (1600, 1000))
        self.assertEqual(stats['detected'], 1)
        self.assertEqual(stats['accepted'], 1)
        self.assertEqual(faces[0]['quality']['width'], 48)
        self.assertEqual(faces[0]['quality']['height'], 48)
        self.assertEqual(faces[0]['quality']['requiredMinSide'], 48)

        # 检测框超出边界时使用实际裁剪范围，不能产生负尺寸或异常。
        quality, reason = _face_quality(frame, _face(-5, -3, 60, 60))
        self.assertIsNone(reason)
        self.assertEqual(quality['width'], 55)
        self.assertEqual(quality['height'], 57)


if __name__ == '__main__':
    unittest.main()
