
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { claudeHome } from "../paths.mjs"
import { readAsarFiles, readAsarHeader } from '../asar.mjs'
import { localAppData } from '../paths.mjs'

const BLOCK = 4194304
const WHITELIST_NEEDLE = '"pt-BR","id-ID"]'
const WHITELIST_REPLACE = '"pt-BR","id-ID","zh-Hans"]'
const EXE_ANCHOR = '"file":"resources\\\\ion-dist.asar","alg":"SHA256","value":"'
const APP_ASAR_ANCHOR = '"file":"resources\\\\app.asar","alg":"SHA256","value":"'
const ASAR_NAME = "ion-dist.asar"
const hashCache = new Map()
const catalogCache = new Map()
const fileStamp = (file) => {
  const stat = fs.statSync(file, { bigint: true })
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}
function invalidateAsarCache(file) {
  const key = path.resolve(file)
  hashCache.delete(key)
  catalogCache.delete(key)
}
// 硬编码英文 label 按文案内容定位 chunk，不写死带哈希的文件名。
const MENU_LABELS = [
  ["Enable Main Process Debugger (localhost:", "启用主进程调试器 (localhost:"],
  ["Record Performance Trace", "记录性能跟踪"],
  ["Record Rendering Trace (rolling)", "记录渲染跟踪（滚动）"],
  ["Write Main Process Heap Snapshot", "写入主进程堆快照"],
  ["Record Memory Trace (auto-stop)", "记录内存跟踪（自动停止）"],
]
const REPORT_LABELS = [
  ["Stops working as early as ", "最早可能在以下日期停止工作："],
  ["Field names and syntax only; this report contains no configuration values.", "仅包含字段名称和语法；本报告不含任何配置值。"],
  ["This report names SSH hosts as they are saved in Claude.", "本报告按 Claude 中保存的名称列出 SSH 主机。"],
  ["Configuration source: managed by your organization (device management or a configuration server)", "配置来源：由你的组织管理（设备管理或配置服务器）"],
  ["Server with only the original Diffie-Hellman (DH) or a DSA key", "仅使用原始 Diffie-Hellman (DH) 或 DSA 密钥的服务器"],
  ["one with ECDHE for HTTPS, or with an elliptic-curve key exchange and an ECDSA or RSA key for SSH", "改用支持 ECDHE 的 HTTPS，或为 SSH 使用椭圆曲线密钥交换及 ECDSA/RSA 密钥"],
  ["commands in chats and tasks will not connect to it. For git with Azure DevOps and AWS CodeCommit, use the repository's https:// URL, and for Azure DevOps, allow dev.azure.com. git will also refuse HTTPS certificates signed with a DSA key, curl will refuse SFTP servers that sign only with SHA-1, and Python will refuse HTTPS servers without ECDHE", "聊天和任务中的命令将无法连接到它。对于使用 Azure DevOps 和 AWS CodeCommit 的 git，请使用仓库的 https:// URL，并在 Azure DevOps 中允许 dev.azure.com。git 还会拒绝由 DSA 密钥签名的 HTTPS 证书，curl 将拒绝仅用 SHA-1 签名的 SFTP 服务器，Python 将拒绝不支持 ECDHE 的 HTTPS 服务器"],
]
const HARDCODED_LABELS = [...MENU_LABELS, ...REPORT_LABELS]
export function targetRoot() {
  return path.join(localAppData, "Claude-3p", "zh-plus", "copy")
}

export function patchedApp() {
  return path.join(targetRoot(), "app")
}

