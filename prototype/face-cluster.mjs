// 人脸聚类。
// 相比"逐张与质心比较、单遍贪心"的做法，这里做了三件事：
// 1) 先按人脸质量排序建组，避免糊脸、侧脸先占坑把质心拉偏；
// 2) 与组内质量最高的若干张代表脸做 top-k 平均比对，而不是只看质心；
// 3) 聚类结束后把质心/代表脸高度相似的组合并（二次合并），解决"同一人被拆成两组"。
// 参数全部可通过环境变量覆盖，便于在不改代码的情况下对比效果。

const DEFAULTS = {
  threshold: 0.5,       // 单张脸并入已有组的最低相似度
  mergeThreshold: 0.52, // 两个组成组的最低相似度
  folderBonus: 0,       // 同文件夹加成已移除：它把合并门槛从 0.48 压到 0.43，正是"一群小孩被并成一人"的主因
  repLimit: 8,          // 每组保留的代表脸数量
  topK: 3,              // 与代表脸比对时取最相似的几张求平均
  coarseMargin: 0.22,   // 先用质心粗筛，低于 threshold - margin 的组直接跳过
  centroidBand: 0.1,    // 与组质心的相似度至少要达到 threshold - band，才能靠代表脸入组（防链式串联）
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
    centroid: null,
  };
}

// 质心缓存：以前每次比较都 normalize 一遍 128 维数组，1.4 万人脸要算 31 秒；
// 组的质心只在有人脸并入时才变，缓存后同一轮的多次比较直接复用。
function groupCentroid(group) {
  if (!group.centroid) group.centroid = normalize(group.sum);
  return group.centroid;
}

function groupScore(group, face, options) {
  const reps = group.reps.length ? group.reps : [groupCentroid(group)];
  const scores = reps.map((rep) => cosine(face.embedding, rep));
  const repScore = topKMean(scores, options.topK);
  const centroidScore = cosine(face.embedding, groupCentroid(group));
  // 质心明显不像时直接否决：不能再靠某一张代表脸把新人拉进组，
  // 否则一条弱边会把一群不同的人串成一片（person 88 那类）。
  // 但只用"平均"会过度拆散同一个人不同角度（质心落在多个角度之间），所以这里用带宽而不是取平均。
  if (centroidScore < options.threshold - options.centroidBand) return -1;
  return repScore;
}

function absorb(target, incoming, repLimit) {
  target.faces.push(...incoming.faces);
  for (let i = 0; i < target.sum.length; i += 1) target.sum[i] += incoming.sum[i];
  target.reps = [...target.reps, ...incoming.reps].slice(0, repLimit);
  for (const folder of incoming.folders) target.folders.add(folder);
  target.firstIndex = Math.min(target.firstIndex, incoming.firstIndex);
  target.centroid = null;
}

function pairScore(a, b, options) {
  const centroidScore = cosine(groupCentroid(a), groupCentroid(b));
  const cross = [];
  for (const repA of a.reps) for (const repB of b.reps) cross.push(cosine(repA, repB));
  // 两个组要合并，必须"整个组的质心"和"代表脸交叉分"同时达标：取较小值，
  // 防止两坨不同的人仅凭一对相似脸就被合并。
  return Math.min(centroidScore, topKMean(cross, options.topK));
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
      best.centroid = null;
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
