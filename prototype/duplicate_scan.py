"""重复文件扫描：先找字节级重复，再用感知哈希找同图不同尺寸/不同压缩。

用法: python duplicate_scan.py <task.json>
任务: {"items":[{"id","path","type","size","modifiedAt","thumbPath"}]}

输出（每行一个 JSON）:
    {"p": 1200, "t": 10556}                      进度
    {"stage": "exact", "groups": [...]}          第一阶段：完全相同的文件（秒级）
    {"done": true, "groups": [...], "seconds"}   最终结果（含相似图片）

分组内 items 已按“建议保留”排序，第一项即建议保留：分辨率最高 → 文件最大 → 修改时间最早。
判重口径：
  · 完全重复：大小相同 + 首 128KB 内容哈希相同（视频同样适用，不整段读盘）
  · 相似图片：宽高比接近 + dHash 汉明距离 ≤ 6；哈希优先用本地缩略图，尺寸只在确定成组后才读文件头
"""
import hashlib
import json
import os
import re
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np

HEAD_BYTES = 128 * 1024
HASH_DISTANCE = 6
ASPECT_TOLERANCE = 0.06


def head_hash(path):
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            remaining = HEAD_BYTES
            while remaining > 0:
                chunk = handle.read(min(65536, remaining))
                if not chunk:
                    break
                digest.update(chunk)
                remaining -= len(chunk)
    except Exception:
        return None
    return digest.hexdigest()[:24]


def image_size(path):
    """只读文件头取原始像素尺寸，不解码整张图。"""
    try:
        from PIL import Image
        with Image.open(path) as image:
            return image.size
    except Exception:
        return (0, 0)


