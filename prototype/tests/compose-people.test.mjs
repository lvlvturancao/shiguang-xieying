// 人物分组挂载纯逻辑单测（node:test）。
// 只喂构造向量与人脸记录，不加载 ONNX、不调 Python worker、不扫素材库。
// 运行：node --test prototype/tests/compose-people.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composePeopleFromGroups } from '../lib/compose-people.mjs';

// 构造一个聚类簇：centroid 为单位向量，faces 带素材归属。
function grp(centroid, assetIds, folder = 'f', reps = []) {
  return {
    centroid,
    faces: assetIds.map((id, i) => ({ assetId: id, folder, box: [0, 0, 1, 1], frameIndex: 0, embedding: reps[i]?.embedding || centroid })),
    reps,
  };
}

function person(id, name, centroid, assetIds, mergedIds) {
  return {
    id, name, sourceId: 's1', centroid, assetIds,
    folders: ['f'], hits: assetIds.map((assetId) => ({ assetId, box: [0, 0, 1, 1], frameIndex: 0 })),
    faceCount: assetIds.length, mergedIds: mergedIds || [],
  };
}

test('全量重跑：相似新簇并入人工锚点，保留其命名与归属', () => {
  const previous = [
    person('p1', '张三', [1, 0, 0], ['a1'], ['old-1']), // 人工锚点
    person('p2', '待确认人物 2', [0, 1, 0], ['b1']),  // 自动分组
  ];
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people, joined } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  assert.equal(joined, 1);
  assert.equal(people.length, 1); // 未接上的自动旧壳被丢弃
  const anchor = people.find((p) => p.id === 'p1');
  assert.ok(anchor, '人工锚点应保留');
  assert.equal(anchor.name, '张三');
  assert.deepEqual(anchor.mergedIds, ['old-1']);
  assert.ok(anchor.assetIds.includes('a1') && anchor.assetIds.includes('a2'));
});

test('全量重跑：非锚点旧壳接上后以新簇重建，历史残留 hits 不保留', () => {
  const previous = [person('p2', '待确认人物 2', [1, 0, 0], ['b1'])]; // 自动分组，旧壳残留 b1
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  assert.equal(people.length, 1);
  const rebuilt = people.find((p) => p.id === 'p2');
  assert.ok(rebuilt);
  assert.ok(rebuilt.assetIds.includes('a2'), '新簇脸应进入重建壳');
  assert.ok(!rebuilt.assetIds.includes('b1'), '旧壳残留 b1 应被丢弃');
});

