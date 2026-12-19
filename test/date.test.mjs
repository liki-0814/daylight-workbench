import test from 'node:test';
import assert from 'node:assert/strict';
import { isCivilDate, addCivilDays, validateDateRange } from '../core/date.js';

test('civil dates reject normalization and use stable leap/month arithmetic', () => {
  for (const date of ['2026-02-30', '2025-02-29', '2026-13-01', '0000-01-01', '2026-1-01']) assert.equal(isCivilDate(date), false);
  assert.equal(isCivilDate('2024-02-29'), true);
  assert.equal(isCivilDate('0099-02-28'), true);
  assert.equal(addCivilDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addCivilDays('2026-12-31', 1), '2027-01-01');
  assert.throws(() => validateDateRange({ from: '2026-01-01', to: '2027-01-02', maxDays: 366 }));
});
