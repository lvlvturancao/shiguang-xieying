"""统一的图片解码入口。

OpenCV 的 imread 不认 AVIF/HEIC（当前的 opencv 5.0 构建没有 libavif），
但运行时里已经带了 pillow-heif，可以解 AVIF/HEIC。人脸管线统一走这里，
避免每个脚本各自 cv2.imread 时把整批 .avif 都当成“无法读取”。
"""
from pathlib import Path

import cv2
import numpy as np

try:  # Pillow 是可选依赖：缺了也不该让主流程起不来
    from PIL import Image
except Exception:  # noqa: BLE001
    Image = None

if Image is not None:
    try:
        import pillow_heif

        pillow_heif.register_heif_opener()
    except Exception:  # noqa: BLE001
        pass

HEIF_EXTENSIONS = {'.avif', '.heic', '.heif', '.hif'}
# 这些 flag 只影响“先按缩小尺寸解一次”的省内存策略，回退时用全尺寸 COLOR。
REDUCED_FLAGS = {
    cv2.IMREAD_REDUCED_COLOR_2: 2,
    cv2.IMREAD_REDUCED_COLOR_4: 4,
    cv2.IMREAD_REDUCED_COLOR_8: 8,
}


def _pillow_decode(path: Path, scale: int = 1):
    if Image is None:
        return None
    try:
        with Image.open(str(path)) as handle:
            if scale > 1:
                width, height = handle.size
                # draft 对 HEIF 无效，直接自己按比例缩，够检测用又不占大内存
                handle = handle.convert('RGB')
                handle = handle.resize((max(1, width // scale), max(1, height // scale)))
            rgb = np.array(handle.convert('RGB'))
        return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    except Exception:  # noqa: BLE001
        return None


def imread_bgr(path, flags=cv2.IMREAD_COLOR):
    """读成 BGR ndarray；失败返回 None。AVIF/HEIC 走 Pillow 回退。"""
    target = Path(path)
    scale = REDUCED_FLAGS.get(flags, 1)
    attempts = [flags] if scale == 1 else [flags, cv2.IMREAD_COLOR]
    for flag in attempts:
        try:
            image = cv2.imread(str(target), flag)
        except Exception:  # noqa: BLE001
            image = None
        if image is not None:
            return image
    if Image is not None and target.suffix.lower() in HEIF_EXTENSIONS:
        return _pillow_decode(target, scale)
    return None
