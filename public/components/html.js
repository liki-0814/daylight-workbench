export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
export const attributes = values => Object.entries(values).filter(([, value]) => value !== false && value != null)
  .map(([name, value]) => value === true ? name : `${name}="${esc(value)}"`).join(' ');
