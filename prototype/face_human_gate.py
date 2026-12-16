"""人脸「是不是真人」判定（CLIP 零样本）。

雕像、蜡像、面具、绘画里的脸也会被 YuNet 检出来，光看清晰度和大小过滤不掉。
这里用 CLIP 看「脸 + 一圈上下文」：真人有皮肤、头发、衣物的天然质感，
雕塑是石材/青铜、展柜、底座的质感，两者在 CLIP 的语义空间里分得比较开。

只用一个人脸周边 2 倍框的裁剪，和一组正负提示词比余弦相似度，
正负最高分之差低于阈值就判为非真人。阈值由 work/ 下的实验脚本在真实样本上定。

两种用法：
- 常驻：python face_human_gate.py --worker，逐行读 {"id":..,"path":..,"boxes":[[x,y,w,h],..]}
- 单次：python face_human_gate.py <path> [--boxes '[[x,y,w,h]]']
"""
import argparse
import json
import os
import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from image_io import imread_bgr

ROOT = Path(__file__).resolve().parent.parent
MODELS = Path(os.environ.get('FACE_MODELS_DIR', ROOT / 'models'))
DATA = ROOT / 'prototype' / 'data'
PROTO_CACHE = MODELS / 'human-prototypes.json'

POSITIVE = [
    'a photo of a real person wearing clothes',
    'a photo of a human face with real skin',
    'a casual photo of a person',
    'a selfie of a real human',
]
NEGATIVE = [
    'a photo of a stone statue',
    'a photo of a bronze statue',
    'a museum sculpture display',
    'a clay figurine',
    'a wax figure',
    'a carousel sculpture',
]
PROMPT_VERSION = 'human-gate-v1'

# 人脸框外扩倍数：只取脸容易把雕塑的材质细节裁掉，2 倍能带上脖子、衣领或底座。
CROP_FACTOR = float(os.environ.get('FACE_HUMAN_CROP', '2.0'))
# 正负分差阈值：实验里真人 ≥ 0.022，雕塑 ≤ -0.044，取中间偏保守的值。
MARGIN = float(os.environ.get('FACE_HUMAN_MARGIN', '-0.012'))


class GateError(RuntimeError):
    pass


def _session(name, threads=2):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, threads)
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(MODELS / name), options, providers=['CPUExecutionProvider'])


def _text_model():
    for name in ('clip-text-quantized.onnx', 'clip-text-fp32.onnx'):
        if (MODELS / name).is_file():
            return name
    raise GateError('缺少 CLIP 文本模型')


def _vision_model():
    for name in ('clip-vision-quantized.onnx', 'clip-vision-fp32.onnx'):
        if (MODELS / name).is_file():
            return name
    raise GateError('缺少 CLIP 视觉模型')


