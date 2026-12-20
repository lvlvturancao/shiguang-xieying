// 第三层：抽离到 lib/pure.mjs 的纯函数单测。纯数据/纯计算，不碰文件、网络与推理。
// 运行：node --test "prototype/tests/pure.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareVersion, id, typeOf, isWithin, cosine,
  faceQualityWeight, facePairScore, personCentroidFromFaces, suggestionScore,
  validateWindowsFileName, emptyFilterStats, mergeFilterStats, collectFolderClosure,
  pickRepresentatives, joinScore, typicalCentroid, folderConflict, planFolderAnchors,
} from '../lib/pure.mjs';

test('compareVersion：大于 / 等于 / 小于，兼容 v 前缀与预发布段', () => {
  assert.equal(compareVersion('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersion('v0.1.3', '0.1.3'), 0);
  assert.equal(compareVersion('2.0', '2.0.1'), -1);
  // 既有口径：预发布字母段按 0 计，'1.0.0-alpha' 与 '1.0.0' 判等（未实现 semver 预发布排序）。
  assert.equal(compareVersion('1.0.0-alpha', '1.0.0'), 0);
});

test('id：稳定输出 16 位十六进制，不同输入得到不同 id', () => {
  assert.equal(id('abc'), id('abc'));
  assert.match(id('abc'), /^[0-9a-f]{16}$/);
  assert.notEqual(id('abc'), id('abd'));
});

test('typeOf：图片 / 视频 / 未知扩展名', () => {
  assert.equal(typeOf('/photos/a.JPG'), 'image');
  assert.equal(typeOf('clip.mp4'), 'video');
  assert.equal(typeOf('notes.txt'), null);
});

test('isWithin：目录内、目录本身、越界与大小写不敏感', () => {
  assert.equal(isWithin('/photos/sub/a.jpg', '/photos'), true);
  assert.equal(isWithin('/photos', '/photos'), true);
  assert.equal(isWithin('/other/a.jpg', '/photos'), false);
  assert.equal(isWithin('/PHOTOS/a.jpg', '/photos'), true);
});

test('cosine：同向量为 1，正交为 0，零向量不除零', () => {
  assert.ok(Math.abs(cosine([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9);
  assert.equal(cosine([0, 0, 0], [1, 0, 0]), 0);
});

test('faceQualityWeight：脸越大、越清晰、检测分越高，权重越大', () => {
  const small = faceQualityWeight({ quality: { minSide: 48, sharpness: 12 }, score: 0.8 });
  const large = faceQualityWeight({ quality: { minSide: 120, sharpness: 40 }, score: 0.95 });
  assert.ok(large > small);
});

test('facePairScore：两两余弦取 top3 均值；空向量返回 null', () => {
  const score = facePairScore([[1, 0], [0, 1]], [[1, 0]]);
  assert.ok(Math.abs(score - 0.5) < 1e-9);
  assert.equal(facePairScore([], [[1, 0]]), null);
});

test('personCentroidFromFaces：返回归一化质心；无脸回退 fallback', () => {
  const centroid = personCentroidFromFaces(
    [{ embedding: [1, 0] }, { embedding: [0, 1] }],
  );
  const norm = Math.sqrt(centroid[0] ** 2 + centroid[1] ** 2);
  assert.ok(Math.abs(norm - 1) < 1e-9);
  const fallback = [9, 9];
  assert.deepEqual(personCentroidFromFaces([], fallback), fallback);
  assert.equal(personCentroidFromFaces([], null), null);
});

test('suggestionScore：取质心分与代表脸 top3 均值的较大值，并给出最高分队', () => {
  const a = { reps: [{ embedding: [1, 0] }], centroid: [1, 0] };
  const b = { reps: [{ embedding: [0.98, 0.02] }], centroid: [0.98, 0.02] };
  const out = suggestionScore(a, b);
  assert.ok(out.score > 0.9);
  assert.ok(out.centroid > 0.9);
  assert.ok(out.best.faceA && out.best.faceB);
});

test('pickRepresentatives：质量优先、按上限截断，输出携带可比对向量与元信息', () => {
  const faces = [
    { embedding: [1, 0], assetId: 'a', path: '/a', box: [1, 2, 3, 4], score: 0.8, quality: { minSide: 120, sharpness: 40 }, frameIndex: 0 },
    { embedding: [0, 1], assetId: 'b', path: '/b', box: [2, 3, 4, 5], score: 0.9, quality: { minSide: 60, sharpness: 18 }, frameIndex: 1 },
    { embedding: [1, 0.01], assetId: 'c', path: '/c', box: [3, 4, 5, 6], score: 0.85, quality: { minSide: 100, sharpness: 30 }, frameIndex: 0 },
  ];
  const reps = pickRepresentatives(faces, 2);
  assert.equal(reps.length, 2);
  assert.ok(Array.isArray(reps[0].embedding) && reps[0].embedding.length === 2);
  assert.ok(reps.every((r) => r.assetId && r.path && Array.isArray(r.box)));
  // 质量最高的一张必须入选。
  assert.equal(reps[0].assetId, 'a');
});

test('pickRepresentatives：贴近质心的典型脸优先，离群脸不占代表名额', () => {
  const q = (minSide, sharpness, score) => ({ minSide, sharpness, score });
  const faces = [
    { embedding: [1, 0, 0], assetId: 't1', path: '/t1', box: [1, 2, 3, 4], score: 0.8, quality: q(100, 30, 0.8) },
    { embedding: [0.98, 0.02, 0], assetId: 't2', path: '/t2', box: [1, 2, 3, 4], score: 0.8, quality: q(100, 30, 0.8) },
    { embedding: [0.97, 0.03, 0], assetId: 't3', path: '/t3', box: [1, 2, 3, 4], score: 0.8, quality: q(100, 30, 0.8) },
    // 质量最高但正交离群：离质心过远，不应占用代表名额。
    { embedding: [0, 1, 0], assetId: 'out', path: '/out', box: [1, 2, 3, 4], score: 0.99, quality: q(160, 60, 0.99) },
  ];
  const reps = pickRepresentatives(faces, 2, 0.6, { centroidFloor: 0.6 });
  assert.equal(reps.length, 2);
  assert.ok(!reps.some((r) => r.assetId === 'out'));
});

test('typicalCentroid：剔除正交离群脸后，质心贴近典型脸', () => {
  const q = { minSide: 100, sharpness: 30, score: 0.8 };
  const faces = [
    { embedding: [1, 0, 0], quality: q },
    { embedding: [0.98, 0.02, 0], quality: q },
    { embedding: [0.97, 0.03, 0], quality: q },
    { embedding: [0, 1, 0], quality: q },
  ];
  const c = typicalCentroid(faces, { floor: 0.5 });
  assert.ok(cosine(c, [1, 0, 0]) > 0.98);
  assert.equal(typicalCentroid([], null), null);
});

test('folderConflict：双向专属角色目录判冲突；同目录/纯桶段不冲突', () => {
  // 双向专属：白咲舞 vs 立花瑠莉
  assert.equal(folderConflict(['白咲舞\\x'], ['立花瑠莉\\y']), true);
  // 同一角色目录：不冲突
  assert.equal(folderConflict(['京香Julia\\a'], ['京香Julia\\b']), false);
  // 一方纯归档桶段、无明确角色目录：不冲突
  assert.equal(folderConflict(['0归档'], ['立花瑠莉\\y']), false);
  // 一方角色被另一方包含：不冲突
  assert.equal(folderConflict(['白咲舞\\x'], ['白咲舞\\y', '立花瑠莉\\z']), false);
});

test('joinScore：两侧有代表脸时取质心分与交叉分的较小值；一侧缺代表脸回退纯质心', () => {
  const a = { reps: [{ embedding: [1, 0] }], centroid: [1, 0] };
  const bLike = { reps: [{ embedding: [0.98, 0.02] }], centroid: [0.98, 0.02] };
  const like = joinScore(a, bLike);
  assert.ok(like > 0.9);
  // 质心被拉偏（正交）但代表脸仍像：较小值否决，不靠单张代表脸硬拉进组。
  const bCentroidOff = { reps: [{ embedding: [0.98, 0.02] }], centroid: [0, 1] };
  assert.ok(joinScore(a, bCentroidOff) < 0.2);
  // 老库无 reps：回退质心余弦。
  const bNoReps = { reps: [], centroid: [0.98, 0.02] };
  assert.ok(Math.abs(joinScore(a, bNoReps) - cosine([1, 0], [0.98, 0.02])) < 1e-6);
});

test('validateWindowsFileName：合法返回 null，非法返回对应原因', () => {
  assert.equal(validateWindowsFileName('我的照片'), null);
  assert.equal(validateWindowsFileName(''), '新文件名不能为空');
  assert.equal(validateWindowsFileName('  '), '新文件名不能为空');
  assert.equal(validateWindowsFileName('a/b'), '只能修改文件名，不能包含路径');
  assert.equal(validateWindowsFileName('a\\b'), '只能修改文件名，不能包含路径');
  assert.equal(validateWindowsFileName('a?b'), '文件名包含 Windows 不允许的字符');
  assert.equal(validateWindowsFileName('name.'), '文件名不能以空格或句点结尾');
  assert.equal(validateWindowsFileName('con'), '文件名是 Windows 保留名称');
  assert.equal(validateWindowsFileName(123), '新文件名不能为空');
});

test('emptyFilterStats：字段齐全且初始为零', () => {
  const stats = emptyFilterStats();
  for (const key of ['detected', 'accepted', 'filtered', 'filteredSmall', 'filteredBlurry', 'filteredNonHuman', 'filteredIgnored', 'embeddingErrors']) {
    assert.equal(stats[key], 0);
  }
});

test('mergeFilterStats：原地累加 source，缺键按 0 处理', () => {
  const target = emptyFilterStats();
  const source = { detected: 3, accepted: 2, filtered: 1, filteredSmall: 1, filteredBlurry: 0, filteredNonHuman: 0, filteredIgnored: 0, embeddingErrors: 0, unknown: 9 };
  const out = mergeFilterStats(target, source);
  assert.equal(out, target);
  assert.equal(target.detected, 3);
  assert.equal(target.accepted, 2);
  assert.equal(target.filtered, 1);
  assert.equal(mergeFilterStats(emptyFilterStats(), undefined).detected, 0);
});

const mkAsset = (id, folder) => ({ id, folder, type: 'image' });

test('collectFolderClosure：父目录纯度达标时向上收拢到最上层达标目录', () => {
  const assets = [
    mkAsset('a1', '京香JULIA\\Jbody'), mkAsset('a2', '京香JULIA\\Jbody'), mkAsset('a3', '京香JULIA\\Jbody'), mkAsset('a4', '京香JULIA\\Jbody'),
    mkAsset('b1', '京香JULIA\\Julia2'), mkAsset('b2', '京香JULIA\\Julia2'), mkAsset('b3', '京香JULIA\\Julia2'), mkAsset('b4', '京香JULIA\\Julia2'),
  ];
  const faceIds = new Set(assets.map((a) => a.id));
  const hitIds = new Set(assets.map((a) => a.id));
  const closure = collectFolderClosure(assets, faceIds, hitIds);
  assert.equal(closure.dirs.length, 1);
  assert.equal(closure.dirs[0].folder, '京香JULIA');
  assert.equal(closure.dirs[0].hit, 8);
  assert.equal(closure.dirs[0].faceTotal, 8);
});

test('collectFolderClosure：父目录混入他人纯度不足则不收父，只保留达标子目录', () => {
  const assets = [
    mkAsset('a1', '京香JULIA\\Jbody'), mkAsset('a2', '京香JULIA\\Jbody'), mkAsset('a3', '京香JULIA\\Jbody'),
    mkAsset('b1', '京香JULIA\\Julia2'), mkAsset('b2', '京香JULIA\\Julia2'), mkAsset('b3', '京香JULIA\\Julia2'),
    mkAsset('x1', '京香JULIA\\Julia2'), mkAsset('x2', '京香JULIA\\Julia2'),
  ];
  const faceIds = new Set(assets.map((a) => a.id));
  const hitIds = new Set(['a1', 'a2', 'a3', 'b1', 'b2', 'b3']);
  const closure = collectFolderClosure(assets, faceIds, hitIds);
  const folders = closure.dirs.map((d) => d.folder);
  // 父目录 6/8=75% 不达标；Julia2 3/5=60% 不达标；仅 Jbody 3/3 达标。
  assert.ok(!folders.includes('京香JULIA'));
  assert.ok(!folders.includes('京香JULIA\\Julia2'));
  assert.deepEqual(folders, ['京香JULIA\\Jbody']);
});

test('collectFolderClosure：单文件目录命中即达标，根目录不收', () => {
  const assets = [mkAsset('s1', '独目目录'), mkAsset('r1', '.')];
  const faceIds = new Set(['s1', 'r1']);
  const hitIds = new Set(['s1']);
  const closure = collectFolderClosure(assets, faceIds, hitIds);
  assert.deepEqual(closure.dirs.map((d) => d.folder), ['独目目录']);
});

test('collectFolderClosure：不同源同名目录不跨源混算占比', () => {
  const assets = [
    { id: 'a1', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S1' },
    { id: 'a2', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S1' },
    { id: 'a3', folder: 'DCIM\\Moment', type: 'image', sourceId: 'S1' },
    { id: 'b1', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S2' },
    { id: 'b2', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S2' },
    { id: 'x1', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S2' },
    { id: 'x2', folder: 'DCIM\\Selfie', type: 'image', sourceId: 'S2' },
  ];
  const faceIds = new Set(assets.map((a) => a.id));
  const hitIds = new Set(['a1', 'a2', 'a3', 'b1', 'b2']);
  const closure = collectFolderClosure(assets, faceIds, hitIds);
  // S1 的 DCIM 3/3=100% 达标并收拢到父级 DCIM；S2 的 DCIM 2/4=50% 不达标。
  assert.deepEqual(closure.dirs.map((d) => d.folder), ['DCIM']);
  assert.equal(closure.dirs[0].hit, 3);
  assert.equal(closure.dirs[0].faceTotal, 3);
});

const anchorItem = (id, name, total, mainRole, extra = {}) => ({
  id, name, total, mainRole, purity: 1, anchor: false, vecs: [], ...extra,
});

test('planFolderAnchors：同角色高相似散组并入素材最多的锚点组', () => {
  const items = [
    anchorItem('anchor', '杉原杏璃', 8, '杉原杏璃'),
    anchorItem('stray', '待确认人物 1', 2, '杉原杏璃'),
  ];
  const plan = planFolderAnchors(items, { minSize: 5, nnMin: 0.55, purityMin: 0.6, score: () => 0.7 });
  assert.deepEqual(plan.absorbedIds, ['stray']);
  assert.equal(plan.merged[0].anchorId, 'anchor');
});

test('planFolderAnchors：人脸相似度低于阈值则拦截，不并入', () => {
  const items = [
    anchorItem('anchor', '杉原杏璃', 8, '杉原杏璃'),
    anchorItem('stray', '待确认人物 1', 2, '杉原杏璃'),
  ];
  const plan = planFolderAnchors(items, { minSize: 5, nnMin: 0.55, purityMin: 0.6, score: () => 0.4 });
  assert.equal(plan.absorbedIds.length, 0);
});

test('planFolderAnchors：锚点素材数不足下限则本角色不锚定', () => {
  const items = [
    anchorItem('small', '待确认人物 1', 3, '杉原杏璃'),
    anchorItem('stray', '待确认人物 2', 2, '杉原杏璃'),
  ];
  const plan = planFolderAnchors(items, { minSize: 5, nnMin: 0.55, purityMin: 0.6, score: () => 0.7 });
  assert.equal(plan.absorbedIds.length, 0);
});

test('planFolderAnchors：人工命名/已合并组只作锚点，不被并入别人', () => {
  const items = [
    anchorItem('manual', '京香Julia', 4, '京香Julia', { anchor: true }),
    anchorItem('big', '待确认人物 1', 9, '京香Julia'),
  ];
  const plan = planFolderAnchors(items, { minSize: 5, nnMin: 0.55, purityMin: 0.6, score: () => 0.7 });
  // 人工组优先当锚点；big 素材更多但不是人工组，仍以 manual 为锚，big 不被并入。
  assert.equal(plan.absorbedIds.length, 0);
});

test('planFolderAnchors：目录纯度不足的散组不参与锚定；跨角色不互并', () => {
  const items = [
    anchorItem('a1', '待确认人物 1', 8, '杉原杏璃'),
    anchorItem('a2', '待确认人物 2', 2, '杉原杏璃', { purity: 0.4 }),
    anchorItem('b1', '待确认人物 3', 8, '波多野结衣'),
    anchorItem('b2', '待确认人物 4', 2, '波多野结衣'),
  ];
  const plan = planFolderAnchors(items, { minSize: 5, nnMin: 0.55, purityMin: 0.6, score: () => 0.7 });
  assert.deepEqual(plan.absorbedIds, ['b2']);
});
