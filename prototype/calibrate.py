"""本库校准：用手动改过的分类当标注，微调每类的合格门槛。

用法：python calibrate.py <data目录> [输出文件]
只改门槛，不改 CLIP 打分和原型向量；样本/反例不足、区分度不够的类别不写入，
分类器继续用出厂参数（这就是兜底）。
"""
import base64
import hashlib
import importlib.util
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("classify_batch", ROOT / "classify_batch.py")
cb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cb)

import numpy as np


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_samples(data_dir):
    """返回 {assetId: label}，以及 assetId → path 的索引。"""
    labels = {}
    for file in sorted((data_dir / "categories").glob("*.json")):
        try:
            payload = json.loads(file.read_text(encoding="utf-8"))
        except Exception:
            continue
        for asset_id, label in (payload.get("manual") or {}).items():
            if label in cb.NAMES and label != "other":
                labels[asset_id] = label
            elif label == "other":
                labels[asset_id] = "other"
    paths = {}
    try:
        index = json.loads((data_dir / "index.json").read_text(encoding="utf-8"))
    except Exception:
        index = {}
    for asset in index.get("assets") or []:
        if asset.get("id") and asset.get("path"):
            paths[asset["id"]] = asset["path"]
    return labels, paths


def extract(feature_session, input_name, path):
    try:
        image = cb.load_image(path)
        if image is None:
            return None
        height, width = image.shape[:2]
        scale = cb.SIZE / min(height, width)
        work = cb.cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cb.cv2.INTER_AREA) if scale < 1 else image
        crop = cb.preprocess(work)
        feature = feature_session.run(None, {input_name: crop})[0][0]
        return (feature / (np.linalg.norm(feature) or 1)).astype(np.float32)
    except Exception:
        return None


def best_threshold(pos_scores, neg_scores):
    """在“本类正样本 vs 被标成别的类（含其他）的样本”上扫阈值。

    目标是让同类照片别再掉进「其他」，所以优先取“精确率 >= 0.85 且召回 >= 0.85 的最低门槛”；
    达不到这条线（样本太杂、类别天生不纯）就退回 F1 最优点，不和数据较劲。
    实测把门槛一味往低放会让风景的精确率从 0.92 掉到 0.55——那不是修复，是制造新错误。
    """
    if not pos_scores or not neg_scores:
        return None, 0.0
    best_f1, best_t = 0.0, None
    for step in range(10, 61):
        t = step * 0.005
        tp = sum(1 for score in pos_scores if score >= t)
        fp = sum(1 for score in neg_scores if score >= t)
        fn = len(pos_scores) - tp
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        if f1 > best_f1:
            best_f1, best_t = f1, t
        if precision >= 0.85 and recall >= 0.85:
            return t, f1
    return best_t, best_f1


def quantize(vectors):
    """unit float32 → int8（base64），体积压到 1/4，近邻相似度误差 <0.01。"""
    matrix = np.asarray(vectors, dtype=np.float32)
    q = np.round(np.clip(matrix, -1.0, 1.0) * 127.0).astype(np.int8)
    return base64.b64encode(q.tobytes()).decode("ascii")



