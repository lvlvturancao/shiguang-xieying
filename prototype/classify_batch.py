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
import base64
import hashlib
import json
import os
import sys
import threading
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
# 结构类：靠卡片比例、白纸版面、可解码二维码这类硬证据成立，GUARD 就是误检防线。
# 本库校准不参与这几类，几十张标注不足以推翻结构判定。
CALIB_HARD_CLASSES = {"card", "qrcode", "receipt", "scan"}
# 校准只在出厂门槛的 70%~130% 之间摆动：往下放要注意精确率，往上收只用来挡住“美食/自拍”这类
# 天生容易被别的类别蹭分的类，不允许被少量样本把整类拉到天上去。
CALIB_DOWN = float(os.environ.get("SGY_CALIB_DOWN", "0.70"))
CALIB_UP = float(os.environ.get("SGY_CALIB_UP", "1.30"))
# 近邻校准：判到“其它”时，用本库标注照片投票把它救回来。
CALIB_KNN_MIN = float(os.environ.get("SGY_CALIB_KNN", "0.75"))   # 最近邻相似度下限
CALIB_KNN_K = 5                                                   # 参与投票的近邻个数
CALIB_KNN_AGREE = float(os.environ.get("SGY_CALIB_KNN_AGREE", "0.6"))  # 5 邻里同标签占比下限
CALIB_KNN_MARGIN = 0.02                                           # 最近邻要比不同标签的近邻领先多少
# 软兜底：本库大量“普通场景照”（街景、室内、展馆、门票、菜桌）的 CLIP 分布是平坦的，
# 每类只有 0.09~0.18，谁都不够各自的硬门槛，于是整批落进“其他”。这类图并不是“真的什么都不像”，
# 只是没有一类特别像。这里给场景/文档大类一个低一档的第二次机会，
# 但仍要求“比其他更像”（同时过绝对分和与其它类的差距），拿不准就继续留在其他。
# 人物三兄弟（人物/自拍/合影）和卡证、二维码、二次元不参与：它们错了代价太大。
SOFT_FLOOR = {
    "architecture": float(os.environ.get("SGY_SOFT_ARCH", "0.100")),
    "landscape": float(os.environ.get("SGY_SOFT_LAND", "0.080")),
    "art": float(os.environ.get("SGY_SOFT_ART", "0.110")),
    "scan": float(os.environ.get("SGY_SOFT_SCAN", "0.090")),
    "receipt": float(os.environ.get("SGY_SOFT_RECEIPT", "0.105")),
    "food": float(os.environ.get("SGY_SOFT_FOOD", "0.100")),
    "plant": float(os.environ.get("SGY_SOFT_PLANT", "0.085")),
    "digital": float(os.environ.get("SGY_SOFT_DIGITAL", "0.120")),
    "animal": float(os.environ.get("SGY_SOFT_ANIMAL", "0.130")),
}
# “艺术”是最好使的垃圾桶：雕像、彩灯、纹样、墙绘都能沾上边，容易把亭子、真动物一起吞掉。
# 第二名是更具体的类（建筑/动物/植物/美食/风景）且分数咬得很紧时，让具体类优先。
SOFT_TIE = float(os.environ.get("SGY_SOFT_TIE", "0.020"))
SOFT_SPECIFIC = ("architecture", "animal", "plant", "food", "landscape")
SOFT_MARGIN = float(os.environ.get("SGY_SOFT_MARGIN", "0.006"))    # 与“其它”的最小差距
SOFT_ON = os.environ.get("SGY_SOFT", "1") != "0"