import { sha256 } from '../hash.mjs';

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function findInstall() {
  if (process.platform !== 'win32') return null
  const cached = readJsonSafe(path.join(targetRoot(), "install.json"), null)

  const usable = (root) => {
    if (!root) return null
    let abs
    try { abs = path.resolve(String(root).trim()) } catch { return null }
    const pkg = path.basename(abs)
    for (const app of [path.join(abs, "app"), abs]) {
      const exe = path.join(app, "claude.exe")
      const asar = path.join(app, "resources", ASAR_NAME)
      if (isFile(exe) && isFile(asar)) {
        return {
          package: pkg,
          app,
          exe,
          asar,
          version: (/(\d+(?:\.\d+){2,3})/.exec(pkg) || [])[1] || null,
        }
      }
    }
    return null
  }

  const fromCache = cached && cached.root ? usable(cached.root) : null
  if (fromCache) return fromCache

  const roots = []
  try {
    const raw = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-AppxPackage | Where-Object { $_.Name -eq 'Claude' } | ForEach-Object { $_.InstallLocation + '|' + $_.PackageFullName }",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 90000 }
    )
    for (const line of String(raw).split(/\r?\n/)) {
      const t = line.trim()
      if (!t || !t.includes("|")) continue
      const [loc, full] = t.split("|")
      if (loc && /^[A-Za-z]:[\\/]/.test(loc.trim())) roots.push(loc.trim())
      if (full) roots.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "WindowsApps", full.trim()))
    }
  } catch {
  }

  // Appx 查询失败时，从正在运行的 Claude.exe 反推安装目录（不依赖包名前缀）。
  try {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        '$ErrorActionPreference="SilentlyContinue"; Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" | ForEach-Object { $_.ExecutablePath }'],
      { encoding: "utf8", windowsHide: true, timeout: 10000 }
    )
    for (const line of String(raw).split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      const root = path.dirname(path.dirname(t))
      if (root.toLowerCase().includes("\\windowsapps\\")) roots.push(root)
      const appDir = path.dirname(t)
      if (/^app-\d+(?:\.\d+)*$/i.test(path.basename(appDir))) roots.push(appDir)
    }
  } catch {
  }

  // Earlier per-user Setup builds used Squirrel's app-<version> directory.
  const legacyRoot = path.join(localAppData, 'AnthropicClaude')
  try {
    for (const name of fs.readdirSync(legacyRoot)) {
      if (/^app-\d+(?:\.\d+)*$/i.test(name)) roots.push(path.join(legacyRoot, name))
    }
  } catch { /* no legacy per-user install */ }

  for (const root of roots) {
    const found = usable(root)
    if (found) {
      try {
        fs.mkdirSync(targetRoot(), { recursive: true })
        fs.writeFileSync(
          path.join(targetRoot(), "install.json"),
          JSON.stringify({ root, package: found.package, version: found.version, at: new Date().toISOString() }, null, 1),
          "utf8"
        )
      } catch {
      }
      return found
    }
  }
  return null
}

function logSkip() {}

export function readJsonSafe(p, dflt) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"))
  } catch {
    return dflt
  }
}


export function parseAsar(file) {
  const buf = fs.readFileSync(file)
  const jsonSize = buf.readUInt32LE(12)
  const header = JSON.parse(buf.subarray(16, 16 + jsonSize).toString("utf8"))
  const base = 8 + buf.readUInt32LE(4)
  return { buf, header, base, jsonSize }
}

function walk(node, prefix, acc) {
  for (const name of Object.keys(node.files || {})) {
    const child = node.files[name]
    const p = prefix + "/" + name
    if (child.files) walk(child, p, acc)
    else acc.push({ path: p, entry: child })
  }
  return acc
}

function payloadOf(ar, entry) {
  const off = ar.base + Number(entry.offset)
  return ar.buf.subarray(off, off + entry.size)
}

function integrityOf(data) {
  const blocks = []
  for (let off = 0; off < data.length; off += BLOCK) {
    blocks.push(sha256(data.subarray(off, Math.min(off + BLOCK, data.length))))
  }
  if (blocks.length === 0) blocks.push(sha256(Buffer.alloc(0)))
  return { algorithm: "SHA256", hash: sha256(data), blockSize: BLOCK, blocks }
}

function ensureDir(header, parts) {
  let node = header
  for (const p of parts) {
    if (!node.files) node.files = {}
    if (!node.files[p]) node.files[p] = { files: {} }
    node = node.files[p]
  }
  return node
}

function lookup(header, p) {
  const parts = p.split("/").filter(Boolean)
  let node = header
  for (const x of parts) {
    if (!node.files || !node.files[x]) return null
    node = node.files[x]
  }
  return node
}

export function whitelistTargets(ar) {
  const out = []
  for (const f of walk(ar.header, "", [])) {
    if (!/^\/assets\/.*\.js$/.test(f.path)) continue
    const text = payloadOf(ar, f.entry).toString("utf8")
    if (text.includes(WHITELIST_NEEDLE)) out.push({ path: f.path, hits: text.split(WHITELIST_NEEDLE).length - 1 })
  }
  return out
}

