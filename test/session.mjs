import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionPublisher } from '../lib/session.mjs';

test('session 写入 ts/beat，页面可判断新鲜度', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-session-'));
  const pub = createSessionPublisher(dir);
  const url = 'http://127.0.0.1:12345/#token=' + 'a'.repeat(64);
  pub.publish(url);
  const body = fs.readFileSync(path.join(dir, 'current.js'), 'utf8');
  assert.match(body, /globalThis\.claudeZhPlusSession=/);
  const data = JSON.parse(body.replace(/^globalThis\.claudeZhPlusSession=/, '').trim().replace(/;$/, ''));
  assert.equal(data.url, url);
  assert.equal(typeof data.ts, 'number');
  assert.equal(data.beat, true);
  pub.retire();
});

test('启动时删除死宿主遗留的 session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-session-dead-'));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: 99999999 }));
  fs.writeFileSync(path.join(dir, 'current.js'), 'globalThis.claudeZhPlusSession={"url":"http://127.0.0.1:1/","ts":1};\n');
  createSessionPublisher(dir); // 构造时清理
  assert.equal(fs.existsSync(path.join(dir, 'current.js')), false, '死宿主 session 被删除');
});

test('page 端 freshSession 识别过期 ts', () => {
  const src = fs.readFileSync(new URL('../page/app.js', import.meta.url), 'utf8');
  assert.match(src, /STALE_MS = 12000/);
  assert.match(src, /Math\.abs\(Date\.now\(\) - s\.ts\) < STALE_MS/);
  assert.match(src, /session\?\.url/, '解析新格式 url 字段');
});
