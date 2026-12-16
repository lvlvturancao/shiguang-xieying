"""下载并压缩原型素材（仅用于 UI 设计稿，来源为本地生成的临时素材图）"""
import os, sys, urllib.request
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "work" / "python-deps"))
import cv2

OUT = str(Path(__file__).resolve().parent / "assets")
os.makedirs(OUT, exist_ok=True)

URLS = {
    "m01-street.jpg": "https://aka.doubaocdn.com/s/4N6bqC6BXo",
    "m02-lake.jpg": "https://aka.doubaocdn.com/s/TRm5wp2QiS",
    "m03-ramen.jpg": "https://aka.doubaocdn.com/s/rh0MWHsGJc",
    "m04-coffee.jpg": "https://aka.doubaocdn.com/s/ep88hWdd42",
    "m05-cat.jpg": "https://aka.doubaocdn.com/s/1rLcs754rx",
    "m06-portrait.jpg": "https://aka.doubaocdn.com/s/7XLsvJyK2F",
    "m07-camera.jpg": "https://aka.doubaocdn.com/s/JofBpSGUSY",
    "m08-sakura.jpg": "https://aka.doubaocdn.com/s/c4Tr2Xqzrp",
    "m09-books.jpg": "https://aka.doubaocdn.com/s/2YFGQuuuVO",
    "m10-concrete.jpg": "https://aka.doubaocdn.com/s/LN6Q6Itdjk",
}

for name, url in URLS.items():
    tmp = os.path.join(OUT, "_raw_" + name)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=40) as r, open(tmp, "wb") as f:
            f.write(r.read())
        img = cv2.imread(tmp)
        if img is None:
            print(name, "解码失败")
            continue
        h, w = img.shape[:2]
        target_w = 560
        img = cv2.resize(img, (target_w, int(round(h * target_w / w))), interpolation=cv2.INTER_AREA)
        cv2.imwrite(os.path.join(OUT, name), img, [cv2.IMWRITE_JPEG_QUALITY, 80])
        os.remove(tmp)
        size = os.path.getsize(os.path.join(OUT, name))
        print(f"{name} {img.shape[1]}x{img.shape[0]} {size // 1024}KB")
    except Exception as exc:
        print(name, "失败", exc)
