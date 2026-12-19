import { icon } from './icons.js';
import { esc, attributes } from './html.js';

export function actionButton({ label = '', symbol, variant = 'secondary', iconOnly = false, className = '', content, attrs = {}, extra = '' } = {}) {
  return `<button ${attributes({type:'button', ...(iconOnly ? {'aria-label':label,title:label} : {}), ...attrs})} class="ui-button ui-button-${esc(variant)} ${esc(className)}" ${extra}>${symbol ? icon(symbol) : ''}${content ?? (iconOnly ? '' : esc(label))}</button>`;
}
