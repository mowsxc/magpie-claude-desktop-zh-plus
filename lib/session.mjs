import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 把本机控制台的会话地址发布给 magpie 侧栏里的入口页（page/）。
// 目录以点开头：magpie 监视插件文件时会跳过隐藏目录，写这个文件不会触发插件重载。
// 测试或特殊部署可以通过 directory 参数换一个目录，避免覆盖真实宿主发布的地址。
const DEFAULT_DIR = fileURLToPath(new URL('../page/.runtime-session/', import.meta.url));
const PREFIX = 'globalThis.claudeZhPlusSession=';

export function createSessionPublisher(directory = DEFAULT_DIR) {
  const file = path.join(directory, 'current.js');
  let published = null;

  // 只撤销自己发布的那一份，避免误删另一个宿主刚写入的新地址。
  function retire() {
    if (!published) return;
    try {
      if (fs.readFileSync(file, 'utf8') === published) fs.unlinkSync(file);
    } catch { /* 文件已经不在了 */ }
    published = null;
  }

  function publish(url) {
    const body = PREFIX + JSON.stringify(url) + ';\n';
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
    published = body;
  }

  process.once('exit', retire);
  return { publish, retire, file };
}
