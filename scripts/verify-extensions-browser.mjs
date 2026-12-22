import * as fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export async function runExtensionBrowser(verify) {
  const fixture = await fs.realpath(process.argv[2] || '.');
  const temporary = await fs.realpath(os.tmpdir());
  if (!path.basename(fixture).startsWith('daylight-extensions-browser-') || ![temporary, '/private/tmp'].some(root => fixture.startsWith(root + path.sep))) {
    throw new Error('Requires isolated extension browser fixture');
  }
  const url = (await fs.readFile(path.join(fixture, 'url'), 'utf8')).trim();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const { chromium } = await import(process.env.DAYLIGHT_PLAYWRIGHT_MODULE || 'playwright');
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.DAYLIGHT_CHROME_EXECUTABLE,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, serviceWorkers: 'block' });
    const errors = [], checks = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const dialog = () => page.locator('dialog[open]');
    const closed = () => dialog().waitFor({ state: 'detached' });
    const choose = async (name, label) => {
      await page.getByRole('combobox', { name, exact: true }).click();
      await page.getByRole('option', { name: label, exact: true }).click();
    };
    const report = await verify({ page, fixture, url, checks, dialog, closed, choose });
    assert.deepEqual(errors, []);
    await fs.writeFile(report.file, JSON.stringify({ checks, errors, ...report.details }, null, 2));
    console.log(JSON.stringify({ passed: checks.length, errors }));
  } finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runExtensionBrowser(verifyExtensions);