export function packAsar(srcFile, outFile, { add = [], patchJs = [], patches = [] } = {}) {
  const ar = parseAsar(srcFile)
  const staged = []

  const byPath = new Map()
  const addPatch = (p, patch) => {
    if (!byPath.has(p)) byPath.set(p, [])
    byPath.get(p).push(patch)
  }
  for (const p of patchJs) addPatch(p, { from: WHITELIST_NEEDLE, to: WHITELIST_REPLACE })
  for (const patch of patches) addPatch(patch.path, patch)

  // 通用精确替换：同一文件的白名单与标签补丁合并应用，避免后写覆盖前写。
  for (const [p, list] of byPath) {
    const entry = lookup(ar.header, p)
    if (!entry || entry.files) throw new Error("patch target missing: " + p)
    let text = payloadOf(ar, entry).toString("utf8")
    for (const { from, to, all } of list) {
      const hits = text.split(from).length - 1
      if (all ? hits < 1 : hits !== 1) throw new Error(p + ": want " + (all ? ">=1" : "1") + " hit for " + JSON.stringify(from) + ", got " + hits)
      text = text.split(from).join(to)
    }
    staged.push({ path: p, data: Buffer.from(text, "utf8") })
  }

  for (const a of add) {
    if (lookup(ar.header, a.path)) continue
    staged.push({ path: a.path, data: a.data })
  }

  let cursor = ar.buf.length - ar.base
  const records = []
  for (const s of staged) {
    records.push({ path: s.path, data: s.data, offset: cursor, size: s.data.length })
    cursor += s.data.length
  }

  for (const r of records) {
    const parts = r.path.split("/").filter(Boolean)
    const leaf = parts.pop()
    const dir = ensureDir(ar.header, parts)
    dir.files[leaf] = { size: r.size, offset: String(r.offset), integrity: integrityOf(r.data) }
  }

  let jsonText = JSON.stringify(ar.header)
  while (Buffer.byteLength(jsonText) % 4 !== 2) jsonText += " "
  const jsonSize = Buffer.byteLength(jsonText)
  const newBase = jsonSize + 18

  const total = newBase + cursor
  const out = Buffer.alloc(total)
  out.writeUInt32LE(4, 0)
  out.writeUInt32LE(jsonSize + 10, 4)
  out.writeUInt32LE(jsonSize + 6, 8)
  out.writeUInt32LE(jsonSize, 12)
  out.write(jsonText, 16, "utf8")
  out.fill(0, 16 + jsonSize, newBase)
  ar.buf.copy(out, newBase, ar.base)
  let at = newBase + (ar.buf.length - ar.base)
  for (const r of records) {
    r.data.copy(out, at)
    at += r.data.length
  }
  fs.writeFileSync(outFile, out)
  invalidateAsarCache(outFile)

  return { bytes: total, jsonSize, patched: patchJs.length, added: records.length }
}

export function headerHash(asarFile) {
  const key = path.resolve(asarFile)
  const stamp = fileStamp(asarFile)
  const cached = hashCache.get(key)
  if (cached?.stamp === stamp) return cached.hash
  const hash = sha256(readAsarHeader(asarFile))
  hashCache.set(key, { stamp, hash })
  if (hashCache.size > 16) hashCache.delete(hashCache.keys().next().value)
  return hash
}

export function exeHash(exeFile) {
  const key = path.resolve(exeFile)
  const stamp = fileStamp(exeFile)
  const cached = hashCache.get(`exe:${key}`)
  if (cached?.stamp === stamp) return cached.value

  const fd = fs.openSync(exeFile, 'r')
  const chunkSize = 1024 * 1024
  const marker = Buffer.from(EXE_ANCHOR, 'latin1')
  const overlap = marker.length + 64 - 1
  const buffer = Buffer.allocUnsafe(chunkSize + overlap)
  let carry = 0
  let position = 0
  let value = null
  try {
    while (true) {
      const read = fs.readSync(fd, buffer, carry, chunkSize, position)
      if (!read) break
      const length = carry + read
      let at = buffer.indexOf(marker, 0)
      while (at >= 0 && at + marker.length + 64 <= length) {
        const hash = buffer.toString('latin1', at + marker.length, at + marker.length + 64)
        if (/^[0-9a-f]{64}$/.test(hash)) {
          value = { hash, at: position - carry + at + marker.length }
          break
        }
        at = buffer.indexOf(marker, at + 1)
      }
      if (value) break
      carry = Math.min(overlap, length)
      buffer.copy(buffer, 0, length - carry, length)
      position += read
    }
  } finally { fs.closeSync(fd) }
  hashCache.set(`exe:${key}`, { stamp, value })
  if (hashCache.size > 16) hashCache.delete(hashCache.keys().next().value)
  return value
}

