"""图片场景分类批处理（CLIP 零样本 + 视觉规则，可拒识）。

用法:
    python classify_batch.py <task.json> [threads]

任务文件: {"paths": ["<abs path>", ...]}

输出（stdout，每行一个 JSON，绝不带路径，避免把图库文件名写进日志）:
    {"i": 12, "c": "food", "s": 0.83, "m": 0.21, "r": "clip"}
    {"i": 13, "err": "read"}
    {"done": true, "total": 100, "seconds": 42.1}

类别: landscape / plant / food / animal / digital / selfie / receipt / card / qrcode / other

相比第一版的三个关键改动：
1. 类别之外单独建模“其它”，模型可以明确拒识，不再把每张图硬塞进 9 个类；
2. 用余弦相似度 + 校准温度做 softmax，要求“最高分够高且与第二名拉开差距”才落类；
3. 二维码/条码、证件、票据、自拍这几个有确定性特征的类别用视觉规则兜底或加严。
"""
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
DATA = ROOT / "prototype" / "data"
DEPS = ROOT / "work" / "python-deps"
if DEPS.is_dir():
    sys.path.insert(0, str(DEPS))

import cv2  # noqa: E402
import numpy as np  # noqa: E402
import onnxruntime as ort  # noqa: E402
from tokenizers import Tokenizer  # noqa: E402

try:
    from PIL import Image
    import pillow_heif
    pillow_heif.register_heif_opener()
except Exception:  # noqa: BLE001
    Image = None

try:
    import rawpy
except Exception:  # noqa: BLE001
    rawpy = None
RAW_EXT = (".cr2", ".cr3", ".nef", ".arw", ".dng", ".raf", ".rw2", ".orf", ".pef", ".srw")

# ---------- 可调参数（用基准集网格搜索得到，改动后需重新标定） ----------
SCALE = float(os.environ.get("SGY_CLIP_SCALE", "22"))       # 余弦相似度→概率的温度
ABS_MIN = float(os.environ.get("SGY_CLIP_ABS", "0.12"))     # 最高类别概率下限
MARGIN = float(os.environ.get("SGY_CLIP_MARGIN", "0.02"))   # 与第二名的概率差下限
OTHER_MIN = float(os.environ.get("SGY_CLIP_OTHER", "0.40"))  # “其它”概率达到该值即判其它
RULE_GATE = float(os.environ.get("SGY_RULE_GATE", "0.20"))   # 视觉规则生效所需的类别先验
QR_GATE = float(os.environ.get("SGY_QR_GATE", "0.10"))       # 仅检测到结构时二维码所需先验
FACE_MIN = float(os.environ.get("SGY_FACE_MIN", "0.006"))    # 自拍要求的最小人脸面积占比
FACE_BOOST = float(os.environ.get("SGY_FACE_BOOST", "0.05"))  # 大脸占比达到该值可提升为自拍
FACE_PRIOR = float(os.environ.get("SGY_FACE_PRIOR", "0.08"))  # 人脸提升所需的自拍先验
OTHER_ALPHA = float(os.environ.get("SGY_OTHER_ALPHA", "0.35"))  # “其它”里最强负样本的权重

