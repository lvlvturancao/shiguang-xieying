# -*- coding: utf-8 -*-
"""用多模态模型复核某个库里「其他」分类的图片，把误入「其他」的图片改判到具体分类。

只处理当前标签为 other、且没有人工标注的图片；默认只预览（--apply 才写回）。
令牌从用户主目录 .bailian-api-token 读取，脚本不打印、不落盘。

用法：
  python vlm_review.py --source <sourceId>            # 预览，不改数据
  python vlm_review.py --source <sourceId> --apply    # 写回分类结果（自动备份）
"""
import argparse
import base64
import io
import json
import os
import sys
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
API = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
MODEL = "qwen3-vl-plus"
MIN_CONF = 0.75

LABELS = {
    "风景": "landscape", "植物": "plant", "人物": "person", "自拍": "selfie", "合影": "group",
    "美食": "food", "动物": "animal", "数码": "digital", "文字": "scan", "票据": "receipt",
    "卡证": "card", "二维码": "qrcode", "二次元": "anime", "人文": "art", "建筑": "architecture",
}
PROMPT = (
    "你是图片分类器。只能从下面类别里选一个：风景、植物、人物、自拍、合影、美食、动物、数码、"
    "文字、票据、卡证、二维码、二次元、人文、建筑、其他。\n"
    "判定标准：\n"
    "风景＝自然或城市远景、海/湖/河/山/天空/港口码头/日落、建筑外观所在的整体环境；\n"
    "建筑＝以建筑本体为主体（楼、塔、桥、城墙、室内外建筑结构）；\n"
    "人文＝街拍、市集、展馆、演出、节庆、民俗等以人的活动或人文场景为主体；\n"
    "植物＝花朵、树叶、草地、树木特写为主体；\n"
    "动物＝以动物为主体（含水族馆里的鱼、水母等）；\n"
    "其他＝室内房间、商品、杂物、屏幕截图、无法归入以上的内容。\n"
    "只输出一行 JSON：{\"cat\":\"类别\",\"conf\":0到1的小数}"
)


def token():
    path = os.path.expanduser("~/.bailian-api-token")
    with open(path, encoding="utf-8") as handle:
        return handle.read().strip()


def encode(path, max_side=768, quality=72):
    from PIL import Image
    with Image.open(path) as im:
        im = im.convert("RGB")
        im.thumbnail((max_side, max_side))
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=quality)
    return base64.b64encode(buf.getvalue()).decode()


def ask(path, key, retries=3):
    try:
        b64 = encode(path)
    except Exception as exc:  # noqa: BLE001
        return {"error": "decode: %s" % str(exc)[:60]}
    payload = json.dumps({
        "model": MODEL,
        "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + b64}},
            {"type": "text", "text": PROMPT},
        ]}],
        "temperature": 0.0,
        "max_tokens": 64,
    }).encode()
    for attempt in range(retries):
        req = urllib.request.Request(API, data=payload, headers={
            "Authorization": "Bearer " + key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.loads(resp.read().decode())
            text = body["choices"][0]["message"]["content"].strip()
            text = text[text.find("{"):text.rfind("}") + 1]
            return json.loads(text)
        except Exception as exc:  # noqa: BLE001
            if attempt == retries - 1:
                return {"error": str(exc)[:120]}
            time.sleep(1.5 * (attempt + 1))
    return {"error": "unknown"}


def load_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--min-conf", type=float, default=MIN_CONF)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()

    db = load_json(os.path.join(DATA, "index.json"))
    cat_path = os.path.join(DATA, "categories", args.source + ".json")
    cats = load_json(cat_path)
    assets = {a["id"]: a for a in db["assets"] if a["sourceId"] == args.source}
    manual = cats.get("manual") or {}
    targets = [aid for aid, value in (cats.get("items") or {}).items()
               if value and value[0] == "other" and aid in assets and aid not in manual]
    if args.limit:
        targets = targets[:args.limit]
    print("待复核 %d 张" % len(targets), flush=True)
    if not targets:
        return

    key = token()
    cache_path = os.path.join(DATA, "vlm-review-%s.json" % args.source)
    cache = {}
    if os.path.exists(cache_path):
        cache = {row["id"]: row for row in load_json(cache_path).get("rows", [])}

    todo = [aid for aid in targets if aid not in cache or "error" in cache[aid].get("result", {})]
    print("需要请求 %d 张（缓存命中 %d）" % (len(todo), len(targets) - len(todo)), flush=True)

    def work(aid):
        res = ask(assets[aid]["path"], key)
        return {"id": aid, "name": assets[aid]["fileName"], "result": res}

    done = 0
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for row in pool.map(work, todo):
            cache[row["id"]] = row
            done += 1
            if done % 20 == 0:
                print("  已处理 %d/%d" % (done, len(todo)), flush=True)

    rows = [cache[aid] for aid in targets if aid in cache]
    with open(cache_path, "w", encoding="utf-8") as handle:
        json.dump({"model": MODEL, "rows": rows}, handle, ensure_ascii=False, indent=1)

    moves, errs = Counter(), Counter()
    for row in rows:
        res = row["result"]
        cat = res.get("cat")
        if not cat:
            errs["error"] += 1
            continue
        if cat in LABELS and float(res.get("conf", 0)) >= args.min_conf:
            moves[LABELS[cat]] += 1
        else:
            errs[cat] += 1
    print("可迁移：", moves.most_common())
    print("保留其他：", errs.most_common())

    if not args.apply:
        print("预览模式，未写入。加 --apply 生效。")
        return

    if os.path.exists(cat_path + ".bak-vlm") is False:
        with open(cat_path + ".bak-vlm", "w", encoding="utf-8") as handle:
            json.dump(cats, handle, ensure_ascii=False)
    changed = 0
    for row in rows:
        res = row["result"]
        cat = res.get("cat")
        if cat in LABELS and float(res.get("conf", 0)) >= args.min_conf:
            cats["items"][row["id"]] = [LABELS[cat], round(float(res["conf"]), 4)]
            changed += 1
    cats["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    with open(cat_path, "w", encoding="utf-8") as handle:
        json.dump(cats, handle, ensure_ascii=False)
    print("已写回 %d 张，备份在 %s.bak-vlm" % (changed, cat_path))


if __name__ == "__main__":
    main()