function copyAsarInfo(asarFile) {
  const key = path.resolve(asarFile)
  const stamp = fileStamp(asarFile)
  const cached = catalogCache.get(key)
  if (cached?.stamp === stamp) return cached.info

  const files = readAsarFiles(asarFile, ['i18n/zh-Hans.json', 'i18n/dynamic/zh-Hans.json'])
  const parseObject = (buffer) => {
    if (!buffer) return null
    try {
      const value = JSON.parse(buffer.toString('utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch { return null }
  }
  const base = parseObject(files.get('i18n/zh-Hans.json'))
  const dynamic = parseObject(files.get('i18n/dynamic/zh-Hans.json'))
  const info = {
    chinese: !!base,
    keys: base ? Object.keys(base).length : 0,
    dynamicKeys: dynamic ? Object.keys(dynamic).length : 0,
    headerHash: headerHash(asarFile),
  }
  catalogCache.set(key, { stamp, info })
  if (catalogCache.size > 8) catalogCache.delete(catalogCache.keys().next().value)
  return info
}

export function patchExeHash(exeFile, anchor, newHash, label = "asar") {
  const buf = fs.readFileSync(exeFile)
  const text = buf.toString("latin1")
  const at = text.indexOf(anchor)
  if (at === -1) throw new Error("the exe's integrity table has no entry for " + label)
  const hexAt = at + anchor.length
  const cur = text.slice(hexAt, hexAt + 64)
  if (!/^[0-9a-f]{64}$/.test(cur)) throw new Error("unexpected value in the exe's integrity table")
  if (cur === newHash) return { changed: false, from: cur, to: newHash }
  const out = Buffer.from(buf)
  out.write(newHash, hexAt, "latin1")
  fs.writeFileSync(exeFile, out)
  // Filesystems may expose coarse timestamps for two writes in the same tick;
  // invalidate the status cache explicitly for our own in-place update.
  hashCache.delete(`exe:${path.resolve(exeFile)}`)
  return { changed: true, from: cur, to: newHash }
}

export function patchExe(exeFile, newHash) {
  return patchExeHash(exeFile, EXE_ANCHOR, newHash, ASAR_NAME)
}


export function status(ctx) {
  const install = findInstall()
  const app = patchedApp()
  const update = (() => {
    try {
      const config = readJsonSafe(path.join(localAppData, "Claude-3p", "config.json"), {})
      return {
        lastSeenVersion: config.updaterLastSeenVersion ?? null,
        staged: config.updaterStagedPayloadKind ?? null,
        stagedPayload: config.updaterStagedPayloadKind ?? null,
        bannerStagedAt: config.updaterBannerStagedAt ?? null,
        appliedTimes: Array.isArray(config.updaterAppliedTimes) ? config.updaterAppliedTimes.length : 0
      }
    } catch { return { lastSeenVersion: null, staged: null, bannerStagedAt: null, appliedTimes: 0 } }
  })()
  const copyAsar = path.join(app, "resources", ASAR_NAME)
  const copyExe = path.join(app, "claude.exe")
  const out = {
    install: install ? { package: install.package, app: install.app } : null,
    copy: { path: app, exists: isDir(app), version: null, chinese: false, consistent: false },
    running: copyAppProcesses().length ? "claude.exe" : null,
    catalogs: { keys: 0, dynamicKeys: 0 },
    canApply: !!install,
    update,
  }

  if (install) {
    try {
      out.install.asarBytes = fs.statSync(install.asar).size
      out.install.headerHash = headerHash(install.asar)
    } catch (error) {
      out.install.error = error?.message ?? String(error)
    }
  }

  if (isDir(app)) {
    const stampPath = path.join(targetRoot(), "applied.json")
    const stamp = readJsonSafe(stampPath, null)
    out.copy.version = stamp ? stamp.package || null : null
    out.copy.appliedAt = stamp ? stamp.at || null : null
    if (isFile(copyAsar)) {
      try {
        const info = copyAsarInfo(copyAsar)
        out.copy.chinese = info.chinese
        out.catalogs.keys = info.keys
        out.catalogs.dynamicKeys = info.dynamicKeys
        const inExe = isFile(copyExe) ? exeHash(copyExe) : null
        out.copy.consistent = !!inExe && inExe.hash === info.headerHash
        out.copy.headerHash = info.headerHash
        out.copy.exeHash = inExe ? inExe.hash : null
        out.copy.asarBytes = fs.statSync(copyAsar).size
      } catch (e) {
        out.copy.error = String(e.message || e)
      }
    }
  }

  out.stale = !!(install && out.copy.version && out.copy.version !== install.package)
  const ready = !!out.copy.exists && out.copy.chinese && out.copy.consistent && !out.stale
  out.level = ready ? 'ok' : out.stale ? 'warn' : out.copy.exists ? 'warn' : 'idle'
  out.label = ready ? '可用' : out.stale ? '版本已更新，需重建' : out.copy.exists ? '校验未通过' : '未构建'
  return out
}

function queryCopyAppProcesses() {
  const appRoot = path.resolve(patchedApp()).toLowerCase()
  const script = '$p=' + JSON.stringify(appRoot) + '; ' +
    '@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "Claude.exe" -and $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($p) } | ForEach-Object { $_.ProcessId }) -join ","'
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 15000 })
  return String(out || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0)
}

export function copyAppProcesses() {
  try { return queryCopyAppProcesses() } catch { return [] }
}

export function stopApp({ list = queryCopyAppProcesses, kill = null, timeoutMs = 10000, pauseMs = 400 } = {}) {
  // 只停止中文副本进程，不动官方 Claude（官方在 WindowsApps，副本在独立目录）。
  const killProcesses = kill ?? ((pids) => {
    if (!pids.length) return;
    try { execFileSync("powershell.exe", ["-NoProfile", "-Command", pids.map(p => 'Stop-Process -Id ' + p + ' -Force -ErrorAction SilentlyContinue').join('; ')], { stdio: "ignore", timeout: 15000 }) } catch {}
  });
  const read = () => {
    try {
      const pids = list();
      return Array.isArray(pids) && pids.every((pid) => Number.isInteger(pid) && pid > 0) ? pids : null;
    } catch { return null; }
  };
  let pids = read();
  if (pids === null) return false;
  if (!pids.length) return true;
  killProcesses(pids);
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    pids = read();
    if (pids === null) return false;
    if (!pids.length) return true;
    killProcesses(pids);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs)
  }
  return false
}