PROMPTS = {
    "landscape": [
        "a landscape photograph of mountains and a lake",
        "a photo of the sea, waves and a sandy beach",
        "a photo of a sunset or sunrise sky over scenery",
        "a photo of a city skyline at night",
        "a photo of a city street with buildings",
        "a photo of a snow covered mountain",
        "a photo of a forest path and trees",
        "a photo of green grassland and hills",
        "a photo of a waterfall in nature",
        "a photo of a desert with sand dunes",
        "an aerial view of a city from above",
        "a photo of a river running through a valley",
        "a photo of an ancient building or temple outdoors",
        "a photo of a temple courtyard with stone steps",
        "a photo of a scenic spot with visitors",
        "a photo of a street with shops and pedestrians",
        "a photo of a lake with boats",
        "a photo of a park with a lake and trees",
        "a photo of a temple gate and courtyard",
        "a photo of a pedestrian street with shops",
        "a photo of stone steps on a hill path",
        "a photo of a town square with visitors",
        "a photo of an old town alley",
        "a photo of a bridge over a river",
        "a photo of a scenic mountain path",
        "a wide shot of countryside fields",
    ],
    "plant": [
        "a close-up photo of a single flower",
        "a photo of a bouquet of flowers",
        "a photo of a potted houseplant",
        "a photo of a garden with blooming flowers",
        "a macro photo of green leaves",
        "a photo of a cactus in a pot",
        "a photo of tree branches and green leaves",
        "a close-up photo of moss and ferns",
        "a photo of a plant on a windowsill",
        "a photo of lotus flowers in a pond",
        "a photo of a bonsai tree",
        "a close-up photo of flower petals",
    ],
    "food": [
        "a photo of a plated meal on a dining table",
        "a photo of a bowl of noodles",
        "a photo of a hamburger and french fries",
        "a photo of sushi on a plate",
        "a photo of a hot pot with vegetables and meat",
        "a photo of a slice of cake or dessert",
        "a photo of a cup of coffee on a table",
        "a photo of fresh fruit in a bowl",
        "a photo of barbecue skewers",
        "a photo of a breakfast with eggs and toast",
        "a photo of dumplings on a plate",
        "a close-up photo of cooked food",
    ],
    "animal": [
        "a photo of a cat",
        "a photo of a dog",
        "a photo of a bird in nature",
        "a photo of a wild mammal such as a tiger or deer",
        "a photo of fish in an aquarium",
        "a close-up photo of an insect",
        "a photo of a horse or a cow in a field",
        "a photo of a zoo animal",
        "a photo of a pet lying on a sofa",
        "a photo of a panda",
        "a photo of a squirrel or rabbit",
        "a photo of swans or ducks on water",
        "a photo of a peacock",
    ],
    "digital": [
        "a photo of a laptop computer on a desk",
        "a photo of a desktop computer setup with a monitor",
        "a photo of a digital camera with a lens",
        "a product photo of a smartphone",
        "a photo of a mechanical keyboard",
        "a photo of headphones",
        "a photo of a smartwatch",
        "a photo of a game console and controller",
        "a photo of cables, chargers and computer accessories",
        "a photo of a drone",
        "a photo of a tablet computer",
        "a photo of a computer mouse and desk accessories",
    ],
    "selfie": [
        "a selfie taken with the front camera at arm's length",
        "a close-up self portrait of a person looking at the camera",
        "a group selfie of several people",
        "a photo of a person smiling close to the camera",
        "a mirror selfie of a person holding a phone",
        "a video call screenshot of a person's face",
        "a close-up portrait of a human face filling the frame",
        "a selfie of a woman",
        "a selfie of a man",
    ],
    "receipt": [
        "a close-up photo of a paper receipt",
        "a photo of an invoice on paper",
        "a photo of a printed A4 document page",
        "a photo of a bank statement",
        "a photo of a handwritten note on paper",
        "a photo of a tax form or official paper",
        "a photo of a paper ticket stub",
        "a scanned document with text",
    ],
    "card": [
        "a photo of a national identity card",
        "a close-up photo of a bank card",
        "a photo of a business card",
        "a photo of a driver license",
        "a photo of a membership or transit card",
        "a photo of a credit card lying on a table",
        "a photo of an ID badge",
    ],
    "qrcode": [
        "a photo of a QR code printed on paper",
        "a QR code displayed on a phone screen",
        "a barcode label on a product",
        "a photo of a QR code poster",
        "a close-up of a barcode on packaging",
        "a screenshot of a QR code",
    ],
}

# “其它”：不是上面九类的东西。有它，模型才有“说不”的能力。
NEGATIVES = [
    "a screenshot of a phone app interface",
    "a screenshot of a chat conversation",
    "a photo of a page full of text",
    "a photo of an indoor room with furniture",
    "a photo of a bedroom",
    "a photo of a kitchen or bathroom",
    "a close-up photo of a household object on a table",
    "a photo of clothes or shoes lying around",
    "a photo of a blurred accidental shot",
    "a photo of a ceiling, wall corner or doorway",
    "a close-up photo of a tool or gadget part",
    "a photo of a cardboard box or packaging",
    "a photo of a computer screen showing a document",
    "a photo of a whiteboard with handwriting",
    "a photo of a chart or diagram",
    "a photo of a toy figurine on a desk",
    "a photo of a stage with audio equipment and lights",
    "a photo of a stage performance with costumes",
    "a dinosaur or animal statue in a park",
    "a photo of a plain wall or ceiling corner",
    "a photo of a restaurant interior with people sitting",
]

NAMES = list(PROMPTS)
PROMPT_VERSION = hashlib.sha1(
    json.dumps({"p": PROMPTS, "n": NEGATIVES, "v": 2}, sort_keys=True, ensure_ascii=False).encode("utf-8")
).hexdigest()[:12]
CACHE = DATA / "clip-text-prototypes-v2.json"

