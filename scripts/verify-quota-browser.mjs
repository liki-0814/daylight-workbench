import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
import { copilotQuota } from '../proxy/copilot/quota.js';
import { kimiQuota } from '../proxy/kimi/quota.js';
import { proxySourceTabs, sourceTabId } from '../core/proxy-sources.js';
import { normalizeQuota } from '../proxy/shared/quota.js';

const { chromium } = await import(process.env.DAYLIGHT_PLAYWRIGHT_MODULE || 'playwright');
const directory = await mkdtemp(path.join(os.tmpdir(), 'daylight-quota-ui-'));
const output = path.resolve(process.argv[2] || '.local/verification/source/qa');
await mkdir(output, { recursive: true });
const server = await createTaskWorkbench(directory);
await new Promise(r => server.listen(0, '127.0.0.1', r));

let browser;
let identity = 'account-a';
let mode = 'normal';
let hold;
const errors = [];
const checks = [];
const quotaRequests = [];
const saves = [];
let view = { version: 1, hiddenSources: ['future-source'] };
let saveMode = 'normal';
let pendingSave;
const enabled = id => !view.hiddenSources.includes(sourceTabId(id));
const selected = ['qoder-cn', 'workbuddy', 'custom'];
const selectedHidden = ['future-source', ...proxySourceTabs.filter(t => !selected.includes(t.id)).map(t => t.id)];
const selectedRows = ['qoder-cn', 'workbuddy', 'custom:balance'];
const warning = '模拟同步异常，请核对 Pi 配置';
const conflict = '来源设置已在其他窗口更新，请重新读取后保存';

const builtinSources = [
  { id: 'qoder', name: 'Qoder', quotaCap: true },
  { id: 'qoder-cn', name: 'Qoder CN', quotaCap: true },
  { id: 'workbuddy', name: 'WorkBuddy', quotaCap: true },
  { id: 'qwenwork', name: '千问办公', quotaCap: false },
  { id: 'agy', name: 'AGY', quotaCap: true },
  { id: 'grok', name: 'Grok', quotaCap: true },
  { id: 'codex', name: 'Codex', quotaCap: true },
  { id: 'kimi', name: 'Kimi', quotaCap: true },
  { id: 'copilot', name: 'GitHub Copilot', quotaCap: true },
];
const customSource = {
  id: 'custom:demo-api',
  name: '示例自定义网关',
  kind: 'custom',
  configured: true,
  connected: true,
  identityKey: 'custom-1',
  revision: 'custom-1',
  authentication: { operations: [] },
  capabilities: { quota: false },
};

const customSources = [
  { ...customSource, id: 'custom:balance', name: 'DeepSeek', capabilities: { quota: true } },
  { ...customSource, id: 'custom:disabled', name: '已单独停用的网关', capabilities: { quota: true } },
  customSource,
];

const quotas = {
  'qoder-cn': { buckets:[{name:'个人额度', unit:'credits', limit:0, remaining:0}, {name:'加购额度', unit:'credits', limit:100, remaining:75}] },
  workbuddy: { buckets:[{name:'个人积分', unit:'credits', limit:300, remaining:124.5}] },
  'custom:balance': { buckets:[{name:'账户余额', unit:'CNY', remaining:12.34}] },
  qoder: { buckets: [{ name: '团队资源包', unit: 'credits', limit: 26000, used: 19761, remaining: 6239 }] },
  agy: { buckets: [{ name: 'Gemini', period: '5 小时', unit: 'percent', usedPercent: 15 }] },
  grok: { buckets: [{ name: '本月', unit: 'credits', limit: 100, used: 100, remaining: 0, usedPercent: 100 }] },
  codex: { buckets: [] },
  kimi: kimiQuota({
    usage: { limit: 100, remaining: 100, resetAt: new Date(Date.now() + 86400000).toISOString() },
    limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, used: 0, resetAt: new Date(Date.now() + 7200000).toISOString() } }],
  }),
  copilot: copilotQuota({
    token_based_billing: true,
    copilot_plan: 'individual_max',
    quota_reset_date: '2026-11-01',
    quota_snapshots: {
      premium_interactions: { entitlement: 20000, quota_remaining: 19677.6, percent_remaining: 98.3 },
      chat: { unlimited: true },
      completions: { unlimited: true },
    },
  }),
};

