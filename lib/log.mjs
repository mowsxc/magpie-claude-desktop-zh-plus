import fs from 'node:fs';
import path from 'node:path';

function text(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

// 文件日志 + 内存环形缓冲。宿主进程的 stdout 可能承载协议，所以绝不写 console。
export function createLogger(directory, { maxBytes = 2 * 1024 * 1024, ringSize = 300 } = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'plus.log');
  const ring = [];
  function log(...parts) {
    const line = `${new Date().toISOString()} ${parts.map(text).join(' ')}`;
    ring.push(line);
    if (ring.length > ringSize) ring.shift();
    try {
      try { if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`); } catch { /* 首次写入时文件不存在 */ }
      fs.appendFileSync(file, `${line}\n`);
    } catch { /* 日志失败不应影响功能 */ }
  }
  log.tail = (count = 100) => ring.slice(-count);
  log.file = file;
  return log;
}
