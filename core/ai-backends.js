export const piBackend = { id: 'pi', name: 'Pi', command: 'pi' };
export const piEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function isPiModel(value) {
  return typeof value === 'string' && value.length <= 200 && /^[^/\s\0]+\/[^\s\0]+$/.test(value);
}
