import { attributes, esc as escape } from './html.js';

const switchTrackMarkup = '<span class="ui-switch-track" aria-hidden="true"><span class="ui-switch-fill"></span><span class="ui-switch-thumb"></span></span>';

function switchClasses({ className = '', compact = false, large = false, button = false } = {}) {
  return ['ui-switch', button ? 'ui-switch-button' : '', compact ? 'ui-switch-compact' : '', large ? 'ui-switch-large' : '', className].filter(Boolean).join(' ');
}

export function toggleSwitch({
  label = '',
  labelHtml,
  checked = false,
  disabled = false,
  busy = false,
  title = '',
  ariaLabel,
  className = '',
  compact = false,
  large = false,
  labelPosition = 'end',
  inputAttrs = {},
} = {}) {
  const text = labelHtml ?? (label ? `<span>${escape(label)}</span>` : '');
  const control = `<span class="ui-switch-control"><input ${attributes({
    type: 'checkbox',
    role: 'switch',
    checked: Boolean(checked),
    disabled: Boolean(disabled),
    'aria-busy': busy ? 'true' : undefined,
    'aria-label': ariaLabel,
    ...inputAttrs,
  })}>${switchTrackMarkup}</span>`;
  return `<label ${attributes({ title: title || undefined })} class="${escape(switchClasses({ className, compact, large }))}">${labelPosition === 'start' ? text : ''}${control}${labelPosition === 'end' ? text : ''}</label>`;
}

export function buttonSwitch({
  id,
  label = '',
  checked = false,
  disabled = false,
  busy = false,
  ariaLabel = label,
  title = '',
  className = '',
  compact = false,
  large = false,
  labelPosition = 'end',
  attrs = {},
} = {}) {
  const text = label ? `<span>${escape(label)}</span>` : '';
  return `<button ${attributes({
    id,
    type: 'button',
    role: 'switch',
    'aria-checked': String(Boolean(checked)),
    'aria-busy': String(Boolean(busy)),
    'aria-label': ariaLabel || undefined,
    title: title || undefined,
    disabled: Boolean(disabled),
    ...attrs,
  })} class="${escape(switchClasses({ className, compact, large, button: true }))}">${labelPosition === 'start' ? text : ''}${switchTrackMarkup}${labelPosition === 'end' ? text : ''}</button>`;
}
