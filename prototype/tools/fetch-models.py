#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""下载人脸检测/识别模型（YuNet、SFace）与人体检测模型（YOLOX-tiny）到仓库根目录的 models/。

CLIP 用于智能分类，权重体积较大且来源随版本变化，请自行把
clip-vision-quantized.onnx、clip-text-quantized.onnx、clip-tokenizer.json、
clip-preprocessor.json 放进 models/；缺失时只有“智能分类”不可用，
扫描、浏览、人物识别不受影响。

body-person.onnx 是分类器的“无脸人像”兜底，缺失时分类照常跑，
只是背影、侧脸、身体特写这些没脸可检的写真更容易掉进「其他」。
"""
import pathlib
import urllib.request

BASE = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/'

# YuNet / SFace 来自 opencv_zoo（Git LFS 直链），人体检测来自 Hugging Face 上的 YOLOX 导出。
YUENT = 'face_detection_yunet/face_detection_yunet_2026may.onnx'
SFACE = 'face_recognition_sface/face_recognition_sface_2021dec.onnx'
PERSON = 'https://huggingface.co/hr16/yolox-onnx/resolve/main/yolox_tiny.onnx'
SOURCES = {'yunet.onnx': BASE + YUENT, 'sface.onnx': BASE + SFACE, 'body-person.onnx': PERSON}

root = pathlib.Path(__file__).resolve().parents[2]
target = root / 'models'
target.mkdir(parents=True, exist_ok=True)

for name, remote in SOURCES.items():
    out = target / name
    with urllib.request.urlopen(remote, timeout=300) as response, out.open('wb') as handle:
        while chunk := response.read(1024 * 1024):
            handle.write(chunk)
    print(name, out.stat().st_size, flush=True)