function listTree(dir) {
  const script =
    "Get-ChildItem -LiteralPath '" +
    dir.replace(/'/g, "''") +
    "' -Recurse -File -Force | ForEach-Object { $_.FullName.Substring(" +
    dir.length +
    ").TrimStart('\\') + '|' + $_.Length }"
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024,
  })
  const out = []
  for (const line of String(raw).split(/\r?\n/)) {
    const t = line.trim()
    if (!t || !t.includes("|")) continue
    const i = t.lastIndexOf("|")
    const rel = t.slice(0, i)
    const size = Number(t.slice(i + 1))
    if (!rel) continue
    out.push({ rel, size: Number.isFinite(size) ? size : null })
  }
  return out
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  const files = listTree(src)
  let copied = 0
  for (const f of files) {
    const from = path.join(src, f.rel)
    const to = path.join(dst, f.rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    copied++
  }
  return copied
}

function dirSize(dir) {
  let total = 0
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, name.name)
    if (name.isDirectory()) total += dirSize(p)
    else if (name.isFile()) {
      try {
        total += fs.statSync(p).size
      } catch {
      }
    }
  }
  return total
}

export function apply({ catalogs, force = false, log = () => {}, stop = stopApp, resolveInstall = findInstall } = {}) {
  const install = resolveInstall()
  if (!install) throw new Error("没有找到 Claude Desktop 的安装目录（WindowsApps 下含 app/Claude.exe 的 Appx 包）")

  const root = targetRoot()
  const app = patchedApp()
  if (isDir(app) && !force) {
    const stamp = readJsonSafe(path.join(root, "applied.json"), null)
    if (stamp && stamp.package === install.package) {
      log("已是最新，跳过复制")
    }
  }

  log("停止可能在运行的 Claude")
  if (!stop()) throw new Error("中文副本进程仍在运行，已中止重建；请先退出副本后重试")

  if (isDir(app) && !force) {
    const stamp = readJsonSafe(path.join(root, "applied.json"), null)
    if (stamp && stamp.package === install.package && isFile(path.join(app, "resources", ASAR_NAME))) {
      const done = repackAndSeal(app, catalogs, log)
      return { ...done, copied: false, package: install.package }
    }
  }

  log("复制安装目录到 " + app)
  if (isDir(app)) fs.rmSync(app, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  copyTree(install.app, app)
  log("复制完成：" + Math.round(dirSize(app) / 1048576) + " MB")

  const done = repackAndSeal(app, catalogs, log)
  fs.writeFileSync(
    path.join(root, "applied.json"),
    JSON.stringify({ package: install.package, at: new Date().toISOString(), catalogs: catalogs.meta || {} }, null, 1),
    "utf8"
  )
  return { ...done, copied: true, package: install.package }
}

export function patchMainAppMenu(app, log = () => {}) {
  const asar = path.join(app, "resources", "app.asar")
  if (!isFile(asar)) return { patched: 0 }
  let ar
  try { ar = parseAsar(asar) } catch { return { patched: 0 } }
  const patches = findHardcodedPatches(ar, MENU_LABELS)
  if (patches.length === 0) return { patched: 0 }
  const tmp = asar + ".new"
  packAsar(asar, tmp, { patches })
  fs.renameSync(tmp, asar)
  invalidateAsarCache(asar)
  // app.asar 的 header 哈希记录在 exe 完整性表里，必须同步，否则启动报
  // "Integrity check failed for asar archive entry '<header>'"。
  const exe = path.join(app, "claude.exe")
  const seal = patchExeHash(exe, APP_ASAR_ANCHOR, headerHash(asar), "app.asar")
  log("开发者菜单已中文化：" + patches.length + " 项；app.asar 校验已同步" + (seal.changed ? "" : "（无需改动）"))
  return { patched: patches.length, seal }
}

function findHardcodedPatches(ar, labels) {
  const out = []
  for (const f of walk(ar.header, "", [])) {
    if (!/\.js$/i.test(f.path)) continue
    let text
    try { text = payloadOf(ar, f.entry).toString("utf8") } catch { continue }
    for (const [from, to] of labels) {
      if (!text.includes(from) || text.includes(to)) continue
      const count = text.split(from).length - 1
      if (count === 1) out.push({ path: f.path, from, to })
      else out.push({ path: f.path, from, to, all: true })
    }
  }
  return out
}
function repackAndSeal(app, catalogs, log) {
  const asar = path.join(app, "resources", ASAR_NAME)
  const exe = path.join(app, "claude.exe")
  const tmp = asar + ".new"

  const ar = parseAsar(asar)
  const targets = whitelistTargets(ar)
  if (targets.length === 0) throw new Error("这个版本的界面里找不到语言白名单，无法打补丁")

  // frame 层（公告等）有独立的 i18n/frame-shell/<locale>.json 目录与
  // frame-shell.html 的 data-shipped/data-catalogs 声明；补上 zh-Hans
  // 才能让公告在副本里显示中文。catalog 哈希取文件 SHA256 前 8 位。
  const frameCatalog = Buffer.from(catalogs.main, "utf8")
  const frameHash = sha256(frameCatalog).slice(0, 8)
  const shippedNeedle = 'data-shipped="en-US,de-DE,fr-FR,ko-KR,ja-JP,es-419,es-ES,it-IT,hi-IN,pt-BR,id-ID"'
  const shippedReplace = 'data-shipped="en-US,de-DE,fr-FR,ko-KR,ja-JP,es-419,es-ES,it-IT,hi-IN,pt-BR,id-ID,zh-Hans"'
  const frameEntry = lookup(ar.header, "frame-shell.html")
  let frameHtml = ""
  try { frameHtml = frameEntry && !frameEntry.files ? payloadOf(ar, frameEntry).toString("utf8") : "" } catch { frameHtml = "" }
  const framePatches = []
  const hasFrame = frameHtml.includes(shippedNeedle) && !frameHtml.includes("zh-Hans")
  if (hasFrame) {
    framePatches.push({ path: "frame-shell.html", from: shippedNeedle, to: shippedReplace })
    // data-catalogs 追加 zh-Hans:<hash>；用现有 catalogs 属性的结尾引号作锚点。
    const catMatch = frameHtml.match(/data-catalogs="([^"]+)"/)
    if (catMatch) {
      const from = `data-catalogs="${catMatch[1]}"`
      const to = `data-catalogs="${catMatch[1]},zh-Hans:${frameHash}"`
      framePatches.push({ path: "frame-shell.html", from, to })
    }
  }

  const reportPatches = findHardcodedPatches(ar, REPORT_LABELS)

  log("重打包：" + targets.length + " 个 bundle 加白名单，2 个语言目录" + (framePatches.length ? "，frame 公告中文" : "") + (reportPatches.length ? "，报告正文中文" : ""))
  const res = packAsar(asar, tmp, {
    add: [
      { path: "i18n/zh-Hans.json", data: Buffer.from(catalogs.main, "utf8") },
      { path: "i18n/dynamic/zh-Hans.json", data: Buffer.from(catalogs.dynamic, "utf8") },
      ...(framePatches.length ? [{ path: "i18n/frame-shell/zh-Hans.json", data: frameCatalog }] : []),
    ],
    patchJs: targets.map((t) => t.path),
    patches: [...framePatches, ...reportPatches],
  })
  fs.renameSync(tmp, asar)
  invalidateAsarCache(asar)

  const menu = patchMainAppMenu(app, log)

  const want = headerHash(asar)
  const seal = patchExe(exe, want)
  log("exe 内嵌哈希已同步：" + (seal.changed ? seal.from.slice(0, 8) + " → " + want.slice(0, 8) : "无需改动"))
  return { bytes: res.bytes, targets: targets.length, headerHash: want, seal, menuPatched: menu.patched }
}

