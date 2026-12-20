import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';
const { chromium } = await import(process.env.DAYLIGHT_PLAYWRIGHT_MODULE || 'playwright');
const dir = await mkdtemp(path.join(os.tmpdir(), 'daylight-quick-browser-'));
const output = path.resolve(process.argv[2] || '.local/verification/quick'); await mkdir(output, { recursive: true });
const server = await createTaskWorkbench(dir); await new Promise(r => server.listen(0, '127.0.0.1', r));
let browser, count = 0, polls = 0, cancels = 0, state = 'done', gate;
const checks = [], errors = [];
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 720, height: 650 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/ai/quick**', async route => {
    assert(route.request().headers()['x-workbench-token'], 'quick requests must authenticate to the workbench');
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/cancel')) { cancels++; return route.fulfill({ json: { ok: true } }); }
    if (route.request().method() === 'POST') {
      count++; polls = 0;
      if (gate) await gate.promise;
      return route.fulfill({ json: { id: 'fixture-' + count, backend: 'pi', model: 'fixture/DeepSeek-Flash' } });
    }
    polls++;
    return route.fulfill({ json: { status: state, text: state === 'error' ? '' : polls === 1 ? '正在写答案' : '## 临时回答\n\n只回答这一轮。\n\n```js\nconst answer = 42;\n```\n\n[参考](https://example.com)', error: state === 'error' ? '模拟模型不可用' : '' } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/quick.html`);
  const input = page.getByRole('textbox'), ai = page.getByRole('radio', { name: 'AI 问答' }), google = page.getByRole('radio', { name: 'Google' });
  await ai.waitFor(); assert.equal(await ai.getAttribute('aria-checked'), 'true');
  await input.press('ArrowRight'); assert.equal(await google.getAttribute('aria-checked'), 'true');
  assert(await input.evaluate(element => element === document.activeElement));
  await input.press('ArrowLeft'); assert.equal(await ai.getAttribute('aria-checked'), 'true');
  assert(await input.evaluate(element => element === document.activeElement));
  await input.fill('abc'); await input.press('Home'); await input.press('ArrowRight');
  assert.equal(await input.evaluate(element => element.selectionStart), 1);
  assert.equal(await input.inputValue(), 'abc'); assert.equal(await ai.getAttribute('aria-checked'), 'true');
  await input.fill(' '); await input.press('ArrowRight'); assert.equal(await input.inputValue(), ' ');
  assert.equal(await ai.getAttribute('aria-checked'), 'true');
  await input.fill('');
  for (const key of ['Shift+ArrowRight', 'Alt+ArrowRight', 'Control+ArrowRight', 'Meta+ArrowRight']) {
    await input.press(key); assert.equal(await ai.getAttribute('aria-checked'), 'true');
  }
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await input.dispatchEvent('keydown', { key: 'ArrowRight', bubbles: true, ...extra });
    assert.equal(await ai.getAttribute('aria-checked'), 'true');
  }
  checks.push('empty input switches modes with arrows and retains focus; text, modifiers, IME and held keys are preserved');
  state = 'running'; await input.fill('解释一下 42'); await input.press('Enter');
  await page.getByRole('status').getByText('正在回答…').waitFor();
  assert.equal(await input.getAttribute('readonly'), '');
  await input.press('Enter'); assert.equal(count, 1);
  state = 'done'; await page.getByText('回答完成', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '临时回答' }).waitFor();
  await page.getByRole('button', { name: '复制回答' }).click();
  assert((await page.evaluate(() => navigator.clipboard.readText())).includes('const answer = 42;'));
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  checks.push('single turn streams formatted answer, copies text, and writes no browser storage');
  await page.screenshot({ path: path.join(output, 'answer-wide.png') });
  await page.keyboard.press('Escape'); assert.equal(await input.inputValue(), '解释一下 42');
  assert((await page.locator('#quick-answer').textContent()).includes('只回答这一轮'));
  await page.evaluate(() => window.quickReset());
  assert.equal(await input.inputValue(), '解释一下 42');
  await page.getByRole('button', { name: '新问题' }).click();
  assert.equal(await input.inputValue(), ''); assert.equal(await page.locator('#quick-answer').textContent(), '');
  await input.fill('new question'); await input.press('Enter'); await page.getByText('回答完成', { exact: true }).waitFor();
  assert.equal(count, 2); checks.push('dismiss and reopen keep the answer; a new question starts explicitly');
  await page.getByRole('button', { name: '新问题' }).click();
  state = 'running'; await input.fill('cancel me'); await input.press('Enter');
  await page.getByRole('status').getByText('正在回答…').waitFor();
  await page.evaluate(() => window.quickDismiss());
  await page.waitForTimeout(400); assert.equal(cancels, 0); assert.equal(await input.inputValue(), 'cancel me');
  assert(!(await page.locator('#quick-result').isHidden()));
  checks.push('hiding the panel keeps an in-progress answer');
  await page.getByRole('button', { name: '新问题' }).click();
  state = 'done';
  gate = Promise.withResolvers(); await input.fill('slow start'); await input.press('Enter'); await page.getByText('正在连接 AI…', { exact: true }).waitFor();
  await page.evaluate(() => window.quickDismiss()); gate.resolve(); gate = null;
  await page.getByText('回答完成', { exact: true }).waitFor(); assert.equal(cancels, 1);
  checks.push('a late answer still arrives after the panel is hidden');
  await page.getByRole('button', { name: '新问题' }).click();
  state = 'error'; await input.fill('failure'); await input.press('Enter'); await page.getByText('模拟模型不可用').waitFor();
  await page.evaluate(() => window.quickReset()); await page.getByText('模拟模型不可用').waitFor();
  await page.getByRole('button', { name: '新问题' }).click(); state = 'done';
  checks.push('provider failure stays until a new question');
  await google.focus(); await page.keyboard.press('ArrowLeft'); assert.equal(await ai.getAttribute('aria-checked'), 'true');
  await ai.focus(); await page.keyboard.press('ArrowRight'); assert.equal(await google.getAttribute('aria-checked'), 'true');
  await page.evaluate(() => { window.open = url => { window.openedURL = url; }; });
  await input.fill('Google 搜索'); await input.press('Enter');
  assert.equal(new URL(await page.evaluate(() => window.openedURL)).searchParams.get('q'), 'Google 搜索');
  await input.fill('example.com'); await input.press('Enter'); assert.equal(await page.evaluate(() => window.openedURL), 'https://example.com');
  checks.push('shared mode control supports arrow keys; Google searches and URL opening remain available');
  for (const width of [720, 390]) {
    await page.setViewportSize({ width, height: 650 });
    await page.screenshot({ path: path.join(output, `search-${width}.png`) });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await ai.click(); await input.fill('narrow answer'); await input.press('Enter'); await page.getByText('回答完成', { exact: true }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, `answer-${width}.png`) }); await google.click();
  }
  checks.push('search and answer modes fit wide and narrow windows without horizontal overflow');
  const old = { id: 'daylight/deepseek-flash', name: 'DeepSeek Flash · daylight', efforts: ['high'] };
  const active = { id: 'daylight/deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · daylight', efforts: ['off'] };
  const saves = [];
  let catalog = null;
  await page.route('**/api/app/update**', route => route.fulfill({ json: { status: 'none', latest: null } }));
  await page.route('**/api/ai/settings', route => {
    if (route.request().method() === 'POST') saves.push(route.request().postDataJSON());
    return route.fulfill({ json: { settings: { backend: 'pi', pi: { model: old.id, effort: 'high', path: '' } } } });
  });
  await page.route('**/api/ai/discover', route => route.fulfill(catalog
    ? { json: { path: '/mock/pi', models: catalog } }
    : { status: 502, json: { error: '模拟目录读取失败' } }));
  await page.goto(`http://127.0.0.1:${server.address().port}/#settings`);
  const form = page.locator('.ai-settings form');
  const model = form.getByRole('combobox', { name: '默认模型' });
  const refresh = form.locator('[data-detect]');
  const invalid = form.getByText(/已失效/).first();
  await form.getByText('模拟目录读取失败', { exact: false }).first().waitFor();
  assert.equal(await invalid.isVisible(), false);
  catalog = [active];
  await refresh.click();
  await invalid.waitFor();
  assert.match(await model.innerText(), /请选择/);
  assert(await form.locator('[type=submit]').isDisabled());
  await form.evaluate(node => node.requestSubmit());
  assert.equal(saves.length, 0);
  checks.push('a failed lookup is retryable and only a successful lookup can mark the previous selection unavailable');
  for (const [width, height] of [[390, 844], [760, 600], [1024, 768], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await form.scrollIntoViewIfNeeded();
    await form.screenshot({ path: path.join(output, `model-warning-${width}.png`) });
    await model.click();
    assert.deepEqual(await form.getByRole('option').allTextContents(), ['请选择模型', active.name]);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, `model-options-${width}.png`) });
    await model.press('Escape');
  }
  checks.push('stale IDs are excluded at four viewport sizes and submitting the empty selection cannot overwrite settings');
  await model.click();
  await form.getByRole('option', { name: active.name }).click();
  assert.equal(await invalid.isVisible(), false);
  assert.equal(saves.length, 0);
  await page.reload();
  await invalid.waitFor();
  catalog = [active, old];
  await refresh.click();
  await model.getByText(old.name).waitFor();
  assert.equal(await invalid.isVisible(), false);
  assert.deepEqual(saves, []);
  await model.click();
  await form.getByRole('option', { name: active.name }).click();
  assert.equal(await invalid.isVisible(), false);
  assert.equal(saves.length, 0);
  await form.locator('[name=path]').fill('/changed/pi');
  assert(await model.isDisabled());
  assert(await form.locator('[type=submit]').isDisabled());
  assert.equal(await invalid.isVisible(), false);
  await refresh.click();
  await model.getByText(active.name).waitFor();
  await form.locator('[type=submit]').click();
  await form.getByText(/已保存/).first().waitFor();
  assert.deepEqual(saves, [{ backend: 'pi', pi: { path: '/changed/pi', model: active.id, effort: '' } }]);
  checks.push('restored model is recognized without a write and explicit selection and save send only the new ID with reset effort');
  assert.deepEqual(errors, []);
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ checks, errors }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, errors, output }));
} finally { gate?.resolve(); await browser?.close(); await closeWorkbench(server); await rm(dir, { recursive: true, force: true }); }
