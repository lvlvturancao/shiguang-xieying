// 人脸聚类。
// 相比"逐张与质心比较、单遍贪心"的做法，这里做了几件事：
// 1) 先按人脸质量排序建组，避免糊脸、侧脸先占坑把质心拉偏；
// 2) 视频先"同一视频内聚类"合成一个单元（只取最清晰的几张算质心），再拿单元参与跨视频聚类：
//    一个人在一个视频里只投一票，不会被十几帧重复投票、被剪进别人的组；
// 3) 同一素材（同一个视频/同一张合影）里的不同单元永不合并：同框即不同人；
// 4) 聚类结束后把质心/代表脸高度相似的组合并（二次合并），解决"同一人被拆成两组"。
// 参数全部可通过环境变量覆盖，便于在不改代码的情况下对比效果。

import { pickRepresentatives, typicalCentroid, folderConflict } from './lib/pure.mjs';

const DEFAULTS = {
  threshold: 0.5,       // 单张脸并入已有组的最低相似度
  mergeThreshold: 0.52, // 两个组成组的最低相似度
  folderBonus: 0,       // 同文件夹加成已移除：它把合并门槛从 0.48 压到 0.43，正是"一群小孩被并成一人"的主因
  repLimit: 8,          // 每组保留的代表脸数量
  topK: 3,              // 与代表脸比对时取最相似的几张求平均
  coarseMargin: 0.22,   // 先用质心粗筛，低于 threshold - margin 的组直接跳过
  centroidBand: 0.1,    // 与组质心的相似度至少要达到 threshold - band，才能靠代表脸入组（防链式串联）
  maxMergeRounds: 12,
  // 视频专用：同一视频的多帧先合成单元；同一视频的不同单元绝不合并
  collapseByAsset: true,
  collapseThreshold: 0.45,
  collapseTopFaces: 3,
  mergeMinFaces: 1,
  // 同一素材的人脸是否互斥（视频单元层面必须开；视频内部的逐帧聚类要关，否则同一个人每帧都成一组）
  blockSameAsset: true,
  // 同一视频里只出现 1 帧的"路人单元"直接丢掉：16 帧采样里一闪而过的背景脸/海报脸，
  // 单独成组会把同一个视频挂到第二个、第三个人物下（实测短视频源 36% 的视频挂在 ≥2 组）。
  dropStrayUnits: true,
  // 需要几个视频单元共同认可才允许并进一个已经很厚（≥3 单元）的组，0/1 表示关闭
  videoSupport: 0,
  // 二次合并时"对上"的代表脸所占比例下限，0 表示关闭
  mergeQuorum: 0,
  // 代表脸角度多样化：新脸与现有代表脸的最高相似度低于此值，视为新角度，
  // 满员时替换掉内部最冗余（与其他代表脸最聚集）的一张，避免代表脸全挤在同一角度。
  repDiversity: 0.6,
  // 典型质心达到此值且目录无双向冲突时，不再被 reps 交叉分硬否决（质心主导旁路）
  highCentroidGate: 0.95,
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

// 单元（视频里的一簇多帧）取最清晰的几张算质心：糊帧会把质心拉偏，
// 但只取一张又太依赖角度，取前 3 张是实测最稳的折中。
function centroidOf(faces, limit) {
  const picked = [...faces].sort((a, b) => qualityScore(b) - qualityScore(a)).slice(0, limit || faces.length);
  const sum = new Array(picked[0].embedding.length).fill(0);
  for (const face of picked) for (let i = 0; i < sum.length; i += 1) sum[i] += face.embedding[i] / picked.length;
  return normalize(sum);
}

function createGroup(face) {
  return {
    faces: [face],
    sum: [...face.embedding],
    reps: [face.embedding],
    folders: new Set(face.folder == null ? [] : [face.folder]),
    assetIds: new Set(face.assetId ? [face.assetId] : []),
    firstIndex: 0,
    centroid: null,
    typical: null,
  };
}

// 质心缓存：以前每次比较都 normalize 一遍 512 维数组，1.4 万人脸要算几十秒；
// 组的质心只在有人脸并入时才变，缓存后同一轮的多次比较直接复用。
function groupCentroid(group) {
  if (!group.centroid) group.centroid = normalize(group.sum);
  return group.centroid;
}

// 典型质心缓存：剔除离群脸后加权平均，用于二次合并对比与落库；组变化后失效重算。
function groupTypical(group, options) {
  if (!group.typical) {
    group.typical = typicalCentroid(group.faces, { floor: options?.typicalFloor ?? 0.25 }) || groupCentroid(group);
  }
  return group.typical;
}

function groupScore(group, face, options) {
  // 同一素材里的另一个单元绝不并入（同框即不同人）
  if (options.blockSameAsset && face.assetId && group.assetIds.has(face.assetId)) return -1;
  const reps = group.reps.length ? group.reps : [groupCentroid(group)];
  const scores = reps.map((rep) => cosine(face.embedding, rep));
  const repScore = topKMean(scores, options.topK);
  const centroidScore = cosine(face.embedding, groupCentroid(group));
  // 质心明显不像时直接否决：不能再靠某一张代表脸把新人拉进组，
  // 否则一条弱边会把一群不同的人串成一片（person 88 那类）。
  if (centroidScore < options.threshold - options.centroidBand) return -1;
  // 视频单元要进已经很"厚"的组，必须有不止一个单元认它：
  // 一个长得像的单元就能挂进大组，是巨型混合组滚雪球的主要入口。
  // 组还小（<3 个视频单元）时不设此限，否则新出现的同一个人永远并不进来。
  if (face.assetType === 'video' && options.videoSupport >= 2) {
    const videoUnits = group.faces.filter((unit) => unit.assetType === 'video');
    if (videoUnits.length >= 3) {
      const supporting = videoUnits.filter((unit) => cosine(face.embedding, unit.embedding) >= options.threshold - 0.02).length;
      if (supporting < options.videoSupport) return -1;
    }
  }
  return repScore;
}

// 往代表脸集合里补一张脸：未满员直接加入；满员时只在新脸带来新角度、
// 且比当前最离群（离质心最远）的代表脸更贴近质心时，替换掉它，避免离群脸占住代表名额。
function addRep(group, embedding, options) {
  if (group.reps.length < options.repLimit) { group.reps.push(embedding); return; }
  const maxSim = Math.max(...group.reps.map((rep) => cosine(embedding, rep)));
  if (maxSim >= options.repDiversity) return; // 现有代表脸已覆盖这个角度
  const centroid = groupCentroid(group);
  const newFit = cosine(embedding, centroid);
  let worstIdx = -1;
  let worstFit = Infinity;
  for (let i = 0; i < group.reps.length; i += 1) {
    const fit = cosine(group.reps[i], centroid);
    if (fit < worstFit) { worstFit = fit; worstIdx = i; }
  }
  // 只在新脸比当前最离群的代表脸更贴近质心时才替换，避免离群脸挤掉典型脸。
  if (newFit > worstFit) group.reps[worstIdx] = embedding;
}

function absorb(target, incoming, repLimit) {
  target.faces.push(...incoming.faces);
  for (let i = 0; i < target.sum.length; i += 1) target.sum[i] += incoming.sum[i];
  target.reps = [...target.reps, ...incoming.reps].slice(0, repLimit);
  for (const folder of incoming.folders) target.folders.add(folder);
  for (const assetId of incoming.assetIds) target.assetIds.add(assetId);
  target.firstIndex = Math.min(target.firstIndex, incoming.firstIndex);
  target.centroid = null;
  target.typical = null;
}

// 组里"真实人脸"的数量（视频单元一个单元可能装着十几帧）
function memberCount(group) {
  return group.faces.reduce((sum, face) => sum + (face.faceCount || 1), 0);
}

function pairScore(a, b, options) {
  const centroidScore = cosine(groupTypical(a, options), groupTypical(b, options));
  const cross = [];
  for (const repA of a.reps) for (const repB of b.reps) cross.push(cosine(repA, repB));
  const repScore = topKMean(cross, options.topK);
  // 质心主导旁路：典型质心足够高、且目录无双向专属冲突时，同人双组不再被 reps 低分硬否决；
  // reps 仍取较大值做兜底参考，避免一对离群 reps 把分数拉到离谱。
  if (centroidScore >= options.highCentroidGate && !folderConflict([...a.folders], [...b.folders])) {
    return Math.max(centroidScore, repScore);
  }
  // 两组合并还要求"多数代表脸都对得上"：只看 top-3 均值时，两个不同的人只要各有几张
  // 同角度的脸就能合并，合并出来的大组再继续吸人，最后滚成几百张脸的混合组。
  // 其中一侧只有单张壳（≤1）时，代表脸样本太少，放宽多数比例，避免偏差角度的单人挂不回厚组。
  if (options.mergeQuorum > 0) {
    const floor = options.mergeThreshold - 0.08;
    const pass = cross.filter((value) => value >= floor).length / cross.length;
    const small = Math.min(memberCount(a), memberCount(b));
    const effQuorum = small <= 1 ? Math.min(options.mergeQuorum, 0.3) : options.mergeQuorum;
    if (pass < effQuorum) return -1;
  }
  // 两个组要合并，必须"整个组的质心"和"代表脸交叉分"同时达标：取较小值，
  // 防止两坨不同的人仅凭一对相似脸就被合并。
  return Math.min(centroidScore, repScore);
}

// 视频：同一素材的多帧先就地聚成一个人，再拿"单元"参与跨视频聚类。
// 这样一个人在一个视频里只贡献一个向量，不同的人即使长得像也不会被多帧投票粘连。
function collapseByAsset(faces, options) {
  const buckets = new Map();
  let solo = 0;
  for (const face of faces) {
    const key = face.assetType === 'video' && face.assetId ? face.assetId : `__solo_${solo++}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(face);
  }
  const units = [];
  for (const [key, list] of buckets) {
    const local = list.length > 1
      ? clusterFaces(list, { ...options, collapseByAsset: false, blockSameAsset: false, threshold: options.collapseThreshold, mergeThreshold: options.collapseThreshold, mergeMinFaces: 1 })
      : [{ faces: list, centroid: list[0].embedding }];
    const best = local.reduce((top, group) => (!top || group.faces.length > top.faces.length ? group : top), null);
    for (const group of local) {
      // 只闪 1 帧的次要单元当噪声丢掉（主单元至少 2 帧时）
      if (options.dropStrayUnits && best && group !== best && group.faces.length < 2 && best.faces.length >= 2) continue;
      const top = [...group.faces].sort((a, b) => qualityScore(b) - qualityScore(a))[0];
      units.push({
        embedding: centroidOf(group.faces, options.collapseTopFaces),
        score: top.score,
        quality: top.quality,
        // 保留原始素材 id：图片单元虽由 solo 键聚合，但同框互斥要靠 assetId 比对，不能清成 null。
        assetId: top.assetId ?? null,
        assetType: top.assetType,
        folder: top.folder,
        path: top.path,
        members: group.faces,
        faceCount: group.faces.length,
      });
    }
  }
  return units;
}

/**
 * @param {Array<{embedding:number[], assetId?:string, assetType?:string, folder?:string, quality?:object, score?:number}>} faces
 * @param {object} options 覆盖 DEFAULTS 的部分参数
 * @returns {Array<{faces:Array, centroid:number[], faceCount:number}>} 组按第一张脸在原数组中的顺序排列
 */
export function clusterFaces(faces, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const collapsed = opt.collapseByAsset ? collapseByAsset(faces, opt) : faces;
  const ordered = collapsed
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
      best.typical = null;
      addRep(best, face.embedding, opt);
      if (face.folder != null) best.folders.add(face.folder);
      if (face.assetId) best.assetIds.add(face.assetId);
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
        const a = groups[i];
        const b = groups[j];
        // 同素材的两个组默认不合并：一个视频/一张合影里出现两个单元，只能是两个人。
        // 例外：两组典型质心极高（同人强证据）、且目录无双向冲突时，豁免该限制——
        // 写真拼图（一图多脸）里的同人被拆成两组时，不应被同素材互斥误拦。
        const sharedAsset = opt.blockSameAsset && a.assetIds.size && [...b.assetIds].some((id) => a.assetIds.has(id));
        if (sharedAsset) {
          const bypassCentroid = cosine(groupTypical(a, opt), groupTypical(b, opt));
          const exempt = bypassCentroid >= opt.highCentroidGate && !folderConflict([...a.folders], [...b.folders]);
          if (!exempt) continue;
        }
        if (Math.min(memberCount(a), memberCount(b)) < opt.mergeMinFaces) continue;
        if (pairScore(a, b, opt) < opt.mergeThreshold) continue;
        absorb(a, b, opt.repLimit);
        groups.splice(j, 1);
        j -= 1;
        merged = true;
      }
    }
    if (!merged) break;
  }

  return groups
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map((group) => {
      // 视频单元里装着多帧，输出时展开成真实人脸，下游的计数、裁剪、预览都按人脸算。
      const faces = group.faces.flatMap((face) => face.members || [face]);
      return {
        faces,
        centroid: groupTypical(group, opt),
        faceCount: group.faces.reduce((sum, face) => sum + (face.faceCount || 1), 0),
        reps: pickRepresentatives(faces, opt.repLimit, opt.repDiversity),
      };
    });
}

export { DEFAULTS as CLUSTER_DEFAULTS };
