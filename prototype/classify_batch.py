"""图片场景分类批处理（CLIP 零样本 + 视觉规则，可拒识）。

用法:
    python classify_batch.py <task.json> [threads]

任务文件: {"paths": ["<abs path>", ...]}

输出（stdout，每行一个 JSON，绝不带路径，避免把图库文件名写进日志）:
    {"i": 12, "c": "food", "s": 0.83, "m": 0.21, "r": "clip"}
    {"i": 13, "err": "read"}
    {"done": true, "total": 100, "seconds": 42.1}

类别: landscape / plant / food / animal / digital / person / selfie / group / anime / art / architecture / scan / receipt / card / qrcode / other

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
# 大类（风景这类“一整个画面都是它”的类别）第二名常常是建筑/植物，概率差天然很小。
# 给这类单独放宽差距门槛，避免明明是高置信风景却因为多了一个“建筑”候选掉进其它。
MARGIN_BY_CLASS = {
    "landscape": float(os.environ.get("SGY_LANDSCAPE_MARGIN", "0.006")),
    # 动画截图的“二次元”分常常只比美食/数码高一点点，差距门槛单独放宽
    "anime": float(os.environ.get("SGY_ANIME_DECIDE_MARGIN", "0.01")),
}
# 风景是“整幅画面都是它”的大类，绝对分天然偏低（画面里同时有建筑/植物/人，概率被摊薄）。
# 实测把门槛降到 0.10（乘 CLASS_FACTOR 后约 0.067）这一档，抽检正确率仍有八成以上，
# 因此单独给它一个更低的绝对门槛，其余类别沿用 ABS_MIN。
ABS_BY_CLASS = {
    "landscape": float(os.environ.get("SGY_LANDSCAPE_ABS", "0.10")),
}
# 低分风景兜底时，画面太暗的（舞台、夜间霓虹、烟花）多不是风景，退回“其他”。
LAND_DARK_CUT = float(os.environ.get("SGY_LAND_DARK_CUT", "0.085"))
LAND_DARK_LEVEL = float(os.environ.get("SGY_LAND_DARK_LEVEL", "42"))
OTHER_MIN = float(os.environ.get("SGY_CLIP_OTHER", "0.40"))  # “其它”概率达到该值即判其它
RULE_GATE = float(os.environ.get("SGY_RULE_GATE", "0.20"))   # 视觉规则生效所需的类别先验
QR_GATE = float(os.environ.get("SGY_QR_GATE", "0.10"))       # 仅检测到结构时二维码所需先验
FACE_MIN = float(os.environ.get("SGY_FACE_MIN", "0.006"))    # 自拍要求的最小人脸面积占比
FACE_BOOST = float(os.environ.get("SGY_FACE_BOOST", "0.05"))  # 大脸占比达到该值可提升为自拍
FACE_PRIOR = float(os.environ.get("SGY_FACE_PRIOR", "0.08"))  # 人脸提升所需的自拍先验
SELFIE_FACE_MIN = float(os.environ.get("SGY_SELFIE_FACE_MIN", "0.05"))   # 判定自拍要求的人脸占比
SELFIE_CLIP_MIN = float(os.environ.get("SGY_SELFIE_CLIP_MIN", "0.24"))   # 判定自拍要求的 CLIP 概率
ANIMAL_FACE_MAX = float(os.environ.get("SGY_ANIMAL_FACE_MAX", "0.05"))   # 画面有人脸时不当动物
ANIME_FACE_MAX = float(os.environ.get("SGY_ANIME_FACE_MAX", "0.22"))     # 人脸占比超过该值时不认二次元（画出来的脸也会被检出）
ANIME_GAP = float(os.environ.get("SGY_ANIME_GAP", "0.058"))               # 二次元要明显压过“真人/自拍/合影”，否则是真人照片被画风吸附
ANIME_STRONG = float(os.environ.get("SGY_ANIME_STRONG", "0.15"))         # 二次元分数达到该值即使全是大脸也认（动画近景）
ANIME_RIVAL = float(os.environ.get("SGY_ANIME_RIVAL", "0.13"))           # 二次元分数达到该值就当作“画”，人脸/纸张/合影规则不再改写结论
OTHER_ALPHA = float(os.environ.get("SGY_OTHER_ALPHA", "0.35"))  # “其它”里最强负样本的权重

# 卡证/二维码/票据是“高精度优先”的类别：宁可漏一点，也不要把风景照、墙面、书本塞进去。
# 判定分两条路：有确定性视觉证据（卡片比例/白纸文本/可解码二维码）时 CLIP 只需中等分；
# 没有证据时纯 CLIP 必须明显占优，否则退回“其它”。
GUARD = {
    "card": float(os.environ.get("SGY_CARD_MIN", "0.42")),
    "qrcode": float(os.environ.get("SGY_QRCODE_MIN", "0.40")),
    "receipt": float(os.environ.get("SGY_RECEIPT_MIN", "0.28")),
    "animal": float(os.environ.get("SGY_ANIMAL_MIN", "0.24")),
    "group": float(os.environ.get("SGY_GROUP_MIN", "0.26")),
    "anime": float(os.environ.get("SGY_ANIME_MIN", "0.10")),
    "art": float(os.environ.get("SGY_ART_MIN", "0.24")),
    "architecture": float(os.environ.get("SGY_ARCH_MIN", "0.28")),
    "scan": float(os.environ.get("SGY_SCAN_MIN", "0.26")),
}
GUARD_MARGIN_BY_CLASS = {
    "animal": float(os.environ.get("SGY_ANIMAL_MARGIN", "0.04")),
    "anime": float(os.environ.get("SGY_ANIME_MARGIN", "0.005")),
    "art": float(os.environ.get("SGY_ART_MARGIN", "0.045")),
    "architecture": float(os.environ.get("SGY_ARCH_MARGIN", "0.05")),
    "scan": float(os.environ.get("SGY_SCAN_MARGIN", "0.04")),
}
# 合影：真实检测到 2 张以上、尺寸不太小的人脸；张数过多通常是舞台/人群远景，不算合影
GROUP_FACES_MIN = int(os.environ.get("SGY_GROUP_FACES_MIN", "2"))
GROUP_FACES_MAX = int(os.environ.get("SGY_GROUP_FACES_MAX", "6"))
GROUP_FACE_MIN = float(os.environ.get("SGY_GROUP_FACE_MIN", "0.02"))    # 单人脸面积占比下限，滤掉海边远景的小人
GROUP_AREA_MIN = float(os.environ.get("SGY_GROUP_AREA_MIN", "0.06"))    # 人脸总面积占比下限
# 人物（“人物”页展示的是人物 + 自拍 + 合影全集，这里只分类不是自拍、不够合影条件的照片）。
# CLIP 对“人”这种大类的绝对概率不高（会被十几个类别摊薄），所以配合人脸证据分档：
# 画面里检测到脸（不要求很大）时门槛降低，并把 CLIP 排名前二的人物候选救回来；
# 没有脸时仍按严格门槛，避免风景/静物被“人”吸走。雕塑、二次元即使检出脸也不按人物走。
PERSON_FACE_HINT_AREA = float(os.environ.get("SGY_PERSON_HINT_AREA", "0.0025")) # 有人脸证据的面积下限
PERSON_FACE_PRIOR = float(os.environ.get("SGY_PERSON_FACE_PRIOR", "0.08"))     # 有人脸时的人物先验
PERSON_GUARD_FACE = float(os.environ.get("SGY_PERSON_GUARD_FACE", "0.13"))     # 有人脸时的守卫门槛
PERSON_GUARD_MIN = float(os.environ.get("SGY_PERSON_GUARD", "0.20"))           # 无人脸时的守卫门槛
PERSON_MARGIN = float(os.environ.get("SGY_PERSON_MARGIN", "0.02"))             # 人物与第二名的最小差距
# 有脸证据时（哪怕是游客照里的小脸），人物与“建筑/风景”的分数往往只差一点点，
# 这时人脸本身就是决定性证据，差距门槛单独放宽；没有脸时仍按严格门槛。
PERSON_MARGIN_FACE = float(os.environ.get("SGY_PERSON_MARGIN_FACE", "0.004"))
# 游客照救援：脸占比 >=0.4%（人脸总面积）、人物进前三、分数 >=0.05 即按人物收下
PERSON_RESCUE_AREA = float(os.environ.get("SGY_PERSON_RESCUE_AREA", "0.004"))
PERSON_RESCUE_PRIOR = float(os.environ.get("SGY_PERSON_RESCUE_PRIOR", "0.05"))
# 救援前还要看脸框里有没有肤色：石雕、佛像、海报里的人脸几乎没有肤色色相，
# 真人脸实测 0.33~0.96，白色雕像 0.007，门槛取 0.10 足够分得开。
PERSON_RESCUE_SKIN = float(os.environ.get("SGY_PERSON_RESCUE_SKIN", "0.10"))
GUARD_MARGIN = float(os.environ.get("SGY_GUARD_MARGIN", "0.05"))          # 与第二名的概率差
# 守卫否掉第一候选后允许降级的大类：只放“整幅画面都是它”的风景，
# 否则弱分的食物/数码会把无关照片捡走（实测出现过乌龟、水葫芦被当美食）。
FALLBACK_CLASSES = {"landscape"}
CARD_STRUCT_MIN = float(os.environ.get("SGY_CARD_STRUCT_MIN", "0.26"))    # 有卡片比例证据时的 CLIP 门槛
RECEIPT_STRUCT_MIN = float(os.environ.get("SGY_RECEIPT_STRUCT_MIN", "0.25"))  # 有白纸文本证据时的门槛
SCAN_STRUCT_MIN = float(os.environ.get("SGY_SCAN_STRUCT_MIN", "0.22"))    # 有白纸文本版面证据时的门槛
QR_STRUCT_MIN = float(os.environ.get("SGY_QR_STRUCT_MIN", "0.35"))        # 仅检测到二维码结构时的门槛

PROMPTS = {
    # 风景 = “大场景/户外景致”，含自然风光与城市景观、街景、夜景。
    # 旧版全是具体地貌（雪山、瀑布、沙丘），结果大量普通观光照、城市夜景、公园小景
    # 被建筑/植物挤掉，最后掉进“其他”。这里补上通用构图提示词，让类的“方向”更宽。
    "landscape": [
        "a wide landscape photograph of mountains and a lake",
        "a photo of the sea, waves and a sandy beach",
        "a photo of a sunset or sunrise sky over scenery",
        "a photo of a snow covered mountain",
        "a photo of a forest path and trees",
        "a photo of green grassland and hills",
        "a photo of a waterfall in nature",
        "a photo of a desert with sand dunes",
        "a photo of a river running through a valley",
        "a photo of a lake with boats",
        "a photo of a park with a lake and trees",
        "a photo of a scenic mountain road",
        "a wide shot of countryside fields",
        "a photo of a night sky full of stars",
        "a photo of a tree lined road in autumn",
        "a travel photo of an outdoor scenic spot",
        "a photo of a park or garden path",
        "a photo of a rocky coastline and waves",
        "a photo of a valley with mist",
        "a photo of a scenic lookout point",
        "a photo of a winding mountain road",
        "a photo of a lake reflecting the sky",
        "a wide outdoor view of a city skyline across the water",
        "a photo of a street scene in a town with trees on both sides",
        "a photo of a city at night with lights and reflections",
        "a photo of a bridge over a river at dusk",
        "a photo of a cloudy sky over a city or fields",
        "a photo of a snow covered street and houses",
        "a photo of a riverside promenade with willow trees",
        "a photo of a temple or pavilion seen from a distance",
        "a panoramic view overlooking a city from a viewpoint",
        "a photo of a rural village surrounded by mountains",
        "a photo of a beach with people far away in the distance",
        "a wide view of an outdoor tourist attraction",
        "a photo of a park lawn with trees and a walkway",
        "a photo of a scenic riverside with flowers",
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
        "a close-up photograph of a cat with visible fur and eyes",
        "a photograph of a dog standing or sitting outdoors",
        "a photograph of a bird perched on a branch or flying",
        "a photograph of a wild animal inside a zoo enclosure",
        "a photograph of fish or a turtle swimming underwater",
        "a close-up photograph of an insect on a leaf",
        "a photograph of a horse, cow or sheep in a field",
        "a photograph of a panda eating bamboo",
        "a photograph of a squirrel or rabbit on the ground",
        "a photograph of swans, ducks or geese on water",
        "a photograph of a seal, sea lion or walrus",
        "a wildlife photograph of an animal in nature",
        "a photograph of a pet animal lying indoors",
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
    "person": [
        "a photo of a person",
        "a photo of a person standing",
        "a photo of a person sitting",
        "a photo of a person walking",
        "a photo of a person posing for a photo",
        "a portrait photo of a person",
        "a photo of a person outdoors",
        "a photo of a person indoors",
        "a full body photo of a person",
        "a photo of someone at a tourist spot",
    ],
    "selfie": [
        "a selfie of one person taken at arm's length with the front camera",
        "a close-up self portrait of a single person's face",
        "a mirror selfie of one person holding a phone",
        "a selfie of a young man wearing glasses",
        "a selfie of a woman smiling at the camera",
        "a head and shoulders photo of one person looking at the camera",
        "a selfie taken indoors in a bathroom mirror",
        "a selfie taken outdoors by one person",
    ],
    "receipt": [
        "a close-up photo of a paper receipt",
        "a photo of a shopping receipt on a table",
        "a photo of an invoice on paper",
        "a photo of a paper ticket stub",
        "a photo of a payment slip",
    ],
    "scan": [
        "a scanned page of a printed document",
        "a photo of an A4 paper document on a desk",
        "a photo of a book page filled with text",
        "a photo of a printed contract page",
        "a photo of a handwritten note on paper",
        "a scanned form with blank fields",
        "a photo of a certificate or official paper",
        "a photo of a printed report page with tables",
        "a photo of a resume page",
        "a flat scan of a printed page",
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
    "group": [
        "a group photo of several people posing together",
        "a family photo of many people standing side by side",
        "a group of friends smiling at the camera",
        "a tour group posing in front of a landmark",
        "a team photo of coworkers lined up",
        "a wedding photo with many guests",
        "a photo of a crowd of people looking at the camera",
    ],
    "anime": [
        "an anime illustration of a cartoon character",
        "a screenshot of an anime scene with a character",
        "a digital painting of an anime girl",
        "a manga comic page with panels",
        "a cartoon drawing of a character with big eyes",
        "an illustration of a game character with vivid colors",
        "a 2D animation frame with a drawn character",
        "a pixiv style anime illustration of a girl",
        "an anime wallpaper with a character and a colorful background",
        "a visual novel CG illustration of an anime character",
        "a chibi anime character drawing",
        "a hand drawn manga sketch with line art",
        "an anime screenshot with cel shading and subtitles",
        "a light novel cover illustration of an anime girl",
        "an anime character with large eyes and colorful hair",
        "a cartoon illustration with bold outlines and flat colors",
    ],
    "art": [
        "a photograph of a stone or bronze sculpture",
        "a photograph of a statue standing in a park or museum",
        "a photograph of a carved jade or wood handicraft",
        "a photograph of a ceramic vase or porcelain craft",
        "a photograph of a handicraft souvenir on display",
        "a photograph of a painting hanging on a gallery wall",
        "a photograph of a museum artifact in a display case",
        "a photograph of a decorative metal or lacquer artwork",
        "a close-up photograph of a relief carving",
        "a photograph of a calligraphy or ink painting work",
    ],
    "architecture": [
        "a close-up photograph of a building facade filling the frame",
        "a photograph of a skyscraper towering over the street",
        "a photograph of a Chinese traditional building with carved eaves",
        "a photograph of a temple hall with red columns and tiled roof",
        "a photograph of a house exterior with a roof",
        "a photograph of a building entrance with steps and pillars",
        "a photograph of a bridge or overpass structure",
        "a photograph of an old town alley with brick walls",
        "a photograph of a pavilion or pagoda",
        "a photograph of a building under construction",
        "an interior photo of a lobby, hall or staircase",
        "a photograph of a single house or apartment block",
    ],
}

# “其它”：不是上面九类的东西。有它，模型才有“说不”的能力。
NEGATIVES = [
    "a screenshot of a phone app interface",
    "a screenshot of a chat conversation",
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
    "a photo of a plain wall or ceiling corner",
    "a photo of a restaurant interior with people sitting",
    "a cartoon mascot costume character",
    "a photo of a group of people posing together",
    "a photo of a doll, figurine or collectible toy",
    "a photo of a computer desktop or software window",
]

NAMES = list(PROMPTS)
# softmax 的概率会被类别数摊薄：类别越多，单类概率越低。所有绝对阈值按类别数归一，
# 这样新增类别时不用重新手调 ABS_MIN / GUARD 这些门槛。
CLASS_FACTOR = 10.0 / max(1, len(NAMES))
PROMPT_VERSION = hashlib.sha1(
    json.dumps({"p": PROMPTS, "n": NEGATIVES, "v": 3}, sort_keys=True, ensure_ascii=False).encode("utf-8")
).hexdigest()[:12]
CACHE = DATA / "clip-text-prototypes-v2.json"

# ---------- 本库校准 ----------
# 用户手动改分类的素材即标注样本。calibrate.py 会把每类的图像原型和阈值写进 calibration.json，
# 这里把它按样本量加权混进文本原型：样本越多越依赖本库的真实照片，样本不足时完全不影响出厂判断。
CALIB_PATH = Path(os.environ.get("SGY_CALIBRATION", str(DATA / "calibration.json")))
CALIB_MIN_SAMPLES = 12
CALIB_MAX_WEIGHT = 0.65
CALIB_FLOOR = {}


def load_calibration():
    if not CALIB_PATH.is_file():
        return None
    try:
        data = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data.get("classes"), dict) else None


def apply_calibration(protos, data):
    """只用校准结果里的阈值，不动原型向量。

    混入用户图像原型会把握手相似度推到 0.99、让整类无脑胜出（实测），
    所以本库校准只做一件事：按你的标注微调每类的合格门槛，CLIP 打分逻辑完全不变。
    """
    applied = 0
    for name, entry in (data.get("classes") or {}).items():
        if name not in NAMES or not isinstance(entry, dict):
            continue
        count = int(entry.get("count") or 0)
        if count < CALIB_MIN_SAMPLES:
            continue
        threshold = entry.get("threshold")
        try:
            value = float(threshold)
        except (TypeError, ValueError):
            continue
        if value <= 0:
            continue
        # 双保险：即使校准文件被手改过，门槛也只允许在出厂值附近 ±35% 内。
        base = ABS_BY_CLASS.get(name, ABS_MIN)
        CALIB_FLOOR[name] = round(min(base * 1.35, max(base * 0.65, value)), 4)
        applied += 1
    return applied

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


def text_model_name():
    """文本塔优先 fp32；发行包体积有限只带量化版，这里自动降级，不让缺模型直接崩。"""
    for name in ("clip-text-fp32.onnx", "clip-text-quantized.onnx"):
        if (MODELS / name).is_file():
            return name
    return "clip-text-fp32.onnx"


def prototypes():
    """文本原型：类别原型 + 一组“其它”原型；优先读缓存。"""
    if CACHE.is_file():
        try:
            cached = json.loads(CACHE.read_text(encoding="utf-8"))
            if cached.get("version") == PROMPT_VERSION:
                return np.array(cached["protos"], dtype=np.float32), np.array(cached["negatives"], dtype=np.float32)
        except Exception:
            pass
    if not (MODELS / "clip-text-fp32.onnx").is_file() and not (MODELS / "clip-text-quantized.onnx").is_file():
        raise RuntimeError(
            "缺少 CLIP 文本模型，且文本原型缓存不可用：发行包只带 clip-text-prototypes-v2.json，"
            "所以不支持在客户端修改提示词。请回到开发环境重建原型后再打包。"
        )
    text_session = session(text_model_name(), 2)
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
            if points is not None and self._plausible(points, gray.shape) and self._blocky(gray, points):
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
    def _blocky(gray, points):
        """把检测框摆正后看黑白模块是否真的“方块相间”，排除栏杆、窗格、纹理造成的误检。"""
        quad = np.array(points, dtype=np.float32).reshape(-1, 2)[:4]
        if len(quad) < 4:
            return False
        side = 120
        dst = np.array([[0, 0], [side - 1, 0], [side - 1, side - 1], [0, side - 1]], dtype=np.float32)
        try:
            warp = cv2.warpPerspective(gray, cv2.getPerspectiveTransform(quad, dst), (side, side))
        except Exception:  # noqa: BLE001
            return False
        _, binary = cv2.threshold(warp, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        black = float((binary < 128).mean())
        if not (0.20 <= black <= 0.80):
            return False
        # 模块化图案在同一行里应有多次黑白翻转，自然纹理通常更“碎”或更平缓
        runs = 0
        for row in binary[:: side // 24]:
            flips = int((np.diff((row < 128).astype(np.int8)) != 0).sum())
            runs += flips
        return (runs / max(1, len(binary[:: side // 24]))) >= 6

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
        return white > 0.50 and 0.010 < density < 0.14 and text_rows > 0.20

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

    def face_stats(self, image):
        """返回 (最大人脸占比, 人脸数, 最大脸占比, 达到合影尺寸的人脸数, 人脸总面积占比)。"""
        if self.faces is None:
            return 0.0, 0, 0.0, 0, 0.0
        height, width = image.shape[:2]
        scale = 480 / max(height, width)
        small = cv2.resize(image, (int(width * scale), int(height * scale))) if scale < 1 else image
        try:
            self.faces.setInputSize((small.shape[1], small.shape[0]))
            _, faces = self.faces.detect(small)
        except Exception:  # noqa: BLE001
            return 0.0, 0, 0.0, 0, 0.0
        if faces is None or not len(faces):
            return 0.0, 0, 0.0, 0, 0.0
        frame = small.shape[0] * small.shape[1]
        areas = [float(face[2] * face[3]) for face in faces]
        biggest = max(areas)
        big = sum(1 for area in areas if area / frame >= GROUP_FACE_MIN)
        return biggest / frame, len(areas), biggest / max(1e-6, sum(areas)), big, sum(areas) / frame

    def face_skin(self, image):
        """人脸框里“像肤色”的像素占比：真人脸有肤色色相，白色石雕、纸雕、海报人脸几乎没有。

        只用于“小脸救援”时做排除，判断标准宽松（深色阴影、逆光也能过）。
        """
        if self.faces is None:
            return 1.0
        height, width = image.shape[:2]
        scale = 480 / max(height, width)
        small = cv2.resize(image, (int(width * scale), int(height * scale))) if scale < 1 else image
        try:
            self.faces.setInputSize((small.shape[1], small.shape[0]))
            _, faces = self.faces.detect(small)
        except Exception:  # noqa: BLE001
            return 1.0
        if faces is None or not len(faces):
            return 1.0
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        total = 0
        skin = 0
        for face in faces:
            x, y = int(face[0]), int(face[1])
            w, h = int(face[2]), int(face[3])
            x0, y0 = max(0, x), max(0, y)
            x1, y1 = min(hsv.shape[1], x + w), min(hsv.shape[0], y + h)
            if x1 <= x0 or y1 <= y0:
                continue
            roi = hsv[y0:y1, x0:x1]
            hue, sat, val = roi[..., 0], roi[..., 1], roi[..., 2]
            mask = (sat >= 45) & (val >= 45) & ((hue <= 35) | (hue >= 165))
            total += roi.shape[0] * roi.shape[1]
            skin += int(mask.sum())
        if not total:
            return 1.0
        return skin / total

    def brightness(self, image):
        """整幅画面的平均亮度（0~255），用来把舞台、夜间霓虹这类“暗场”排除在风景之外。"""
        height, width = image.shape[:2]
        scale = 240 / max(height, width)
        small = cv2.resize(image, (max(1, int(width * scale)), max(1, int(height * scale)))) if scale < 1 else image
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        return float(gray.mean())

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


def _passes(name, prior, runner):
    """某一类“自己够格”的条件：绝对分过门槛 + 与它后面那一名的差距过门槛。"""
    floor = CALIB_FLOOR.get(name, ABS_BY_CLASS.get(name, ABS_MIN))
    if name in GUARD:
        floor = max(floor, GUARD[name])
    if prior < floor * CLASS_FACTOR:
        return False
    need = MARGIN_BY_CLASS.get(name, MARGIN)
    if name in GUARD:
        need = max(need, GUARD_MARGIN_BY_CLASS.get(name, GUARD_MARGIN))
    return (prior - runner) >= need * CLASS_FACTOR


def rerank(class_probs, exclude=(), walk=False):
    """挑一个够格的类别。

    walk=False：只看“排除后排名第一”的那个（原来的行为）。
    walk=True：按分数往下走，谁先够格就认谁——用在“第一名被否掉/只差一点没拉开”的场景。
    """
    ranked = [int(i) for i in np.argsort(class_probs)[::-1] if NAMES[int(i)] not in exclude]
    if not ranked:
        return None
    for pos, idx in enumerate(ranked if walk else ranked[:1]):
        prior = float(class_probs[idx])
        rest = [float(class_probs[j]) for j in ranked[pos + 1:]]
        runner = rest[0] if rest else 0.0
        if _passes(NAMES[idx], prior, runner):
            return NAMES[idx], round(prior, 4)
    return None


def decide(feature, protos, negatives):
    """返回 (类别, 概率, 来源)。"""
    class_probs, other_prob = probabilities(feature, protos, negatives)
    best_p = float(class_probs.max())
    if other_prob >= OTHER_MIN and other_prob >= best_p:
        return "other", round(other_prob, 4), "clip"
    picked = rerank(class_probs)
    if picked is None:
        # 第一名没够格时，只让“整幅画面都是它”的大类（风景）兜底，
        # 否则弱分的数码/植物会把无关照片捡走。
        picked = rerank(class_probs, set(NAMES) - FALLBACK_CLASSES, walk=True)
    if picked is None:
        return "other", round(best_p, 4), "clip"
    return picked[0], picked[1], "clip"


def main():
    task_file = Path(sys.argv[1])
    threads = int(sys.argv[2]) if len(sys.argv) > 2 else 4
    task = json.loads(task_file.read_text(encoding="utf-8"))
    paths = task.get("paths") or []
    started = time.perf_counter()
    protos, negatives = prototypes()
    calibration = load_calibration()
    if calibration:
        applied = apply_calibration(protos, calibration)
        emit({"calibration": {"applied": applied, "builtAt": calibration.get("builtAt"), "samples": calibration.get("samples")}})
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
            card_i, receipt_i, qr_i = NAMES.index("card"), NAMES.index("receipt"), NAMES.index("qrcode")
            scan_i = NAMES.index("scan")
            card_struct = qr == 0 and rules.card_like(image)
            paper_struct = qr == 0 and rules.paper_like(image)
            ratio, face_count, face_share, big_faces, face_area = rules.face_stats(image)
            # 二次元优先：画出来的脸也会被 YuNet 检出，还会被“纸张/合影”这类结构规则误抢。
            # 只有“像画、而且明显比真人更像”时才成立，避免真人写真被画风吸附后反被这些规则否掉。
            anime_p = float(class_probs[NAMES.index("anime")])
            human_p = max(float(class_probs[NAMES.index(k)]) for k in ("person", "selfie", "group"))
            looks_drawn = anime_p >= ANIME_RIVAL and (anime_p - human_p) >= ANIME_GAP
            if qr == 2:
                label, score, source = "qrcode", 0.99, "qr"
            elif qr == 1 and class_probs[qr_i] >= QR_STRUCT_MIN * CLASS_FACTOR:
                label, score, source = "qrcode", 0.9, "qr"
            elif card_struct and class_probs[card_i] >= CARD_STRUCT_MIN * CLASS_FACTOR:
                label, score, source = "card", 0.9, "rule"
            elif paper_struct and not looks_drawn and class_probs[receipt_i] >= RECEIPT_STRUCT_MIN * CLASS_FACTOR and class_probs[receipt_i] >= class_probs[scan_i]:
                label, score, source = "receipt", 0.9, "rule"
            elif paper_struct and not looks_drawn and class_probs[scan_i] >= SCAN_STRUCT_MIN * CLASS_FACTOR:
                label, score, source = "scan", 0.9, "rule"
            elif GROUP_FACES_MIN <= big_faces <= GROUP_FACES_MAX and face_area >= GROUP_AREA_MIN and not looks_drawn:
                # 合影：画面里真的有两张以上够大的人脸，且不是演唱会那种一堆小脸
                label, score, source = "group", 0.9, "face"
            elif label in GUARD:
                pass  # 纯 CLIP 的受控类结果统一留到下面守卫处理
            else:
                selfie_i = NAMES.index("selfie")
                selfie_p = float(class_probs[selfie_i])
                ranked = list(np.argsort(class_probs)[::-1])
                if label == "selfie" or (selfie_p >= FACE_PRIOR and ranked.index(selfie_i) < 3):
                    # 自拍只认“真人的单张近脸”：动漫、雕塑、合影（多张脸）都不算
                    ok_face = ratio >= FACE_MIN and big_faces == 1 and face_share >= 0.70 and not looks_drawn
                    # 对镜自拍：全身入镜、脸只占画面很小一块，但画面里只有一张脸且 CLIP 自拍排第一。
                    mirror_selfie = (face_count == 1 and face_share >= 0.60 and selfie_p >= SELFIE_CLIP_MIN * CLASS_FACTOR
                                     and ranked.index(selfie_i) == 0)
                    if label == "selfie":
                        too_far = ratio < SELFIE_FACE_MIN and not mirror_selfie
                        if (not ok_face) or selfie_p < SELFIE_CLIP_MIN * CLASS_FACTOR or too_far:
                            order = [NAMES[i] for i in np.argsort(class_probs)[::-1] if NAMES[i] != "selfie"]
                            label = order[0]
                            score, source = round(float(class_probs[NAMES.index(label)]), 4), "clip"
                        elif mirror_selfie and ratio < SELFIE_FACE_MIN:
                            label, score, source = "selfie", round(selfie_p, 4), "face"
                    elif ok_face and ratio >= FACE_BOOST and selfie_p >= max(FACE_PRIOR, SELFIE_CLIP_MIN * 0.62 * CLASS_FACTOR):
                        label, score, source = "selfie", round(selfie_p, 4), "face"
            # 人物：以人为主体的照片（“人物”页最终展示的是人物 + 自拍 + 合影全集，
            # 这里只负责把既不是自拍、也不够合影条件的那种补进人物）。
            # 有人脸证据时允许 CLIP 排名前二的人物候选成立，救回“人在景里但脸不大”的游客照；
            # 没有人脸时走严格门槛，避免风景、静物被人物吸走。
            person_i = NAMES.index("person")
            person_p = float(class_probs[person_i])
            person_rank = int((class_probs > person_p).sum()) + 1
            face_hint = face_count >= 1 and face_area >= PERSON_FACE_HINT_AREA
            # 游客照里的人脸往往只占 0.4%~1%，CLIP 又会把票投给建筑/风景。
            # 这种“确实拍到了人”的照片，人脸证据比分数排名更可靠，所以单独给一条救援规则：
            # 脸够一定面积、人物排在候选前三、分数不算离谱，就按人物收下。
            rescue_hint = face_count >= 1 and face_area >= PERSON_RESCUE_AREA
            # 雕塑、佛像、海报里的人脸也会被 YuNet 检出，这类画面 CLIP 的“艺术/静物”分通常高于人物分，
            # 要求人物分压过艺术分再救援，避免把雕像塞进人物。
            art_i = NAMES.index("art")
            person_beats_art = person_p > float(class_probs[art_i])
            if source == "clip" and label not in ("person", "selfie", "group", "anime") and not looks_drawn \
                    and person_beats_art \
                    and ((face_hint and person_rank <= 2 and person_p >= PERSON_FACE_PRIOR * CLASS_FACTOR)
                         or (rescue_hint and person_rank <= 3 and person_p >= PERSON_RESCUE_PRIOR * CLASS_FACTOR)) \
                    and rules.face_skin(image) >= PERSON_RESCUE_SKIN:
                label, score, source = "person", round(max(person_p, 0.3), 4), "face"
            # 人物自己的守卫：有脸时门槛更低，没脸时按严格门槛；都要和第二名拉开差距。
            if source == "clip" and label == "person" and not looks_drawn:
                # 自拍、合影与人物同属“人物”页的全集，不互相作为守卫的竞争者
                umbrella = [NAMES.index(k) for k in ("person", "selfie", "group")]
                runner_up = float(np.max(np.delete(class_probs, umbrella)))
                need = (PERSON_GUARD_FACE if face_hint else PERSON_GUARD_MIN) * CLASS_FACTOR
                need_margin = (PERSON_MARGIN_FACE if face_hint else PERSON_MARGIN) * CLASS_FACTOR
                if person_p < need or (person_p - runner_up) < need_margin:
                    alt = rerank(class_probs, set(NAMES) - FALLBACK_CLASSES)
                    if alt:
                        label, score, source = alt[0], alt[1], "clip"
                    else:
                        label, score, source = "other", round(person_p, 4), "clip"
            # 统一守卫：纯 CLIP 的受控类结果必须明显占优；卡证和二维码基本不接受“没证据”的情况
            if source == "clip" and label in GUARD:
                prior = float(class_probs[NAMES.index(label)])
                ranked_all = list(np.argsort(class_probs)[::-1])
                runner_up = float(class_probs[ranked_all[1]]) if len(ranked_all) > 1 else 0.0
                reject = (prior < GUARD[label] * CLASS_FACTOR) or (prior - runner_up) < GUARD_MARGIN_BY_CLASS.get(label, GUARD_MARGIN) * CLASS_FACTOR
                if label == "animal" and not reject:
                    # 画面里有明显人脸时（合影、动物园到此一游）不当动物
                    reject = ratio > ANIMAL_FACE_MAX
                if label == "anime" and not reject:
                    # 二次元的“脸”也会被 YuNet 检出来，所以不能一检到脸就否掉；
                    # 只有画面里是一张很大的真人脸、且二次元分数不高时，才认为不是画。
                    reject = face_count > 0 and ratio > ANIME_FACE_MAX and anime_p < ANIME_STRONG
                if label == "anime" and not reject:
                    # 真人照片（尤其是皮肤光滑的写真、封面）常被“动漫女孩”提示词吸到 0.10~0.15，
                    # 要求二次元明显压过人物/自拍/合影才认。
                    human = max(float(class_probs[NAMES.index(k)]) for k in ("person", "selfie", "group"))
                    reject = (prior - human) < ANIME_GAP
                if reject:
                    # 受守卫的类被否掉后，允许继续往“不需要硬证据”的大类（风景/植物/美食等）降级
                    alt = rerank(class_probs, set(NAMES) - FALLBACK_CLASSES)
                    if alt:
                        label, score, source = alt[0], alt[1], "clip"
                    else:
                        label, score, source = "other", round(prior, 4), "clip"
            # 风景兜底只对“确实像风景”的暗场网开一面：低分 + 画面明显偏暗 → 退回其他
            if label == "landscape" and source == "clip" and score < LAND_DARK_CUT and rules.brightness(image) < LAND_DARK_LEVEL:
                label, score, source = "other", round(score, 4), "clip"
            emit({"i": index, "c": label, "s": score, "r": source})
        except Exception:
            if os.environ.get("SGY_DEBUG"):
                import traceback
                traceback.print_exc()
            emit({"i": index, "err": "fail"})

    with ThreadPoolExecutor(max_workers=max(1, threads)) as pool:
        list(pool.map(classify, range(len(paths))))

    emit({"done": True, "total": len(paths), "seconds": round(time.perf_counter() - started, 1)})


if __name__ == "__main__":
    main()
