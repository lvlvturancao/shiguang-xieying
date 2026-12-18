"""使用 OpenCV 5 + YuNet + SFace 对图片、RAW 或视频执行人脸识别。

支持两种模式：
- 单文件模式（默认）：python face_pipeline.py <path> [--max-video-frames N]
- 常驻 worker 模式：python face_pipeline.py --worker
  worker 从 stdin 逐行读 JSON 任务 {"id":..,"path":..,"maxVideoFrames":..}，
  处理完后向 stdout 写一行 JSON {"id":..,"result":{...}}，循环直到 stdin 关闭（父进程退出）。
  worker 只加载一次模型，供 Node 端并发复用，避免每文件冷启动 Python + 重载 ONNX。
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

IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.tif', '.tiff', '.bmp',
                    '.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw'}
VIDEO_EXTENSIONS = {'.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.m2ts', '.mts', '.ts', '.mpg', '.mpeg', '.flv', '.3gp', '.vob', '.rmvb', '.rm'}
RAW_EXTENSIONS = IMAGE_EXTENSIONS - {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.tif', '.tiff', '.bmp'}

# 人物分组前先排除明显不可用的检测结果。最小边使用“短边比例 + 绝对下限”
# 的较大值，避免 4K 图像里的远处路人污染分组，同时不会用模糊阈值误删小脸。
MIN_FACE_SIDE_PX = float(os.environ.get('FACE_MIN_SIDE_PX', '48'))
MIN_FACE_SIDE_RATIO = float(os.environ.get('FACE_MIN_SIDE_RATIO', '0.012'))
MIN_SHARPNESS = float(os.environ.get('FACE_MIN_SHARPNESS', '15'))
# 视频帧的人脸要单独一套门槛：短视频压缩重、运动模糊多，小脸和糊脸算出来的特征会把
# 不同的人粘在一起（实测短视频源 61% 的分组里混了互相相似度 <0.35 的脸）。
# 所以视频宁缺勿错：脸要更大、更清晰，检测分也回到照片的水平。
VIDEO_MIN_FACE_SIDE_PX = float(os.environ.get('FACE_VIDEO_MIN_SIDE_PX', '96'))
VIDEO_MIN_SHARPNESS = float(os.environ.get('FACE_VIDEO_MIN_SHARPNESS', '25'))
VIDEO_CROP_GATE_SCORE = float(os.environ.get('FACE_VIDEO_CROP_GATE', '0.92'))
VIDEO_CROP_GATE_SCORE_SMALL = float(os.environ.get('FACE_VIDEO_CROP_GATE_SMALL', '0.90'))
# 上面的 Laplacian 方差是像素尺度的：大脸天然方差高、小脸天然低，而且干净、光滑的脸本身纹理少，
# 用它判断"糊"会把清晰的自拍误杀（实测 199 张自拍里误杀 10 张全是很清楚的照片）。
# 改成"退回检测器再看一眼"：把框外扩 45% 裁出来、缩到 320 边长，重新跑一次 YuNet，
# 糊到不成形的脸、后脑勺、耳朵拿不到高分，这是实测区分度最好的一条。
CROP_GATE_FACTOR = float(os.environ.get('FACE_CROP_GATE_FACTOR', '0.45'))
CROP_GATE_SIDE = 320
CROP_GATE_SCORE = float(os.environ.get('FACE_CROP_GATE_SCORE', '0.90'))
CROP_GATE_SCORE_SMALL = float(os.environ.get('FACE_CROP_GATE_SCORE_SMALL', '0.86'))
CROP_GATE_SMALL_SIDE = 64
# 人脸检测在缩小后的图上执行（检测对这种分辨率不敏感），检测框再还原到原图坐标。
# 视频帧存在运动模糊、侧脸和舞台强光，检测分数普遍低于静态照片，
# 直接沿用照片的 0.9 阈值会漏掉大量真实人脸，因此视频单独用 0.7。
MAX_DETECT_SIDE = 1600
# 照片的检测分数：0.9 会把远景、侧脸、逆光的大量真人判成「没检测到」，
# 降到 0.8 后同一批素材能多捞回一批真脸，误检交给后面的聚类和人工确认。
IMAGE_SCORE_THRESHOLD = float(os.environ.get('FACE_IMAGE_SCORE_THRESHOLD', '0.8'))
VIDEO_SCORE_THRESHOLD = float(os.environ.get('FACE_VIDEO_SCORE_THRESHOLD', '0.8'))
# 相机内嵌 JPEG 预览的短边低于该值时不可信，回退 RAW 全解码。
MIN_PREVIEW_SIDE = 600


class PipelineError(Exception):
    def __init__(self, state, message):
        super().__init__(message)
        self.state = state


def error(state, message):
    print(json.dumps({'state': state, 'faces': [], 'error': message}, ensure_ascii=False))
    raise SystemExit(0)


def read_image(path: Path):
    """返回 (BGR 图像, 解码来源)。RAW 优先用相机内嵌 JPEG 预览（几十 ms），失败才全解码。"""
    if path.suffix.lower() in RAW_EXTENSIONS:
        try:
            import rawpy
            with rawpy.imread(str(path)) as raw:
                try:
                    thumb = raw.extract_thumb()
                    if thumb.format == rawpy.ThumbFormat.JPEG:
                        image = cv2.imdecode(np.frombuffer(thumb.data, np.uint8), cv2.IMREAD_COLOR)
                        if image is not None and min(image.shape[:2]) >= MIN_PREVIEW_SIDE:
                            return image, 'preview'
                except Exception:
                    pass
                rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=True, output_bps=8, half_size=True)
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), 'raw'
        except PipelineError:
            raise
        except Exception as exc:
            raise PipelineError('unreadable', f'RAW 解码失败: {exc}') from exc
    image = imread_bgr(path)
    if image is None:
        raise PipelineError('unreadable', '图片无法读取或格式不受支持')
    return image, 'file'


def detector_and_recognizer(score_threshold=IMAGE_SCORE_THRESHOLD):
    models = Path(os.environ.get('FACE_MODELS_DIR', Path(__file__).resolve().parent.parent / 'models'))
    yunet = models / 'yunet.onnx'
    sface = models / 'sface.onnx'
    if not yunet.exists() or not sface.exists():
        raise PipelineError('model-unavailable', f'模型文件不存在: {yunet} / {sface}')
    detector = cv2.FaceDetectorYN.create(str(yunet), '', (320, 320), score_threshold, 0.3, 5000)
    recognizer = cv2.FaceRecognizerSF.create(str(sface), '')
    return detector, recognizer


def _resize_for_detection(image):
    height, width = image.shape[:2]
    longest = max(height, width)
    if longest <= MAX_DETECT_SIDE:
        return image, 1.0
    scale = MAX_DETECT_SIDE / longest
    return cv2.resize(image, (int(round(width * scale)), int(round(height * scale))), interpolation=cv2.INTER_AREA), scale


def _empty_filter_stats():
    return {
        'detected': 0,
        'accepted': 0,
        'filtered': 0,
        'filteredSmall': 0,
        'filteredBlurry': 0,
        'embeddingErrors': 0,
    }


def _face_quality(frame, face, original_size=None, scale=1.0, video=False):
    """计算脸框大小和局部清晰度；调用方先按尺寸过滤，再做特征提取。
    frame 是检测图（可能被缩放），original_size 是原图尺寸，用于保持“按原图比例过滤路人”的口径不变。
    注意：actual_width/actual_height 是检测图上的像素，门槛算出来是原图像素，必须乘 scale 换算到同一坐标系，
    否则 5312×3984 的照片缩到 1600 后，等于要求原图脸高 ≥ 短边 8.3%（约 330px），远景人脸会被整批误杀。
    视频单独用一套更高的下限（VIDEO_MIN_FACE_SIDE_PX / VIDEO_MIN_SHARPNESS）。"""
    height, width = frame.shape[:2]
    x, y, box_width, box_height = [float(value) for value in face[:4]]
    left = max(0, int(round(x)))
    top = max(0, int(round(y)))
    right = min(width, int(round(x + box_width)))
    bottom = min(height, int(round(y + box_height)))
    actual_width = max(0, right - left)
    actual_height = max(0, bottom - top)
    min_side = min(actual_width, actual_height)
    src_w, src_h = original_size or (width, height)
    floor_px = VIDEO_MIN_FACE_SIDE_PX if video else MIN_FACE_SIDE_PX
    required_min_side = max(floor_px, min(src_w, src_h) * MIN_FACE_SIDE_RATIO)
    required_in_frame = required_min_side * scale
    quality = {
        'width': actual_width,
        'height': actual_height,
        'minSide': round(float(min_side), 2),
        'requiredMinSide': round(float(required_min_side), 2),
        'sharpness': None,
    }
    if min_side < required_in_frame or actual_width <= 0 or actual_height <= 0:
        return quality, 'small'
    roi = frame[top:bottom, left:right]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    # Laplacian 方差对失焦和运动模糊都敏感；只在达到尺寸门槛后启用，
    # 因为极小脸的方差受采样噪声影响很大。
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var()) if gray.size else 0.0
    quality['sharpness'] = round(sharpness, 3)
    if sharpness < (VIDEO_MIN_SHARPNESS if video else MIN_SHARPNESS):
        return quality, 'blurry'
    return quality, None


def crop_face_score(detector, frame, face):
    """把脸框外扩后单独送检，返回最高分。糊脸、后脑勺、耳朵这类"不是脸"的东西分数明显偏低。"""
    height, width = frame.shape[:2]
    x, y, box_width, box_height = [float(value) for value in face[:4]]
    margin_x = box_width * CROP_GATE_FACTOR
    margin_y = box_height * CROP_GATE_FACTOR
    left = max(0, int(round(x - margin_x)))
    top = max(0, int(round(y - margin_y)))
    right = min(width, int(round(x + box_width + margin_x)))
    bottom = min(height, int(round(y + box_height + margin_y)))
    crop = frame[top:bottom, left:right]
    if crop.size == 0:
        return 0.0
    scale = CROP_GATE_SIDE / max(crop.shape[0], crop.shape[1])
    if scale != 1.0:
        crop = cv2.resize(crop, (max(1, int(round(crop.shape[1] * scale))), max(1, int(round(crop.shape[0] * scale)))))
    detector.setInputSize((crop.shape[1], crop.shape[0]))
    _, detected = detector.detect(crop)
    if detected is None or not len(detected):
        return 0.0
    return float(max(float(row[-1]) for row in detected))


def detect(frame, detector, recognizer, frame_index=None, time_ms=None, scale=1.0, original_size=None, video=False):
    height, width = frame.shape[:2]
    detector.setInputSize((width, height))
    _, detected = detector.detect(frame)
    output = []
    filter_stats = _empty_filter_stats()
    if detected is None:
        return output, filter_stats
    for face in detected:
        filter_stats['detected'] += 1
        quality, filtered_reason = _face_quality(frame, face, original_size or (height, width), scale, video=video)
        if filtered_reason:
            filter_stats['filtered'] += 1
            filter_stats['filteredSmall' if filtered_reason == 'small' else 'filteredBlurry'] += 1
            continue
        # 尺寸和清晰度都过了，再退回检测器确认"这张脸还像不像脸"；
        # 糊成一团、后脑勺、耳朵在这里被拦下，不再生成特征、不写缓存。
        gate_side = min(quality['minSide'], quality['width'], quality['height'])
        gate_score = crop_face_score(detector, frame, face)
        gate_limit = CROP_GATE_SCORE_SMALL if gate_side < CROP_GATE_SMALL_SIDE else CROP_GATE_SCORE
        if video:
            gate_limit = VIDEO_CROP_GATE_SCORE_SMALL if gate_side < CROP_GATE_SMALL_SIDE else VIDEO_CROP_GATE_SCORE
        if gate_score < gate_limit:
            filter_stats['filtered'] += 1
            filter_stats['filteredBlurry'] += 1
            continue
        try:
            aligned = recognizer.alignCrop(frame, face)
            feature = recognizer.feature(aligned).reshape(-1).astype(float).tolist()
            # 检测框和尺寸都是检测图坐标，还原到原图坐标，供前端裁剪真实预览用。
            box = [float(value / scale) for value in face[:4]] if scale != 1.0 else [float(value) for value in face[:4]]
            item = {
                'box': box,
                'score': float(face[-1]),
                'embedding': feature,
                'quality': {
                    'width': round(quality['width'] / scale, 2) if scale != 1.0 else quality['width'],
                    'height': round(quality['height'] / scale, 2) if scale != 1.0 else quality['height'],
                    'minSide': round(quality['minSide'] / scale, 2) if scale != 1.0 else quality['minSide'],
                    'requiredMinSide': quality['requiredMinSide'],
                    'sharpness': quality['sharpness'],
                },
            }
            if frame_index is not None:
                item['frameIndex'] = int(frame_index)
            if time_ms is not None:
                item['timeMs'] = float(time_ms)
            output.append(item)
        except cv2.error:
            filter_stats['embeddingErrors'] += 1
            continue
    filter_stats['accepted'] = len(output)
    return output, filter_stats


def analyze_image(path, detector, recognizer):
    image, source = read_image(path)
    original_size = image.shape[:2]
    frame, scale = _resize_for_detection(image)
    faces, filter_stats = detect(frame, detector, recognizer, scale=scale, original_size=original_size)
    return {'state': 'ok', 'faces': faces, 'filterStats': filter_stats,
            'width': original_size[1], 'height': original_size[0], 'decodedFrom': source}


def analyze_video(path, detector, recognizer, max_frames, video_detector=None):
    capture = cv2.VideoCapture(str(path))
    if not capture.isOpened():
        raise PipelineError('unreadable', '视频无法打开')
    detector = video_detector or detector
    count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
    if count <= 0:
        indices = list(range(max_frames))
    else:
        indices = sorted(set(np.linspace(0, max(0, count - 1), min(max_frames, count), dtype=int).tolist()))
    faces = []
    filter_stats = _empty_filter_stats()
    for index in indices:
        capture.set(cv2.CAP_PROP_POS_FRAMES, int(index))
        ok, frame = capture.read()
        if not ok or frame is None:
            continue
        time_ms = (index / fps * 1000.0) if fps > 0 else None
        original_size = frame.shape[:2]
        frame, scale = _resize_for_detection(frame)
        sampled_faces, sampled_stats = detect(frame, detector, recognizer, index, time_ms, scale=scale, original_size=original_size, video=True)
        faces.extend(sampled_faces)
        for key, value in sampled_stats.items():
            filter_stats[key] += value
    capture.release()
    return {'state': 'ok', 'faces': faces, 'filterStats': filter_stats,
            'frameCount': count, 'fps': fps, 'sampledFrames': len(indices), 'decodedFrom': 'video'}


def run_worker():
    detector, recognizer = detector_and_recognizer()
    video_detector, _ = detector_and_recognizer(VIDEO_SCORE_THRESHOLD)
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
        try:
            target = Path(task.get('path') or '')
            if not target.is_file():
                result = {'state': 'error', 'faces': [], 'error': '文件不存在'}
            elif target.suffix.lower() in VIDEO_EXTENSIONS:
                result = analyze_video(target, detector, recognizer, max(1, int(task.get('maxVideoFrames') or 16)), video_detector)
            elif target.suffix.lower() in IMAGE_EXTENSIONS:
                result = analyze_image(target, detector, recognizer)
            else:
                result = {'state': 'error', 'faces': [], 'error': '不支持的媒体格式'}
        except PipelineError as exc:
            result = {'state': exc.state, 'faces': [], 'error': str(exc)}
        except Exception as exc:
            result = {'state': 'error', 'faces': [], 'error': str(exc)}
        sys.stdout.write(json.dumps({'id': task_id, 'result': result}, ensure_ascii=False, separators=(',', ':')) + '\n')
        sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('path', nargs='?')
    parser.add_argument('--max-video-frames', type=int, default=16)
    parser.add_argument('--worker', action='store_true')
    args = parser.parse_args()
    if args.worker:
        run_worker()
        return
    if not args.path:
        error('usage', '缺少文件路径参数')
    target = Path(args.path)
    if not target.is_file():
        error('unreadable', '文件不存在')
    try:
        detector, recognizer = detector_and_recognizer()
        if target.suffix.lower() in VIDEO_EXTENSIONS:
            video_detector, _ = detector_and_recognizer(VIDEO_SCORE_THRESHOLD)
            result = analyze_video(target, detector, recognizer, max(1, args.max_video_frames), video_detector)
        elif target.suffix.lower() in IMAGE_EXTENSIONS:
            result = analyze_image(target, detector, recognizer)
        else:
            error('unsupported', '不支持的媒体格式')
    except PipelineError as exc:
        error(exc.state, exc.message)
    print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))


if __name__ == '__main__':
    main()




