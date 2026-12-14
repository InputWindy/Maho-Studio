// Regression suite runner. Discovers every test/**/*.test.mjs, rejects empty
// suites, empty files, skipped cases, TODO cases, failures and cancellations.

import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';
import { listSourceFiles, root as repositoryRoot } from './sources.mjs';

export function discoverTestFiles(targetRoot = repositoryRoot) {
  const testRoot = join(targetRoot, 'test');
  if (!existsSync(testRoot)) return [];
  return listSourceFiles(targetRoot)
    .filter(({ file }) => file.startsWith('test/') && file.endsWith('.test.mjs'))
    .map(({ absolute }) => absolute);
}

export async function runTestSuite(targetRoot = repositoryRoot, options = {}) {
  const output = options.output ?? null;
  const absoluteRoot = resolve(targetRoot);
  const files = discoverTestFiles(absoluteRoot);
  const result = {
    targetRoot: absoluteRoot,
    files: files.map((file) => relative(absoluteRoot, file).split('\\').join('/')),
    cases: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    diagnostics: [],
    ok: false,
  };

  if (files.length === 0) {
    result.diagnostics.push({
      code: 'test.no-files',
      message: `No test/**/*.test.mjs files were found under ${relative(process.cwd(), absoluteRoot) || '.'}`,
    });
    return result;
  }

  const summaries = new Map();
  let skippedEvents = 0;
  let todoEvents = 0;
  const stream = run({ files, isolation: 'process' });
  stream.on('test:summary', (summary) => summaries.set(summary.file, summary));
  stream.on('test:complete', (event) => {
    if (event.skip) skippedEvents += 1;
    if (event.todo) todoEvents += 1;
  });

  const finished = new Promise((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('error', reject);
  });

  if (output) {
    try {
      await pipeline(stream.compose(spec), output, { end: false });
      await finished;
    } catch (error) {
      await finished.catch(() => {});
      throw error;
    }
  } else {
    stream.resume();
    await finished;
  }

  const aggregate = summaries.get(undefined);
  let totals = { cases: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  for (const file of files) {
    const summary = summaries.get(file);
    if (!summary) continue;
    totals = {
      cases: totals.cases + (summary.counts?.tests ?? 0),
      passed: totals.passed + (summary.counts?.passed ?? 0),
      failed: totals.failed + (summary.counts?.failed ?? 0),
      skipped: totals.skipped + (summary.counts?.skipped ?? 0),
      todo: totals.todo + (summary.counts?.todo ?? 0),
      cancelled: totals.cancelled + (summary.counts?.cancelled ?? 0),
    };
  }
  result.cases = totals.cases;
  result.passed = totals.passed;
  result.failed = totals.failed;
  result.skipped = Math.max(totals.skipped, skippedEvents);
  result.todo = Math.max(totals.todo, todoEvents);
  result.cancelled = totals.cancelled;

  for (const file of files) {
    const summary = summaries.get(file);
    if (!summary || !(summary.counts?.tests > 0)) {
      result.diagnostics.push({
        code: 'test.empty-file',
        file: relative(absoluteRoot, file).split('\\').join('/'),
        message: `${relative(absoluteRoot, file)} did not run any test case`,
      });
    }
  }
  if (result.skipped > 0) {
    result.diagnostics.push({ code: 'test.skipped', message: 'Regression tests must have zero skipped cases' });
  }
  if (result.todo > 0) {
    result.diagnostics.push({ code: 'test.todo', message: 'Regression tests must have zero TODO cases' });
  }
  if (result.failed > 0) {
    result.diagnostics.push({ code: 'test.failed', message: 'Regression tests must have zero failed cases' });
  }
  if (result.cancelled > 0) {
    result.diagnostics.push({ code: 'test.cancelled', message: 'Regression tests must have zero cancelled cases' });
  }
  if (!aggregate?.success) {
    result.diagnostics.push({ code: 'test.summary', message: 'The test run did not report success' });
  }

  result.ok = result.diagnostics.length === 0;
  return result;
}

function isMain() {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isMain()) {
  const target = process.argv[2] ? process.argv[2] : repositoryRoot;
  const result = await runTestSuite(target, { output: process.stdout });
  console.log(
    `\nTest files: ${result.files.length}; cases: ${result.cases} ` +
      `(passed ${result.passed}, failed ${result.failed}, skipped ${result.skipped}, ` +
      `todo ${result.todo}, cancelled ${result.cancelled}).`,
  );
  for (const diagnostic of result.diagnostics) {
    console.error(`${diagnostic.code}: ${diagnostic.message}`);
  }
  if (!result.ok) process.exitCode = 1;
}
