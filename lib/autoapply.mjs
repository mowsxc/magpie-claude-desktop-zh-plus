import fs from 'node:fs';
import path from 'node:path';
import { closeDevTools, listClaudeMains } from './claude.mjs';
import { startWatcher } from './automation.mjs';

const RETRY_DELAY_MS = 10000;
const REBIND_POLL_MS = 10000;   // 监视器运行期间检查安装路径是否被更新换掉
const RESTART_MIN_MS = 5000;
const RESTART_MAX_MS = 60000;
const PACKAGE_TTL_MS = 60000;   // findClaudePackage 会同步起 PowerShell，别频繁调用
const MAX_ATTEMPTS = 5;
const WATCH_STATE_FILE = 'watch-state.json';   // 跨宿主重载记住“哪些 Claude 窗口已处理过”，避免反复注入

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 启动即汉化：宿主只维护一个常驻的 -Watch 子进程（和原版一致）。
// 译文包和桥接程序只准备/编译一次；脚本按“进程+窗口”只注入一次，不重试、不轮询重注入。
// applyNow 只留给手动修复：单次注入，不进入循环。
const EPOCH_TICKS = 621355968000000000n;   // 1970-01-01 对应的 .NET ticks

// ISO 时间（含 7 位小数）转 .NET ticks，和脚本里的 StartTime.ToUniversalTime().Ticks 同一口径。
export function isoToTicks(iso) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(String(iso));
  if (!match) return 0n;
  const seconds = Math.round(Date.parse(`${match[1]}Z`) / 1000);
  if (!Number.isFinite(seconds)) return 0n;
  const fraction = (match[2] ?? '').padEnd(7, '0').slice(0, 7);
  return BigInt(seconds) * 10000000n + BigInt(fraction) + EPOCH_TICKS;
}

// Claude 更新会换掉 WindowsApps 下的安装目录；旧清单里的 sourceExecutable 随之失效，
// 监视脚本按完整路径过滤进程，就再也匹配不到新进程。旧路径不存在且已解析出新路径时，必须重绑。
export function installChanged(expectedExe, currentDir, exists = fs.existsSync) {
  if (!expectedExe || !currentDir || exists(expectedExe)) return false;
  const next = path.join(currentDir, 'app', 'Claude.exe');
  return String(next).toLowerCase() !== String(expectedExe).toLowerCase();
}