class HumanGate:
    def __init__(self):
        if not (MODELS / 'clip-preprocessor.json').is_file():
            raise GateError('缺少 CLIP 预处理配置')
        pre = json.loads((MODELS / 'clip-preprocessor.json').read_text(encoding='utf-8'))
        self.size = pre.get('size', {}).get('shortest_edge') or pre.get('crop_size', 224)
        self.mean = np.array(pre.get('image_mean', [0.48145466, 0.4578275, 0.40821073]), dtype=np.float32)
        self.std = np.array(pre.get('image_std', [0.26862954, 0.26130258, 0.27577711]), dtype=np.float32)
        self.pos, self.neg = self._prototypes()
        self.vision = _session(_vision_model(), 2)

    def _prototypes(self):
        if PROTO_CACHE.is_file():
            try:
                cached = json.loads(PROTO_CACHE.read_text(encoding='utf-8'))
                if cached.get('version') == PROMPT_VERSION:
                    return np.array(cached['pos'], dtype=np.float32), np.array(cached['neg'], dtype=np.float32)
            except Exception:
                pass
        from tokenizers import Tokenizer
        text = _session(_text_model(), 2)
        tokenizer = Tokenizer.from_file(str(MODELS / 'clip-tokenizer.json'))
        tokenizer.enable_truncation(max_length=77)
        tokenizer.enable_padding(length=77)
        encoded = tokenizer.encode_batch(POSITIVE + NEGATIVE)
        ids = np.array([item.ids for item in encoded], dtype=np.int64)
        mask = np.array([item.attention_mask for item in encoded], dtype=np.int64)
        vectors = text.run(None, {tensor.name: value for tensor, value in zip(text.get_inputs(), [ids, mask])})[0]
        vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
        pos, neg = vectors[:len(POSITIVE)], vectors[len(POSITIVE):]
        try:
            PROTO_CACHE.write_text(json.dumps({'version': PROMPT_VERSION, 'pos': pos.tolist(), 'neg': neg.tolist()}), encoding='utf-8')
        except Exception:
            pass
        return pos, neg

    def _tensor(self, image):
        size = self.size
        height, width = image.shape[:2]
        scale = size / min(height, width)
        if scale < 1:
            image = cv2.resize(image, (max(size, int(round(width * scale))), max(size, int(round(height * scale)))), interpolation=cv2.INTER_AREA)
        height, width = image.shape[:2]
        if height < size or width < size:
            image = cv2.copyMakeBorder(image, 0, max(0, size - height), 0, max(0, size - width), cv2.BORDER_REPLICATE)
            height, width = image.shape[:2]
        top, left = (height - size) // 2, (width - size) // 2
        image = image[top:top + size, left:left + size]
        rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        rgb = (rgb - self.mean) / self.std
        return np.transpose(rgb, (2, 0, 1))[None].astype(np.float32)

    def judge(self, image, boxes):
        height, width = image.shape[:2]
        results = []
        for box in boxes:
            x, y, box_w, box_h = [float(value) for value in box[:4]]
            if box_w <= 0 or box_h <= 0:
                results.append({'human': True, 'margin': None, 'skipped': 'bad-box'})
                continue
            cx, cy = x + box_w / 2, y + box_h / 2
            half_w, half_h = box_w * CROP_FACTOR / 2, box_h * CROP_FACTOR / 2
            left = max(0, int(round(cx - half_w))); right = min(width, int(round(cx + half_w)))
            top = max(0, int(round(cy - half_h))); bottom = min(height, int(round(cy + half_h)))
            if right - left < 48 or bottom - top < 48:
                # 太小裁不出上下文，交给后面的清晰度/尺寸过滤，不在这里误杀。
                results.append({'human': True, 'margin': None, 'skipped': 'tiny'})
                continue
            crop = image[top:bottom, left:right]
            feature = self.vision.run(None, {self.vision.get_inputs()[0].name: self._tensor(crop)})[0].reshape(-1)
            norm = float(np.linalg.norm(feature))
            if not norm:
                results.append({'human': True, 'margin': None, 'skipped': 'zero'})
                continue
            feature /= norm
            pos = float((self.pos @ feature).max())
            neg = float((self.neg @ feature).max())
            margin = round(pos - neg, 4)
            results.append({'human': margin >= MARGIN, 'margin': margin, 'pos': round(pos, 4), 'neg': round(neg, 4)})
        return results

    def judge_path(self, path, boxes):
        image = imread_bgr(path)
        if image is None:
            raise GateError('图片无法读取')
        return self.judge(image, boxes)


def run_worker():
    try:
        gate = HumanGate()
        ready = {'id': 0, 'ready': True}
    except Exception as exc:
        gate = None
        ready = {'id': 0, 'ready': False, 'error': str(exc)}
    sys.stdout.write(json.dumps(ready, ensure_ascii=False) + '\n')
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            task = json.loads(line)
        except Exception:
            continue
        if task.get('quit'):
            break
        task_id = task.get('id')
        if gate is None:
            payload = {'id': task_id, 'error': '模型不可用', 'results': []}
        else:
            try:
                results = gate.judge_path(task.get('path') or '', task.get('boxes') or [])
                payload = {'id': task_id, 'results': results}
            except Exception as exc:
                payload = {'id': task_id, 'error': str(exc), 'results': []}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + '\n')
        sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('path', nargs='?')
    parser.add_argument('--boxes', default='[]', help='JSON 数组：[[x,y,w,h], ...]')
    parser.add_argument('--worker', action='store_true')
    args = parser.parse_args()
    if args.worker:
        run_worker()
        return
    if not args.path:
        print(json.dumps({'error': '缺少文件路径'}, ensure_ascii=False))
        return
    try:
        gate = HumanGate()
        results = gate.judge_path(args.path, json.loads(args.boxes))
        print(json.dumps({'margin_threshold': MARGIN, 'results': results}, ensure_ascii=False, indent=1))
    except Exception as exc:
        print(json.dumps({'error': str(exc)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
