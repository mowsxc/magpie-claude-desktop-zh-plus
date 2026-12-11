import fs from 'node:fs';
import crypto from 'node:crypto';

// 只读解析 Electron asar：读头部目录，按路径取单个文件，并按头部记录的 SHA256 分块校验。
// 不解压整个包（app.asar 有上百 MB），也不写任何文件。
function readHeader(fd) {
  const head = Buffer.alloc(16);
  if (fs.readSync(fd, head, 0, 16, 0) !== 16) throw new Error('asar 文件过短');
  const headerSize = head.readUInt32LE(4);
  const jsonLength = head.readUInt32LE(12);
  if (!jsonLength || jsonLength > headerSize || jsonLength > 64 * 1024 * 1024) throw new Error('asar 头部不合法');
  const raw = Buffer.alloc(jsonLength);
  if (fs.readSync(fd, raw, 0, jsonLength, 16) !== jsonLength) throw new Error('asar 头部读取不完整');
  return { tree: JSON.parse(raw.toString('utf8')), dataStart: 8 + headerSize };
}

function find(tree, innerPath) {
  let node = tree;
  for (const part of String(innerPath).split('/').filter(Boolean)) {
    node = node?.files?.[part];
    if (!node) return null;
  }
  return node;
}

function verify(buffer, integrity) {
  if (!integrity || integrity.algorithm !== 'SHA256') return true;
  const blockSize = Number(integrity.blockSize) || buffer.length || 1;
  const blocks = Array.isArray(integrity.blocks) ? integrity.blocks : [];
  for (let i = 0; i * blockSize < buffer.length; i += 1) {
    const digest = crypto.createHash('sha256').update(buffer.subarray(i * blockSize, (i + 1) * blockSize)).digest('hex');
    if (blocks[i] && blocks[i] !== digest) return false;
  }
  return !integrity.hash || crypto.createHash('sha256').update(buffer).digest('hex') === integrity.hash;
}

export function readAsarFile(asarPath, innerPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const { tree, dataStart } = readHeader(fd);
    const node = find(tree, innerPath);
    if (!node || node.files) throw new Error(`asar 里没有文件 ${innerPath}`);
    if (node.unpacked) throw new Error(`${innerPath} 在 unpacked 目录，不能从 asar 读取`);
    const size = Number(node.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 * 1024) throw new Error('asar 文件大小不合法');
    const buffer = Buffer.alloc(size);
    if (fs.readSync(fd, buffer, 0, size, dataStart + Number(node.offset)) !== size) throw new Error('asar 文件读取不完整');
    if (!verify(buffer, node.integrity)) throw new Error(`asar 内文件校验失败：${innerPath}`);
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

export function listAsarDir(asarPath, innerPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const node = find(readHeader(fd).tree, innerPath);
    return node?.files ? Object.keys(node.files) : null;
  } finally {
    fs.closeSync(fd);
  }
}
