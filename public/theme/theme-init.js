try {
  const mode = localStorage.getItem('daylight-theme');
  document.documentElement.dataset.theme = mode === 'light' || mode === 'dark' ? mode : 'system';
} catch {
  document.documentElement.dataset.theme = 'system';
}
