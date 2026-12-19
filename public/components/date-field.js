import { esc, attributes } from './html.js';
export const dateField = ({ name, label, value = '', min, max, required = false, compact = false }) => `<label class="ui-date-field${compact ? ' ui-date-field-compact' : ''}">${esc(label)}<input ${attributes({ type: 'date', name, value, min, max, required })}></label>`;
