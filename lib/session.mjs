import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIR = fileURLToPath(new URL('../page/.runtime-session/', import.meta.url));
const PREFIX = 'globalThis.claudeZhPlusSession=';

export function createSessionPublisher(directory = DEFAULT_DIR) {
  const file = path.join(directory, 'current.js');
  let published = null;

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
