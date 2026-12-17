// 缓存 LRU 淘汰纯逻辑单测（node:test），全部落在临时目录，不碰真实缓存。
// 运行：node --test prototype/tests/cache-prune.test.mjs
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pruneCacheDir } from '../cache-prune.mjs';

const tmpDirs = [];

async function makeTemp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-prune-test-'));
  tmpDirs.push(dir);
  return dir;
}

// 在目录里写一个文件，并可指定 mtime（epoch 毫秒）。
async function putFile(dir, name, bytes, mtimeMs) {
  const full = path.join(dir, name);
  await fs.writeFile(full, Buffer.alloc(bytes, 0x2a));
  if (mtimeMs != null) {
    await fs.utimes(full, mtimeMs / 1000, mtimeMs / 1000);
  }
  return full;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('目录不存在时返回零统计，不抛错', async () => {
  const res = await pruneCacheDir({ dir: path.join(os.tmpdir(), 'no-such-dir-xyz'), limitMb: 1 });
  assert.equal(res.removed, 0);
  assert.equal(res.freedMb, 0);
});

test('总容量未超上限时一个都不删', async () => {
  const dir = await makeTemp();
  const old = Date.now() - 3600_000;
  await putFile(dir, 'a.bin', 200, old);
  await putFile(dir, 'b.bin', 200, old);
  // 下限 0.001MB ≈ 1048 字节，共 400 字节，未超。
  const res = await pruneCacheDir({ dir, limitMb: 0.001, minAgeMs: 1000 });
  assert.equal(res.removed, 0);
  const names = await fs.readdir(dir);
  assert.deepEqual(names.sort(), ['a.bin', 'b.bin']);
});

test('超上限时按 LRU 删最旧文件，保留最新文件', async () => {
  const dir = await makeTemp();
  const old = Date.now() - 3600_000;
  const now = Date.now();
  await putFile(dir, 'oldest.bin', 400, old);
  await putFile(dir, 'older.bin', 400, old + 1000);
  await putFile(dir, 'newer.bin', 400, now - 2000);
  await putFile(dir, 'newest.bin', 400, now);
  // 共 1600 字节，上限 1048，目标 839；删两个最旧后剩 800 ≤ 839。
  const res = await pruneCacheDir({ dir, limitMb: 0.001, minAgeMs: 1000 });
  assert.equal(res.removed, 2);
  const names = await fs.readdir(dir);
  assert.deepEqual(names.sort(), ['newer.bin', 'newest.bin']);
  assert.ok(res.freedMb > 0);
});

test('minAgeMs 保护：太新的文件即使超上限也不被淘汰', async () => {
  const dir = await makeTemp();
  await putFile(dir, 'fresh1.bin', 400, Date.now());
  await putFile(dir, 'fresh2.bin', 400, Date.now());
  await putFile(dir, 'fresh3.bin', 400, Date.now());
  const res = await pruneCacheDir({ dir, limitMb: 0.001, minAgeMs: 5000 });
  assert.equal(res.removed, 0);
  const names = await fs.readdir(dir);
  assert.equal(names.length, 3);
});
