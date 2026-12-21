import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { restoreScrollY, revealWithin } from '../public/components/focus.js';

test('repaint restores a displaced viewport once, without changing horizontal scroll', t => {
  const calls = [];
  globalThis.window = { scrollY: 340, scrollTo: options => calls.push(options) };
  t.after(() => { delete globalThis.window; });
  restoreScrollY(340);
  assert.deepEqual(calls, []);
  window.scrollY = 150;
  restoreScrollY(340);
  assert.deepEqual(calls, [{ top: 340, behavior: 'instant' }]);
});

test('drawer focus moves to the nearest visible edge without scrolling an already visible row', () => {
  const drawer = { scrollTop: 140, clientHeight: 120, scrollHeight: 600, clientTop: 1, getBoundingClientRect: () => ({ top: 19 }) };
  const row = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom }) });
  revealWithin(drawer, row(20, 140));
  assert.equal(drawer.scrollTop, 140);
  revealWithin(drawer, row(0, 44));
  assert.equal(drawer.scrollTop, 120);
  revealWithin(drawer, row(120, 170));
  assert.equal(drawer.scrollTop, 150);
});

test('focus restoration in switches, filters and account pages must not scroll ancestors', async () => {
  for (const file of ['extensions/page', 'proxy/source-navigation', 'proxy/source-page', 'proxy/statistics-page', 'cli-config',
    'components/segmented-control', 'components/sidebar', 'components/bar-chart', 'components/task-notes']) {
    const source = await readFile(new URL(`../public/${file}.js`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\.scrollIntoView\s*\(/, file);
    assert.doesNotMatch(source, /\.focus\s*\((?!\s*\{\s*preventScroll\s*:\s*true\b)/, file);
  }
});
