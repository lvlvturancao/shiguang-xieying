import { existsSync } from 'node:fs';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const prototypeRoot = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(prototypeRoot, '..');
// 发行包自带运行时：runtime\python 是嵌入式 Python 3.12，依赖放在它的 Lib\site-packages。
// 开发目录里同时保留 work\python-deps 的老写法，两者取其一即可，不再要求用户装 Python。
const runtimeRoot = path.join(projectRoot, 'runtime', 'python');
const runtimePython = path.join(runtimeRoot, 'python.exe');
const runtimeDeps = path.join(runtimeRoot, 'Lib', 'site-packages');
const hasRuntimeDeps = existsSync(path.join(runtimeDeps, 'cv2')) && existsSync(path.join(runtimeDeps, 'onnxruntime'));
const dependencyRoot = hasRuntimeDeps ? runtimeDeps : path.join(projectRoot, 'work', 'python-deps');
const modelsRoot = path.join(projectRoot, 'models');
const cacheFile = path.join(projectRoot, 'work', 'recognition-cache.json');
const bundledPython = path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe');
const systemPython = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe');
const qualityFilter = {
  minFaceSidePx: Number(process.env.FACE_MIN_SIDE_PX || 48),
  minFaceSideRatio: Number(process.env.FACE_MIN_SIDE_RATIO || 0.012),
  minSharpness: Number(process.env.FACE_MIN_SHARPNESS || 15),
  gatePhoto: Number(process.env.FACE_CROP_GATE_SCORE || 0.90),
  gatePhotoSmall: Number(process.env.FACE_CROP_GATE_SCORE_SMALL || 0.86),
  gateVideo: Number(process.env.FACE_VIDEO_CROP_GATE || 0.92),
  gateVideoSmall: Number(process.env.FACE_VIDEO_CROP_GATE_SMALL || 0.90),
};
// 照片检测置信度：必须进缓存键，否则调低阈值后仍然命中 0.9 时期的旧结果，改参数等于没改。
const imageScoreThreshold = Number(process.env.FACE_IMAGE_SCORE_THRESHOLD || 0.8);
// 常驻识别 worker 数量：受 CPU 核数约束，但 RAW/视频解码与推理都吃 CPU，封顶 4 路。
const WORKER_COUNT = Math.min(4, Math.max(1, os.cpus().length || 4));
const CACHE_MAX_BYTES = 60 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 20000;
// 视频抽样帧数：12 帧在长视频上步长过大，容易错过正脸；16 帧覆盖率更好且成本可控。
const VIDEO_FRAMES = 16;
// 单素材推理超时兜底：解码挂死（如部分 rmvb/损坏视频 read 阻塞）时不让任务永久卡住。
// 图片很快，视频给长一些；都可用环境变量覆盖。
const ASSET_IMAGE_TIMEOUT_MS = Number(process.env.FACE_ASSET_IMAGE_TIMEOUT_MS || 15000);
const ASSET_VIDEO_TIMEOUT_MS = Number(process.env.FACE_ASSET_VIDEO_TIMEOUT_MS || 90000);
// 检测口径版本号：Python 端视频置信度/最小脸/清晰度门槛调整后递增，让旧缓存与旧台账失效。
// 2026-12-17：视频检测分 0.7→0.8、最小脸 96px、清晰度 25、裁剪复检 0.90。
const pipelineVersion = 'video-conf-0.8-q2-16f';

function pythonEnvironment() {
  const current = process.env.PYTHONPATH ? `${dependencyRoot}${path.delimiter}${process.env.PYTHONPATH}` : dependencyRoot;
  return { ...process.env, PYTHONPATH: current, FACE_MODELS_DIR: modelsRoot };
}

