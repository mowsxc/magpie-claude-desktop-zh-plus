import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packAsar, headerHash, parseAsar, whitelistTargets, patchExe, exeHash, status } from '../lib/copy/zh.js';

const NEEDLE = '"pt-BR","id-ID"]';
const REPLACE = '"pt-BR","id-ID","zh-Hans"]';

function makeAsar(file) {
  const js = Buffer.from(`const locales=${NEEDLE};`, 'utf8');
  const header = { files: { assets: { files: { 'shared.js': { size: js.length, offset: '0' } } } } };
  let jsonText = JSON.stringify(header);
  while (Buffer.byteLength(jsonText) % 4 !== 2) jsonText += ' ';
  const jsonSize = Buffer.byteLength(jsonText);
  const base = jsonSize + 18;
  const out = Buffer.alloc(base + js.length);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(jsonSize + 10, 4);
  out.writeUInt32LE(jsonSize + 6, 8);
  out.writeUInt32LE(jsonSize, 12);
  out.write(jsonText, 16, 'utf8');
  js.copy(out, base);
  fs.writeFileSync(file, out);
  return js;
}

test('副本核心：asar 加中文资源与白名单后偏移有效、头部哈希稳定', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-copy-'));
  const src = path.join(dir, 'ion-dist.asar');
  const out = path.join(dir, 'new.asar');
  makeAsar(src);
  const ar = parseAsar(src);
  assert.deepEqual(whitelistTargets(ar).map((t) => t.path), ['/assets/shared.js']);

  const zh = Buffer.from('{"hello":"你好"}', 'utf8');
  const res = packAsar(src, out, {
    add: [{ path: 'i18n/zh-Hans.json', data: zh }],
    patchJs: ['/assets/shared.js']
  });
  assert.equal(res.added, 2);
  assert.equal(res.patched, 1);
  assert.match(fs.readFileSync(out).toString('utf8'), /zh-Hans/);

  const packed = parseAsar(out);
  const entry = packed.header.files.i18n.files['zh-Hans.json'];
  const start = packed.base + Number(entry.offset);
  assert.equal(fs.readFileSync(out).subarray(start, start + entry.size).toString('utf8'), zh.toString('utf8'));
  const jsEntry = packed.header.files.assets.files['shared.js'];
  const jsStart = packed.base + Number(jsEntry.offset);
  assert.match(fs.readFileSync(out).subarray(jsStart, jsStart + jsEntry.size).toString('utf8'), /zh-Hans/);
  assert.match(headerHash(out), /^[a-f0-9]{64}$/);
});

test('副本核心：exe 内嵌 asar 哈希可被替换且可读取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-copy-'));
  const exe = path.join(dir, 'claude.exe');
  const anchor = '"file":"resources\\\\ion-dist.asar","alg":"SHA256","value":"';
  const old = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  fs.writeFileSync(exe, Buffer.from('prefix' + anchor + old + 'suffix', 'latin1'));
  assert.equal(exeHash(exe).hash, old);
  const changed = patchExe(exe, next);
  assert.equal(changed.changed, true);
  assert.equal(exeHash(exe).hash, next);
  assert.equal(patchExe(exe, next).changed, false);
});

test('副本状态包含官方更新信息', () => {
  const s = status();
  assert.ok(s.update);
  assert.ok('lastSeenVersion' in s.update);
  assert.ok('staged' in s.update);
  assert.ok('appliedTimes' in s.update);
});
