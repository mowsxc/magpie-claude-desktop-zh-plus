// 补译工具：把官方未提供中文的文案（开发者菜单、Auto memory 设置页等）
// 按英文原文反查真实 key，合并进 base 译文包，并重算 hash / 文件名 / meta。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readAsarFile, listAsarDir } from '../lib/asar.mjs';
import { findClaudePackage } from '../lib/catalog.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const BASE_DIR = path.join(ROOT, 'catalogs/zh-Hans/base');
// 官方 bundle 里撇号/省略号有直弯混用，匹配时归一化。
const norm = (s) => String(s).replace(/[’']/g, "'").replace(/…/g, '...');

// 英文原文 -> 中文译文。脚本从官方资源反查 key，避免手写哈希 key。
const TRANSLATIONS = new Map([
  // 用户点名的设置页文案
  ['Claude saves and uses notes on this computer, including in the terminal.', 'Claude 会在此电脑上保存并使用笔记，包括在终端中。'],
  ['Claude saves and uses notes. Applies to all your folders and the terminal.', 'Claude 会保存并使用笔记，适用于你的所有文件夹和终端。'],
  ['Auto memory', '自动记忆'],
  ['Claude saves to memory only while it’s working on a message from you.', 'Claude 只在处理你的消息时才会保存到记忆。'],
  ['Notes Claude saves while working here', 'Claude 在此工作时保存的笔记'],
  ['Notes appear here as Claude works. You can also ask it to remember something.', 'Claude 工作时，笔记会显示在这里。你也可以让它记住某些内容。'],
  ['Shared with Claude Code in your terminal and IDE for this folder or repository.', '与你终端和 IDE 中的 Claude Code 共享，适用于此文件夹或代码仓库。'],
  // 开发者菜单
  ['Developer', '开发者'],
  ['Developer website', '开发者网站'],
  ['Toggle Developer Tools', '切换开发者工具'],
  ['Open Developer Config File', '打开开发者配置文件'],
  ['Show Dev Tools', '显示开发者工具'],
  ['Show All Dev Tools', '显示所有开发者工具'],
  ['Couldn’t load developer settings', '无法加载开发者设置'],
  ['Couldn\'t load developer settings', '无法加载开发者设置'],
  ['Couldn’t enable developer mode', '无法启用开发者模式'],
  ['Couldn\'t enable developer mode', '无法启用开发者模式'],
  ['Couldn’t save developer settings. Check write access to Claude\'s settings folder, then try again.', '无法保存开发者设置。请检查 Claude 设置文件夹的写入权限，然后重试。'],
  ['Developer mode allows access to developer tools and debugging features. Only enable this if you know what you’re doing.', '开发者模式可访问开发者工具和调试功能。只有了解其用途时才启用。'],
  ['Enable Developer Mode…', '启用开发者模式…'],
  ['Enable Developer Mode?', '启用开发者模式？'],
  ['Your organization has turned off Developer Mode, so extensions can’t be installed from a folder.', '你的组织已关闭开发者模式，因此无法从文件夹安装扩展。'],
  // 官方 en-US 新增、随包译文遗漏的文案
  ['Off for security: A Code session your organization ran could have changed “{place}”, which this server uses. Check the files there, then change the config file to use another folder, or remove the server from the config file.', '出于安全考虑已关闭：你所在组织运行的 Code 会话可能更改了此服务器使用的“{place}”。请检查该处文件，然后修改配置文件改用其他文件夹，或从配置中移除此服务器。'],
  ['copy your sign-in for {site} to {name}’s browser', '将你在 {site} 的登录状态复制到 {name} 的浏览器'],
  ['{host} leads to a private address, not the internet. On another network, or if whoever runs that name changes it, Claude could read and act on a different device’s pages without asking. You can remove this site under Allowed sites in Settings.', '{host} 指向私有地址，而非互联网。在其他网络中，或该名称的管理者更改了指向时，Claude 可能在未经询问的情况下读取并操作另一台设备的页面。你可以在「设置」→「允许的网站」中移除此网站。'],
  ['Your antivirus software blocked the file. If you trust it, allow it there, then download it again.', '杀毒软件拦截了该文件。如信任此文件，请在杀毒软件中放行后重新下载。'],
  ['Claude needs to fix file ownership so auto-updates can work correctly.', 'Claude 需要修复文件所有权，自动更新才能正常工作。'],
  ['list the sites you’re signed into in {browser}', '列出你在 {browser} 中已登录的网站'],
  ['If this site is on a private network, it’s blocked in SSH sessions. You can copy the address into your default browser. Otherwise, check the address and your connection.', '如果此网站位于私有网络，则会在 SSH 会话中被阻止。你可以将地址复制到默认浏览器打开；否则请检查地址和网络连接。'],
  ['change one of its security settings', '更改其某项安全设置'],
  ['list the sites you’re signed into in {browser}, to bring them into this cloud session’s browser', '列出你在 {browser} 中已登录的网站，以导入此云端会话的浏览器'],
  ['{count} of your MCP servers are off because Code sessions your organization ran could have changed folders they use.', '你有 {count} 个 MCP 服务器已关闭，因为你所在组织运行的 Code 会话可能更改了它们使用的文件夹。'],
  ['sign in to {host} as “{login}”', '以“{login}”身份登录 {host}'],
  ['Claude will {reason}. macOS may also ask for your login password to unlock that browser’s saved data.', 'Claude 将{reason}。macOS 可能还会要求你输入登录密码，以解锁该浏览器保存的数据。'],
  ['list the sites you’re signed into in {browser}, to bring them into Cowork’s browser', '列出你在 {browser} 中已登录的网站，以导入 Cowork 的浏览器'],
  ['sign in to {host}', '登录 {host}'],
  ['{count} of your MCP servers are off for different reasons. Open Settings to see why.', '你有 {count} 个 MCP 服务器因不同原因已关闭。打开「设置」查看原因。'],
  ['verify your identity on $1', '在 $1 上验证你的身份'],
  ['New Code Window', '新建 Code 窗口'],
  ['Your MCP server {name} is off because a Code session your organization ran could have changed a folder it uses.', '你的 MCP 服务器 {name} 已关闭，因为你所在组织运行的 Code 会话可能更改了它使用的文件夹。'],
  ['Claude will copy your sign-in for {site} to {name}’s browser.', 'Claude 会将你在 {site} 的登录状态复制到 {name} 的浏览器。'],
  ['Can’t open {host}', '无法打开 {host}'],
  ['Your antivirus software blocked {filename}. If you trust it, allow it there, then download it again.', '杀毒软件拦截了 {filename}。如信任此文件，请在杀毒软件中放行后重新下载。'],
  ['Claude will change one of its security settings.', 'Claude 将更改其某项安全设置。'],
  ['Claude will {reason}.', 'Claude 将{reason}。'],
  // 已有 key 但值与英文一致的常见界面词
  ['Team', '团队'],
  ['Remote Control', '远程控制'],
  ['Remote control', '远程控制'],
  ['Design', '设计'],
  ['Enterprise', '企业版'],
  ['Free', '免费'],
  ['Caps Lock', '大写锁定'],
  ['Artifact', '工件'],
]);

// 已知 key 的译文修正：覆盖已有值（Setup 与 Settings 都译"设置"会误导，
// 这个 Setup 用在桌面端开发者模式的第三方推理配置场景，改为"配置"）。
const OVERRIDES = new Map([
  ['dvr19kcO16', '配置'],
]);

function collectSecrets() {
  const pkg = findClaudePackage();
  if (!pkg) return {};
  const asar = path.join(pkg, 'app', 'resources', 'app.asar');
  const secrets = {};
  const re = /"(secret:[A-Za-z0-9_-]+)":"((?:[^"\\]|\\.)*)"/g;
  let names = [];
  try { names = requireAsarList(asar, '.vite/build'); } catch { /* 目录变化则跳过 */ }
  // 逐文件独立匹配：跨文件累加会让正则在不成对的引号间吞掉后续内容。
  for (const name of names.filter((n) => String(n).endsWith('.js'))) {
    let text;
    try { text = readAsarFile(asar, `.vite/build/${name}`).toString('utf8'); } catch { continue; }
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      let value;
      try { value = JSON.parse('"' + m[2] + '"'); } catch { value = m[2]; }
      // 同一 secret key 在多语言 chunk 里重复出现；把每个值都登记为
      // "值 -> key"，这样按任一语言的原文都能反查到同一个真实 key。
      (secrets[m[1]] ||= []).push(value);
    }
  }
  return secrets;
}

