import { globSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const root = join(import.meta.dirname, '..');
const files = globSync('test/**/*.test.mjs', { cwd: root, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name))
  .sort();

if (files.length === 0) {
  console.error('No regression test files found under test/.');
  process.exitCode = 1;
} else {
  const summaries = new Map();
  const tests = run({ files, isolation: 'process' });
  let hasSkippedOrTodo = false;
  tests.on('test:summary', (summary) => summaries.set(summary.file, summary));
  tests.on('test:complete', ({ skip, todo }) => {
    hasSkippedOrTodo ||= Boolean(skip || todo);
  });
  await pipeline(tests.compose(spec), process.stdout, { end: false });

  // Node can report an empty file as a passing process. Require real test cases in each file.
  for (const file of files) {
    if (!(summaries.get(file)?.counts.tests > 0)) {
      console.error(`No test cases ran in ${relative(root, file)}.`);
      process.exitCode = 1;
    }
  }

  const summary = summaries.get(undefined);
  if (!summary?.success || summary.counts.failed || summary.counts.cancelled) {
    process.exitCode = 1;
  }
  // The aggregate counters exclude skipped and TODO suites.
  if (hasSkippedOrTodo || summary?.counts.skipped || summary?.counts.todo) {
    console.error('Regression tests must have zero skipped and zero TODO cases.');
    process.exitCode = 1;
  }
}
