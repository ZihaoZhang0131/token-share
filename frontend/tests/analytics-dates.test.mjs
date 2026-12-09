import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/analyticsDates.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const dates = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

test('today uses Beijing when the browser calendar would still show yesterday', () => {
  assert.equal(dates.dateKey(new Date('2026-12-31T16:01:00Z')), '2027-01-01');
});
test('natural month handles leap years, short months, and January navigation', () => {
  assert.deepEqual(dates.calendarBounds('calendar_month', '2028-02-29'), ['2028-02-01', '2028-02-29']);
  assert.deepEqual(dates.calendarBounds('calendar_month', '2027-02-10'), ['2027-02-01', '2027-02-28']);
  assert.equal(dates.shiftAnchor('calendar_month', '2026-01-31', -1), '2025-12-01');
  assert.equal(dates.shiftAnchor('calendar_month', '2026-01-31', 1), '2026-02-01');
});
test('week is Monday through Sunday even across year boundaries', () => {
  assert.deepEqual(dates.calendarBounds('week', '2027-01-03'), ['2026-12-28', '2027-01-03']);
  assert.deepEqual(dates.calendarBounds('week', '2026-11-02'), ['2026-11-02', '2026-11-08']);
  assert.equal(dates.shiftAnchor('week', '2026-12-28', 1), '2027-01-04');
});
test('custom range counts both endpoints, including single-day and cross-month queries', () => {
  assert.equal(dates.rangeDays('2026-10-01', '2026-10-01'), 1);
  assert.equal(dates.rangeDays('2026-10-15', '2026-11-14'), 31);
  assert.equal(dates.rangeDays('2026-10-15', '2026-11-15'), 32);
  assert.equal(dates.addDays('2028-02-01', 30), '2028-03-02');
});