export function setDefaultLocale(locale, file = path.join(claudeHome, "config.json")) {
  // 应用 locale 由 userData/config.json 的 locale 决定，--claude-web-locale
  // 只作用于 webView，不改它。副本启动前把默认语言写成目标 locale，
  // 这样打开就是中文，无需再手动点头像→语言切换。
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"))
    if (config.locale === locale) return false
    config.locale = locale
    fs.writeFileSync(file, JSON.stringify(config, null, "\t"))
    return true
  } catch {
    return false
  }
}

export function launch(locale = "zh-Hans") {
  const exe = path.join(patchedApp(), "claude.exe")
  if (!isFile(exe)) throw new Error("副本还没做好，先点“安装/更新中文版”")
  const validLocale = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(String(locale)) ? String(locale) : null
  const args = validLocale ? [`--claude-web-locale=${validLocale}`] : []
  if (validLocale) setDefaultLocale(validLocale)
  const child = spawn(exe, args, { detached: true, stdio: "ignore" })
  child.unref()
  return exe
}

export function remove({ stop = stopApp } = {}) {
  if (!stop()) throw new Error("中文副本进程仍在运行，已保留副本文件；请先退出副本后重试")
  const root = targetRoot()
  if (isDir(root)) fs.rmSync(root, { recursive: true, force: true })
  return root
}
export function catalogsFromPlus({ stateDirectory, locale = "zh-Hans", findClaudePackage, buildResponses }) {
  const pkg = findClaudePackage()
  if (!pkg) throw new Error("找不到 Claude 安装目录")
  const built = buildResponses({ directory: stateDirectory, locale, packageDir: pkg })
  return {
    main: built.base.toString("utf8"),
    dynamic: built.dynamic.toString("utf8"),
    meta: { ...built.info, source: "zh-plus" }
  }
}