def factory_floor(name):
    """出厂合格门槛：绝对门槛和 GUARD 里更严的那个。校准也以它为基准。"""
    return max(ABS_BY_CLASS.get(name, ABS_MIN), GUARD.get(name, 0.0))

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
# 人物是最“占画面主体”的语义：一张人像写真即使 CLIP 把票投给了艺术/二次元/其它，
# 只要检测到真实人脸（有肤色、不是画），也应当收进人物。这是“人物优先”的兜底。
PERSON_FIRST_PRIOR = float(os.environ.get("SGY_PERSON_FIRST_PRIOR", "0.048"))
PERSON_UMBRELLA = ("person", "selfie", "group")
# 人体特写（肩背、腿、皮肤特写）：没脸可检、画面是单色调大片平整肤色，
# CLIP 没有“皮肤”这一概念，常把它投给美食或其它。这三个量一起看才安全：
# 细节少（边缘密度低）、色相单一（熵低）、最大肤色连通块大。
BODY_FLAT_EDGE = float(os.environ.get("SGY_BODY_EDGE", "0.10"))
BODY_FLAT_ENTROPY = float(os.environ.get("SGY_BODY_ENTROPY", "3.0"))
BODY_FLAT_BLOB = float(os.environ.get("SGY_BODY_BLOB", "0.30"))
# 放宽一档：CLIP 自己已经把“人物”排第一、只是分差不够时，门槛可以降下来，
# 因为这批图靠 CLIP 排名确认了方向，肤色纹理只用来排除风景/静物。
BODY_SOFT_EDGE = float(os.environ.get("SGY_BODY_SOFT_EDGE", "0.16"))
BODY_SOFT_ENTROPY = float(os.environ.get("SGY_BODY_SOFT_ENTROPY", "3.8"))
BODY_SOFT_BLOB = float(os.environ.get("SGY_BODY_SOFT_BLOB", "0.25"))
# 光有“平整肤色”还不够：博物馆展柜、米色墙面、白瓷盘也满足。
# 再加一道“人物分 × 肤色块占比”的联合门槛：人体特写两者都高，展柜和日落照片至少缺一项。
BODY_PERSON_MIN = float(os.environ.get("SGY_BODY_PERSON_MIN", "0.055"))
BODY_SKIN_SCORE = float(os.environ.get("SGY_BODY_SKIN_SCORE", "0.05"))
# 人体检测（YOLOX-tiny，COCO 的 person 类）：皮肤纹理只对“整幅皮肤特写”有效，
# 半身/全身写真、背对镜头、侧脸遮脸这些没脸可检又有大量细节的画面，纹理分不出来，
# 只能靠“画面里到底有没有人”来判。模型 19MB，只在无脸且 CLIP 还惦记着人物时才跑。
BODY_DETECT_ON = os.environ.get("SGY_BODY_DETECT", "1") != "0"
BODY_DETECT_SCORE = float(os.environ.get("SGY_BODY_DETECT_SCORE", "0.40"))
BODY_DETECT_AREA = float(os.environ.get("SGY_BODY_DETECT_AREA", "0.20"))
# 人体检测不依赖 CLIP 的态度：CLIP 把人物拍进了数码/风景/建筑，它照样要能翻案。
BODY_DETECT_CLIP_MIN = float(os.environ.get("SGY_BODY_DETECT_CLIP_MIN", "0.0"))
# 人的框基本都是竖长条；抱枕、靠垫这类“大体块”会被误当成人，按高宽比剔掉。
BODY_DETECT_AR = float(os.environ.get("SGY_BODY_DETECT_AR", "0.8"))
BODY_DETECT_INPUT = int(os.environ.get("SGY_BODY_DETECT_INPUT", "416"))
# 允许被人体检测改判的类：默认全部（any）。检测本身就是“画面里到底有没有人”的独立证据，
# 不该被 CLIP 的标签挡住。设成逗号列表可只放开指定几类，设成 none 全关。
BODY_DETECT_LABELS = {name.strip() for name in os.environ.get("SGY_BODY_DETECT_LABELS", "any").split(",") if name.strip()}
# 数人时单框的最小面积：合影里被挤小的第二个人常常只占 10% 左右
BODY_DETECT_COUNT_AREA = float(os.environ.get("SGY_BODY_DETECT_COUNT_AREA", "0.08"))
BODY_DETECT_STRIDES = (8, 16, 32)
# 检测定类：画面里够大的人 ≥1 个时，CLIP 只在人物三兄弟里选，不再和风景/数码/艺术抢名额。
# 合影：CLIP 的合影分达到人物分的这个比例就认合影（人数已经证明是多人）。
BODY_GROUP_RATIO = float(os.environ.get("SGY_BODY_GROUP_RATIO", "0.6"))
# 自拍：单人脸够大、脸占比够高，且 CLIP 自拍分达到人物分的这个比例。
BODY_SELFIE_RATIO = float(os.environ.get("SGY_BODY_SELFIE_RATIO", "0.8"))
# 雕塑/佛像：CLIP 艺术分达到人物分的这个比例、且画面几乎没有肤色时，不按人物处理。
BODY_SCULPT_RATIO = float(os.environ.get("SGY_BODY_SCULPT_RATIO", "0.9"))
# CLIP 对非人物类很笃定时（分数 ≥ 0.12 且达到人物分的 2 倍），检测不抢：
# 这类画面里检出的“人”多半是拍照的手、胳膊或人像海报，不是主体。
BODY_VETO_SCORE = float(os.environ.get("SGY_BODY_VETO_SCORE", "0.12"))
BODY_VETO_RATIO = float(os.environ.get("SGY_BODY_VETO_RATIO", "2.0"))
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
        # 人像写真/时尚摄影是「人物」的大头，但旧提示词只有生活化描述，
        # 结果红毯、影棚、杂志大片被“艺术（印花裙像画）”“二次元（皮肤太光滑）”抢走。
        "a fashion photograph of a woman posing in a dress",
        "a full body studio photo of a fashion model",
        "a portrait photograph of a woman looking at the camera",
        "a celebrity posing on the red carpet",
        "a glamour photo of a woman wearing a long evening gown",
        "a magazine editorial photo of a woman in a stylish outfit",
        "a photo of a person wearing a patterned or floral dress",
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
CALIB_KNN_LABELS = []
CALIB_KNN_MATRIX = None


