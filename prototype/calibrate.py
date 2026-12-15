"""本库校准：用手动改过的分类当标注，微调每类的合格门槛。

用法：python calibrate.py <data目录> [输出文件]
只改门槛，不改 CLIP 打分和原型向量；样本/反例不足、区分度不够的类别不写入，
分类器继续用出厂参数（这就是兜底）。
"""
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
    """在「本类正样本 vs 被标为其他的样本」上扫阈值，取 F1 最高且不过度收紧的那个。"""
    if not pos_scores or not neg_scores:
        return None, 0.0
    best_t, best_f1 = None, 0.0
    for step in range(11, 61):
        t = step * 0.005
        tp = sum(1 for score in pos_scores if score >= t)
        fp = sum(1 for score in neg_scores if score >= t)
        fn = len(pos_scores) - tp
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        if f1 > best_f1:
            best_t, best_f1 = t, f1
    return best_t, best_f1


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
    features = {}
    for label, items in by_class.items():
        picked = items[:400]
        for asset_id, path in picked:
            vec = extract(vision, input_name, path)
            if vec is not None:
                features[asset_id] = (label, vec)
        emit({"progress": f"{label}: {sum(1 for a, _ in features.items() if features[a][0] == label)} 张特征就绪"})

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
            classes[label]["skipped"] = "区分度不足"
            classes[label]["f1"] = round(f1, 3)
            continue
        # 门槛只在出厂值附近 ±30% 内摆动，避免几十张样本把整类拉飞。
        base = cb.ABS_BY_CLASS.get(label, cb.ABS_MIN)
        classes[label]["thresholdRaw"] = round(threshold, 4)
        classes[label]["base"] = round(base, 4)
        classes[label]["threshold"] = round(min(base * 1.3, max(base * 0.7, threshold)), 4)
        classes[label]["f1"] = round(f1, 3)

    payload = {
        "version": 1,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "promptVersion": cb.PROMPT_VERSION,
        "source": hashlib.sha1(json.dumps(sorted(labels.items())).encode("utf-8")).hexdigest()[:12],
        "samples": len(features),
        "classes": classes,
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
