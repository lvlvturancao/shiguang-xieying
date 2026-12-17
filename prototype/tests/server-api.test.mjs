// 第二层：接口级测试。临时 SGY_DATA_DIR 起真实 HTTP 服务，只打只读探针接口，
// 不扫描素材、不加载 ONNX、不触发识别/分类推理。
// 运行：node --test "prototype/tests/server-api.test.mjs"
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const PORT = 4899;
const BASE = `http://localhost:${PORT}`;

let proc = null;
let dataDir = null;

async function waitReady(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/version`);
      if (res.ok) return;
    } catch { /* 服务尚未就绪 */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('服务未在超时内就绪');
}

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sgy-api-test-'));
  proc = spawn(process.execPath, ['prototype/server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      SGY_DATA_DIR: dataDir,
      SGY_PREWARM_LIMIT: '0',
      SGY_PREWARM_CONCURRENCY: '1',
    },
    stdio: 'ignore',
  });
  await waitReady();
});

after(async () => {
  if (proc) proc.kill();
  proc = null;
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

test('GET /api/version 探活：返回 revision/assetCount/sources', async () => {
  const res = await fetch(`${BASE}/api/version`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok('revision' in body);
  assert.ok('assetCount' in body);
  assert.ok(Array.isArray(body.sources));
});

test('GET /api/about 返回版本、数据目录与端口', async () => {
  const res = await fetch(`${BASE}/api/about`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.product, '拾光撷影');
  assert.ok(body.version);
  assert.equal(body.dataDir, dataDir);
  assert.equal(body.port, PORT);
});

test('GET /api/index 带 ETag；命中 If-None-Match 返回 304', async () => {
  const first = await fetch(`${BASE}/api/index`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag, 'index 响应应带 ETag');

  const second = await fetch(`${BASE}/api/index`, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304);
});

test('空库隔离：临时数据目录下 assets/people 为空，不读真实库', async () => {
  const res = await fetch(`${BASE}/api/index`);
  const body = await res.json();
  assert.deepEqual(body.assets, []);
  assert.deepEqual(body.people, []);
  assert.deepEqual(body.sources, []);
});

test('未知路由返回 404 JSON', async () => {
  const res = await fetch(`${BASE}/api/no-such-route`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.ok(body.error);
});
