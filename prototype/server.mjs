import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { LocalInferenceProvider, pythonEnvironment, prototypeRoot } from './inference-provider.mjs';
import { clusterFaces } from './face-cluster.mjs';
import { pruneCacheDir } from './cache-prune.mjs';
import { composePeopleFromGroups } from './lib/compose-people.mjs';
import {
  compareVersion, id, typeOf, isWithin, cosine,
  faceQualityWeight, personCentroidFromFaces, suggestionScore,
  validateWindowsFileName, emptyFilterStats, mergeFilterStats, collectFolderClosure,
  joinScore, pickRepresentatives, roleOf, planFolderAnchors,
} from './lib/pure.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
// 用户数据目录：发行版由 main.cjs 通过 SGY_DATA_DIR 指向安装目录下的 data，开发时仍是 prototype/data
const DATA = process.env.SGY_DATA_DIR ? path.resolve(process.env.SGY_DATA_DIR) : path.join(root, 'data');
try { fsSync.mkdirSync(DATA, { recursive: true }); } catch { /* 目录不可写时后续读写自会报错 */ }
const dataFile = path.join(DATA, 'index.json');
const uiSettingsFile = path.join(DATA, 'ui-settings.json');
const uiSettingKeys = ['detailTab', 'sortPerson', 'faceFilter', 'showIgnored', 'sortFolder', 'dirFolder', 'mediaType', 'transferScope', 'transferScopeTouched', 'transferMode', 'transferKeepName', 'transferTarget', 'browseView', 'browseSort', 'browseDir', 'detailView', 'detailSort', 'detailDir', 'detailFSort', 'detailFDir', 'browseDensity', 'detailDensity', 'peopleView', 'peopleType', 'peopleDensity', 'toolsOpen', 'browseSearchScope', 'listColWidths', 'layoutLeft', 'layoutRight', 'collapseLeft', 'collapseRight', 'theme', 'smartView', 'smartDensity', 'smartSort', 'smartDir', 'resFilter', 'updateCheck', 'updateCheckAt', 'videoVolume', 'lastSource', 'lastView', 'lastFolder'];
const port = Number(process.env.PORT || 4173);
// 软件版本：发行版由 main.cjs 传 app.getVersion()；开发态回落到 desktop/package.json
const APP_VERSION = (() => {
  if (process.env.SGY_APP_VERSION) return process.env.SGY_APP_VERSION;
  const candidates = [path.join(root, '..', 'package.json'), path.join(root, '..', 'desktop', 'package.json')];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(fsSync.readFileSync(candidate, 'utf8')).version;
      if (value) return value;
    } catch { /* 试下一个 */ }
  }
  return '0.0.0-dev';
})();
// 更新检测只用公开的 Release 接口，不需要 token；结果缓存 6 小时，避免频繁请求和 GitHub 限流。
const UPDATE_REPO = 'lvlvturancao/shiguang-xieying';
const UPDATE_RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases/latest`;
const UPDATE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const UPDATE_CACHE_MS = 6 * 60 * 60 * 1000;
let updateCache = { at: 0, payload: null };

function fetchLatestRelease() {
  return new Promise((resolve, reject) => {
    const request = https.get(UPDATE_API, {
      timeout: 8000,
      headers: { 'User-Agent': `shiguang-xieying/${APP_VERSION}`, Accept: 'application/vnd.github+json' },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(response.statusCode === 404 ? '尚未发布正式版本' : `GitHub 返回 ${response.statusCode}`));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; if (body.length > 512 * 1024) request.destroy(new Error('响应过大')); });
      response.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    request.on('timeout', () => request.destroy(new Error('请求超时')));
    request.on('error', reject);
  });
}

const inference = new LocalInferenceProvider();
const jobs = new Map();
// 识别中途的实时人物快照：sourceId -> { at, processed, total, faces, groups, mode, people }
// 结构与最终 db.people 完全一致（只多一个 partial 标记），前端拿到就能按人物卡片、人物墙直接渲染。
const liveRecognition = new Map();

// ---- 重任务串行队列 ----
// 人脸识别（4 个常驻 worker）、智能分类（8 线程）、重复扫描、分辨率读取都是 CPU/磁盘密集型，
// 同时跑不会缩短总时间，只会互相抢核，并让界面唯一的进度条在两个任务之间来回跳。
// 这里统一串行：同一时刻只允许一个任务真正运行，后来的排队，等前一个结束自动开始。
const HEAVY_JOB_LABELS = { recognize: '人脸识别', category: '智能分类', duplicate: '重复扫描', resolution: '读取分辨率', recluster: '重新识别' };
// running 任务长时间无进度（素材超时漏网时）判定僵死，自动结束并释放槽位，避免按钮永久“识别中”。
const JOB_IDLE_TIMEOUT_MS = Number(process.env.SGY_JOB_IDLE_TIMEOUT_MS || 180000);
let runningJobId = null;
let jobSeq = 0;

function jobLabel(job) {
  if (!job) return '任务';
  return HEAVY_JOB_LABELS[job.kind] || job.label || '任务';
}

const TERMINAL_JOB_STATUSES = new Set(['completed', 'cancelled', 'failed']);

// 取出当前占槽的活跃任务；若槽位残留指向已结束/已消失的任务，自动回收槽位。
// 避免某次异常路径漏清 runningJobId，导致新任务永久卡在 queued 不启动。
function activeRunningJob() {
  if (!runningJobId) return null;
  const job = jobs.get(runningJobId);
  if (!job || TERMINAL_JOB_STATUSES.has(job.status)) {
    runningJobId = null;
    return null;
  }
  return job;
}

function queuedJobs() {
  return [...jobs.values()]
    .filter((job) => job.status === 'queued' && typeof job.start === 'function' && !job.cancelled)
    .sort((left, right) => (left.seq || 0) - (right.seq || 0));
}

function queuePosition(job) {
  const index = queuedJobs().findIndex((item) => item.id === job.id);
  return index >= 0 ? index + 1 : 0;
}

function launchJob(job) {
  const occupant = activeRunningJob();
  if (occupant && occupant.id !== job.id) return;
  runningJobId = job.id;
  job.status = 'running';
  job.queuedAt = job.queuedAt || null;
  job.startedAt = job.startedAt || new Date().toISOString();
  job.lastProgressAt = Date.now();
  apiLog(`  queue: start ${jobLabel(job)} job=${job.id} source=${job.sourceId}\n`);
  Promise.resolve()
    .then(() => job.start())
    .catch((error) => {
      if (['completed', 'cancelled'].includes(job.status)) return;
      job.status = 'failed';
      job.error = error.message;
      job.message = `${jobLabel(job)}失败：${error.message}`;
      job.finishedAt = new Date().toISOString();
      jobs.set(job.id, job);
    })
    .finally(() => {
      // 正常结束由各任务自己写 completed/cancelled；这里兜住异常退出，保证队列还能往下走。
      if (!['completed', 'cancelled', 'failed'].includes(job.status)) {
        job.status = 'failed';
        job.message = job.message || `${jobLabel(job)}异常结束`;
        job.finishedAt = job.finishedAt || new Date().toISOString();
      }
      if (runningJobId === job.id) runningJobId = null;
      pumpJobs();
    });
}

function pumpJobs() {
  if (activeRunningJob()) return;
  // 排队期间被取消的，直接标掉，不占队位。
  for (const job of [...jobs.values()]) {
    if (job.status === 'queued' && job.cancelled && typeof job.start === 'function') {
      job.status = 'cancelled';
      job.message = `已取消${jobLabel(job)}`;
      job.finishedAt = new Date().toISOString();
    }
  }
  const next = queuedJobs()[0];
  if (next) launchJob(next);
}

// 僵死兜底：running 任务长时间不推进（素材超时也没兜住），自动结束并释放槽位，避免按钮永久“识别中”。
function reapStaleJobs() {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status !== 'running') continue;
    const last = job.lastProgressAt || (job.startedAt ? Date.parse(job.startedAt) : now);
    if (Number.isNaN(last) || now - last < JOB_IDLE_TIMEOUT_MS) continue;
    job.status = 'failed';
    job.error = '任务长时间无响应，已自动结束';
    job.message = '任务长时间无响应，已自动结束';
    job.finishedAt = new Date().toISOString();
    if (runningJobId === job.id) runningJobId = null;
  }
  pumpJobs();
}
const reapTimer = setInterval(() => reapStaleJobs(), 30000);
if (reapTimer.unref) reapTimer.unref();

// 入队并尝试启动。已经有任务在跑就排队，返回排队信息给前端提示。
function enqueueJob(job, start) {
  job.start = start;
  job.seq = ++jobSeq;
  if (!job.startedAt) job.startedAt = new Date().toISOString();
  const active = activeRunningJob();
  if (active && active.id !== job.id) {
    job.status = 'queued';
    job.queuedAt = new Date().toISOString();
    jobs.set(job.id, job);
    job.message = `排队中：等待「${jobLabel(active)}」结束`;
    return { queued: true, ahead: queuePosition(job), waitingFor: jobLabel(active) };
  }
  jobs.set(job.id, job);
  launchJob(job);
  return { queued: false, ahead: 0, waitingFor: null };
}

function cancelQueuedJob(job) {
  job.cancelled = true;
  if (job.status === 'queued') {
    job.status = 'cancelled';
    job.message = `已取消${jobLabel(job)}`;
    job.finishedAt = new Date().toISOString();
  }
}

function queueSnapshot() {
  const active = activeRunningJob();
  return {
    running: active ? { id: active.id, kind: active.kind || null, label: jobLabel(active), sourceId: active.sourceId || null } : null,
    queued: queuedJobs().map((job) => ({ id: job.id, kind: job.kind || null, label: jobLabel(job), sourceId: job.sourceId || null, message: job.message })),
  };
}

// 目录列举缓存：同一目录在 15 秒内重复展开/刷新直接命中，避免反复走 SMB 往返；任何写操作后清空。
const folderListCache = new Map();
const FOLDER_LIST_TTL_MS = 15000;
const rawExt = new Set(['.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw']);
const previewTypes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.heic': 'image/heic', '.avif': 'image/avif', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4', '.wmv': 'video/x-ms-wmv' };

let dbCache = null;
let lastAssetCount = -1;
let lastSourceKey = '';
async function loadDb() {
  if (dbCache) return dbCache;
  try {
    const db = JSON.parse(await fs.readFile(dataFile, 'utf8'));
    dbCache = { sources: [], assets: [], folders: [], people: [], ignoredPeople: [], organizationFolders: [], organizationMoves: [], settings: { includeFolderOnMatch: false }, ...db, ignoredPeople: Array.isArray(db.ignoredPeople) ? db.ignoredPeople : [], organizationFolders: Array.isArray(db.organizationFolders) ? db.organizationFolders : [], organizationMoves: Array.isArray(db.organizationMoves) ? db.organizationMoves : [], settings: { includeFolderOnMatch: false, ...(db.settings || {}) } };
    return dbCache;
  } catch {
    try {
      const backup = JSON.parse(await fs.readFile(`${dataFile}.bak`, 'utf8'));
      if (Array.isArray(backup.assets) && backup.assets.length) {
        console.error('索引文件无法解析，已回退到上次保存的备份');
        dbCache = { sources: [], assets: [], folders: [], people: [], ignoredPeople: [], organizationFolders: [], organizationMoves: [], settings: { includeFolderOnMatch: false }, ...backup, ignoredPeople: Array.isArray(backup.ignoredPeople) ? backup.ignoredPeople : [], organizationFolders: Array.isArray(backup.organizationFolders) ? backup.organizationFolders : [], organizationMoves: Array.isArray(backup.organizationMoves) ? backup.organizationMoves : [], settings: { includeFolderOnMatch: false, ...(backup.settings || {}) } };
        return dbCache;
      }
    } catch { /* 没有可用备份 */ }
    dbCache = { sources: [], assets: [], folders: [], people: [], ignoredPeople: [], organizationFolders: [], organizationMoves: [], settings: { includeFolderOnMatch: false } };
    return dbCache;
  }
}
// 写盘串行化：并发操作共用同一个临时文件，必须排队，避免两次写入交叉覆盖。
let writeQueue = Promise.resolve();
let lastBackupAt = 0;
let writesSinceBackup = 0;
const BACKUP_INTERVAL_MS = 10 * 60 * 1000;
const BACKUP_EVERY_WRITES = 40;
// 写盘节流：识别一张图就整份重写十几 MB 索引，5000 张素材等于写几十 GB。
// 这里把 400ms 内的多次保存合并成一次，返回值仍在真正落盘后 resolve，调用方的语义不变。
const SAVE_THROTTLE_MS = 400;
let pendingDbSave = null;
function saveDb(db) {
  return new Promise((resolve, reject) => {
    if (!pendingDbSave) {
      const state = { db, waiters: [], timer: null };
      state.timer = setTimeout(() => { flushDbSave(state).catch(() => {}); }, SAVE_THROTTLE_MS);
      if (state.timer.unref) state.timer.unref();
      pendingDbSave = state;
    }
    pendingDbSave.db = db;
    pendingDbSave.waiters.push({ resolve, reject });
  });
}
async function flushDbSave(state) {
  if (pendingDbSave === state) pendingDbSave = null;
  if (state.timer) clearTimeout(state.timer);
  try {
    writeQueue = writeQueue.then(() => saveDbNow(state.db), () => saveDbNow(state.db));
    await writeQueue;
    for (const waiter of state.waiters) waiter.resolve();
  } catch (error) {
    for (const waiter of state.waiters) waiter.reject(error);
  }
}
// 进程退出前把还没落盘的索引同步写掉，避免最后 400ms 的操作丢失。
process.on('beforeExit', () => {
  if (!pendingDbSave) return;
  const state = pendingDbSave;
  pendingDbSave = null;
  try { fsSync.writeFileSync(dataFile, JSON.stringify(state.db), 'utf8'); } catch { /* 退出阶段尽力而为 */ }
  for (const waiter of state.waiters) waiter.resolve();
});
async function saveDbNow(db) {
  await fs.mkdir(path.dirname(dataFile), { recursive: true });
  const tmpFile = `${dataFile}.tmp`;
  const now = Date.now();
  // 备份改为节流：首次保存、每 40 次写入或距上次超过 10 分钟才复制一份，避免每次操作都多写 17MB。
  if (writesSinceBackup === 0 || writesSinceBackup >= BACKUP_EVERY_WRITES || now - lastBackupAt > BACKUP_INTERVAL_MS) {
    try { await fs.copyFile(dataFile, `${dataFile}.bak`); } catch { /* 首次保存时没有旧索引 */ }
    lastBackupAt = now; writesSinceBackup = 0;
  }
  writesSinceBackup += 1;
  // 先写临时文件再原子替换，避免写盘中断后索引变成半截 JSON 导致下次启动读到空库；不缩进，体积小约三成。
  await fs.writeFile(tmpFile, JSON.stringify(db), 'utf8');
  await fs.rename(tmpFile, dataFile);
  dbCache = db; dbRevision += 1;
  // 索引变了，目录列举缓存必须整批作废，避免树里继续显示已删除或已改名的目录。
  folderListCache.clear();
  // 素材数量变了（删除、新增、重新扫描）就安排一次分类结果对齐；移动走的路径由读取接口和定时兜底覆盖。
  if (db.assets.length !== lastAssetCount) { lastAssetCount = db.assets.length; scheduleCategoriesPrune(); }
  // 记下这是应用自己写的，监听器在静默期内不重复触发自动扫描。
  localWriteAt = Date.now();
  // 文件源增删后重新绑定监听（这里只比较轻量的 id+路径字符串）。
  const sourceKey = (db.sources || []).map((source) => `${source.id}:${source.path}:${source.kind || ''}`).join('|');
  if (sourceKey !== lastSourceKey) { lastSourceKey = sourceKey; watchSourceRoots(db); }
}

let dbRevision = 0;
let indexCache = { rev: -1, json: null, gzip: null };
// 人物分组的 hits/centroid 只有后端合并与相似度计算需要，单个分组最大近 1.3MB；
// 前端只用展示字段，所以接口统一输出投影，避免每次把 12MB 索引推给页面。
function slimPersonRecord(person) {
  if (!person || typeof person !== 'object') return person;
  // reps 是后端跨轮比对用的代表脸向量，不下发前端。
  const { hits, centroid, reps, ...rest } = person;
  return rest;
}
// 分辨率单独存一份旁挂表：索引随时会被扫描、整理、换分类重写，宽高写进 index.json 很容易被旧进程覆盖掉。
const dimsFile = path.join(DATA, 'resolutions.json');
let dimsCache = new Map();
let dimsRevision = 0;
let dimsSaveChain = Promise.resolve();
try {
  const stored = JSON.parse(fsSync.readFileSync(dimsFile, 'utf8'));
  for (const [assetId, pair] of Object.entries(stored || {})) {
    if (Array.isArray(pair) && Number(pair[0]) > 0 && Number(pair[1]) > 0) dimsCache.set(assetId, [Math.round(Number(pair[0])), Math.round(Number(pair[1]))]);
  }
} catch { /* 还没有探测过 */ }
function queueDimsSave() {
  dimsRevision += 1;
  const payload = JSON.stringify(Object.fromEntries(dimsCache));
  dimsSaveChain = dimsSaveChain.then(() => fs.writeFile(dimsFile, payload, 'utf8')).catch(() => {});
  return dimsSaveChain;
}
// 老数据里 person.folders 只有视频合并那条路会写，照片聚类出来的分组是空的；
// 这里统一按 assetIds 现算一遍，前端“疑似同一人”等地方才有文件夹线索可用。
function personFolderIndex(assets) {
  const index = new Map();
  for (const asset of assets || []) {
    const folder = asset.folder && asset.folder !== '.' ? asset.folder : '根目录';
    index.set(asset.id, folder);
  }
  return index;
}
function foldersOfPerson(person, folderIndex) {
  if (Array.isArray(person.folders) && person.folders.length) return person.folders;
  const out = new Set();
  for (const assetId of person.assetIds || []) {
    const folder = folderIndex.get(assetId);
    if (folder) out.add(folder);
  }
  return [...out];
}
// 「包含命中文件夹」：识别命中照片所在的那个文件夹整份算进该人物分组。
// person.assetIds 仍然只存真正命中的媒体，文件夹只是在读取/下发和整理动作里展开，
// 所以勾选与取消勾选随时可切换、可还原，不需要重跑识别。
// 但整份展开必须要求「这个目录基本就是这个人」：目录里命中占比 ≥ 80% 才展开。
// 早前无条件展开，一条命中就能把 37 个素材的混合目录整份算进来（实测短视频库
// 79% 的展开量来自占比 <10% 的目录），分组因此塞满别人的视频。
const FOLDER_INCLUDE_MIN_COVERAGE = (() => {
  const raw = Number(process.env.SGY_FOLDER_COVERAGE || 0.8);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0.5, raw)) : 0.8;
})();
// 只有一条命中就整份展开，等于拿一张脸赌整个目录，也一并要求至少 2 条命中；
// 例外：目录本身总共只有 1 个文件时，不存在混入别人素材的风险，命中即整份计入。
const FOLDER_INCLUDE_MIN_HITS = (() => {
  const raw = Number(process.env.SGY_FOLDER_MIN_HITS || 2);
  return Number.isFinite(raw) ? Math.max(1, Math.round(raw)) : 2;
})();
function folderBuckets(assets) {
  const buckets = new Map();
  for (const asset of assets || []) {
    if (asset.type !== 'image' && asset.type !== 'video') continue;
    const folder = asset.folder && asset.folder !== '.' ? asset.folder : '根目录';
    const key = `${asset.sourceId}|${folder}`;
    const list = buckets.get(key);
    if (list) list.push(asset.id); else buckets.set(key, [asset.id]);
  }
  return buckets;
}
function folderScope(db) {
  const flags = new Map();
  for (const source of db?.sources || []) flags.set(source.id, Boolean(source.includeFolderOnMatch ?? db?.settings?.includeFolderOnMatch));
  // 分母口径：只统计文件夹内“检出过人脸”的素材（任一分组命中过），风景/截图/无人脸素材不计入。
  const faceIds = new Set();
  for (const p of db?.people || []) for (const id of p.assetIds || []) faceIds.add(id);
  for (const p of db?.ignoredPeople || []) for (const id of p.assetIds || []) faceIds.add(id);
  const faceByFolder = new Map();
  for (const asset of db?.assets || []) {
    if (!faceIds.has(asset.id)) continue;
    const folder = asset.folder && asset.folder !== '.' ? asset.folder : '根目录';
    const key = `${asset.sourceId}|${folder}`;
    if (!faceByFolder.has(key)) faceByFolder.set(key, new Set());
    faceByFolder.get(key).add(asset.id);
  }
  return { buckets: folderBuckets(db?.assets), folderIndex: personFolderIndex(db?.assets), faceByFolder, flags, fallback: Boolean(db?.settings?.includeFolderOnMatch), assets: db?.assets || [], faceIds };
}
function folderInclusionEnabled(person, scope) {
  if (!scope) return false;
  return scope.flags.has(person?.sourceId) ? scope.flags.get(person.sourceId) : scope.fallback;
}
function scopedAssetIds(person, scope) {
  const detected = person?.assetIds || [];
  if (!detected.length || !folderInclusionEnabled(person, scope)) return detected;
  const closure = collectFolderClosure(scope.assets, scope.faceIds, detected, { minCoverage: FOLDER_INCLUDE_MIN_COVERAGE, minHits: FOLDER_INCLUDE_MIN_HITS });
  const out = new Set(detected);
  const under = scope.assets.filter((asset) => closure.dirs.some((d) => folderWithin(asset.folder || '.', d.folder)));
  for (const asset of under) out.add(asset.id);
  return out.size === detected.length ? detected : [...out];
}
function publicDb(db) {
  const { people, ignoredPeople, ...rest } = db || {};
  // 索引瘦身：fileName / extension / relativePath / folder 都能由 path + 文件源根目录现推，
  // 不再逐条下发（3.5 万条素材能省下约 3.7MB，前端 readJson 里统一补回来）。
  const assets = (rest.assets || []).map((asset) => {
    const row = { id: asset.id, path: asset.path, type: asset.type, size: asset.size, modifiedAt: asset.modifiedAt, sourceId: asset.sourceId };
    if (asset.organizationOwnerCategoryId) row.organizationOwnerCategoryId = asset.organizationOwnerCategoryId;
    const dims = dimsCache.get(asset.id);
    if (dims) { row.width = dims[0]; row.height = dims[1]; }
    return row;
  });
  const folderIndex = personFolderIndex(rest.assets);
  const scope = folderScope({ ...rest, people, ignoredPeople });
  const withFolders = (person) => {
    const record = slimPersonRecord(person);
    if (!record || typeof record !== 'object') return record;
    const folders = Array.isArray(record.folders) && record.folders.length ? record.folders : foldersOfPerson(record, folderIndex);
    // 开着「包含命中文件夹」时，下发的是“命中照片 + 所在文件夹里的其它媒体”，界面计数与选中范围都按这个来。
    const assetIds = scopedAssetIds(record, scope);
    const folderIncluded = folderInclusionEnabled(record, scope) && assetIds.length > (record.assetIds || []).length;
    // 整份计入带进来的素材不是识别命中，前端标成「疑似非本人」，避免和真正命中的混在一起。
    const hitIds = new Set(record.assetIds || []);
    const folderExtras = folderIncluded ? assetIds.filter((assetId) => !hitIds.has(assetId)) : [];
    return { ...record, folders, assetIds, folderIncluded, folderExtras };
  };
  return {
    ...rest,
    assets,
    // 是否被忽略必须由后端按人脸内容判定后下发：前端只拿得到投影，没法自己比对 hits。
    people: (people || []).map((person) => ({ ...withFolders(person), ignored: ignoredPersonMatch(person, ignoredPeople) })),
    ignoredPeople: (ignoredPeople || []).map(withFolders),
  };
}
function indexPayloads(db) {
  const rev = `${dbRevision}|${dimsRevision}`;
  if (indexCache.rev !== rev) {
    const json = Buffer.from(JSON.stringify(publicDb(db)), 'utf8');
    indexCache = { rev, json, gzip: null };
  }
  if (!indexCache.gzip) indexCache.gzip = gzipSync(indexCache.json);
  return indexCache;
}
async function walk(dir, base, out, excludedPaths = []) {
  // 目录串行遍历、文件元数据并发读取：网络映射盘上逐个 stat 会有明显往返延迟，
  // 串行时 5000 个文件要一分多钟，并发后通常降到十几秒。
  const files = [];
  async function collect(current) {
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    const children = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      if (excludedPaths.some((excluded) => isWithin(full, excluded))) continue;
      if (entry.isDirectory()) { children.push(full); continue; }
      const kind = typeOf(full);
      if (!kind) { out.unsupported += 1; continue; }
      files.push({ full, name: entry.name, kind });
    }
    for (const child of children) await collect(child);
  }
  await collect(dir);
  if (!files.length) return;
  const results = new Array(files.length);
  const concurrency = Math.min(24, files.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < files.length) {
      const index = cursor;
      cursor += 1;
      const item = files[index];
      try {
        const stat = await fs.stat(item.full);
        const relativePath = path.relative(base, item.full);
        results[index] = { id: id(item.full), path: item.full, relativePath, folder: path.dirname(relativePath) === '.' ? '.' : path.dirname(relativePath), fileName: item.name, type: item.kind, extension: path.extname(item.full).toLowerCase(), size: stat.size, modifiedAt: stat.mtime.toISOString() };
      } catch { out.errors += 1; }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  for (const asset of results) {
    if (!asset) continue;
    out.assets.push(asset);
    if (asset.type === 'image') out.images += 1; else out.videos += 1;
    if (rawExt.has(asset.extension)) out.raw += 1;
  }
}
// 扫描一个文件源并写回索引。手动“扫描”和文件监听触发的增量刷新共用这一段，
// 避免两套实现算出不同的 counts / folders。
async function scanSourceIntoDb(db, basePath) {
  const base = path.resolve(basePath);
  const stat = await fs.stat(base).catch(() => null);
  if (!stat?.isDirectory()) throw new Error('路径不存在或不是文件夹');
  const existing = (db.sources || []).find((item) => path.resolve(item.path).toLowerCase() === base.toLowerCase());
  const sourceId = existing?.id || id(base);
  const found = { assets: [], images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 };
  await walk(base, base, found, existing?.excludedPaths || []);
  const source = {
    ...(existing || {}),
    id: sourceId,
    path: base,
    label: existing?.label || path.basename(base),
    // 新加的文件源默认不把命中文件夹算进人物：先把人物分准，需要时在人脸识别视图里单个源打开。
    includeFolderOnMatch: existing ? Boolean(existing.includeFolderOnMatch) : false,
    scannedAt: new Date().toISOString(),
    counts: { images: found.images, videos: found.videos, raw: found.raw, unsupported: found.unsupported, errors: found.errors },
  };
  db.sources = [...(db.sources || []).filter((item) => item.id !== sourceId), source];
  db.assets = [...(db.assets || []).filter((asset) => asset.sourceId !== sourceId), ...found.assets.map((asset) => ({ ...asset, sourceId }))];
  db.folders = [...new Map(db.assets.map((asset) => {
    const key = `${asset.sourceId}|${asset.folder}`;
    const sourceLabel = db.sources.find((item) => item.id === asset.sourceId)?.label || asset.sourceId;
    const relativePath = asset.folder || '.';
    return [key, { id: id(key), sourceId: asset.sourceId, relativePath, displayName: relativePath === '.' ? sourceLabel : path.basename(relativePath) }];
  })).values()];
  return source;
}

// ---------- 文件源变更监听 ----------
// 外部往文件源里拷进或删掉文件后，索引不会自己更新，用户只能手动点扫描。
// 这里监听各文件源根目录，变化 5 秒后后台重扫该源；监听不可用（例如个别网络盘）就静默降级，
// 手动扫描照旧。应用自身刚写过文件时先让路，避免自己的整理操作又触发一次全量遍历。
const sourceWatchers = new Map();
const rescanTimers = new Map();
// 等待自动刷新的源 → 变化的顶层子目录集合；含空字符串表示“根目录有变化，需要整源重扫”。
const pendingRescans = new Map();
const rescanRunning = new Set();
let localWriteAt = 0;
const WATCH_QUIET_MS = 15000;

function sourceAssetsSignature(assets) {
  let hash = 0;
  for (const asset of assets) {
    for (let index = 0; index < asset.path.length; index += 1) hash = (hash * 31 + asset.path.charCodeAt(index)) | 0;
    hash = (hash * 31 + (asset.size || 0)) | 0;
  }
  return `${assets.length}:${hash}`;
}

function watchSourceRoots(db) {
  const eligible = new Map();
  for (const source of db.sources || []) {
    if (source.kind && source.kind !== 'folder') continue;
    if (!source.path) continue;
    eligible.set(source.id, source.path);
  }
  for (const [sourceId, watcher] of [...sourceWatchers]) {
    if (eligible.has(sourceId)) continue;
    try { watcher.close(); } catch { /* 已关闭 */ }
    sourceWatchers.delete(sourceId);
    pendingRescans.delete(sourceId);
  }
  for (const [sourceId, sourcePath] of eligible) {
    if (sourceWatchers.has(sourceId)) continue;
    try {
      const watcher = fsSync.watch(sourcePath, { recursive: true, persistent: false }, (_event, fileName) => {
        const relative = fileName ? String(fileName) : '';
        // 隐藏文件、Office 临时文件这类噪声不触发重扫。
        if (relative && /(^|[\\/])(\.|~\$)/.test(relative)) return;
        // 只记顶层子目录，后面就能只重扫那一块；根目录直接变化才退化为整源重扫。
        const segments = relative.split(/[\\/]/).filter(Boolean);
        const topDir = segments.length >= 2 ? segments[0] : '';
        scheduleSourceRescan(sourceId, sourcePath, topDir);
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* 已关闭 */ }
        sourceWatchers.delete(sourceId);
      });
      sourceWatchers.set(sourceId, watcher);
    } catch (error) {
      apiLog(`  watch: 无法监听 ${sourceId}（${error.message}），该源仍需手动扫描\n`);
    }
  }
}

function scheduleSourceRescan(sourceId, sourcePath, topDir = '') {
  let pending = pendingRescans.get(sourceId);
  if (!pending) { pending = { dirs: new Set(), path: sourcePath }; pendingRescans.set(sourceId, pending); }
  if (topDir) pending.dirs.add(topDir); else pending.dirs.clear(); // 根目录变化 → 整源
  const running = rescanTimers.get(sourceId);
  if (running) clearTimeout(running);
  const timer = setTimeout(() => {
    rescanTimers.delete(sourceId);
    const entry = pendingRescans.get(sourceId);
    pendingRescans.delete(sourceId);
    runSourceRescan(sourceId, sourcePath, entry ? [...entry.dirs] : []).catch(() => {});
  }, 5000);
  if (timer.unref) timer.unref();
  rescanTimers.set(sourceId, timer);
}

// 只重扫变化的顶层子目录：NAS 上一个源全量遍历要 27 秒，按子目录重扫通常两三秒就能完成。
function scanSubdirIntoDb(db, sourcePath, sourceId, relDir) {
  const absolute = path.join(sourcePath, relDir);
  const prefix = path.join(...relDir.split(/[\\/]/));
  db.assets = (db.assets || []).filter((asset) => !(asset.sourceId === sourceId && (asset.folder === prefix || asset.folder.startsWith(`${prefix}${path.sep}`))));
  const folderStat = fsSync.statSync(absolute, { throwIfNoEntry: false });
  if (!folderStat || !folderStat.isDirectory()) return; // 目录已被删掉，保持移除结果即可
  const found = { assets: [], images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 };
  return walk(absolute, sourcePath, found, []).then(() => {
    db.assets.push(...found.assets.map((asset) => ({ ...asset, sourceId })));
    const source = (db.sources || []).find((item) => item.id === sourceId);
    if (source) {
      const images = (db.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'image').length;
      const videos = (db.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'video').length;
      const raw = (db.assets || []).filter((asset) => asset.sourceId === sourceId && rawExt.has(asset.extension)).length;
      source.counts = { ...(source.counts || {}), images, videos, raw };
      source.scannedAt = new Date().toISOString();
    }
    rebuildFolders(db);
  });
}

async function runSourceRescan(sourceId, sourcePath, changedDirs = []) {
  // 应用自己刚写过盘时先让路，避免整理操作反手触发一次全量遍历；
  // 但按子目录的增量重扫很便宜（两三秒），而且签名没变就不会落盘，所以不受静默期限制。
  if (!changedDirs.length && Date.now() - localWriteAt < WATCH_QUIET_MS) { scheduleSourceRescan(sourceId, sourcePath, ''); return; }
  if (rescanRunning.has(sourceId)) { scheduleSourceRescan(sourceId, sourcePath, ''); return; }
  rescanRunning.add(sourceId);
  try {
    const fresh = await loadDb();
    // 源可能在此期间被用户移除，此时不能再扫，否则会把已删除的文件源重新写回索引。
    if (!(fresh.sources || []).some((source) => source.id === sourceId)) return;
    const previous = (fresh.assets || []).filter((asset) => asset.sourceId === sourceId);
    const beforeSignature = sourceAssetsSignature(previous);
    const beforePaths = new Set(previous.map((asset) => asset.path));
    let label;
    if (changedDirs.length) {
      for (const dir of changedDirs) await scanSubdirIntoDb(fresh, sourcePath, sourceId, dir);
      label = changedDirs.join('、');
    } else {
      const source = await scanSourceIntoDb(fresh, sourcePath);
      label = source.label || sourceId;
    }
    const current = (fresh.assets || []).filter((asset) => asset.sourceId === sourceId);
    if (sourceAssetsSignature(current) === beforeSignature) return;
    await saveDb(fresh);
    apiLog(`  watch: ${label} 自动刷新 ${previous.length} → ${current.length}\n`);
    // 新增的图片顺手补一次智能分类；人脸识别成本高，改为在人物视图手动触发。
    scheduleIncrementalClassify(sourceId, current.filter((asset) => !beforePaths.has(asset.path)));
  } catch (error) {
    apiLog(`  watch: 自动刷新失败 ${error.message}\n`);
  } finally {
    rescanRunning.delete(sourceId);
  }
}
function json(res, status, value) {
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  // 索引与目录数据随时会被文件操作改写，禁止浏览器缓存，否则界面会读到过期结果。
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, max-age=0' };
  if (raw.length > 4096 && res.acceptGzip) {
    const body = gzipSync(raw);
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': body.length });
    return res.end(body);
  }
  res.writeHead(status, { ...headers, 'content-length': raw.length });
  return res.end(raw);
}
async function body(req) { let value = ''; for await (const chunk of req) value += chunk; return value ? JSON.parse(value) : {}; }
// 请求日志改为内存缓冲批量落盘：原来每个请求一次 appendFile，等于给每次交互加一次磁盘 IO。
// 日志按 5MB 轮转保留一份，长期使用不会无限增长。
const apiLogFile = path.join(root, '..', 'work', 'api-log.jsonl');
const API_LOG_MAX_BYTES = 5 * 1024 * 1024;
let apiLogBuffer = [];
let apiLogTimer = null;
let apiLogFlushCount = 0;
function rotateApiLogIfNeeded() {
  if (apiLogFlushCount % 100 !== 0) return;
  fs.stat(apiLogFile).then((info) => {
    if (info.size < API_LOG_MAX_BYTES) return;
    return fs.rename(apiLogFile, `${apiLogFile}.1`).catch(() => {});
  }).catch(() => {});
}
function flushApiLog() {
  if (apiLogTimer) { clearTimeout(apiLogTimer); apiLogTimer = null; }
  if (!apiLogBuffer.length) return;
  const chunk = apiLogBuffer.join('');
  apiLogBuffer = [];
  apiLogFlushCount += 1;
  rotateApiLogIfNeeded();
  fs.appendFile(apiLogFile, chunk).catch(() => {});
}
function apiLog(line) {
  apiLogBuffer.push(String(line));
  if (apiLogBuffer.length >= 200) { flushApiLog(); return; }
  if (!apiLogTimer) apiLogTimer = setTimeout(flushApiLog, 500);
}
process.on('exit', flushApiLog);

function pickFolder(description, initialPath) {
  // 返回 { path, code }：code 0=已选择 1=取消 2=选择器异常 null=超时，前端据此给出不同提示。
  return new Promise((resolve) => {
    const outFile = path.join(DATA, 'picker-result', `${crypto.randomUUID()}.txt`);
    fs.mkdir(path.dirname(outFile), { recursive: true }).catch(() => {});
    const args = [outFile, description];
    if (initialPath && typeof initialPath === 'string' && initialPath.trim()) args.push(initialPath.trim());
    const child = spawn(path.join(root, 'bin', 'FolderPicker.exe'), args, { windowsHide: true, stdio: 'ignore' });
    const logLine = (m) => apiLog(`  ${m}\n`);
    child.on('spawn', () => logLine(`pickFolder spawned pid=${child.pid}`));
    child.on('error', (e) => { logLine(`pickFolder spawn ERROR: ${e.code} ${e.message}`); done({ path: null, code: 'spawn-error' }); });
    const timer = setTimeout(() => { child.kill(); done({ path: null, code: 'timeout' }); }, 10 * 60 * 1000);
    const done = (value) => { clearTimeout(timer); resolve(value); };
    child.on('close', async (code, signal) => {
      logLine(`pickFolder close code=${code} signal=${signal}`);
      let selected = null;
      try { selected = (await fs.readFile(outFile, 'utf8')).trim() || null; } catch { selected = null; }
      fs.unlink(outFile).catch(() => {});
      done({ path: selected, code });
    });
  });
}
function assetFor(db, file) {
  if (!file || typeof file !== 'string') return null;
  const candidate = path.resolve(file);
  return (db.assets || []).find((asset) => path.resolve(asset.path) === candidate) || null;
}
function selectedSourceId(db, requested) {
  if (requested) {
    // 指定的文件源若已被移除，不能回退到别的文件源，否则会在错误的文件源上执行操作。
    return db.sources.some((source) => source.id === requested) ? requested : null;
  }
  return db.sources.at(-1)?.id || null;
}
function cachePath(kind, key) { return path.join(DATA, kind, `${id(key)}.jpg`); }

function rebuildFolders(db) {
  // 文件操作后重新按当前索引生成目录列表，避免目录卡片残留已删除或旧路径。
  db.folders = [...new Map((db.assets || []).map((asset) => {
    const key = `${asset.sourceId}|${asset.folder || '.'}`;
    const sourceLabel = db.sources.find((item) => item.id === asset.sourceId)?.label || asset.sourceId;
    const relativePath = asset.folder || '.';
    return [key, { id: id(key), sourceId: asset.sourceId, relativePath, displayName: relativePath === '.' ? sourceLabel : path.basename(relativePath) }];
  })).values()];
  return db.folders;
}

function updatePersonAssetReferences(db, oldAssetId, newAsset, oldPath) {
  const nextPeople = [];
  for (const person of db.people || []) {
    const oldHits = Array.isArray(person.hits) ? person.hits : [];
    const hits = oldHits.map((hit) => {
      if (hit.assetId !== oldAssetId) return hit;
      return { ...hit, assetId: newAsset.id, path: newAsset.path, folder: newAsset.folder, sourceId: newAsset.sourceId };
    });
    const assetIds = [...new Set((person.assetIds || []).map((assetId) => assetId === oldAssetId ? newAsset.id : assetId))];
    const representativeChanged = person.representativeAssetId === oldAssetId || person.representativePath === oldPath;
    nextPeople.push({
      ...person,
      assetIds,
      hits,
      reps: (person.reps || []).map((rep) => rep.assetId === oldAssetId ? { ...rep, assetId: newAsset.id, path: newAsset.path } : rep),
      sourceIds: [...new Set([...(person.sourceIds || []), newAsset.sourceId])],
      representativeAssetId: representativeChanged ? newAsset.id : person.representativeAssetId,
      representativePath: representativeChanged ? newAsset.path : person.representativePath,
    });
  }
  db.people = nextPeople;
}

function updateAssetPathReferences(db, oldAsset, updatedAsset) {
  for (const person of [...(db.people || []), ...(db.ignoredPeople || [])]) {
    const referenced = (person.assetIds || []).includes(oldAsset.id)
      || (person.hits || []).some((hit) => hit.assetId === oldAsset.id)
      || person.representativeAssetId === oldAsset.id
      || person.representativePath === oldAsset.path;
    if (!referenced) continue;
    person.hits = (person.hits || []).map((hit) => hit.assetId === oldAsset.id ? { ...hit, assetId: updatedAsset.id, path: updatedAsset.path, sourceId: updatedAsset.sourceId, folder: updatedAsset.folder } : hit);
    person.assetIds = [...new Set((person.assetIds || []).map((assetId) => assetId === oldAsset.id ? updatedAsset.id : assetId))];
    person.reps = (person.reps || []).map((rep) => rep.assetId === oldAsset.id ? { ...rep, assetId: updatedAsset.id, path: updatedAsset.path } : rep);
    if (person.representativeAssetId === oldAsset.id || person.representativePath === oldAsset.path) {
      person.representativeAssetId = updatedAsset.id;
      person.representativePath = updatedAsset.path;
    }
    person.sourceIds = [...new Set([...(person.sourceIds || []), updatedAsset.sourceId])];
  }
}

function folderBindingId(personId, targetRoot) {
  return id(`${personId}|${path.resolve(targetRoot).toLowerCase()}`);
}

function categoryForAsset(db, assetId) {
  return (db.people || []).filter((person) => (person.assetIds || []).includes(assetId)).map((person) => ({ id: person.id, name: person.name || '待确认人物' }));
}

function sourceHasActiveJob(sourceId) {
  return Boolean(activeJobForSource(sourceId));
}

async function moveFileAcrossVolumes(sourcePath, targetPath) {
  try {
    await fs.rename(sourcePath, targetPath);
    return;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
  }
  const tempPath = `${targetPath}.${crypto.randomUUID()}.moving`;
  const hash = crypto.createHash('sha256');
  try {
    const sourceStat = await fs.stat(sourcePath);
    const checksum = new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } });
    await pipeline(fsSync.createReadStream(sourcePath), checksum, fsSync.createWriteStream(tempPath, { flags: 'wx' }));
    const copiedStat = await fs.stat(tempPath);
    if (copiedStat.size !== sourceStat.size) throw new Error('跨磁盘复制后的文件大小不一致');
    const sourceHash = hash.digest('hex');
    const targetHash = crypto.createHash('sha256');
    for await (const chunk of fsSync.createReadStream(tempPath)) targetHash.update(chunk);
    if (targetHash.digest('hex') !== sourceHash) throw new Error('跨磁盘复制校验失败');
    await fs.rename(tempPath, targetPath);
    await fs.unlink(sourcePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    // 原文件还在时，清掉本次复制出的目标，避免留下两份状态不明的文件。
    if (await fs.access(sourcePath).then(() => true, () => false)) await fs.unlink(targetPath).catch(() => {});
    throw error;
  }
}

function ensureManagedCategorySource(db, binding, person) {
  let source = db.sources.find((item) => item.id === binding.sourceId) || db.sources.find((item) => path.resolve(item.path).toLowerCase() === path.resolve(binding.folderPath).toLowerCase());
  if (!source) {
    source = { id: binding.sourceId, path: binding.folderPath, label: person.name || '人物', kind: 'organized-category', categoryId: person.id, createdAt: new Date().toISOString(), scannedAt: null, counts: { images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 }, excludedPaths: [] };
    db.sources.push(source);
  }
  source.path = binding.folderPath;
  source.label = person.name || '人物';
  source.kind = 'organized-category';
  source.categoryId = person.id;
  binding.sourceId = source.id;
  return source;
}

function addSourceExclusions(db, movedFromSourceId, folderPath) {
  for (const source of db.sources || []) {
    if (source.kind === 'organized-category') continue;
    if (!isWithin(folderPath, source.path)) continue;
    source.excludedPaths = [...new Set([...(source.excludedPaths || []), path.resolve(folderPath)])];
  }
}

function adjustSourceCounts(source, asset, direction) {
  source.counts ||= { images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 };
  const typeKey = asset.type === 'video' ? 'videos' : 'images';
  source.counts[typeKey] = Math.max(0, Number(source.counts[typeKey] || 0) + direction);
  if (rawExt.has(String(asset.extension || path.extname(asset.path)).toLowerCase())) source.counts.raw = Math.max(0, Number(source.counts.raw || 0) + direction);
}

function replaceAssetInDb(db, oldAsset, updatedAsset) {
  db.assets = (db.assets || []).map((asset) => asset.id === oldAsset.id ? updatedAsset : asset);
  updateAssetPathReferences(db, oldAsset, updatedAsset);
  rebuildFolders(db);
  refreshRecognitionRunAfterAssetChange(db, oldAsset.sourceId);
  refreshRecognitionRunAfterAssetChange(db, updatedAsset.sourceId);
}

async function inspectOrganizationRequest(db, value) {
  const assetIds = [...new Set((value.assetIds || []).map(String))];
  if (!assetIds.length) return { error: '请先选择要整理的媒体', status: 400 };
  if (assetIds.length > 500) return { error: '单次最多整理 500 个媒体，请分批操作', status: 400 };
  if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return { error: '请选择有效的目标根目录', status: 400 };
  const targetRoot = path.resolve(value.targetRoot);
  const targetStat = await fs.stat(targetRoot).catch(() => null);
  if (!targetStat?.isDirectory()) return { error: '目标根目录不存在或不是文件夹', status: 400 };
  const assignments = value.assignments && typeof value.assignments === 'object' ? value.assignments : {};
  const reusedCategories = new Set((value.reuseExisting || []).map(String));
  const reservedTargets = new Set();
  const items = [];
  for (const assetId of assetIds) {
    const asset = (db.assets || []).find((item) => item.id === assetId);
    if (!asset) return { error: `媒体已不在索引中：${assetId}`, status: 404 };
    const source = (db.sources || []).find((item) => item.id === asset.sourceId);
    if (!source || !isWithin(asset.path, source.path)) return { error: `媒体文件源状态无效：${asset.fileName}`, status: 403 };
    if (activeJobForSource(source.id)) return { error: `文件源正在识别人脸，请完成后再整理：${source.label || source.path}`, status: 409 };
    const categories = categoryForAsset(db, asset.id);
    if (!categories.length) return { error: `媒体没有可整理的人物：${asset.fileName}`, status: 400 };
    const selectedCategoryId = assignments[asset.id] || (categories.length === 1 ? categories[0].id : null);
    const selectedCategory = categories.find((item) => item.id === selectedCategoryId);
    const requiresCategoryChoice = categories.length > 1 && !selectedCategory;
    const category = selectedCategory || categories[0];
    const nameError = validateWindowsFileName(category.name);
    if (nameError) return { error: `人物“${category.name}”不能用作文件夹名称：${nameError}`, status: 400 };
    const folderPath = value.flat ? targetRoot : path.resolve(targetRoot, category.name);
    const binding = (db.organizationFolders || []).find((item) => item.personId === category.id && path.resolve(item.targetRoot).toLowerCase() === targetRoot.toLowerCase());
    const folderExists = await fs.stat(folderPath).then((stat) => stat.isDirectory(), () => false);
    const folderKnown = Boolean(binding && path.resolve(binding.folderPath).toLowerCase() === folderPath.toLowerCase());
    const requiresFolderReuse = folderExists && !folderKnown && !reusedCategories.has(category.id) && !value.flat;
    // 纯人脸命中的素材拍平到人物文件夹根目录；整份计入文件夹带进来的素材（不在纯命中集里）保留原相对子目录。
    const hitIds = new Set(category.assetIds || []);
    const isFolderExtra = !hitIds.has(assetId);
    const relFolder = isFolderExtra && asset.folder && asset.folder !== '.' ? asset.folder : '';
    const destDir = relFolder ? path.resolve(folderPath, relFolder) : folderPath;
    const targetPath = path.join(destDir, asset.fileName);
    const targetKey = targetPath.toLowerCase();
    const duplicateInPlan = reservedTargets.has(targetKey);
    reservedTargets.add(targetKey);
    const fileConflict = path.resolve(asset.path).toLowerCase() === targetKey || duplicateInPlan || await fs.access(targetPath).then(() => true, () => false);
    items.push({ assetId: asset.id, fileName: asset.fileName, type: asset.type, sourceId: source.id, sourcePath: asset.path, sourceLabel: source.label || source.path, categories, selectedCategoryId: requiresCategoryChoice ? null : category.id, requiresCategoryChoice, folderPath, destDir, relFolder, isFolderExtra, targetPath, folderExists, folderKnown, requiresFolderReuse, fileConflict: Boolean(fileConflict), duplicateInPlan: Boolean(duplicateInPlan) });
  }
  return { targetRoot, items };
}

async function renameManagedCategoryFolders(db, personId, newName) {
  const bindings = (db.organizationFolders || []).filter((item) => item.personId === personId);
  if (!bindings.length) return [];
  const nameError = validateWindowsFileName(newName);
  if (nameError) throw new Error(`分类名称不能用作文件夹名称：${nameError}`);
  const plans = bindings.map((binding) => ({ binding, oldPath: path.resolve(binding.folderPath), newPath: path.resolve(binding.targetRoot, newName), source: db.sources.find((item) => item.id === binding.sourceId) }));
  for (const plan of plans) {
    if (plan.source && plan.source.kind !== 'organized-category') throw new Error('关联的整理文件夹所属文件源状态无效');
    if (plan.source && activeJobForSource(plan.source.id)) throw new Error('该人物整理目录正在识别，暂时不能重命名');
    if (await fs.access(plan.oldPath).then(() => true, () => false) && plan.oldPath.toLowerCase() !== plan.newPath.toLowerCase() && await fs.access(plan.newPath).then(() => true, () => false)) throw new Error(`目标文件夹已存在：${plan.newPath}`);
  }
  const renamed = [];
  try {
    for (const plan of plans) {
      if (plan.oldPath === plan.newPath) continue;
      if (!(await fs.access(plan.oldPath).then(() => true, () => false))) continue;
      if (plan.oldPath.toLowerCase() === plan.newPath.toLowerCase()) {
        const tempPath = path.join(path.dirname(plan.oldPath), `.${path.basename(plan.oldPath)}.${crypto.randomUUID()}.renaming`);
        await fs.rename(plan.oldPath, tempPath);
        try { await fs.rename(tempPath, plan.newPath); }
        catch (error) { await fs.rename(tempPath, plan.oldPath).catch(() => {}); throw error; }
      } else await fs.rename(plan.oldPath, plan.newPath);
      renamed.push(plan);
    }
  } catch (error) {
    for (const plan of renamed.reverse()) await fs.rename(plan.newPath, plan.oldPath).catch(() => {});
    throw error;
  }
  for (const plan of plans) {
    const { oldPath, newPath } = plan;
    plan.binding.folderPath = newPath;
    plan.binding.name = newName;
    if (plan.source) { plan.source.path = newPath; plan.source.label = newName; }
    for (const asset of [...(db.assets || [])]) {
      if (asset.sourceId !== plan.source.id || !isWithin(asset.path, oldPath)) continue;
      const suffix = path.relative(oldPath, asset.path);
      const updated = { ...asset, id: id(path.join(newPath, suffix)), path: path.join(newPath, suffix), relativePath: suffix, folder: path.dirname(suffix) === '.' ? '.' : path.dirname(suffix) };
      db.assets = db.assets.map((item) => item.id === asset.id ? updated : item);
      updateAssetPathReferences(db, asset, updated);
    }
    for (const operation of db.organizationMoves || []) for (const file of operation.files || []) {
      if (file.targetPath && isWithin(file.targetPath, oldPath)) file.targetPath = path.join(newPath, path.relative(oldPath, file.targetPath));
      if (file.oldAsset?.path && isWithin(file.oldAsset.path, oldPath)) file.oldAsset.path = path.join(newPath, path.relative(oldPath, file.oldAsset.path));
    }
    for (const source of db.sources || []) source.excludedPaths = (source.excludedPaths || []).map((excluded) => isWithin(excluded, oldPath) ? path.join(newPath, path.relative(oldPath, excluded)) : excluded);
  }
  rebuildFolders(db);
  return plans.map((plan) => ({ sourceId: plan.source.id, folderPath: plan.newPath }));
}

function removePersonAssetReferences(db, removedAssetId) {
  const nextPeople = [];
  for (const person of db.people || []) {
    const hits = (person.hits || []).filter((hit) => hit.assetId !== removedAssetId);
    const assetIds = [...new Set((person.assetIds || []).filter((assetId) => assetId !== removedAssetId))];
    if (!hits.length && !assetIds.length) continue;
    const first = hits[0];
    const folders = Array.isArray(person.folders) && person.folders.length
      ? [...new Set(hits.map((hit) => hit.folder).filter(Boolean))]
      : [];
    nextPeople.push({
      ...person,
      hits,
      faceCount: hits.length,
      assetIds,
      folders,
      reps: (person.reps || []).filter((rep) => String(rep.assetId) !== String(removedAssetId)),
      representativeAssetId: person.representativeAssetId === removedAssetId ? first?.assetId : person.representativeAssetId,
      representativePath: person.representativeAssetId === removedAssetId ? first?.path : person.representativePath,
      representativeBox: person.representativeAssetId === removedAssetId ? first?.box : person.representativeBox,
      representativeFrameIndex: person.representativeAssetId === removedAssetId ? first?.frameIndex : person.representativeFrameIndex,
    });
  }
  db.people = nextPeople;
}

function refreshRecognitionRunAfterAssetChange(db, sourceId) {
  const run = db.recognitionRuns?.[sourceId];
  if (!run) return;
  const sourcePeople = (db.people || []).filter((person) => personBelongsToSource(person, sourceId, db.assets || []));
  const faces = sourcePeople.reduce((sum, person) => sum + Number(person.faceCount || person.hits?.length || 0), 0);
  const total = (db.assets || []).filter((asset) => asset.sourceId === sourceId).length;
  db.recognitionRuns[sourceId] = {
    ...run,
    faces,
    total,
    processed: total,
    peopleCount: sourcePeople.length,
    // 文件发生变化后，历史模型结果仍可浏览，但提示用户下次识别会得到最新结果。
    stale: true,
    staleReason: '索引文件发生变化，建议重新执行人脸识别',
  };
}

function activeJobForSource(sourceId) {
  return [...jobs.values()].find((job) => job.sourceId === sourceId && ['queued', 'running'].includes(job.status));
}

// 删除前停掉该文件源的识别任务：任务会被标记取消，下一轮循环退出，已完成的片段仍会保存。
function cancelJobsForSource(sourceId) {
  let cancelled = 0;
  for (const job of jobs.values()) {
    if (job.sourceId === sourceId && ['queued', 'running'].includes(job.status) && !job.cancelled) { job.cancelled = true; cancelled += 1; }
  }
  return cancelled;
}

// 网络盘（映射盘 DriveType=4 或 UNC 路径）没有 Windows 回收站，只能永久删除。
async function isNetworkPath(target) {
  if (/^[\\/]{2}/.test(String(target || ''))) return true;
  const match = /^([A-Za-z]):/.exec(String(target || ''));
  if (!match) return false;
  try {
    const types = await logicalDriveTypes();
    const letter = String(match[1]).toUpperCase();
    const type = types[`${letter}:`] ?? types[letter];
    return Number(type) === 4;
  } catch { return false; }
}


async function resolveIndexedAsset(db, value) {
  const asset = value?.assetId ? (db.assets || []).find((item) => item.id === value.assetId) : assetFor(db, value?.path);
  if (!asset) return { error: '文件不在已索引的文件源中', status: 403 };
  const source = (db.sources || []).find((item) => item.id === asset.sourceId);
  if (!source || !isWithin(asset.path, source.path)) return { error: '文件路径不在已索引的文件源目录内', status: 403 };
  let stat;
  try { stat = await fs.stat(asset.path); } catch { return { error: '文件已不存在，请先重新扫描文件源', status: 404 }; }
  if (!stat.isFile()) return { error: '索引项不是文件', status: 400 };
  return { asset, source, stat };
}

async function moveToRecycleBin(target) {
  // 只调用 Windows 回收站接口；任何异常都直接失败，绝不退化为永久删除。
  const command = '$p=[Environment]::GetEnvironmentVariable("RECYCLE_TARGET"); if(-not (Test-Path -LiteralPath $p -PathType Leaf)){throw "文件不存在"}; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)';
  await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, RECYCLE_TARGET: target }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(errorText.trim() || `移动到回收站失败，退出码 ${code}`)));
  });
}
async function moveDirectoryToRecycleBin(target) {
  // 目录版本：同样只调用 Windows 回收站接口，绝不退化为永久删除。
  const command = '$p=[Environment]::GetEnvironmentVariable("RECYCLE_TARGET"); if(-not (Test-Path -LiteralPath $p -PathType Container)){throw "文件夹不存在"}; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)';
  await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, RECYCLE_TARGET: target }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(errorText.trim() || `移动到回收站失败，退出码 ${code}`)));
  });
}

function reindexDirectoryRename(db, source, oldAbs, newAbs) {
  // 目录改名后只改路径字段、保留 asset.id，人物分组引用不会因此断裂。
  const oldKey = path.resolve(oldAbs).toLowerCase();
  const oldPrefix = `${oldKey}${path.sep}`;
  const changed = new Map();
  for (const asset of db.assets || []) {
    const assetKey = path.resolve(asset.path).toLowerCase();
    if (assetKey !== oldKey && !assetKey.startsWith(oldPrefix)) continue;
    const nextPath = newAbs + asset.path.slice(path.resolve(oldAbs).length);
    const relativePath = path.relative(source.path, nextPath);
    changed.set(asset.id, { ...asset, path: nextPath, relativePath, folder: path.dirname(relativePath) === '.' ? '.' : path.dirname(relativePath) });
  }
  if (!changed.size) return 0;
  db.assets = (db.assets || []).map((asset) => changed.get(asset.id) || asset);
  for (const person of [...(db.people || []), ...(db.ignoredPeople || [])]) {
    person.hits = (person.hits || []).map((hit) => {
      const next = changed.get(hit.assetId);
      return next ? { ...hit, path: next.path, folder: next.folder } : hit;
    });
    person.reps = (person.reps || []).map((rep) => {
      const next = changed.get(rep.assetId);
      return next ? { ...rep, path: next.path } : rep;
    });
    const representative = changed.get(person.representativeAssetId);
    if (representative) person.representativePath = representative.path;
    else if (person.representativePath && isWithin(person.representativePath, oldAbs)) {
      const abs = path.resolve(person.representativePath);
      person.representativePath = newAbs + abs.slice(path.resolve(oldAbs).length);
    }
  }
  return changed.size;
}

function removePersonAssetReferencesBulk(db, removedIds) {
  const removed = removedIds instanceof Set ? removedIds : new Set(removedIds || []);
  if (!removed.size) return;
  db.people = (db.people || []).map((person) => {
    const hits = (person.hits || []).filter((hit) => !removed.has(hit.assetId));
    const assetIds = (person.assetIds || []).filter((assetId) => !removed.has(assetId));
    if (!hits.length && !assetIds.length) return null;
    const first = hits[0];
    const lostRepresentative = removed.has(person.representativeAssetId);
    return {
      ...person,
      hits,
      faceCount: hits.length,
      assetIds,
      folders: [...new Set(hits.map((hit) => hit.folder).filter(Boolean))],
      reps: (person.reps || []).filter((rep) => !removed.has(String(rep.assetId))),
      representativeAssetId: lostRepresentative ? first?.assetId : person.representativeAssetId,
      representativePath: lostRepresentative ? first?.path : person.representativePath,
      representativeBox: lostRepresentative ? first?.box : person.representativeBox,
      representativeFrameIndex: lostRepresentative ? first?.frameIndex : person.representativeFrameIndex,
    };
  }).filter(Boolean);
}

// 网络盘（SMB）删除目录后，Windows 客户端的目录列举缓存还会把名字返回一段时间，
// 表现为“已经删掉了，目录树里还挂着，刷新也不消失”。删除/改名/移走后记下相对路径，
// 列表接口在缓存自愈前主动过滤；一旦某次列举不再返回这个名字，就立即清掉标记。
const recentlyDeletedDirs = new Map();const RECENT_DELETED_DIR_TTL = 120000;
// 复核对目标目录是否仍真实存在：部分 NAS 会接受删除请求却保留目录。
async function safeStatIsDirectory(target) {
  try { const st = await fs.stat(target); return st.isDirectory(); } catch { return false; }
}
const deletedDirKey = (sourceId, rel) => `${sourceId}|${String(rel).toLowerCase()}`;
function rememberDeletedDir(sourceId, rel) {
  if (!sourceId || !rel || rel === '.') return;
  recentlyDeletedDirs.set(deletedDirKey(sourceId, rel), Date.now());
}
function forgetDeletedDir(sourceId, rel) {
  if (!sourceId || !rel) return;
  recentlyDeletedDirs.delete(deletedDirKey(sourceId, rel));
}
function filterRecentlyDeletedDirs(sourceId, parentRel, dirs) {  const now = Date.now();
  const parent = parentRel === '.' ? '' : parentRel;
  return dirs.filter((dir) => {
    const rel = parent ? `${parent}\\${dir.name}` : dir.name;
    const key = deletedDirKey(sourceId, rel);
    const at = recentlyDeletedDirs.get(key);
    if (!at) return true;
    if (now - at < RECENT_DELETED_DIR_TTL) return false;
    recentlyDeletedDirs.delete(key);
    return true;
  });
}

let driveTypeCache = { at: 0, value: null };
async function logicalDriveTypes() {
  // 网络盘没有 Windows 回收站，删除接口需要据此给出强提示。
  if (driveTypeCache.value && Date.now() - driveTypeCache.at < 60000) return driveTypeCache.value;
  try {
    const command = 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType | ConvertTo-Json -Compress';
    const text = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(err.trim() || `退出码 ${code}`)));
    });
    const parsed = JSON.parse(text || '[]');
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const map = {};
    for (const row of rows) if (row && row.DeviceID) map[String(row.DeviceID).toUpperCase()] = Number(row.DriveType);
    driveTypeCache = { at: Date.now(), value: map };
    return map;
  } catch { return {}; }
}
let faceEmbeddingIndex = null;
function resolveSourceFolder(db, value) {
  const source = (db.sources || []).find((item) => item.id === value?.sourceId);
  if (!source) return { error: '文件源不存在', status: 404 };
  const relative = String(value?.path || '.').replace(/^[\\/]+/, '');
  const abs = relative === '.' || relative === '' ? path.resolve(source.path) : path.resolve(source.path, relative);
  if (!isWithin(abs, source.path)) return { error: '文件夹不在文件源目录内', status: 403 };
  return { source, abs, relative: path.relative(source.path, abs) || '.', root: path.resolve(source.path) === abs };
}

async function faceEmbeddingsByPath() {
  if (faceEmbeddingIndex) return faceEmbeddingIndex;
  faceEmbeddingIndex = new Map();
  try {
    const raw = await fs.readFile(path.join(root, '..', 'work', 'recognition-cache.json'), 'utf8');
    const parsed = JSON.parse(raw);
    for (const [key, value] of parsed.entries || []) {
      if (!value || !Array.isArray(value.faces) || !value.faces.length) continue;
      let filePath = '';
      try { filePath = JSON.parse(key)[0] || ''; } catch { continue; }
      if (!filePath) continue;
      faceEmbeddingIndex.set(String(filePath).toLowerCase(), value.faces.map((face) => ({ box: (face.box || []).map((v) => Math.round(Number(v))).join(','), embedding: face.embedding, quality: face.quality || null, score: Number(face.score) || 0 })).filter((face) => Array.isArray(face.embedding) && face.embedding.length));
    }
  } catch { /* 缓存不可用时静默降级，只用质心分数 */ }
  return faceEmbeddingIndex;
}
function personFaceVectors(index, person, limit = 8) {
  // 只取每个分组里质量最高的若干张脸做代表：糊脸/小脸会把相似度整体拉低，
  // 之前取「检测分最高的 3 张」经常取到侧脸和远景，导致同一人被拆开。
  const out = [];
  for (const hit of person.hits || []) {
    const faces = index.get(String(hit.path).toLowerCase());
    if (!faces || !faces.length) continue;
    const key = (hit.box || []).map((v) => Math.round(Number(v))).join(',');
    const match = faces.find((face) => face.box === key) || (faces.length === 1 ? faces[0] : null);
    if (match) out.push({ embedding: match.embedding, box: hit.box || null, path: hit.path, frameIndex: hit.frameIndex ?? null, quality: match.quality, score: match.score });
  }
  out.sort((a, b) => faceQualityWeight(b) - faceQualityWeight(a));
  // 糊脸、后脑勺、图案被当成脸的这些低质量检测结果会把相似度算得很随机，
  // 让它们参与「疑似同一人」只会制造噪声，这里只保留够大够清晰的脸。
  const solid = out.filter((face) => {
    const quality = face.quality || {};
    return Number(quality.minSide || 0) >= 64 && Number(quality.sharpness || 0) >= 25;
  });
  return (solid.length ? solid : out).slice(0, limit);
}
function runPython(args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(inference.python, args, { env: pythonEnvironment(), windowsHide: true, timeout }, (error, _stdout, stderr) => {
      if (error) reject(new Error(String(stderr || '').trim() || error.message)); else resolve();
    });
  });
}
// ---------- 常驻预览进程池 ----------
// 以前每张缩略图都 spawn 一个 Python 进程，仅解释器启动 + 导入 OpenCV 就要约 270ms，
// 滚动浏览时大量小图排队会明显发卡。改成常驻进程 + 一行一条的 JSON 协议：
// 解释器只启动一次，单张耗时降到约 150ms，且 HEIC 也在这里统一解码。
const previewWorkerScript = path.join(prototypeRoot, 'preview_worker.py');
class PreviewWorkerPool {
  constructor(size) {
    this.size = size;
    this.slots = [];
    this.queue = [];
    this.sequence = 0;
    this.disabled = false;
  }

  start() {
    const child = spawn(inference.python, [previewWorkerScript], { env: pythonEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const slot = { child, buffer: Buffer.alloc(0), current: null };
    child.stdout.on('data', (chunk) => {
      slot.buffer = Buffer.concat([slot.buffer, chunk]);
      let newline;
      while ((newline = slot.buffer.indexOf(10)) >= 0) {
        const line = slot.buffer.subarray(0, newline).toString('utf8').trim();
        slot.buffer = slot.buffer.subarray(newline + 1);
        if (!line) continue;
        let reply = null;
        try { reply = JSON.parse(line); } catch { continue; }
        this.settle(slot, reply);
      }
    });
    // 进程自身的 stderr 不往外抛，避免 Python 警告污染控制台；异常通过 exit 事件处理。
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    const retire = () => {
      if (slot.current) { const task = slot.current; slot.current = null; task.reject(new Error('预览进程意外退出')); }
      const index = this.slots.indexOf(slot);
      if (index >= 0) this.slots.splice(index, 1);
      this.pump();
    };
    child.on('exit', retire);
    child.on('error', retire);
    return slot;
  }

  settle(slot, reply) {
    const task = slot.current;
    if (!task || task.id !== reply.id) return;
    slot.current = null;
    if (reply.ok) task.resolve(); else task.reject(new Error(reply.error || '预览生成失败'));
    this.pump();
  }

  pump() {
    while (this.queue.length) {
      let slot = this.slots.find((item) => !item.current);
      if (!slot) {
        if (this.slots.length >= this.size) return;
        slot = this.start();
        this.slots.push(slot);
      }
      const task = this.queue.shift();
      slot.current = task;
      const payload = JSON.stringify({ id: task.id, src: task.file, out: task.out, frame: task.frameIndex, maxSide: task.maxSide, op: task.op, box: task.box }) + '\n';
      slot.child.stdin.write(payload, 'utf8');
    }
  }

  run(file, out, frameIndex = 0, maxSide = 0) {
    if (this.disabled) return Promise.reject(new Error('预览进程池已停用'));
    return new Promise((resolve, reject) => {
      const task = { id: `p${++this.sequence}`, file, out, frameIndex, maxSide, op: 'preview', resolve, reject };
      this.queue.push(task);
      this.pump();
    });
  }

  // 人脸小图走同一个常驻进程：以前每张脸都 spawn 一次解释器，人物视图首屏要等十几秒。
  runCrop(file, out, box, frameIndex = 0) {
    if (this.disabled) return Promise.reject(new Error('预览进程池已停用'));
    return new Promise((resolve, reject) => {
      const task = { id: `p${++this.sequence}`, file, out, frameIndex, maxSide: 0, op: 'crop', box, resolve, reject };
      this.queue.push(task);
      this.pump();
    });
  }

  stop() {
    this.disabled = true;
    for (const slot of this.slots) { try { slot.child.kill(); } catch { /* 已退出 */ } }
    this.slots = [];
  }
}
const previewPool = new PreviewWorkerPool(Math.max(1, Number(process.env.SGY_PREVIEW_CONCURRENCY || 4)));
process.on('exit', () => previewPool.stop());

async function makePreview(file, out, frameIndex = 0, maxSide = 0) {
  try {
    await previewPool.run(file, out, frameIndex, maxSide);
  } catch (error) {
    // 只对“进程级故障”退回单次进程；单张图片解码失败直接抛出，避免同一张坏图再跑一遍。
    const processLevel = /预览进程/.test(error.message) || /ENOENT|EPIPE/.test(error.message);
    if (!processLevel) throw error;
    await runPython([path.join(prototypeRoot, 'media_preview.py'), file, out, String(frameIndex), String(maxSide)]);
  }
}

// ---------- 缩略图后台预热 ----------
// 缩略图是按需生成的：第一次进一个上万张的目录，只能一张张现解码，一屏要十几秒才铺满。
// 扫描完成后在后台按顺序提前生成，前台请求仍然优先（预热每次只放 1 张进队列，随时让位）。
const PREWARM_LIMIT = Math.max(0, Number(process.env.SGY_PREWARM_LIMIT || 3000));
const PREWARM_CONCURRENCY = Math.max(1, Number(process.env.SGY_PREWARM_CONCURRENCY || 1));
const prewarmState = { queue: [], active: 0, total: 0, done: 0, label: '' };
function anyJobRunning() {
  for (const job of jobs.values()) if (['queued', 'running'].includes(job.status)) return true;
  return false;
}
function schedulePrewarmTick() {
  setTimeout(tickPrewarm, 200).unref();
}
function tickPrewarm() {
  if (prewarmState.active >= PREWARM_CONCURRENCY || !prewarmState.queue.length) return;
  if (anyJobRunning()) { setTimeout(tickPrewarm, 20000).unref(); return; }
  const asset = prewarmState.queue.shift();
  prewarmState.active += 1;
  ensurePreview(asset, 0, 420)
    .catch(() => {})
    .finally(() => { prewarmState.active -= 1; prewarmState.done += 1; schedulePrewarmTick(); });
}
function prewarmSourceAssets(source, assets) {
  if (!PREWARM_LIMIT) return;
  const images = (assets || [])
    .filter((asset) => asset.sourceId === source?.id && asset.type === 'image' && !rawExt.has(asset.extension))
    .slice(0, PREWARM_LIMIT);
  if (!images.length) return;
  prewarmState.queue.push(...images);
  prewarmState.total += images.length;
  prewarmState.label = source?.label || '';
  apiLog(`  prewarm: 排队 ${images.length} 张缩略图（${prewarmState.label}）\n`);
  schedulePrewarmTick();
}

const previewConcurrency = Math.max(1, Number(process.env.SGY_PREVIEW_CONCURRENCY || 4));
let previewRunning = 0;
const previewWaiters = [];
async function withPreviewSlot(task) {
  if (previewRunning >= previewConcurrency) await new Promise(resolve => previewWaiters.push(resolve));
  previewRunning += 1;
  try { return await task(); } finally {
    previewRunning -= 1;
    const next = previewWaiters.shift();
    if (next) next();
  }
}

const previewPending = new Map();
async function ensurePreview(asset, frameIndex = 0, maxSide = 0) {
  const out = cachePath('thumbnails', `${asset.path}|${asset.modifiedAt}|${frameIndex}|${maxSide}`);
  try { await fs.access(out); return out; } catch { /* 未缓存，进入生成队列 */ }
  const pending = previewPending.get(out);
  if (pending) return pending;
  const task = (async () => {
    try { await fs.access(out); return out; } catch { /* 仍无缓存 */ }
    await fs.mkdir(path.dirname(out), { recursive: true });
    const temp = `${out}.${process.pid}.${Date.now()}.tmp.jpg`;
    try {
      await makePreview(asset.path, temp, frameIndex, maxSide);
      await fs.rename(temp, out);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    return out;
  })();
  previewPending.set(out, task);
  try { return await task; } finally { previewPending.delete(out); }
}
// ---------- 缩略图缓存治理 ----------
// 历史尺寸的预览会一直堆在 data/thumbnails 下，没有上限迟早吃掉几十 GB。
// 超过容量上限就按修改时间淘汰最旧的，具体策略见 cache-prune.mjs。
const PREVIEW_CACHE_LIMIT_MB = Math.max(128, Number(process.env.SGY_PREVIEW_CACHE_MB || 2048));
const previewCacheDir = path.join(DATA, 'thumbnails');
function prunePreviewCache(limitMb = PREVIEW_CACHE_LIMIT_MB) {
  return pruneCacheDir({ dir: previewCacheDir, limitMb, log: (line) => apiLog(`  preview-cache: ${line}\n`) });
}
setInterval(() => { prunePreviewCache().catch(() => {}); }, 20 * 60 * 1000).unref();
setTimeout(() => { prunePreviewCache().catch(() => {}); }, 60 * 1000).unref();
// 分类结果与索引的兜底对齐：移动类操作不改变素材数量，只靠数量变化检测会漏。
setInterval(() => { scheduleCategoriesPrune(); }, 10 * 60 * 1000).unref();

// ---------- 智能分类（图片场景类别，CLIP 零样本） ----------
// 与人脸识别相互独立：人脸识别回答“这是谁”，智能分类回答“这是什么类型”，同一条素材可同时属于一个人物和一个类别。
const categoryKeys = ['landscape', 'plant', 'food', 'animal', 'digital', 'person', 'selfie', 'group', 'anime', 'art', 'architecture', 'scan', 'receipt', 'card', 'qrcode', 'other'];
const categoryLabels = { landscape: '风景', plant: '植物', food: '美食', animal: '动物', digital: '数码', person: '人物', selfie: '自拍', group: '合影', anime: '二次元', art: '人文', architecture: '建筑', scan: '文字', receipt: '票据', card: '卡证', qrcode: '二维码', other: '其他' };
const categoriesDir = path.join(DATA, 'categories');
const categoryTaskDir = path.join(DATA, 'category-tasks');
const CATEGORY_THREADS = Math.max(2, Math.min(12, Number(process.env.SGY_CATEGORY_THREADS || 8)));
const CATEGORY_THRESHOLD = Number(process.env.SGY_CATEGORY_THRESHOLD || 0.3);
const CLASSIFIER_FILE = path.join(prototypeRoot, 'classify_batch.py');
// 本库校准：用户手动改过的分类就是标注，产物 calibration.json 由分类进程读取。
const CALIBRATION_FILE = path.join(DATA, 'calibration.json');
const CALIBRATION_SCRIPT = path.join(prototypeRoot, 'calibrate.py');
const CALIBRATION_MIN_SAMPLES = 12;
async function readCalibrationFile() {
  try {
    const data = JSON.parse(await fs.readFile(CALIBRATION_FILE, 'utf8'));
    if (data && typeof data.classes === 'object') return data;
  } catch { /* 还没校准过 */ }
  return null;
}
// 分类器版本：脚本内容变化（换提示词、换阈值、换规则）后旧结果就该失效。
// 用大小+修改时间做指纹，避免读文件、也避免把脚本内容写进结果文件。
// 校准文件也计入：重新校准后旧分类结果必须重算。
function classifierVersion() {
  try {
    const stat = fsSync.statSync(CLASSIFIER_FILE);
    const base = `${stat.size}-${Math.round(stat.mtimeMs)}`;
    try {
      const calibStat = fsSync.statSync(CALIBRATION_FILE);
      return `${base}-c${calibStat.size}-${Math.round(calibStat.mtimeMs)}`;
    } catch { /* 无校准：版本保持与旧结果一致的格式 */ }
    return base;
  } catch {
    return 'unknown';
  }
}
function categoryFile(sourceId) { return path.join(categoriesDir, `${sourceId}.json`); }
// 统计所有文件源里「手动改过分类」的样本数——本库校准的唯一来源。
async function manualLabelCounts() {
  const counts = {};
  let total = 0;
  try {
    const names = await fs.readdir(categoriesDir);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(await fs.readFile(path.join(categoriesDir, name), 'utf8'));
        for (const label of Object.values(data.manual || {})) {
          counts[label] = (counts[label] || 0) + 1;
          total += 1;
        }
      } catch { /* 单个文件坏掉不影响整体统计 */ }
    }
  } catch { /* 还没分类过 */ }
  return { counts, total };
}
let calibrationJob = null;
let calibrationChild = null;
function runCalibrationJob() {
  const jobId = calibrationJob?.id || `calibration-${Date.now()}`;
  calibrationJob = { id: jobId, status: 'running', message: '正在提取标注图片的特征…', progress: { done: 0, total: 0 }, startedAt: new Date().toISOString() };
  return new Promise((resolve, reject) => {
    const child = spawn(inference.python, [CALIBRATION_SCRIPT, DATA, CALIBRATION_FILE], { env: { ...pythonEnvironment(), SGY_CALIBRATION: CALIBRATION_FILE }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    calibrationChild = child;
    let buffer = '', stderr = '';
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let payload;
        try { payload = JSON.parse(line); } catch { continue; }
        if (typeof payload.done === 'number' && typeof payload.total === 'number') {
          calibrationJob = { ...calibrationJob, progress: { done: payload.done, total: payload.total } };
        }
        if (payload.progress) calibrationJob = { ...calibrationJob, message: payload.progress };
        if (payload.ok === false) calibrationJob = { ...calibrationJob, status: 'failed', message: payload.message || '没有可用的标注样本' };
        if (payload.ok === true) calibrationJob = { ...calibrationJob, status: 'completed', message: `校准完成：用了 ${payload.samples} 张标注，耗时 ${payload.seconds} 秒`, result: payload };
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (calibrationChild === child) calibrationChild = null;
      if (calibrationJob.status === 'cancelled') { resolve(); return; }
      if (code === 0) {
        if (calibrationJob.status === 'running') calibrationJob = { ...calibrationJob, status: 'completed', message: '校准完成' };
        calibrationJob.finishedAt = new Date().toISOString();
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `校准进程退出码 ${code}`));
    });
  });
}
async function readCategories(sourceId) {
  try {
    const raw = JSON.parse(await fs.readFile(categoryFile(sourceId), 'utf8'));
    if (raw && raw.sourceId === sourceId && raw.items) return raw;
  } catch { /* 尚未分类 */ }
  return null;
}
async function writeCategories(data) {
  await fs.mkdir(categoriesDir, { recursive: true });
  const target = categoryFile(data.sourceId);
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fs.rename(tmp, target);
}
// 文件被移动、删除或重新扫描后，分类结果里会留下指向已不存在素材的条目。
// 计数本身是按现有素材现算的，但这些条目会让分类文件越滚越大、接口一直下发无效 id，
// 所以写操作结束后按当前索引对齐一次；用 2 秒防抖，批量整理只落一次盘。
let categoriesPruneTimer = null;
function scheduleCategoriesPrune() {
  if (categoriesPruneTimer) return;
  categoriesPruneTimer = setTimeout(() => {
    categoriesPruneTimer = null;
    pruneCategories().catch(() => {});
  }, 2000);
  if (categoriesPruneTimer.unref) categoriesPruneTimer.unref();
}
async function pruneCategories() {
  const alive = new Set((dbCache?.assets || []).map((asset) => asset.id));
  let names;
  try { names = await fs.readdir(categoriesDir); } catch { return 0; }
  let prunedFiles = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(categoriesDir, name);
    let data;
    try { data = JSON.parse(await fs.readFile(file, 'utf8')); } catch { continue; }
    if (!data || !data.items) continue;
    // 只处理“<sourceId>.json”这种正式结果；.before-xxx.json 之类备份不能被当成结果回写
    if (name !== `${data.sourceId}.json`) continue;
    let removed = 0;
    for (const assetId of Object.keys(data.items)) {
      if (alive.has(assetId)) continue;
      delete data.items[assetId];
      removed += 1;
    }
    if (data.manual) {
      for (const assetId of Object.keys(data.manual)) {
        if (alive.has(assetId)) continue;
        delete data.manual[assetId];
        removed += 1;
      }
    }
    if (!removed) continue;
    await writeCategories(data);
    prunedFiles += 1;
    apiLog(`  categories: 清理失效条目 ${removed} 个 source=${data.sourceId}\n`);
  }
  return prunedFiles;
}
function categorySummary(data, assets) {
  const items = data?.items || {};
  const manual = data?.manual || {};
  const counts = Object.fromEntries(categoryKeys.map((key) => [key, 0]));
  const previews = Object.fromEntries(categoryKeys.map((key) => [key, []]));
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const seen = new Set();
  const add = (assetId, raw) => {
    const key = categoryKeys.includes(raw) ? raw : 'other';
    counts[key] += 1;
    if (previews[key].length < 4) previews[key].push(assetId);
  };
  // 人物是全集口径：自动结果里的人物 + 自拍 + 合影都算“人物”页的内容，
  // count/preview 在这里合并，别处仍按单标签存储，避免一张照片同时落两个类别文件。
  const personParts = ['person', 'selfie', 'group'];
  for (const [assetId, value] of Object.entries(items)) {
    if (!byId.has(assetId)) continue;
    seen.add(assetId);
    add(assetId, manual[assetId] || (Array.isArray(value) ? value[0] : value));
  }
  // 只有手动标注、自动结果缺失的素材也要计数
  for (const [assetId, cat] of Object.entries(manual)) {
    if (seen.has(assetId) || !byId.has(assetId)) continue;
    add(assetId, cat);
  }
  counts.person = personParts.reduce((sum, key) => sum + counts[key], 0);
  previews.person = [...previews.person, ...previews.selfie, ...previews.group].slice(0, 4);
  return { counts, previews };
}
// 手动分类覆盖自动结果，接口统一下发合并后的 items（第三位标记 manual）
function mergedCategoryItems(data) {
  const items = { ...(data?.items || {}) };
  for (const [assetId, cat] of Object.entries(data?.manual || {})) {
    items[assetId] = [cat, 1, 'manual'];
  }
  return items;
}
function categoryImages(sourceId) {
  return (dbCache?.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'image');
}
async function runCategoryJob(job, assets, sourceId, options = {}) {
  await fs.mkdir(categoryTaskDir, { recursive: true });
  const taskFile = path.join(categoryTaskDir, `${job.id}.json`);
  await fs.writeFile(taskFile, JSON.stringify({ paths: assets.map((asset) => asset.path), threshold: CATEGORY_THRESHOLD }), 'utf8');
  const previous = await readCategories(sourceId);
  // 手动改过分类的素材，自动分类结果不覆盖；重新分类、增量补跑都保持用户的选择
  const manual = { ...(previous?.manual || {}) };
  const version = classifierVersion();
  // 全量重跑从头计算（避免沿用旧模型/旧阈值的结果）；增量补跑则保留已有结果，只覆盖这次分析的图片。
  // 分类器版本变了就说明旧结果不可信，连增量也不复用。
  const reusable = previous && previous.version === version && (options.incremental || previous.partial);
  const result = new Map(reusable ? Object.entries(previous.items || {}) : []);
  job.status = 'running';
  job.processed = 0;
  job.message = `正在分析 ${assets.length} 张图片`;
  const child = spawn(inference.python, [path.join(prototypeRoot, 'classify_batch.py'), taskFile, String(CATEGORY_THREADS)], { env: { ...pythonEnvironment(), SGY_CALIBRATION: CALIBRATION_FILE }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  job.child = child;
  let buffer = '';
  let stderr = '';
  let lastFlush = 0;
  let writing = Promise.resolve();
  // 边跑边落盘：让界面在长时间分类过程中能看到逐步累积的类别与数量，中断也不丢已完成部分
  const flush = (final = false, partial = !final) => {
    const now = Date.now();
    if (!final && now - lastFlush < 4000) return writing;
    lastFlush = now;
    const snapshot = {
      sourceId,
      updatedAt: new Date().toISOString(),
      threshold: CATEGORY_THRESHOLD,
      version,
      total: Math.max(assets.length, result.size),
      done: job.processed || 0,
      errors: job.errors || 0,
      partial,
      items: Object.fromEntries(result),
      manual,
    };
    writing = writing.then(() => writeCategories(snapshot)).catch(() => {});
    return writing;
  };
  child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000); });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let payload;
          try { payload = JSON.parse(line); } catch { continue; }
          if (payload.done) continue;
          if (typeof payload.i !== 'number' || !assets[payload.i]) continue;
          job.processed = (job.processed || 0) + 1;
          if (payload.c) { const assetId = assets[payload.i].id; if (!manual[assetId]) result.set(assetId, [payload.c, payload.s ?? null]); }
          else job.errors = (job.errors || 0) + 1;
          if (job.processed % 20 === 0) job.message = `正在分析：${job.processed}/${job.total}`;
          flush(false);
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (job.cancelled) return resolve();
        if (code === 0) return resolve();
        reject(new Error(stderr.trim() || `分类进程退出码 ${code}`));
      });
    });
    if (job.cancelled) {
      job.status = 'cancelled';
      job.message = `已取消，保留已完成的 ${job.processed} 张`;
      flush(true, true);
      await writing;
      job.finishedAt = new Date().toISOString();
      apiLog(`  categories: cancelled source=${sourceId} processed=${job.processed}\n`);
      return;
    }
    const payload = { sourceId, updatedAt: new Date().toISOString(), threshold: CATEGORY_THRESHOLD, version, total: Math.max(assets.length, result.size), done: job.processed, errors: job.errors || 0, partial: false, items: Object.fromEntries(result), manual };
    await flush(true);
    await writing;
    // 结果汇总要用全库的最新素材，不能依赖调用方作用域里的 db（后台自动补分类时并不存在该变量）。
    const latest = await loadDb();
    const summary = categorySummary(payload, (latest.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'image'));
    job.status = 'completed';
    job.message = `分类完成：${assets.length} 张图片`;
    job.summary = { counts: summary.counts, total: assets.length, errors: job.errors || 0 };
    job.finishedAt = new Date().toISOString();
    apiLog(`  categories: done source=${sourceId} total=${assets.length} errors=${job.errors || 0}\n`);
  } finally {
    job.child = null;
    fs.rm(taskFile, { force: true }).catch(() => {});
  }
}

// ---------- 分辨率（清晰度）探测 ----------
// 索引里原本只有文件大小，没有宽高，无法按清晰度筛选。这里按文件源批量读文件头，
// 结果写回索引的 width/height；只读文件头不解码整图，网络盘上约每张 50ms。
const resolutionTaskDir = path.join(DATA, 'resolution-tasks');
const RESOLUTION_WORKERS = Math.max(1, Math.min(6, Number(process.env.SGY_DIMS_WORKERS || 4)));
async function runResolutionBatch(script, batch, job) {
  const taskFile = path.join(resolutionTaskDir, `${job.id}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
  const outFile = `${taskFile}.out`;
  try {
    await fs.writeFile(taskFile, JSON.stringify(batch.map((asset) => ({ p: asset.path }))), 'utf8');
    await runPython([script, taskFile, outFile], 900000);
    const raw = await fs.readFile(outFile, 'utf8').catch(() => '');
    const found = new Map();
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const item = JSON.parse(text);
        if (item && item.p && item.w > 0 && item.h > 0) found.set(item.p, item);
      } catch { /* 单行损坏忽略 */ }
    }
    return found;
  } finally {
    fs.rm(taskFile, { force: true }).catch(() => {});
    fs.rm(outFile, { force: true }).catch(() => {});
  }
}
async function runResolutionScan(job, sourceId, assets) {
  await fs.mkdir(resolutionTaskDir, { recursive: true });
  const script = path.join(prototypeRoot, 'media_dims.py');
  job.status = 'running';
  job.message = `正在读取分辨率 0/${assets.length}`;
  // 每片一次只喂一小批：进度能持续跳动，也避免长时间不落盘。
  const shardSize = Math.max(1, Math.min(Number(process.env.SGY_DIMS_CHUNK || 200), Math.ceil(assets.length / RESOLUTION_WORKERS)));
  for (let start = 0; start < assets.length; start += shardSize * RESOLUTION_WORKERS) {
    if (job.cancelled) break;
    const shards = [];
    for (let index = 0; index < RESOLUTION_WORKERS; index += 1) {
      const slice = assets.slice(start + index * shardSize, start + (index + 1) * shardSize);
      if (slice.length) shards.push(slice);
    }
    const maps = await Promise.all(shards.map((slice) => runResolutionBatch(script, slice, job).catch(() => new Map())));
    let miss = 0;
    shards.forEach((slice, index) => {
      const found = maps[index];
      for (const asset of slice) {
        const hit = found.get(asset.path);
        if (hit) dimsCache.set(asset.id, [Math.round(hit.w), Math.round(hit.h)]); else miss += 1;
      }
    });
    job.processed = Math.min(assets.length, start + shards.reduce((sum, slice) => sum + slice.length, 0));
    job.errors = (job.errors || 0) + miss;
    job.message = `已读取分辨率 ${job.processed}/${assets.length}`;
    await queueDimsSave();
  }
  job.status = job.cancelled ? 'cancelled' : 'completed';
  job.finishedAt = new Date().toISOString();
  if (job.status === 'completed') job.message = `分辨率读取完成：${job.processed} 个文件，${job.errors || 0} 个读不到`;
  apiLog(`  resolution: ${job.status} source=${sourceId} done=${job.processed}/${assets.length} miss=${job.errors || 0}\n`);
}

