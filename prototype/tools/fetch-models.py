#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""下载人脸检测/识别模型（YuNet、SFace）到仓库根目录的 models/。

CLIP 用于智能分类，权重体积较大且来源随版本变化，请自行把
clip-vision-quantized.onnx、clip-text-quantized.onnx、clip-tokenizer.json、
clip-preprocessor.json 放进 models/；缺失时只有“智能分类”不可用，
扫描、浏览、人物识别不受影响。
"""
import pathlib
import urllib.request

BASE = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/'
MODELS = {
    'yunet.onnx': 'face_detection_yunet/face_detection_yunet_2026may.onnx',
    'sface.onnx': 'face_recognition_sface/face_recognition_sface_2021dec.onnx',
}

root = pathlib.Path(__file__).resolve().parents[2]
target = root / 'models'
target.mkdir(parents=True, exist_ok=True)

for name, remote in MODELS.items():
    out = target / name
    with urllib.request.urlopen(BASE + remote, timeout=120) as response, out.open('wb') as handle:
        while chunk := response.read(1024 * 1024):
            handle.write(chunk)
    print(name, out.stat().st_size, flush=True)
