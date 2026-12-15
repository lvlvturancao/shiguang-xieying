"""批量读取媒体分辨率。

只读文件头，不做整图解码：JPEG/PNG/WebP/TIFF/HEIC 走 Pillow，RAW 走 rawpy，
视频走 OpenCV 的容器信息。供“清晰度筛选”给索引补 width/height 用。

用法：media_dims.py <任务文件.json> <结果文件.jsonl>
任务文件是 [{"p": 绝对路径}, ...]，结果文件逐行 {"p","w","h"}，读不到时 w/h 为 0。
"""
import json
import sys
from pathlib import Path

RAW_EXTENSIONS = {'.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw'}
VIDEO_EXTENSIONS = {'.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.m2ts', '.mts', '.ts', '.mpg', '.mpeg', '.flv', '.3gp', '.vob', '.rmvb', '.rm'}


def video_dims(src):
    import cv2
    capture = cv2.VideoCapture(str(src))
    try:
        width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    finally:
        capture.release()
    return width, height


def heif_dims(src):
    """HEIC/HEIF/AVIF：Pillow 默认读不了，直接找 ISOBMFF 里的 ispe 盒子取尺寸。"""
    best = (0, 0)
    try:
        with open(src, 'rb') as handle:
            data = handle.read(512 * 1024)
    except Exception:  # noqa: BLE001
        return best
    index = data.find(b'ispe')
    while index != -1:
        if index + 16 <= len(data):
            width = int.from_bytes(data[index + 8:index + 12], 'big')
            height = int.from_bytes(data[index + 12:index + 16], 'big')
            if 0 < width < 100000 and 0 < height < 100000 and width * height > best[0] * best[1]:
                best = (width, height)
        index = data.find(b'ispe', index + 4)
    return best


def image_dims(src, ext):
    try:
        from PIL import Image
        with Image.open(str(src)) as image:
            width, height = image.size
        if width and height:
            return int(width), int(height)
    except Exception:  # noqa: BLE001 - 换下一种解码器继续尝试
        pass
    if ext in ('.heic', '.heif', '.avif'):
        width, height = heif_dims(src)
        if width and height:
            return width, height
    if ext in RAW_EXTENSIONS:
        try:
            import rawpy
            with rawpy.imread(str(src)) as raw:
                height, width = raw.raw_image.shape[:2]
            if width and height:
                return int(width), int(height)
        except Exception:  # noqa: BLE001
            pass
    try:
        import cv2
        image = cv2.imread(str(src), cv2.IMREAD_REDUCED_COLOR_8)
        if image is not None:
            height, width = image.shape[:2]
            return int(width) * 8, int(height) * 8
    except Exception:  # noqa: BLE001
        pass
    return 0, 0


def dims_of(src):
    ext = Path(src).suffix.lower()
    if ext in VIDEO_EXTENSIONS:
        return video_dims(src)
    return image_dims(src, ext)


def main():
    if len(sys.argv) < 3:
        raise SystemExit('用法: media_dims.py <任务文件.json> <结果文件.jsonl>')
    items = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    with open(sys.argv[2], 'w', encoding='utf-8') as handle:
        for item in items:
            src = item.get('p') or ''
            try:
                width, height = dims_of(src)
            except Exception:  # noqa: BLE001 - 单个文件失败不影响整批
                width, height = 0, 0
            handle.write(json.dumps({'p': src, 'w': width, 'h': height}, ensure_ascii=False) + '\n')
    print(json.dumps({'done': len(items)}))


if __name__ == '__main__':
    main()
