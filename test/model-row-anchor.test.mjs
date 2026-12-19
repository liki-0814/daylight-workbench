import test from 'node:test';
import assert from 'node:assert/strict';
import { repaintKeepingControl, modelHeading, updateModelHeading } from '../public/components/model-row.js';

function stage({ overflowY = 'visible', scrollable = false } = {}) {
  const scroller = { parentElement: null, scrollTop: 0, scrollHeight: scrollable ? 2000 : 100, clientHeight: 500, style: { overflowY } };
  const root = { scrollTop: 0 };
  const list = { parentElement: scroller };
  let focused = null;
  const control = (top) => ({ parentElement: list, top, getBoundingClientRect() { return { top: this.top }; }, focus(options) { focused = { control: this, options }; } });
  globalThis.document = { activeElement: null, scrollingElement: root, documentElement: root };
  globalThis.getComputedStyle = node => ({ overflowY: node.style?.overflowY || 'visible' });
  return { scroller, root, list, control, focused: () => focused };
}

test('repaintKeepingControl compensates the scroll position when the toggled row moves', () => {
  const s = stage({ overflowY: 'auto', scrollable: true });
  const before = s.control(300), after = s.control(900);
  s.list.querySelector = () => current;
  let current = before;
  document.activeElement = before;
  repaintKeepingControl(s.list, '[data-x]', () => { current = after; });
  assert.equal(s.scroller.scrollTop, 600);
  assert.equal(s.root.scrollTop, 0);
  assert.equal(s.focused().control, after);
  assert.deepEqual(s.focused().options, { preventScroll: true });
});

test('repaintKeepingControl scrolls the document when no ancestor scrolls and restores focus on request', () => {
  const s = stage();
  const before = s.control(500), after = s.control(120);
  let current = before;
  s.list.querySelector = () => current;
  repaintKeepingControl(s.list, '[data-x]', () => { current = after; }, { focus: true });
  assert.equal(s.root.scrollTop, -380);
  assert.equal(s.focused().control, after);
});

test('repaintKeepingControl does not steal focus or scroll when nothing moved', () => {
  const s = stage();
  const before = s.control(200), after = s.control(200);
  let current = before;
  s.list.querySelector = () => current;
  repaintKeepingControl(s.list, '[data-x]', () => { current = after; });
  assert.equal(s.root.scrollTop, 0);
  assert.equal(s.focused(), null);
});

test('repaintKeepingControl still repaints when the control is missing', () => {
  const s = stage();
  let painted = 0;
  s.list.querySelector = () => null;
  repaintKeepingControl(s.list, '[data-x]', () => { painted++; });
  assert.equal(painted, 1);
});

test('a model toggle continues from its displayed frame after replacement and respects reduced motion', t => {
  const s = stage();
  const frame = 'matrix(1, 0, 0, 1, 7, 0)';
  const getStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ transform: frame, opacity: '0.4' });
  t.after(() => { globalThis.getComputedStyle = getStyle; delete globalThis.matchMedia; });

  const makeToggle = checked => {
    const thumb = { style: {} };
    const heading = { querySelector: selector => selector === '.ui-switch-thumb' ? thumb : { style: {} } };
    const control = s.control(180);
    control.checked = checked;
    control.closest = selector => selector === '.proxy-model-heading' ? heading : control;
    control.getBoundingClientRect = () => {
      control.firstTransform ??= thumb.style.transform || 'none';
      return { top: 180 };
    };
    return { control, thumb };
  };
  let current = makeToggle(true);
  s.list.querySelector = () => current.control;
  for (const reduced of [false, true]) {
    globalThis.matchMedia = query => ({ matches: query.includes('no-preference') && !reduced });
    document.activeElement = current.control;
    const next = !current.control.checked;
    repaintKeepingControl(s.list, '[data-selected]', () => { current = makeToggle(next); });
    assert.equal(current.control.firstTransform, reduced ? 'none' : frame);
    assert.ok(!current.thumb.style.transform && !current.thumb.style.transition, 'CSS owns the final frame');
    assert.equal(current.control.checked, next);
    assert.equal(s.focused().control, current.control);
  }
});

test('repaintKeepingControl preserves frames for sibling rows keyed by data-model-key', t => {
  const s = stage();
  const getStyle = globalThis.getComputedStyle;
  const frames = new Map([['a', 'matrix(1, 0, 0, 1, 6, 0)'], ['b', 'matrix(1, 0, 0, 1, 11, 0)']]);
  globalThis.matchMedia = query => ({ matches: query.includes('no-preference') });
  globalThis.getComputedStyle = node => ({ transform: frames.get(node.key) || 'none', opacity: '0.5' });
  t.after(() => { globalThis.getComputedStyle = getStyle; delete globalThis.matchMedia; });

  let snapshot = null;
  const makeHeading = key => {
    const thumb = { key, style: {}, getBoundingClientRect() { snapshot = rows.map(r => r.thumb.style.transform || 'none'); return { top: 0 }; } };
    const fill = { key, style: {} };
    const pending = { key, style: {} };
    return { dataset: { modelKey: key }, querySelector: sel => sel === '.ui-switch-thumb' ? thumb : sel === '.ui-switch-fill' ? fill : pending, thumb };
  };
  let rows = [makeHeading('a'), makeHeading('b')];
  s.list.querySelector = () => null;
  s.list.querySelectorAll = () => rows;
  repaintKeepingControl(s.list, null, () => { rows = [makeHeading('a'), makeHeading('b')]; });
  assert.deepEqual(snapshot, ['matrix(1, 0, 0, 1, 6, 0)', 'matrix(1, 0, 0, 1, 11, 0)']);
  assert.ok(!rows[0].thumb.style.transition && !rows[0].thumb.style.transform);
  assert.ok(!rows[1].thumb.style.transition && !rows[1].thumb.style.transform);
});

test('updateModelHeading toggles pending state and undo note in place without rebuilding markup', () => {
  const html = modelHeading({ id: 'custom-a', upstreamId: 'custom-a', enabled: true }, {'data-selected': true}, { pending: false, selected: true, rowKey: 'custom-a' });
  assert.match(html, /data-model-key="custom-a"/);
  const classes = new Set();
  const note = { innerHTML: '' };
  const heading = { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } }, querySelector: sel => sel === '.proxy-pending' ? note : null };
  updateModelHeading(heading, { id: 'custom-a' }, { pending: true, selected: false });
  assert.equal(classes.has('is-pending'), true);
  assert.match(note.innerHTML, /已停用.*class="proxy-undo".*撤销停用 custom-a/);
  updateModelHeading(heading, { id: 'custom-a' }, { pending: false, selected: true });
  assert.equal(classes.has('is-pending'), false);
  assert.equal(note.innerHTML, '');
});
