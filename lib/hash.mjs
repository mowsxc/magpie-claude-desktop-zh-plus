import crypto from 'node:crypto';

// 统一 SHA-256：字符串按 UTF-8 字节计算，与 Buffer 入参结果一致。
export function sha256(value) {
  const buf = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return crypto.createHash('sha256').update(buf).digest('hex');
}