function requireAsarList(asar, inner) {
  // 动态 import 保持异步复杂度低：此处用同步读取 asar 头目录。
  return listAsarDir(asar, inner) ?? [];
}

function main() {
  const enStatic = (() => {
    try {
      const pkg = findClaudePackage();
      return JSON.parse(readAsarFile(path.join(pkg, 'app', 'resources', 'app.asar'), 'resources/i18n/en-US.json').toString('utf8'));
    } catch { return {}; }
  })();
  const secretTable = collectSecrets();
  const keyOf = new Map();
  for (const [k, v] of Object.entries(enStatic)) if (typeof v === 'string') keyOf.set(norm(v), k);
  for (const [k, values] of Object.entries(secretTable)) {
    for (const v of values) if (typeof v === 'string' && !keyOf.has(norm(v))) keyOf.set(norm(v), k);
  }

  const active = fs.readdirSync(BASE_DIR).find((n) => /^[0-9a-f]{64}\.json$/.test(n) && !n.endsWith('.meta.json'));
  if (!active) throw new Error('找不到 base 译文包');
  const map = JSON.parse(fs.readFileSync(path.join(BASE_DIR, active), 'utf8'));
  const additions = {};
  let missingSource = 0;
  for (const [en, zh] of TRANSLATIONS) {
    const k = keyOf.get(norm(en));
    if (!k) { missingSource += 1; continue; }
    if (!(k in map)) additions[k] = zh;
  }
  Object.assign(map, additions);
  let overridden = 0;
  for (const [k, zh] of OVERRIDES) {
    if (map[k] !== zh) { map[k] = zh; overridden += 1; }
  }
  // 清理上游译文里的零宽/双向控制字符，避免 magpie 报「隐藏文字」。
  const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD]/g;
  let cleaned = 0;
  for (const [k, v] of Object.entries(map)) {
    if (typeof v !== 'string' || !INVISIBLE.test(v)) continue;
    INVISIBLE.lastIndex = 0;
    map[k] = v.replace(INVISIBLE, '');
    cleaned += 1;
  }
  INVISIBLE.lastIndex = 0;

  const json = JSON.stringify(map);
  const hash = sha256(json);
  const target = path.join(BASE_DIR, `${hash}.json`);
  fs.writeFileSync(target, json);
  const meta = JSON.parse(fs.readFileSync(path.join(BASE_DIR, active + '.meta.json'), 'utf8'));
  meta.sha256 = hash;
  meta.keys = Object.keys(map).length;
  meta.pluginVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  meta.supplementedAt = new Date().toISOString();
  fs.writeFileSync(`${target}.meta.json`, JSON.stringify(meta, null, 2));
  for (const name of fs.readdirSync(BASE_DIR)) {
    if (/^[0-9a-f]{64}\.json$/.test(name) && name !== `${hash}.json`) {
      fs.unlinkSync(path.join(BASE_DIR, name));
      try { fs.unlinkSync(path.join(BASE_DIR, name + '.meta.json')); } catch { /* 无 meta */ }
    }
  }
  console.log(JSON.stringify({ added: Object.keys(additions).length, overridden, cleaned, missingSource, total: meta.keys, hash, file: path.basename(target) }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
