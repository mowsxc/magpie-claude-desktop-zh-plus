import fs from 'node:fs';
import crypto from 'node:crypto';

function readHeader(fd) {
  const head = Buffer.alloc(16);
  if (fs.readSync(fd, head, 0, 16, 0) !== 16) throw new Error('asar 文件过短');
  const headerSize = head.readUInt32LE(4);
  const jsonLength = head.readUInt32LE(12);
  if (!jsonLength || jsonLength > headerSize || jsonLength > 64 * 1024 * 1024) throw new Error('asar 头部不合法');
  const raw = Buffer.alloc(jsonLength);
  if (fs.readSync(fd, raw, 0, jsonLength, 16) !== jsonLength) throw new Error('asar 头部读取不完整');
  return { tree: JSON.parse(raw.toString('utf8')), raw, dataStart: 8 + headerSize };
}

// Read only the JSON header. Status checks need its hash but should not load a
// 180+ MB ion-dist.asar archive just to hash a few MB of header data.
export function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) !== 16) throw new Error('asar 文件过短');
    const headerSize = head.readUInt32LE(4);
    const jsonLength = head.readUInt32LE(12);
    if (!jsonLength || jsonLength > headerSize || jsonLength > 64 * 1024 * 1024) throw new Error('asar 头部不合法');
    const raw = Buffer.alloc(jsonLength);
    if (fs.readSync(fd, raw, 0, jsonLength, 16) !== jsonLength) throw new Error('asar 头部读取不完整');
    return raw;
  } finally { fs.closeSync(fd); }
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

function readEntry(fd, dataStart, node, innerPath) {
  if (!node || node.files) throw new Error(`asar 里没有文件 ${innerPath}`);
  if (node.unpacked) throw new Error(`${innerPath} 在 unpacked 目录，不能从 asar 读取`);
  const size = Number(node.size);
  if (!Number.isSafeInteger(size) || size < 0 || size > 256 * 1024 * 1024) throw new Error('asar 文件大小不合法');
  const offset = Number(node.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('asar 文件偏移不合法');
  const buffer = Buffer.alloc(size);
  if (fs.readSync(fd, buffer, 0, size, dataStart + offset) !== size) throw new Error('asar 文件读取不完整');
  if (!verify(buffer, node.integrity)) throw new Error(`asar 内文件校验失败：${innerPath}`);
  return buffer;
}

export function readAsarFile(asarPath, innerPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const { tree, dataStart } = readHeader(fd);
    return readEntry(fd, dataStart, find(tree, innerPath), innerPath);
  } finally { fs.closeSync(fd); }
}

// Read several small payloads from one archive while parsing its header only
// once. Status polling uses this for the base and dynamic catalog together.
export function readAsarFiles(asarPath, innerPaths) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const { tree, dataStart } = readHeader(fd);
    const out = new Map();
    for (const innerPath of innerPaths) {
      const node = find(tree, innerPath);
      out.set(innerPath, node ? readEntry(fd, dataStart, node, innerPath) : null);
    }
    return out;
  } finally { fs.closeSync(fd); }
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

// 递归列出 innerPath 下所有文件（相对 innerPath 的 posix 路径）。
export function listAsarFiles(asarPath, innerPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const node = find(readHeader(fd).tree, innerPath);
    const out = [];
    const walk = (dir, current) => {
      if (!dir?.files) return;
      for (const [name, entry] of Object.entries(dir.files)) {
        const next = current ? current + '/' + name : name;
        if (entry?.files) walk(entry, next);
        else if (typeof entry?.size === 'number') out.push(next);
      }
    };
    walk(node, '');
    return out;
  } finally {
    fs.closeSync(fd);
  }
}
