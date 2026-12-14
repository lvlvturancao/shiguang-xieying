// 人脸聚类。
// 相比"逐张与质心比较、单遍贪心"的做法，这里做了三件事：
// 1) 先按人脸质量排序建组，避免糊脸、侧脸先占坑把质心拉偏；
// 2) 与组内质量最高的若干张代表脸做 top-k 平均比对，而不是只看质心；
// 3) 聚类结束后把质心/代表脸高度相似的组合并（二次合并），解决"同一人被拆成两组"。
// 参数全部可通过环境变量覆盖，便于在不改代码的情况下对比效果。

const DEFAULTS = {
  threshold: 0.48,      // 单张脸并入已有组的最低相似度
  mergeThreshold: 0.52, // 两个组成组的最低相似度
  folderBonus: 0.05,    // 同一文件夹内出现时的加成（连拍、同一场景）
  repLimit: 8,          // 每组保留的代表脸数量
  topK: 3,              // 与代表脸比对时取最相似的几张求平均
  coarseMargin: 0.22,   // 先用质心粗筛，低于 threshold - margin 的组直接跳过
  maxMergeRounds: 12,
};

export function cosine(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

function qualityScore(face) {
  const quality = face.quality || {};
  const side = Number(quality.minSide || 0) || 1;
  const sharpness = Number(quality.sharpness || 0);
  const detector = Number(face.score || 0.9);
  return side * (1 + Math.log1p(Math.max(0, sharpness))) * (0.5 + detector);
}

function topKMean(scores, k) {
  if (!scores.length) return -1;
  const sorted = [...scores].sort((a, b) => b - a);
  const count = Math.min(k, sorted.length);
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += sorted[i];
  return sum / count;
}

function normalize(vec) {
  let norm = 0;
  for (const value of vec) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return vec.map((value) => value / norm);
}

function createGroup(face) {
  return {
    faces: [face],
    sum: [...face.embedding],
    reps: [face.embedding],
    folders: new Set(face.folder == null ? [] : [face.folder]),
    firstIndex: 0,
  };
}

function groupCentroid(group) {
  return normalize(group.sum);
}

function groupScore(group, face, options) {
  const reps = group.reps.length ? group.reps : [groupCentroid(group)];
  const scores = reps.map((rep) => cosine(face.embedding, rep));
  let score = topKMean(scores, options.topK);
  if (face.folder != null && group.folders.has(face.folder)) score = Math.min(1, score + options.folderBonus);
  return score;
}

function absorb(target, incoming, repLimit) {
  target.faces.push(...incoming.faces);
  for (let i = 0; i < target.sum.length; i += 1) target.sum[i] += incoming.sum[i];
  target.reps = [...target.reps, ...incoming.reps].slice(0, repLimit);
  for (const folder of incoming.folders) target.folders.add(folder);
  target.firstIndex = Math.min(target.firstIndex, incoming.firstIndex);
}

function pairScore(a, b, options) {
  const centroidScore = cosine(groupCentroid(a), groupCentroid(b));
  const cross = [];
  for (const repA of a.reps) for (const repB of b.reps) cross.push(cosine(repA, repB));
  return Math.max(centroidScore, topKMean(cross, options.topK));
}

/**
 * @param {Array<{embedding:number[], folder?:string, quality?:object, score?:number}>} faces
 * @param {object} options 覆盖 DEFAULTS 的部分参数
 * @returns {Array<{faces:Array, centroid:number[], faceCount:number}>} 组按第一张脸在原数组中的顺序排列
 */
export function clusterFaces(faces, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const ordered = faces
    .map((face, index) => ({ face, index }))
    .sort((a, b) => qualityScore(b.face) - qualityScore(a.face) || a.index - b.index);

  const groups = [];
  for (const { face, index } of ordered) {
    let best = null;
    let bestScore = -1;
    for (const group of groups) {
      const coarse = cosine(face.embedding, groupCentroid(group));
      if (coarse < opt.threshold - opt.coarseMargin) continue;
      const score = groupScore(group, face, opt);
      if (score > bestScore) { bestScore = score; best = group; }
    }
    if (best && bestScore >= opt.threshold) {
      best.faces.push(face);
      for (let i = 0; i < best.sum.length; i += 1) best.sum[i] += face.embedding[i];
      if (best.reps.length < opt.repLimit) best.reps.push(face.embedding);
      if (face.folder != null) best.folders.add(face.folder);
      best.firstIndex = Math.min(best.firstIndex, index);
    } else {
      const group = createGroup(face);
      group.firstIndex = index;
      groups.push(group);
    }
  }

  // 二次合并：同一人在不同角度/光线下可能各自成组，这里把高度相似的组合起来。
  for (let round = 0; round < opt.maxMergeRounds; round += 1) {
    let merged = false;
    for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        if (pairScore(groups[i], groups[j], opt) < opt.mergeThreshold) continue;
        absorb(groups[i], groups[j], opt.repLimit);
        groups.splice(j, 1);
        j -= 1;
        merged = true;
      }
    }
    if (!merged) break;
  }

  return groups
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map((group) => ({ faces: group.faces, centroid: groupCentroid(group), faceCount: group.faces.length }));
}

export { DEFAULTS as CLUSTER_DEFAULTS };