async function verifyExtensions({ page, fixture, url, checks, dialog, closed, choose }) {
  const output = path.resolve(process.argv[3] || '.local/verification/extensions/browser');
  await fs.mkdir(output, { recursive: true });
  const screenshot = name => page.screenshot({ path: path.join(output, name + '.png'), fullPage: true });
  const viewports = [[1920, 1080], [1360, 900], [1024, 768], [800, 600], [760, 600], [390, 844]];
  const ready = async () => page.locator('.extension-row').first().waitFor();
  const source = path.join(fixture, 'agents/skills/review-code/SKILL.md');
  const assertText = async (locator, text) => { await locator.filter({ hasText: text }).waitFor(); assert.ok((await locator.textContent()).includes(text)); };
  const binding = (name, software, area = '.extension-detail') => page.locator(area).getByRole('switch', { name: name + ' · ' + software, exact: true });
  const waitBinding = (name, software, checked, area = '.extension-detail') => page.waitForFunction(({ label, checked, area }) => [...document.querySelectorAll(area + ' [data-binding-toggle]')].some(input => input.getAttribute('aria-label') === label && input.checked === checked && !input.disabled), { label: name + ' · ' + software, checked, area });
  const openLatestReceipt = async () => {
    const dir = path.join(fixture, 'agents/daylight/operations');
    const names = (await fs.readdir(dir)).filter(name => name.endsWith('.json'));
    const ranked = await Promise.all(names.map(async name => ({ name, time: (await fs.stat(path.join(dir, name))).mtimeMs })));
    const id = ranked.sort((left, right) => right.time - left.time)[0].name.replace(/\.json$/, '');
    await page.evaluate(operation => { location.hash = `extensions&tab=skills&operation=${operation}`; }, id);
    await page.getByRole('button', { name: '预览恢复修改前内容', exact: true }).waitFor();
  };
  let release, started;
  const gate = new Promise(resolve => release = resolve), requested = new Promise(resolve => started = resolve);
  const unavailable = async route => { started(); await gate; await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '验收来源读取失败' }) }); };
  await page.route('**/api/extensions/state', unavailable); await page.goto(url + '/#extensions'); await requested;
  for (const tab of ['Skills', 'MCP 服务', '接入 CLI']) { await page.getByRole('radio', { name: tab, exact: true }).click(); await assertText(page.locator('.extension-empty'), '正在读取扩展来源'); }
  checks.push('three categories share a consistent loading state');
  release(); await assertText(page.locator('[data-error]'), '验收来源读取失败');
  for (const tab of ['Skills', 'MCP 服务', '接入 CLI']) { await page.getByRole('radio', { name: tab, exact: true }).click(); await assertText(page.locator('.extension-empty'), '扩展来源读取失败'); }
  await screenshot('read-failure'); await page.unroute('**/api/extensions/state', unavailable); await page.getByRole('button', { name: '重新扫描扩展', exact: true }).click(); await ready();
  assert.equal(await page.locator('[data-error]').textContent(), ''); checks.push('three categories share a recoverable read failure without a false loading message');
  await page.goto(url + '/#extensions'); await ready(); await screenshot('skills-1360');
  assert.equal(await page.locator('.extension-row').count(), 2); assert.equal(await page.locator('[data-extension-id]').filter({ hasText: 'ad-online-dev' }).count(), 0); checks.push('only first-level sources are listed; internal vendor Skills are excluded');
  const layouts = [];
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height }); let reference;
    for (const [tab, title] of [['Skills', 'Skills 来源'], ['MCP 服务', 'MCP 配置'], ['接入 CLI', '本地 CLI']]) {
      await page.getByRole('radio', { name: tab, exact: true }).click(); await page.getByRole('heading', { name: title, exact: true }).waitFor();
      const anchors = await page.evaluate(() => Object.fromEntries(['.extension-tabs', '.extension-search', '.extension-software-filter', '.extension-problem-filter', '.extension-category-action', '.extension-list-heading'].map(selector => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect(); return [selector, { x, y, width, height }];
      })));
      reference ||= anchors; assert.deepEqual(anchors, reference, width + 'px ' + tab + ' moved shared layout anchors');
      layouts.push({ width, tab, anchors }); await screenshot('layout-' + width + '-' + (tab === 'Skills' ? 'skills' : tab === 'MCP 服务' ? 'mcp' : 'clients'));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    }
  }
  await fs.writeFile(path.join(output, 'layout.json'), JSON.stringify(layouts, null, 2));
  await page.setViewportSize({ width: 1360, height: 900 }); await page.getByRole('radio', { name: 'Skills', exact: true }).click();
  assert.equal(await page.locator('.extensions-page select').count(), 0); checks.push('three categories share identical layout anchors at six widths');
  for (const software of ['Codex', 'Pi']) { assert.equal(await binding('review-code', software, '.extension-list').isChecked(), false); assert.equal(await binding('review-code', software, '.extension-list').isDisabled(), false); }
  checks.push('Codex and Pi use actionable link switches');
  const before = await fs.readFile(source, 'utf8');
  const codexConfig = await fs.readFile(path.join(fixture, 'codex/config.toml'));
  await page.getByRole('searchbox', { name: '搜索扩展' }).fill('review'); assert.equal(await page.locator('.extension-row').count(), 1);
  await page.getByRole('radio', { name: 'Skills', exact: true }).focus(); await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('radio', { name: 'MCP 服务', exact: true }).getAttribute('aria-checked'), 'true');
  assert.equal(await page.getByRole('radio', { name: 'MCP 服务', exact: true }).evaluate(el => document.activeElement === el), true);
  await page.keyboard.press('Home'); await page.getByRole('searchbox', { name: '搜索扩展' }).fill(''); checks.push('search and keyboard tabs');
  await page.getByRole('searchbox', { name: '搜索扩展' }).fill('no-matching-fixture');
  for (const tab of ['MCP 服务', '接入 CLI', 'Skills']) { await page.getByRole('radio', { name: tab, exact: true }).click(); assert.equal(await page.locator('.extension-row').count(), 0); assert.equal(await page.locator('.extension-empty').count(), 1); }
  await page.getByRole('searchbox', { name: '搜索扩展' }).fill(''); checks.push('empty search has one recoverable empty state');
  await binding('review-code', 'Qoder', '.extension-list').focus(); await page.keyboard.press('Space');
  await waitBinding('review-code', 'Qoder', true, '.extension-list');
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await fs.realpath(path.join(fixture, 'qoder/skills/review-code')), path.join(fixture, 'agents/skills/review-code'));
  await page.waitForFunction(() => document.activeElement.matches('.extension-list [data-binding-toggle][data-client=qoder]'));
  assert.equal(await binding('review-code', 'Qoder', '.extension-list').evaluate(el => document.activeElement === el), true);
  await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click();
  assert.equal(await binding('review-code', 'Qoder').isChecked(), true);
  assert.deepEqual(await fs.readdir(path.join(fixture, 'codex')), ['config.toml']);
  assert.deepEqual(await fs.readFile(path.join(fixture, 'codex/config.toml')), codexConfig);
  await assert.rejects(fs.stat(path.join(fixture, 'pi')), { code: 'ENOENT' }); checks.push('Qoder skill link applies immediately and leaves other clients untouched');
  await binding('review-code', 'Qoder').click(); await waitBinding('review-code', 'Qoder', false);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  const qoderLink = path.join(fixture, 'qoder/skills/review-code'), relativeTarget = path.relative(path.dirname(qoderLink), path.dirname(source));
  await assert.rejects(fs.lstat(qoderLink), { code: 'ENOENT' }); assert.equal(await fs.readFile(source, 'utf8'), before);
  await fs.symlink(relativeTarget, qoderLink); await page.getByRole('button', { name: '重新扫描扩展', exact: true }).click();
  await waitBinding('review-code', 'Qoder', true); assert.equal(await binding('review-code', 'Qoder').isChecked(), true);
  await binding('review-code', 'Qoder').click(); await waitBinding('review-code', 'Qoder', false);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await assert.rejects(fs.lstat(qoderLink), { code: 'ENOENT' }); assert.equal(await fs.readFile(source, 'utf8'), before);
  await openLatestReceipt(); await page.getByRole('button', { name: '预览恢复修改前内容', exact: true }).click(); await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed();
  assert.equal(await fs.readlink(qoderLink), relativeTarget); checks.push('switch removal cancels safely, preserves source and restores an existing relative link');
  await page.getByRole('button', { name: '返回清单', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click();
  const codexLink = path.join(fixture, 'codex/skills/review-code'); await fs.mkdir(path.dirname(codexLink), { recursive: true }); await fs.symlink(path.dirname(source), codexLink);
  await page.getByRole('button', { name: '重新扫描扩展', exact: true }).click(); await waitBinding('review-code', 'Codex', true); await binding('review-code', 'Codex').click(); await waitBinding('review-code', 'Codex', false);
  assert.equal(await page.locator('dialog[open]').count(), 0); await assert.rejects(fs.lstat(codexLink), { code: 'ENOENT' }); assert.equal(await fs.readFile(source, 'utf8'), before);
  for (const [software, directory] of [['Codex', 'codex/skills'], ['Pi', 'pi/agent/skills']]) { await binding('review-code', software).click(); await waitBinding('review-code', software, true); assert.equal(await page.locator('dialog[open]').count(), 0); assert.equal(await fs.realpath(path.join(fixture, directory, 'review-code')), path.dirname(source)); }
  checks.push('Codex/Pi connect in their own directories and existing Codex links can be removed');
  await page.getByRole('radio', { name: '接入 CLI', exact: true }).click();
  assert.equal((await page.locator('.extensions-page').textContent()).includes('加载结果未核对'), false);
  const registrationFile = path.join(fixture, 'agents/daylight/clients.json'), originalRegistration = await fs.readFile(registrationFile, 'utf8');
  await page.getByRole('button', { name: '添加 CLI', exact: true }).click();
  await dialog().getByLabel('软件名称', { exact: true }).fill('本地调试 CLI'); await dialog().getByLabel('CLI 命令', { exact: true }).fill(path.join(fixture, 'bin/localcli')); await dialog().getByLabel('软件主目录', { exact: true }).fill(path.join(fixture, '.custom'));
  await dialog().getByRole('button', { name: '预览登记', exact: true }).click(); await dialog().getByRole('button', { name: '确认保存登记', exact: true }).waitFor(); assert.equal(await fs.readFile(registrationFile, 'utf8'), originalRegistration);
  await page.keyboard.press('Escape'); await closed();
  await page.getByRole('button', { name: '添加 CLI', exact: true }).click(); assert.equal(await dialog().getByLabel('软件名称', { exact: true }).inputValue(), '本地调试 CLI');
  await dialog().getByRole('button', { name: '预览登记', exact: true }).click(); await dialog().getByRole('button', { name: '确认保存登记', exact: true }).click(); await closed();
  const custom = JSON.parse(await fs.readFile(registrationFile, 'utf8')).clients[0]; assert.equal(custom.name, '本地调试 CLI'); await assert.rejects(fs.stat(custom.root), { code: 'ENOENT' });
  await page.reload(); await page.getByRole('button', { name: '编辑 CLI', exact: true }).waitFor(); await assertText(page.locator('.extension-detail'), '可执行文件：');
  await page.getByRole('button', { name: '返回清单', exact: true }).click(); await choose('按软件筛选', '本地调试 CLI'); assert.equal(await page.locator('.extension-row').count(), 1); await choose('按软件筛选', '全部软件');
  checks.push('Add CLI preview/cancel retains draft; approval persists and adds the shared software filter');
  const candidate = page.locator('.extension-row').filter({ hasText: custom.name });
  const registered = await fs.readFile(registrationFile, 'utf8');
  const command = path.join(fixture, 'bin/localcli');
  assert.equal(custom.command, command);
  await candidate.waitFor();
  await fs.chmod(command, 0o600);
  try {
    await page.getByRole('button', { name: '重新扫描扩展', exact: true }).click();
    await candidate.waitFor({ state: 'detached' });
    await ready();
    assert.equal(await page.locator('.extension-row').count(), 4);
    assert.equal(await fs.readFile(registrationFile, 'utf8'), registered);
  } finally { await fs.chmod(command, 0o700); }
  await page.getByRole('button', { name: '重新扫描扩展', exact: true }).click();
  await candidate.waitFor();
  assert.equal(await fs.readFile(registrationFile, 'utf8'), registered);
  checks.push('Unavailable CLI disappears after refresh and returns on reinstall without modifying registration');
  await page.getByRole('radio', { name: 'Skills', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click();
  await binding('review-code', '本地调试 CLI').click(); await waitBinding('review-code', '本地调试 CLI', true); assert.equal(await page.locator('dialog[open]').count(), 0); assert.equal(await fs.realpath(path.join(custom.root, 'skills/review-code')), path.dirname(source));
  await page.getByRole('radio', { name: '接入 CLI', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: custom.name }).click(); await page.getByRole('button', { name: '移除登记', exact: true }).click();
  await assertText(dialog(), '请先解除已管理'); assert.equal(await dialog().getByRole('button', { name: '应用变更', exact: true }).isDisabled(), true); await page.keyboard.press('Escape'); await closed();
  await binding('review-code', '本地调试 CLI').click(); await waitBinding('review-code', '本地调试 CLI', false); assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.getByRole('button', { name: '移除登记', exact: true }).click(); await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed(); assert.equal(JSON.parse(await fs.readFile(registrationFile, 'utf8')).clients.length, 0);
  await openLatestReceipt(); await page.getByRole('button', { name: '预览恢复修改前内容', exact: true }).click(); await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed(); assert.equal(JSON.parse(await fs.readFile(registrationFile, 'utf8')).clients[0].id, custom.id);
  checks.push('custom CLI Skill links, guarded unregister, source preservation and registration restore');
  await page.getByRole('button', { name: '返回清单', exact: true }).click(); await page.getByRole('radio', { name: 'Skills', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click();
  await choose('查看 Skill 文件', 'README.md'); await assertText(page.locator('.extension-source-content'), '浏览器验收用说明文件');
  assert.equal(await page.getByRole('combobox', { name: '查看 Skill 文件' }).evaluate(el => document.activeElement === el), true); await choose('查看 Skill 文件', 'SKILL.md');
  checks.push('shared file picker loads the selected source and restores keyboard focus');
  await choose('按软件筛选', 'Qoder'); assert.equal(await page.locator('.extension-row').count(), 1);
  await page.locator('[data-problems]').check(); assert.equal(await page.locator('.extension-row').count(), 0); await page.locator('[data-problems]').uncheck();
  await page.getByRole('radio', { name: '接入 CLI', exact: true }).click(); assert.equal(await page.locator('.extension-row').count(), 1); assert.equal(await page.locator('.extension-detail').isVisible(), false);
  assert.equal(await page.getByRole('combobox', { name: '按软件筛选' }).textContent().then(text => text.trim()), 'Qoder');
  await choose('按软件筛选', '全部软件'); await page.getByRole('radio', { name: 'Skills', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click(); checks.push('shared software and problem filters persist without opening an unrelated detail');
  await page.getByRole('button', { name: '编辑文件', exact: true }).click(); const edited = before + '\n保留草稿验证\n'; await dialog().locator('[name=content]').fill(edited); await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: '编辑文件', exact: true }).evaluate(el => document.activeElement === el), true);
  await page.locator('.page-navigation [data-view=cli]').click(); await page.locator('.page-navigation [data-view=extensions]').click(); await ready(); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click(); await page.getByRole('button', { name: '编辑文件', exact: true }).click();
  assert.equal(await dialog().locator('[name=content]').inputValue(), edited); await dialog().getByRole('button', { name: '保存主来源', exact: true }).click(); await closed(); assert.equal(await fs.readFile(source, 'utf8'), edited); checks.push('dirty edit survives navigation and Escape restores focus');
  await screenshot('skill-detail');
  assert.equal(await page.getByRole('button', {name: '让 AI 解释或修改'}).count(), 0); assert.equal(await fs.readFile(source, 'utf8'), edited);
  await page.getByRole('radio', { name: 'MCP 服务', exact: true }).click();
  assert.equal(await page.locator('.extension-row').count(), 2);
  const mcpGroup = page.locator('.extension-row').filter({ hasText: '本地 MCP 测试服务' });
  for (const software of ['Codex', 'Qoder']) assert.equal(await mcpGroup.getByRole('switch', { name: '本地 MCP 测试服务 · ' + software, exact: true }).isChecked(), true);
  assert.equal(await mcpGroup.getByRole('switch', { name: '本地 MCP 测试服务 · Grok', exact: true }).isDisabled(), true);
  const codexMcpBefore = await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), grokMcpBefore = await fs.readFile(path.join(fixture, 'grok/config.toml'), 'utf8');
  const qoderMcpBinding = mcpGroup.getByRole('switch', { name: '本地 MCP 测试服务 · Qoder', exact: true });
  await qoderMcpBinding.click(); await page.waitForFunction(() => [...document.querySelectorAll('[data-mcp-binding-toggle]')].some(input => input.getAttribute('aria-label') === '本地 MCP 测试服务 · Qoder' && !input.checked && !input.disabled));
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(JSON.parse(await fs.readFile(path.join(fixture, 'qoder/settings.json'), 'utf8')).mcpServers['fixture-mcp'], undefined);
  assert.equal(await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), codexMcpBefore); assert.equal(await fs.readFile(path.join(fixture, 'grok/config.toml'), 'utf8'), grokMcpBefore);
  await qoderMcpBinding.click(); await page.waitForFunction(() => [...document.querySelectorAll('[data-mcp-binding-toggle]')].some(input => input.getAttribute('aria-label') === '本地 MCP 测试服务 · Qoder' && input.checked && !input.disabled));
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(fixture, 'qoder/settings.json'), 'utf8')).mcpServers['fixture-mcp'].args, [path.resolve('fixtures/extensions/mcp-server.mjs'), path.join(fixture, 'mcp-requests'), 'delayed']);
  assert.equal(await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), codexMcpBefore); assert.equal(await fs.readFile(path.join(fixture, 'grok/config.toml'), 'utf8'), grokMcpBefore);
  checks.push('equivalent MCP entries group by client, conflicts stay separate and single-client removal or install preserves all other files');
  const localMcpGroup = page.locator('.extension-row').filter({ hasText: 'fixture-mcp' }), sharedMcpBefore = await fs.readFile(path.join(fixture, 'agents/mcp/servers.json'), 'utf8');
  await localMcpGroup.getByRole('switch', { name: '启用 fixture-mcp · Grok', exact: true }).click(); await page.getByRole('switch', { name: '禁用 fixture-mcp · Grok', exact: true }).waitFor(); assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.match(await fs.readFile(path.join(fixture, 'grok/config.toml'), 'utf8'), /enabled = true/);
  assert.equal(await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), codexMcpBefore); assert.equal(await fs.readFile(path.join(fixture, 'agents/mcp/servers.json'), 'utf8'), sharedMcpBefore);
  await localMcpGroup.getByRole('switch', { name: '禁用 fixture-mcp · Grok', exact: true }).click(); await page.getByRole('switch', { name: '启用 fixture-mcp · Grok', exact: true }).waitFor(); assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.match(await fs.readFile(path.join(fixture, 'grok/config.toml'), 'utf8'), /enabled = false/);
  assert.equal(await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), codexMcpBefore); assert.equal(await fs.readFile(path.join(fixture, 'agents/mcp/servers.json'), 'utf8'), sharedMcpBefore);
  checks.push('local MCP enable and disable use direct per-client switches without changing shared or other client files');
  await page.locator('[data-extension-id]').filter({ hasText: '本地 MCP' }).click();
  await page.getByRole('button', { name: '编辑配置', exact: true }).click(); await page.getByRole('combobox', { name: '连接方式' }).focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  assert.equal(await dialog().locator('[data-http-fields]').isVisible(), true); await page.keyboard.press('Escape'); await closed();
  await page.getByRole('button', { name: '编辑配置', exact: true }).click(); assert.equal(await dialog().locator('[name=transport]').inputValue(), 'http'); await choose('连接方式', '本地命令（stdio）'); await dialog().getByRole('button', { name: '取消', exact: true }).click(); await closed();
  checks.push('shared transport selector supports keyboard and retained editor drafts');
  await page.getByRole('button', { name: '测试连接', exact: true }).click(); await dialog().getByRole('button', { name: '确认并检测', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-probe-result]')?.textContent.includes('工具数：2')); assert.equal(await fs.readFile(path.join(fixture, 'mcp-requests'), 'utf8'), 'tools/list\ntools/list\n'); await screenshot('mcp-probe'); checks.push('explicit MCP handshake and tools/list only');
  assert.equal(await page.getByRole('button', {name: '让 AI 诊断或修改'}).count(), 0); checks.push('Skill editing and MCP detection are independent of conversations');
  await page.getByRole('radio', { name: '接入 CLI', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'Codex' }).click();
  await assertText(page.locator('.extension-detail'), '软件主目录'); await assertText(page.locator('.extension-detail'), path.join(fixture, 'codex')); await assertText(page.locator('.extension-detail'), 'Daylight 管理的共享来源'); checks.push('Codex primary directory and shared Skills source are shown separately');
  await page.getByRole('button', { name: '预览生成 MCP 配置', exact: true }).click(); await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed();
  assert.match(await fs.readFile(path.join(fixture, 'agents/mcp/generated/codex/servers.toml'), 'utf8'), /fixture-mcp/); assert.deepEqual(await fs.readFile(path.join(fixture, 'codex/config.toml'), 'utf8'), codexMcpBefore); await screenshot('client-manual'); checks.push('generated MCP with truthful manual integration');
  await page.getByRole('radio', { name: 'Skills', exact: true }).click(); await page.locator('[data-extension-id]').filter({ hasText: 'long-path-example' }).click();
  const archivedSource = path.join(fixture, 'agents/skills/long-path-example/SKILL.md'), retained = await fs.readFile(archivedSource, 'utf8');
  await page.getByRole('button', { name: '归档主 Skill，影响使用它的软件', exact: true }).click(); await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed();
  await assert.rejects(fs.stat(archivedSource), { code: 'ENOENT' }); await openLatestReceipt(); await page.getByRole('button', { name: '预览恢复修改前内容', exact: true }).click();
  await dialog().getByRole('button', { name: '应用变更', exact: true }).click(); await closed(); assert.equal(await fs.readFile(archivedSource, 'utf8'), retained); checks.push('source archive and reviewed operation restore');
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height }); await page.goto(url + '/#extensions&tab=skills'); await ready(); await screenshot('skills-' + width); await page.locator('[data-extension-id]').filter({ hasText: 'review-code' }).click(); await page.getByRole('button', { name: '编辑文件', exact: true }).waitFor(); await screenshot('detail-' + width);
    const geometry = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth })); assert.ok(geometry.document <= geometry.viewport + 1, JSON.stringify(geometry));
  }
  await page.setViewportSize({ width: 1360, height: 900 }); await page.evaluate(() => document.documentElement.style.zoom = '2'); await screenshot('detail-css-zoom-200'); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth+1), '200% zoom caused horizontal overflow'); await page.evaluate(() => document.documentElement.style.zoom = ''); checks.push('responsive widths and 200 percent CSS zoom');
  return {
    file: path.join(output, 'report.json'),
    details: { testedAt: new Date().toISOString(), fixture: true, viewportWidths: viewports.map(([width]) => width), zoom: 'CSS zoom=2' },
  };
}
