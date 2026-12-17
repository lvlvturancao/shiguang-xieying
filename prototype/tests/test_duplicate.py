# -*- coding: utf-8 -*-
"""重复文件扫描纯逻辑单测：并查集与分组排序，不读图片、不跑哈希。

运行（必须用自带 runtime Python，避免系统 3.13 与 cp312 二进制不兼容）：
    & 'runtime\\python\\python.exe' -m unittest discover -s prototype/tests -v
"""
import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT / 'work' / 'python-deps'))
sys.path.insert(0, str(PROJECT_ROOT / 'prototype'))

from duplicate_scan import Union, build_groups  # noqa: E402


def make_item(item_id, size, name, modified="2026-01-01T00:00:00Z"):
    return {
        "id": item_id,
        "type": "image",
        "size": size,
        "modifiedAt": modified,
        "fileName": name,
        "path": f"/photos/{name}",
    }


class TestUnion(unittest.TestCase):
    def test_initial_independent(self):
        u = Union(3)
        self.assertEqual(u.find(0), 0)
        self.assertEqual(u.find(1), 1)
        self.assertEqual(u.find(2), 2)

    def test_union_same_root(self):
        u = Union(3)
        u.union(0, 1)
        self.assertEqual(u.find(0), u.find(1))
        self.assertNotEqual(u.find(0), u.find(2))

    def test_transitive(self):
        u = Union(3)
        u.union(0, 1)
        u.union(1, 2)
        self.assertEqual(u.find(0), u.find(2))


class TestBuildGroups(unittest.TestCase):
    def test_group_keeps_original_without_copy_marker(self):
        items = [
            make_item("1", 100, "a.jpg"),
            make_item("2", 200, "b (1).jpg"),
        ]
        dims = {0: (1920, 1080), 1: (1920, 1080)}
        u = Union(2)
        u.union(0, 1)
        groups = build_groups(items, u, dims, 2)

        self.assertEqual(len(groups), 1)
        group = groups[0]
        # 无 "(1)" 副本痕迹的原文件优先保留。
        self.assertEqual(group["keepId"], "1")
        keep = next(e for e in group["items"] if e["keep"])
        self.assertEqual(keep["name"], "a.jpg")
        self.assertFalse(keep["copy"])
        # 浪费体积 = 非保留项大小之和。
        self.assertEqual(group["wasted"], 200)

    def test_single_item_not_grouped(self):
        items = [make_item("1", 100, "a.jpg")]
        u = Union(1)
        groups = build_groups(items, u, {0: (800, 600)}, 1)
        self.assertEqual(groups, [])

    def test_blocked_index_excluded(self):
        items = [
            make_item("1", 100, "a.jpg"),
            make_item("2", 200, "b.jpg"),
        ]
        u = Union(2)
        u.union(0, 1)
        groups = build_groups(items, u, {0: (800, 600), 1: (800, 600)}, 2, blocked={1})
        self.assertEqual(groups, [])

    def test_copy_marker_recognized(self):
        names = ["x.jpg", "x (1).jpg", "x （2）.jpg", "x - 副本.jpg", "x - Copy.jpg"]
        items = [make_item(str(i), 100, n) for i, n in enumerate(names)]
        dims = {i: (800, 600) for i in range(len(names))}
        u = Union(len(names))
        for i in range(1, len(names)):
            u.union(0, i)
        groups = build_groups(items, u, dims, len(names))
        self.assertEqual(len(groups), 1)
        flags = {e["name"]: e["copy"] for e in groups[0]["items"]}
        self.assertFalse(flags["x.jpg"])
        self.assertTrue(all(flags[n] for n in names[1:]))

    def test_higher_resolution_kept_when_no_copy_marker(self):
        items = [
            make_item("1", 300, "small.jpg", modified="2026-01-01T00:00:00Z"),
            make_item("2", 200, "large.jpg", modified="2026-01-02T00:00:00Z"),
        ]
        # 第二项分辨率更高，无副本标记时应优先保留。
        dims = {0: (640, 480), 1: (1920, 1080)}
        u = Union(2)
        u.union(0, 1)
        groups = build_groups(items, u, dims, 2)
        self.assertEqual(groups[0]["keepId"], "2")


if __name__ == "__main__":
    unittest.main()