PRE = json.loads((MODELS / "clip-preprocessor.json").read_text(encoding="utf-8"))
SIZE = PRE.get("size", {}).get("shortest_edge") or PRE.get("crop_size", 224)
MEAN = np.array(PRE.get("image_mean", [0.48145466, 0.4578275, 0.40821073]), dtype=np.float32)
STD = np.array(PRE.get("image_std", [0.26862954, 0.26130258, 0.27577711]), dtype=np.float32)


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def session(name, threads=2):
    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, threads)
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(MODELS / name), options, providers=["CPUExecutionProvider"])


def prototypes():
    """文本原型：类别原型 + 一组“其它”原型；优先读缓存。"""
    if CACHE.is_file():
        try:
            cached = json.loads(CACHE.read_text(encoding="utf-8"))
            if cached.get("version") == PROMPT_VERSION:
                return np.array(cached["protos"], dtype=np.float32), np.array(cached["negatives"], dtype=np.float32)
        except Exception:
            pass
    text_session = session("clip-text-fp32.onnx", 2)
    tokenizer = Tokenizer.from_file(str(MODELS / "clip-tokenizer.json"))
    tokenizer.enable_truncation(max_length=77)
    tokenizer.enable_padding(length=77)

    def encode(prompts):
        encoded = tokenizer.encode_batch(prompts)
        ids = np.array([item.ids for item in encoded], dtype=np.int64)
        mask = np.array([item.attention_mask for item in encoded], dtype=np.int64)
        inputs = {tensor.name: value for tensor, value in zip(text_session.get_inputs(), [ids, mask])}
        out = text_session.run(None, inputs)[0]
        return out / np.linalg.norm(out, axis=1, keepdims=True)

    flat, owner = [], []
    for index, name in enumerate(NAMES):
        for prompt in PROMPTS[name]:
            flat.append(prompt)
            owner.append(index)
    vectors = encode(flat)
    protos = np.zeros((len(NAMES), vectors.shape[1]), dtype=np.float32)
    for index in range(len(NAMES)):
        protos[index] = vectors[np.array(owner) == index].mean(axis=0)
    protos /= np.linalg.norm(protos, axis=1, keepdims=True)
    negatives = encode(NEGATIVES)
    negatives /= np.linalg.norm(negatives, axis=1, keepdims=True)
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(json.dumps({
            "version": PROMPT_VERSION, "names": NAMES,
            "protos": protos.tolist(), "negatives": negatives.tolist(),
        }), encoding="utf-8")
    except Exception:
        pass
    return protos, negatives


def load_image(path):
    image = cv2.imread(path, cv2.IMREAD_REDUCED_COLOR_4)
    if image is not None and min(image.shape[:2]) >= SIZE:
        return image
    image = cv2.imread(path, cv2.IMREAD_COLOR)
    if image is not None:
        return image
    if Image is not None and str(path).lower().endswith((".heic", ".heif", ".hif", ".avif")):
        try:
            with Image.open(path) as handle:
                handle.draft("RGB", (SIZE * 2, SIZE * 2))
                rgb = np.array(handle.convert("RGB"))
            return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        except Exception:  # noqa: BLE001
            return None
    if rawpy is not None and str(path).lower().endswith(RAW_EXT):
        try:
            with rawpy.imread(path) as raw:
                thumb = raw.extract_thumb()
            if thumb.format == rawpy.ThumbFormat.JPEG:
                return cv2.imdecode(np.frombuffer(thumb.data, np.uint8), cv2.IMREAD_REDUCED_COLOR_4)
            return cv2.cvtColor(thumb.data, cv2.COLOR_RGB2BGR)
        except Exception:  # noqa: BLE001
            return None
    return None


def preprocess(image):
    height, width = image.shape[:2]
    scale = SIZE / min(height, width)
    if scale < 1:
        image = cv2.resize(image, (max(SIZE, int(round(width * scale))), max(SIZE, int(round(height * scale)))), interpolation=cv2.INTER_AREA)
    height, width = image.shape[:2]
    if height < SIZE or width < SIZE:
        image = cv2.copyMakeBorder(image, 0, max(0, SIZE - height), 0, max(0, SIZE - width), cv2.BORDER_REPLICATE)
        height, width = image.shape[:2]
    top, left = (height - SIZE) // 2, (width - SIZE) // 2
    image = image[top:top + SIZE, left:left + SIZE]
    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    rgb = (rgb - MEAN) / STD
    return np.transpose(rgb, (2, 0, 1))[None].astype(np.float32)