try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.DAYLIGHT_CHROME_EXECUTABLE });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1024, height: 768 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));

  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(origin + '/api/proxy/**', async route => {
    const url = new URL(route.request().url());
    const key = url.pathname;
    const request = route.request();
    let body;
    if (key === '/api/proxy/status') {
      body = {
        state: 'stopped',
        activeRequests: 0,
        sources: Object.fromEntries([...builtinSources, ...customSources].map(s => [s.id, { connected: true }])),
      };
    } else if (key === '/api/proxy/sources') {
      body = {
        sources: [
          ...builtinSources.map(s => ({
            id: s.id,
            name: s.name,
            enabled: enabled(s.id),
            configured: true,
            connected: true,
            identityKey: identity,
            revision: identity,
            account: { login: `${identity}@example.test` },
            authentication: { operations: ['refresh'] },
            capabilities: { quota: s.quotaCap },
          })),
          ...customSources.map(s => ({ ...s, enabled: s.id !== 'custom:disabled' && enabled(s.id) })),
        ],
      };
    } else if (key === '/api/proxy/view') {
      body = view;
      if (request.method() === 'POST') {
        const update = request.postDataJSON();
        saves.push(update);
        if (pendingSave) await pendingSave.promise;
        if (saveMode === 'conflict') view = { ...view, version: view.version + 1 };
        if (update.version !== view.version) return route.fulfill({ status: 409, json: { error: conflict } });
        view = { version: view.version + 1, hiddenSources: update.hiddenSources };
        body = saveMode === 'warning' ? { ...view, piSyncError: warning } : view;
      }
    } else if (key.endsWith('/key')) body = { apiKey: 'synthetic-key' };
    else if (key.endsWith('/model-metadata')) body = { models: [], meta: {} };
    else if (key.endsWith('/routes')) body = { routes: [] };
    else if (key.endsWith('/models')) body = { models: [] };
    else if (key.endsWith('/media-models')) body = { models: [] };
    else if (key.endsWith('/custom/sources')) body = { sources: [] };
    else if (key.endsWith('/speeds')) body = { sources: {} };
    else if (key.endsWith('/requests')) body = { records: [] };
    else if (key.endsWith('/quota')) {
      const sourceId = decodeURIComponent(key.split('/')[4]);
      quotaRequests.push(sourceId);
      const requestIdentity = identity;
      const requestMode = mode;
      if (hold && (!hold.source || hold.source === sourceId)) await hold.promise;
      if (requestMode === 'error' && sourceId === 'kimi') {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'https://secret.internal.example/raw-token-leak' }),
        });
      }
      if (requestMode === 'error-cold' && sourceId === 'qoder') {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'https://secret.internal.example/upstream-stack' }),
        });
      }
      const checkedAt = requestMode === 'stale' && sourceId === 'agy'
        ? new Date(Date.now() - 30 * 60 * 1000).toISOString()
        : new Date().toISOString();
      body = requestMode === 'empty'
        ? { buckets: [], checkedAt }
        : { ...quotas[sourceId], checkedAt };
      if (requestIdentity === 'account-b' && sourceId === 'copilot') {
        body = { buckets: [{ name: 'AI Credits', unit: 'credits', limit: 20000, remaining: 10000 }], checkedAt };
      }
      body = normalizeQuota(body, {allowZeroLimit:sourceId === 'qoder-cn'});
    } else {
      throw Error('Unexpected quota fixture request: ' + key);
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  const tab = name => page.getByRole('tab', { name, exact: true });
  const panel = page.locator('#proxy-panel-quota');
  const refresh = panel.getByRole('button', { name: '刷新账户额度', exact: true });
  const settled = () => page.waitForFunction(() => document.querySelector('#proxy-panel-quota [data-quota-accounts]')?.getAttribute('aria-busy') === 'false');
  const quotaPath = id => '/api/proxy/sources/' + encodeURIComponent(id) + '/quota';
  const reload = async (id = 'copilot') => {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === quotaPath(id));
    await refresh.click();
    await response;
    await settled();
  };

  await page.goto(origin + '/#proxy');
  await tab('账户额度').waitFor();
  await tab('Qoder').click();
  assert.equal(quotaRequests.length, 0);
  checks.push('provider tabs do not fetch quota');

  hold = Promise.withResolvers();
  await tab('账户额度').click();
  await panel.getByText('正在向来源查询额度…', { exact: true }).first().waitFor();
  hold.resolve();
  hold = null;
  await panel.getByText('98.39%', { exact: true }).waitFor();
  await settled();

  const accountIds = () => panel.locator('[data-quota-source]').evaluateAll(rows => rows.map(row => row.dataset.quotaSource).sort());
  const excluded = ['qwenwork', 'custom:demo-api', 'custom:disabled'];
  const available = Object.keys(quotas).sort();
  assert.deepEqual(await accountIds(), available);
  assert.deepEqual([...new Set(quotaRequests)].sort(), available);
  assert.doesNotMatch(await panel.innerText(), /示例自定义网关|已单独停用的网关|千问办公|无统一额度接口/);
  checks.push('unsupported accounts and individually disabled custom accounts are absent and never queried');
  const cn = panel.locator('[data-quota-source="qoder-cn"]');
  assert.match(await cn.textContent(), /剩余 0 Credits/);
  assert.doesNotMatch(await cn.textContent(), /已用尽|0 \/ 0/);
  assert.match(await cn.textContent(), /加购额度.*75%/);
  assert.equal(await cn.locator('progress').count(), 1);
  assert.match(await panel.locator('[data-quota-source="workbuddy"]').textContent(), /124.5 \/ 300 Credits/);
  assert.match(await panel.locator('[data-quota-source="custom:balance"]').textContent(), /12.34 CNY/);

  assert.equal(await panel.locator('[data-quota-source="codex"]').getAttribute('data-quota-state'), 'empty');
  assert.match(await panel.locator('[data-quota-source="codex"]').textContent(), /未返回数据/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /0%/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /已用尽/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /剩余 0 \/ 100 Credits/);
  assert.match(await panel.locator('[data-quota-source="agy"]').textContent(), /85%/);
  assert.doesNotMatch(await panel.locator('[data-quota-source="agy"]').textContent(), /Credits|Tokens|次/);
  assert.match(await panel.locator('[data-quota-source="copilot"]').textContent(), /19,677.6 \/ 20,000 Credits/);
  assert.match(await panel.locator('[data-quota-source="qoder"]').textContent(), /6,239 \/ 26,000 Credits/);
  checks.push('enabled accounts distinguish empty, real zero, percentage, credits and custom currency balances');

  const meterColor = await panel.locator('[data-quota-source="qoder"] progress').evaluate(el => getComputedStyle(el).accentColor);
  assert.equal(meterColor, 'rgb(167, 80, 50)', 'default quota meter uses clay accent');
  checks.push('quota progress meters align with clay terracotta theme');

  const viewports = [[1920, 1080], [1024, 768], [760, 600], [390, 844]];
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, `horizontal overflow at ${width}x${height}: ${overflow}`);
    await page.screenshot({ path: path.join(output, `quota-${width}.png`), fullPage: true });
  }
  checks.push('4 viewports (1920/1024/760/390) pass without horizontal overflow');

  await page.setViewportSize({ width: 1024, height: 768 });
  await tab('模型路由').click();
  await tab('模型路由').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await tab('账户额度').getAttribute('aria-selected'), 'true');
  assert.ok(await tab('账户额度').evaluate(e => e === document.activeElement));
  const kbResp = page.waitForResponse(r => new URL(r.url()).pathname === '/api/proxy/sources/copilot/quota');
  await refresh.focus();
  await page.keyboard.press('Enter');
  await kbResp;
  await settled();
  assert.ok(await refresh.evaluate(e => e === document.activeElement));
  checks.push('keyboard tab switching and refresh Enter focus retention');

  mode = 'stale';
  await reload();
  assert.equal(await panel.locator('[data-quota-source="agy"]').getAttribute('data-quota-state'), 'stale');
  assert.match(await panel.locator('[data-quota-source="agy"]').textContent(), /快照较早/);
  checks.push('stale snapshot shows clear 较早/快照较早 notice');

  mode = 'error';
  await reload();
  assert.equal(await panel.locator('[data-quota-source="kimi"] progress').count(), 2);
  assert.match(await panel.locator('[data-quota-source="kimi"]').textContent(), /刷新失败/);
  assert.doesNotMatch(await panel.textContent(), /secret\.internal\.example|raw-token-leak/);
  await panel.screenshot({ path: path.join(output, 'quota-error-1024.png') });

  mode = 'normal';
  await reload();
  assert.equal(await panel.locator('[role="alert"]').count(), 0);
  checks.push('refresh failure retains last snapshot without leaking raw error URLs and recovers');

  mode = 'empty';
  await reload();
  assert.equal(await panel.locator('[data-quota-source="qoder"]').getAttribute('data-quota-state'), 'empty');
  assert.equal(await panel.locator('progress').count(), 0);
  checks.push('empty responses show explicit 未返回数据 state without fabricating zero');

  mode = 'normal';
  await reload();
  await panel.getByText('98.39%', { exact: true }).waitFor();
  await settled();
  hold = Promise.withResolvers();
  await refresh.click();
  await page.waitForFunction(() => document.querySelector('#proxy-panel-quota [data-quota-accounts]')?.getAttribute('aria-busy') === 'true');
  identity = 'account-b';
  await page.waitForResponse(async r => new URL(r.url()).pathname === '/api/proxy/sources'
    && (await r.json()).sources.some(s => s.id === 'copilot' && s.identityKey === identity));
  hold.resolve();
  hold = null;
  await panel.getByText('50%', { exact: true }).waitFor();
  await settled();
  assert.doesNotMatch(await panel.textContent(), /account-a|98\.39%|19,677\.6/);
  checks.push('account switch mid-refresh discards old balances and identity');

  mode = 'error-cold';
  await page.reload();
  await tab('账户额度').waitFor();
  await tab('账户额度').click();
  await panel.locator('[data-quota-source="qoder"][data-quota-state="error"]').waitFor();
  assert.match(await panel.locator('[data-quota-source="qoder"]').textContent(), /读取失败/);
  assert.doesNotMatch(await panel.textContent(), /secret\.internal\.example|upstream-stack/);
  checks.push('cold error state displays 读取失败 without raw upstream error leakage');

  await settled();
  mode = 'normal';
  view = { version: view.version + 1, hiddenSources: selectedHidden };
  const firstSelected = quotaRequests.length;
  await page.reload();
  await tab('账户额度').click();
  await panel.getByText('12.34 CNY', { exact: false }).first().waitFor();
  await settled();
  const requestedSince = start => [...new Set(quotaRequests.slice(start))].sort();
  assert.deepEqual(await accountIds(), [...selectedRows].sort());
  assert.deepEqual(requestedSince(firstSelected), [...selectedRows].sort());
  assert.match(await cn.textContent(), /剩余 0 Credits/);
  for (const { id, name } of proxySourceTabs) assert.equal(await tab(name).isVisible(), selected.includes(id), name);
  checks.push('only Qoder CN, WorkBuddy and supported custom balances appear and fetch under the saved selection');

  const trigger = page.getByRole('button', { name: '来源管理', exact: true });
  const drawer = page.getByRole('dialog', { name: '来源管理', exact: true });
  const toggle = name => drawer.getByRole('switch', { name, exact: true });
  const waitToggle = (name, checked) => toggle(name).and(drawer.locator(
    ':enabled:not([aria-busy="true"]):not([aria-disabled="true"])' + (checked ? ':checked' : ':not(:checked)')
  )).waitFor();
  const sourceIds = proxySourceTabs.map(t => t.id);
  const rows = drawer.locator('[data-source-row]');
  const assertOrder = async () => {
    const expected = [...sourceIds.filter(enabled), ...sourceIds.filter(id => !enabled(id))];
    const actual = await rows.evaluateAll(items => items.map(row => row.dataset.sourceRow));
    assert.deepEqual(actual, expected, 'enabled sources precede disabled sources in original order');
    const tabs = await page.locator('#proxy-source-tabs [role="tab"]').evaluateAll(items => items.map(t => t.dataset.segmentValue));
    assert.deepEqual(tabs.filter(id => sourceIds.includes(id)), sourceIds, 'drawer sort must not reorder provider tabs');
    return actual;
  };
  const assertBrands = async () => {
    const images = drawer.locator('img.source-brand');
    assert.equal(await images.count(), 10);
    assert.equal(await drawer.locator('.source-manager-icon').count(), 0);
    const brands = await rows.evaluateAll(items => Promise.all(items.map(async row => {
      const id = row.dataset.sourceRow;
      const img = row.querySelector('img.source-brand');
      if (!img || row.querySelectorAll('img').length !== 1) throw Error('Expected one brand image for ' + id);
      await img.decode();
      const box = img.getBoundingClientRect();
      const css = getComputedStyle(img);
      const url = new URL(img.currentSrc);
      const local = img.currentSrc.startsWith('data:image/') || url.origin === location.origin;
      return {
        id, client: img.dataset.client, text: row.textContent.trim(), local,
        decoded: img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        visible: img.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        size: [box.width, box.height],
        inset: ['Top', 'Right', 'Bottom', 'Left'].some(side =>
          parseFloat(css['padding' + side]) > 0 || parseFloat(css['border' + side + 'Width']) > 0),
      };
    })));
    const unique = await images.evaluateAll(items => new Set(items.map(img => img.currentSrc)).size);
    assert.equal(unique, 9, 'only the two Qoder regions share an icon');
    for (const brand of brands) {
      const { id, client, text, local, decoded, visible, size, inset } = brand;
      assert.equal(client, id === 'qoder-cn' ? 'qoder' : id, id);
      assert.equal(text, proxySourceTabs.find(t => t.id === id).name, 'unexpected placeholder for ' + id);
      assert.ok(local && decoded && visible && !inset, JSON.stringify(brand));
      assert.deepEqual(size, [28, 28], id);
    }
  };
  const open = async () => {
    await trigger.click();
    await drawer.waitFor();
    await waitToggle('Qoder CN', true);
    await drawer.evaluate(async el => { await Promise.all(el.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished)); });
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    assert.ok(await trigger.evaluate(el => document.activeElement === el));
  };
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(output, `quota-selected-${width}.png`), fullPage: true });
    await open();
    assert.deepEqual((await assertOrder()).slice(0, selected.length), selected);
    await assertBrands();
    assert.equal(await drawer.getByRole('switch').count(), proxySourceTabs.length);
    assert.equal(await drawer.getByRole('checkbox').count(), 0);
    assert.equal(await drawer.getByRole('button', { name: /保存|全部显示|全选|确认/ }).count(), 0);
    assert.ok(await drawer.getByRole('button', { name: '关闭', exact: true }).isVisible());
    assert.match(await drawer.innerText(), /Pi/);
    for (const { id, name } of proxySourceTabs) assert.equal(await toggle(name).isChecked(), selected.includes(id), name);
    const box = await drawer.boundingBox();
    assert.ok(box.x >= -1 && Math.abs(box.x + box.width - width) <= 1 && box.height <= height + 1, JSON.stringify(box));
    if (width >= 760) assert.ok(box.width <= Math.max(width / 2, 420), '来源管理抽屉不应遮住大半个窗口');
    assert.ok(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: path.join(output, `source-drawer-${width}.png`) });
    await close();
  }
  assert.equal(saves.length, 0);
  checks.push('ten 28 × 28 local source images decode without text placeholders at four widths');
  checks.push('Qoder CN, WorkBuddy and custom lead the drawer while provider tabs retain their original order');
  checks.push('right drawer uses accessible switches and Escape restores focus without a write at all four widths');

  await page.setViewportSize({ width: 1024, height: 768 });
  const viewResponse = method => page.waitForResponse(r => new URL(r.url()).pathname === '/api/proxy/view' && r.request().method() === method);
  const change = async (id, outcome = 'normal') => {
    const name = proxySourceTabs.find(t => t.id === id).name;
    const before = view;
    const wasEnabled = enabled(id);
    const hidden = wasEnabled ? [...before.hiddenSources, id] : before.hiddenSources.filter(s => s !== id);
    const start = saves.length;
    saveMode = outcome;
    const control = toggle(name);
    const originalOrder = await assertOrder();
    pendingSave = Promise.withResolvers();
    await control.focus();
    await Promise.all([
      page.waitForRequest(r => new URL(r.url()).pathname === '/api/proxy/view' && r.method() === 'POST'),
      page.keyboard.press('Space'),
    ]);
    assert.equal(await control.getAttribute('aria-busy'), 'true');
    assert.ok(await control.evaluate(el => el === document.activeElement));
    assert.deepEqual(await assertOrder(), originalOrder, 'pending save must not move rows');
    const responses = [viewResponse('POST')];
    if (outcome === 'conflict') responses.push(viewResponse('GET'));
    pendingSave.resolve();
    pendingSave = null;
    const [response] = await Promise.all(responses);
    saveMode = 'normal';
    assert.equal(response.status(), outcome === 'conflict' ? 409 : 200);
    await waitToggle(name, outcome === 'conflict' ? wasEnabled : !wasEnabled);
    assert.equal(saves.length, start + 1);
    assert.deepEqual({ ...saves[start], hiddenSources: [...saves[start].hiddenSources].sort() }, { version: before.version, hiddenSources: hidden.sort() });
    assert.equal(await page.getByRole('dialog').count(), 1);
    const order = await assertOrder();
    if (outcome === 'conflict') assert.deepEqual(order, originalOrder);
    else assert.notEqual(order.indexOf(id), originalOrder.indexOf(id), 'saved toggle should move immediately');
    assert.ok(await control.evaluate(el => el === document.activeElement), 'source switch lost focus after save');
    const index = order.indexOf(id);
    const forward = index < order.length - 1;
    await page.keyboard.press(forward ? 'Tab' : 'Shift+Tab');
    const next = order[index + (forward ? 1 : -1)];
    assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceSwitch), next, 'keyboard order must follow displayed rows');
  };

  await open();
  await change('workbuddy', 'conflict');
  await drawer.getByText(/其他窗口|重新读取|重试|未保存|失败|已更新|已变化|冲突/).first().waitFor();
  assert.deepEqual(view.hiddenSources, selectedHidden);
  await close();
  assert.ok(await tab('WorkBuddy').isVisible());
  assert.deepEqual(await accountIds(), [...selectedRows].sort());
  checks.push('409 rolls back the switch, reads the latest revision and keeps the existing account');

  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, options) => {
      if (decodeURIComponent(String(input)).endsWith('/sources/custom:balance/quota')) {
        options?.signal?.addEventListener('abort', () => { window.balanceAborted = true; }, { once: true });
      }
      return original(input, options);
    };
  });
  hold = { ...Promise.withResolvers(), source: 'custom:balance' };
  await Promise.all([page.waitForRequest(r => new URL(r.url()).pathname === quotaPath('custom:balance')), refresh.click()]);
  await open();
  await change('custom');
  await page.waitForFunction(() => window.balanceAborted === true);
  hold.resolve();
  hold = null;
  await close();
  await settled();
  assert.equal(await tab('自定义').isVisible(), false);
  const afterDisable = quotaRequests.length;
  await reload('qoder-cn');
  assert.deepEqual(await accountIds(), ['qoder-cn', 'workbuddy']);
  assert.deepEqual(requestedSince(afterDisable), ['qoder-cn', 'workbuddy']);
  checks.push('one keyboard activation disables the custom group, aborts its in-flight request and excludes it on refresh');

  await open();
  await change('custom', 'warning');
  await drawer.getByText(/模拟同步异常|Pi.*(?:未同步|同步失败|同步异常|未能同步)/).first().waitFor();
  await close();
  assert.ok(await tab('自定义').isVisible());
  await panel.locator('[data-quota-source="custom:balance"]').waitFor();
  await settled();
  assert.match(await panel.locator('[data-quota-source="custom:balance"]').textContent(), /12.34 CNY/);
  assert.deepEqual(await accountIds(), [...selectedRows].sort());
  assert.deepEqual([...view.hiddenSources].sort(), [...selectedHidden].sort());
  assert.equal(saves.length, 3);
  checks.push('pending saves and 409 keep row positions, successful changes reorder immediately and keyboard focus follows the switch');
  assert.deepEqual(quotaRequests.filter(id => excluded.includes(id)), []);
  assert.deepEqual(requestedSince(firstSelected), [...selectedRows].sort());
  checks.push('Pi sync warning keeps the committed source selection, preserves unknown IDs and restores only eligible custom balances');

  assert.deepEqual(errors, []);
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ checks, errors, saves, quotaRequests, scope: 'isolated browser with synthetic quota responses' }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, errors, output }));
} finally {
  pendingSave?.resolve();
  hold?.resolve();
  await browser?.close();
  await closeWorkbench(server);
  await rm(directory, { recursive: true, force: true });
}
