import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
import { copilotQuota } from '../proxy/copilot/quota.js';
import { kimiQuota } from '../proxy/kimi/quota.js';
import { normalizeQuota } from '../proxy/shared/quota.js';

const { chromium } = await import(process.env.DAYLIGHT_PLAYWRIGHT_MODULE || 'playwright');
const directory = await mkdtemp(path.join(os.tmpdir(), 'daylight-quota-ui-'));
const output = path.resolve(process.argv[2] || '.local/verification/quota/front');
await mkdir(output, { recursive: true });
const server = await createTaskWorkbench(directory);
await new Promise(r => server.listen(0, '127.0.0.1', r));

let browser;
let identity = 'account-a';
let mode = 'normal';
let hold;
const errors = [];
const checks = [];
const counts = new Map();

const builtinSources = [
  { id: 'qoder', name: 'Qoder', quotaCap: true },
  { id: 'qoder-cn', name: 'Qoder CN', quotaCap: true },
  { id: 'workbuddy', name: 'WorkBuddy', quotaCap: true },
  { id: 'unknown', name: '示例来源', quotaCap: false },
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
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));

  await page.route('**/api/proxy/**', async route => {
    const url = new URL(route.request().url());
    const key = url.pathname;
    counts.set(key, (counts.get(key) || 0) + 1);
    let body;
    if (key === '/api/proxy/status') {
      body = {
        state: 'stopped',
        activeRequests: 0,
        sources: Object.fromEntries([...builtinSources.map(s => [s.id, { connected: true }]), [customSource.id, { connected: true }]]),
      };
    } else if (key === '/api/proxy/sources') {
      body = {
        sources: [
          ...builtinSources.map(s => ({
            id: s.id,
            name: s.name,
            configured: true,
            connected: true,
            identityKey: identity,
            revision: identity,
            account: { login: `${identity}@example.test` },
            authentication: { operations: ['refresh'] },
            capabilities: { quota: s.quotaCap },
          })),
          {...customSource, id:'custom:balance', name:'DeepSeek', capabilities:{quota:true}},
          customSource,
        ],
      };
    } else if (key.endsWith('/view')) body = { version: 0, hiddenSources: [] };
    else if (key.endsWith('/key')) body = { apiKey: 'synthetic-key' };
    else if (key.endsWith('/model-metadata')) body = { models: [], meta: {} };
    else if (key.endsWith('/routes')) body = { routes: [] };
    else if (key.endsWith('/models')) body = { models: [] };
    else if (key.endsWith('/media-models')) body = { models: [] };
    else if (key.endsWith('/custom/sources')) body = { sources: [] };
    else if (key.endsWith('/speeds')) body = { sources: {} };
    else if (key.endsWith('/requests')) body = { records: [] };
    else if (key.endsWith('/quota')) {
      const sourceId = decodeURIComponent(key.split('/')[4]);
      const requestIdentity = identity;
      const requestMode = mode;
      if (hold) await hold.promise;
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
  const reload = async () => {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/proxy/sources/copilot/quota');
    await refresh.click();
    await response;
    await settled();
  };

  await page.goto(`http://127.0.0.1:${server.address().port}/#proxy`);
  await tab('账户额度').waitFor();
  await tab('Qoder').click();
  assert.equal([...counts.keys()].filter(k => k.endsWith('/quota')).length, 0);
  checks.push('provider tabs do not fetch quota');

  hold = Promise.withResolvers();
  await tab('账户额度').click();
  await panel.getByText('正在向来源查询额度…', { exact: true }).first().waitFor();
  hold.resolve();
  hold = null;
  await panel.getByText('98.39%', { exact: true }).waitFor();
  await settled();

  assert.equal(counts.has('/api/proxy/sources/unknown/quota'), false);
  assert.equal(counts.has('/api/proxy/sources/custom%3Ademo-api/quota'), false);
  assert.equal(counts.has('/api/proxy/sources/custom:demo-api/quota'), false);
  assert.equal(await panel.locator('[data-quota-source="unknown"]').getAttribute('data-quota-state'), 'unsupported');
  const cn = panel.locator('[data-quota-source="qoder-cn"]');
  assert.match(await cn.textContent(), /剩余 0 Credits/);
  assert.doesNotMatch(await cn.textContent(), /已用尽|0 \/ 0/);
  assert.match(await cn.textContent(), /加购额度.*75%/);
  assert.equal(await cn.locator('progress').count(), 1);
  assert.match(await panel.locator('[data-quota-source="workbuddy"]').textContent(), /124.5 \/ 300 Credits/);
  assert.match(await panel.locator('[data-quota-source="custom:balance"]').textContent(), /12.34 CNY/);
  assert.equal(await panel.locator('[data-quota-custom-source="custom:demo-api"]').count(), 1);
  assert.match(await panel.locator('[data-quota-custom]').textContent(), /无统一额度接口/);

  assert.equal(await panel.locator('[data-quota-source="codex"]').getAttribute('data-quota-state'), 'empty');
  assert.match(await panel.locator('[data-quota-source="codex"]').textContent(), /未返回数据/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /0%/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /已用尽/);
  assert.match(await panel.locator('[data-quota-source="grok"]').textContent(), /剩余 0 \/ 100 Credits/);
  assert.match(await panel.locator('[data-quota-source="agy"]').textContent(), /85%/);
  assert.doesNotMatch(await panel.locator('[data-quota-source="agy"]').textContent(), /Credits|Tokens|次/);
  assert.match(await panel.locator('[data-quota-source="copilot"]').textContent(), /19,677.6 \/ 20,000 Credits/);
  assert.match(await panel.locator('[data-quota-source="qoder"]').textContent(), /6,239 \/ 26,000 Credits/);
  checks.push('all configured/connected sources visible with distinct unsupported, custom, empty, real-zero, percent-only, and absolute states');

  const meterColor = await panel.locator('[data-quota-source="qoder"] progress').evaluate(el => getComputedStyle(el).accentColor);
  assert.equal(meterColor, 'rgb(167, 80, 50)', 'default quota meter uses clay accent');
  checks.push('quota progress meters align with clay terracotta theme');

  for (const [width, height] of [[1920, 1080], [1024, 768], [760, 600], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(80);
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
  await panel.screenshot({ path: path.join(output, 'quota-error-1024.png'), fullPage: true });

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
  await page.waitForTimeout(3300);
  hold.resolve();
  hold = null;
  await panel.getByText('50%', { exact: true }).waitFor();
  await settled();
  assert.doesNotMatch(await panel.textContent(), /account-a|98\.39%|19,677\.6/);
  checks.push('account switch mid-refresh discards old balances and identity');

  mode = 'error-cold';
  await page.route('**/api/proxy/sources/qoder/quota', async route => {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'https://secret.internal.example/cold-fail' }) });
  });
  await page.reload();
  await tab('账户额度').waitFor();
  await tab('账户额度').click();
  await panel.locator('[data-quota-source="qoder"][data-quota-state="error"]').waitFor();
  assert.doesNotMatch(await panel.textContent(), /secret\.internal\.example|cold-fail/);
  checks.push('cold error state displays 读取失败 without raw upstream error leakage');

  assert.deepEqual(errors, []);
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ checks, errors, scope: 'isolated browser with synthetic quota responses' }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, errors, output }));
} finally {
  hold?.resolve();
  await browser?.close();
  await closeWorkbench(server);
  await rm(directory, { recursive: true, force: true });
}