def load_calibration():
    if not CALIB_PATH.is_file():
        return None
    try:
        data = json.loads(CALIB_PATH.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data.get("classes"), dict) else None


def _load_neighbors(data):
    """解码标注照片的图像特征（int8 量化），供判到“其它”时做近邻投票。"""
    global CALIB_KNN_LABELS, CALIB_KNN_MATRIX
    CALIB_KNN_LABELS, CALIB_KNN_MATRIX = [], None
    payload = data.get("neighbors") or {}
    vectors, labels = [], []
    dim = int(payload.get("dim") or 0)
    if dim <= 0:
        return
    for name, encoded in (payload.get("classes") or {}).items():
        if name not in NAMES or name in CALIB_HARD_CLASSES or not encoded:
            continue
        try:
            raw = base64.b64decode(encoded)
        except Exception:
            continue
        count = len(raw) // dim
        if count <= 0:
            continue
        block = np.frombuffer(raw[:count * dim], dtype=np.int8).reshape(count, dim).astype(np.float32) / 127.0
        vectors.append(block)
        labels.extend([name] * count)
    if not vectors:
        return
    CALIB_KNN_MATRIX = np.vstack(vectors)
    CALIB_KNN_LABELS = labels


def calibration_rescue(feature):
    """只用本库标注照片做近邻投票。相似度和一致率都过线才改判，避免把不相干的图塞进某类。"""
    if CALIB_KNN_MATRIX is None or not CALIB_KNN_LABELS:
        return None
    sims = CALIB_KNN_MATRIX @ feature
    if sims.size == 0:
        return None
    order = np.argsort(sims)[::-1][:CALIB_KNN_K]
    top = [(float(sims[i]), CALIB_KNN_LABELS[int(i)]) for i in order]
    votes = {}
    for _score, name in top:
        votes[name] = votes.get(name, 0) + 1
    name, count = max(votes.items(), key=lambda item: item[1])
    if count / float(len(top)) < CALIB_KNN_AGREE:
        return None
    best_score = top[0][0]
    if best_score < CALIB_KNN_MIN:
        return None
    runner = max((score for score, label in top if label != name), default=0.0)
    if best_score - runner < CALIB_KNN_MARGIN:
        return None
    return name, round(best_score, 4)


