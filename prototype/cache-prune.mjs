import path from 'node:path';
import fs from 'node:fs/promises';

/**
 * 按总容量对缓存目录做 LRU 清理。
 * 只按修改时间淘汰，且跳过刚刚写入的文件，避免把正在浏览的那屏删掉又立刻重算。
 * 返回统计信息，方便单测和日志。
 */
export async function pruneCacheDir({ dir, limitMb, minAgeMs = 5 * 60 * 1000, log = () => {} }) {
  const limit = Math.max(0.001, Number(limitMb) || 1) * 1024 * 1024;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return { removed: 0, beforeMb: 0, afterMb: 0, freedMb: 0 }; }
  const files = [];
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    try {
      const info = await fs.stat(full);
      files.push({ full, size: info.size, at: info.mtimeMs });
      total += info.size;
    } catch { /* 正在写入或已被删 */ }
  }
  const beforeMb = total / 1048576;
  if (total <= limit) return { removed: 0, beforeMb, afterMb: beforeMb, freedMb: 0 };
  const target = limit * 0.8;
  const cutoff = Date.now() - minAgeMs;
  files.sort((left, right) => left.at - right.at);
  let removed = 0;
  let freed = 0;
  for (const file of files) {
    if (total - freed <= target) break;
    if (file.at > cutoff) continue;
    try {
      await fs.rm(file.full, { force: true });
      freed += file.size;
      removed += 1;
    } catch { /* 被占用就跳过 */ }
  }
  const afterMb = (total - freed) / 1048576;
  if (removed) log(`缓存清理 ${removed} 个 / ${(freed / 1048576).toFixed(1)}MB，${beforeMb.toFixed(1)}MB → ${afterMb.toFixed(1)}MB`);
  return { removed, beforeMb, afterMb, freedMb: freed / 1048576 };
}