// ---- worker stderr 落盘：以前静默丢弃，视频解码/推理报错看不到，导致后端 0 脸无法定位 ----
const workerLogDir = path.join(projectRoot, 'work', 'worker-logs');
const WORKER_LOG_MAX_BYTES = 1024 * 1024;
function appendWorkerLog(tag, proc, chunk) {
  try {
    fs.mkdirSync(workerLogDir, { recursive: true });
    const file = path.join(workerLogDir, `${tag}-${proc.pid}.log`);
    if (fs.existsSync(file) && fs.statSync(file).size > WORKER_LOG_MAX_BYTES) {
      fs.writeFileSync(file, `[rotate ${new Date().toISOString()}]\n`, 'utf8');
    }
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${chunk.toString('utf8')}`, 'utf8');
  } catch { /* 日志失败不阻塞主流程 */ }
}

function resolvePython() {
  // 自带运行时排在系统 Python 前面：发行包里 3.12 的二进制依赖只认它，
  // 用户机器上装的是 3.13 或根本没装都不影响。需要临时换解释器时用 SGY_PYTHON。
  const candidates = [process.env.SGY_PYTHON, runtimePython, process.env.PYTHON, bundledPython, systemPython];
  for (const candidate of candidates) {
    if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }
  // 打包后运行的进程可能拿不到用户级环境变量（甚至 USERPROFILE 指向别处），
  // 因此再扫一遍常见安装目录与 PATH/py 启动器，避免直接落到裸 'python' 上抛 ENOENT。
  const roots = [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\']
    .filter(Boolean)
    .flatMap((base) => {
      const found = [];
      const scans = [
        path.join(base, 'Programs', 'Python'),
        path.join(base, 'Python'),
        base,
      ];
      for (const dir of scans) {
        try {
          for (const name of fs.readdirSync(dir)) {
            if (!/^Python3/i.test(name)) continue;
            const exe = path.join(dir, name, 'python.exe');
            if (existsSync(exe)) found.push(exe);
          }
        } catch { /* 目录不存在，跳过 */ }
      }
      return found;
    })
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (roots.length) return roots[0];
  for (const command of ['where.exe', 'py']) {
    try {
      const args = command === 'py' ? ['-0p'] : ['python.exe'];
      const out = execFileSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      const hit = String(out).split(/\r?\n/).map((line) => line.trim()).find((line) => /python\.exe$/i.test(line));
      if (hit && existsSync(hit)) return hit;
    } catch { /* 该探测方式不可用 */ }
  }
  // 仅在没有可用绝对路径时才回退到 PATH，状态接口仍会明确暴露这个回退值。
  return process.env.PYTHON || 'python';
}

export class LocalInferenceProvider {
  constructor() {
    this.name = 'opencv5-yunet-sface';
    this.python = resolvePython();
    this.script = path.join(prototypeRoot, 'face_pipeline.py');
    this.models = modelsRoot;
    this.dependencies = dependencyRoot;
    this.workerCount = WORKER_COUNT;
    this._workers = [];
    this._gate = null;
    this._gateSeq = 0;
    this._gateEnabled = process.env.FACE_HUMAN_GATE !== '0';
    this._gateScript = path.join(prototypeRoot, 'face_human_gate.py');
    this._seq = 0;
    this._cache = new Map();
    this._cacheDirty = false;
    this._saveTimer = null;
    this._loadCache();
    process.on('exit', () => this._flushCacheSync());
  }

  status() {
    const yunet = existsSync(path.join(this.models, 'yunet.onnx'));
    const sface = existsSync(path.join(this.models, 'sface.onnx'));
    return {
      provider: this.name,
      modelLoaded: yunet && sface,
      identityClustering: yunet && sface,
      capabilities: ['face-detection', 'face-embedding', 'cosine-clustering', 'face-quality-filter', 'cr3-raw', 'cr3-preview', 'video-keyframes', 'human-face-gate'],
      qualityFilter,
      workerCount: WORKER_COUNT,
      cache: { entries: this._cache.size, file: cacheFile },
      models: { yunet, sface },
      python: this.python,
      runtime: existsSync(runtimePython) && hasRuntimeDeps ? 'bundled' : 'system',
      dependencies: this.dependencies,
      reason: yunet && sface ? 'YuNet + SFace 已加载，使用本地相似度聚类' : '缺少 models/yunet.onnx 或 models/sface.onnx',
    };
  }

  // ---- 文件级结果缓存：key 含文件 stat 与质量过滤参数，任何一项变化都视为新任务 ----

  _cacheKey(file, options) {
    let stat = null;
    try { stat = fs.statSync(file); } catch { return null; }
    // 图片保持原有键格式不变（历史缓存可继续用于人物代表向量）；
    // 视频键带检测口径版本号，口径调整后旧视频结果自然失效。
    const isVideo = /\.(mp4|mov|mkv|avi|webm|m4v)$/i.test(file);
    if (isVideo) return JSON.stringify(['video', pipelineVersion, file, stat.size, stat.mtimeMs, options.maxVideoFrames || VIDEO_FRAMES, qualityFilter]);
    // 图片键里的帧数位固定为历史值 12；检测置信度作为末位加入，
    // 一旦调整阈值，0.9 时期的旧缓存自然失效，避免「改了参数却仍然读到旧结果」。
    return JSON.stringify([file, stat.size, stat.mtimeMs, 12, qualityFilter, imageScoreThreshold]);
  }

  // 断点续跑台账的指纹：检测口径、质量过滤参数或置信度一改，旧结果就不能再用。
  ledgerSignature() {
    return JSON.stringify(['ledger-1', pipelineVersion, qualityFilter, imageScoreThreshold, VIDEO_FRAMES]);
  }

  _loadCache() {
    try {
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        for (const [key, value] of parsed.entries) this._cache.set(key, value);
      }
    } catch {
      // 无缓存文件或损坏时忽略，从零开始。
    }
  }

  _trimCache() {
    if (this._cache.size <= CACHE_MAX_ENTRIES) return;
    const entries = [...this._cache.entries()];
    this._cache = new Map(entries.slice(-CACHE_MAX_ENTRIES));
  }

  _scheduleCacheSave() {
    this._cacheDirty = true;
    if (this._saveTimer) return;
    // 以前 800ms 就把整份缓存（识别中能到 60MB）序列化写一次，识别期间会反复卡住事件循环。
    // 断点续跑已经由 recognition 台账负责，这里退化成低频落盘，进程退出前仍会同步写一次。
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      if (!this._cacheDirty || this._saving) return;
      this._cacheDirty = false;
      this._saving = true;
      this._trimCache();
      const payload = JSON.stringify({ entries: [...this._cache.entries()] });
      const done = () => { this._saving = false; if (this._cacheDirty) this._scheduleCacheSave(); };
      if (payload.length > CACHE_MAX_BYTES) {
        this._cache = new Map([...this._cache.entries()].slice(-CACHE_MAX_ENTRIES));
        try { fs.writeFileSync(cacheFile, JSON.stringify({ entries: [...this._cache.entries()] }), 'utf8'); } catch { /* 磁盘失败不致命 */ }
        done();
        return;
      }
      fs.promises.writeFile(cacheFile, payload, 'utf8').then(done, done);
    }, 15000);
  }

  _flushCacheSync() {
    if (!this._cacheDirty || this._cache.size === 0) return;
    try {
      this._trimCache();
      fs.writeFileSync(cacheFile, JSON.stringify({ entries: [...this._cache.entries()] }), 'utf8');
    } catch { /* 退出时写盘失败可忽略 */ }
  }

  // ---- 常驻 Python worker 池：每 worker 加载一次模型，通过 stdin/stdout JSON 行收发任务 ----

  _spawnWorker() {
    const proc = spawn(this.python, [this.script, '--worker'], { windowsHide: true, env: pythonEnvironment() });
    const worker = { id: this._workers.length, proc, pending: new Map(), buf: '' };
    worker.proc.stdout.on('data', (chunk) => {
      worker.buf += chunk.toString('utf8');
      let idx;
      while ((idx = worker.buf.indexOf('\n')) >= 0) {
        const line = worker.buf.slice(0, idx);
        worker.buf = worker.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const entry = worker.pending.get(msg.id);
        if (!entry) continue;
        worker.pending.delete(msg.id);
        if (entry.key && msg.result && msg.result.state === 'ok') {
          this._cache.set(entry.key, msg.result);
          this._scheduleCacheSave();
        }
        entry.resolve(msg.result);
      }
    });
    worker.proc.stderr.on('data', (chunk) => appendWorkerLog('face', worker.proc, chunk));
    worker.proc.on('close', (code, signal) => {
      appendWorkerLog('face', worker.proc, `worker exited code=${code} signal=${signal}\n`);
      const failed = [...worker.pending.entries()];
      worker.pending.clear();
      for (const [, entry] of failed) entry.resolve({ state: 'error', faces: [], error: '识别 worker 意外退出' });
      const index = this._workers.indexOf(worker);
      if (index >= 0) this._workers.splice(index, 1);
    });
    this._workers.push(worker);
    return worker;
  }

  _startWorkers() {
    while (this._workers.length < WORKER_COUNT) this._spawnWorker();
  }

  // 素材超时判定 worker 已卡在解码上：摘掉并补一个新 worker，避免后续任务继续挂死在同一个进程。
  _restartWorker(worker) {
    const index = this._workers.indexOf(worker);
    if (index >= 0) this._workers.splice(index, 1);
    for (const [, entry] of worker.pending) entry.resolve({ state: 'error', faces: [], error: 'worker 已重启' });
    worker.pending.clear();
    try { worker.proc.kill(); } catch { /* 进程可能已退出，忽略 */ }
    this._startWorkers();
  }

  _pickWorker() {
    let best = this._workers[0];
    for (const worker of this._workers) {
      if (worker.pending.size < best.pending.size) best = worker;
    }
    return best;
  }

  // 只读缓存：用于复用历史识别得到的人脸向量，不触发重新推理。
  cachedAsset(file, options = {}) {
    const key = this._cacheKey(file, options);
    if (!key) return null;
    return this._cache.get(key) || null;
  }

  // ---- 真人判定：雕像/蜡像/绘画里的脸也会被检出，用单独一个 CLIP 进程逐脸复核 ----
  // 结果不做持久缓存：写入缓存的是纯检测结果，判定每次现算，改阈值后立刻生效。

  _startGate() {
    if (this._gate) return this._gate;
    const proc = spawn(this.python, [this._gateScript, '--worker'], { windowsHide: true, env: pythonEnvironment() });
    const gate = { proc, pending: new Map(), buf: '', ready: null };
    let markReady;
    gate.readyPromise = new Promise((resolve) => { markReady = resolve; });
    gate.proc.stdout.on('data', (chunk) => {
      gate.buf += chunk.toString('utf8');
      let idx;
      while ((idx = gate.buf.indexOf('\n')) >= 0) {
        const line = gate.buf.slice(0, idx);
        gate.buf = gate.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.ready !== undefined) { markReady(msg.ready === true); continue; }
        const entry = gate.pending.get(msg.id);
        if (!entry) continue;
        gate.pending.delete(msg.id);
        entry.resolve(msg.results && msg.results.length ? msg.results : null);
      }
    });
    gate.proc.stderr.on('data', (chunk) => appendWorkerLog('gate', gate.proc, chunk));
    gate.proc.on('close', () => {
      for (const [, entry] of gate.pending) entry.resolve(null);
      gate.pending.clear();
      if (this._gate === gate) this._gate = null;
      markReady(false);
    });
    this._gate = gate;
    return gate;
  }

  async checkHumanFaces(file, boxes) {
    if (!this._gateEnabled || !Array.isArray(boxes) || !boxes.length) return null;
    const gate = this._startGate();
    const ready = await gate.readyPromise;
    if (!ready) return null;
    const id = ++this._gateSeq;
    return new Promise((resolve) => {
      // 判定失败按“保留”处理，宁可多留一张也不要误删真人。
      const timer = setTimeout(() => { gate.pending.delete(id); resolve(null); }, 20000);
      gate.pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); } });
      gate.proc.stdin.write(JSON.stringify({ id, path: file, boxes }) + '\n');
    });
  }

  analyzeAsset(file, options = {}) {
    const key = this._cacheKey(file, options);
    if (key) {
      const cached = this._cache.get(key);
      if (cached) return Promise.resolve(cached);
    }
    this._startWorkers();
    const worker = this._pickWorker();
    const id = ++this._seq;
    const isVideo = /\.(mp4|mov|mkv|avi|webm|m4v|wmv|m2ts|mts|ts|mpg|mpeg|flv|3gp|vob|rmvb|rm)$/i.test(file);
    const timeoutMs = isVideo ? ASSET_VIDEO_TIMEOUT_MS : ASSET_IMAGE_TIMEOUT_MS;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
      const timer = setTimeout(() => {
        // 超时基本可判定 worker 卡在解码上：回错误结果并重启该 worker，不让后续任务继续挂死。
        finish({ state: 'error', faces: [], error: `素材处理超时（${Math.round(timeoutMs / 1000)}s），已跳过` });
        this._restartWorker(worker);
      }, timeoutMs);
      worker.pending.set(id, { resolve: finish, key });
      worker.proc.stdin.write(JSON.stringify({ id, path: file, maxVideoFrames: options.maxVideoFrames || VIDEO_FRAMES }) + '\n');
    });
  }
}

export { projectRoot, prototypeRoot, dependencyRoot, modelsRoot, pythonEnvironment };


