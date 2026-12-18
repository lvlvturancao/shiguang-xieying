// 第三层：抽离到 lib/pure.mjs 的纯函数单测。纯数据/纯计算，不碰文件、网络与推理。
// 运行：node --test "prototype/tests/pure.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareVersion, id, typeOf, isWithin, cosine,
  faceQualityWeight, facePairScore, personCentroidFromFaces, suggestionScore,
  validateWindowsFileName, emptyFilterStats, mergeFilterStats, collectFolderClosure,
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