def main():
    data_dir = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "data")
    out_file = Path(sys.argv[2]) if len(sys.argv) > 2 else data_dir / "calibration.json"
    started = time.perf_counter()
    labels, paths = load_samples(data_dir)
    usable = [(asset_id, label) for asset_id, label in labels.items() if asset_id in paths]
    if not usable:
        emit({"ok": False, "reason": "no-samples", "message": "还没有手动改过的分类，先改几张再来校准"})
        return
    emit({"progress": f"共 {len(usable)} 条标注，开始提取图像特征"})
    protos, negatives = cb.prototypes()
    vision = cb.session("clip-vision-quantized.onnx", 2)
    input_name = vision.get_inputs()[0].name

    # 每类最多取 400 张，控制耗时；样本多的类别权重已经封顶，多取也无益。
    by_class = {}
    for asset_id, label in usable:
        by_class.setdefault(label, []).append((asset_id, paths[asset_id]))
    total = sum(len(items[:400]) for items in by_class.values())
    emit({"stage": "prepare", "done": 0, "total": total, "progress": f"共 {len(usable)} 条标注，开始提取图像特征"})
    features = {}
    done = 0
    for label, items in by_class.items():
        picked = items[:400]
        for asset_id, path in picked:
            vec = extract(vision, input_name, path)
            if vec is not None:
                features[asset_id] = (label, vec)
            done += 1
            if done % 10 == 0 or done == total:
                emit({"stage": "extract", "done": done, "total": total,
                      "progress": f"提取图像特征 {done}/{total}"})
        emit({"stage": "extract", "done": done, "total": total,
              "progress": f"{label}: {sum(1 for a, _ in features.items() if features[a][0] == label)} 张特征就绪"})
    emit({"stage": "fit", "done": total, "total": max(total, 1), "progress": "特征提取完成，正在拟合门槛…"})

    classes = {}
    counts = {}
    for _asset_id, (label, vec) in features.items():
        counts.setdefault(label, []).append(vec)
    for label, vectors in counts.items():
        if label == "other":
            continue
        classes[label] = {"count": len(vectors)}

    # 用出厂文本原型算分（和真实分类完全一致），再在你的标注上找最适合本库的门槛。
    probs = {asset_id: cb.probabilities(vec, protos, negatives)[0] for asset_id, (_label, vec) in features.items()}
    for label in list(classes):
        if label in cb.CALIB_HARD_CLASSES:
            # 结构类靠卡片比例/白纸版面/二维码证据成立，几十张标注推不翻，保持出厂门槛。
            classes[label]["skipped"] = "结构类不参与校准"
            continue
        index = cb.NAMES.index(label)
        if classes[label]["count"] < cb.CALIB_MIN_SAMPLES:
            classes[label]["skipped"] = "样本不足"
            continue
        # 负样本 = 你标成别的类（含「其他」）的所有照片，这才是真实的反例。
        # 反例太少时算出的门槛必然偏低（低门槛就能分干净少数反例），宁可不改，用出厂值兜底。
        negatives_ids = [a for a, (lab, _vec) in features.items() if lab != label]
        if len(negatives_ids) < cb.CALIB_MIN_SAMPLES:
            classes[label]["skipped"] = "反例不足"
            continue
        pos_scores = [float(probs[a][index]) / cb.CLASS_FACTOR for a in features if features[a][0] == label]
        neg_scores = [float(probs[a][index]) / cb.CLASS_FACTOR for a in negatives_ids]
        threshold, f1 = best_threshold(pos_scores, neg_scores)
        if not threshold or f1 < 0.6:
            # 区分度不够（比如只有十几张建筑、又和风景高度重叠），宁可用出厂值，
            # 否则几十张样本会把整类门槛拉到一个和真实分布无关的位置。
            classes[label]["skipped"] = "区分度不足"
            classes[label]["f1"] = round(f1, 3)
            continue
        # 门槛相对“出厂合格线”（绝对门槛与 GUARD 里更严的那个）浮动，只许往下放到 70%，向上最多 105%。
        base = cb.factory_floor(label)
        classes[label]["thresholdRaw"] = round(threshold, 4)
        classes[label]["base"] = round(base, 4)
        classes[label]["threshold"] = round(min(base * cb.CALIB_UP, max(base * cb.CALIB_DOWN, threshold)), 4)
        classes[label]["f1"] = round(f1, 3)

    # 标注照片的图像特征一起存下来：分类时判到「其它」的照片可以先和它们比一比，
    # 同场景/同构图的照片就能直接沿用你的标注，而不是靠门槛去猜。
    neighbors = {"dim": 0, "classes": {}}
    for label, vectors in counts.items():
        if label == "other" or label in cb.CALIB_HARD_CLASSES:
            continue
        picked = vectors[:400]
        if not picked:
            continue
        neighbors["dim"] = len(picked[0])
        neighbors["classes"][label] = quantize(picked)

    payload = {
        "version": 2,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "promptVersion": cb.PROMPT_VERSION,
        "source": hashlib.sha1(json.dumps(sorted(labels.items())).encode("utf-8")).hexdigest()[:12],
        "samples": len(features),
        "classes": classes,
        "neighbors": neighbors,
        "minSamples": cb.CALIB_MIN_SAMPLES,
    }
    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    tmp.replace(out_file)
    emit({
        "ok": True,
        "samples": payload["samples"],
        "builtAt": payload["builtAt"],
        "seconds": round(time.perf_counter() - started, 1),
        "classes": {name: {"count": entry["count"], "threshold": entry.get("threshold"), "f1": entry.get("f1")} for name, entry in classes.items()},
    })


if __name__ == "__main__":
    main()
