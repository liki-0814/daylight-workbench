import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTaskWorkbench, closeWorkbench } from '../fixtures/workbench.mjs';

const { chromium } = await import(process.env.DAYLIGHT_PLAYWRIGHT_MODULE || 'playwright');
const dir = await mkdtemp(path.join(os.tmpdir(), 'daylight-scroll-'));
const state = {
  root: dir, version: 1, diagnostics: [], servers: [],
  clients: [{ id: 'pi', name: 'Pi', selected: true }],
  skills: Array.from({ length: 40 }, (_, i) => ({
    id: 'skill-' + i, name: 'Skill ' + i, valid: true, description: 'Fixture',
    bindings: [{ clientId: 'pi', state: 'not_connected' }],
  })),
};
let server, browser;
try {
  server = await createTaskWorkbench(dir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.DAYLIGHT_CHROME_EXECUTABLE });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(origin + '/api/extensions/**', route => {
    const request = route.request(), endpoint = new URL(request.url()).pathname.split('/').pop();
    if (['state', 'refresh'].includes(endpoint)) return route.fulfill({ json: state });
    if (endpoint === 'skill-20') {
      const file = new URL(request.url()).searchParams.get('file') || 'SKILL.md';
      return route.fulfill({ json: {
        ...state.skills[20], kind: 'skill', dependencies: [], file, files: [{ path: 'SKILL.md' }, { path: 'notes.md' }],
        content: (file + '\n').repeat(100),
      } });
    }
    if (endpoint === 'prepare') return route.fulfill({ json: { conflicts: [], normalizedAction: request.postDataJSON().action, expectedVersion: state.version, planId: 'fixture' } });
    if (endpoint === 'actions') {
      const { id, type } = request.postDataJSON().action;
      state.skills.find(skill => skill.id === id).bindings[0].state = type === 'binding.connect' ? 'managed' : 'not_connected';
      return route.fulfill({ json: { version: ++state.version, changedIds: [id] } });
    }
    return route.abort();
  });
  await page.goto(origin + '/#extensions');
  const selector = '.extension-list [data-skill="skill-20"][data-client="pi"]';
  const control = page.locator(selector);
  await control.waitFor();
  const position = () => control.evaluate(el => [scrollY, el.getBoundingClientRect().top]);
  for (const [width, height] of [[1920, 1080], [1024, 768], [760, 600], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await control.evaluate(el => scrollBy(0, el.getBoundingClientRect().bottom - innerHeight + 8));
    const before = await position();
    assert(before[0] > 0 && before[1] > height * 0.85);
    for (const checked of [true, false]) {
      if (checked) await control.click();
      else await page.keyboard.press('Space');
      await page.waitForFunction(({ selector, checked }) => {
        const input = document.querySelector(selector);
        return input.checked === checked && !input.disabled && input === document.activeElement;
      }, { selector, checked });
      assert.deepEqual(await position(), before);
    }
    console.log(width + 'x' + height, 'link/unlink stable', before);
  }
  const row = page.locator('[data-extension-id="skill-20"]');
  await row.evaluate(el => scrollBy(0, el.getBoundingClientRect().bottom - innerHeight + 20));
  const listPosition = await position();
  await row.click();
  const content = page.locator('.extension-source-content');
  await content.evaluate(el => { el.scrollTop = 80; });
  const detailControl = page.locator('.extension-detail [data-binding-toggle]');
  await detailControl.click();
  await page.waitForFunction(() => document.activeElement.matches('.extension-detail [data-binding-toggle]:checked:enabled'));
  assert.equal(await content.evaluate(el => el.scrollTop), 80);
  const trigger = page.locator('#extension-file-select .select-trigger');
  await trigger.click();
  await page.getByRole('option', { name: 'notes.md' }).click();
  await content.filter({ hasText: 'notes.md' }).waitFor();
  assert.equal(await content.evaluate(el => el.scrollTop), 0);
  assert(await trigger.evaluate(el => el === document.activeElement));
  await page.locator('[data-close-detail]').click();
  assert.deepEqual(await position(), listPosition);
  assert(await row.evaluate(el => el === document.activeElement));
  console.log('mobile detail preserves same-file scroll, switches files and returns to original row');
  const gate = Promise.withResolvers();
  await page.route('**/api/extensions/prepare', async route => {
    await gate.promise;
    await route.fulfill({ status: 409, json: { error: 'Fixture conflict' } });
  }, { times: 1 });
  await control.click();
  await page.locator(selector + ':disabled').waitFor();
  const search = page.locator('.extension-search input');
  await search.focus();
  gate.resolve();
  await page.locator('.extension-error').filter({ hasText: 'Fixture conflict' }).waitFor();
  assert(await control.isEnabled());
  assert(await search.evaluate(el => el === document.activeElement));
  console.log('failed link re-enabled without reclaiming search focus');

  const sources = ['qoder', 'qwenwork', 'agy', 'grok', 'codex', 'kimi', 'copilot', 'qoder-cn', 'workbuddy', 'custom'];
  await page.route('**/api/proxy/sources**', route => route.fulfill({ json: { sources: [] } }));
  await page.route('**/api/cli/pi/state**', route => route.fulfill({ json: {
    pi: { installed: false }, service: { state: 'stopped' }, automatic: { enabled: false }, obsolete: [], api: 'openai-responses',
    models: sources.map(source => ({ source, sourceName: source, id: source, name: source, configuration: {}, state: 'new' })),
  } }));
  await page.setViewportSize({ width: 1440, height: 360 });
  await page.goto(origin + '/#cli');
  await page.locator('[data-model-config]').first().waitFor();
  const buttons = page.locator('#cli-source-filter button');
  await buttons.first().evaluate(el => scrollBy(0, el.getBoundingClientRect().top - 180));
  const scrollY = () => page.evaluate(() => window.scrollY);
  const beforeClick = await scrollY();
  await buttons.nth(4).click();
  assert.equal(await scrollY(), beforeClick);
  const bottom = await buttons.last().evaluate(el => el.getBoundingClientRect().bottom);
  assert(bottom > 360);
  await page.keyboard.press('End');
  assert(await buttons.last().evaluate(el => document.activeElement === el && el.getBoundingClientRect().bottom <= innerHeight));
  assert.equal(await scrollY(), beforeClick + Math.ceil(bottom - 360));
  const beforeHome = await scrollY(), top = await buttons.first().evaluate(el => el.getBoundingClientRect().top);
  assert(top < 0);
  await page.keyboard.press('Home');
  assert(await buttons.first().evaluate(el => document.activeElement === el && el.getBoundingClientRect().top >= 0));
  assert.equal(await scrollY(), beforeHome + Math.floor(top));
  const beforeArrow = await scrollY();
  await page.keyboard.press('ArrowDown');
  assert(await buttons.nth(1).evaluate(el => document.activeElement === el));
  assert.equal(await scrollY(), beforeArrow);
  console.log('CLI click stable, End/Home reveal only the clipped distance, visible ArrowDown stable');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await closeWorkbench(server);
  await rm(dir, { recursive: true, force: true });
}
