// 人脸聚类纯逻辑单测（node:test）。
// 只喂构造向量，不加载 ONNX、不调 Python worker、不扫素材库。
// 运行：node --test prototype/tests/face-cluster.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cosine, clusterFaces, CLUSTER_DEFAULTS } from '../face-cluster.mjs';

// 构造一张喂给聚类的人脸；embedding 用单位向量，quality 仅用于排序。
function face(vec, assetId, assetType = 'image', folder = 'f') {
  return {
    embedding: vec,
    assetId,
    assetType,
    folder,
    quality: { minSide: 60, sharpness: 30 },
    score: 0.9,
  };
}

test('cosine：相同向量为 1，正交向量为 0，零向量不除零', () => {
  assert.ok(Math.abs(cosine([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9);
  assert.equal(cosine([0, 0, 0], [1, 0, 0]), 0);
});

test('相似人脸并入同组，差异明显的另起一组', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'a'),
    face([0.99, 0.01, 0], 'b'),
    face([0, 1, 0], 'c'),
  ]);
  assert.equal(groups.length, 2);
  const sizes = groups.map((g) => g.faceCount).sort((x, y) => y - x);
  assert.deepEqual(sizes, [2, 1]);
});

test('二次合并：两组高度相似时并为一组', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'a'),
    face([0.98, 0, 0.02], 'b'),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].faceCount, 2);
});

test('参数覆盖：调高 threshold 后近向量也会拆成两组', () => {
  // 两向量余弦 ≈ 0.9998；门槛抬到 0.9999 以上即不并入、也不二次合并。
  const groups = clusterFaces(
    [face([1, 0, 0], 'a'), face([0.98, 0, 0.02], 'b')],
    { threshold: 0.9999, mergeThreshold: 0.9999 },
  );
  assert.equal(groups.length, 2);
});

test('视频折叠：同一视频多帧合成一个单元，单人一票', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'v1', 'video'),
    face([0.99, 0.02, 0], 'v1', 'video'),
    face([0, 1, 0], 'v2', 'video'),
  ]);
  assert.equal(groups.length, 2);
  const sizes = groups.map((g) => g.faceCount).sort((x, y) => y - x);
  assert.deepEqual(sizes, [2, 1]);
});

test('默认参数集完整暴露，便于按环境变量对比口径', () => {
  assert.ok(CLUSTER_DEFAULTS.threshold > 0);
  assert.ok(CLUSTER_DEFAULTS.mergeThreshold >= CLUSTER_DEFAULTS.threshold - 0.1);
});

test('同素材互斥：同一 assetId 的两张低相似脸不互相并入', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'x'),
    face([0, 0, 1], 'x'),
    face([0, 1, 0], 'y'),
  ]);
  assert.equal(groups.length, 3);
  const xGroups = groups.filter((g) => g.faces.some((f) => f.assetId === 'x'));
  assert.equal(xGroups.length, 2);
});

test('同素材互斥：共享 assetId 但质心低于豁免门槛，二次合并不并入', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'x'),
    face([0, 0, 1], 'x'),
  ]);
  assert.equal(groups.length, 2);
});

test('高质心豁免：共享 assetId 但两组典型质心极高且无目录冲突，二次合并豁免并入', () => {
  const groups = clusterFaces([
    face([1, 0, 0], 'x'),
    face([0.99, 0.01, 0], 'x'),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].faceCount, 2);
});