test('全量重跑：非锚点旧壳被两个新簇接上时，两簇合并且无旧残留', () => {
  const previous = [person('p2', '待确认人物 2', [1, 0, 0], ['b1'])];
  const groups = [grp([0.99, 0.01, 0], ['a2']), grp([0.98, 0, 0.02], ['a3'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  const rebuilt = people.find((p) => p.id === 'p2');
  assert.ok(rebuilt.assetIds.includes('a2') && rebuilt.assetIds.includes('a3'));
  assert.ok(!rebuilt.assetIds.includes('b1'));
});

test('全量重跑：本次没接上的人工锚点仍保留，不被自动聚类拆散', () => {
  const previous = [person('p1', '张三', [1, 0, 0], ['a1'], ['old-1'])];
  const groups = [grp([0, 1, 0], ['z1'])]; // 与锚点正交，接不上
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  assert.equal(people.length, 2); // 锚点保留 + 新建簇
  const anchor = people.find((p) => p.id === 'p1');
  assert.ok(anchor && anchor.name === '张三');
  assert.ok(people.some((p) => p.assetIds.includes('z1')));
});

test('增量模式：现有分组全部保留，新脸并入最相似的组', () => {
  const previous = [
    person('p1', '张三', [1, 0, 0], ['a1']),
    person('p2', '待确认人物 2', [0, 1, 0], ['b1']),
  ];
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'incremental', previous, sourceId: 's1' });
  assert.equal(people.length, 2); // 增量不清旧壳
  assert.ok(people.some((p) => p.id === 'p2'));
  assert.ok(people.find((p) => p.id === 'p1').assetIds.includes('a2'));
});

test('无前序分组时，全量与增量都正常新建簇', () => {
  const groups = [grp([1, 0, 0], ['x1']), grp([0, 1, 0], ['y1'])];
  const full = composePeopleFromGroups(groups, { mode: 'full', previous: [], sourceId: 's1' });
  const inc = composePeopleFromGroups(groups, { mode: 'incremental', previous: [], sourceId: 's1' });
  assert.equal(full.people.length, 2);
  assert.equal(inc.people.length, 2);
});

test('全量重跑：manual 改名锚点即使无合并记录也保留旧脸', () => {
  const previous = [{
    id: 'p1', name: '张三', nameSource: 'manual', sourceId: 's1',
    centroid: [1, 0, 0], assetIds: ['a1'], folders: ['f'],
    hits: [{ assetId: 'a1', box: [0, 0, 1, 1], frameIndex: 0 }],
    faceCount: 1, mergedIds: [],
  }];
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  const anchor = people.find((p) => p.id === 'p1');
  assert.ok(anchor, 'manual 锚点应保留');
  assert.ok(anchor.assetIds.includes('a1') && anchor.assetIds.includes('a2'));
});

test('全量重跑：folder 自动命名组也算锚点，旧脸保留不被重建', () => {
  const previous = [{
    id: 'p2', name: '波多野', nameSource: 'folder', sourceId: 's1',
    centroid: [1, 0, 0], assetIds: ['b1'], folders: ['f'],
    hits: [{ assetId: 'b1', box: [0, 0, 1, 1], frameIndex: 0 }],
    faceCount: 1, mergedIds: [],
  }];
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  const anchor = people.find((p) => p.id === 'p2');
  assert.ok(anchor);
  assert.ok(anchor.assetIds.includes('b1') && anchor.assetIds.includes('a2'));
});

test('全量重跑：历史遗留名字（无 nameSource/mergedIds）也算锚点，旧脸保留', () => {
  const previous = [{
    id: 'p3', name: '旧名', sourceId: 's1', centroid: [1, 0, 0], assetIds: ['c1'], folders: ['f'],
    hits: [{ assetId: 'c1', box: [0, 0, 1, 1], frameIndex: 0 }], faceCount: 1, mergedIds: [],
  }];
  const groups = [grp([0.99, 0.01, 0], ['a3'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'full', previous, sourceId: 's1' });
  const anchor = people.find((p) => p.id === 'p3');
  assert.ok(anchor);
  assert.ok(anchor.assetIds.includes('c1') && anchor.assetIds.includes('a3'));
});

test('增量：撤销命名待重建组被新簇接上，按新簇重建并清掉标记', () => {
  const old = person('p2', '待确认人物 2', [1, 0, 0], ['b1']);
  old.pendingRebuild = true;
  const groups = [grp([0.99, 0.01, 0], ['a2'])];
  const { people } = composePeopleFromGroups(groups, { mode: 'incremental', previous: [old], sourceId: 's1' });
  const rebuilt = people.find((p) => p.id === 'p2');
  assert.ok(rebuilt, '重建壳应保留');
  assert.ok(rebuilt.assetIds.includes('a2'), '新簇脸进入重建壳');
  assert.ok(!rebuilt.assetIds.includes('b1'), '旧壳残留 b1 被丢弃');
  assert.equal(rebuilt.pendingRebuild, undefined, '重建后待重建标记应清除');
});

test('增量：撤销命名待重建组没被新簇接上，旧壳直接丢弃', () => {
  const old = person('p2', '待确认人物 2', [1, 0, 0], ['b1']);
  old.pendingRebuild = true;
  const groups = [grp([0, 1, 0], ['z1'])]; // 正交，接不上
  const { people } = composePeopleFromGroups(groups, { mode: 'incremental', previous: [old], sourceId: 's1' });
  assert.ok(!people.some((p) => p.id === 'p2'), '未接上的待重建旧壳应丢弃');
  assert.ok(people.some((p) => p.assetIds.includes('z1')), '新簇仍新建');
});

test('增量：并入旧组后重选代表脸并持久化，新建组落库代表脸', () => {
  const old = person('p1', '张三', [1, 0, 0], ['a1']);
  old.reps = [{ embedding: [1, 0, 0], assetId: 'a1', path: '/a1', box: [0, 0, 1, 1], score: 0.9, quality: { minSide: 120, sharpness: 40 }, frameIndex: 0 }];
  const groups = [grp([0.99, 0.01, 0], ['a2'], 'f', [{ embedding: [0.99, 0.01, 0], assetId: 'a2', path: '/a2', box: [0, 0, 1, 1], score: 0.9, quality: { minSide: 120, sharpness: 40 }, frameIndex: 0 }])];
  const { people } = composePeopleFromGroups(groups, { mode: 'incremental', previous: [old], sourceId: 's1' });
  const merged = people.find((p) => p.id === 'p1');
  assert.ok(merged, '相似新簇应并入旧组');
  assert.ok(Array.isArray(merged.reps) && merged.reps.length > 0, '并入后代表脸应持久化');
  assert.ok(merged.reps.every((r) => Array.isArray(r.embedding) && r.assetId));

  const fresh = composePeopleFromGroups(
    [grp([0, 1, 0], ['n1'], 'f', [{ embedding: [0, 1, 0], assetId: 'n1', path: '/n1', box: [0, 0, 1, 1], score: 0.9, quality: { minSide: 120, sharpness: 40 }, frameIndex: 0 }])],
    { mode: 'incremental', previous: [], sourceId: 's1' },
  );
  const created = fresh.people[0];
  assert.ok(Array.isArray(created.reps) && created.reps.length === 1, '新建组落库代表脸');
});