// 新增图片自动补分类：只跑增量，成本约每张几十毫秒；同一源已有分类任务时直接跳过，等这轮结束再说。
const INCREMENTAL_CLASSIFY_MAX = 300;
function scheduleIncrementalClassify(sourceId, assets) {
  const images = (assets || []).filter((asset) => asset.type === 'image').slice(0, INCREMENTAL_CLASSIFY_MAX);
  if (!images.length) return;
  const busy = [...jobs.values()].some((item) => item.sourceId === sourceId && item.kind === 'category' && ['queued', 'running'].includes(item.status));
  if (busy) return;
  const jobId = id(`${sourceId}|category-inc|${Date.now()}|${Math.random()}`);
  const job = { id: jobId, sourceId, kind: 'category', incremental: true, total: images.length, processed: 0, errors: 0, message: `自动补充分类 ${images.length} 张新图片`, status: 'queued', startedAt: new Date().toISOString() };
  apiLog(`  categories: 增量补分类 source=${sourceId} 新增 ${images.length} 张\n`);
  enqueueJob(job, () => runCategoryJob(job, images, sourceId, { incremental: true }));
}

// ---------- 重复文件清理（图片 + 视频） ----------
const duplicatesDir = path.join(DATA, 'duplicates');
function duplicateFile(sourceId) { return path.join(duplicatesDir, `${sourceId}.json`); }
async function readDuplicates(sourceId) {
  try {
    const raw = JSON.parse(await fs.readFile(duplicateFile(sourceId), 'utf8'));
    if (raw && raw.sourceId === sourceId) return raw;
  } catch { /* 尚未扫描 */ }
  return null;
}
const duplicatesWriteChain = new Map();
function writeDuplicates(data) {
  // 同一文件源的写入串行化，且临时文件名带随机后缀，避免两次写入互相覆盖成半截 JSON。
  const sourceId = data.sourceId;
  const previous = duplicatesWriteChain.get(sourceId) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await fs.mkdir(duplicatesDir, { recursive: true });
    const target = duplicateFile(sourceId);
    const tmp = `${target}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fs.rename(tmp, target);
  });
  duplicatesWriteChain.set(sourceId, next);
  next.catch(() => {}).finally(() => { if (duplicatesWriteChain.get(sourceId) === next) duplicatesWriteChain.delete(sourceId); });
  return next;
}
function duplicateJob(sourceId) {
  return [...jobs.values()].find((item) => item.sourceId === sourceId && item.kind === 'duplicate' && ['queued', 'running'].includes(item.status)) || null;
}
async function runDuplicateJob(job, sourceId, assets, options = {}) {
  await fs.mkdir(categoryTaskDir, { recursive: true });
  const taskFile = path.join(categoryTaskDir, `${job.id}.json`);
  const items = assets.map((asset) => {
    const thumb = cachePath('thumbnails', `${asset.path}|${asset.modifiedAt}|0|0`);
    return { id: asset.id, path: asset.path, type: asset.type, size: asset.size, modifiedAt: asset.modifiedAt, fileName: asset.fileName, relativePath: asset.relativePath || asset.folder || '', thumbPath: fsSync.existsSync(thumb) ? thumb : '' };
  });
  await fs.mkdir(duplicatesDir, { recursive: true });
  await fs.writeFile(taskFile, JSON.stringify({ items, deep: !!options.deep, cachePath: path.join(duplicatesDir, `hashes-${sourceId}.json`) }), 'utf8');
  job.status = 'running';
  job.message = `正在比对 ${assets.length} 个图片与视频`;
  const child = spawn(inference.python, [path.join(prototypeRoot, 'duplicate_scan.py'), taskFile], { env: pythonEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  job.child = child;
  let buffer = '';
  let stderr = '';
  let result = null;
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let payload;
          try { payload = JSON.parse(line); } catch { continue; }
          if (typeof payload.p === 'number') {
            job.processed = payload.p;
            job.total = payload.t || job.total;
            job.message = `正在分析：${payload.p}/${job.total}`;
          }
          if (payload.stage === 'exact') {
            job.exactGroups = (payload.groups || []).length;
            job.message = `已找到 ${job.exactGroups} 组完全相同的文件，继续找相似图片`;
          }
          if (payload.done) result = payload;
        }
      });
      child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000); });
      child.on('error', (error) => {
        reject(error.code === 'ENOENT' ? new Error('没找到可用的 Python 运行环境，扫描无法启动') : error);
      });
      child.on('close', (code) => {
        if (job.cancelled) return resolve();
        if (code === 0 && result) return resolve();
        reject(new Error(stderr.trim() || `扫描进程退出码 ${code}`));
      });
    });
    if (job.cancelled) {
      job.status = 'cancelled';
      job.message = '已取消重复扫描';
      job.finishedAt = new Date().toISOString();
      apiLog(`  duplicates: cancelled source=${sourceId}\n`);
      return;
    }
    const groups = result.groups || [];
    const wasted = groups.reduce((sum, group) => sum + Number(group.wasted || 0), 0);
    await writeDuplicates({ sourceId, updatedAt: new Date().toISOString(), total: assets.length, groups, wasted, deep: !!options.deep });
    job.status = 'completed';
    job.processed = job.total;
    job.message = `扫描完成：${groups.length} 组重复`;
    job.summary = { groups: groups.length, wasted };
    job.finishedAt = new Date().toISOString();
    apiLog(`  duplicates: done source=${sourceId} groups=${groups.length} wasted=${wasted}\n`);
  } finally {
    job.child = null;
    fs.rm(taskFile, { force: true }).catch(() => {});
  }
}

const dupeDeleteJobs = new Map();
function dupeDeleteSnapshot(job) {
  return {
    id: job.id, status: job.status, sourceId: job.sourceId,
    total: job.total, processed: job.processed, removed: job.removed,
    failed: job.failed.length, message: job.message,
    startedAt: job.startedAt, finishedAt: job.finishedAt || null,
  };
}
async function runDuplicateDeleteJob(job, db, sourceId, targets) {
  const source = (db.sources || []).find((item) => item.id === sourceId);
  const failed = [];
  const removed = [];
  const counts = source?.counts || {};
  const sourceNetwork = await isNetworkPath(source?.path || targets[0]?.path || '');
  const verb = sourceNetwork ? '正在永久删除' : '正在移入回收站';
  job.network = sourceNetwork;
  job.status = 'running';
  job.startedAt = job.startedAt || new Date().toISOString();
  job.message = `${verb} 0/${job.total}`;
  for (const asset of targets) {
    try {
      if (sourceNetwork) await fs.rm(asset.path, { force: false });
      else await moveToRecycleBin(asset.path);
    } catch (error) {
      failed.push({ id: asset.id, error: error.message });
      job.processed += 1;
      job.failed = failed;
      job.message = `${verb} ${job.processed}/${job.total}`;
      continue;
    }
    removed.push(asset.id);
    if (asset.type === 'image') counts.images = Math.max(0, Number(counts.images || 0) - 1);
    if (asset.type === 'video') counts.videos = Math.max(0, Number(counts.videos || 0) - 1);
    if (rawExt.has(asset.extension)) counts.raw = Math.max(0, Number(counts.raw || 0) - 1);
    removePersonAssetReferences(db, asset.id);
    job.processed += 1;
    job.removed = removed.length;
    job.failed = failed;
    job.message = `${verb} ${job.processed}/${job.total}`;
  }
  if (source) source.counts = counts;
  const removedSet = new Set(removed);
  db.assets = (db.assets || []).filter((asset) => !removedSet.has(asset.id));
  if (removed.length) {
    rebuildFolders(db);
    refreshRecognitionRunAfterAssetChange(db, sourceId);
    job.message = '正在保存索引…';
    await saveDb(db);
    // 清理结果里同步剔除已删条目，避免再次打开时列出不存在的文件
    const data = await readDuplicates(sourceId);
    if (data) {
      const groups = (data.groups || []).map((group) => ({ ...group, items: group.items.filter((item) => !removedSet.has(item.id)) }))
        .filter((group) => group.items.length > 1)
        .map((group) => ({ ...group, keepId: (group.items.find((item) => item.keep) || group.items[0]).id, wasted: group.items.filter((item) => !item.keep).reduce((sum, item) => sum + Number(item.size || 0), 0) }));
      await writeDuplicates({ ...data, groups, wasted: groups.reduce((sum, group) => sum + group.wasted, 0), updatedAt: new Date().toISOString() });
    }
    scheduleCategoriesPrune();
  }
  job.status = 'completed';
  job.removed = removed.length;
  job.failed = failed;
  job.message = `已清理 ${removed.length} 个文件${failed.length ? `，${failed.length} 个失败` : ''}`;
  job.finishedAt = new Date().toISOString();
  apiLog(`  duplicates: delete source=${sourceId} removed=${removed.length} failed=${failed.length}\n`);
  // 只保留最近 20 条清理任务，避免长期运行后堆积
  if (dupeDeleteJobs.size > 20) {
    for (const [key, value] of dupeDeleteJobs) { if (dupeDeleteJobs.size <= 20) break; if (key !== job.id && value.status !== 'running') dupeDeleteJobs.delete(key); }
  }
}

function streamFile(req, res, file, type) {
  const stat = fsSync.statSync(file);
  // 图片/视频按“体积+修改时间”生成 ETag，让浏览器复用已下载的缩略图，避免重复解码与传输。
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const cacheControl = 'public, max-age=86400';
  const range = req.headers.range;
  if (!range) {
    // 只有整文件请求才用 304；带 Range 的视频请求必须返回 206。
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': cacheControl }); return res.end(); }
    res.writeHead(200, { 'content-type': type, 'content-length': stat.size, 'accept-ranges': 'bytes', etag, 'cache-control': cacheControl });
    return fsSync.createReadStream(file).pipe(res);
  }
  const match = /bytes=(\d*)-(\d*)/.exec(range);
  if (!match) { res.writeHead(416); return res.end(); }
  const start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2] || 1));
  const end = match[2] ? Number(match[2]) : stat.size - 1;
  if (start >= stat.size || end < start) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); return res.end(); }
  res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'accept-ranges': 'bytes', etag, 'cache-control': cacheControl });
  return fsSync.createReadStream(file, { start, end }).pipe(res);
}

function jobSnapshot(job) {
  return {
    id: job.id,
    status: job.status,
    sourceId: job.sourceId,
    total: job.total,
    processed: job.processed,
    completed: job.processed,
    reused: Number(job.reused || 0),
    current: job.current || '',
    faces: job.faces,
    errors: job.errors,
    filterStats: job.filterStats || emptyFilterStats(),
    message: job.message,
    // 任务轮询每 700ms 一次，people 只给前端展示用的精简字段，避免每次轮询回传 4MB 以上的人脸数据。
    people: (job.people || []).map(slimPersonRecord),
    preview: job.preview || null,
    result: job.result || null,
    error: job.error || null,
    kind: job.kind || null,
    incremental: Boolean(job.incremental),
    summary: job.summary || null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    queued: job.status === 'queued',
    queuePosition: job.status === 'queued' ? queuePosition(job) : 0,
  };
}

// 人脸检测只管“像不像脸”，雕像、蜡像、面具、画作里的脸同样会被检出来。
// 这里再过一遍 CLIP 的真人判定，把非真人脸从候选里剔除；判定不可用时按“保留”处理。
async function applyHumanGate(asset, result) {
  if (!result || result.state !== 'ok' || !Array.isArray(result.faces) || !result.faces.length) return result;
  const verdicts = await inference.checkHumanFaces(asset.path, result.faces.map((face) => face.box));
  if (!verdicts || verdicts.length !== result.faces.length) return result;
  const kept = result.faces.filter((face, index) => !verdicts[index] || verdicts[index].human !== false);
  const dropped = result.faces.length - kept.length;
  if (!dropped) return result;
  const stats = result.filterStats || {};
  result.faces = kept;
  result.filterStats = {
    ...stats,
    filteredNonHuman: Number(stats.filteredNonHuman || 0) + dropped,
    filtered: Number(stats.filtered || 0) + dropped,
    accepted: Math.max(0, Number(stats.accepted || 0) - dropped),
  };
  return result;
}


function personBelongsToSource(person, sourceId, assets) {
  if (person.sourceId === sourceId || (person.sourceIds || []).includes(sourceId)) return true;
  // 兼容媒体整理后跨文件源的人物，以及早期未记录 sourceId 的人物。
  const assetIds = new Set(assets.filter((asset) => asset.sourceId === sourceId).map((asset) => asset.id));
  return (person.assetIds || []).some((assetId) => assetIds.has(assetId));
}

function faceKey(face) {
  return `${face.assetId}|${face.frameIndex ?? 0}|${(face.box || []).map((value) => Math.round(value)).join(',')}`;
}

// 忽略规则同时保存人脸位置键和分组中心向量。位置键能稳定覆盖同一批媒体的重复识别，
// 中心向量则让新增媒体中同一个人也不会重新进入人物候选；没有向量的旧数据仍可按位置键工作。
function ignoredFaceMatch(face, ignoredPeople) {
  const key = faceKey(face);
  for (const ignored of ignoredPeople || []) {
    if (Array.isArray(ignored.faceKeys) && ignored.faceKeys.includes(key)) return true;
    if (Array.isArray(ignored.centroid) && ignored.centroid.length === face.embedding?.length) {
      if (cosine(face.embedding, ignored.centroid) >= 0.68) return true;
    }
  }
  return false;
}

function ignoredPeopleForSource(db, sourceId) {
  return (db.ignoredPeople || []).filter((person) => !person.sourceId || person.sourceId === sourceId);
}

// 判断某个当前分组是否就是以前被忽略的那一组。
// 只按 id 匹配是错的：重新识别会按顺序重排 person-1..N，旧忽略记录里的 id 会指到另一个完全无关的人，
// 表现就是"多张的角色被隐藏了"。所以这里改成按人脸位置键的重合度判断，两边都过半才算同一组。
// 没有 faceKeys 的旧记录不做猜测，让它显示出来，用户再忽略一次即可。
function ignoredPersonMatch(person, ignoredPeople) {
  const keys = new Set((person?.hits || []).map(faceKey));
  if (!keys.size) return false;
  for (const ignored of ignoredPeople || []) {
    if (ignored.sourceId && person.sourceId && ignored.sourceId !== person.sourceId) continue;
    const ignoredKeys = Array.isArray(ignored.faceKeys) ? ignored.faceKeys : [];
    if (!ignoredKeys.length) continue;
    let overlap = 0;
    for (const key of ignoredKeys) if (keys.has(key)) overlap += 1;
    if (!overlap) continue;
    if (overlap / ignoredKeys.length >= 0.6 && overlap / keys.size >= 0.6) return true;
  }
  return false;
}

// 单张照片被判定为误识别时，只摘出这张脸；这里保存它的位置键，供后续识别直接跳过。
function excludedFaceKeySet(db) {
  return new Set((db.excludedFaces || []).map((item) => item?.faceKey).filter(Boolean));
}

// 把指定素材从该人物分组中排除（按素材 / 按文件夹最终都走这里）。
// 被移出的人脸位置记入 excludedFaces；整组都被排除时撤掉空分组。
function excludePersonAssets(db, person, targetIds) {
  const target = new Set([...targetIds].map(String));
  const dropped = (person.hits || []).filter((hit) => target.has(String(hit.assetId)));
  if (!dropped.length) return { dropped: 0, removedAssets: [], removedPerson: false, person };
  const hits = (person.hits || []).filter((hit) => !target.has(String(hit.assetId)));
  const assetIds = (person.assetIds || []).filter((assetId) => !target.has(String(assetId)));
  const now = new Date().toISOString();
  const known = excludedFaceKeySet(db);
  const added = [];
  for (const hit of dropped) {
    const key = faceKey(hit);
    if (known.has(key)) continue;
    known.add(key);
    added.push({ sourceId: person.sourceId, personId: person.id, assetId: hit.assetId, frameIndex: hit.frameIndex ?? 0, box: hit.box || [], faceKey: key, excludedAt: now });
  }
  db.excludedFaces = [...(db.excludedFaces || []), ...added];
  const removedAssets = [...new Set(dropped.map((hit) => String(hit.assetId)))];
  if (!hits.length && !assetIds.length) {
    db.people = (db.people || []).filter((item) => item.id !== person.id);
    return { dropped: dropped.length, removedAssets, removedPerson: true, person };
  }
  const first = hits[0];
  const lostRepresentative = target.has(String(person.representativeAssetId));
  person.hits = hits;
  person.assetIds = assetIds;
  person.faceCount = hits.length;
  person.folders = [...new Set(hits.map((hit) => hit.folder).filter(Boolean))];
  person.reps = (person.reps || []).filter((rep) => !target.has(String(rep.assetId)));
  if (lostRepresentative) {
    person.representativeAssetId = first?.assetId;
    person.representativePath = first?.path;
    person.representativeBox = first?.box;
    person.representativeFrameIndex = first?.frameIndex;
  }
  db.people = (db.people || []).map((item) => (item.id === person.id ? person : item));
  return { dropped: dropped.length, removedAssets, removedPerson: false, person };
}

// ---- 按文件夹名自动命名人物 ----
// 规则：一个人物的素材如果集中在某个目录下，就用这个目录名当分组名。
// 从最贴近素材的一级目录往上找，占比达标就继续往上，直到不达标为止，取最上层达标的目录。
// 同时对「该目录里这个人物的占比」也设一条底线，否则「0归档」「0未分类」这种大杂烩目录
// 会把所有人物都命名成同一个名字。目录名本身不做语义过滤，长什么样就用什么样。
const AUTO_NAME_MIN_SHARE = Number(process.env.SGY_AUTO_NAME_SHARE || 0.7);
// 目录纯度按「该目录里有脸的素材」算，不按全部素材算：博主目录里大量视频是空镜、
// 背面、多人远景，人根本没入镜，用全部素材当分母会把正常的人名目录压到 0.5 以下。
const AUTO_NAME_MIN_PURITY = Number(process.env.SGY_AUTO_NAME_PURITY || 0.7);
const AUTO_NAME_MIN_FACES = Number(process.env.SGY_AUTO_NAME_FACES || 8);

// ---- 目录锚点归并（紧护栏）----
// 聚类完成后，把落在同一角色目录、但被拆成小壳的散组锚定并入该角色主组。
// 只做兜底归并，不替代人脸聚类；人工已命名/手动合并过的组只当锚点，不被并入别人。
// 护栏：锚点主组素材数下限、散组全脸与锚点全脸最近邻均值下限、散组自身目录纯度下限。
const FOLDER_ANCHOR_ENABLED = process.env.SGY_FOLDER_ANCHOR !== '0';
const ANCHOR_MIN_SIZE = Number(process.env.SGY_ANCHOR_MIN_SIZE || 5);
const ANCHOR_NN_MIN = Number(process.env.SGY_ANCHOR_NN_MIN || 0.35);
const ANCHOR_PURITY = Number(process.env.SGY_ANCHOR_PURITY || 0.6);
const DEFAULT_NAME_RE = /^待确认人物\s*\d*$/;

// 受保护锚点：仅人工改名（manual）或已人工合并（mergedIds 非空）。
// 按文件夹自动命名（nameSource=folder）的组不保护，允许同角色大组互并。
function isNamedAnchorPerson(person) {
  if (!person) return false;
  const manual = person.nameSource === 'manual';
  const merged = Array.isArray(person.mergedIds) && person.mergedIds.length > 0;
  return Boolean(manual || merged);
}

// 散组代表脸到锚点代表脸的最近邻余弦均值；两侧缺代表脸时回退质心余弦。
function anchorRepsMean(stray, anchor) {
  const strayReps = (stray.reps || []).filter((f) => Array.isArray(f?.embedding)).map((f) => f.embedding);
  const anchorReps = (anchor.reps || []).filter((f) => Array.isArray(f?.embedding)).map((f) => f.embedding);
  if (strayReps.length && anchorReps.length) {
    const vals = strayReps.map((v) => Math.max(...anchorReps.map((w) => cosine(v, w))));
    return vals.reduce((sum, v) => sum + v, 0) / vals.length;
  }
  return cosine(stray.centroid || [], anchor.centroid || []);
}

// 从 hits 按位置键取回全脸向量；键未命中时回退该素材下全部脸向量。
function collectGroupVectors(person, vectorIndex) {
  const vecs = [];
  if (!vectorIndex) return vecs;
  const { byKey, byAsset } = vectorIndex;
  for (const hit of person.hits || []) {
    if (!hit.assetId) continue;
    const key = faceKey(hit);
    if (byKey?.has(key)) { vecs.push(byKey.get(key)); continue; }
    const assetVecs = byAsset?.get(hit.assetId);
    if (assetVecs) vecs.push(...assetVecs);
  }
  return vecs;
}

// 全脸最近邻均值：散组每张脸到锚点全脸池的 top1 余弦取均值；缺全脸时回退 reps/质心口径。
function anchorNeighborMean(stray, anchor, strayVecs, anchorVecs) {
  if (strayVecs.length && anchorVecs.length) {
    const vals = strayVecs.map((v) => Math.max(...anchorVecs.map((w) => cosine(v, w))));
    return vals.reduce((sum, v) => sum + v, 0) / vals.length;
  }
  return anchorRepsMean(stray, anchor);
}

// 按文件夹角色名把达标散组锚定并入主组。原地修改 people（并入 + 移除散组），返回并入记录。
// vectorIndex: { byKey: Map<faceKey, embedding>, byAsset: Map<assetId, embedding[]> }，本轮人脸向量索引。
function anchorStrayPeople(people, assets, sourceId, vectorIndex) {
  if (!FOLDER_ANCHOR_ENABLED || !Array.isArray(people) || !people.length) return { merged: [], absorbedIds: [] };
  const assetMap = new Map((assets || []).filter((a) => a.sourceId === sourceId).map((a) => [a.id, a]));

  const decorated = people.map((person) => {
    const roleCount = new Map();
    const seen = new Set();
    let total = 0;
    for (const hit of person.hits || []) {
      const assetId = hit.assetId;
      if (!assetId || seen.has(assetId)) continue;
      seen.add(assetId);
      const folder = hit.folder || assetMap.get(assetId)?.folder || '';
      const role = roleOf(folder);
      total += 1;
      if (role) roleCount.set(role, (roleCount.get(role) || 0) + 1);
    }
    let mainRole = null, mainRoleN = 0;
    for (const [role, n] of roleCount) if (n > mainRoleN) { mainRole = role; mainRoleN = n; }
    const purity = total ? mainRoleN / total : 0;
    return { person, id: person.id, name: person.name, total, mainRole, purity, anchor: isNamedAnchorPerson(person), vecs: collectGroupVectors(person, vectorIndex) };
  });

  const plan = planFolderAnchors(decorated, {
    minSize: ANCHOR_MIN_SIZE,
    nnMin: ANCHOR_NN_MIN,
    purityMin: ANCHOR_PURITY,
    score: (stray, anchor) => anchorNeighborMean(stray.person, anchor.person, stray.vecs, anchor.vecs),
  });

  const anchorByStray = new Map(plan.merged.map((item) => [item.strayId, item.anchorId]));
  const anchorPersonById = new Map(decorated.map((d) => [d.person.id, d.person]));
  for (const item of plan.merged) {
    const target = anchorPersonById.get(item.anchorId);
    const stray = anchorPersonById.get(item.strayId);
    if (target && stray) absorbPerson(target, stray);
  }

  return { merged: plan.merged, absorbedIds: plan.absorbedIds };
}

function folderSegments(folder) {
  return String(folder || '')
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..');
}
// 只处理路径合法性（Windows 不允许的字符、结尾的点和空格），不判断像不像人名。
function folderDisplayName(segment) {
  return String(segment || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
    .slice(0, 60)
    .trim();
}
// 只统计「识别出过脸」的素材，作为目录纯度的分母：博主目录里大量空镜、背面、远景没有人脸，
// 用全部素材当分母会把正常的人名目录压到 0.5 以下，导致明明按人物分好的目录不给命名。
function folderFaceTotals(assets, faceAssetIds) {
  const totals = new Map();
  for (const asset of assets) {
    if (!faceAssetIds.has(asset.id)) continue;
    const segments = folderSegments(asset.folder);
    for (let i = 0; i < segments.length; i += 1) {
      const key = segments.slice(0, i + 1).join('\\');
      totals.set(key, (totals.get(key) || 0) + 1);
    }
  }
  return totals;
}
function sourceFaceAssets(db, sourceId, sourceAssets) {
  const ids = new Set();
  for (const person of db.people || []) {
    for (const hit of person?.hits || []) if (hit?.assetId) ids.add(hit.assetId);
  }
  for (const item of db.excludedFaces || []) if (item?.assetId) ids.add(item.assetId);
  const inSource = new Set(sourceAssets.map((asset) => asset.id));
  return new Set([...ids].filter((id) => inSource.has(id)));
}
function autoNameCandidate(person, folderOf, faceTotals) {
  const hits = person.hits || [];
  if (hits.length < AUTO_NAME_MIN_FACES) return null;
  const assets = new Map();
  for (const hit of hits) {
    // 只算当前文件源里的素材：同一个人可能同时在别的库里出现，
    // 把别的库的命中算进分母会把本库的目录占比稀释到 0.7 以下，白白不命名。
    if (!hit.assetId || !folderOf.has(hit.assetId) || assets.has(hit.assetId)) continue;
    assets.set(hit.assetId, hit.folder || folderOf.get(hit.assetId) || '');
  }
  const total = assets.size;
  if (!total) return null;
  const perFolder = new Map();
  for (const folder of assets.values()) {
    const segments = folderSegments(folder);
    for (let i = 0; i < segments.length; i += 1) {
      const key = segments.slice(0, i + 1).join('\\');
      perFolder.set(key, (perFolder.get(key) || 0) + 1);
    }
  }
  let best = null;
  for (const [path, count] of perFolder) {
    const share = count / total;
    if (share < AUTO_NAME_MIN_SHARE) continue;
    const folderTotal = faceTotals.get(path) || 0;
    const purity = folderTotal ? count / folderTotal : 0;
    if (purity < AUTO_NAME_MIN_PURITY) continue;
    const name = folderDisplayName(path.split('\\').pop());
    if (!name) continue;
    const depth = path.split('\\').length;
    // 越靠上层越好（层数少），同层再比覆盖率
    if (!best || depth < best.depth || (depth === best.depth && share > best.share)) {
      best = { name, path, share, purity, depth, assets: count, folders: 1 };
    }
  }
  return best;
}
// 同一来源里一个名字只给覆盖率最高的那一组，避免两组撞名。
function planAutoNames(people, folderOf, faceTotals) {
  const picks = [];
  const claims = new Map();
  // 已经有同名分组的就不再起同名，避免出现两个「黄可」；
  // 但如果那个同名分组本身就集中在这个目录里（同一目录 = 同一个人被拆成了两组），
  // 就直接并进去，而不是留一个没名字的重复分组。
  const owners = new Map();
  for (const person of people) {
    if (!person || !person.name || person.nameSource === 'folder') continue;
    if (/^待确认人物\s*\d+$/.test(String(person.name))) continue;
    owners.set(String(person.name).trim(), person);
  }
  const taken = new Set(owners.keys());
  for (const person of people) {
    if (!person) continue;
    const currentName = String(person.name || '');
    const isDefault = !currentName || /^待确认人物\s*\d+$/.test(currentName);
    // 人工命名的一律不动；自动命名的可以按最新文件夹重新算
    if (!isDefault && person.nameSource !== 'folder') continue;
    const pick = autoNameCandidate(person, folderOf, faceTotals);
    if (!pick) continue;
    if (taken.has(pick.name)) {
      const owner = owners.get(pick.name);
      if (!owner || owner === person) continue;
      if (personFolderShare(owner, pick.path, folderOf) < 0.6) continue;
      picks.push({ person, pick: { ...pick, mergeInto: owner.id } });
      continue;
    }
    picks.push({ person, pick });
    const holder = claims.get(pick.name);
    if (!holder || pick.share > holder.pick.share) claims.set(pick.name, { person, pick });
  }
  return picks.filter(({ person, pick }) => pick.mergeInto || claims.get(pick.name).person === person);
}
// 这个人物自己的素材有多大比例落在指定目录链里。
function personFolderShare(person, path, folderOf) {
  const prefix = `${path}\\`.toLowerCase();
  const target = path.toLowerCase();
  const seen = new Set();
  let inside = 0;
  let total = 0;
  for (const hit of person.hits || []) {
    const id = hit.assetId;
    if (!id || !folderOf.has(id) || seen.has(id)) continue;
    seen.add(id);
    total += 1;
    const folder = String(hit.folder || folderOf.get(id) || '').toLowerCase();
    if (folder === target || folder.startsWith(prefix)) inside += 1;
  }
  return total ? inside / total : 0;
}
// 把 other 的人脸、素材、质心并进 target（同一人的两组被拆分时用）。
function absorbPerson(target, other) {
  const all = [target, other];
  target.assetIds = [...new Set(all.flatMap((item) => item.assetIds || []))];
  target.folders = [...new Set(all.flatMap((item) => item.folders || []))];
  target.hits = (target.hits || []).concat(other.hits || []);
  target.faceCount = Number(target.faceCount || 0) + Number(other.faceCount || other.hits?.length || 0);
  target.mergedIds = [...new Set([...(target.mergedIds || []), other.id, ...(other.mergedIds || [])])];
  if (Array.isArray(target.centroid) && Array.isArray(other.centroid) && target.centroid.length === other.centroid.length) {
    const a = Math.max(1, Number(target.faceCount || 1) - Number(other.faceCount || other.hits?.length || 0));
    const b = Math.max(1, Number(other.faceCount || other.hits?.length || 1));
    target.centroid = target.centroid.map((value, i) => (value * a + other.centroid[i] * b) / (a + b));
  }
  target.reps = pickRepresentatives([...(target.reps || []), ...(other.reps || [])], 8);
  return target;
}
function autoNamePeople(people, db, sourceId) {
  const sourceAssets = (db.assets || []).filter((asset) => asset.sourceId === sourceId);
  const folderOf = new Map(sourceAssets.map((asset) => [asset.id, asset.folder]));
  const faceTotals = folderFaceTotals(sourceAssets, sourceFaceAssets(db, sourceId, sourceAssets));
  const named = [];
  for (const { person, pick } of planAutoNames(people, folderOf, faceTotals)) {
    if (pick.mergeInto) {
      const owner = (db.people || []).find((item) => item.id === pick.mergeInto);
      if (!owner || owner.id === person.id) continue;
      absorbPerson(owner, person);
      db.people = (db.people || []).filter((item) => item.id !== person.id);
      db.organizationFolders = (db.organizationFolders || [])
        .filter((binding) => binding.personId !== person.id);
      named.push({ personId: owner.id, mergedId: person.id, name: owner.name, share: Math.round(pick.share * 100), folder: pick.path, faces: (owner.hits || []).length, merged: true });
      continue;
    }
    person.name = pick.name;
    person.nameSource = 'folder';
    person.nameShare = Math.round(pick.share * 100);
    person.nameFolder = pick.path;
    named.push({ personId: person.id, name: pick.name, share: person.nameShare, folder: pick.path, faces: (person.hits || []).length });
  }
  return named;
}
function previewAutoNames(people, db, sourceId) {
  const sourceAssets = (db.assets || []).filter((asset) => asset.sourceId === sourceId);
  const folderOf = new Map(sourceAssets.map((asset) => [asset.id, asset.folder]));
  const faceTotals = folderFaceTotals(sourceAssets, sourceFaceAssets(db, sourceId, sourceAssets));
  return planAutoNames(people, folderOf, faceTotals).map(({ person, pick }) => ({
    personId: person.id, currentName: person.name, name: pick.name, share: Math.round(pick.share * 100), faces: (person.hits || []).length, folders: pick.folders, folder: pick.path, mergeInto: pick.mergeInto || null,
  }));
}

function retainPersonNames(people, previous) {
  const named = previous.filter((person) => person.name && !/^待确认人物\s*\d+$/.test(person.name));
  const used = new Set();
  for (const person of people) {
    const currentKeys = new Set((person.hits || []).map(faceKey));
    let best = null; let bestScore = 0;
    for (const old of named) {
      if (used.has(old)) continue;
      const representative = faceKey({ assetId: old.representativeAssetId, frameIndex: old.representativeFrameIndex, box: old.representativeBox });
      const score = (currentKeys.has(representative) ? 1 : 0) + (old.hits || []).filter((hit) => currentKeys.has(faceKey(hit))).length;
      if (score > bestScore) { best = old; bestScore = score; }
    }
    // 用同一张图的具体人脸区域匹配，避免多人合影中的名称互相覆盖。
    if (best) {
      person.name = best.name;
      // 人工改名/合并标记一并回带，否则重建后会被重置成 none，导致人工锚点在下次重跑被当成普通组拆散。
      if (best.nameSource) person.nameSource = best.nameSource; else delete person.nameSource;
      person.mergedIds = Array.isArray(best.mergedIds) && best.mergedIds.length ? [...best.mergedIds] : [];
      if (best.nameShare != null) person.nameShare = best.nameShare; else delete person.nameShare;
      if (best.nameFolder) person.nameFolder = best.nameFolder; else delete person.nameFolder;
      used.add(best);
    }
  }
}

function recognitionSummary(job, db = null) {
  // peopleCount 必须是「这个文件源」的人物数：只处理部分素材的任务，
  // 直接拿 job.people.length 会把全库人物数当成这个源的，界面上就会出现几千个候选分组。
  const scoped = db && job.sourceId ? (db.people || []).filter((person) => personBelongsToSource(person, job.sourceId, db.assets)).length : null;
  return { faces: job.faces, total: job.total, processed: job.processed, filterStats: { ...job.filterStats }, peopleCount: scoped ?? job.people?.length ?? 0, finishedAt: job.finishedAt, status: job.status };
}

async function openWithSystem(target) {
  // Windows 对目录不能直接把路径作为进程名启动，目录统一交给 Explorer，文件则交给系统默认关联程序。
  const command = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference="Stop"; try { $p=[Environment]::GetEnvironmentVariable("OPEN_FILE_PATH"); if(-not (Test-Path -LiteralPath $p)){throw "文件或文件夹不存在"}; $info=New-Object System.Diagnostics.ProcessStartInfo; if((Get-Item -LiteralPath $p).PSIsContainer){$info.FileName="explorer.exe"; $info.Arguments="`"$p`""}else{$info.FileName=$p}; $info.UseShellExecute=$true; [System.Diagnostics.Process]::Start($info) | Out-Null; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }';
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, OPEN_FILE_PATH: target }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText += chunk.toString('utf8'); });
    child.on('error', reject);
    // 只等待系统接收启动请求，不等待图片查看器或播放器退出。
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(errorText.trim() || `系统打开失败，退出码 ${code}`)));
  });
}

