import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const DEFAULT_DIR = fileURLToPath(new URL('../page/.runtime-session/', import.meta.url));
const PREFIX = 'globalThis.claudeZhPlusSession=';
const BEAT_MS = 3000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

export function createSessionPublisher(directory = DEFAULT_DIR) {
  const file = path.join(directory, 'current.js');
  const ownerFile = path.join(directory, 'owner.json');
  let publishedUrl = null;
  let beatTimer = null;

  // 启动时删除死宿主留下的 session，避免页面读到旧实例 URL（官方 magpie page 同款机制）。
  try {
    const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    if (owner && Number.isInteger(owner.pid) && owner.pid !== process.pid && !pidAlive(owner.pid)) {
      try { fs.unlinkSync(file); } catch { /* 已清理 */ }
    }
  } catch { /* 无 owner */ }

  function write(url, beat) {
    const body = PREFIX + JSON.stringify({ url, ts: Date.now(), beat }) + ';\n';
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function retire() {
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
    if (!publishedUrl) return;
    try {
      const cur = fs.readFileSync(file, 'utf8');
      if (cur.includes(JSON.stringify(publishedUrl))) fs.unlinkSync(file);
    } catch { /* 文件已经不在了 */ }
    try { fs.unlinkSync(ownerFile); } catch { /* 已清理 */ }
    publishedUrl = null;
  }

  function publish(url) {
    publishedUrl = url;
    try {
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    } catch { /* 忽略 */ }
    write(url, true);
    if (!beatTimer) {
      beatTimer = setInterval(() => {
        if (!publishedUrl) return;
        try { write(publishedUrl, true); } catch { /* 忽略 */ }
      }, BEAT_MS);
      beatTimer.unref?.();
    }
  }

  process.once('exit', retire);
  return { publish, retire, file };
}