def apply_calibration(protos, data):
    """用校准结果微调每类的合格门槛，并装载近邻样本。

    混入用户图像原型会把握手相似度推到 0.99、让整类无脑胜出（实测），
    所以门槛之外不动 CLIP 打分；想用上“本库长什么样”，走判到「其它」之后的近邻投票。
    """
    applied = 0
    for name, entry in (data.get("classes") or {}).items():
        if name not in NAMES or name in CALIB_HARD_CLASSES or not isinstance(entry, dict):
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
        # 双保险：即使校准文件被手改过，门槛也只能在出厂值 70%~105% 之间。
        base = factory_floor(name)
        CALIB_FLOOR[name] = round(min(base * CALIB_UP, max(base * CALIB_DOWN, value)), 4)
        applied += 1
    _load_neighbors(data)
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
    """确定性视觉规则：二维码/条码、证件、票据、人脸占比、人体检测。"""
    def __init__(self):
        self.qr = cv2.QRCodeDetector()
        self.barcode = cv2.barcode.BarcodeDetector() if hasattr(cv2, "barcode") else None
        try:
            self.faces = cv2.FaceDetectorYN.create(str(MODELS / "yunet.onnx"), "", (320, 320), 0.7, 0.3, 5000)
        except Exception:  # noqa: BLE001
            self.faces = None
        self.person_net = None
        if BODY_DETECT_ON:
            try:
                self.person_net = cv2.dnn.readNetFromONNX(str(MODELS / "body-person.onnx"))
            except Exception:  # noqa: BLE001
                self.person_net = None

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

    def skin_stats(self, image):
        """整幅画面的“皮肤质感”三件套：(边缘密度, 色相熵, 最大肤色连通块占比)。

        人体特写没有脸可检，靠 CLIP 也分不清“皮肤”和“食物”，但这三个量能分：
        整幅皮肤特写细节极少、色相单一、一大块连续肤色；食物和风景至少占一样不同。
        """
        height, width = image.shape[:2]
        scale = 256 / max(height, width)
        small = cv2.resize(image, (max(1, int(width * scale)), max(1, int(height * scale)))) if scale < 1 else image
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        edge = float((cv2.Canny(gray, 60, 140) > 0).mean())
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        hue = hsv[..., 0].astype(np.float32) * 2
        hist, _ = np.histogram(hue, bins=36, range=(0, 360))
        prob = hist / max(1, hist.sum())
        entropy = float(-(prob[prob > 0] * np.log2(prob[prob > 0])).sum())
        ycrcb = cv2.cvtColor(small, cv2.COLOR_BGR2YCrCb)
        sat, val = hsv[..., 1], hsv[..., 2]
        _, cr, cb_ = cv2.split(ycrcb)
        mask = ((cr >= 133) & (cr <= 180) & (cb_ >= 80) & (cb_ <= 135)
                & (sat >= 30) & (val >= 40)).astype(np.uint8)
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
        count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
        blob = float(stats[1:, cv2.CC_STAT_AREA].max()) / mask.size if count > 1 else 0.0
        return edge, entropy, blob

    def brightness(self, image):
        """整幅画面的平均亮度（0~255），用来把舞台、夜间霓虹这类“暗场”排除在风景之外。"""
        height, width = image.shape[:2]
        scale = 240 / max(height, width)
        small = cv2.resize(image, (max(1, int(width * scale)), max(1, int(height * scale)))) if scale < 1 else image
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        return float(gray.mean())

    def person_stats(self, image):
        """返回 (最高置信度, 最大框面积占比, 人数)；模型缺失时返回 (0, 0, 0)。

        人数用于区分人物/合影：一个人和两个人以上的画面，CLIP 的三兄弟候选要分开用。
        YOLOX 导出的 ONNX 只给 (1, N, 85) 的原始输出（x/y/w/h 是相对网格的偏移），
        解码和 NMS 都在这里做，不额外依赖 onnxruntime 之外的东西。
        """
        net = self.person_net
        if net is None:
            return 0.0, 0.0, 0
        size = BODY_DETECT_INPUT
        height, width = image.shape[:2]
        scale = min(size / height, size / width)
        canvas = np.full((size, size, 3), 114, np.uint8)
        small = image
        if scale < 1:
            small = cv2.resize(image, (max(1, int(round(width * scale))), max(1, int(round(height * scale)))))
        canvas[:small.shape[0], :small.shape[1]] = small[:size, :size]
        blob = cv2.dnn.blobFromImage(canvas, 1.0, (size, size), swapRB=True, crop=False)
        net.setInput(blob)
        out = np.asarray(net.forward()).reshape(-1, 85)
        grids, strides = [], []
        for stride in BODY_DETECT_STRIDES:
            side = size // stride
            grid = np.stack(np.meshgrid(np.arange(side), np.arange(side)), 0).reshape(2, -1).T
            grids.append(grid)
            strides.append(np.full((grid.shape[0], 1), stride, np.float32))
        grid = np.concatenate(grids, 0)
        stride = np.concatenate(strides, 0)
        if out.shape[0] != grid.shape[0]:
            return 0.0, 0.0, 0
        cx = (out[:, 0:1] + grid[:, 0:1]) * stride
        cy = (out[:, 1:2] + grid[:, 1:2]) * stride
        w = np.exp(out[:, 2:3]) * stride
        h = np.exp(out[:, 3:4]) * stride
        # 只要 person 类（COCO 第 0 类）：检出别人（车、动物）对“是不是人像”没意义。
        person = (1 / (1 + np.exp(-out[:, 4:5]))) * (1 / (1 + np.exp(-out[:, 5:6])))
        person = person[:, 0]
        keep = person > 0.2
        if not keep.any():
            return 0.0, 0.0, 0
        boxes = np.stack([cx[keep, 0] - w[keep, 0] / 2, cy[keep, 0] - h[keep, 0] / 2, w[keep, 0], h[keep, 0]], 1)
        scores = person[keep]
        index = cv2.dnn.NMSBoxes(boxes.tolist(), scores.tolist(), 0.2, 0.45)
        best, area, count = 0.0, 0.0, 0
        for i in np.array(index).ravel():
            box_w, box_h = float(boxes[i][2]), float(boxes[i][3])
            # 人的框是竖长条，抱枕/靠垫/沙发靠背这类横向大块不参与
            if box_h < box_w * BODY_DETECT_AR:
                continue
            box_area = float(box_w * box_h) / (size * size)
            # 数人时放宽到单框 8%：合影里被挤小的那个人常常够不到 20%
            if scores[i] >= BODY_DETECT_SCORE and box_area >= BODY_DETECT_COUNT_AREA:
                count += 1
            if scores[i] > best:
                best, area = float(scores[i]), box_area
        return best, area, count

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
    floor = CALIB_FLOOR.get(name)
    if floor is None:
        # 校准没覆盖这类（或属于结构硬类）：用出厂门槛。
        floor = factory_floor(name)
    else:
        # 校准门槛可以压到 GUARD 以下，但不低于该类的基础绝对门槛。
        floor = max(floor, ABS_BY_CLASS.get(name, ABS_MIN))
    if prior < floor * CLASS_FACTOR:
        return False
    need = MARGIN_BY_CLASS.get(name, MARGIN)
    if name in GUARD:
        # 差距要求和绝对门槛是两码事：校准只动门槛，不动“必须领先第二名多少”。
        need = max(need, GUARD_MARGIN_BY_CLASS.get(name, GUARD_MARGIN))
    return (prior - runner) >= need * CLASS_FACTOR


