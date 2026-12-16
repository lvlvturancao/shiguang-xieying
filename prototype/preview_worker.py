"""常驻预览生成进程。

每次生成缩略图都重启解释器并重新导入 OpenCV 大约要 270ms，是缩略图慢的主要原因。
这里改成一条常驻进程：从 stdin 逐行读 JSON 请求，处理完把结果写成一行 JSON 回给 Node，
解释器与 OpenCV 只加载一次。多进程并行由 Node 端控制，每个进程内部单线程解码，避免争抢。
"""
import json
import sys
from pathlib import Path

import cv2
import numpy as np

RAW_EXTENSIONS = {'.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw'}
VIDEO_EXTENSIONS = {'.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.m2ts', '.mts', '.ts', '.mpg', '.mpeg', '.flv', '.3gp', '.vob', '.rmvb', '.rm'}
# OpenCV 解不了 HEIF/AVIF/TIFF 这些容器，统一走 Pillow；Pillow 11+ 自带 AVIF 解码。
PILLOW_EXTENSIONS = {'.heic', '.heif', '.hif', '.avif', '.tif', '.tiff'}


def read_raw(src):
    import rawpy
    with rawpy.imread(str(src)) as raw:
        rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=True, output_bps=8, half_size=True)
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


def read_video(src, frame_index):
    capture = cv2.VideoCapture(str(src))
    total = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    # 很多片子开头是黑场或台标，直接取首帧会得到一张近乎全黑的图。
    # 这里按“指定帧 → 5% 处 → 首帧”的顺序试，遇到有画面的帧就用它。
    candidates = []
    if frame_index and frame_index > 0:
        candidates.append(frame_index)
    if total > 20:
        candidates.append(int(total * 0.05))
    candidates.append(0)
    fallback = None
    for index in candidates:
        capture.set(cv2.CAP_PROP_POS_FRAMES, max(0, index))
        ok, image = capture.read()
        if not ok or image is None:
            continue
        if fallback is None:
            fallback = image
        if float(image.std()) > 8.0:
            capture.release()
            return image
    capture.release()
    if fallback is None:
        raise RuntimeError('无法读取视频封面帧')
    return fallback


def read_pillow(src):
    # OpenCV 不带 HEIF/AVIF/TIFF 解码器，必须借 Pillow；HEIC 还要额外注册 pillow-heif。
    from PIL import Image
    if src.suffix.lower() in {'.heic', '.heif', '.hif'}:
        try:
            import pillow_heif
            pillow_heif.register_heif_opener()
        except Exception:
            pass
    with Image.open(str(src)) as image:
        if image.mode not in ('RGB', 'L'):
            image = image.convert('RGB')
        rgb = np.asarray(image)
    if rgb.ndim == 2:
        return cv2.cvtColor(rgb, cv2.COLOR_GRAY2BGR)
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


def read_common(src, max_side):
    # 大图先用 1/4 降采样解码，省掉一半以上的解码开销；降采样后仍够大就直接用，
    # 只有原图本来就小于目标尺寸时才补一次全量解码，保证小图不被放大糊掉。
    reduced = cv2.imread(str(src), cv2.IMREAD_REDUCED_COLOR_4)
    if reduced is not None:
        if max_side <= 0 or max(reduced.shape[:2]) >= max_side:
            return reduced
        image = cv2.imread(str(src), cv2.IMREAD_COLOR)
        if image is not None:
            return image
        return reduced
    image = cv2.imread(str(src), cv2.IMREAD_COLOR)
    if image is None:
        raise RuntimeError('无法读取图片')
    return image


def load_image(src, frame_index, max_side):
    suffix = src.suffix.lower()
    if suffix in RAW_EXTENSIONS:
        return read_raw(src)
    if suffix in VIDEO_EXTENSIONS:
        return read_video(src, frame_index)
    if suffix in PILLOW_EXTENSIONS:
        return read_pillow(src)
    return read_common(src, max_side)


def resize(image, max_side):
    if max_side <= 0:
        return image
    height, width = image.shape[:2]
    longest = max(height, width)
    if longest <= max_side:
        return image
    scale = max_side / longest
    return cv2.resize(image, (max(1, int(width * scale)), max(1, int(height * scale))), interpolation=cv2.INTER_AREA)


def handle(request):
    source = Path(request['src'])
    out = Path(request['out'])
    frame_index = int(request.get('frame') or 0)
    max_side = int(request.get('maxSide') or 0)
    image = resize(load_image(source, frame_index, max_side), max_side)
    out.parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(out), image, [cv2.IMWRITE_JPEG_QUALITY, 82, cv2.IMWRITE_JPEG_OPTIMIZE, 1]):
        raise RuntimeError('无法写入预览缓存')


def load_full_image(src, frame_index):
    """人脸坐标是原图像素，必须整幅解码；不能走 read_common 的 1/4 降采样（坐标会对不上）。"""
    suffix = src.suffix.lower()
    if suffix in RAW_EXTENSIONS:
        return read_raw(src)
    if suffix in VIDEO_EXTENSIONS:
        return read_video(src, frame_index)
    if suffix in PILLOW_EXTENSIONS:
        return read_pillow(src)
    image = cv2.imread(str(src), cv2.IMREAD_COLOR)
    if image is None:
        raise RuntimeError('无法读取图片')
    return image


def handle_crop(request):
    """人脸小图：以前每张脸都要新起一个解释器（约 270ms），160 张人脸就是一分钟。
    这里复用常驻进程，只在需要的区域外扩 25% 后裁剪。"""
    source = Path(request['src'])
    out = Path(request['out'])
    frame_index = int(request.get('frame') or 0)
    box = [float(value) for value in (request.get('box') or [])]
    if len(box) < 4:
        raise RuntimeError('缺少人脸区域')
    image = load_full_image(source, frame_index)
    x, y, width, height = box[:4]
    pad = max(10, int(max(width, height) * 0.25))
    left = max(0, int(x) - pad)
    top = max(0, int(y) - pad)
    right = min(image.shape[1], int(x + width) + pad)
    bottom = min(image.shape[0], int(y + height) + pad)
    crop = image[top:bottom, left:right]
    if crop.size == 0:
        raise RuntimeError('人脸区域超出图像范围')
    out.parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(out), crop, [cv2.IMWRITE_JPEG_QUALITY, 90]):
        raise RuntimeError('无法写入人脸预览')


def main():
    cv2.setNumThreads(1)
    # 预热一次编解码器，让第一张图不再承担初始化成本。
    np.zeros((8, 8, 3), dtype=np.uint8)
    for line in sys.stdin.buffer:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line.decode('utf-8'))
            request_id = request.get('id')
            if request.get('op') == 'crop':
                handle_crop(request)
            else:
                handle(request)
            reply = {'id': request_id, 'ok': True}
        except Exception as error:  # noqa: BLE001 - 单张失败不能拖垮整条常驻进程
            reply = {'id': request_id, 'ok': False, 'error': str(error)}
        sys.stdout.write(json.dumps(reply, ensure_ascii=False) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
