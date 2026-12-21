import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

test('桥接程序用 .NET Framework 4 编译器通过编译并自测', { timeout: 60000 }, () => {
  const source = fs.readFileSync(path.join(ROOT, 'integrations/windows-runtime/RuntimeConsoleBridge.cs'));
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'zhbridge-'));
  const src = path.join(build, 'RuntimeConsoleBridge.cs');
  const exe = path.join(build, 'RuntimeConsoleBridge.exe');
  fs.writeFileSync(src, source);
  const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  if (!fs.existsSync(compiler)) return; // 非 Windows 或找不到编译器时跳过实质编译
  const gac = path.join(process.env.WINDIR, 'Microsoft.NET/assembly/GAC_MSIL');
  const refs = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].flatMap(name =>
    fs.readdirSync(path.join(gac, name), { recursive: true })
      .filter(f => path.basename(String(f)).toLowerCase() === name.toLowerCase() + '.dll')
      .map(f => '/reference:' + path.join(gac, name, f)));
  execFileSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/out:' + exe, ...refs, src], { stdio: 'pipe' });
  const result = execFileSync(exe, ['--self-test', '0'], { encoding: 'utf8' });
  const parsed = JSON.parse(result);
  assert.equal(parsed.state, 'SelfTestPassed');
  assert.ok(parsed.cases >= 100);
});

test('注入成功后仅关闭本次拥有的 DevTools，不依赖前台进程', () => {
  const src = fs.readFileSync(path.join(ROOT, 'integrations/windows-runtime/RuntimeConsoleBridge.cs'), 'utf8');
  const close = src.match(/if\(ownsTools &&[^\n]*\)\s*\n\s*PostMessage\(handle,0x10/);
  assert.ok(close, '存在关闭自有 DevTools 的逻辑');
  assert.doesNotMatch(close[0], /Pid\(GetForegroundWindow\(\)\)/, '关闭条件不依赖前台是否仍是 Claude');
  assert.match(close[0], /MatchingTools\(Title\(handle\)/, '仍校验关闭目标是 Claude 的 DevTools');
});

test('两份桥接源码字节一致', () => {
  const a = fs.readFileSync(path.join(ROOT, 'integrations/windows-runtime/RuntimeConsoleBridge.cs'));
  const b = fs.readFileSync(path.join(ROOT, 'windows-runtime/RuntimeConsoleBridge.cs'));
  assert.ok(a.equals(b));
});
