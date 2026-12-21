if (typeof document !== 'undefined') {
  const root = document.documentElement;
  root.dataset.inputMode = 'pointer';
  document.addEventListener('pointerdown', () => { root.dataset.inputMode = 'pointer'; }, true);
  document.addEventListener('keydown', event => {
    if (['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '].includes(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) root.dataset.inputMode = 'keyboard';
  }, true);
}

export function revealWithin(container, target, axis = 'y') {
  const horizontal = axis === 'x';
  const size = horizontal ? container.clientWidth : container.clientHeight;
  if (!size || (horizontal ? container.scrollWidth : container.scrollHeight) <= size) return;
  const box = container.getBoundingClientRect(), item = target.getBoundingClientRect();
  const start = horizontal ? box.left + container.clientLeft : box.top + container.clientTop;
  const before = (horizontal ? item.left : item.top) - start;
  const after = (horizontal ? item.right : item.bottom) - start - size;
  const delta = before < 0 && after < 0 ? Math.max(before, after)
    : before > 0 && after > 0 ? Math.min(before, after) : 0;
  if (!delta) return;
  if (horizontal) container.scrollLeft += delta;
  else container.scrollTop += delta;
}

export function restoreScrollY(top) {
  if (window.scrollY !== top) window.scrollTo({ top, behavior: 'instant' });
}
