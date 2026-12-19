import { icon } from './icons.js';
import { attributes, esc as escape } from './html.js';
import { actionButton } from './button.js';

export function refreshButton({ id, label = '刷新', loadingLabel = '刷新中…', ariaLabel = label, attrs = {} } = {}) {
  return actionButton({variant:'secondary',className:'ui-refresh-button',symbol:'refresh',attrs:{id,'aria-label':ariaLabel,'aria-busy':'false',...attrs},content:`<span class="ui-refresh-label"><span data-refresh-idle>${escape(label)}</span><span data-refresh-busy aria-hidden="true">${escape(loadingLabel)}</span></span>`});
}

export function setRefreshState(button, { loading = false, disabled = false } = {}) {
  button.disabled = loading || disabled;
  button.setAttribute('aria-busy', String(loading));
  button.querySelector('[data-refresh-idle]').setAttribute('aria-hidden', String(loading));
  button.querySelector('[data-refresh-busy]').setAttribute('aria-hidden', String(!loading));
}

export function sectionHeading({ title, description, actions = '', level = 2, titleAddon = '', className = '' }) {
  return `<div class="ui-section-heading ${escape(className)}"><div><h${level}>${escape(title)}${titleAddon}</h${level}>${description ? `<p class="ui-section-description">${escape(description)}</p>` : ''}</div>${actions}</div>`;
}

export function disclosureSection({ id, title, description = '', actions = '', content = '', className = '', appearance = 'line' }) {
  return `<details ${attributes({ id })} class="ui-disclosure ${appearance === 'panel' ? 'ui-disclosure-panel' : ''} ${escape(className)}"><summary class="ui-disclosure-heading">${icon('down')}<span class="ui-disclosure-title">${escape(title)}</span><span class="ui-section-actions">${description ? `<span class="ui-section-description">${escape(description)}</span>` : ''}${actions}</span></summary><div class="ui-disclosure-body">${content}</div></details>`;
}

export function mountDisclosures(root) {
  root.addEventListener('click', event => {
    if (event.target.closest('.ui-disclosure-heading button')) event.preventDefault();
  });
}
