import { basename, dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

// A green Playwright process can mean "all skipped". Require positive,
// per-spec evidence and separately account for both Screen scenarios.
export const stagingSpecs = {
  'shell.spec.mjs': 1,
  'files.spec.mjs': 1,
  'chat.spec.mjs': 1,
  'screen.spec.mjs': 2,
  'ime.spec.mjs': 1,
};

export function verifyStaging(tests, selection) {
  const counts = {};
  const required = selection === 'all' ? stagingSpecs : { [selection]: stagingSpecs[selection] ?? 1 };
  for (const t of tests) {
    const file = basename(t.location.file);
    if (t.expectedStatus !== 'passed' || t.results.length !== 1 || t.results[0].status !== 'passed') {
      throw new Error(`Required staging test did not pass on first execution in ${file}`);
    }
    counts[file] = (counts[file] ?? 0) + 1;
  }
  for (const [file, minimum] of Object.entries(required)) {
    if (!(counts[file] >= minimum)) throw new Error(`Missing staging evidence for ${file}`);
  }
  return counts;
}

export default class RequiredStagingEvidence {
  onBegin(_config, suite) { this.suite = suite; }

  onEnd(result) {
    const tests = this.suite?.allTests() ?? [];
    const path = process.env.ADE_E2E_REPORT;
    if (path) {
      mkdirSync(dirname(path), { recursive: true });
      // Exclude traces, requests, credentials, file contents and test output.
      writeFileSync(path, JSON.stringify(tests.map(t => ({
        file: basename(t.location.file), line: t.location.line,
        outcomes: t.results.map(r => ({ status: r.status, durationMs: r.duration })),
      }))));
    }
    if (result.status !== 'passed') return;
    try {
      const counts = verifyStaging(tests, process.env.ADE_E2E_SPEC || 'all');
      console.log('Verified Web ADE tests', counts);
    } catch (error) {
      console.error(error.message);
      return { status: 'failed' };
    }
  }
}
