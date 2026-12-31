import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const bridge = fs.readFileSync(new URL('../integrations/windows-runtime/RuntimeConsoleBridge.cs', import.meta.url), 'utf8');

test('文件框选择：其他应用占前台时不直接放弃，继续按窗口归属查找新对话框', () => {
  const select = bridge.match(/static string SelectCatalog\([\s\S]*?\n    static bool Same\(/);
  assert.ok(select, '存在 SelectCatalog');
  const body = select[0];
  assert.doesNotMatch(body, /pickerForegroundPid!=process\.Id\)\s*\{[\s\S]{0,1200}?return "FocusChanged"/, '前台是其他应用时不再直接返回 FocusChanged');
  assert.doesNotMatch(body, /if\(handle!=foreground \|\| GetForegroundWindow\(\)!=handle\) \{ Thread\.Sleep\(100\); continue; \}/, '不再要求文件框必须是前台窗口才处理');
  assert.match(body, /var dialogs=FileDialogs\(process,exe,started\)\.FindAll\(h=>NewCatalogDialog\(h,prior\)\);/, '按归属枚举本次新建的文件框');
});

test('文件框选择：尝试激活；仍非前台时用 ValuePattern + 按钮点击完成选择', () => {
  assert.match(bridge, /static void RequestCatalogForeground\(IntPtr handle\)/, '存在激活前台辅助');
  assert.match(bridge, /AttachThreadInput\(/, '用 AttachThreadInput 提升激活成功率');
  assert.match(bridge, /public static bool MayUseCatalogBackground\(/, '背景操作有显式且可测的条件');
  assert.match(bridge, /catalogDialogState="BackgroundFill"/, '记录后台填充路径');
  assert.match(bridge, /"SelectedNativeBackground"/, '记录后台点击原生打开');
  assert.match(bridge, /"SelectedBackground"/, '记录后台 Invoke 打开');
  assert.match(bridge, /MayUseCatalogBackground\(backgroundIdentity,IsWindowVisible\(handle\),IsWindowEnabled\(handle\),backgroundCandidates\)/, '后台操作前校验身份、可见、可用且唯一');
});

test('背景选择只在确认唯一新文件框后执行，并保持身份复核', () => {
  const select = bridge.match(/static string SelectCatalog\([\s\S]*?\n    static bool Same\(/);
  const body = select[0];
  const background = body.slice(body.indexOf('int backgroundCandidates='));
  assert.ok(background.length > 0, '存在后台分支');
  assert.match(background, /if\(!DialogIdentity\(handle,process,exe,started,dialogPid,dialogStart\)\)return "CatalogDialogIdentityChanged";/, '写值后复核文件框身份');
  assert.match(background, /if\(!NativeOpenButton\(handle,nativeOpen,dialogPid\)\)return "CatalogOpenIdentityChanged";/, '点击前复核打开按钮身份');
  assert.match(background, /PostMessage\(nativeOpen,0x00F5,IntPtr\.Zero,IntPtr\.Zero\)/, '原生按钮用 BM_CLICK');
});

test('冷启动文件框：UIA 控件尚未就绪时重试，不把元素异常当最终失败', () => {
  const select = bridge.match(/static string SelectCatalog\([\s\S]*?\n    static bool Same\(/);
  assert.ok(select, '存在 SelectCatalog');
  const body = select[0];
  assert.match(body, /catch\(ElementNotAvailableException\)\s*\{\s*\/\/[\s\S]*?catalogDialogState="WaitingForControls";\s*Thread\.Sleep\(100\);\s*continue;\s*\}/, '控件发现阶段捕获 ElementNotAvailableException 后继续重试');
  assert.match(body, /if\(root==null\)\s*\{\s*catalogDialogState="WaitingForControls";\s*Thread\.Sleep\(100\);\s*continue;\s*\}/, 'FromHandle 返回空时也重试');
  assert.match(body, /catch\(ElementNotAvailableException\)\s*\{\s*throw;\s*\}/, '后台填充期间元素失效交给外层重试');
});