def dhash(path):
    """64 位感知哈希：缩到 9x8 灰度后比较相邻像素。"""
    if not path or not os.path.exists(path):
        return None
    try:
        image = cv2.imread(path, cv2.IMREAD_REDUCED_COLOR_2)
        if image is None:
            return None
        gray = cv2.cvtColor(cv2.resize(image, (9, 8), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        bits = (gray[:, 1:] > gray[:, :-1]).flatten()
        value = 0
        for bit in bits:
            value = (value << 1) | int(bit)
        return np.uint64(value)
    except Exception:
        return None


class Union:
    def __init__(self, total):
        self.parent = list(range(total))

    def find(self, index):
        while self.parent[index] != index:
            self.parent[index] = self.parent[self.parent[index]]
            index = self.parent[index]
        return index

    def union(self, left, right):
        left_root, right_root = self.find(left), self.find(right)
        if left_root != right_root:
            self.parent[right_root] = left_root


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


COPY_MARK = re.compile(r"(\(\d+\)|（\d+）| - 副本$| - Copy$|_copy\d*$| copy\d*$)", re.IGNORECASE)


def build_groups(items, union, dims, total, blocked=None):
    blocked = blocked or set()
    buckets = defaultdict(list)
    for index in range(total):
        if index in blocked:
            continue
        buckets[union.find(index)].append(index)
    output = []
    for members in buckets.values():
        if len(members) < 2:
            continue
        entries = []
        for index in members:
            item = items[index]
            width, height = dims.get(index, (0, 0))
            name = item.get("fileName") or Path(item.get("path") or "").name
            stem = Path(name).stem
            entries.append({
                "id": item.get("id"),
                "type": item.get("type"),
                "size": int(item.get("size") or 0),
                "modifiedAt": item.get("modifiedAt"),
                "width": int(width),
                "height": int(height),
                "name": name,
                "folder": item.get("relativePath") or item.get("folder") or "",
                "copy": bool(COPY_MARK.search(stem)),
            })
        # 保留建议：没有 "(1)""副本" 这类重命名痕迹优先 → 分辨率最高 → 文件最大 → 修改时间最早
        entries.sort(key=lambda e: (e["copy"], -(e["width"] * e["height"]), -e["size"], str(e.get("modifiedAt") or "")))
        entries[0]["keep"] = True
        for entry in entries[1:]:
            entry["keep"] = False
        output.append({"keepId": entries[0]["id"], "items": entries, "wasted": sum(e["size"] for e in entries[1:])})
    output.sort(key=lambda g: -g["wasted"])
    return output


def main():
    task = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    items = task.get("items") or []
    total = len(items)
    union = Union(total)
    started = time.perf_counter()
    budget = max(1, total * 1.6)
    progress = 0

    # 1) 字节级重复：只有同尺寸候选才读文件头，网络盘上并发读避免被单次往返拖慢
    same_size = defaultdict(list)
    for index, item in enumerate(items):
        size = int(item.get("size") or 0)
        if size > 0:
            same_size[size].append(index)
    deep = bool(task.get("deep"))
    candidates = [index for bucket in same_size.values() if len(bucket) > 1 for index in bucket]
    # 深度模式里图片反正要解码算 dHash（完全相同的图哈希必然一致），就不再额外读一遍文件头
    if deep:
        candidates = [index for index in candidates if items[index].get("type") != "image"]
    if candidates:
        with ThreadPoolExecutor(max_workers=14) as pool:
            futures = {pool.submit(head_hash, items[index]["path"]): index for index in candidates}
            heads = {}
            for future in as_completed(futures):
                heads[futures[future]] = future.result()
                progress += 1
                if progress % 200 == 0:
                    emit({"p": min(budget, progress), "t": budget})
    else:
        heads = {}
    by_head = defaultdict(list)
    for index in candidates:
        digest = heads.get(index)
        if digest:
            by_head[(int(items[index].get("size") or 0), digest)].append(index)
    for members in by_head.values():
        for other in members[1:]:
            union.union(members[0], other)
    emit({"stage": "exact", "groups": build_groups(items, union, {}, total)})
    if not task.get("deep"):
        emit({"done": True, "groups": build_groups(items, union, {}, total), "seconds": round(time.perf_counter() - started, 1)})
        return

    # 2) 相似图片：缩略图 dHash（并行，JPEG 解码会释放 GIL）；按“路径+大小+修改时间”缓存，重扫只算新增
    prints = {}
    image_indexes = [index for index, item in enumerate(items) if item.get("type") == "image"]
    cache_file = task.get("cachePath") or ""
    cache = {}
    if cache_file and os.path.exists(cache_file):
        try:
            with open(cache_file, "r", encoding="utf-8") as handle:
                cache = json.load(handle)
        except Exception:
            cache = {}
    cache_key = lambda item: f"{item['path']}|{item.get('size')}|{item.get('modifiedAt')}"
    pending = []
    for index in image_indexes:
        cached = cache.get(cache_key(items[index]))
        if isinstance(cached, int):
            prints[index] = np.uint64(cached)
        else:
            pending.append(index)
    done_since_save = 0
    with ThreadPoolExecutor(max_workers=14) as pool:
        futures = {pool.submit(dhash, items[index].get("thumbPath") or items[index]["path"]): index for index in pending}
        for future in as_completed(futures):
            index = futures[future]
            value = future.result()
            if value is not None:
                prints[index] = value
                cache[cache_key(items[index])] = int(value)
            progress += 1
            done_since_save += 1
            if progress % 100 == 0:
                emit({"p": min(budget, progress), "t": budget})
            if cache_file and done_since_save >= 200:
                done_since_save = 0
                try:
                    tmp = cache_file + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as handle:
                        json.dump(cache, handle)
                    os.replace(tmp, cache_file)
                except Exception:
                    pass
    if cache_file:
        try:
            with open(cache_file, "w", encoding="utf-8") as handle:
                json.dump(cache, handle)
        except Exception:
            pass

    indexes = list(prints)
    if len(indexes) > 1:
        values = np.array([prints[i] for i in indexes], dtype=np.uint64)
        # 比例过滤放到确定候选之后再做，这里先只按哈希距离聚类
        block = 512
        for start in range(0, len(indexes), block):
            chunk = values[start:start + block]
            xor = np.bitwise_xor(chunk[:, None], values[None, :])
            distance = np.zeros(xor.shape, dtype=np.int16)
            for shift in range(64):
                distance += ((xor >> np.uint64(shift)) & np.uint64(1)).astype(np.int16)
            rows, cols = np.nonzero(distance <= HASH_DISTANCE)
            for row, col in zip(rows, cols):
                left = indexes[start + int(row)]
                right = indexes[int(col)]
                if left < right:
                    union.union(left, right)

    # 3) 只对已成组的图片读尺寸，并把宽高比离群的成员踢出该组（避免 16:9 与 1:1 被硬凑在一起）
    dims = {}
    blocked = set()
    buckets = defaultdict(list)
    for index in range(total):
        buckets[union.find(index)].append(index)
    for members in list(buckets.values()):
        if len(members) < 2:
            continue
        pending = [index for index in members if items[index].get("type") == "image" and index not in dims]
        if pending:
            with ThreadPoolExecutor(max_workers=10) as pool:
                for index, size in zip(pending, pool.map(lambda i: image_size(items[i]["path"]), pending)):
                    dims[index] = size
        images = [index for index in members if index in dims]
        if len(images) > 1:
            ratios = {index: dims[index][0] / max(1, dims[index][1]) for index in images}
            reference = sorted(ratios.values())[len(ratios) // 2]
            for index, ratio in ratios.items():
                if abs(ratio - reference) / max(0.01, reference) > ASPECT_TOLERANCE:
                    blocked.add(index)

    groups = build_groups(items, union, dims, total, blocked)
    emit({"done": True, "groups": groups, "seconds": round(time.perf_counter() - started, 1)})


if __name__ == "__main__":
    main()
