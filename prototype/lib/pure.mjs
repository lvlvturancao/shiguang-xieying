// 从 server.mjs 抽离的纯函数：只依赖入参与内置模块，无副作用、不读可变全局状态。
// 便于独立单测；server.mjs 通过 import 复用，行为与抽离前保持一致。
import path from 'node:path';
import crypto from 'node:crypto';

export const imageExt = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.tif', '.tiff', '.bmp', '.cr2', '.cr3', '.nef', '.arw', '.dng', '.raf', '.rw2', '.orf', '.pef', '.srw']);
export const videoExt = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.m2ts', '.mts', '.ts', '.mpg', '.mpeg', '.flv', '.3gp', '.vob', '.rmvb', '.rm']);

// 语义化版本比较：left>right 返回 1，相等 0，小于 -1；兼容前缀 v 与预发布段。
export function compareVersion(left, right) {
  const parse = (value) => String(value || '').replace(/^v/i, '').split(/[.+-]/).map((part) => Number(part) || 0);
  const a = parse(left); const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0; const y = b[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// 稳定短 id：sha1 截断前 16 位十六进制。
export function id(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 16);
}

// 按扩展名判定媒体类型，未知返回 null。
export function typeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return imageExt.has(ext) ? 'image' : videoExt.has(ext) ? 'video' : null;
}

// 判断 candidate 是否位于 parent 目录内（含 parent 本身）。
export function isWithin(candidate, parent) {
  const c = path.resolve(candidate).toLowerCase();
  const p = path.resolve(parent).toLowerCase();
  return c === p || c.startsWith(`${p}${path.sep}`);
}

export function cosine(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

// 与 face-cluster.mjs 的 qualityScore 同口径：脸越大、越清晰、检测分越高，越可信。
export function faceQualityWeight(face) {
  const quality = face?.quality || {};
  const side = Number(quality.minSide || 0) || 1;
  const sharpness = Number(quality.sharpness || 0);
  const detector = Number(face?.score || 0.9);
  return side * (1 + Math.log1p(Math.max(0, sharpness))) * (0.5 + detector);
}

// 两组人脸向量两两算余弦，取 top-3 均值；空向量返回 null。
export function facePairScore(va, vb) {
  if (!va.length || !vb.length) return null;
  const all = [];
  for (const x of va) for (const y of vb) all.push(cosine(x, y));
  all.sort((x, y) => y - x);
  const top = all.slice(0, Math.min(3, all.length));
  return top.reduce((sum, value) => sum + value, 0) / top.length;
}

// 由人脸向量求归一化质心；无脸时回退 fallback。
export function personCentroidFromFaces(faces, fallback) {
  if (!faces.length) return Array.isArray(fallback) ? fallback : null;
  const dim = faces[0].embedding.length;
  const sum = new Array(dim).fill(0);
  for (const face of faces) for (let i = 0; i < dim; i += 1) sum[i] += face.embedding[i];
  let norm = 0;
  for (const value of sum) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return sum.map((value) => value / norm);
}

// 「疑似同一人」打分：质心分与代表脸 top3 均值取大，并返回贡献最高分的那一对脸。
export function suggestionScore(a, b) {
  const repsA = a.reps.map((face) => face.embedding);
  const repsB = b.reps.map((face) => face.embedding);
  const centroid = cosine(a.centroid, b.centroid);
  let best = { score: -2, faceA: null, faceB: null };
  const cross = [];
  for (const fa of a.reps) {
    for (const fb of b.reps) {
      const value = cosine(fa.embedding, fb.embedding);
      cross.push(value);
      if (value > best.score) best = { score: value, faceA: fa, faceB: fb };
    }
  }
  const repScore = cross.length ? facePairScore(repsA, repsB) : -1;
  return { score: Math.max(centroid, repScore), centroid, best };
}

// 校验 Windows 文件名合法；返回 null 表示通过，否则返回中文错误原因。
export function validateWindowsFileName(name) {
  if (typeof name !== 'string') return '新文件名不能为空';
  const trimmed = name.trim();
  if (!trimmed) return '新文件名不能为空';
  if (trimmed === '.' || trimmed === '..') return '新文件名无效';
  if (trimmed !== path.basename(trimmed) || /[\\/]/.test(trimmed)) return '只能修改文件名，不能包含路径';
  if (/^[\x00-\x1f]/.test(trimmed) || /[<>:"|?*\x00-\x1f]/.test(trimmed)) return '文件名包含 Windows 不允许的字符';
  if (/[ .]$/.test(trimmed)) return '文件名不能以空格或句点结尾';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(trimmed)) return '文件名是 Windows 保留名称';
  return null;
}

export function emptyFilterStats() {
  return { detected: 0, accepted: 0, filtered: 0, filteredSmall: 0, filteredBlurry: 0, filteredNonHuman: 0, filteredIgnored: 0, embeddingErrors: 0 };
}

// 把 source 的统计累加到 target（原地修改并返回 target）。
export function mergeFilterStats(target, source) {
  for (const key of Object.keys(target)) target[key] += Number(source?.[key] || 0);
  return target;
}
