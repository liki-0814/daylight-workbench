export const themeStorageKey = 'daylight-theme';
export const themeOptions = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const darkQuery = () => typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
const normalize = value => value === 'light' || value === 'dark' ? value : 'system';

export function readTheme() {
  try { return normalize(localStorage.getItem(themeStorageKey)); }
  catch { return 'system'; }
}

export function resolveTheme(mode = readTheme()) {
  const normalized = normalize(mode);
  if (normalized !== 'system') return normalized;
  return darkQuery()?.matches ? 'dark' : 'light';
}

export function applyTheme(mode = readTheme()) {
  const normalized = normalize(mode);
  const resolved = resolveTheme(normalized);
  document.documentElement.dataset.theme = normalized;
  document.documentElement.style.colorScheme = resolved;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute('content', resolved === 'dark' ? '#141311' : '#F1F0EA');
  globalThis.webkit?.messageHandlers?.quick?.postMessage({ type: 'theme', value: normalized });
  return normalized;
}

export function setTheme(mode) {
  const normalized = normalize(mode);
  try { localStorage.setItem(themeStorageKey, normalized); } catch {}
  return applyTheme(normalized);
}

export function watchTheme(onChange) {
  const sync = () => {
    const mode = applyTheme(readTheme());
    onChange?.(mode);
  };
  const onStorage = event => { if (event.key === null || event.key === themeStorageKey) sync(); };
  window.addEventListener('storage', onStorage);
  const query = darkQuery();
  query?.addEventListener?.('change', sync);
  return () => {
    window.removeEventListener('storage', onStorage);
    query?.removeEventListener?.('change', sync);
  };
}
