import { safePath } from './core';
import type { Local } from './core';

export async function restoreNewCopy(local: Local, source: string, bytes: Uint8Array, now = new Date()): Promise<string> {
  const original = source.split('/').slice(3).join('/');
  if (!/^_TriSync\/(backups|conflicts|incoming)\/[a-f0-9]{64}\//.test(source) || !safePath(original)) throw new Error('此文件不是有效的同步副本');
  const dot = original.lastIndexOf('.'); const split = dot > original.lastIndexOf('/') ? dot : original.length;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const existing = new Set((await local.list()).map(path => path.normalize('NFC').toLowerCase()));
  for (let index = 0; index < 1000; index++) {
    const path = `${original.slice(0, split)}（恢复 ${stamp}${index ? '-' + index : ''}）${original.slice(split)}`;
    if (!safePath(path)) throw new Error('恢复目标路径无效');
    if (existing.has(path.normalize('NFC').toLowerCase())) continue;
    // An expected null only creates a new file; a racing write is never replaced.
    if (await local.replace(path, bytes, null)) return path;
  }
  throw new Error('无法创建恢复副本，请检查同名文件或文件夹');
}
