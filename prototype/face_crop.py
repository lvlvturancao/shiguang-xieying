import sys, cv2
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from image_io import imread_bgr

RAW_EXTENSIONS = {'.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw'}
VIDEO_EXTENSIONS = {'.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v'}
src = Path(sys.argv[1]); x, y, w, h = [float(v) for v in sys.argv[2:6]]; out = Path(sys.argv[6])
frame_index = int(float(sys.argv[7])) if len(sys.argv) > 7 else 0
if src.suffix.lower() in RAW_EXTENSIONS:
    import rawpy
    with rawpy.imread(str(src)) as raw:
        rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=True, output_bps=8, half_size=True)
    img = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
elif src.suffix.lower() in VIDEO_EXTENSIONS:
    cap = cv2.VideoCapture(str(src)); cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, frame_index)); ok, img = cap.read(); cap.release()
    if not ok or img is None: raise SystemExit('无法读取视频人脸帧')
else:
    img = imread_bgr(src)
if img is None: raise SystemExit('无法读取图片')
pad = max(10, int(max(w, h) * 0.25)); left = max(0, int(x) - pad); top = max(0, int(y) - pad)
right = min(img.shape[1], int(x + w) + pad); bottom = min(img.shape[0], int(y + h) + pad)
crop = img[top:bottom, left:right]
out.parent.mkdir(parents=True, exist_ok=True)
if crop.size == 0 or not cv2.imwrite(str(out), crop, [cv2.IMWRITE_JPEG_QUALITY, 90]): raise SystemExit('无法写入人脸预览')