export function createAutoApply({ directory, getConfig, log, findPackage, prepare, inject, watch = startWatcher, listMains = listClaudeMains, lockName = 'autoload.lock' }) {
  const lockFile = path.join(directory, lockName);
  const watchStateFile = path.join(directory, WATCH_STATE_FILE);
  function readWatchState() {
    try { const v = JSON.parse(fs.readFileSync(watchStateFile, 'utf8')); return typeof v.skipTicks === 'string' ? BigInt(v.skipTicks) : null; }
    catch { return null; }
  }
  function writeWatchState(ticks) {
    try { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(watchStateFile, JSON.stringify({ skipTicks: String(ticks), at: Date.now() })); }
    catch { /* 写失败只影响跨重载缓存，不影响功能 */ }
  }
  let skipTicks = readWatchState();   // 跨宿主重载记住已处理的 Claude 启动时刻，避免重复注入
  let timer = null;
  let rebindTimer = null;
  let running = false;
  let busy = false;
  let owner = false;
  let watcher = null;
  let watching = false;
  let restarts = 0;
  let autoApplySuspended = false;
  let last = null;
  let boundExe = null;       // 当前监视器清单绑定的 exe 路径
  let cachedPackage = { at: 0, dir: null };

  function packageDir() {
    if (Date.now() - cachedPackage.at > PACKAGE_TTL_MS) cachedPackage = { at: Date.now(), dir: findPackage() };
    return cachedPackage.dir;
  }

  function acquire() {
    try {
      const old = Number(fs.readFileSync(lockFile, 'utf8'));
      if (old && old !== process.pid) { try { process.kill(old, 0); return false; } catch { /* 旧进程已不存在 */ } }
    } catch { /* 没有锁文件 */ }
    try { fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(lockFile, String(process.pid)); return true; } catch { return false; }
  }
  function release() {
    if (!owner) return;
    owner = false;
    try { if (Number(fs.readFileSync(lockFile, 'utf8')) === process.pid) fs.unlinkSync(lockFile); } catch { /* 忽略 */ }
  }

  function pruneRuntime(keep = 3) {
    const root = path.join(directory, 'runtime');
    try {
      const dirs = fs.readdirSync(root).map((name) => ({ name, t: fs.statSync(path.join(root, name)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const entry of dirs.slice(keep)) fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
    } catch { /* 目录不存在 */ }
  }

  // 汇总 JSON 里没有 state 时，读桥接程序写的 result.json。
  function bridgeState(runDir) {
    try {
      const bridge = path.join(runDir, 'bridge');
      const files = fs.readdirSync(bridge, { recursive: true }).filter((file) => String(file).endsWith('result.json'));
      if (files.length) return JSON.parse(fs.readFileSync(path.join(bridge, String(files.at(-1))), 'utf8')).state ?? null;
    } catch { /* 无报告 */ }
    return null;
  }

  // 手动修复：单次注入（不影响常驻监视）。
  async function apply(label, attempts = MAX_ATTEMPTS) {
    if (busy) return { state: 'Busy', at: Date.now(), label };
    busy = true;
    let finalState = null;
    let error = null;
    let used = 0;
    try {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        used = attempt;
        await closeDevTools();
        try {
          const config = getConfig();
          const bundle = prepare({ directory, locale: config.ui.locale, packageDir: packageDir() });
          const result = await inject({ manifestFile: bundle.manifestFile, runDir: bundle.runDir, log: (...parts) => log('bridge', ...parts) });
          finalState = result.result?.state ?? result.result?.uiState ?? bridgeState(bundle.runDir) ?? (result.ok ? 'Unknown' : 'BridgeFailed');
          error = null;
          log('inject', label, `attempt=${attempt}`, `exit=${result.exitCode}`, `state=${finalState}`);
          await closeDevTools();
          if (finalState === 'Applied') break;
        } catch (caught) {
          finalState = 'Error';
          error = caught?.message ?? String(caught);
          log('inject-error', label, `attempt=${attempt}`, error);
        }
        if (attempt < attempts) await sleep(RETRY_DELAY_MS);
      }
      if (finalState !== 'Applied') log('inject-gave-up', label, finalState);
    } finally {
      busy = false;
    }
    last = { at: Date.now(), label, state: finalState, attempts: used, error };
    return last;
  }

  function later(ms) {
    if (!running) return;
    timer = setTimeout(boot, ms);
    timer.unref?.();
  }

  // 监视器运行期间定期检查：绑定的 exe 已被更新删掉、且解析出新路径时，停掉旧监视器，
  // 清空 skip（新版要重新注入当前窗口），让 boot 用新路径重新准备并注入。
  function watchRebind() {
    clearTimeout(rebindTimer);
    if (!running || !boundExe) return;
    rebindTimer = setTimeout(() => {
      rebindTimer = null;
      if (!running || !boundExe) return;
      const dir = packageDir();
      if (installChanged(boundExe, dir)) {
        log('watch-rebind', `旧路径已失效，改用 ${path.join(dir, 'app', 'Claude.exe')}`);
        skipTicks = null;   // 新版进程视为新窗口，需要重新注入
        writeWatchState(0n);
        boundExe = null;
        try { watcher?.stop(); } catch { /* 已退出 */ }
      } else {
        watchRebind();
      }
    }, REBIND_POLL_MS);
    rebindTimer.unref?.();
  }

  // 起一个常驻 -Watch 子进程并等它退出；意外退出才按退避间隔重启。
  async function boot() {
    if (!running) return;
    try {
      if (!owner) owner = acquire();
      if (!owner) return later(5000);          // 另一个宿主在负责，待命
      const dir = packageDir();
      if (!dir) return later(15000);           // 还没装 Claude
      pruneRuntime(2);
      const config = getConfig();
      const bundle = prepare({ directory, locale: config.ui.locale, packageDir: dir });
      await closeDevTools();                   // 只在开始监视前清一次残留的 DevTools
      if (skipTicks === null) {
        skipTicks = 0n;
        const exe = bundle.manifest?.sourceExecutable;
        if (exe) {
          for (const main of await listMains(exe)) {
            const ticks = isoToTicks(main.started);
            if (ticks > skipTicks) skipTicks = ticks;
          }
        }
        writeWatchState(skipTicks);
        log('watch-skip', skipTicks > 0n ? `existing Claude through ticks=${skipTicks}` : 'no existing Claude');
      }
      const startedAt = Date.now();
      watcher = watch({
        manifestFile: bundle.manifestFile,
        runDir: bundle.runDir,
        hostProcessId: process.pid,
        skipClaudeStartedThrough: skipTicks,
        log: (...parts) => log('bridge', ...parts),
        onState: (result) => { last = { at: Date.now(), label: 'watch', state: result.state, attempts: 1, error: null }; }
      });
      boundExe = bundle.manifest?.sourceExecutable ?? null;
      watching = true;
      log('watch-start', `pid=${watcher.pid}`);
      watchRebind();
      const exit = await watcher.exited;
      watching = false;
      watcher = null;
      clearTimeout(rebindTimer); rebindTimer = null;
      log('watch-exit', `code=${exit.code}`, exit.stderr ? exit.stderr.replace(/\s+/g, ' ').slice(-300) : '');
      if (!running || autoApplySuspended) return;
      // 稳定跑过 1 分钟就清零退避；否则逐步拉长，避免异常时空转。
      restarts = Date.now() - startedAt > 60000 ? 0 : restarts + 1;
      later(Math.min(RESTART_MIN_MS * 2 ** restarts, RESTART_MAX_MS));
    } catch (error) {
      watching = false;
      log('autoapply-error', error?.message ?? String(error));
      last = { at: Date.now(), label: 'watch', state: 'Error', attempts: 0, error: error?.message ?? String(error) };
      restarts += 1;
      later(Math.min(RESTART_MIN_MS * 2 ** restarts, RESTART_MAX_MS));
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      restarts = 0;
      log('autoapply-start', '');
      timer = setTimeout(boot, 0);
      timer.unref?.();
    },
    stop() {
      if (!running && !owner) return;
      running = false;
      clearTimeout(timer); clearTimeout(rebindTimer);
      timer = null; rebindTimer = null;
      try { watcher?.stop(); } catch { /* 已退出 */ }
      release();
      log('autoapply-stop', '');
    },
    // 手动立即注入一次（修复按钮用）。期间暂停常驻守护，避免两套注入同时操作同一窗口。
    applyNow: async ({ attempts = 2 } = {}) => {
      if (!running) return apply('manual', attempts);
      const wasWatching = watching;
      autoApplySuspended = true;
      clearTimeout(rebindTimer); rebindTimer = null;
      try { watcher?.stop(); } catch { /* 已退出 */ }
      try {
        return await apply('manual', attempts);
      } finally {
        autoApplySuspended = false;
        if (wasWatching) later(RESTART_MIN_MS);
      }
    },
    status: () => {
      const ok = last?.state === 'Applied';
      const level = ok ? 'ok' : last && !ok ? 'bad' : running ? 'warn' : 'idle';
      const label = ok ? '已汉化' : last && !ok ? '注入失败' : running ? '等待注入' : '未运行';
      return { running, standby: running && !owner, watching, busy, last, level, label };
    }
  };
}
