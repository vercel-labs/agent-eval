// Keep the assignment independent of the code that discovers or filters evals.
/** @returns {import('@vercel/agent-eval').Reporter} */
export function coverageReporter({ assigned, fixture, emit = console.log }) {
  const expected = new Set(Array.isArray(assigned) ? assigned : []);
  if (!expected.size || expected.size !== assigned.length ||
      [...expected].some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('Assign a nonempty list of unique eval names');
  }
  if (typeof fixture !== 'string' || !fixture.trim()) {
    throw new Error('Declare a fixture revision');
  }

  return {
    name: 'coverage',
    onExperimentComplete({ schemaVersion, experimentName, results, reused, classifications }) {
      if (schemaVersion !== 1) throw new Error('Unsupported reporter event version');
      const fresh = results.evals.map(e => e.name);
      const seen = new Set();
      const duplicates = new Set();
      for (const name of [...fresh, ...reused]) {
        if (seen.has(name)) duplicates.add(name);
        seen.add(name);
      }
      const missing = [...expected].filter(name => !seen.has(name));
      const unexpected = [...seen].filter(name => !expected.has(name));
      // Classification describes outcomes. It never fills a gap in the manifest.
      const failures = Object.entries(classifications ?? {}).map(
        ([name, { failureType }]) => ({ name, failureType }),
      );
      return emit({
        experimentName, fixture, assigned: expected.size, fresh, reused: [...reused],
        missing, unexpected, duplicates: [...duplicates], failures,
        allNamesFresh: !missing.length && !unexpected.length && !duplicates.size && !reused.length,
      });
    },
  };
}
