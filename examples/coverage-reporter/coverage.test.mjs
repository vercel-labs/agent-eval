import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageReporter } from './coverage.mjs';

const assigned = Array.from({ length: 10 }, (_, i) => 'case-' + String(i + 1).padStart(2, '0'));
const fixture = 'completed-only/v1';

function report(experimentName, fresh, reused = [], classifications = {}) {
  const output = [];
  const reporter = coverageReporter({ assigned, fixture, emit: row => { output.push(row); } });
  reporter.onExperimentComplete({
    schemaVersion: 1, experimentName, reused, classifications,
    results: { evals: fresh.map(name => ({ name })) },
  });
  assert.equal(output.length, 1);
  return output[0];
}

test('two experiments using one fixture omit different evals', () => {
  for (const [run, omitted] of [['A', ['case-09', 'case-10']], ['B', ['case-03', 'case-07']]]) {
    const row = report(run, assigned.filter(name => !omitted.includes(name)));
    assert.equal(row.experimentName, run);
    assert.equal(row.fixture, fixture);
    assert.equal(row.fresh.length, 8);
    assert.equal(row.assigned, 10);
    assert.deepEqual(row.missing, omitted);
    assert.deepEqual(row.failures, []);
    assert.equal(row.allNamesFresh, false);
  }
});

test('a cached result covers a name without a new observation', () => {
  const row = report('mixed', assigned.slice(1), [assigned[0]]);
  assert.deepEqual(row.missing, []);
  assert.deepEqual(row.reused, ['case-01']);
  assert.equal(row.allNamesFresh, false);
});

test('fresh coverage includes classified failures and omits free text', () => {
  const row = report('full', assigned, [], {
    'case-09': { failureType: 'timeout', failureReason: 'private log' },
    'case-10': { failureType: 'infra', failureReason: 'private log' },
  });
  assert.equal(row.allNamesFresh, true);
  assert.deepEqual(row.failures, [
    { name: 'case-09', failureType: 'timeout' },
    { name: 'case-10', failureType: 'infra' },
  ]);
  assert.ok(!JSON.stringify(row).includes('private log'));
});

test('counts alone hide a duplicate, replacement or cache overlap', () => {
  const row = report('bad', [...assigned.slice(2), 'case-03', 'extra'], ['case-04']);
  assert.deepEqual(row.duplicates, ['case-03', 'case-04']);
  assert.deepEqual(row.unexpected, ['extra']);
  assert.deepEqual(row.missing, ['case-01', 'case-02']);
  assert.equal(row.allNamesFresh, false);
});

test('the reporter snapshots the manifest and rejects ambiguous assignments', () => {
  const names = [...assigned];
  let result;
  const reporter = coverageReporter({ assigned: names, fixture, emit: row => { result = row; } });
  names.pop();
  reporter.onExperimentComplete({
    schemaVersion: 1, experimentName: 'snap', results: { evals: [{ name: 'case-01' }] }, reused: [],
  });
  assert.equal(result.assigned, 10);
  for (const bad of ['abc', [], [''], ['a', 'a']]) {
    assert.throws(() => coverageReporter({ assigned: bad, fixture }), /unique eval names/);
  }
});

test('extra or duplicate names each invalidate an otherwise complete report', () => {
  for (const extra of ['extra', 'case-01']) {
    assert.equal(report('extra', [...assigned, extra]).allNamesFresh, false);
  }
});
