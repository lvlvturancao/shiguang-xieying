import { joinScore, pickRepresentatives } from './pure.mjs';

function unitVector(vector) {
  if (!Array.isArray(vector) || !vector.length) return null;
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum);
  return length ? vector.map((value) => value / length) : null;
}

function mergeCentroid(a, aCount, b, bCount) {
  if (!a) return b;
  if (!b) return a;
  const wa = Math.max(0, Number(aCount) || 0), wb = Math.max(0, Number(bCount) || 0);
  const total = wa + wb;
  if (!total) return a;
  const merged = a.map((value, index) => value * (wa / total) + (b[index] ?? 0) * (wb / total));
  return unitVector(merged) || a;
}

// 已命名或手动合并过的分组都算锚点：手动改名、自动命名、历史命名都保留，全量重跑不被自动聚类拆散；
// 分类不合理时可在前端撤销命名，标记清空后下次全量重跑按新簇重建。
function isAnchorPerson(person) {
  return Boolean(person) && ((person.name && !/^待确认人物\s*\d+$/.test(person.name)) || (Array.isArray(person.mergedIds) && person.mergedIds.length > 0));
}

/**
 * 把本轮聚类结果 groups 挂到现有分组 previous 上。
 * - incremental：现有分组全部保留，新脸并入最相似的组，并不上就新建。
 * - full：同样以现有分组为锚点回灌；本次没被新聚类接上的旧分组，只有人工锚点保留，自动旧壳以新聚类为准丢弃。
 */
export function composePeopleFromGroups(groups, { mode, previous = [], sourceId, includeFolders }) {
  const joinThreshold = Number(process.env.FACE_CLUSTER_JOIN || 0.5);
  const kept = previous.map((person) => ({ ...person, _matched: false }));
  let nextIndex = kept.reduce((max, person) => {
    const matched = /-person-(\d+)$/.exec(String(person.id || ''));
    return matched ? Math.max(max, Number(matched[1])) : max;
  }, 0);
  let joined = 0, created = 0;
  for (const group of groups) {
    const centroid = unitVector(group.centroid);
    let best = null, bestScore = -1;
    for (const person of kept) {
      if (!person.centroid) continue;
      const score = joinScore({ centroid: person.centroid, reps: person.reps }, { centroid: group.centroid, reps: group.reps });
      if (score > bestScore) { bestScore = score; best = person; }
    }
    if (best && bestScore >= joinThreshold) {
      const gained = group.faces.map(({ embedding, ...face }) => face);
      const anchor = isAnchorPerson(best);
      const rebuild = best.pendingRebuild === true || (mode === 'full' && !anchor);
      if (rebuild && !best._rebuilt) {
        // 非锚点旧壳首次被新簇接上：以本次新聚类重建，丢弃历史残留 hits；
        // 旧质心基于残留脸不可信，一并用新簇质心替换，避免把残留脸的向量摊进新质心。
        best.hits = [...gained];
        best.assetIds = [...new Set(group.faces.map((face) => face.assetId))];
        if (includeFolders) best.folders = [...new Set(group.faces.map((face) => face.folder))];
        best.centroid = group.centroid;
        best.reps = group.reps || [];
        best.representativeAssetId = group.faces[0]?.assetId;
        best.representativePath = group.faces[0]?.path;
        best.representativeBox = group.faces[0]?.box;
        best.representativeFrameIndex = group.faces[0]?.frameIndex;
        delete best.pendingRebuild;
        best._rebuilt = true;
      } else {
        best.hits = [...(best.hits || []), ...gained];
        best.assetIds = [...new Set([...(best.assetIds || []), ...group.faces.map((face) => face.assetId)])];
        if (includeFolders) best.folders = [...new Set([...(best.folders || []), ...group.faces.map((face) => face.folder)])];
        best.centroid = mergeCentroid(best.centroid, best.faceCount - gained.length, centroid, gained.length);
        // 并入新簇后重选代表脸：旧代表脸 + 新簇人脸一起按质量与角度多样化重挑。
        best.reps = pickRepresentatives([...(best.reps || []), ...group.faces], 8);
      }
      best.faceCount = best.hits.length;
      best._matched = true;
      joined += 1;
    } else {
      nextIndex += 1;
      created += 1;
      kept.push({
        id: `${sourceId}-person-${nextIndex}`,
        name: `待确认人物 ${nextIndex}`,
        sourceId,
        faceCount: group.faces.length,
        assetIds: [...new Set(group.faces.map((face) => face.assetId))],
        folders: includeFolders ? [...new Set(group.faces.map((face) => face.folder))] : [],
        hits: group.faces.map(({ embedding, ...face }) => face),
        centroid: group.centroid,
        reps: group.reps || [],
        representativeAssetId: group.faces[0]?.assetId,
        representativePath: group.faces[0]?.path,
        representativeBox: group.faces[0]?.box,
        representativeFrameIndex: group.faces[0]?.frameIndex,
        _matched: true,
      });
    }
  }
  let result = mode === 'full' ? kept.filter((person) => person._matched || isAnchorPerson(person)) : kept;
  // 增量下，撤销命名后待重建、且本轮新聚类没接上的旧壳直接丢弃，不再保留残留分组。
  result = result.filter((person) => !(person.pendingRebuild === true && !person._matched));
  for (const person of result) { delete person._matched; delete person._rebuilt; }
  return { people: result, joined, created };
}