def _readable(text):
    """解码结果像不像真实二维码/条码内容（排除文字表格被误识别成二维码的乱码）。"""
    text = (text or "").strip()
    if len(text) < 4 or len(text) > 400:
        return False
    printable = sum(ch.isprintable() for ch in text) / len(text)
    return printable > 0.95


class Rules:
    """确定性视觉规则：二维码/条码、证件、票据、人脸占比。"""
    def __init__(self):
        self.qr = cv2.QRCodeDetector()
        self.barcode = cv2.barcode.BarcodeDetector() if hasattr(cv2, "barcode") else None
        try:
            self.faces = cv2.FaceDetectorYN.create(str(MODELS / "yunet.onnx"), "", (320, 320), 0.7, 0.3, 5000)
        except Exception:  # noqa: BLE001
            self.faces = None

    def qr_score(self, image):
        """2=能解码的二维码/条码，1=检测到结构，0=没有。"""
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        height, width = gray.shape[:2]
        scale = 800 / max(height, width)
        if scale < 1:
            gray = cv2.resize(gray, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA)
        try:
            text, points, _ = self.qr.detectAndDecode(gray)
            if points is not None and self._plausible(points, gray.shape):
                return 2 if _readable(text) else 1
        except Exception:  # noqa: BLE001
            pass
        if self.barcode is not None:
            try:
                found, info, points, _ = self.barcode.detectAndDecode(gray)
                if found and (points is None or self._plausible(points, gray.shape)):
                    return 2 if any(_readable(str(item)) for item in info) else 1
            except Exception:  # noqa: BLE001
                pass
        return 0

    @staticmethod
    def _plausible(points, shape):
        """二维码在画面里应占合理面积、四边近似方形，排除文字表格造成的误检。"""
        quad = np.array(points, dtype=np.float32).reshape(-1, 2)
        if len(quad) < 4:
            return False
        qr_area = float(cv2.contourArea(quad))
        frame = float(shape[0] * shape[1])
        if not (0.004 <= qr_area / frame <= 0.85):
            return False
        sides = [float(np.linalg.norm(quad[(i + 1) % 4] - quad[i])) for i in range(4)]
        if min(sides) <= 1:
            return False
        return max(sides) / min(sides) <= 2.6

    @staticmethod
    def paper_like(image):
        """白底、低饱和、横向文本行结构 → 票据/文件。"""
        small = cv2.resize(image, (480, int(480 * image.shape[0] / image.shape[1])), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        value, sat = hsv[:, :, 2], hsv[:, :, 1]
        white = float(((value > 185) & (sat < 55)).mean())
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        edges = cv2.Canny(gray, 60, 160)
        density = float(edges.mean()) / 255.0
        rows = (edges.sum(axis=1) / 255.0) > (small.shape[1] * 0.01)
        text_rows = float(rows.mean())
        return white > 0.42 and 0.006 < density < 0.16 and text_rows > 0.14

    @staticmethod
    def card_like(image):
        """标准卡片比例 + 白/浅底占多数 + 文本边缘。"""
        height, width = image.shape[:2]
        ratio = width / max(1, height)
        if not ((1.45 <= ratio <= 1.75) or (0.56 <= ratio <= 0.70)):
            return False
        small = cv2.resize(image, (480, int(480 * height / width)), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        value, sat = hsv[:, :, 2], hsv[:, :, 1]
        light = float(((value > 165) & (sat < 70)).mean())
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        density = float(cv2.Canny(gray, 60, 160).mean()) / 255.0
        return light > 0.38 and 0.004 < density < 0.15

    def face_ratio(self, image):
        if self.faces is None:
            return 0.0
        height, width = image.shape[:2]
        scale = 480 / max(height, width)
        small = cv2.resize(image, (int(width * scale), int(height * scale))) if scale < 1 else image
        try:
            self.faces.setInputSize((small.shape[1], small.shape[0]))
            _, faces = self.faces.detect(small)
        except Exception:  # noqa: BLE001
            return 0.0
        if faces is None or not len(faces):
            return 0.0
        area = small.shape[0] * small.shape[1]
        return float(max(face[2] * face[3] for face in faces)) / area


def other_prototype(negatives):
    """把负样本压成一个“其它”原型。

    逐条取最大值会让“其它”的相似度虚高（21 条里总有一条碰巧像），
    导致大量正常照片被判成其它；纯均值又会让“舞台/雕像/白墙”这类具体干扰项失去力度。
    折中：均值为主，掺入一部分最强负样本的增量（α 可调）。
    """
    proto = negatives.mean(axis=0)
    proto = proto / (np.linalg.norm(proto) or 1)
    return proto


def other_similarity(feature, negatives, alpha=OTHER_ALPHA):
    mean_sim = float(other_prototype(negatives) @ feature)
    max_sim = float((negatives @ feature).max())
    return mean_sim + alpha * (max_sim - mean_sim)


def probabilities(feature, protos, negatives, scale=None, other_min=None):
    """余弦相似度 → 温度 softmax，返回 (九类概率, 其它概率)。"""
    sims = protos @ feature
    other = other_similarity(feature, negatives)
    logits = np.concatenate([sims, [other]]) * (SCALE if scale is None else scale)
    logits = logits - logits.max()
    probs = np.exp(logits)
    probs /= probs.sum()
    return probs[:-1], float(probs[-1])


def decide(feature, protos, negatives):
    """返回 (类别, 概率, 来源)。"""
    class_probs, other_prob = probabilities(feature, protos, negatives)
    order = np.argsort(class_probs)[::-1]
    best, second = int(order[0]), int(order[1])
    best_p, second_p = float(class_probs[best]), float(class_probs[second])
    if other_prob >= OTHER_MIN and other_prob >= best_p:
        return "other", round(other_prob, 4), "clip"
    if best_p < ABS_MIN or (best_p - second_p) < MARGIN:
        return "other", round(best_p, 4), "clip"
    return NAMES[best], round(best_p, 4), "clip"


def main():
    task_file = Path(sys.argv[1])
    threads = int(sys.argv[2]) if len(sys.argv) > 2 else 4
    task = json.loads(task_file.read_text(encoding="utf-8"))
    paths = task.get("paths") or []
    started = time.perf_counter()
    protos, negatives = prototypes()
    vision = session("clip-vision-quantized.onnx", 2)
    input_name = vision.get_inputs()[0].name
    rules = Rules()

    def classify(index):
        path = paths[index]
        try:
            image = load_image(path)
            if image is None:
                emit({"i": index, "err": "read"})
                return
            height, width = image.shape[:2]
            scale = SIZE / min(height, width)
            work = cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA) if scale < 1 else image
            crop = preprocess(work)
            feature = vision.run(None, {input_name: crop})[0][0]
            feature = (feature / (np.linalg.norm(feature) or 1)).astype(np.float32)
            label, score, source = decide(feature, protos, negatives)
            class_probs, other_prob = probabilities(feature, protos, negatives)
            # 规则只在 CLIP 也“觉得像”时生效，避免把普通横幅照片误判成证件
            qr = rules.qr_score(image)
            face = 0.0
            if qr == 2 or (qr == 1 and class_probs[NAMES.index("qrcode")] >= QR_GATE):
                label, score, source = "qrcode", 0.99 if qr == 2 else 0.9, "qr"
            elif qr == 0 and class_probs[NAMES.index("card")] >= RULE_GATE and rules.card_like(image):
                label, score, source = "card", 0.9, "rule"
            elif qr == 0 and class_probs[NAMES.index("receipt")] >= RULE_GATE and rules.paper_like(image):
                label, score, source = "receipt", 0.9, "rule"
            else:
                # 自拍：大脸占比是确定信号，小脸/无脸则降级
                face = rules.face_ratio(image)
                selfie_i = NAMES.index("selfie")
                selfie_p = float(class_probs[selfie_i])
                ranked = list(np.argsort(class_probs)[::-1])
                if face >= FACE_BOOST and selfie_p >= FACE_PRIOR and ranked.index(selfie_i) < 3 and label != "selfie":
                    label, score, source = "selfie", round(selfie_p, 4), "face"
                elif label == "selfie" and face < FACE_MIN:
                    order = [NAMES[i] for i in np.argsort(class_probs)[::-1] if NAMES[i] != "selfie"]
                    label, score, source = (order[0], round(min(score, float(class_probs.max())), 4), "clip")
            emit({"i": index, "c": label, "s": score, "r": source})
        except Exception:
            emit({"i": index, "err": "fail"})

    with ThreadPoolExecutor(max_workers=max(1, threads)) as pool:
        list(pool.map(classify, range(len(paths))))

    emit({"done": True, "total": len(paths), "seconds": round(time.perf_counter() - started, 1)})


if __name__ == "__main__":
    main()
