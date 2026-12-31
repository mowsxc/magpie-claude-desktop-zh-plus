(() => {
  const KEY = 'claude-zh-plus-console-token';
  const hash = new URLSearchParams(location.hash.slice(1));
  const store = {
    get: () => { try { return sessionStorage.getItem(KEY); } catch { return null; } },
    set: value => { try { sessionStorage.setItem(KEY, value); } catch { /* 沙箱无存储 */ } }
  };
  const fromHash = hash.get('token');
  if (fromHash) store.set(fromHash);
  try { history.replaceState(null, '', location.pathname); } catch { /* 令牌不留地址栏 */ }
  const token = fromHash || store.get() || '';

  if (globalThis.parent && globalThis.parent !== globalThis) {
    const parent = globalThis.parent;
    const paint = theme => {
      if (!theme || typeof theme.dark !== 'boolean') return;
      document.documentElement.style.colorScheme = theme.dark ? 'dark' : 'light';
      for (const [key, value] of Object.entries(theme.tokens ?? {})) {
        if (/^[a-z0-9-]+$/i.test(key) && typeof value === 'string' && value.length < 120) {
          document.documentElement.style.setProperty('--magpie-' + key, value);
        }
      }
    };
    globalThis.addEventListener('message', event => {
      if (event.source !== parent || event.data?.magpie !== 1) return;
      if (event.data.event === 'theme') paint(event.data.data);
      else if (event.data.id === 96001) paint(event.data.result);
    });
    parent.postMessage({ magpie: 1, id: 96001, method: 'hello' }, '*');
  }

  const $ = id => document.getElementById(id);
  const banner = $('banner');
  let bannerTimer;
  function say(message, bad = false) {
    banner.textContent = message;
    banner.classList.toggle('bad', bad);
    banner.hidden = false;
    clearTimeout(bannerTimer);
    if (!bad) bannerTimer = setTimeout(() => { banner.hidden = true; }, 7000);
  }
  async function call(name, args = {}, retry = 2) {
    let response;
    try {
      response = await fetch('/api/tool/' + name, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': token },
        body: JSON.stringify(args)
      });
    } catch (error) {
      // 插件更新后旧 console 会短暂关闭，fetch 抛 Failed to fetch。
      // 递减重试、间隔递增（600ms/1.2s），给宿主重绑工具路由的时间。
      if (retry > 0) {
        await new Promise(r => setTimeout(r, (3 - retry) * 600));
        return call(name, args, retry - 1);
      }
      throw new Error('连接插件失败（' + (error?.message || 'Failed to fetch') + '）。请重新打开本页，或重启 Magpie 后重试。');
    }
    if (response.status === 401) throw new Error('令牌无效或已过期，请重新加载插件或重新打开本页。');
    const data = await response.json().catch(() => null);
    if (!data) throw new Error('响应异常（' + response.status + '）');
    if (!data.ok) throw new Error(data.error);
    return data.result;
  }
  const parse = text => { try { return JSON.parse(text); } catch { return null; } };
  const show = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const callJson = async (name, args) => {
    const value = parse(await call(name, args));
    if (value === null) throw new Error('返回格式异常：' + name);
    return value;
  };
  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function setBadge(node, kind, text) { node.className = 'badge ' + kind; node.textContent = text; }
  function renderRows(target, rows) {
    target.replaceChildren();
    for (const [key, value] of rows) {
      const dd = h('dd');
      dd.textContent = show(value ?? '—');
      target.append(h('dt', '', key), dd);
    }
  }
  const guard = fn => async (...args) => {
    try { await fn(...args); } catch (error) { say(error.message, true); }
  };
  const busy = (button, label, fn) => guard(async () => {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try { await fn(); } finally { button.disabled = false; button.textContent = original; }
  });
  let armed = null;
  function disarm() {
    if (!armed) return;
    armed.textContent = armed.dataset.label;
    armed.classList.remove('armed');
    armed = null;
  }
  function needConfirm(button, message) {
    if (armed === button) { disarm(); return false; }
    disarm();
    armed = button;
    button.dataset.label = button.textContent;
    button.textContent = '再点一次确认';
    button.classList.add('armed');
    say(message);
    setTimeout(() => { if (armed === button) disarm(); }, 6000);
    return true;
  }

  let lastDiag = null;
  let lastDiagAt = 0;
  let tab = 'home';

  function showTab(name, skipAuto = false) {
    tab = name;
    for (const button of document.querySelectorAll('[data-tab]')) button.setAttribute('aria-selected', String(button.dataset.tab === name));
    for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== name;
    if (skipAuto) return;
    if (name === 'logs') guard(refreshLogs)();
    if (name === 'diag' && (!lastDiag || Date.now() - lastDiagAt > 30000)) guard(runDiagnose)();
    if (name === 'adv') guard(refreshConfig)();
  }
  for (const button of document.querySelectorAll('[data-tab]')) button.addEventListener('click', () => showTab(button.dataset.tab));

  const LOCALES = { 'zh-Hans': '简体中文' };
  let kind = 'idle';
  function renderUi(status) {
    const ui = status.ui;
    const auto = ui.auto ?? {};
    const last = auto.last;
    $('ui-switch').setAttribute('aria-checked', String(ui.enabled));
    kind = 'idle';
    let label = '已关闭';
    if (ui.enabled) {
      if (ui.lastError) { kind = 'bad'; label = '译文出错'; }
      else if (ui.cdpWatcherSupported) { kind = auto.attached ? 'ok' : 'warn'; label = auto.attached ? 'CDP 已连接' : auto.running ? '等待 CDP' : '未运行'; }
      else { kind = auto.level ?? 'idle'; label = auto.label ?? '未运行'; }
    }
    setBadge($('ui-badge'), kind, label);
    const apply = $('ui-apply');
    const alreadyApplied = last?.state === 'Applied' && auto.running && !auto.standby;
    apply.hidden = !ui.enabled;
    apply.disabled = !!alreadyApplied;
    apply.textContent = alreadyApplied ? '已注入' : '立即注入';
    renderRows($('inject-info'), [
      ['最近注入', last ? last.state + (last.error ? ' · ' + last.error : '') : '—'],
      ['守护', !ui.enabled ? '关' : auto.standby ? '待命（其他宿主）' : auto.running ? '运行中' : '未运行'],
      ['运行目录', auto.runtime?.dirs ? `${auto.runtime.dirs} 个（7 天自动清理）` : '—']
    ]);
    renderRows($('ui-info'), [
      ['语言', LOCALES[ui.locale] ?? ui.locale],
      ['译文', ui.info ? `${ui.info.baseKeys ?? 0} 条` : '未准备'],
      ['已翻译', ui.info?.translatedKeys ?? '—'],
      ['保留英文', ui.info?.preservedKeys ?? '—'],
      ['包版本', ui.info?.catalogPluginVersion ?? '—'],
      ['包哈希', ui.info?.baseHash ? ui.info.baseHash.slice(0, 12) : '—'],
      ['最近注入', last ? last.state : '—']
    ]);
  }

  const uiSwitch = $('ui-switch');
  uiSwitch.addEventListener('click', guard(async () => {
    const on = uiSwitch.getAttribute('aria-checked') !== 'true';
    uiSwitch.disabled = true;
    try {
      const result = await callJson('claude_zh_plus_toggle', { on, confirm: 'toggle' });
      say(result.note ?? (on ? '已开启' : '已关闭'));
    } finally {
      uiSwitch.disabled = false;
      await refreshStatus().catch(() => {});
    }
  }));

  const uiApply = $('ui-apply');
  uiApply.addEventListener('click', guard(async () => {
    if (needConfirm(uiApply, '应用中文译文；Windows 注入可能会操作窗口，macOS/Linux 需要 CDP 调试端口。再点一次开始。')) return;
    await busy(uiApply, '正在应用…', async () => {
      const result = await callJson('claude_zh_plus_ui', { action: 'apply', confirm: 'apply' });
      const state = result?.state;
      say(state === 'Applied' ? '汉化已应用' : state === 'Connected' ? 'CDP 已连接，等待译文请求' : '注入结果：' + (state ?? '未知') + (result?.error ? '（' + result.error + '）' : ''), state !== 'Applied' && state !== 'Connected');
      await refreshStatus();
    })();
  }));

  const FIX_TARGET = { 'version': 'copy-build', 'update': 'copy-build', 'guard': 'diag-repair', 'last': 'diag-repair', 'ui': 'diag-repair' };
  function renderDiag(result) {
    const list = $('diag-list');
    list.replaceChildren();
    for (const check of result.checks) {
      const row = h('div', 'check-row');
      row.append(h('span', 'dot ' + (check.level === 'off' ? '' : check.level)));
      row.append(h('span', 'check-name', check.name));
      const detail = h('div');
      detail.append(h('div', 'check-detail', check.detail ?? ''));
      if (check.fix) {
        const fix = h('div', 'check-fix');
        fix.append(document.createTextNode('建议：' + check.fix + ' '));
        const targetId = FIX_TARGET[check.id];
        if (targetId && $(targetId)) {
          const action = h('button', 'link fix', '去处理');
          action.type = 'button';
          action.addEventListener('click', () => {
            const target = $(targetId);
            showTab(targetId === 'copy-build' ? 'home' : 'diag', true);
            target.click();
          });
          fix.append(action);
        }
        detail.append(fix);
      }
      row.append(detail);
      list.append(row);
    }
    $('diag-summary').textContent = '正常 ' + result.ok + ' · 注意 ' + result.warn + ' · 异常 ' + result.bad;
  }
  async function runDiagnose() { lastDiag = await callJson('claude_zh_plus_diagnose'); lastDiagAt = Date.now(); renderDiag(lastDiag); }
  function showRepair(result) {
    const box = $('repair-result');
    box.replaceChildren();
    const list = h('ol', 'steps');
    for (const step of result.steps ?? []) list.append(h('li', step.ok ? '' : 'bad', (step.ok ? '✓ ' : '✗ ') + step.name + (step.detail ? '：' + step.detail : '')));
    box.append(list);
    if (result.note) box.append(h('p', 'muted', result.note));
    const bad = (result.steps ?? []).some(step => !step.ok);
    box.className = 'callout ' + (bad ? 'bad' : 'ok');
    box.hidden = false;
  }
  async function runRepair(button) {
    if (needConfirm(button, '修复会重新注入，期间请勿操作。再点一次开始。')) return;
    await busy(button, '修复中…', async () => {
      const result = await callJson('claude_zh_plus_repair', { confirm: 'repair' });
      showTab('diag', true);
      showRepair(result);
      await Promise.all([refreshStatus(), runDiagnose()]);
      const bad = (result.steps ?? []).some(step => !step.ok);
      say(bad ? '修复未全部成功，见诊断' : '修复完成', bad);
    })();
  }
  for (const id of ['quick-repair', 'diag-repair']) $(id).addEventListener('click', guard(() => runRepair($(id))));
  $('quick-diag').addEventListener('click', guard(async () => { showTab('diag', true); await runDiagnose(); }));
  $('diag-run').addEventListener('click', busy($('diag-run'), '诊断中…', runDiagnose));

  $('ui-sync').addEventListener('click', busy($('ui-sync'), '同步中…', async () => {
    await call('claude_zh_plus_ui', { action: 'sync' });
    say('已同步');
    await refreshStatus();
  }));
  $('ui-prepare').addEventListener('click', busy($('ui-prepare'), '校验中…', async () => {
    const result = await callJson('claude_zh_plus_ui', { action: 'prepare' });
    if (result?.error) say(result.error, true);
    else say('译文已校验');
    await refreshStatus();
  }));

  function renderCopy(status) {
    const copy = status.copy ?? {};
    const c = copy.copy ?? {};
    const badgeKind = copy.stale ? 'warn' : copy.level ?? 'idle';
    setBadge($('copy-badge'), badgeKind, copy.stale ? '需重建' : copy.label ?? '读取中');
    renderRows($('copy-info'), [
      ['译文', c.exists ? `${copy.catalogs?.keys ?? 0} 条` : '—'],
      ['版本', copy.stale ? `官方已更新，副本为 ${c.version ?? '旧版'}` : (c.version ?? '—')]
    ]);
    return copy.level ?? null;
  }

  async function refreshStatus() {
    const status = await callJson('claude_zh_plus_status');
    $('version').textContent = '版本 ' + status.version;
    $('log-file').textContent = status.logFile ?? '';
    renderUi(status);
    renderCopy(status);
    $('cfg-autoapply').disabled = status.ui?.autoApplySupported === false;
    for (const id of ['mode-copy', 'mode-inject']) $(id).classList.toggle('active', status.activeMode === (id === 'mode-copy' ? 'copy' : 'inject'));
    const overall = $('overall');
    const suggestion = status.suggestion;
    if (suggestion) {
      overall.textContent = suggestion.text;
      overall.className = 'overall ' + (suggestion.level ?? '');
      overall.dataset.action = suggestion.action ?? '';
    } else {
      overall.textContent = '';
      overall.className = 'overall';
      overall.dataset.action = '';
    }
  }

  const ACTION_TARGET = { 'repair': 'diag-repair', 'copy-build': 'copy-build' };
  $('overall').addEventListener('click', () => {
    const action = $('overall').dataset.action;
    const targetId = ACTION_TARGET[action];
    if (!targetId || !$(targetId)) return;
    showTab(targetId === 'copy-build' ? 'home' : 'diag', true);
    $(targetId).click();
  });

  $('copy-build').addEventListener('click', guard(async () => {
    if (needConfirm($('copy-build'), '复制约 800 MB 并重建，期间会关闭 Claude。再点一次开始。')) return;
    await busy($('copy-build'), '构建中…', async () => {
      const result = await callJson('claude_zh_plus_copy', { action: 'build', confirm: 'build' });
      say(`副本已构建：${result.targets ?? 0} 个 bundle，${result.catalogs?.keys ?? result.info?.baseKeys ?? ''} 条译文。点「启动副本」后生效（默认中文）`);
      await refreshStatus();
    })();
  }));
  $('copy-launch').addEventListener('click', guard(async () => {
    const result = await callJson('claude_zh_plus_copy', { action: 'launch' });
    say('副本已启动');
  }));
  $('copy-remove').addEventListener('click', guard(async () => {
    if (needConfirm($('copy-remove'), '删除中文副本，官方 Claude 不受影响。再点一次确认。')) return;
    await busy($('copy-remove'), '移除中…', async () => {
      const result = await callJson('claude_zh_plus_copy', { action: 'remove', confirm: 'remove' });
      say('副本已移除');
      await refreshStatus();
    })();
  }));

  function fillForm(config) {
    $('cfg-autoapply').checked = !!config.ui?.autoApply;
    $('cfg-locale').value = config.ui?.locale ?? 'zh-Hans';
    $('cfg-debugport').value = config.ui?.debugPort ?? '';
  }
  async function refreshConfig() {
    const config = await callJson('claude_zh_plus_config');
    $('config').value = show(config);
    fillForm(config);
  }
  $('cfg-save').addEventListener('click', busy($('cfg-save'), '保存中…', async () => {
    const debugPort = Number($('cfg-debugport').value);
    if (!Number.isInteger(debugPort) || debugPort < 1024 || debugPort > 65535) throw new Error('调试端口要是 1024–65535 之间的整数');
    const patch = { ui: { autoApply: $('cfg-autoapply').checked, locale: $('cfg-locale').value, debugPort } };
    const config = parse(await call('claude_zh_plus_config', { patch }));
    if (config) { $('config').value = show(config); fillForm(config); }
    await refreshStatus();
    say('已保存');
  }));
  $('config-save').addEventListener('click', guard(async () => {
    let patch;
    try { patch = JSON.parse($('config').value); } catch { throw new Error('配置不是合法 JSON'); }
    const config = parse(await call('claude_zh_plus_config', { patch }));
    if (config) { $('config').value = show(config); fillForm(config); }
    await refreshStatus();
    say('已保存');
  }));
  $('config-reload').addEventListener('click', guard(refreshConfig));

  const LOG_LINE = /^(\S+)\s+(\S+)\s?(.*)$/;
  const fmtTime = iso => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString('zh-CN', { hour12: false });
  };
  async function refreshLogs() {
    const text = await call('claude_zh_plus_logs', { count: 200 });
    const target = $('logs');
    const onlyErr = $('logs-err').checked;
    const stick = target.scrollTop + target.clientHeight >= target.scrollHeight - 24;
    target.replaceChildren();
    let lines = String(text).split('\n').filter(Boolean);
    if (text === '(暂无日志)') lines = [];
    const rows = [];
    for (const line of lines) {
      const match = LOG_LINE.exec(line);
      const node = h('div', 'log-line');
      let isErr = false;
      if (!match) node.append(h('span', 't'), h('span', 'e'), h('span', 'm', line));
      else {
        const [, time, event, rest] = match;
        isErr = /fail|error|denied|invalid|busy/i.test(event);
        if (isErr) node.classList.add('err');
        else if (/synced|applied|start$|ready|changed/i.test(event)) node.classList.add('okay');
        node.append(h('span', 't', fmtTime(time)), h('span', 'e', event), h('span', 'm', rest));
      }
      if (!onlyErr || isErr) rows.push(node);
    }
    if (!rows.length) { target.append(h('div', 'empty', onlyErr ? '没有异常日志' : '暂无日志')); return; }
    target.append(...rows);
    if (stick) target.scrollTop = target.scrollHeight;
  }
  $('logs-refresh').addEventListener('click', guard(refreshLogs));
  $('logs-err').addEventListener('change', guard(refreshLogs));
  $('logs-copy').addEventListener('click', guard(async () => {
    const text = await call('claude_zh_plus_logs', { count: 600 });
    await navigator.clipboard.writeText(text);
    say('日志已复制');
  }));
  $('diag-export').addEventListener('click', guard(async () => {
    const text = await call('claude_zh_plus_diagnostic_package', {});
    await navigator.clipboard.writeText(text);
    say('诊断包已复制');
  }));

  if (!token) {
    say('令牌缺失，请从 magpie 侧栏重新打开。', true);
    return;
  }
  guard(refreshStatus)();
  setInterval(guard(refreshStatus), 4000);
  setInterval(guard(async () => { if (tab === 'logs' && !document.hidden) await refreshLogs(); }), 6000);
})();