async function revealWithSystem(target) {
  // 交给资源管理器定位并选中目标，然后把该窗口提到前台（否则窗口可能只在任务栏出现）。
  const command = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference="Stop"; try { $p=[Environment]::GetEnvironmentVariable("OPEN_FILE_PATH"); if(-not (Test-Path -LiteralPath $p)){throw "文件或文件夹不存在"}; $parent=[System.IO.Path]::GetDirectoryName($p); if(-not $parent){$parent=$p}; $info=New-Object System.Diagnostics.ProcessStartInfo; $info.FileName="explorer.exe"; $info.Arguments="/select,`"$p`""; $info.UseShellExecute=$true; [System.Diagnostics.Process]::Start($info) | Out-Null; Start-Sleep -Milliseconds 800; try { Add-Type -Namespace Win32Native -Name Foreground -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);\' -ErrorAction SilentlyContinue; $shell=New-Object -ComObject Shell.Application; $win=$shell.Windows() | Where-Object { try { $_.Document.Folder.Self.Path -eq $parent } catch { $false } } | Select-Object -Last 1; if($win){ $h=[IntPtr]$win.HWND; [Win32Native.Foreground]::ShowWindow($h,9) | Out-Null; [Win32Native.Foreground]::BringWindowToTop($h) | Out-Null; [Win32Native.Foreground]::SwitchToThisWindow($h,$true); [Win32Native.Foreground]::SetForegroundWindow($h) | Out-Null } } catch { }; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }';
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, OPEN_FILE_PATH: target }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errorText = '';
    child.stderr.on('data', (chunk) => { errorText += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(errorText.trim() || `资源管理器定位失败，退出码 ${code}`)));
  });
}

// ---------- 识别断点续跑 ----------
// 以前分析结果只存在内存里，进程一退（关窗口、崩溃、重启）整段识别就白跑。
// 这里把每张素材的人脸结果按文件源追加到 data/recognition/<sourceId>.jsonl：
// 下次再识别时，指纹与文件修改时间都一致的条目直接复用，只补真正没算过的文件。
const recognitionLedgerDir = path.join(DATA, 'recognition');
// appendFile 不会自动建目录，缺目录时整轮台账都会静默写失败，这里启动即建好。
try { fsSync.mkdirSync(recognitionLedgerDir, { recursive: true }); } catch (error) { apiLog(`  recognition-ledger: 建目录失败 ${error.message}\n`); }
function ledgerFileOf(sourceId) { return path.join(recognitionLedgerDir, `${sourceId}.jsonl`); }
function tidyFaces(result) {
  return (result.faces || []).map((face) => ({
    ...face,
    box: (face.box || []).map((value) => Math.round(Number(value) * 10) / 10),
    // 向量只保留 5 位小数：聚类是余弦相似度，这点误差不影响分组，文件能小一半。
    embedding: Array.isArray(face.embedding) ? face.embedding.map((value) => Math.round(Number(value) * 1e5) / 1e5) : face.embedding,
  }));
}
async function loadRecognitionLedger(sourceId, signature) {
  const map = new Map();
  let text;
  try { text = await fs.readFile(ledgerFileOf(sourceId), 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || !row.id || row.sig !== signature) continue;
    map.set(row.id, row);
  }
  return map;
}
// 候选筛选用：读台账里曾经检出过人脸的素材 id（不校验模型指纹，只看 faces 是否非空）。
async function loadLedgerFacedAssetIds(sourceId) {
  const ids = new Set();
  let text;
  try { text = await fs.readFile(ledgerFileOf(sourceId), 'utf8'); } catch { return ids; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && row.id && Array.isArray(row.faces) && row.faces.length) ids.add(row.id);
  }
  return ids;
}
function createLedgerWriter(sourceId) {
  let chain = Promise.resolve();
  let buffer = [];
  const flush = () => {
    if (!buffer.length) return chain;
    const payload = `${buffer.join('\n')}\n`;
    buffer = [];
    chain = chain.then(() => fs.mkdir(recognitionLedgerDir, { recursive: true }))
      .then(() => fs.appendFile(ledgerFileOf(sourceId), payload, 'utf8'))
      .catch((error) => apiLog(`  recognition-ledger: 写入失败 ${error.message}\n`));
    return chain;
  };
  return {
    async push(row) {
      buffer.push(JSON.stringify(row));
      if (buffer.length >= 20) await flush();
    },
    flush,
    // 识别结束后只保留当前文件源仍在册的素材，避免台账随改名/删除无限膨胀。
    async prune(keepIds) {
      await chain.catch(() => {});
      try {
        const text = await fs.readFile(ledgerFileOf(sourceId), 'utf8');
        const kept = new Map();
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (keepIds.has(row.id)) kept.set(row.id, line);
        }
        await fs.mkdir(recognitionLedgerDir, { recursive: true });
        const temp = `${ledgerFileOf(sourceId)}.tmp`;
        await fs.writeFile(temp, kept.size ? `${[...kept.values()].join('\n')}\n` : '', 'utf8');
        await fs.rename(temp, ledgerFileOf(sourceId));
      } catch (error) { apiLog(`  recognition-ledger: 整理失败 ${error.message}\n`); }
    },
  };
}

// 聚类口径：视频占多数的文件源（如短视频库）走严格模式；照片源在原门槛上小幅收紧，
// 并补二次合并的多数代表脸校验，避免两张相似脸并组后滚成跨文件夹的混合大组。
function clusterOptionsFor(faces) {
  const total = faces.length || 1;
  const videoFaces = faces.filter((face) => face.assetType === 'video').length;
  const videoHeavy = videoFaces / total >= 0.5;
  if (!videoHeavy) {
    return {
      threshold: Number(process.env.FACE_CLUSTER_THRESHOLD || 0.52),
      mergeThreshold: Number(process.env.FACE_CLUSTER_MERGE || 0.52),
      folderBonus: Number(process.env.FACE_CLUSTER_FOLDER_BONUS || 0),
      collapseByAsset: true,
      collapseThreshold: Number(process.env.FACE_CLUSTER_COLLAPSE || 0.45),
      collapseTopFaces: 3,
      mergeMinFaces: 1,
      mergeQuorum: Number(process.env.FACE_CLUSTER_MERGE_QUORUM || 0.3),
      // 混在照片源里的视频单元同样需要厚组多单元认可，避免跨视频路人串成大组；图片单元不受此限。
      videoSupport: Number(process.env.FACE_CLUSTER_VIDEO_SUPPORT || 2),
      highCentroidGate: Number(process.env.FACE_CLUSTER_HIGH_CENTROID || 0.95),
      // 共享素材互斥默认关闭：同人目录写真拼图（一图多脸）被拆成两组时不再被一刀切；
      // 合并仍受 pairScore/quorum/质心多重把关。设 FACE_CLUSTER_BLOCK_SAME_ASSET=1 可回退到互斥。
      blockSameAsset: process.env.FACE_CLUSTER_BLOCK_SAME_ASSET === '1',
    };
  }
  // 短视频源实测：原口径 61% 的分组里混着相似度 <0.35 的陌生人。收紧到 0.55/0.60，
  // 并要求视频单元"两个以上共同认可"才能并入厚组、二次合并时多数代表脸都对得上。
  return {
    threshold: Number(process.env.FACE_VIDEO_CLUSTER_THRESHOLD || 0.55),
    mergeThreshold: Number(process.env.FACE_VIDEO_CLUSTER_MERGE || 0.6),
    folderBonus: 0,
    collapseByAsset: true,
    collapseThreshold: Number(process.env.FACE_CLUSTER_COLLAPSE || 0.45),
    collapseTopFaces: 3,
    mergeMinFaces: 1,
    videoSupport: 2,
    mergeQuorum: 0.5,
    blockSameAsset: process.env.FACE_CLUSTER_BLOCK_SAME_ASSET === '1',
  };
}

// 一个视频只能属于一个人物分组。
// 以前 16 帧里有切镜头/误检脸时，同一个人会被拆成两簇分别并进不同人物，
// 实测 36% 的视频挂在 ≥2 个分组下（最严重一个进 7 组）。
// 这里按"该视频在这个人物里命中的人脸数"选唯一的归属，其余人物里把该视频剔掉；
// 剔完没有人脸的人物直接丢弃。
function dedupeVideoOwners(people, assets) {
  const typeById = new Map((assets || []).map((asset) => [asset.id, asset.type]));
  const owners = new Map();
  for (const person of people) {
    for (const assetId of person.assetIds || []) {
      if (typeById.get(assetId) !== 'video') continue;
      if (!owners.has(assetId)) owners.set(assetId, []);
      const hits = (person.hits || []).filter((hit) => hit.assetId === assetId).length;
      owners.get(assetId).push({ person, hits });
    }
  }
  const removed = new Set();
  for (const [assetId, list] of owners) {
    if (list.length < 2) continue;
    const winner = [...list].sort((a, b) => b.hits - a.hits || (b.person.faceCount || 0) - (a.person.faceCount || 0))[0];
    for (const entry of list) {
      if (entry.person === winner.person) continue;
      entry.person.assetIds = (entry.person.assetIds || []).filter((id) => id !== assetId);
      entry.person.hits = (entry.person.hits || []).filter((hit) => hit.assetId !== assetId);
      entry.person.faceCount = entry.person.hits.length;
      entry.person.reps = (entry.person.reps || []).filter((rep) => String(rep.assetId) !== String(assetId));
      if (entry.person.representativeAssetId === assetId) {
        const next = entry.person.hits[0];
        entry.person.representativeAssetId = next?.assetId;
        entry.person.representativePath = next?.path;
        entry.person.representativeBox = next?.box;
        entry.person.representativeFrameIndex = next?.frameIndex;
      }
      if (!entry.person.hits.length) removed.add(entry.person);
    }
  }
  if (!removed.size) return people;
  return people.filter((person) => !removed.has(person));
}

async function runRecognitionJob(job, candidates, includeFolders, options = {}) {
  job.status = 'running';
  const facesByIndex = new Map();
  // 断点续跑：命中台账的素材跳过推理，直接把上次的结果拿回来。
  const ledgerSignature = inference.ledgerSignature();
  const ledger = await loadRecognitionLedger(job.sourceId, ledgerSignature);
  const ledgerWriter = createLedgerWriter(job.sourceId);
  job.reused = 0;
  // 台账只记真正处理过的文件。以前把整批候选都记成「已扫」，中途取消或关窗口后，
  // 没处理完的那部分下一轮会被当成已扫描直接跳过，几轮下来就会出现「跑过好几轮，库却没覆盖」。
  const processedIds = new Set();
  const errors = [];
  const limit = Math.max(1, inference.workerCount || 4);
  let cursor = 0;
  // 实时结果：跑到一定数量就先用已收集的人脸聚一次，把「人物分组」按最终结构放进 liveRecognition，
  // 前端人物视图直接把它当 people 渲染，随进度不断被新快照替换（分组会分分合合，完成后以落库结果为准）。
  // 只放内存，不写索引。
  const PREVIEW_EVERY = Number(process.env.SGY_PREVIEW_EVERY || 120);
  const PREVIEW_GAP_MS = Number(process.env.SGY_PREVIEW_GAP_MS || 6000);
  const PREVIEW_MAX_FACES = Number(process.env.SGY_PREVIEW_MAX_FACES || 4000);
  const PREVIEW_MAX_PEOPLE = Number(process.env.SGY_PREVIEW_MAX_PEOPLE || 300);
  let previewAt = 0;
  let previewDb = null;
  liveRecognition.delete(job.sourceId);
  const refreshPreview = async () => {
    if (job.cancelled) return;
    const now = Date.now();
    if (now - previewAt < PREVIEW_GAP_MS) return;
    previewAt = now;
    const pool = [];
    for (let index = 0; index < candidates.length && pool.length < PREVIEW_MAX_FACES; index++) {
      const entry = facesByIndex.get(index);
      if (!entry) continue;
      const asset = candidates[index];
      for (const face of entry.faces) {
        if (pool.length >= PREVIEW_MAX_FACES) break;
        pool.push({ ...face, assetId: asset.id, assetType: asset.type, path: asset.path, folder: asset.folder });
      }
    }
    if (pool.length < 6) return;
    if (!previewDb) { try { previewDb = await loadDb(); } catch { previewDb = null; } }
    // 与最终口径一致：先把被排除/被忽略的人脸剔掉再聚类。
    let usable = pool;
    if (previewDb) {
      const ignored = ignoredPeopleForSource(previewDb, job.sourceId);
      const excludedKeys = excludedFaceKeySet(previewDb);
      usable = pool.filter((face) => !excludedKeys.has(faceKey(face)) && !ignoredFaceMatch(face, ignored));
    }
    if (usable.length < 6) return;
    let groups = [];
    try {
      groups = clusterFaces(usable, clusterOptionsFor(usable));
    } catch { return; }
    const composeMode = options.mode === 'full' ? 'full' : 'incremental';
    const previous = previewDb ? previewDb.people.filter((person) => personBelongsToSource(person, job.sourceId, previewDb.assets)) : [];
    let composed;
    try { composed = composePeopleFromGroups(groups, { mode: composeMode, previous, sourceId: job.sourceId, includeFolders }); } catch { return; }
    const ordered = [...composed.people].sort((a, b) => (b.faceCount || 0) - (a.faceCount || 0));
    const people = ordered.slice(0, PREVIEW_MAX_PEOPLE).map((person) => ({
      // 加 live: 前缀，避免和落库人物的 id 撞车（否则中途点开临时分组会误命中已有同号人物）
      id: `live:${person.id}`,
      name: person.name,
      sourceId: person.sourceId,
      faceCount: person.faceCount,
      assetIds: (person.assetIds || []).slice(0, 400),
      folders: includeFolders ? (person.folders || []).slice(0, 60) : [],
      representativeAssetId: person.representativeAssetId,
      representativePath: person.representativePath,
      representativeBox: person.representativeBox,
      representativeFrameIndex: person.representativeFrameIndex,
      nameSource: person.nameSource,
      nameShare: person.nameShare,
      partial: true,
    }));
    liveRecognition.set(job.sourceId, {
      sourceId: job.sourceId,
      at: new Date().toISOString(),
      mode: options.mode,
      processed: job.processed,
      total: job.total,
      faces: usable.length,
      groups: composed.people.length,
      people,
    });
  };
  const processOne = async () => {
    while (true) {
      if (job.cancelled) break;
      const index = cursor++;
      if (index >= candidates.length) break;
      const asset = candidates[index];
      job.current = asset.fileName;
      job.message = `正在识别 ${job.processed + 1} / ${job.total}：${asset.fileName}`;
      const prior = ledger.get(asset.id);
      const forceReanalyze = options.forceReanalyze === true;
      if (!forceReanalyze && prior && prior.mt === asset.modifiedAt && Number(prior.sz) === Number(asset.size)) {
        // 上次已经算过且文件没变：直接复用，不占推理 worker。
        facesByIndex.set(index, { faces: prior.faces || [], filterStats: prior.fs || emptyFilterStats() });
        job.processed += 1;
        job.lastProgressAt = Date.now();
        job.reused = Number(job.reused || 0) + 1;
        processedIds.add(asset.id);
        if (job.processed % 5 === 0 || job.processed === job.total) jobs.set(job.id, job);
        if (job.processed % PREVIEW_EVERY === 0) await refreshPreview();
        continue;
      }
      const result = await inference.analyzeAsset(asset.path, { maxVideoFrames: 16 });
      if (job.cancelled) break;
      await applyHumanGate(asset, result);
      job.processed += 1;
      job.lastProgressAt = Date.now();
      processedIds.add(asset.id);
      if (result.state === 'ok') {
        facesByIndex.set(index, { faces: result.faces || [], filterStats: result.filterStats });
        // 每张算完就落盘，之后无论怎么退出，这部分工作都不会丢。
        await ledgerWriter.push({ id: asset.id, mt: asset.modifiedAt, sz: asset.size, sig: ledgerSignature, faces: tidyFaces(result), fs: result.filterStats });
      } else {
        errors.push({ assetId: asset.id, path: asset.path, error: result.error || result.state });
        job.errors = errors.length;
      }
      // 每处理一项保留当前进度，浏览器可以在长任务期间持续显示真实状态。
      if (job.processed % 5 === 0 || job.processed === job.total) jobs.set(job.id, job);
      if (job.processed % PREVIEW_EVERY === 0) await refreshPreview();
    }
  };
  await Promise.all(Array.from({ length: limit }, () => processOne()));
  // 按原候选顺序合并并发结果，保持聚类行为稳定。
  const faces = [];
  for (let index = 0; index < candidates.length; index++) {
    const entry = facesByIndex.get(index);
    if (!entry) continue;
    const asset = candidates[index];
    for (const face of entry.faces) {
      faces.push({ assetId: asset.id, assetType: asset.type, path: asset.path, sourceId: asset.sourceId, folder: asset.folder, ...face });
    }
    mergeFilterStats(job.filterStats, entry.filterStats);
    job.faces = faces.length;
  }
  job.errors = errors.length;

  // 被取消/中途中断的任务：不做聚类组装，也不用这部分残缺结果覆盖整源人物分组。
  // 已逐张写入台账的人脸向量保留（下次增量可复用），但不回写 people、不更新已扫描台账与识别摘要。
  if (job.cancelled) {
    job.status = 'cancelled';
    job.message = '识别已取消';
    job.finishedAt = new Date().toISOString();
    await ledgerWriter.flush();
    jobs.set(job.id, job);
    return;
  }

  const db = await loadDb();
  if (!db.sources.some((source) => source.id === job.sourceId)) {
    job.status = 'cancelled'; job.message = '文件源已移除，识别结果未保存'; job.finishedAt = new Date().toISOString(); jobs.set(job.id, job); return;
  }
  // 识别前先剔除用户明确忽略的人脸。忽略的人不会进入新的聚类，但原始媒体和索引仍保留。
  // excludedFaces 是按素材排除的误识别人脸（人物还留着，只是这几张不该属于他），重跑识别时同样不能聚回来。
  const ignored = ignoredPeopleForSource(db, job.sourceId);
  const excludedKeys = excludedFaceKeySet(db);
  const facesForGrouping = faces.filter((face) => !ignoredFaceMatch(face, ignored) && !excludedKeys.has(faceKey(face)));
  const ignoredCount = faces.length - facesForGrouping.length;
  if (ignoredCount > 0) {
    job.filterStats.filteredIgnored = Number(job.filterStats.filteredIgnored || 0) + ignoredCount;
    job.filterStats.filtered += ignoredCount;
    job.filterStats.accepted = Math.max(0, Number(job.filterStats.accepted || 0) - ignoredCount);
  }
  job.faces = facesForGrouping.length;

  const clustered = clusterFaces(facesForGrouping, clusterOptionsFor(facesForGrouping));

  const composeMode = options.mode === 'full' ? 'full' : 'incremental';
  const previous = db.people.filter((person) => personBelongsToSource(person, job.sourceId, db.assets));
  const composed = composePeopleFromGroups(clustered, { mode: composeMode, previous, sourceId: job.sourceId, includeFolders });
  // 一个视频只留一个归属：同一个人被拆成两簇分别并进不同人物时，这里会收敛回命中最多的一组。
  let people = dedupeVideoOwners(composed.people, db.assets);
  if (composeMode === 'full') {
    retainPersonNames(people, previous);
  }
  // 目录锚点归并：同一角色目录下被拆碎的小壳，达标后并入主组（紧护栏）。
  // 先按本轮人脸建全脸向量索引（位置键 + 素材级兜底），供锚定做人脸最近邻复核。
  const faceVectorIndex = (() => {
    const byKey = new Map();
    const byAsset = new Map();
    for (const f of facesForGrouping) {
      if (!Array.isArray(f.embedding)) continue;
      byKey.set(faceKey(f), f.embedding);
      if (!byAsset.has(f.assetId)) byAsset.set(f.assetId, []);
      byAsset.get(f.assetId).push(f.embedding);
    }
    return { byKey, byAsset };
  })();
  const anchored = anchorStrayPeople(people, db.assets, job.sourceId, faceVectorIndex);
  if (anchored.absorbedIds.length) {
    people = people.filter((person) => !anchored.absorbedIds.includes(person.id));
    db.organizationFolders = (db.organizationFolders || []).filter((binding) => !anchored.absorbedIds.includes(binding.personId));
  }
  if (composeMode === 'full') {
    const autoNamed = autoNamePeople(people, db, job.sourceId);
    if (autoNamed.length || anchored.merged.length) job.summary = { ...(job.summary || {}), autoNamed: autoNamed.length, autoNamedList: autoNamed.slice(0, 20).map((item) => item.name), anchored: anchored.merged.length };
  } else {
    // 已命名分组、已排除的误识别、用户整理过的顺序都不会被重排。
    const autoNamedNew = autoNamePeople(people, db, job.sourceId);
    job.summary = { ...(job.summary || {}), mode: options.mode, joined: composed.joined, created: composed.created, candidates: candidates.length, autoNamed: autoNamedNew.length, autoNamedList: autoNamedNew.slice(0, 20).map((item) => item.name), anchored: anchored.merged.length };
  }
  db.people = [...db.people.filter((person) => !personBelongsToSource(person, job.sourceId, db.assets)), ...people];

  // 识别台账：记录这个文件源真正处理过哪些文件，增量时只补没扫过的部分。
  // 只写 processedIds：取消、关窗口、中途失败时不把没跑到的候选算作已扫描，下次增量会自动补上。
  const scanned = new Set(options.ledgerBase || []);
  for (const assetId of processedIds) scanned.add(assetId);
  const alive = new Set(db.assets.filter((asset) => asset.sourceId === job.sourceId).map((asset) => asset.id));
  db.faceScans = {
    ...(db.faceScans || {}),
    [job.sourceId]: { assetIds: [...scanned].filter((assetId) => alive.has(assetId)), updatedAt: new Date().toISOString(), mode: options.mode, lastFaces: facesForGrouping.length },
  };
  job.people = people;
  job.errors = errors.length;
  const incrementalNote = composeMode !== 'full' ? `（${options.mode === 'ungrouped' ? '未分组' : '增量'}：并入 ${job.summary?.joined ?? 0} 组，新建 ${job.summary?.created ?? 0} 组）` : '';
  job.message = job.cancelled ? '识别已取消' : `识别完成：保留 ${job.faces} 张人脸，过滤模糊 ${job.filterStats.filteredBlurry} 张、过小 ${job.filterStats.filteredSmall} 张、非真人 ${job.filterStats.filteredNonHuman || 0} 张、已忽略 ${job.filterStats.filteredIgnored} 张，形成 ${people.length} 组人物${incrementalNote}${job.reused ? `（复用上次结果 ${job.reused} 张）` : ''}`;
  job.status = job.cancelled ? 'cancelled' : 'completed';
  job.finishedAt = new Date().toISOString();
  db.recognitionRuns = { ...(db.recognitionRuns || {}), [job.sourceId]: recognitionSummary(job, db) };
  await ledgerWriter.flush();
  // 台账只清掉已从库中删除的素材；本轮没跑到的历史素材向量必须保留，否则下次增量/重聚拿不到参照。
  ledgerWriter.prune(alive).catch(() => {});
  await saveDb(db);
  // 落库结果已成权威，实时快照立刻退场，避免前端还拿旧的分组继续显示。
  liveRecognition.delete(job.sourceId);
  jobs.set(job.id, job);
}


async function runReclusterJob(job, personIdsInput) {
  if (job.cancelled) { job.status = 'cancelled'; job.finishedAt = new Date().toISOString(); jobs.set(job.id, job); return; }
  const db = await loadDb();
  const ids = Array.isArray(personIdsInput) ? personIdsInput.filter(Boolean) : [personIdsInput].filter(Boolean);
  const picked = (db.people || []).filter((item) => ids.includes(item.id));
  if (!picked.length) {
    job.status = 'failed'; job.error = '人物不存在或已被忽略'; job.message = job.error;
    job.finishedAt = new Date().toISOString(); jobs.set(job.id, job); return;
  }
  const sourceId = picked[0].sourceId;
  const pickedIds = new Set(picked.map((p) => p.id));

  const assetById = new Map((db.assets || []).map((asset) => [asset.id, asset]));
  // 读本文件源台账（不按签名过滤，兼容旧库向量），按分组素材取人脸。
  const ledgerSignature = inference.ledgerSignature();
  const ledgerWriter = createLedgerWriter(sourceId);
  const ledger = new Map();
  try {
    const text = await fs.readFile(ledgerFileOf(sourceId), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row && row.id) ledger.set(row.id, row);
    }
  } catch { /* 无台账时降级为空 */ }

  const ignored = ignoredPeopleForSource(db, sourceId);
  const excludedKeys = excludedFaceKeySet(db);
  const targetIds = new Set();
  for (const p of picked) for (const assetId of (p.assetIds || [])) targetIds.add(assetId);
  job.total = targetIds.size; job.processed = 0; job.errors = 0;
  const pool = [];
  let backfilled = 0;
  let backfillErrors = 0;
  for (const assetId of targetIds) {
    if (job.cancelled) {
      await ledgerWriter.flush();
      job.status = 'cancelled'; job.finishedAt = new Date().toISOString(); jobs.set(job.id, job); return;
    }
    let row = ledger.get(assetId);
    const asset = assetById.get(assetId);
    if (!row) {
      // 台账缺该素材的人脸向量：补跑本地检测，过人体二次校验后写回台账缓存，供本次重聚与后续复用。
      if (!asset || asset.sourceId !== sourceId) { job.processed += 1; continue; }
      try {
        const result = await inference.analyzeAsset(asset.path, { maxVideoFrames: 16 });
        await applyHumanGate(asset, result);
        if (result.state !== 'ok') { backfillErrors += 1; job.errors += 1; job.processed += 1; continue; }
        row = { id: asset.id, mt: asset.modifiedAt, sz: asset.size, sig: ledgerSignature, faces: tidyFaces(result), fs: result.filterStats };
        ledger.set(assetId, row);
        await ledgerWriter.push(row);
        backfilled += 1;
      } catch {
        backfillErrors += 1; job.errors += 1; job.processed += 1; continue;
      }
    }
    for (const face of row.faces || []) {
      if (!Array.isArray(face.embedding)) continue;
      const entry = {
        embedding: face.embedding, assetId, assetType: asset?.type || 'image',
        path: asset?.path || '', folder: asset?.folder || '', sourceId,
        box: face.box, score: face.score, quality: face.quality, frameIndex: face.frameIndex,
      };
      if (excludedKeys.has(faceKey(entry))) continue;
      if (ignoredFaceMatch(entry, ignored)) continue;
      pool.push(entry);
    }
    job.processed += 1;
    job.current = asset?.fileName || assetId;
    job.message = `重新识别：${job.processed}/${job.total}，当前 ${job.current}`;
    job.lastProgressAt = Date.now();
    jobs.set(job.id, job);
  }
  await ledgerWriter.flush();

  const failJob = (error) => {
    job.status = 'failed'; job.error = error; job.message = error;
    job.finishedAt = new Date().toISOString(); jobs.set(job.id, job);
  };
  if (!pool.length) return failJob('该分组素材未检测到可用人脸，请先确认素材清晰后再重新识别');

  const groups = clusterFaces(pool, clusterOptionsFor(pool));
  if (!groups.length) return failJob('未能重新分组');
  groups.sort((a, b) => b.faces.length - a.faces.length);

  const toHits = (group) => group.faces.map(({ embedding, ...face }) => face);
  const toAssetIds = (group) => [...new Set(group.faces.map((face) => face.assetId))];
  const toFolders = (group) => [...new Set(group.faces.map((face) => face.folder).filter(Boolean))];
  const mergeCentroidVectors = (a, aCount, b, bCount) => {
    if (!a) return b; if (!b) return a;
    const wa = Math.max(0, Number(aCount) || 0), wb = Math.max(0, Number(bCount) || 0), total = wa + wb;
    if (!total) return a;
    const merged = a.map((v, i) => v * (wa / total) + (b[i] ?? 0) * (wb / total));
    let norm = 0; for (const v of merged) norm += v * v; norm = Math.sqrt(norm) || 1;
    return merged.map((v) => v / norm);
  };

  let maxIndex = 0;
  for (const p of db.people || []) {
    const match = /-person-(\d+)$/.exec(String(p.id || ''));
    if (match) maxIndex = Math.max(maxIndex, Number(match[1]));
  }
  const others = (db.people || []).filter((p) => !pickedIds.has(p.id) && personBelongsToSource(p, sourceId, db.assets || []));
  const mergeSim = Number(process.env.FACE_RECLUSTER_MERGE || 0.52);

  // 先清空被选分组的旧归属，待按归入的簇重建；质心保留作本次匹配基准。
  for (const p of picked) {
    p.hits = []; p.assetIds = []; p.folders = []; p.faceCount = 0;
    delete p.pendingRebuild;
  }
  const absorbed = new Set();
  const newPeople = [];
  let mergedInto = 0; let created = 0;

  const absorbInto = (target, group) => {
    const hits = toHits(group);
    const before = target.faceCount || (target.hits || []).length;
    target.hits = [...(target.hits || []), ...hits];
    target.assetIds = [...new Set([...(target.assetIds || []), ...toAssetIds(group)])];
    target.folders = [...new Set([...(target.folders || []), ...toFolders(group)])];
    target.centroid = mergeCentroidVectors(target.centroid, before, group.centroid, group.faces.length);
    target.reps = pickRepresentatives([...(target.reps || []), ...group.faces], 8);
    target.faceCount = target.hits.length;
    const rep = group.faces[0];
    target.representativeAssetId = rep?.assetId;
    target.representativePath = rep?.path;
    target.representativeBox = rep?.box;
    target.representativeFrameIndex = rep?.frameIndex;
  };

  for (const group of groups) {
    // 优先并入最匹配的被选分组（跨组同人合到一组）。
    let best = null; let bestScore = -1;
    for (const p of picked) {
      if (!Array.isArray(p.centroid)) continue;
      const score = joinScore({ centroid: p.centroid, reps: p.reps }, { centroid: group.centroid, reps: group.reps });
      if (score > bestScore) { bestScore = score; best = p; }
    }
    if (best && bestScore >= mergeSim) {
      absorbInto(best, group);
      absorbed.add(best.id);
      mergedInto += 1;
      continue;
    }
    // 未匹配到被选分组：并入其它已有相似分组，否则新建待确认人物。
    best = null; bestScore = -1;
    for (const ex of others) {
      if (!Array.isArray(ex.centroid)) continue;
      const score = joinScore({ centroid: ex.centroid, reps: ex.reps }, { centroid: group.centroid, reps: group.reps });
      if (score > bestScore) { bestScore = score; best = ex; }
    }
    if (best && bestScore >= mergeSim) {
      absorbInto(best, group);
      mergedInto += 1;
    } else {
      maxIndex += 1;
      const hits = toHits(group);
      const np = {
        id: `${sourceId}-person-${maxIndex}`,
        name: `待确认人物 ${maxIndex}`,
        sourceId,
        faceCount: hits.length,
        assetIds: toAssetIds(group),
        folders: toFolders(group),
        hits,
        centroid: group.centroid,
        reps: group.reps || [],
        representativeAssetId: group.faces[0]?.assetId,
        representativePath: group.faces[0]?.path,
        representativeBox: group.faces[0]?.box,
        representativeFrameIndex: group.faces[0]?.frameIndex,
      };
      newPeople.push(np);
      others.push(np);
      created += 1;
    }
  }

  // 未被任何簇归入的被选分组视为空壳，移除避免残留。
  const keptPicked = picked.filter((p) => absorbed.has(p.id));
  let people = [...keptPicked, ...others, ...newPeople];
  people = dedupeVideoOwners(people, db.assets || []);
  db.people = people;
  await saveDb(db);
  job.people = db.people;
  job.faces = pool.length;
  const keptNames = keptPicked.map((p) => p.name || '待确认人物').join('、') || picked[0].name || '待确认人物';
  job.result = { faces: pool.length, groups: groups.length, backfilled, backfillErrors, mergedInto, created, kept: keptNames };
  job.status = 'completed';
  job.finishedAt = new Date().toISOString();
  job.message = `重新识别完成：${pool.length} 张脸分为 ${groups.length} 组`;
  jobs.set(job.id, job);
  apiLog(`  recluster: ${keptNames} 人脸 ${pool.length} 重聚 ${groups.length} 组，补推理 ${backfilled}（失败 ${backfillErrors}），并入已有 ${mergedInto}，新建 ${created}\n`);
}

function recountSourceCounts(db, source) {
  const assets = (db.assets || []).filter((asset) => asset.sourceId === source.id);
  source.counts = { images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 };
  for (const asset of assets) {
    source.counts[asset.type === 'video' ? 'videos' : 'images'] += 1;
    if (rawExt.has(String(asset.extension || path.extname(asset.path)).toLowerCase())) source.counts.raw += 1;
  }
}

async function executeOrganization(db, value) {
  const plan = await inspectOrganizationRequest(db, value);
  if (plan.error) return { error: plan.error, status: plan.status };
  if (plan.items.some((item) => item.requiresCategoryChoice)) return { error: '有媒体命中多个分类，请先逐项选择目标分类', status: 400 };
  const reuseRequired = [...new Set(plan.items.filter((item) => item.requiresFolderReuse).map((item) => item.selectedCategoryId))];
  if (reuseRequired.length) return { error: '目标分类文件夹已存在但尚未关联，请确认后再复用', status: 409, requiresFolderReuse: reuseRequired };
  const ready = plan.items.filter((item) => !item.fileConflict);
  const skipped = plan.items.filter((item) => item.fileConflict);
  if (!ready.length) return { moved: [], skipped: skipped.map((item) => ({ fileName: item.fileName, reason: '目标已存在同名文件或该文件已在目标位置' })), failed: [], message: '没有可移动的媒体' };

  const operation = {
    id: crypto.randomUUID(),
    kind: 'person-category-move',
    targetRoot: plan.targetRoot,
    createdAt: new Date().toISOString(),
    status: 'running',
    files: plan.items.map((item) => {
      const oldAsset = db.assets.find((asset) => asset.id === item.assetId);
      const oldSource = db.sources.find((source) => source.id === item.sourceId);
      return { assetId: item.assetId, oldAsset: structuredClone(oldAsset), oldSourceSnapshot: structuredClone(oldSource), sourceId: item.sourceId, targetPath: item.targetPath, personId: item.selectedCategoryId, status: item.fileConflict ? 'skipped' : 'pending', error: item.fileConflict ? '目标已存在同名文件或该文件已在目标位置' : null };
    }),
  };
  db.organizationMoves = [...(db.organizationMoves || []), operation];
  await saveDb(db);

  for (const file of operation.files.filter((item) => item.status === 'pending')) {
    const current = db.assets.find((asset) => asset.id === file.assetId);
    const person = db.people.find((item) => item.id === file.personId);
    if (!current || !person) { file.status = 'failed'; file.error = '媒体或人物记录已变化'; await saveDb(db); continue; }
    const targetRoot = plan.targetRoot;
    const folderPath = path.dirname(file.targetPath);
    const bindingId = folderBindingId(person.id, targetRoot);
    let binding = db.organizationFolders.find((item) => item.id === bindingId);
    if (!binding) {
      binding = { id: bindingId, personId: person.id, name: person.name || '待确认人物', targetRoot, folderPath, sourceId: `organized-${bindingId}`, createdAt: new Date().toISOString() };
      db.organizationFolders.push(binding);
    }
    const destinationSource = ensureManagedCategorySource(db, binding, person);
    const oldSource = db.sources.find((item) => item.id === current.sourceId);
    const beforeMove = JSON.stringify(db);
    try {
      await fs.mkdir(folderPath, { recursive: true });
      await fs.access(file.targetPath).then(() => { throw new Error('目标已有同名文件'); }, (error) => { if (error.message === '目标已有同名文件') throw error; });
      await moveFileAcrossVolumes(current.path, file.targetPath);
      const suffix = path.relative(folderPath, file.targetPath);
      const updated = { ...current, id: id(file.targetPath), path: file.targetPath, sourceId: destinationSource.id, relativePath: suffix, folder: path.dirname(suffix) === '.' ? '.' : path.dirname(suffix), organizationOwnerCategoryId: person.id, organizedAt: new Date().toISOString() };
      addSourceExclusions(db, current.sourceId, folderPath);
      replaceAssetInDb(db, current, updated);
      if (oldSource) recountSourceCounts(db, oldSource);
      recountSourceCounts(db, destinationSource);
      file.newAssetId = updated.id;
      file.destinationSourceId = destinationSource.id;
      file.status = 'moved';
      file.error = null;
      await saveDb(db);
    } catch (error) {
      // 索引落盘失败时把文件移回原位，并恢复本项操作前的内存数据。
      if (await fs.access(file.targetPath).then(() => true, () => false) && !(await fs.access(current.path).then(() => true, () => false))) {
        await fs.mkdir(path.dirname(current.path), { recursive: true }).catch(() => {});
        await moveFileAcrossVolumes(file.targetPath, current.path).catch(() => {});
      }
      const restored = JSON.parse(beforeMove);
      for (const key of Object.keys(db)) delete db[key];
      Object.assign(db, restored);
      const currentOperation = db.organizationMoves.find((item) => item.id === operation.id);
      const currentFile = currentOperation.files.find((item) => item.assetId === file.assetId);
      currentFile.status = 'failed'; currentFile.error = error.message;
      await saveDb(db).catch(() => {});
    }
  }

  const savedOperation = db.organizationMoves.find((item) => item.id === operation.id);
  const moved = savedOperation.files.filter((item) => item.status === 'moved');
  const failed = savedOperation.files.filter((item) => item.status === 'failed').map((item) => ({ fileName: item.oldAsset?.fileName, reason: item.error }));
  savedOperation.status = failed.length ? (moved.length ? 'partial' : 'failed') : 'completed';
  savedOperation.finishedAt = new Date().toISOString();
  await saveDb(db);
  return {
    operationId: savedOperation.id,
    moved: moved.map((item) => ({ fileName: item.oldAsset.fileName, targetPath: item.targetPath, personId: item.personId })),
    skipped: skipped.map((item) => ({ fileName: item.fileName, reason: '目标已存在同名文件或该文件已在目标位置' })),
    failed,
    status: savedOperation.status,
  };
}

async function undoOrganization(db, operationId) {
  const operation = (db.organizationMoves || []).find((item) => item.id === operationId);
  if (!operation) return { error: '整理记录不存在', status: 404 };
  if (!['completed', 'partial'].includes(operation.status)) return { error: '该整理操作当前不能撤销', status: 409 };
  const results = [];
  for (const file of [...operation.files].reverse().filter((item) => item.status === 'moved')) {
    const current = (db.assets || []).find((asset) => asset.id === file.newAssetId);
    if (!current || !(await fs.access(file.targetPath).then(() => true, () => false))) { results.push({ path: file.targetPath, status: 'failed', reason: '目標文件不存在或索引已变化' }); continue; }
    if (await fs.access(file.oldAsset.path).then(() => true, () => false)) { results.push({ path: file.oldAsset.path, status: 'skipped', reason: '原位置已有同名文件，未覆盖' }); continue; }
    const beforeUndo = JSON.stringify(db);
    try {
      await fs.mkdir(path.dirname(file.oldAsset.path), { recursive: true });
      await moveFileAcrossVolumes(file.targetPath, file.oldAsset.path);
      let oldSource = db.sources.find((source) => source.id === file.sourceId);
      if (!oldSource) { oldSource = structuredClone(file.oldSourceSnapshot); db.sources.push(oldSource); }
      const restoredAsset = { ...file.oldAsset };
      replaceAssetInDb(db, current, restoredAsset);
      const destinationSource = db.sources.find((source) => source.id === current.sourceId);
      if (destinationSource) recountSourceCounts(db, destinationSource);
      recountSourceCounts(db, oldSource);
      file.status = 'undone';
      await saveDb(db);
      results.push({ path: file.oldAsset.path, status: 'undone' });
    } catch (error) {
      if (await fs.access(file.oldAsset.path).then(() => true, () => false) && !(await fs.access(file.targetPath).then(() => true, () => false))) {
        await moveFileAcrossVolumes(file.oldAsset.path, file.targetPath).catch(() => {});
      }
      const restored = JSON.parse(beforeUndo);
      for (const key of Object.keys(db)) delete db[key];
      Object.assign(db, restored);
      results.push({ path: file.oldAsset.path, status: 'failed', reason: error.message });
    }
  }
  const updatedOperation = db.organizationMoves.find((item) => item.id === operationId);
  const remaining = updatedOperation.files.filter((item) => item.status === 'moved').length;
  updatedOperation.status = remaining ? 'partial' : 'undone';
  updatedOperation.undoneAt = remaining ? null : new Date().toISOString();
  await saveDb(db);
  return { operationId, status: updatedOperation.status, results };
}

async function createOrganizationFolder(db, value) {
  const person = (db.people || []).find((item) => item.id === value.personId);
  if (!person) return { error: '人物记录不存在', status: 404 };
  if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return { error: '请选择有效的目标根目录', status: 400 };
  const targetRoot = path.resolve(value.targetRoot);
  if (!(await fs.stat(targetRoot).then((stat) => stat.isDirectory(), () => false))) return { error: '目标根目录不存在或不是文件夹', status: 400 };
  const nameError = validateWindowsFileName(person.name || '待确认人物');
  if (nameError) return { error: `人物名称不能用作文件夹名称：${nameError}`, status: 400 };
  const folderPath = path.resolve(targetRoot, person.name || '待确认人物');
  const bindingId = folderBindingId(person.id, targetRoot);
  let binding = (db.organizationFolders || []).find((item) => item.id === bindingId);
  const folderExists = await fs.stat(folderPath).then((stat) => stat.isDirectory(), () => false);
  if (folderExists && !binding && !value.reuseExisting) return { error: '目标文件夹已存在，请确认是否复用', status: 409, requiresFolderReuse: true };
  if (!binding) {
    binding = { id: bindingId, personId: person.id, name: person.name || '待确认人物', targetRoot, folderPath, sourceId: `organized-${bindingId}`, createdAt: new Date().toISOString() };
    db.organizationFolders.push(binding);
  }
  await fs.mkdir(folderPath, { recursive: true });
  const source = ensureManagedCategorySource(db, binding, person);
  addSourceExclusions(db, null, folderPath);
  await saveDb(db);
  return { folderPath, sourceId: source.id, db };
}

// —— 人物所在文件夹聚合 & 文件夹级移动/复制 ——
function folderWithin(folder, base) {
  const f = String(folder || '.').replace(/[\\/]+$/, '') || '.';
  const b = String(base || '.').replace(/[\\/]+$/, '') || '.';
  if (b === '.') return f === '.';
  const fl = f.toLowerCase(); const bl = b.toLowerCase();
  return fl === bl || fl.startsWith(`${bl}\\`) || fl.startsWith(`${bl}/`);
}

function personFolderSummary(db, person, type) {
  const typeFilter = type === 'image' || type === 'video' ? type : null;
  const allAssets = db.assets || [];
  const owners = new Map();
  const faceIds = new Set();
  for (const item of db.people || []) for (const assetId of item.assetIds || []) { faceIds.add(assetId); if (!owners.has(assetId)) owners.set(assetId, new Set()); owners.get(assetId).add(item.id); }
  for (const item of db.ignoredPeople || []) for (const assetId of item.assetIds || []) faceIds.add(assetId);
  const ignoredEntries = db.ignoredPeople || [];
  const ignoredPersonById = new Map();
  for (const item of db.people || []) ignoredPersonById.set(item.id, ignoredPersonMatch(item, ignoredEntries));
  const closure = collectFolderClosure(allAssets, faceIds, person.assetIds || [], { minCoverage: FOLDER_INCLUDE_MIN_COVERAGE, minHits: FOLDER_INCLUDE_MIN_HITS });
  const rows = [];
  for (const dir of closure.dirs) {
    const source = (db.sources || []).find((item) => item.id === person.sourceId);
    if (!source) continue;
    const bucket = allAssets.filter((asset) => asset.sourceId === person.sourceId && folderWithin(asset.folder || '.', dir.folder) && (!typeFilter || asset.type === typeFilter));
    const otherIds = new Set();
    for (const asset of bucket) for (const pid of owners.get(asset.id) || []) if (pid !== person.id && !ignoredPersonById.get(pid)) otherIds.add(pid);
    const otherNames = [...otherIds].map((pid) => (db.people || []).find((item) => item.id === pid)?.name || '待确认人物');
    const faceTotal = bucket.filter((asset) => faceIds.has(asset.id)).length;
    const coverage = faceTotal ? dir.hit / faceTotal : 0;
    rows.push({ sourceId: person.sourceId, sourceLabel: source.label || source.path, folder: dir.folder, displayName: dir.folder, isRoot: false, hit: dir.hit, total: bucket.length, faceTotal, coverage, eligible: dir.eligible, others: otherNames.length, otherNames, canTransfer: dir.eligible });
  }
  rows.sort((a, b) => b.total - a.total);
  const hitAssets = allAssets.filter((asset) => (person.assetIds || []).includes(asset.id) && (!typeFilter || asset.type === typeFilter));
  return { personId: person.id, name: person.name || '待确认人物', faceCount: person.faceCount || 0, mediaCount: hitAssets.length, folders: rows };
}

function ensureExportedFolderSource(db, folderPath, label, personId) {
  const key = path.resolve(folderPath).toLowerCase();
  let source = (db.sources || []).find((item) => path.resolve(item.path).toLowerCase() === key);
  if (!source) {
    source = { id: `exported-${id(key)}`, path: folderPath, label, kind: 'organized-category', categoryId: personId, createdAt: new Date().toISOString(), scannedAt: new Date().toISOString(), counts: { images: 0, videos: 0, raw: 0, unsupported: 0, errors: 0 }, excludedPaths: [] };
    db.sources.push(source);
  }
  source.path = folderPath; source.label = label; source.kind = 'organized-category'; source.categoryId = personId;
  return source;
}

async function copyFileSafely(sourcePath, targetPath) {
  const tempPath = `${targetPath}.${crypto.randomUUID()}.copying`;
  const sourceStat = await fs.stat(sourcePath);
  const hash = crypto.createHash('sha256');
  try {
    const checksum = new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } });
    await pipeline(fsSync.createReadStream(sourcePath), checksum, fsSync.createWriteStream(tempPath, { flags: 'wx' }));
    const copiedStat = await fs.stat(tempPath);
    if (copiedStat.size !== sourceStat.size) throw new Error('复制后的文件大小不一致');
    const sourceHash = hash.digest('hex');
    const targetHash = crypto.createHash('sha256');
    for await (const chunk of fsSync.createReadStream(tempPath)) targetHash.update(chunk);
    if (targetHash.digest('hex') !== sourceHash) throw new Error('复制校验失败');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function uniqueTargetPath(dir, fileName) {
  const ext = path.extname(fileName); const base = path.basename(fileName, ext);
  let candidate = path.join(dir, fileName);
  for (let n = 1; n < 1000; n += 1) {
    if (!(await fs.access(candidate).then(() => true, () => false))) return candidate;
    candidate = path.join(dir, `${base} (${n})${ext}`);
  }
  throw new Error(`无法为 ${fileName} 生成可用的目标文件名`);
}

// 一键整理规划：把每个可整理人物的素材归到目标目录。纯命中素材拍平到人物文件夹根目录；
// 整份计入文件夹带进来的素材保留原相对子目录。预览与执行共用这套路径规则，避免两边不一致。
function planAllOrganization(db, targetRoot) {
  const scope = folderScope(db);
  const ignoredEntries = db.ignoredPeople || [];
  const people = [];
  for (const person of (db.people || [])) {
    if (ignoredPersonMatch(person, ignoredEntries)) continue;
    const hitIds = new Set(person.assetIds || []);
    const assetIds = [...new Set(scopedAssetIds(person, scope).filter((id) => (db.assets || []).some((a) => a.id === id)))];
    const folderPath = path.resolve(targetRoot, person.name || '待确认人物');
    if (!assetIds.length) {
      people.push({ personId: person.id, name: person.name, folderPath, hitCount: 0, extraCount: 0, total: 0, items: [], skippedReason: '没有可整理的媒体' });
      continue;
    }
    const items = [];
    for (const assetId of assetIds) {
      const asset = (db.assets || []).find((a) => a.id === assetId);
      if (!asset) continue;
      const isExtra = !hitIds.has(assetId);
      const relFolder = isExtra && asset.folder && asset.folder !== '.' ? asset.folder : '';
      const destDir = relFolder ? path.resolve(folderPath, relFolder) : folderPath;
      const targetPath = path.join(destDir, asset.fileName);
      items.push({ assetId, asset, destDir, relFolder, isExtra, targetPath, alreadyThere: path.resolve(asset.path).toLowerCase() === targetPath.toLowerCase() });
    }
    people.push({ personId: person.id, name: person.name, folderPath, hitCount: hitIds.size, extraCount: items.filter((i) => i.isExtra).length, total: items.length, items, skippedReason: null });
  }
  return { targetRoot, people };
}

// 一键整理·复制模式：在归档目录按人物建文件夹复制副本，原文件保留；同名已存在则跳过。
async function copyAllOrganization(db, targetRoot) {
  const plan = planAllOrganization(db, targetRoot);
  const results = { copied: [], skipped: [], failed: [] };
  for (const group of plan.people) {
    if (group.skippedReason || !group.items.length) {
      results.skipped.push({ personId: group.personId, name: group.name, reason: group.skippedReason || '无可复制媒体' });
      continue;
    }
    const destSource = ensureExportedFolderSource(db, group.folderPath, group.name, group.personId);
    let copied = 0; let skipped = 0; let failed = 0; const errors = [];
    for (const item of group.items) {
      const { asset, targetPath } = item;
      try {
        if (item.alreadyThere || await fs.access(targetPath).then(() => true, () => false)) { skipped += 1; continue; }
        await fs.mkdir(item.destDir, { recursive: true });
        await copyFileSafely(asset.path, targetPath);
        if (!(db.assets || []).some((a) => a.id === id(targetPath))) {
          const stat = await fs.stat(targetPath).catch(() => null);
          const rel = path.relative(group.folderPath, targetPath);
          db.assets.push({ id: id(targetPath), path: targetPath, relativePath: rel, folder: path.dirname(rel) === '.' ? '.' : path.dirname(rel), fileName: path.basename(targetPath), type: asset.type, extension: path.extname(targetPath).toLowerCase(), size: stat?.size || asset.size || 0, modifiedAt: stat?.mtime?.toISOString?.() || new Date().toISOString(), sourceId: destSource.id });
        }
        copied += 1;
      } catch (error) { failed += 1; errors.push(error.message); }
    }
    recountSourceCounts(db, destSource);
    results.copied.push({ personId: group.personId, name: group.name, copied, skipped, failed });
    if (failed) results.failed.push({ personId: group.personId, name: group.name, error: errors.join('；') });
  }
  rebuildFolders(db);
  await saveDb(db);
  return results;
}

async function listFolderFiles(dir, base = dir, out = []) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { await listFolderFiles(full, base, out); continue; }
    out.push({ full, relative: path.relative(base, full) });
  }
  return out;
}

async function pruneEmptyDirectories(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) await pruneEmptyDirectories(path.join(dir, entry.name));
  try { const left = await fs.readdir(dir); if (!left.length) await fs.rmdir(dir); } catch { /* 目录可能已被占用或不存在 */ }
}

async function transferFolders(db, value) {
  const person = (db.people || []).find((item) => item.id === value.personId);
  if (!person) return { error: '人物记录不存在', status: 404 };
  const mode = value.mode === 'copy' ? 'copy' : 'move';
  const keepName = value.keepName !== false;
  if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return { error: '请选择有效的目标位置', status: 400 };
  const targetRoot = path.resolve(value.targetRoot);
  if (!(await fs.stat(targetRoot).then((stat) => stat.isDirectory(), () => false))) return { error: '目标位置不存在或不是文件夹', status: 400 };
  const entries = Array.isArray(value.folders) ? value.folders : [];
  if (!entries.length) return { error: '请先选择文件夹', status: 400 };
  if (entries.length > 20) return { error: '单次最多处理 20 个文件夹', status: 400 };

  const plans = [];
  for (const entry of entries) {
    const source = (db.sources || []).find((item) => item.id === entry.sourceId);
    if (!source) return { error: '文件源不存在，请刷新后重试', status: 404 };
    if (source.kind === 'organized-category') return { error: '整理目录中的文件夹不能再整体处理', status: 400 };
    const relative = String(entry.folder || '').trim();
    if (!relative || relative === '.' || relative === '\\') return { error: '根目录不能整体处理，请改用按照片', status: 400 };
    const srcDir = path.resolve(source.path, relative);
    if (!isWithin(srcDir, source.path) || srcDir.toLowerCase() === path.resolve(source.path).toLowerCase()) return { error: `文件夹路径无效：${relative}`, status: 400 };
    if (!(await fs.stat(srcDir).then((stat) => stat.isDirectory(), () => false))) return { error: `文件夹不存在：${relative}`, status: 404 };
    if (activeJobForSource(source.id)) return { error: `文件源正在识别人脸，请完成后再处理：${source.label || source.path}`, status: 409 };
    const name = path.basename(srcDir);
    const destDir = keepName ? path.resolve(targetRoot, name) : targetRoot;
    if (destDir.toLowerCase() === srcDir.toLowerCase()) return { error: '目标位置和原位置相同', status: 400 };
    if (isWithin(destDir, srcDir)) return { error: '不能把文件夹放进它自己里面', status: 400 };
    if (keepName && plans.some((plan) => plan.destDir.toLowerCase() === destDir.toLowerCase())) return { error: `两个文件夹会落到同一位置：${name}`, status: 409 };
    if (keepName && mode === 'move' && await fs.stat(destDir).then((stat) => stat.isDirectory(), () => false)) return { error: `目标位置已有同名文件夹：${name}`, status: 409 };
    plans.push({ source, relative, srcDir, destDir, name });
  }

  const operation = mode === 'move' ? { id: crypto.randomUUID(), kind: 'person-folder-move', targetRoot, createdAt: new Date().toISOString(), status: 'running', files: [] } : null;
  if (operation) db.organizationMoves = [...(db.organizationMoves || []), operation];
  const results = [];
  for (const plan of plans) {
    const affected = (db.assets || []).filter((asset) => asset.sourceId === plan.source.id && folderWithin(asset.folder || '.', plan.relative));
    const files = await listFolderFiles(plan.srcDir);
    const result = { folder: plan.relative, name: plan.name, sourceId: plan.source.id, files: files.length, moved: 0, copied: 0, skipped: 0, failed: 0, errors: [] };
    await fs.mkdir(plan.destDir, { recursive: true });
    const pathMap = new Map();
    for (const file of files) {
      const targetPath = path.join(plan.destDir, file.relative);
      await fs.mkdir(path.dirname(targetPath), { recursive: true }).catch(() => {});
      try {
        if (await fs.access(targetPath).then(() => true, () => false)) { result.skipped += 1; result.errors.push(`${file.relative}：目标已存在同名文件`); continue; }
        if (mode === 'move') await moveFileAcrossVolumes(file.full, targetPath); else await copyFileSafely(file.full, targetPath);
        pathMap.set(path.resolve(file.full).toLowerCase(), targetPath);
        if (mode === 'move') result.moved += 1; else result.copied += 1;
      } catch (error) { result.failed += 1; result.errors.push(`${file.relative}：${error.message}`); }
    }
    if (mode === 'move') { await pruneEmptyDirectories(plan.srcDir); addSourceExclusions(db, plan.source.id, plan.srcDir); }
    const destinationSource = ensureExportedFolderSource(db, plan.destDir, plan.name, person.id);
    if (mode === 'move') {
      for (const asset of affected) {
        const newPath = pathMap.get(path.resolve(asset.path).toLowerCase());
        if (!newPath) continue;
        const rel = path.relative(plan.destDir, newPath);
        const updated = { ...asset, id: id(newPath), path: newPath, sourceId: destinationSource.id, relativePath: rel, folder: path.dirname(rel) === '.' ? '.' : path.dirname(rel), organizationOwnerCategoryId: person.id, organizedAt: new Date().toISOString() };
        db.assets = (db.assets || []).map((item) => item.id === asset.id ? updated : item);
        updateAssetPathReferences(db, asset, updated);
        if (operation) operation.files.push({ assetId: asset.id, oldAsset: structuredClone(asset), oldSourceSnapshot: structuredClone(plan.source), sourceId: asset.sourceId, targetPath: newPath, personId: person.id, newAssetId: updated.id, status: 'moved', error: null });
      }
    }
    let images = 0; let videos = 0; let raw = 0;
    for (const newPath of pathMap.values()) {
      const type = typeOf(newPath);
      if (!type) continue;
      if (type === 'image') images += 1; else videos += 1;
      if (rawExt.has(path.extname(newPath).toLowerCase())) raw += 1;
      const existing = (db.assets || []).find((item) => item.id === id(newPath));
      const rel = path.relative(plan.destDir, newPath);
      if (existing) { existing.sourceId = destinationSource.id; continue; }
      const stat = await fs.stat(newPath).catch(() => null);
      db.assets.push({ id: id(newPath), path: newPath, relativePath: rel, folder: path.dirname(rel) === '.' ? '.' : path.dirname(rel), fileName: path.basename(newPath), type, extension: path.extname(newPath).toLowerCase(), size: stat?.size || 0, modifiedAt: stat?.mtime?.toISOString?.() || new Date().toISOString(), sourceId: destinationSource.id });
    }
    destinationSource.counts = { images, videos, raw, unsupported: 0, errors: 0 };
    destinationSource.scannedAt = new Date().toISOString();
    recountSourceCounts(db, plan.source);
    results.push(result);
  }
  rebuildFolders(db);
  if (operation) {
    const moved = operation.files.filter((item) => item.status === 'moved').length;
    operation.status = moved ? 'completed' : 'failed';
    operation.finishedAt = new Date().toISOString();
  }
  await saveDb(db);
  return {
    mode,
    operationId: operation?.id || null,
    folders: results,
    moved: results.reduce((sum, item) => sum + item.moved, 0),
    copied: results.reduce((sum, item) => sum + item.copied, 0),
    skipped: results.reduce((sum, item) => sum + item.skipped, 0),
    failed: results.reduce((sum, item) => sum + item.failed, 0),
  };
}

async function copyPersonPhotos(db, value) {
  const person = (db.people || []).find((item) => item.id === value.personId);
  if (!person) return { error: '人物记录不存在', status: 404 };
  if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return { error: '请选择有效的目标位置', status: 400 };
  const targetRoot = path.resolve(value.targetRoot);
  if (!(await fs.stat(targetRoot).then((stat) => stat.isDirectory(), () => false))) return { error: '目标位置不存在或不是文件夹', status: 400 };
  const assets = (db.assets || []).filter((asset) => (person.assetIds || []).includes(asset.id));
  if (!assets.length) return { error: '该人物没有可复制的照片', status: 400 };
  if (assets.length > 500) return { error: '单次最多复制 500 张，请分批操作', status: 400 };
  const destinationSource = ensureExportedFolderSource(db, targetRoot, path.basename(targetRoot) || '复制目标', person.id);
  let copied = 0; let skipped = 0; let failed = 0; const errors = [];
  for (const asset of assets) {
    try {
      if (!(await fs.access(asset.path).then(() => true, () => false))) { failed += 1; errors.push(`${asset.fileName}：源文件不存在`); continue; }
      const targetPath = await uniqueTargetPath(targetRoot, asset.fileName);
      await copyFileSafely(asset.path, targetPath);
      copied += 1;
      if (!(db.assets || []).some((item) => item.id === id(targetPath))) {
        const stat = await fs.stat(targetPath).catch(() => null);
        db.assets.push({ id: id(targetPath), path: targetPath, relativePath: path.basename(targetPath), folder: '.', fileName: path.basename(targetPath), type: asset.type, extension: path.extname(targetPath).toLowerCase(), size: stat?.size || asset.size || 0, modifiedAt: stat?.mtime?.toISOString?.() || new Date().toISOString(), sourceId: destinationSource.id });
      }
    } catch (error) { failed += 1; errors.push(`${asset.fileName}：${error.message}`); }
  }
  recountSourceCounts(db, destinationSource);
  rebuildFolders(db);
  await saveDb(db);
  return { mode: 'copy', copied, skipped, failed, errors, folders: [{ folder: '.', name: path.basename(targetRoot), files: assets.length, copied, skipped, failed }] };
}

async function uniqueTargetDir(dir, dirName) {
  let candidate = path.join(dir, dirName);
  for (let n = 1; n < 1000; n += 1) {
    if (!(await fs.access(candidate).then(() => true, () => false))) return candidate;
    candidate = path.join(dir, `${dirName} (${n})`);
  }
  throw new Error(`无法为 ${dirName} 生成可用的目标文件夹名`);
}

async function copyDirectoryTree(srcDir, destDir) {
  const files = await listFolderFiles(srcDir);
  for (const file of files) {
    const target = path.join(destDir, file.relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await copyFileSafely(file.full, target);
  }
  return files.length;
}

async function moveDirectoryTree(srcDir, destDir) {
  try { await fs.rename(srcDir, destDir); return []; } catch (error) { if (error.code !== 'EXDEV') throw error; }
  const files = await listFolderFiles(srcDir);
  const failures = [];
  for (const file of files) {
    const target = path.join(destDir, file.relative);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await moveFileAcrossVolumes(file.full, target);
    } catch (error) { failures.push(`${file.relative}：${error.message}`); }
  }
  await pruneEmptyDirectories(srcDir);
  return failures;
}

async function transferEntries(db, value) {
  // 浏览区通用移动/复制：按绝对路径处理文件或整个文件夹，并同步索引。
  const mode = value.mode === 'copy' ? 'copy' : 'move';
  if (typeof value.targetDir !== 'string' || !value.targetDir || !path.isAbsolute(value.targetDir)) return { error: '请选择目标文件夹', status: 400 };
  const targetDir = path.resolve(value.targetDir);
  if (!(await fs.stat(targetDir).then((stat) => stat.isDirectory(), () => false))) return { error: '目标文件夹不存在或不是文件夹', status: 400 };
  const destSource = (db.sources || []).find((source) => isWithin(targetDir, source.path));
  if (!destSource) return { error: '目标文件夹不在已索引的文件源里，请先把它添加为文件源', status: 400 };
  const picked = Array.isArray(value.items) ? value.items : [];
  if (!picked.length) return { error: '请先选择要处理的文件或文件夹', status: 400 };
  if (picked.length > 200) return { error: '单次最多处理 200 项，请分批操作', status: 400 };

  const plans = [];
  let renamedCount = 0;
  for (const item of picked) {
    if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path)) return { error: `路径无效：${item && item.path ? String(item.path).slice(0, 160) : '（空路径）'}`, status: 400 };
    const srcPath = path.resolve(item.path);
    const stat = await fs.stat(srcPath).catch(() => null);
    if (!stat) return { error: `文件不存在：${path.basename(srcPath)}`, status: 404 };
    const isDir = stat.isDirectory();
    if (isDir && isWithin(targetDir, srcPath)) return { error: `不能把「${path.basename(srcPath)}」放进它自己里面`, status: 400 };
    if (!isDir && path.dirname(srcPath).toLowerCase() === targetDir.toLowerCase()) return { error: `「${path.basename(srcPath)}」就在这个文件夹里`, status: 400 };
    if (isDir && path.dirname(srcPath).toLowerCase() === targetDir.toLowerCase()) return { error: `「${path.basename(srcPath)}」就在这个文件夹里`, status: 400 };
    if (plans.some((plan) => plan.srcPath.toLowerCase() === srcPath.toLowerCase())) continue;
    if (plans.some((plan) => plan.isDir && isWithin(srcPath, plan.srcPath))) continue; // 父文件夹已包含，跳过子项
    let destPath = path.join(targetDir, path.basename(srcPath));
    if (await fs.access(destPath).then(() => true, () => false)) {
      destPath = isDir ? await uniqueTargetDir(targetDir, path.basename(srcPath)) : await uniqueTargetPath(targetDir, path.basename(srcPath));
      renamedCount += 1;
    }
    plans.push({ srcPath, destPath, isDir });
  }
  if (!plans.length) return { error: '没有需要处理的项目', status: 400 };

  const operation = mode === 'move' ? { id: crypto.randomUUID(), kind: 'browse-move', targetDir, createdAt: new Date().toISOString(), status: 'running', files: [] } : null;
  if (operation) db.organizationMoves = [...(db.organizationMoves || []), operation];

  const mappings = [];
  const errors = [];
  let done = 0;
  let failed = 0;
  for (const plan of plans) {
    try {
      if (plan.isDir) {
        const before = (await listFolderFiles(plan.srcPath)).map((file) => file.relative);
        if (mode === 'move') {
          const failures = await moveDirectoryTree(plan.srcPath, plan.destPath);
          for (const reason of failures) { failed += 1; errors.push(reason); }
          if (failures.length) {
            const stillThere = new Set((await listFolderFiles(plan.srcPath)).map((file) => file.relative));
            for (const relative of before) if (!stillThere.has(relative)) mappings.push({ src: path.join(plan.srcPath, relative), dest: path.join(plan.destPath, relative) });
            continue;
          }
          for (const relative of before) mappings.push({ src: path.join(plan.srcPath, relative), dest: path.join(plan.destPath, relative) });
          done += 1;
        } else {
          const count = await copyDirectoryTree(plan.srcPath, plan.destPath);
          done += 1;
          for (const relative of before) mappings.push({ src: path.join(plan.srcPath, relative), dest: path.join(plan.destPath, relative), copyOnly: true, count });
        }
      } else {
        await fs.mkdir(path.dirname(plan.destPath), { recursive: true });
        if (mode === 'move') await moveFileAcrossVolumes(plan.srcPath, plan.destPath);
        else await copyFileSafely(plan.srcPath, plan.destPath);
        mappings.push({ src: plan.srcPath, dest: plan.destPath, copyOnly: mode === 'copy' });
        done += 1;
      }
    } catch (error) {
      failed += 1;
      errors.push(`${path.basename(plan.srcPath)}：${error.message}`);
    }
  }

  const touchedSources = new Set();
  for (const mapping of mappings) {
    if (mapping.copyOnly) {
      if ((db.assets || []).some((asset) => path.resolve(asset.path).toLowerCase() === mapping.dest.toLowerCase())) continue;
      const type = typeOf(mapping.dest);
      if (!type) continue;
      const stat = await fs.stat(mapping.dest).catch(() => null);
      db.assets.push(assetRecordFor(destSource, mapping.dest, stat, type));
      touchedSources.add(destSource.id);
      continue;
    }
    const asset = (db.assets || []).find((item) => path.resolve(item.path).toLowerCase() === mapping.src.toLowerCase());
    if (!asset) continue;
    const type = typeOf(mapping.dest) || asset.type;
    const stat = await fs.stat(mapping.dest).catch(() => null);
    const updated = assetRecordFor(destSource, mapping.dest, stat, type, asset);
    updated.organizationOwnerCategoryId = asset.organizationOwnerCategoryId;
    db.assets = (db.assets || []).map((item) => item.id === asset.id ? updated : item);
    updateAssetPathReferences(db, asset, updated);
    if (operation) operation.files.push({ assetId: asset.id, oldAsset: structuredClone(asset), oldSourceSnapshot: structuredClone(db.sources.find((source) => source.id === asset.sourceId) || {}), sourceId: asset.sourceId, targetPath: mapping.dest, newAssetId: updated.id, status: 'moved', error: null });
    touchedSources.add(destSource.id);
    const source = db.sources.find((item) => item.id === asset.sourceId);
    if (source) touchedSources.add(source.id);
    refreshRecognitionRunAfterAssetChange(db, asset.sourceId);
  }
  for (const sourceId of touchedSources) {
    const source = db.sources.find((item) => item.id === sourceId);
    if (source) recountSourceCounts(db, source);
  }
  rebuildFolders(db);
  // 文件夹被整体移走后，SMB 客户端仍可能把旧名字列举出来，先在原位置屏蔽。
  if (mode === 'move') {
    for (const plan of plans) {
      if (!plan.isDir) continue;
      const srcSource = (db.sources || []).find((source) => isWithin(plan.srcPath, source.path));
      if (srcSource) rememberDeletedDir(srcSource.id, path.relative(srcSource.path, plan.srcPath));
    }
  }
  if (operation) {
    operation.status = operation.files.length ? 'completed' : 'failed';
    operation.finishedAt = new Date().toISOString();
  }
  await saveDb(db);
  return { mode, operationId: operation?.id || null, targetDir, moved: mode === 'move' ? done : 0, copied: mode === 'copy' ? done : 0, failed, renamed: renamedCount, errors: errors.slice(0, 20), folder: path.basename(targetDir) };
}

function assetRecordFor(source, filePath, stat, type, previous = null) {
  const relative = path.relative(source.path, filePath);
  return {
    ...(previous || {}),
    id: id(filePath),
    path: filePath,
    relativePath: relative,
    folder: path.dirname(relative) === '.' ? '.' : path.dirname(relative),
    fileName: path.basename(filePath),
    type,
    extension: path.extname(filePath).toLowerCase(),
    size: stat?.size || previous?.size || 0,
    modifiedAt: stat?.mtime?.toISOString?.() || previous?.modifiedAt || new Date().toISOString(),
    sourceId: source.id,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    res.acceptGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    const db = await loadDb();
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/media') && !url.pathname.startsWith('/api/thumbnail') && !url.pathname.startsWith('/api/face-preview')) apiLog(`${new Date().toISOString()} ${req.method} ${url.pathname}${url.search}\n`);
    if (req.method === 'GET' && url.pathname === '/api/index') {
      // ETag 必须由「磁盘上的真实内容」决定：dbRevision 只是本进程内的计数器，重启后从 0 开始，
      // 拿它当版本号会让浏览器带着上一次（另一个进程）的 ETag 命中 304，界面于是长期显示旧索引
      // ——表现就是「跑完全量识别，人物视图还是旧分组 / 看不到某个人的分组」。
      let stamp = '';
      try { const st = await fs.stat(dataFile); stamp = `${Math.round(st.mtimeMs)}-${st.size}`; } catch { /* 索引还没落盘 */ }
      const tag = `"r${dbRevision}-${(db.assets || []).length}-${(db.people || []).length}-${(db.ignoredPeople || []).length}-${stamp}"`;
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { etag: tag, 'cache-control': 'no-cache' }); return res.end(); }
      const payloads = indexPayloads(db);
      const useGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
      const body = useGzip ? payloads.gzip : payloads.json;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, etag: tag, 'cache-control': 'no-cache', ...(useGzip ? { 'content-encoding': 'gzip' } : {}) });
      return res.end(body);
    }
    if (req.method === 'GET' && url.pathname === '/api/inference/status') return json(res, 200, inference.status());
    // 轻量版本探针：前端轮询它判断索引是否变化，变化了再拉整包索引；
    // 只有几百字节，避免为了“自动发现外部新增文件”反复下载 7MB 索引。
    if (req.method === 'GET' && url.pathname === '/api/version') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({
        revision: dbRevision,
        assetCount: (db.assets || []).length,
        sources: (db.sources || []).map((source) => ({ id: source.id, scannedAt: source.scannedAt || null, counts: source.counts || null })),
      }));
    }
    // 关于：版本号、运行环境、数据位置，供「关于」对话框展示
    if (req.method === 'GET' && url.pathname === '/api/about') {
      const status = inference.status();
      const db = await loadDb();
      const clipModel = path.join(root, '..', 'models', 'clip-vision-quantized.onnx');
      const prototypes = path.join(DATA, 'clip-text-prototypes-v2.json');
      return json(res, 200, {
        product: '拾光撷影',
        version: APP_VERSION,
        runtime: status.runtime,
        python: status.python ? path.basename(path.dirname(status.python)) + '/' + path.basename(status.python) : null,
        models: {
          face: Boolean(status.models?.yunet && status.models?.sface),
          clip: fsSync.existsSync(clipModel),
          prototypes: fsSync.existsSync(prototypes),
        },
        electron: process.env.SGY_ELECTRON_VERSION || null,
        chrome: process.env.SGY_CHROME_VERSION || null,
        node: process.versions.node,
        dataDir: DATA,
        port,
        sources: (db.sources || []).length,
        assets: (db.assets || []).length,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/about/open-data') {
      try { await openWithSystem(DATA); return json(res, 200, { opened: true, path: DATA }); }
      catch (error) { return json(res, 500, { opened: false, error: error.message }); }
    }
    // 版本更新检测：只查 GitHub 最新 Release，发现新版本时前端直接跳到发布页，不在程序内下载。
    if (req.method === 'GET' && url.pathname === '/api/update/check') {
      const force = url.searchParams.get('force') === '1';
      if (!force && updateCache.payload && Date.now() - updateCache.at < UPDATE_CACHE_MS) return json(res, 200, updateCache.payload);
      try {
        const release = await fetchLatestRelease();
        const latest = String(release.tag_name || release.name || '').replace(/^v/i, '');
        const payload = {
          current: APP_VERSION,
          latest: latest || null,
          hasUpdate: Boolean(latest) && compareVersion(latest, APP_VERSION) > 0,
          url: release.html_url || UPDATE_RELEASES_PAGE,
          name: release.name || release.tag_name || null,
          publishedAt: release.published_at || null,
          checkedAt: new Date().toISOString(),
        };
        updateCache = { at: Date.now(), payload };
        return json(res, 200, payload);
      } catch (error) {
        // 网络受限时也要给前端一个可读的结果，不能让它一直转圈。
        return json(res, 200, { current: APP_VERSION, latest: null, hasUpdate: false, url: UPDATE_RELEASES_PAGE, error: error.message, checkedAt: new Date().toISOString() });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/recognition/live') {
      // 识别进行中的实时人物分组：结构同 db.people（多一个 partial 标记），前端直接当人物列表渲染。
      const sourceId = url.searchParams.get('sourceId') || '';
      const running = [...jobs.values()].find((job) => job.kind === 'recognize' && (!sourceId || job.sourceId === sourceId) && (job.status === 'running' || job.status === 'queued'));
      const snapshot = sourceId ? liveRecognition.get(sourceId) : null;
      if (!running || !snapshot) {
        if (sourceId && !running) liveRecognition.delete(sourceId);
        return json(res, 200, { sourceId, status: running ? (running.status === 'queued' ? 'queued' : 'warming') : 'none', people: [] });
      }
      return json(res, 200, { status: 'running', jobId: running.id, ...snapshot });
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      const sourceId = url.searchParams.get('sourceId');
      const matching = [...jobs.values()].filter((job) => !sourceId || job.sourceId === sourceId).sort((left, right) => right.startedAt.localeCompare(left.startedAt));
      return json(res, 200, { jobs: matching.map(jobSnapshot), queue: queueSnapshot() });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/api/jobs/'.length));
      const job = jobs.get(jobId);
      if (!job) return json(res, 404, { error: '任务不存在或已过期' });
      return json(res, 200, jobSnapshot(job));
    }
    if (req.method === 'GET' && url.pathname === '/api/drives') {
      return json(res, 200, await logicalDriveTypes());
    }
    if (req.method === 'GET' && url.pathname === '/api/ui-settings') {
      try {
        const raw = JSON.parse(await fs.readFile(uiSettingsFile, 'utf8'));
        const settings = {};
        for (const key of uiSettingKeys) if (raw && raw[key] !== undefined) settings[key] = raw[key];
        return json(res, 200, settings);
      } catch { return json(res, 200, {}); }
    }
    if (req.method === 'POST' && url.pathname === '/api/ui-settings') {
      const value = await body(req);
      try {
        let current = {};
        try { current = JSON.parse(await fs.readFile(uiSettingsFile, 'utf8')) || {}; } catch { current = {}; }
        for (const key of uiSettingKeys) if (value && value[key] !== undefined) current[key] = value[key];
        await fs.mkdir(path.dirname(uiSettingsFile), { recursive: true });
        await fs.writeFile(uiSettingsFile, JSON.stringify(current, null, 2), 'utf8');
        return json(res, 200, current);
      } catch (error) { return json(res, 500, { error: `保存界面设置失败：${error.message}` }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/select-folder') {
      try {
        const value = await body(req);
        const description = value.purpose === 'organize' ? '选择人物整理的目标根目录' : value.purpose === 'browse' ? '选择移动或复制的目标文件夹' : '选择要扫描的图片或视频文件夹';
        const initialPath = (value.initialPath && typeof value.initialPath === 'string') ? value.initialPath : null;
        const picked = await pickFolder(description, initialPath);
        const reason = picked.path ? 'selected' : picked.code === 1 ? 'cancelled' : picked.code === 0 ? 'empty' : 'error';
        apiLog(`  select-folder: ${reason}${picked.path ? ` path=${picked.path}` : ''}\n`);
        return json(res, 200, { path: picked.path || null, reason });
      } catch (error) { return json(res, 500, { error: `打开文件夹选择器失败: ${error.message}` }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/person/faces') {
      // 供“疑似同一人”对比时看大图：按人脸尺寸与置信度挑更清晰的几张。
      const personId = url.searchParams.get('personId') || '';
      const limit = Math.max(1, Math.min(12, Number(url.searchParams.get('limit') || 8)));
      const person = (db.people || []).find((item) => item.id === personId);
      if (!person) return json(res, 404, { error: '人物记录不存在' });
      const quality = (face) => {
        const box = Array.isArray(face.box) ? face.box : [];
        const side = Math.min(Number(box[2]) || 0, Number(box[3]) || 0);
        return side * (0.5 + Math.min(1, Number(face.score) || 0));
      };
      const seen = new Set();
      const faces = [];
      for (const face of [...(person.hits || [])].sort((a, b) => quality(b) - quality(a))) {
        if (!face.path || !Array.isArray(face.box) || face.box.length !== 4) continue;
        const key = `${String(face.path).toLowerCase()}|${face.box.map((v) => Math.round(Number(v) || 0)).join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        faces.push({ path: face.path, box: face.box, frameIndex: face.frameIndex ?? null, score: face.score ?? null, folder: face.folder || '' });
        if (faces.length >= limit) break;
      }
      return json(res, 200, { personId, name: person.name, faceCount: person.faceCount || faces.length, folders: person.folders || [], faces });
    }
    if (req.method === 'GET' && url.pathname === '/api/person/folders') {
      const personId = url.searchParams.get('personId') || '';
      const type = url.searchParams.get('type') || 'all';
      const person = (db.people || []).find((item) => item.id === personId) || (db.ignoredPeople || []).find((item) => (item.personId || item.id) === personId);
      if (!person) return json(res, 404, { error: '人物记录不存在' });
      return json(res, 200, personFolderSummary(db, person, type));
    }
    if (req.method === 'POST' && url.pathname === '/api/files/transfer') {
      const value = await body(req);
      try {
        const result = await transferEntries(db, value);
        const status = result.error ? (result.status || 400) : 200;
        apiLog(`  files/transfer: mode=${value.mode || 'move'} target=${value.targetDir || ''} items=${(value.items || []).length} result=${result.error || 'ok'} moved=${result.moved ?? 0} copied=${result.copied ?? 0} failed=${result.failed ?? 0}\n`);
        return json(res, status, result.error ? result : { ...result, db: publicDb(db) });
      } catch (error) {
        apiLog(`  files/transfer error: ${error.message}\n`);
        return json(res, 500, { error: error.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/person/transfer') {
      const value = await body(req);
      const person = (db.people || []).find((item) => item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物记录不存在' });
      const scope = value.scope === 'folders' ? 'folders' : 'photos';
      const mode = value.mode === 'copy' ? 'copy' : 'move';
      try {
        let result;
        if (scope === 'folders') result = await transferFolders(db, { ...value, mode });
        else if (mode === 'copy') result = await copyPersonPhotos(db, value);
        else {
          const idSet = new Set(scopedAssetIds(person, folderScope(db)));
          const assetIds = [...idSet].filter((assetId) => (db.assets || []).some((asset) => asset.id === assetId));
          if (!assetIds.length) return json(res, 400, { error: '该人物没有可移动的照片' });
          result = await executeOrganization(db, { assetIds, targetRoot: value.targetRoot, assignments: Object.fromEntries(assetIds.map((assetId) => [assetId, person.id])), flat: true, reuseExisting: [] });
        }
        const status = result.status && typeof result.status === 'number' ? result.status : result.error ? 500 : 200;
        apiLog(`  person/transfer: scope=${scope} mode=${mode} person=${person.name || person.id} folders=${(value.folders || []).length} result=${result.error || 'ok'} moved=${result.moved ?? 0} copied=${result.copied ?? 0} skipped=${result.skipped ?? 0} failed=${result.failed ?? 0}\n`);
        return json(res, status, result.error ? result : { ...result, db: publicDb(db) });
      } catch (error) {
        apiLog(`  person/transfer error: ${error.message}\n`);
        return json(res, 500, { error: error.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') { const value = await body(req); db.settings.includeFolderOnMatch = Boolean(value.includeFolderOnMatch); await saveDb(db); return json(res, 200, db.settings); }
    if (req.method === 'POST' && url.pathname === '/api/organization/preview') {
      const value = await body(req); const plan = await inspectOrganizationRequest(db, value);
      if (plan.error) return json(res, plan.status, { error: plan.error });
      return json(res, 200, plan);
    }
    if (req.method === 'POST' && url.pathname === '/api/organization/create-folder') {
      const value = await body(req); const result = await createOrganizationFolder(db, value);
      return json(res, result.status || (result.error ? 500 : 200), result);
    }
    if (req.method === 'POST' && url.pathname === '/api/organization/move') {
      const value = await body(req); apiLog(`  move body: assets=${(value.assetIds || []).length} target=${value.targetRoot || ''}\n`); const result = await executeOrganization(db, value);
      const status = result.status && typeof result.status === 'number' ? result.status : result.error ? 500 : 200;
      apiLog(`  move result: status=${status} moved=${(result.moved || []).length} failed=${(result.failed || []).length} err=${result.error || ''}\n`);
      return json(res, status, result.error ? result : { ...result, db: publicDb(db) });
    }
    if (req.method === 'POST' && url.pathname === '/api/organize/all/preview') {
      const value = await body(req);
      if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return json(res, 400, { error: '请选择有效的目标根目录' });
      const targetRoot = path.resolve(value.targetRoot);
      if (!(await fs.stat(targetRoot).then((stat) => stat.isDirectory(), () => false))) return json(res, 400, { error: '目标根目录不存在或不是文件夹' });
      const plan = planAllOrganization(db, targetRoot);
      const people = [];
      const totals = { people: 0, assets: 0, hits: 0, extras: 0, conflicts: 0, skipped: 0 };
      for (const group of plan.people) {
        if (group.skippedReason) {
          people.push({ personId: group.personId, name: group.name, folderPath: group.folderPath, hitCount: 0, extraCount: 0, total: 0, conflictCount: 0, skippedReason: group.skippedReason });
          totals.skipped += 1;
          continue;
        }
        let conflictCount = 0;
        for (const item of group.items) {
          if (!item.alreadyThere && await fs.access(item.targetPath).then(() => true, () => false)) conflictCount += 1;
        }
        people.push({ personId: group.personId, name: group.name, folderPath: group.folderPath, hitCount: group.hitCount, extraCount: group.extraCount, total: group.total, conflictCount, skippedReason: null });
        totals.people += 1; totals.assets += group.total; totals.hits += group.hitCount; totals.extras += group.extraCount; totals.conflicts += conflictCount;
      }
      return json(res, 200, { targetRoot, people, totals });
    }
    if (req.method === 'POST' && url.pathname === '/api/organize/all') {
      const value = await body(req);
      if (typeof value.targetRoot !== 'string' || !value.targetRoot || !path.isAbsolute(value.targetRoot)) return json(res, 400, { error: '请选择有效的目标根目录' });
      const targetRoot = path.resolve(value.targetRoot);
      if (!(await fs.stat(targetRoot).then((stat) => stat.isDirectory(), () => false))) return json(res, 400, { error: '目标根目录不存在或不是文件夹' });
      const mode = value.mode === 'copy' ? 'copy' : 'move';
      if (mode === 'copy') {
        const results = await copyAllOrganization(db, targetRoot);
        apiLog(`  organize/all copy: copied=${results.copied.length} skipped=${results.skipped.length} failed=${results.failed.length} target=${targetRoot}\n`);
        return json(res, 200, { mode: 'copy', ...results, db: publicDb(db) });
      }
      const ignoredEntries = db.ignoredPeople || [];
      const results = { moved: [], skipped: [], failed: [] };
      const scope = folderScope(db);
      for (const person of (db.people || [])) {
        if (ignoredPersonMatch(person, ignoredEntries)) continue;
        const assetIds = [...new Set(scopedAssetIds(person, scope).filter((id) => (db.assets || []).some((a) => a.id === id)))];
        if (!assetIds.length) { results.skipped.push({ personId: person.id, name: person.name, reason: '没有可移动的媒体' }); continue; }
        const folderPath = path.resolve(targetRoot, person.name || '待确认人物');
        if (await fs.stat(folderPath).then((stat) => stat.isDirectory(), () => false)) { results.skipped.push({ personId: person.id, name: person.name, reason: '文件夹已存在' }); continue; }
        try {
          const moved = await executeOrganization(db, { assetIds, targetRoot, assignments: Object.fromEntries(assetIds.map((id) => [id, person.id])), reuseExisting: [] });
          if (moved.error) results.failed.push({ personId: person.id, name: person.name, error: moved.error });
          else results.moved.push({ personId: person.id, name: person.name, moved: (moved.moved || []).length, skipped: (moved.skipped || []).length, failed: (moved.failed || []).length });
        } catch (error) { results.failed.push({ personId: person.id, name: person.name, error: error.message }); }
      }
      await saveDb(db);
      apiLog(`  organize/all move: moved=${results.moved.length} skipped=${results.skipped.length} failed=${results.failed.length} target=${targetRoot}\n`);
      return json(res, 200, { mode: 'move', ...results, db: publicDb(db) });
    }
    if (req.method === 'POST' && url.pathname === '/api/organization/undo') {
      const value = await body(req); if (!value.operationId) return json(res, 400, { error: '缺少整理操作编号' });
      const result = await undoOrganization(db, String(value.operationId));
      return json(res, result.status && typeof result.status === 'number' ? result.status : result.error ? 500 : 200, result.error ? result : { ...result, db: publicDb(db) });
    }
    if (req.method === 'POST' && url.pathname === '/api/people/auto-name') {
      // 对现有识别结果按文件夹名补命名，不重新跑人脸识别。
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      const people = (db.people || []).filter((person) => personBelongsToSource(person, sourceId, db.assets));
      if (value.dry) return json(res, 200, { sourceId, dry: true, wouldName: previewAutoNames(people, db, sourceId) });
      const named = autoNamePeople(people, db, sourceId);
      if (named.length) await saveDb(db);
      apiLog(`  people/auto-name: source=${sourceId} named=${named.length}\n`);
      return json(res, 200, { sourceId, named: named.length, items: named, db: publicDb(db) });
    }
    if (req.method === 'POST' && url.pathname === '/api/person/rename') {
      const value = await body(req); const name = String(value.name || '').trim();
      if (!value.personId || !name) return json(res, 400, { error: '人物编号和名称不能为空' });
      const person = db.people.find((item) => item.id === value.personId) || db.ignoredPeople.find((item) => item.personId === value.personId || item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物不存在' });
      const oldName = person.name;
      const inPeople = db.people.some((item) => item.id === person.id);
      const untitled = /^待确认人物\s*\d*$/.test(name);
      // 同一文件源内已有同名分组：把当前组并入已有组（保留已有组的 id/名字/锚点），不再生成第二个同名壳。
      const owner = inPeople && !untitled
        ? (db.people || [])
            .filter((item) => item.id !== person.id && item.name === name && personBelongsToSource(item, person.sourceId, db.assets || []))
            .sort((a, b) => (b.assetIds || []).length - (a.assetIds || []).length)[0]
        : null;
      if (owner) {
        if (activeJobForSource(person.sourceId)) return json(res, 409, { error: '人脸识别正在进行，请完成后再合并人物' });
        absorbPerson(owner, person);
        db.people = (db.people || []).filter((item) => item.id !== person.id);
        db.organizationFolders = (db.organizationFolders || []).filter((binding) => binding.personId !== person.id);
        refreshRecognitionRunAfterAssetChange(db, person.sourceId);
        if (db.recognitionRuns?.[person.sourceId]) {
          db.recognitionRuns[person.sourceId] = { ...db.recognitionRuns[person.sourceId], peopleCount: (db.people || []).filter((item) => personBelongsToSource(item, person.sourceId, db.assets || [])).length, stale: true, staleReason: '人物已合并，建议重新执行人脸识别以应用过滤规则' };
        }
        await saveDb(db);
        dbRevision += 1;
        apiLog(`  person/rename: 同名并入 ${owner.name} <- ${oldName} (${person.id})\n`);
        return json(res, 200, { ...publicDb(db), mergedInto: { id: owner.id, name: owner.name, assets: (owner.assetIds || []).length } });
      }
      person.name = name;
      // 用户手动改名后，这组不再受「按文件夹自动命名」影响
      person.nameSource = 'manual';
      delete person.nameShare;
      try {
        await saveDb(db);
        return json(res, 200, { ...publicDb(db), person });
      } catch (error) {
        person.name = oldName;
        return json(res, 409, { error: `人物重命名失败：${error.message}` });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/person/unanchor') {
      const value = await body(req);
      if (!value.personId) return json(res, 400, { error: '人物编号不能为空' });
      const person = (db.people || []).find((item) => item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物不存在或已被忽略' });
      const isNamed = person.name && !/^待确认人物\s*\d+$/.test(String(person.name));
      const isAnchor = isNamed || (Array.isArray(person.mergedIds) && person.mergedIds.length > 0);
      if (!isAnchor) return json(res, 400, { error: '这不是已命名或合并的分组，无需撤销' });
      if (activeJobForSource(person.sourceId)) return json(res, 409, { error: '人脸识别正在进行，请完成后再操作' });
      const oldName = person.name;
      const oldNameSource = person.nameSource;
      const oldMergedIds = Array.isArray(person.mergedIds) ? [...person.mergedIds] : [];
      const oldNameShare = person.nameShare;
      const oldNameFolder = person.nameFolder;
      const oldPendingRebuild = person.pendingRebuild === true;
      const match = /-person-(\d+)$/.exec(String(person.id || ''));
      person.name = match ? `待确认人物 ${match[1]}` : '待确认人物';
      delete person.nameSource;
      person.mergedIds = [];
      delete person.nameShare;
      delete person.nameFolder;
      // 撤销命名：标记为待重建，下次增量识别会把该组素材重新纳入聚类，而不是保留旧壳。
      person.pendingRebuild = true;
      try {
        await saveDb(db);
        return json(res, 200, { ...publicDb(db), person });
      } catch (error) {
        person.name = oldName;
        if (oldNameSource) person.nameSource = oldNameSource; else delete person.nameSource;
        person.mergedIds = oldMergedIds;
        if (oldNameShare != null) person.nameShare = oldNameShare; else delete person.nameShare;
        if (oldNameFolder) person.nameFolder = oldNameFolder; else delete person.nameFolder;
        if (oldPendingRebuild) person.pendingRebuild = true; else delete person.pendingRebuild;
        return json(res, 409, { error: `撤销命名失败：${error.message}` });
      }
    }
    if (req.method === 'POST' && (url.pathname === '/api/person/ignore' || url.pathname === '/api/person/exclude')) {
      const value = await body(req);
      if (!value.personId) return json(res, 400, { error: '人物编号不能为空' });
      const person = (db.people || []).find((item) => item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物不存在或已经被忽略' });
      const source = (db.sources || []).find((item) => item.id === person.sourceId);
      if (!source) return json(res, 404, { error: '人物所属文件源不存在' });
      if (activeJobForSource(source.id)) return json(res, 409, { error: '人脸识别正在进行，请完成后再忽略人物' });
      const ignoredPerson = {
        id: `ignored-${source.id}-${person.id}`,
        personId: person.id,
        sourceId: person.sourceId,
        name: person.name || '待确认人物',
        faceCount: Number(person.faceCount || person.hits?.length || 0),
        folders: foldersOfPerson(person, personFolderIndex(db.assets || [])),
        hits: person.hits || [],
        faceKeys: [...new Set((person.hits || []).map(faceKey))],
        centroid: Array.isArray(person.centroid) ? person.centroid : null,
        assetIds: [...new Set(person.assetIds || [])],
        representativeAssetId: person.representativeAssetId,
        representativePath: person.representativePath,
        representativeBox: person.representativeBox,
        representativeFrameIndex: person.representativeFrameIndex,
        ignoredAt: new Date().toISOString(),
      };
      db.ignoredPeople = [
        ...(db.ignoredPeople || []).filter((item) => !(item.sourceId === ignoredPerson.sourceId && (item.personId === ignoredPerson.personId || item.id === ignoredPerson.id))),
        ignoredPerson,
      ];
      db.people = (db.people || []).filter((item) => item.id !== person.id);
      refreshRecognitionRunAfterAssetChange(db, source.id);
      if (db.recognitionRuns?.[source.id]) {
        db.recognitionRuns[source.id] = { ...db.recognitionRuns[source.id], peopleCount: (db.people || []).filter((item) => personBelongsToSource(item, source.id, db.assets || [])).length, stale: true, staleReason: '人物候选已忽略，建议重新执行人脸识别以应用过滤规则' };
      }
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), ignored: true, ignoredPerson });
    }
    // 按素材排除误识别：只把指定照片/视频帧从该人物分组中排除，人物和其余照片保持不变；
    // 被移出的人脸位置记入 excludedFaces，重新识别时不会再聚回这个人物。
    if (req.method === 'POST' && url.pathname === '/api/person/assets/exclude') {
      const value = await body(req);
      if (!value.personId) return json(res, 400, { error: '人物编号不能为空' });
      const person = (db.people || []).find((item) => item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物不存在或已经被忽略' });
      const source = (db.sources || []).find((item) => item.id === person.sourceId);
      if (!source) return json(res, 404, { error: '人物所属文件源不存在' });
      const targetIds = new Set((Array.isArray(value.assetIds) ? value.assetIds : []).map(String).filter(Boolean));
      if (!targetIds.size) return json(res, 400, { error: '要排除的照片不能为空' });
      if (activeJobForSource(source.id)) return json(res, 409, { error: '人脸识别正在进行，请完成后再排除照片' });
      const result = excludePersonAssets(db, person, targetIds);
      if (!result.removedAssets.length) return json(res, 409, { error: '这些照片已经不在该人物下' });
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), excluded: result.dropped, removedAssets: result.removedAssets.length, removedPerson: result.removedPerson, person: result.person });
    }
    // 按文件夹排除：把该人物在指定文件夹（含其子目录）下命中的素材整体从分组中排除。
    if (req.method === 'POST' && url.pathname === '/api/person/folders/exclude') {
      const value = await body(req);
      if (!value.personId) return json(res, 400, { error: '人物编号不能为空' });
      const person = (db.people || []).find((item) => item.id === value.personId);
      if (!person) return json(res, 404, { error: '人物不存在或已经被忽略' });
      const source = (db.sources || []).find((item) => item.id === person.sourceId);
      if (!source) return json(res, 404, { error: '人物所属文件源不存在' });
      if (activeJobForSource(source.id)) return json(res, 409, { error: '人脸识别正在进行，请完成后再排除文件夹' });
      const folder = String(value.folder ?? '').replace(/[\\/]+$/, '') || '.';
      if (!folder) return json(res, 400, { error: '要排除的文件夹不能为空' });
      const targetIds = new Set(
        (person.hits || []).filter((hit) => folderWithin(hit.folder || '.', folder)).map((hit) => String(hit.assetId))
      );
      if (!targetIds.size) return json(res, 409, { error: '该文件夹已经不在该人物分组下' });
      const result = excludePersonAssets(db, person, targetIds);
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), excluded: result.dropped, removedAssets: result.removedAssets.length, removedPerson: result.removedPerson, folder, person: result.person });
    }
    // 单组重新识别：只对该分组名下素材的人脸重新聚类，把混进来的别人拆出来；
    // 最大簇回写原分组（保留命名/锚点），其余簇先与全库比对，同人并入已有组，否则新建待确认人物。
    if (req.method === 'POST' && url.pathname === '/api/person/recluster') {
      const value = await body(req);
      const ids = Array.isArray(value.personIds) ? value.personIds.filter(Boolean) : (value.personId ? [value.personId] : []);
      if (!ids.length) return json(res, 400, { error: '人物编号不能为空' });
      const picked = (db.people || []).filter((item) => ids.includes(item.id));
      if (!picked.length) return json(res, 404, { error: '人物不存在或已被忽略' });
      const sourceId = picked[0].sourceId;
      if (picked.some((p) => p.sourceId !== sourceId)) return json(res, 400, { error: '只能在同一文件源内批量重新识别' });
      const source = (db.sources || []).find((item) => item.id === sourceId);
      if (!source) return json(res, 404, { error: '人物所属文件源不存在' });
      if (activeJobForSource(sourceId)) return json(res, 409, { error: '人脸识别正在进行，请完成后再操作' });

      const total = picked.reduce((sum, p) => sum + (p.assetIds || []).length, 0);
      const jobId = `${sourceId}-recluster-${crypto.randomUUID().slice(0, 8)}`;
      const job = {
        id: jobId, sourceId, kind: 'recluster', label: '重新识别',
        total, processed: 0, errors: 0, current: '',
        message: '重新识别已排队', status: 'queued', personIds: ids, personName: picked.map((p) => p.name || '待确认人物').join('、'),
      };
      const queued = enqueueJob(job, () => runReclusterJob(job, ids));
      return json(res, 202, { jobId, personIds: ids, status: job.status, total: job.total, ...queued });
    }
    if (req.method === 'POST' && url.pathname === '/api/person/ignore-low') {
      const value = await body(req);
      // 过滤口径是「图片张数」：同一个人至少要出现在 N 张图里才算有识别价值，
      // 单张合影里的一堆路人不再单独占位（旧参数 maxFaces 保留兼容）。
      const maxFaces = Number(value.maxMedia ?? value.maxFaces);
      if (!Number.isInteger(maxFaces) || maxFaces < 1) return json(res, 400, { error: '无效的过滤阈值' });
      const targets = (db.people || []).filter((item) => new Set((item.assetIds || []).length ? item.assetIds : (item.hits || []).map((hit) => hit.assetId)).size < maxFaces);
      let count = 0;
      for (const person of targets) {
        const source = (db.sources || []).find((item) => item.id === person.sourceId);
        if (!source || activeJobForSource(source.id)) continue;
        const ignoredPerson = {
          id: `ignored-${source.id}-${person.id}`, personId: person.id, sourceId: person.sourceId, name: person.name || '待确认人物',
          faceCount: Number(person.faceCount || person.hits?.length || 0), folders: foldersOfPerson(person, personFolderIndex(db.assets || [])),
          hits: person.hits || [], faceKeys: [...new Set((person.hits || []).map(faceKey))], centroid: Array.isArray(person.centroid) ? person.centroid : null,
          assetIds: [...new Set(person.assetIds || [])], representativeAssetId: person.representativeAssetId, representativePath: person.representativePath,
          representativeBox: person.representativeBox, representativeFrameIndex: person.representativeFrameIndex, ignoredAt: new Date().toISOString(),
        };
        db.ignoredPeople = [...(db.ignoredPeople || []).filter((item) => !(item.sourceId === ignoredPerson.sourceId && (item.personId === ignoredPerson.personId || item.id === ignoredPerson.id))), ignoredPerson];
        db.people = (db.people || []).filter((item) => item.id !== person.id);
        count++;
      }
      await saveDb(db);
      apiLog(`  ignore-low: maxMedia=${maxFaces} ignored=${count}\n`);
      return json(res, 200, { ...publicDb(db), ignored: count });
    }
    if (req.method === 'GET' && url.pathname === '/api/people/suggestions') {      // 疑似同一人：只列出“相似但没到自动合并线”的分组对，交给用户决定，不自动改数据。
      const sourceId = url.searchParams.get('sourceId') || '';
      const limit = Math.max(1, Math.min(60, Number(url.searchParams.get('limit') || 20)));
      // 候选下限从「质心 0.46」改成「综合相似度 0.50」：质心会把多张脸平均掉，
      // 0.46 起的一大片其实只是「都是东亚人脸」的基线相似度，不是同一人。
      const minScore = Number(url.searchParams.get('min') || 0.50);
      const maxScore = Number(url.searchParams.get('max') || 0.60);
      const floor = Number(url.searchParams.get('floor') || Math.max(0.40, minScore - 0.10));
      const people = (db.people || []).filter((person) => !sourceId || personBelongsToSource(person, sourceId, db.assets || []));
      const embeddingIndex = await faceEmbeddingsByPath();
      // 预计算每个分组的代表脸与质心，避免两两配对时重复读缓存。
      const profiles = new Map();
      for (const person of people) {
        if (!Array.isArray(person.centroid) || !person.centroid.length) continue;
        const reps = personFaceVectors(embeddingIndex, person, 8);
        const centroid = personCentroidFromFaces(reps, person.centroid);
        if (!centroid) continue;
        profiles.set(person.id, { person, reps, centroid });
      }
      const list = [...profiles.values()];
      const scored = [];
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (list[i].person.sourceId !== list[j].person.sourceId) continue;
          // 任一分组在缓存里找不到人脸向量时，只剩质心可比，证据太弱，直接跳过。
          if (!list[i].reps.length || !list[j].reps.length) continue;
          const result = suggestionScore(list[i], list[j]);
          if (!Number.isFinite(result.score) || result.score < floor) continue;
          scored.push({ a: list[i], b: list[j], ...result });
        }
      }
      // 互为最佳匹配：A 最像 B、B 也最像 A 才算数。单边「最像」大多是大众脸撞车。
      const bestOf = new Map();
      for (const item of scored) {
        const raise = (from, to, value) => { const cur = bestOf.get(from); if (!cur || value > cur.score) bestOf.set(from, { to, score: value }); };
        raise(item.a.person.id, item.b.person.id, item.score);
        raise(item.b.person.id, item.a.person.id, item.score);
      }
      const mutual = (item) => bestOf.get(item.a.person.id)?.to === item.b.person.id && bestOf.get(item.b.person.id)?.to === item.a.person.id;
      const candidates = scored
        .filter((item) => item.score >= minScore && item.score < maxScore)
        .map((item) => ({ ...item, mutual: mutual(item) }))
        .sort((x, y) => y.score - x.score);
      const folderIndex = personFolderIndex(db.assets || []);
      const foldersFull = (person) => foldersOfPerson(person, folderIndex);
      const brief = (person, face) => ({
        id: person.id, name: person.name, faceCount: person.faceCount || 0, sourceId: person.sourceId,
        representativeAssetId: person.representativeAssetId, representativePath: person.representativePath,
        representativeBox: person.representativeBox, representativeFrameIndex: person.representativeFrameIndex,
        assetIds: (person.assetIds || []).slice(0, 3),
        folders: foldersFull(person).slice(0, 4), folderCount: foldersFull(person).length,
        assetCount: (person.assetIds || []).length,
        // 真正贡献这个分数的脸，界面对照时直接显示这两张，而不是分组的代表脸。
        facePath: face?.path || '', faceBox: face?.box || null, faceFrameIndex: face?.frameIndex ?? null,
      });
      const rows = candidates.slice(0, limit).map((item) => {
        const foldersA = new Set(foldersFull(item.a.person)); const foldersB = new Set(foldersFull(item.b.person));
        const sharedFolders = [...foldersA].filter((folder) => foldersB.has(folder)).length;
        const bestFaceA = item.best.faceA; const bestFaceB = item.best.faceB;
        return {
          a: brief(item.a.person, bestFaceA), b: brief(item.b.person, bestFaceB),
          score: Math.round(item.score * 1000) / 1000,
          centroidScore: Math.round(item.centroid * 1000) / 1000,
          faceScore: Math.round(item.best.score * 1000) / 1000,
          mutual: item.mutual,
          // high：互为最佳且分数够高；weak：只是进了候选池，多数不是同一人。
          verdict: item.mutual && item.score >= 0.52 ? 'high' : (item.mutual ? 'medium' : 'weak'),
          sharedFolders,
        };
      });
      return json(res, 200, { pairs: rows, scanned: list.length, candidates: candidates.length, minScore, maxScore });
    }
    if (req.method === 'POST' && url.pathname === '/api/people/merge') {
      const value = await body(req);
      const { sourceId, targetPersonId, mergeIds } = value;
      if (!sourceId || !targetPersonId || !Array.isArray(mergeIds) || mergeIds.length === 0) return json(res, 400, { error: '参数不完整：需要文件源、目标人物和待合并人物列表' });
      const people = (db.people || []).filter((item) => item.sourceId === sourceId);
      const target = people.find((item) => item.id === targetPersonId);
      if (!target) return json(res, 404, { error: '目标人物不存在' });
      const toMerge = people.filter((item) => mergeIds.includes(item.id) && item.id !== targetPersonId);
      if (toMerge.length === 0) return json(res, 400, { error: '没有可合并的人物' });
      if (activeJobForSource(sourceId)) return json(res, 409, { error: '人脸识别正在进行，请完成后再合并人物' });
      const all = [target, ...toMerge];
      const assetIds = [...new Set(all.flatMap((p) => p.assetIds || []))];
      const folders = [...new Set(all.flatMap((p) => p.folders || p.hits?.map((hit) => hit.folder).filter(Boolean) || []))];
      const hits = all.flatMap((p) => p.hits || []);
      const faceCount = all.reduce((sum, p) => sum + Number(p.faceCount || p.hits?.length || 0), 0);
      // 质心按各人物人脸数加权平均，后续聚类/相似度继续可用。
      let centroid = target.centroid || toMerge[0]?.centroid || null;
      const withCentroid = all.filter((p) => Array.isArray(p.centroid));
      if (withCentroid.length === all.length && all.length > 0 && new Set(withCentroid.map((p) => p.centroid.length)).size === 1 && withCentroid[0].centroid.length > 0) {
        const dim = withCentroid[0].centroid.length;
        const weights = all.map((p) => Math.max(1, Number(p.faceCount || p.hits?.length || 0)));
        const totalWeight = weights.reduce((a, b) => a + b, 0);
        centroid = Array.from({ length: dim }, (_, i) => all.reduce((sum, p, idx) => sum + (p.centroid[i] * weights[idx]), 0) / totalWeight);
      }
      const merged = {
        ...target,
        assetIds,
        folders,
        hits,
        faceCount,
        centroid,
        reps: pickRepresentatives(all.flatMap((p) => p.reps || []), 8),
        mergedIds: [...new Set([...toMerge.map((p) => p.id), ...(target.mergedIds || [])])],
      };
      // 合并时可指定分组名：多个人物重命名不一致时由用户统一输入。
      const mergedName = typeof value.name === 'string' ? value.name.trim() : '';
      if (mergedName) merged.name = mergedName;
      db.people = [...(db.people || []).filter((item) => item.sourceId !== sourceId || !mergeIds.includes(item.id)), merged];
      // 被合并人物的目录绑定一并移除，目标人物绑定保留。
      db.organizationFolders = (db.organizationFolders || []).filter((binding) => binding.personId === targetPersonId || !mergeIds.includes(binding.personId));
      refreshRecognitionRunAfterAssetChange(db, sourceId);
      if (db.recognitionRuns?.[sourceId]) {
        db.recognitionRuns[sourceId] = { ...db.recognitionRuns[sourceId], peopleCount: (db.people || []).filter((item) => personBelongsToSource(item, sourceId, db.assets || [])).length, stale: true, staleReason: '人物已手动合并，建议重新执行人脸识别以应用过滤规则' };
      }
      // 落盘放后台节流写：合并在内存改完即可返回。全库 42MB 序列化与网络盘写盘不阻塞本次交互，
      // 进程退出前 beforeExit 会兜底同步写一次；这里先把 revision 顶掉，让索引缓存失效，下次拉取拿到合并后结果。
      saveDb(db);
      dbRevision += 1;
      apiLog(`  people/merge: source=${sourceId} target=${targetPersonId} merged=${toMerge.map((p) => p.id).join(',') || 'none'}\n`);
      return json(res, 200, { ...publicDb(db), merged: true, mergedPerson: merged });
    }
    // 存量同名分组一次性归并：仅同一文件源内、按名字相同，并入素材最多的既有组；不跨源、不做人脸相似度校验。
    if (req.method === 'POST' && url.pathname === '/api/people/merge-duplicates') {
      const busy = (db.sources || []).some((source) => activeJobForSource(source.id));
      if (busy) return json(res, 409, { error: '人脸识别正在进行，请完成后再合并重复分组' });
      const groups = new Map();
      for (const person of db.people || []) {
        const name = String(person.name || '').trim();
        if (!name || /^待确认人物\s*\d+$/.test(name)) continue;
        const key = `${person.sourceId || ''}||${name}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(person);
      }
      const absorbedIds = new Set();
      const report = [];
      const touchedSources = new Set();
      for (const arr of groups.values()) {
        if (arr.length < 2) continue;
        arr.sort((a, b) => (b.assetIds || []).length - (a.assetIds || []).length);
        const target = arr[0];
        const absorbed = arr.slice(1);
        for (const other of absorbed) {
          absorbPerson(target, other);
          absorbedIds.add(other.id);
          touchedSources.add(target.sourceId);
        }
        report.push({
          name: target.name, sourceId: target.sourceId, target: target.id,
          targetAssets: (target.assetIds || []).length,
          absorbed: absorbed.map((other) => ({ id: other.id, assets: (other.assetIds || []).length })),
        });
      }
      if (absorbedIds.size) {
        db.people = (db.people || []).filter((person) => !absorbedIds.has(person.id));
        db.organizationFolders = (db.organizationFolders || []).filter((binding) => !absorbedIds.has(binding.personId));
        for (const sourceId of touchedSources) {
          refreshRecognitionRunAfterAssetChange(db, sourceId);
          if (db.recognitionRuns?.[sourceId]) {
            db.recognitionRuns[sourceId] = { ...db.recognitionRuns[sourceId], peopleCount: (db.people || []).filter((person) => personBelongsToSource(person, sourceId, db.assets || [])).length, stale: true, staleReason: '人物已合并，建议重新执行人脸识别以应用过滤规则' };
          }
        }
        await saveDb(db);
        dbRevision += 1;
      }
      apiLog(`  people/merge-duplicates: 归并 ${absorbedIds.size} 个分组到 ${report.length} 个同名组\n`);
      return json(res, 200, { ...publicDb(db), duplicateMerge: { groups: report.length, absorbed: absorbedIds.size, report } });
    }
    if (req.method === 'POST' && (url.pathname === '/api/person/unignore' || url.pathname === '/api/person/restore')) {
      const value = await body(req);
      if (!value.personId && !value.ignoredId) return json(res, 400, { error: '人物编号不能为空' });
      const ignoredPerson = (db.ignoredPeople || []).find((item) => item.id === value.ignoredId || item.personId === value.personId);
      if (!ignoredPerson) return json(res, 404, { error: '忽略记录不存在' });
      db.ignoredPeople = (db.ignoredPeople || []).filter((item) => item.id !== ignoredPerson.id);
      // 恢复时把候选重新放回人物列表，保留原命中媒体和预览信息，用户可继续重命名或再次忽略。
      const restored = {
        id: ignoredPerson.personId,
        name: ignoredPerson.name || '待确认人物',
        sourceId: ignoredPerson.sourceId,
        faceCount: ignoredPerson.faceCount || (ignoredPerson.hits || []).length || ignoredPerson.faceKeys?.length || 0,
        assetIds: ignoredPerson.assetIds || [],
        folders: ignoredPerson.folders || [],
        hits: ignoredPerson.hits || [],
        centroid: ignoredPerson.centroid || undefined,
        representativeAssetId: ignoredPerson.representativeAssetId,
        representativePath: ignoredPerson.representativePath,
        representativeBox: ignoredPerson.representativeBox,
        representativeFrameIndex: ignoredPerson.representativeFrameIndex,
      };
      // 重新识别后编号会重排，原 id 可能已经被另一组占用；这里按内容判断是否已存在同一组，
      // 已有就不重复插入，没有则换一个没被占用的编号，避免把别人的分组顶掉。
      const duplicate = db.people.find((item) => ignoredPersonMatch({ ...item, hits: item.hits || [] }, [ignoredPerson]));
      if (!duplicate) {
        const usedIds = new Set(db.people.map((item) => item.id));
        if (usedIds.has(restored.id)) {
          let nextIndex = db.people.reduce((max, item) => {
            const matched = /-person-(\d+)$/.exec(String(item.id || ''));
            return matched ? Math.max(max, Number(matched[1])) : max;
          }, 0) + 1;
          while (usedIds.has(`${ignoredPerson.sourceId}-person-${nextIndex}`)) nextIndex += 1;
          restored.id = `${ignoredPerson.sourceId}-person-${nextIndex}`;
        }
        db.people.push(restored);
      }
      // 恢复后候选数量和人脸数量应回到当前索引状态；同时清掉忽略操作留下的过期标记。
      refreshRecognitionRunAfterAssetChange(db, ignoredPerson.sourceId);
      if (db.recognitionRuns?.[ignoredPerson.sourceId]) {
        db.recognitionRuns[ignoredPerson.sourceId] = { ...db.recognitionRuns[ignoredPerson.sourceId], stale: false };
        delete db.recognitionRuns[ignoredPerson.sourceId].staleReason;
      }
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), ignored: false, restored: true, person: restored, ignoredPerson });
    }
    if (req.method === 'POST' && (url.pathname === '/api/file/rename' || url.pathname === '/api/asset/rename')) {
      const value = await body(req);
      const resolved = await resolveIndexedAsset(db, value);
      if (resolved.error) return json(res, resolved.status, { error: resolved.error });
      const { asset, source } = resolved;
      if (activeJobForSource(source.id)) return json(res, 409, { error: '人脸识别正在进行，请完成后再重命名文件' });
      const nameError = validateWindowsFileName(value.newName ?? value.name);
      if (nameError) return json(res, 400, { error: nameError });
      const newName = String(value.newName ?? value.name).trim();
      if (path.extname(newName).toLowerCase() !== String(asset.extension || '').toLowerCase()) return json(res, 400, { error: '不能修改文件扩展名，只能修改扩展名前的文件名' });
      const target = path.resolve(path.dirname(asset.path), newName);
      if (!isWithin(target, source.path) || path.dirname(target).toLowerCase() !== path.dirname(asset.path).toLowerCase()) return json(res, 400, { error: '只能在原文件所在目录内重命名' });
      if (target.toLowerCase() === path.resolve(asset.path).toLowerCase()) return json(res, 200, { ...publicDb(db), asset, renamed: false, previousPath: asset.path });
      try { await fs.access(target); return json(res, 409, { error: '目标文件名已存在' }); } catch (error) { if (error.code !== 'ENOENT') return json(res, 409, { error: '无法检查目标文件名是否可用' }); }
      const oldPath = asset.path; const oldAssetId = asset.id;
      try {
        await fs.rename(oldPath, target);
        const stat = await fs.stat(target);
        const updated = { ...asset, id: id(target), path: target, relativePath: path.relative(source.path, target), folder: path.dirname(path.relative(source.path, target)) || '.', fileName: path.basename(target), extension: path.extname(target).toLowerCase(), size: stat.size, modifiedAt: stat.mtime.toISOString() };
        db.assets = db.assets.map((item) => item.id === oldAssetId ? updated : item);
        updatePersonAssetReferences(db, oldAssetId, updated, oldPath);
        rebuildFolders(db);
        refreshRecognitionRunAfterAssetChange(db, source.id);
        await saveDb(db);
        return json(res, 200, { ...publicDb(db), asset: updated, previousPath: oldPath, renamed: true });
      } catch (error) {
        try { await fs.access(target); await fs.rename(target, oldPath); } catch { /* 回滚失败时保留错误，避免伪造索引已更新。 */ }
        return json(res, 500, { error: `重命名失败：${error.message}` });
      }
    }
    if (req.method === 'POST' && (url.pathname === '/api/file/delete' || url.pathname === '/api/asset/delete')) {
      const value = await body(req);
      const resolved = await resolveIndexedAsset(db, value);
      if (resolved.error) return json(res, resolved.status, { error: resolved.error });
      const { asset, source } = resolved;
      const stoppedJobs = cancelJobsForSource(source.id);
      const network = await isNetworkPath(asset.path);
      try {
        if (network) await fs.rm(asset.path, { force: false });
        else await moveToRecycleBin(asset.path);
      } catch (error) {
        return json(res, 500, { error: network ? `删除失败：${error.message}` : `未能移入 Windows 回收站，原文件未删除：${error.message}`, recycleBin: !network });
      }
      db.assets = (db.assets || []).filter((item) => item.id !== asset.id);
      removePersonAssetReferences(db, asset.id);
      const counts = source.counts || {};
      if (asset.type === 'image') counts.images = Math.max(0, Number(counts.images || 0) - 1);
      if (asset.type === 'video') counts.videos = Math.max(0, Number(counts.videos || 0) - 1);
      if (rawExt.has(asset.extension)) counts.raw = Math.max(0, Number(counts.raw || 0) - 1);
      source.counts = counts;
      rebuildFolders(db);
      refreshRecognitionRunAfterAssetChange(db, source.id);
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), deleted: true, recycleBin: !network, permanent: network, stoppedJobs, deletedAsset: asset });
    }
    if (req.method === 'POST' && url.pathname === '/api/open') {
      const value = await body(req); const asset = assetFor(db, value.path);
      if (!asset) return json(res, 403, { error: '文件不在已索引的文件源中' });
      const target = value.folderOnly ? path.dirname(asset.path) : asset.path;
      try { await openWithSystem(target); return json(res, 200, { opened: true }); }
      catch (error) { return json(res, 500, { opened: false, error: error.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/folder/create') {
      const value = await body(req);
      const target = resolveSourceFolder(db, value);
      if (target.error) return json(res, target.status, { error: target.error });
      const nameError = validateWindowsFileName(value.name);
      if (nameError) return json(res, 400, { error: nameError });
      let parentStat;
      try { parentStat = await fs.stat(target.abs); } catch { return json(res, 404, { error: '所在的文件夹不存在' }); }
      if (!parentStat.isDirectory()) return json(res, 400, { error: '当前位置不是文件夹' });
      const nextAbs = path.join(target.abs, String(value.name || '').trim());
      if (!isWithin(nextAbs, target.source.path)) return json(res, 400, { error: '新文件夹不在文件源目录内' });
      try { await fs.mkdir(nextAbs); }
      catch (error) { return json(res, error.code === 'EEXIST' ? 409 : 500, { error: error.code === 'EEXIST' ? '同名文件夹已存在' : `新建文件夹失败：${error.message}` }); }
      // 新建的同名目录可能之前在删除屏蔽表里，放开显示。
      forgetDeletedDir(target.source.id, path.relative(target.source.path, nextAbs));
      return json(res, 200, { created: true, path: nextAbs, relativePath: path.relative(target.source.path, nextAbs) });
    }
    if (req.method === 'POST' && url.pathname === '/api/folder/rename') {
      const value = await body(req);
      const target = resolveSourceFolder(db, value);
      if (target.error) return json(res, target.status, { error: target.error });
      if (target.root) return json(res, 400, { error: '不能重命名文件源根目录' });
      const nameError = validateWindowsFileName(value.newName);
      if (nameError) return json(res, 400, { error: nameError });
      if (activeJobForSource(target.source.id)) return json(res, 409, { error: '人脸识别正在进行，请完成后再重命名文件夹' });
      const nextAbs = path.join(path.dirname(target.abs), String(value.newName || '').trim());
      if (nextAbs.toLowerCase() === target.abs.toLowerCase()) return json(res, 200, { ...publicDb(db), renamed: false, path: target.abs, relativePath: target.relative });
      if (!isWithin(nextAbs, target.source.path)) return json(res, 400, { error: '新名称不在文件源目录内' });
      try { await fs.access(nextAbs); return json(res, 409, { error: '同名文件夹或文件已存在' }); } catch (error) { if (error.code !== 'ENOENT') return json(res, 409, { error: '无法检查目标名称是否可用' }); }
      try { await fs.rename(target.abs, nextAbs); } catch (error) { return json(res, 500, { error: `重命名文件夹失败：${error.message}` }); }
      const affected = reindexDirectoryRename(db, target.source, target.abs, nextAbs);
      rebuildFolders(db);
      refreshRecognitionRunAfterAssetChange(db, target.source.id);
      // 旧名字同样会被 SMB 缓存列举出来，改名后要压住；新名字若在屏蔽表里也要放开。
      rememberDeletedDir(target.source.id, path.relative(target.source.path, target.abs));
      forgetDeletedDir(target.source.id, path.relative(target.source.path, nextAbs));
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), renamed: true, path: nextAbs, relativePath: path.relative(target.source.path, nextAbs), affected });
    }
    if (req.method === 'POST' && url.pathname === '/api/folder/delete') {
      const value = await body(req);
      const target = resolveSourceFolder(db, value);
      if (target.error) return json(res, target.status, { error: target.error });
      if (target.root) return json(res, 400, { error: '不能删除文件源根目录' });
      // 索引里有、磁盘上已经没了的目录：直接把索引残留清掉，当作删除完成，
      // 否则目录树会一直挂着这个空目录，点删除也只会得到“文件夹已不存在”。
      let stat = null;
      try { stat = await fs.stat(target.abs); } catch { stat = null; }
      if (stat && !stat.isDirectory()) return json(res, 400, { error: '目标不是文件夹' });
      const stoppedJobs = cancelJobsForSource(target.source.id);
      let network = false;
      if (stat) {
        network = await isNetworkPath(target.abs);
        try {
          if (network) await fs.rm(target.abs, { recursive: true, force: false });
          else await moveDirectoryToRecycleBin(target.abs);
        } catch (error) {
          return json(res, 500, { error: network ? `删除失败：${error.message}` : `未能移入回收站，文件夹未删除：${error.message}`, recycleBin: !network });
        }
      }
      // 有些 NAS 的 SMB 实现会“接受删除但不执行”（返回成功、目录仍在），这里统一复核一次。
      let hiddenAs = null;
      if (stat && (await safeStatIsDirectory(target.abs))) {
        try {
          const trashName = `.trash-${Date.now()}-${path.basename(target.abs)}`;
          await fs.rename(target.abs, path.join(path.dirname(target.abs), trashName));
          hiddenAs = trashName;
        } catch (error) {
          if (await safeStatIsDirectory(target.abs)) {
            return json(res, 500, { error: `NAS 没有真正删除这个文件夹（可能回收站配置异常），也无法改名处理：${error.message}`, deleteIneffective: true });
          }
        }
      }
      const targetKey = target.abs.toLowerCase();
      const prefix = `${targetKey}${path.sep}`;
      const removed = (db.assets || []).filter((asset) => {
        const key = path.resolve(asset.path).toLowerCase();
        return key === targetKey || key.startsWith(prefix);
      });
      const removedIds = new Set(removed.map((asset) => asset.id));
      db.assets = (db.assets || []).filter((asset) => !removedIds.has(asset.id));
      removePersonAssetReferencesBulk(db, removedIds);
      const counts = target.source.counts || {};
      for (const asset of removed) {
        if (asset.type === 'image') counts.images = Math.max(0, Number(counts.images || 0) - 1);
        else if (asset.type === 'video') counts.videos = Math.max(0, Number(counts.videos || 0) - 1);
        if (rawExt.has(asset.extension)) counts.raw = Math.max(0, Number(counts.raw || 0) - 1);
      }
      target.source.counts = counts;
      rebuildFolders(db);
      refreshRecognitionRunAfterAssetChange(db, target.source.id);
      // 目录删掉后 SMB 客户端可能还列举得到，先记下来让树里立即消失。
      rememberDeletedDir(target.source.id, path.relative(target.source.path, target.abs));
      await saveDb(db);
      return json(res, 200, { ...publicDb(db), deleted: true, recycleBin: !network, permanent: network, stoppedJobs, removedFiles: removed.length, alreadyGone: !stat, hiddenAs });
    }
    if (req.method === 'GET' && url.pathname === '/api/folder/list') {
      const source = (db.sources || []).find((item) => item.id === url.searchParams.get('sourceId'));
      if (!source) return json(res, 404, { error: '文件源不存在' });
      const rel = String(url.searchParams.get('path') || '.').replace(/^[\\/]+/, '');
      const cacheKey = `${source.id}|${rel.toLowerCase()}`;
      const cached = folderListCache.get(cacheKey);
      if (cached && Date.now() - cached.at < FOLDER_LIST_TTL_MS) return json(res, 200, cached.payload);
      const abs = rel === '.' || rel === '' ? path.resolve(source.path) : path.resolve(source.path, rel);
      if (!isWithin(abs, source.path)) return json(res, 403, { error: '文件夹不在文件源目录内' });
      let entries;
      try { entries = await fs.readdir(abs, { withFileTypes: true }); }
      catch (error) { return json(res, 500, { error: `读取目录失败：${error.message}` }); }
      const dirs = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const childAbs = path.join(abs, entry.name);
        dirs.push({ name: entry.name, path: path.relative(source.path, childAbs) });
      }
      dirs.sort((left, right) => left.name.localeCompare(right.name, 'zh', { numeric: true }));
      const parentRel = path.relative(source.path, abs) || '.';
      const payload = { path: parentRel, dirs: filterRecentlyDeletedDirs(source.id, parentRel.replace(/\//g, '\\'), dirs) };
      if (folderListCache.size > 400) folderListCache.clear();
      folderListCache.set(cacheKey, { at: Date.now(), payload });
      return json(res, 200, payload);
    }
    if (req.method === 'POST' && url.pathname === '/api/folder/open') {
      const value = await body(req);
      const target = resolveSourceFolder(db, value);
      if (target.error) return json(res, target.status, { error: target.error });
      try { await fs.access(target.abs); } catch { return json(res, 404, { error: '文件夹已不存在' }); }
      try { await openWithSystem(target.abs); return json(res, 200, { opened: true, path: target.abs }); }
      catch (error) { return json(res, 500, { opened: false, error: error.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/reveal') {
      const value = await body(req);
      let abs = '';
      if (value?.sourceId && value?.path !== undefined) {
        const target = resolveSourceFolder(db, value);
        if (target.error) return json(res, target.status, { error: target.error });
        abs = target.abs;
      } else {
        const asset = value?.path ? assetFor(db, value.path) : null;
        if (!asset) return json(res, 404, { error: '文件不在已索引的文件源中' });
        abs = asset.path;
      }
      try { await fs.access(abs); } catch { return json(res, 404, { error: '目标已不存在' }); }
      try { await revealWithSystem(abs); return json(res, 200, { revealed: true, path: abs }); }
      catch (error) { return json(res, 500, { revealed: false, error: error.message }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/face-preview') {
      const asset = assetFor(db, url.searchParams.get('path')); if (!asset) return json(res, 404, { error: '文件不在已索引的文件源中' });
      const values = ['x', 'y', 'w', 'h'].map((key) => Number(url.searchParams.get(key))); if (values.some((value) => !Number.isFinite(value))) return json(res, 400, { error: '缺少人脸区域' });
      const rawFrame = url.searchParams.get('frame'); const parsedFrame = rawFrame === null || rawFrame === '' ? 0 : Number(rawFrame); const frame = Number.isFinite(parsedFrame) ? Math.max(0, Math.floor(parsedFrame)) : 0; const out = cachePath('faces', `${asset.path}|${values.join(',')}|${frame}`);
      try { await fs.access(out); } catch {
        await fs.mkdir(path.dirname(out), { recursive: true });
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try { await previewPool.runCrop(asset.path, out, values, frame); lastError = null; break; } catch (error) {
            lastError = error;
            // 常驻进程出问题（重启、协议异常）时退回独立进程，保证人脸图仍能生成。
            if (!/预览进程|EPIPE|ENOENT/.test(error.message)) break;
            try { await withPreviewSlot(() => runPython([path.join(prototypeRoot, 'face_crop.py'), asset.path, ...values.map(String), out, String(frame)])); lastError = null; break; } catch (fallbackError) { lastError = fallbackError; }
          }
        }
        if (lastError) {
          apiLog(`  face-preview error: ${asset.path} ${values.join(',')} ${lastError.message}\n`);
          return json(res, 500, { error: `生成人脸预览失败: ${lastError.message}` });
        }
      }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public,max-age=86400' }); return res.end(await fs.readFile(out));
    }
    if (req.method === 'GET' && (url.pathname === '/api/media' || url.pathname === '/api/thumbnail')) {
      const asset = assetFor(db, url.searchParams.get('path')); if (!asset) return json(res, 404, { error: '文件不在已索引的文件源中' });
      if (rawExt.has(asset.extension) || url.pathname === '/api/thumbnail' || asset.type === 'video' && url.pathname === '/api/thumbnail') {
        // 预览面板可按 w 请求更大尺寸的「兼容预览」：超大或异常 JPEG 交给服务端解码缩放，比浏览器直读原图稳。
        // 尺寸只保留两档（网格 420 / 预览 1600）：以前 420/1600/2560 各存一份，
        // 同一张图在磁盘上最多占三份，缓存很快就涨到几百 MB。
        const requestedSide = url.pathname === '/api/thumbnail' ? Math.max(160, Math.min(3200, Number(url.searchParams.get('w') || 420))) : 1600;
        const maxSide = url.pathname === '/api/thumbnail' ? (requestedSide >= 1100 ? 1600 : 420) : 1600;
        try { const file = await ensurePreview(asset, Number(url.searchParams.get('frame') || 0), maxSide); res.setHeader('cache-control', 'public, max-age=86400'); return streamFile(req, res, file, 'image/jpeg'); } catch (error) { return json(res, 500, { error: `生成媒体预览失败: ${error.message}` }); }
      }
      res.setHeader('cache-control', 'public, max-age=86400');
      return streamFile(req, res, asset.path, previewTypes[asset.extension] || 'application/octet-stream');
    }
    if (req.method === 'POST' && url.pathname === '/api/source/remove') {
      const value = await body(req); if (!value.sourceId) return json(res, 400, { error: '缺少文件源' });
      const targetSource = (db.sources || []).find((item) => item.id === value.sourceId);
      const remainingAssets = (db.assets || []).filter((asset) => asset.sourceId !== value.sourceId);
      const retainedAssetIds = new Set(remainingAssets.map((asset) => asset.id));
      // 素材 id → 所属源，逐个人物查归属时不再整表扫描（1900 人物 × 3 万素材曾是这里的主要耗时）。
      const assetSourceById = new Map(remainingAssets.map((asset) => [asset.id, asset.sourceId]));
      const keepTransferredCategories = (person) => {
        person.assetIds = (person.assetIds || []).filter((assetId) => retainedAssetIds.has(assetId));
        person.hits = (person.hits || []).filter((hit) => retainedAssetIds.has(hit.assetId));
        if (!person.assetIds.length) return false;
        const retainedSources = [...new Set(person.assetIds.map((assetId) => assetSourceById.get(assetId)).filter(Boolean))];
        person.sourceIds = [...new Set([...(person.sourceIds || []), ...retainedSources])].filter((sourceId) => db.sources.some((source) => source.id === sourceId && source.id !== value.sourceId));
        if (person.sourceId === value.sourceId) person.sourceId = retainedSources[0] || person.sourceIds[0];
        return true;
      };
      db.people = (db.people || []).filter(keepTransferredCategories);
      db.ignoredPeople = (db.ignoredPeople || []).filter(keepTransferredCategories);
      // 整理文件源移除只解除浏览索引，保留人物与实体目录的绑定供后续改名和重新挂载。
      db.sources = (db.sources || []).filter((source) => source.id !== value.sourceId); db.assets = remainingAssets; db.folders = (db.folders || []).filter((folder) => folder.sourceId !== value.sourceId);
      if (db.recognitionRuns) delete db.recognitionRuns[value.sourceId];
      for (const job of jobs.values()) if (job.sourceId === value.sourceId && ['queued', 'running'].includes(job.status)) job.cancelled = true;
      // 索引变了要让 /api/index 重建缓存；写盘放后台排队，别让用户等十几 MB 序列化落盘。
      dbRevision += 1;
      saveDb(db).catch((error) => apiLog(`  source/remove saveDb failed: ${error.message}\n`));
      // 只回必要字段：整库投影（几十 MB）由前端随后用 /api/index 的缓存版本对齐。
      return json(res, 200, {
        ok: true,
        removedSourceId: value.sourceId,
        removedLabel: targetSource?.label || null,
        sources: db.sources,
        assetCount: db.assets.length,
        peopleCount: db.people.length,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/sources/reorder') {
      const value = await body(req);
      const ids = Array.isArray(value.ids) ? value.ids.map(String) : [];
      if (!ids.length) return json(res, 400, { error: '缺少排序结果' });
      const current = db.sources || [];
      const byId = new Map(current.map((source) => [source.id, source]));
      const ordered = [...new Set(ids)].map((id) => byId.get(id)).filter(Boolean);
      // 没传到的新源（并发加入的）保持原有相对顺序放在末尾，避免拖一次把别的源弄丢。
      const rest = current.filter((source) => !ordered.includes(source));
      db.sources = [...ordered, ...rest];
      await saveDb(db);
      apiLog(`  sources/reorder: ${db.sources.map((source) => source.id).join(',')}\n`);
      return json(res, 200, { ids: db.sources.map((source) => source.id) });
    }
    if (req.method === 'POST' && url.pathname === '/api/source/settings') {
      const value = await body(req);
      const source = (db.sources || []).find((item) => item.id === value.sourceId);
      if (!source) return json(res, 404, { error: '文件源不存在，请刷新后重试' });
      // 命中文件夹是否计入人物是「每个文件源」各自的整理习惯，不跟随全局设置。
      if (value.includeFolderOnMatch !== undefined) source.includeFolderOnMatch = Boolean(value.includeFolderOnMatch);
      await saveDb(db);
      apiLog(`  source/settings: source=${source.id} includeFolderOnMatch=${source.includeFolderOnMatch}\n`);
      return json(res, 200, publicDb(db));
    }
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      const value = await body(req);
      // 空路径会退化成扫描服务进程的当前目录（把程序目录整个塞进索引），必须挡掉。
      if (!value.path || !String(value.path).trim()) return json(res, 400, { error: '缺少文件夹路径' });
      let source;
      try { source = await scanSourceIntoDb(db, value.path || ''); } catch (error) { return json(res, 400, { error: error.message }); }
      await saveDb(db);
      // 扫完立刻在后台预热这个文件源的缩略图，第一次点进去不用再一张张现解码。
      prewarmSourceAssets(source, db.assets);
      return json(res, 200, { ...publicDb(db), source, scan: source.counts });
    }
    if (req.method === 'GET' && url.pathname === '/api/categories') {
      const sourceId = selectedSourceId(db, url.searchParams.get('sourceId'));
      // 打开分类视图时顺手对齐一次，覆盖“文件被移动但数量没变”的情况。
      scheduleCategoriesPrune();
      if (!sourceId) return json(res, 200, { sourceId: null, status: 'none', counts: {}, previews: {}, items: {}, imageTotal: 0, labels: categoryLabels });
      const images = (db.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'image');
      const data = await readCategories(sourceId);
      const summary = data ? categorySummary(data, images) : { counts: {}, previews: {} };
      const job = [...jobs.values()].find((item) => item.sourceId === sourceId && item.kind === 'category' && ['queued', 'running'].includes(item.status));
      // light=1：任务进行中供前端每几秒静默刷新用，只回统计和封面，不带 1MB+ 的逐张 items。
      const light = url.searchParams.get('light') === '1';
      if (light) {
        return json(res, 200, {
          sourceId,
          status: job ? job.status : data ? (data.partial ? 'partial' : 'done') : 'none',
          job: job ? jobSnapshot(job) : null,
          updatedAt: data?.updatedAt || null,
          total: data?.total ?? 0,
          done: data?.done ?? 0,
          errors: data?.errors ?? 0,
          counts: summary.counts,
          previews: summary.previews,
          manualCount: Object.keys(data?.manual || {}).length,
          imageTotal: images.length,
          light: true,
        });
      }
      const calibration = await readCalibrationFile();
      return json(res, 200, {
        sourceId,
        status: job ? job.status : data ? (data.partial ? 'partial' : 'done') : 'none',
        job: job ? jobSnapshot(job) : null,
        updatedAt: data?.updatedAt || null,
        threshold: data?.threshold ?? CATEGORY_THRESHOLD,
        version: data?.version ?? null,
        classifierVersion: classifierVersion(),
        total: data?.total ?? 0,
        done: data?.done ?? 0,
        errors: data?.errors ?? 0,
        counts: summary.counts,
        previews: summary.previews,
        items: mergedCategoryItems(data),
        manual: data?.manual || {},
        manualCount: Object.keys(data?.manual || {}).length,
        imageTotal: images.length,
        labels: categoryLabels,
        calibration: { ready: !!calibration, samples: calibration?.samples || 0, builtAt: calibration?.builtAt || null },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/calibration') {
      const data = await readCalibrationFile();
      const pending = await manualLabelCounts();
      return json(res, 200, {
        ready: !!data,
        scope: 'global',
        builtAt: data?.builtAt || null,
        samples: data?.samples || 0,
        minSamples: CALIBRATION_MIN_SAMPLES,
        classes: data?.classes ? Object.fromEntries(Object.entries(data.classes).map(([name, entry]) => [name, {
          count: entry.count,
          threshold: entry.threshold ?? null,
          thresholdRaw: entry.thresholdRaw ?? null,
          base: entry.base ?? null,
          f1: entry.f1 ?? null,
          skipped: entry.skipped ?? null,
        }])) : {},
        labels: categoryLabels,
        pending: pending.total,
        pendingByClass: pending.counts,
        job: calibrationJob ? { id: calibrationJob.id || null, status: calibrationJob.status, message: calibrationJob.message, progress: calibrationJob.progress || null, startedAt: calibrationJob.startedAt || null, finishedAt: calibrationJob.finishedAt || null, result: calibrationJob.result || null } : null,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/calibration/build') {
      if (calibrationJob && ['queued', 'running'].includes(calibrationJob.status)) return json(res, 202, { status: calibrationJob.status, message: calibrationJob.message, reused: true });
      const pending = await manualLabelCounts();
      if (!pending.total) return json(res, 400, { error: '还没有手动改过的分类。先在智能分类里改几张图的类别，再回来校准' });
      calibrationJob = { id: `calibration-${Date.now()}`, status: 'queued', message: '正在准备校准…', progress: { done: 0, total: 0 }, startedAt: new Date().toISOString() };
      runCalibrationJob().catch((error) => {
        calibrationJob = { ...calibrationJob, status: 'failed', message: `校准失败：${error.message}`, finishedAt: new Date().toISOString() };
      });
      return json(res, 202, { status: 'queued', message: '正在准备校准…' });
    }
    if (req.method === 'POST' && url.pathname === '/api/calibration/cancel') {
      if (!calibrationJob || !['queued', 'running'].includes(calibrationJob.status)) return json(res, 409, { error: '当前没有正在进行的校准' });
      if (calibrationChild) { try { calibrationChild.kill(); } catch { /* 已经退出 */ } calibrationChild = null; }
      calibrationJob = { ...calibrationJob, status: 'cancelled', message: '已取消校准', finishedAt: new Date().toISOString() };
      apiLog('  calibration: cancelled by user\n');
      return json(res, 200, { status: 'cancelled', message: '已取消校准' });
    }
    if (req.method === 'POST' && url.pathname === '/api/calibration/reset') {
      if (calibrationJob && ['queued', 'running'].includes(calibrationJob.status)) return json(res, 409, { error: '校准正在进行，等它跑完再还原默认' });
      const current = await readCalibrationFile();
      if (!current) return json(res, 200, { ready: false, removed: false, message: '本来就是出厂门槛' });
      try {
        await fs.copyFile(CALIBRATION_FILE, path.join(DATA, 'calibration.previous.json'));
        await fs.unlink(CALIBRATION_FILE);
      } catch (error) {
        return json(res, 500, { error: `删除校准结果失败：${error.message}` });
      }
      calibrationJob = { status: 'completed', message: '已还原为出厂门槛', finishedAt: new Date().toISOString() };
      apiLog('  calibration: reset to factory defaults\n');
      return json(res, 200, { ready: false, removed: true, backup: 'calibration.previous.json', message: '已还原为出厂门槛' });
    }
    if (req.method === 'POST' && url.pathname === '/api/categories/override') {      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      const ids = Array.isArray(value.assetIds) ? value.assetIds.filter(Boolean) : [value.assetId].filter(Boolean);
      if (!ids.length) return json(res, 400, { error: '缺少要修改的素材' });
      const data = await readCategories(sourceId);
      if (!data) return json(res, 409, { error: '这个文件源还没有智能分类结果，先跑一次分类' });
      const target = String(value.category || '').trim();
      if (target && target !== 'auto' && !categoryKeys.includes(target)) return json(res, 400, { error: `未知类别：${target}` });
      const allowed = new Set((db.assets || []).filter((asset) => asset.sourceId === sourceId).map((asset) => asset.id));
      const manual = { ...(data.manual || {}) };
      let changed = 0;
      for (const assetId of ids) {
        if (!allowed.has(assetId)) continue;
        if (!target || target === 'auto') delete manual[assetId];
        else manual[assetId] = target;
        changed += 1;
      }
      if (!changed) return json(res, 404, { error: '没有找到可修改的素材' });
      data.manual = manual;
      data.updatedAt = new Date().toISOString();
      await writeCategories(data);
      const summary = categorySummary(data, categoryImages(sourceId));
      apiLog(`  categories: override source=${sourceId} n=${changed} category=${target || 'auto'}\n`);
      return json(res, 200, { sourceId, manual, items: mergedCategoryItems(data), counts: summary.counts, previews: summary.previews });
    }
    if (req.method === 'POST' && url.pathname === '/api/resolution/scan') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      const active = [...jobs.values()].find((item) => item.kind === 'resolution' && item.sourceId === sourceId && ['queued', 'running'].includes(item.status));
      if (active) return json(res, 202, { ...jobSnapshot(active), reused: true });
      const pool = (db.assets || []).filter((asset) => asset.sourceId === sourceId && !dimsCache.has(asset.id));
      if (!pool.length) {
        const known = (db.assets || []).filter((asset) => asset.sourceId === sourceId && dimsCache.has(asset.id)).length;
        return json(res, 200, { status: 'done', total: 0, measured: known, pending: 0 });
      }
      const jobId = id(`${sourceId}|resolution|${Date.now()}`);
      const job = { id: jobId, sourceId, kind: 'resolution', total: pool.length, processed: 0, errors: 0, status: 'queued', message: `待读取 ${pool.length} 个文件的分辨率`, startedAt: new Date().toISOString() };
      const queued = enqueueJob(job, () => runResolutionScan(job, sourceId, pool));
      apiLog(`  resolution: start source=${sourceId} pending=${pool.length} job=${jobId} queued=${queued.queued}\n`);
      return json(res, 202, { ...jobSnapshot(job), ...queued });
    }
    if (req.method === 'POST' && url.pathname === '/api/resolution/cancel') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      let cancelled = 0;
      for (const item of jobs.values()) {
        if (item.kind !== 'resolution' || item.sourceId !== sourceId) continue;
        if (!['queued', 'running'].includes(item.status)) continue;
        if (item.status === 'queued') cancelQueuedJob(item); else item.cancelled = true;
        cancelled += 1;
      }
      return json(res, 200, { cancelled });
    }
    if (req.method === 'POST' && url.pathname === '/api/categories/run') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      const source = (db.sources || []).find((item) => item.id === sourceId);
      if (source?.kind === 'organized-category') return json(res, 409, { error: '人物整理目录用于分类浏览；请在原始文件源运行智能分类' });
      const allImages = (db.assets || []).filter((asset) => asset.sourceId === sourceId && asset.type === 'image');
      // 内存索引可能落后于磁盘（扫描后未及时刷新缓存），合并磁盘上的资产，避免新图片永远轮不到分类
      try {
        const onDisk = JSON.parse(await fs.readFile(dataFile, 'utf8'));
        const seen = new Set(allImages.map((asset) => asset.id));
        for (const asset of onDisk.assets || []) {
          if (asset.sourceId !== sourceId || asset.type !== 'image' || seen.has(asset.id)) continue;
          allImages.push(asset);
          seen.add(asset.id);
        }
      } catch { /* 磁盘索引不可读时按内存数据处理 */ }
      if (!allImages.length) return json(res, 400, { error: '当前文件源没有可分类的图片' });
      const active = [...jobs.values()].find((item) => item.sourceId === sourceId && item.kind === 'category' && ['queued', 'running'].includes(item.status));
      if (active) return json(res, 202, { jobId: active.id, total: active.total, status: active.status, reused: true, mode: active.mode || 'full' });
      // mode=incremental（默认）只补跑新增/未分类的图片；mode=full 才重新分析全部图片
      const requested = String(value.mode || '').toLowerCase();
      let mode = requested === 'full' || value.force ? 'full' : 'incremental';
      let images = allImages;
      if (mode === 'incremental') {
        const previous = await readCategories(sourceId);
        const version = classifierVersion();
        if (!previous || previous.version !== version) {
          // 首次分类，或分类器版本变了导致旧结果不可信，增量自动升级为全量
          mode = 'full';
        } else {
          const items = previous.items || {};
          const manual = previous.manual || {};
          images = allImages.filter((asset) => !items[asset.id] && !manual[asset.id]);
          if (!images.length) return json(res, 200, { sourceId, mode: 'incremental', status: 'up-to-date', pending: 0, total: allImages.length });
        }
      }
      const jobId = id(`${sourceId}|category|${Date.now()}`);
      const job = { id: jobId, sourceId, kind: 'category', mode, total: images.length, processed: 0, errors: 0, status: 'queued', message: mode === 'incremental' ? `增量识别 ${images.length} 张` : '智能分类已排队', startedAt: new Date().toISOString() };
      const queued = enqueueJob(job, () => runCategoryJob(job, images, sourceId, { incremental: mode === 'incremental' }));
      apiLog(`  categories: start source=${sourceId} mode=${mode} images=${images.length} job=${jobId} queued=${queued.queued}\n`);
      return json(res, 202, { jobId, sourceId, mode, total: images.length, status: job.status, ...queued });
    }
    if (req.method === 'POST' && url.pathname === '/api/categories/cancel') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      let cancelled = 0;
      for (const job of jobs.values()) {
        if (job.sourceId !== sourceId || job.kind !== 'category' || !['queued', 'running'].includes(job.status)) continue;
        if (job.status === 'queued') cancelQueuedJob(job); else job.cancelled = true;
        cancelled += 1;
        try { job.child?.kill(); } catch { /* 进程可能已退出 */ }
      }
      return json(res, 200, { cancelled });
    }
    if (req.method === 'GET' && url.pathname === '/api/duplicates') {
      const sourceId = selectedSourceId(db, url.searchParams.get('sourceId'));
      if (!sourceId) return json(res, 200, { sourceId: null, status: 'none', groups: [], wasted: 0, mediaTotal: 0 });
      const media = (db.assets || []).filter((asset) => asset.sourceId === sourceId && (asset.type === 'image' || asset.type === 'video'));
      const data = await readDuplicates(sourceId);
      const job = duplicateJob(sourceId);
      const source = (db.sources || []).find((item) => item.id === sourceId);
      return json(res, 200, {
        sourceId,
        status: job ? job.status : data ? 'done' : 'none',
        job: job ? jobSnapshot(job) : null,
        updatedAt: data?.updatedAt || null,
        deep: data?.deep || false,
        groups: data?.groups || [],
        wasted: data?.wasted || 0,
        mediaTotal: media.length,
        network: await isNetworkPath(source?.path || ''),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/duplicates/scan') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      const media = (db.assets || []).filter((asset) => asset.sourceId === sourceId && (asset.type === 'image' || asset.type === 'video'));
      if (media.length < 2) return json(res, 400, { error: '当前文件源的图片和视频不足以比对' });
      const active = duplicateJob(sourceId);
      if (active) return json(res, 202, { jobId: active.id, total: active.total, status: active.status, reused: true });
      const jobId = id(`${sourceId}|duplicate|${Date.now()}`);
      const job = { id: jobId, sourceId, kind: 'duplicate', deep: !!value.deep, total: media.length, processed: 0, status: 'queued', message: '重复扫描已排队', startedAt: new Date().toISOString() };
      const queued = enqueueJob(job, () => runDuplicateJob(job, sourceId, media, { deep: !!value.deep }));
      apiLog(`  duplicates: start source=${sourceId} media=${media.length} job=${jobId} queued=${queued.queued}\n`);
      return json(res, 202, { jobId, sourceId, total: media.length, status: job.status, ...queued });
    }
    if (req.method === 'POST' && url.pathname === '/api/duplicates/cancel') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      let cancelled = 0;
      for (const job of jobs.values()) {
        if (job.sourceId !== sourceId || job.kind !== 'duplicate' || !['queued', 'running'].includes(job.status)) continue;
        if (job.status === 'queued') cancelQueuedJob(job); else job.cancelled = true;
        cancelled += 1;
        try { job.child?.kill(); } catch { /* 进程可能已退出 */ }
      }
      return json(res, 200, { cancelled });
    }
    if (req.method === 'POST' && url.pathname === '/api/duplicates/delete') {
      const value = await body(req);
      const sourceId = selectedSourceId(db, value.sourceId);
      const wanted = new Set((value.assetIds || []).map(String));
      if (!sourceId) return json(res, 400, { error: '请先选择文件源' });
      if (!wanted.size) return json(res, 400, { error: '没有需要清理的文件' });
      const source = (db.sources || []).find((item) => item.id === sourceId);
      if (!source) return json(res, 404, { error: '文件源不存在' });
      const targets = (db.assets || []).filter((asset) => asset.sourceId === sourceId && wanted.has(asset.id));
      if (!targets.length) return json(res, 400, { error: '这些文件已不在索引中，请重新扫描' });
      const runningDelete = [...dupeDeleteJobs.values()].find((item) => item.sourceId === sourceId && item.status === 'running');
      if (runningDelete) return json(res, 202, { jobId: runningDelete.id, status: runningDelete.status, total: runningDelete.total, processed: runningDelete.processed, reused: true });
      const stoppedJobs = cancelJobsForSource(sourceId);
      const jobId = id(`delete|${sourceId}|${Date.now()}|${Math.random()}`);
      const job = { id: jobId, sourceId, status: 'queued', total: targets.length, processed: 0, removed: 0, failed: [], message: '正在准备清理…', startedAt: new Date().toISOString() };
      dupeDeleteJobs.set(jobId, job);
      runDuplicateDeleteJob(job, db, sourceId, targets).catch((error) => {
        job.status = 'failed'; job.error = error.message; job.message = `清理失败：${error.message}`; job.finishedAt = new Date().toISOString();
        console.error('重复文件清理失败:', error);
      });
      const networkSource = await isNetworkPath(source.path || '');
      return json(res, 202, { jobId, status: job.status, total: targets.length, stoppedJobs, recycleBin: !networkSource, network: networkSource });
    }
    if (req.method === 'GET' && url.pathname === '/api/duplicates/delete') {
      const job = dupeDeleteJobs.get(String(url.searchParams.get('jobId') || ''));
      if (!job) return json(res, 404, { error: '清理任务不存在或已结束' });
      return json(res, 200, dupeDeleteSnapshot(job));
    }
    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      const value = await body(req); const asset = assetFor(db, value.path); if (!asset) return json(res, 404, { error: '文件不在已索引的文件源中' }); return json(res, 200, { assetId: asset.id, ...await inference.analyzeAsset(asset.path, { maxVideoFrames: 16 }) });
    }
    if (req.method === 'POST' && url.pathname === '/api/recognize') {
      const value = await body(req); const sourceId = selectedSourceId(db, value.sourceId); const requestedType = value.type === 'image' || value.type === 'video' ? value.type : null; let candidates = db.assets.filter((asset) => asset.sourceId === sourceId && (asset.type === 'image' || asset.type === 'video') && (!requestedType || asset.type === requestedType));
      if (!sourceId) return json(res, 400, { error: '请先扫描一个文件夹' });
      const selectedSource = db.sources.find((source) => source.id === sourceId);
      if (selectedSource?.kind === 'organized-category') return json(res, 409, { error: '人物整理目录用于分类浏览；请在原始文件源运行识别，避免重复生成分类结果' });
      const activeJob = [...jobs.values()].find((job) => job.sourceId === sourceId && ['queued', 'running'].includes(job.status));
      if (activeJob) return json(res, 202, { jobId: activeJob.id, sourceId, total: activeJob.total, status: activeJob.status, reused: true });
      const mode = value.mode === 'full' ? 'full' : value.mode === 'ungrouped' ? 'ungrouped' : 'incremental';
      // 增量：只补没扫过的文件。没有台账时用现有人物的素材反推一份，旧库升级后不必重跑全量。
      let ledgerBase = db.faceScans?.[sourceId]?.assetIds;
      if (!Array.isArray(ledgerBase)) ledgerBase = (db.people || []).filter((person) => person.sourceId === sourceId).flatMap((person) => person.assetIds || []);
      const scanned = new Set(ledgerBase);
      // 撤销命名的待重建分组：其素材也一并重新纳入聚类，不被增量台账跳过。
      const rebuildIds = new Set();
      for (const p of db.people || []) if (p.sourceId === sourceId && p.pendingRebuild) for (const id of p.assetIds || []) rebuildIds.add(id);
      if (mode === 'incremental') {
        candidates = candidates.filter((asset) => !scanned.has(asset.id) || rebuildIds.has(asset.id));
      } else if (mode === 'ungrouped') {
        // 未分组：只重跑「台账检出过脸、但既没进任何人物组、也没被忽略/排除」的素材。
        const groupedIds = new Set();
        for (const p of db.people || []) if (p.sourceId === sourceId) for (const id of p.assetIds || []) groupedIds.add(id);
        for (const p of db.ignoredPeople || []) if (!p.sourceId || p.sourceId === sourceId) for (const id of p.assetIds || []) groupedIds.add(id);
        for (const ex of db.excludedFaces || []) if (ex.assetId) groupedIds.add(ex.assetId);
        const facedIds = await loadLedgerFacedAssetIds(sourceId);
        candidates = candidates.filter((asset) => !groupedIds.has(asset.id) && facedIds.has(asset.id));
      }
      if (!candidates.length) {
        const message = mode === 'ungrouped' ? '没有检出过脸但尚未分组的素材，人物分组已是最新' : '没有新的文件需要识别，人物分组已是最新';
        return json(res, 200, { upToDate: true, mode, sourceId, total: 0, message });
      }
      const jobId = id(`${sourceId}|${Date.now()}|${Math.random()}`);
      const job = { id: jobId, sourceId, kind: 'recognize', mode, total: candidates.length, processed: 0, faces: 0, errors: 0, filterStats: emptyFilterStats(), current: '', message: '识别任务已排队', status: 'queued', startedAt: new Date().toISOString(), people: [] };
      const includeFoldersForSource = value.includeFolderOnMatch ?? selectedSource?.includeFolderOnMatch ?? db.settings.includeFolderOnMatch;
      liveRecognition.delete(sourceId);
      const queued = enqueueJob(job, async () => {
        try {
          await runRecognitionJob(job, candidates, includeFoldersForSource, { mode, ledgerBase, forceReanalyze: mode === 'ungrouped' });
        } catch (error) {
          // 失败也要把摘要写进库，界面上才能看到“上次识别失败”而不是空白。
          try {
            const latest = await loadDb();
            if (latest.sources.some((source) => source.id === sourceId)) { latest.recognitionRuns = { ...(latest.recognitionRuns || {}), [sourceId]: recognitionSummary(job, latest) }; await saveDb(latest); }
          } catch (saveError) { console.error('保存识别失败摘要时出错:', saveError.message); }
          throw error;
        }
      });
      return json(res, 202, { jobId, sourceId, total: candidates.length, status: job.status, mode, ...queued });
    }
    if (req.method === 'POST' && url.pathname === '/api/recognize/cancel') {
      const value = await body(req); const sourceId = selectedSourceId(db, value.sourceId);
      let cancelled = 0;
      for (const job of jobs.values()) {
        if (job.sourceId !== sourceId || !['queued', 'running'].includes(job.status)) continue;
        if (job.status === 'queued') cancelQueuedJob(job); else job.cancelled = true;
        cancelled++;
      }
      apiLog(`  recognize/cancel: source=${sourceId} cancelled=${cancelled}\n`);
      return json(res, 200, { cancelled });
    }
    if (req.method === 'GET') {
      if (url.pathname.startsWith('/api/')) return json(res, 404, { error: '接口不存在' });
      const relative = url.pathname === '/' ? '/index.html' : url.pathname; const safe = path.normalize(relative).replace(/^([.][.][\\/])+/, ''); const file = path.join(root, 'public', safe);
      let content;
      try { content = await fs.readFile(file); } catch { return json(res, 404, { error: '文件不存在' }); }
      // 前端已拆成 index.html + app/*.js/*.css，必须给出正确的 MIME：
      // 浏览器对 type="module" 的脚本做严格 MIME 校验，用 text/plain 会直接拒绝执行。
      const extension = path.extname(file).toLowerCase();
      const staticTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff' };
      const isHtml = extension === '.html';
      res.writeHead(200, { 'content-type': staticTypes[extension] || 'text/plain; charset=utf-8', 'cache-control': isHtml ? 'no-store, no-cache, must-revalidate' : 'no-cache' });
      return res.end(content);
    }
    return json(res, 404, { error: 'not found' });
  } catch (error) { return json(res, 500, { error: error.message }); }
});
server.listen(port, async () => {
  console.log(`拾光撷影服务已启动: http://localhost:${port}`);
  // 启动后绑定文件源监听，之后新增/移除文件源会在写盘时自动重新绑定。
  try { watchSourceRoots(await loadDb()); } catch (error) { apiLog(`  watch: 初始化失败 ${error.message}\n`); }
});