def rerank(class_probs, exclude=(), walk=False):
    """挑一个够格的类别。

    walk=False：只看“排除后排名第一”的那个（原来的行为）。
    walk=True：按分数往下走，谁先够格就认谁——用在“第一名被否掉/只差一点没拉开”的场景。

    “人物/自拍/合影”在界面上同属人物页，评估“人物”时不该被自拍、合影的分数当第二名挤掉；
    人物写真（尤其半身/全身）常常三者分数挨得很近，这一条以前把它们全推进了“其它”。
    """
    ranked = [int(i) for i in np.argsort(class_probs)[::-1] if NAMES[int(i)] not in exclude]
    if not ranked:
        return None
    for pos, idx in enumerate(ranked if walk else ranked[:1]):
        name = NAMES[idx]
        prior = float(class_probs[idx])
        rest = [float(class_probs[j]) for j in ranked[pos + 1:]
                if not (name == "person" and NAMES[j] in PERSON_UMBRELLA)]
        runner = rest[0] if rest else 0.0
        if _passes(name, prior, runner):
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


def soft_assign(class_probs, other_prob, face_count=0, body_n=0):
    """落“其它”前的最后一次机会：场景/文档大类过软门槛、并且明显强于“其它”时才收。

    只在排名前两位里挑：前两名都不像，说明这张图确实没有可归的大类，留在“其它”更诚实。
    """
    if not SOFT_ON:
        return None
    ranked = np.argsort(class_probs)[::-1][:2]
    cands = []
    for idx in ranked:
        name = NAMES[int(idx)]
        prior = float(class_probs[int(idx)])
        if name in SOFT_FLOOR and prior >= SOFT_FLOOR[name] and (prior - other_prob) >= SOFT_MARGIN:
            # 泳池、水族馆这类高饱和蓝绿画面会把“动物”抬上来，画面里明摆着有人就不算动物
            if name == "animal" and (face_count >= 1 or body_n >= 1):
                continue
            cands.append((name, prior))
    if not cands:
        return None
    if len(cands) == 2 and cands[0][0] == "art" and cands[1][0] in SOFT_SPECIFIC \
            and cands[0][1] - cands[1][1] < SOFT_TIE:
        cands.reverse()
    # 票据和文字只差“有没有金额/抬头”，体检表、说明书这种带表格的纸用户都算文字，咬得紧时给文字
    if len(cands) == 2 and cands[0][0] == "receipt" and cands[1][0] == "scan" \
            and cands[0][1] - cands[1][1] < SOFT_TIE:
        cands.reverse()
    name, prior = cands[0]
    return name, round(prior, 4), "soft"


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
    # YuNet/二维码检测器都不是线程安全的：多个线程共用一个实例会随机抛异常，
    # 表现就是进度条跳过去、个别图片无声无息地失败。每个线程各自持有一份。
    local = threading.local()

    def thread_rules():
        if getattr(local, "rules", None) is None:
            local.rules = Rules()
        return local.rules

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
            rules = thread_rules()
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
            # 人体检测先跑：先知道画面里有几个人，再决定 CLIP 该在哪个小范围内选。
            # 纸质类（证件/票据/扫描件）和画作不需要，跳过省时间。
            body_score, body_area, body_n = 0.0, 0.0, 0
            if BODY_DETECT_ON and not looks_drawn and qr == 0 and not card_struct and not paper_struct:
                body_score, body_area, body_n = rules.person_stats(image)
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
            # 检测定类：检测已经证明画面里有够大的人，就不再让 CLIP 去和风景/数码/艺术抢名额——
            # 那正是人物照片大量掉进“其它/美食/艺术”的根因。这里只让 CLIP 在人物三兄弟里挑一个。
            if BODY_DETECT_ON and source == "clip" and body_n >= 1 \
                    and body_score >= BODY_DETECT_SCORE and body_area >= BODY_DETECT_AREA:
                person_i0, selfie_i0, group_i0 = NAMES.index("person"), NAMES.index("selfie"), NAMES.index("group")
                p_person = float(class_probs[person_i0])
                p_selfie = float(class_probs[selfie_i0])
                p_group = float(class_probs[group_i0])
                # 铜像、佛像、雕塑也会被人体检出“人”，而 CLIP 往往已经把票投给艺术类。
                # 真人会有肤色，青铜/石材没有，用这一点把它们留在艺术里。
                p_art = float(class_probs[NAMES.index("art")])
                sculpture = p_art >= max(p_person, p_selfie, p_group) * BODY_SCULPT_RATIO \
                    and rules.face_skin(image) < PERSON_RESCUE_SKIN
                # CLIP 对某个非人物类非常笃定时（分数够高、又是人物分的两倍以上），
                # 说明那是真正的静物/美食/数码主体，检测框很可能只是画面里的手、胳膊或道具：
                # 这种情况不改判，交给后面的专项规则（皮肤特写、证件结构等）处理。
                own = float(class_probs[NAMES.index(label)]) if label in NAMES else 0.0
                confident_other = label not in PERSON_UMBRELLA \
                    and own >= BODY_VETO_SCORE and own >= BODY_VETO_RATIO * max(p_person, p_selfie, p_group)
                if sculpture:
                    label, score, source = "art", round(max(p_art, 0.3), 4), "sculpt"
                elif confident_other:
                    pass
                elif body_n >= 2 and p_group >= BODY_GROUP_RATIO * max(p_person, 1e-6):
                    label, score, source = "group", round(max(p_group, 0.3), 4), "body"
                elif big_faces == 1 and ratio >= SELFIE_FACE_MIN \
                        and p_selfie >= SELFIE_CLIP_MIN * CLASS_FACTOR \
                        and p_selfie >= BODY_SELFIE_RATIO * max(p_person, 1e-6):
                    label, score, source = "selfie", round(max(p_selfie, 0.3), 4), "body"
                else:
                    label, score, source = "person", round(max(p_person, 0.3), 4), "body"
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
                # 全身/腿部人像经常一张脸都检不出来（脸太小或被裁掉），CLIP 仍能把“人”排第一。
                # 这种“人物已经是第一名、且明显拉开第二名”的情况不再按无人脸的高门槛否掉，
                # 否则写真、走秀、红毯全身照会整批掉进“其它”；差距要求提高，海滩空景这类靠边的不跟。
                if person_rank == 1 and face_count == 0:
                    need = min(need, ABS_MIN * CLASS_FACTOR)
                    need_margin = max(need_margin, 0.03)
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
                # 校准生效的类以校准门槛为准，否则这里的 GUARD 会把上面的校准再顶回去。
                gate = CALIB_FLOOR.get(label, GUARD[label])
                reject = (prior < gate * CLASS_FACTOR) or (prior - runner_up) < GUARD_MARGIN_BY_CLASS.get(label, GUARD_MARGIN) * CLASS_FACTOR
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
            # 人物优先兜底：人像写真（尤其半身/全身、精修图）常被 CLIP 投给艺术、二次元或其它，
            # 但这是用户明确的期望——画面主体是人就归人物。
            # 只在“人物分已经和最像的那类咬得很紧（≥80%）”时生效，避免静物/博物馆展柜被抢。
            best_name = NAMES[int(class_probs.argmax())]
            has_face = face_count >= 1 and face_area >= PERSON_FACE_HINT_AREA
            # 肤色检查用来挡住石雕/佛像/海报人脸；但红毯、影棚、冷白调人像会被压成“无肤色”，
            # 所以当最像的类别是“艺术”时放宽（真雕塑的人像分远够不到 80% 这条线）。
            skin_ok = rules.face_skin(image) >= PERSON_RESCUE_SKIN or best_name == "art"
            if source == "clip" and label not in PERSON_UMBRELLA and not looks_drawn \
                    and has_face \
                    and person_rank <= 3 \
                    and person_p >= PERSON_FIRST_PRIOR * CLASS_FACTOR \
                    and person_p >= 0.80 * float(class_probs.max()) \
                    and skin_ok:
                label, score, source = "person", round(max(person_p, 0.3), 4), "face"
            # 人体特写兜底：没有脸、画面是“低细节 + 单色调 + 一大片肤色”时，
            # CLIP 会把它认成美食（烤肉、面条的提示词和皮肤纹理最像）或干脆留在其它。
            # 这类图是写真里的肩背/腿部特写，按“人物优先”收进人物。
            if source == "clip" and face_count == 0 and not looks_drawn \
                    and label in ("food", "other", "selfie", "art"):
                body_edge, body_entropy, body_blob = rules.skin_stats(image)
                strong_body = (body_edge < BODY_FLAT_EDGE and body_entropy < BODY_FLAT_ENTROPY
                               and body_blob >= BODY_FLAT_BLOB)
                # 放宽档只给“CLIP 自己已经投给人物”的图：排名第一说明方向对，
                # 肤色纹理只用来挡掉海滩、沙丘、木纹这类同样平整但没人物的画面。
                soft_body = (person_rank == 1 and body_edge < BODY_SOFT_EDGE
                             and body_entropy < BODY_SOFT_ENTROPY and body_blob >= BODY_SOFT_BLOB)
                if strong_body or soft_body:
                    if person_p >= BODY_PERSON_MIN and person_p * body_blob >= BODY_SKIN_SCORE:
                        label, score, source = "person", round(max(person_p, 0.3), 4), "skin"
            # 风景兜底只对“确实像风景”的暗场网开一面：低分 + 画面明显偏暗 → 退回其他
            if label == "landscape" and source == "clip" and score < LAND_DARK_CUT and rules.brightness(image) < LAND_DARK_LEVEL:
                label, score, source = "other", round(score, 4), "clip"
            # 近邻校准：CLIP 和规则都没收下、要落“其它”时，看本库标注照片里有没有几乎一样的画面。
            # 只用来救回“同场景/同构图”的照片，相似度和 5 邻一致率都得明显过线。
            if label == "other":
                rescued = calibration_rescue(feature)
                if rescued:
                    label, score, source = rescued[0], rescued[1], "calib"
                else:
                    # 近邻也救不回来时，给场景/文档大类一个软门槛的第二次机会。
                    soft = soft_assign(class_probs, other_prob, face_count, body_n)
                    if soft:
                        label, score, source = soft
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
