// Command line entry point for the C14 comparison report.
//
//   node tools/review-report/cli.mjs --input request.json --out-dir out/local \
//        [--portable-out out/comparison.html] [--store-root <content store>] \
//        [--asset-root <frame root>] [--json]
//
//   node tools/review-report/cli.mjs --verify-only <report dir or portable html> [--json]
//
// The tool is offline by construction: no module here opens a socket and no
// byte is ever sent to a receiver. `--json` prints only labels and digests, so
// piping the output somewhere never carries a machine path.

import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildComparisonReport, verifyComparisonReport } from './index.mjs';

const USAGE = [
  'usage:',
  '  node tools/review-report/cli.mjs --input <request.json> --out-dir <dir>',
  '       [--portable-out <file.html>] [--store-root <dir>] [--asset-root <dir>] [--json]',
  '  node tools/review-report/cli.mjs --verify-only <report dir | manifest.json | portable.html> [--json]',
  '',
  'The tool never sends a file anywhere; every output stays on this machine.',
].join('\n');

class UsageError extends Error {}

function assignOption(options, name, value) {
  switch (name) {
    case 'input':
      options.input = value;
      return;
    case 'out-dir':
      options.outDir = value;
      return;
    case 'portable-out':
      options.portableOut = value;
      return;
    case 'store-root':
      options.storeRoot = value;
      return;
    case 'asset-root':
      options.assetRoot = value;
      return;
    default:
      throw new UsageError(`unknown option --${name}`);
  }
}

function parseArguments(argv) {
  const options = { json: false, verifyOnly: false, verifyPath: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      options.json = true;
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (argument === '--verify-only') {
      options.verifyOnly = true;
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options.verifyPath = next;
        index += 1;
      }
      continue;
    }
    if (argument.startsWith('--verify-only=')) {
      options.verifyOnly = true;
      options.verifyPath = argument.slice('--verify-only='.length);
      continue;
    }
    const inline = /^--([a-z][a-z-]*)=(.*)$/.exec(argument);
    if (inline !== null) {
      assignOption(options, inline[1], inline[2]);
      continue;
    }
    if (argument.startsWith('--')) {
      const name = argument.slice(2);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
      assignOption(options, name, value);
      index += 1;
      continue;
    }
    throw new UsageError(`unexpected argument ${argument}`);
  }
  return options;
}

function printDiagnostics(diagnostics) {
  for (const entry of diagnostics) {
    process.stdout.write(`  ${entry.severityType} ${entry.code}: ${entry.message}\n`);
  }
}

function printBuild(result) {
  const value = result.value;
  process.stdout.write(`comparison report: ${result.statusType}\n`);
  process.stdout.write(
    `  frames: ${value.summary.frameCount} (packaged ${value.summary.packagedFrameCount}, ` +
      `excluded ${value.summary.excludedUnapprovedCount})\n`,
  );
  process.stdout.write(
    `  groups: ${value.summary.groupCount}, cells: ${value.summary.cellCount}, ` +
      `comparable ${value.summary.comparableCellCount}, incomparable ${value.summary.incomparableCellCount}\n`,
  );
  if (value.local !== null) {
    process.stdout.write(
      `  local: ${value.local.directoryLabel}/${value.local.htmlFile} ` +
        `(${value.local.verification.checkedImageCount} images verified, ` +
        `${value.local.verification.checkedBytes} bytes)\n`,
    );
  }
  if (value.portable !== null) {
    process.stdout.write(
      `  portable: ${value.portable.fileLabel} (${value.portable.verification.checkedImageCount} images embedded, ` +
        `${value.portable.verification.checkedBytes} bytes)\n`,
    );
  }
  printDiagnostics(result.diagnostics);
}

function printVerification(result) {
  process.stdout.write(`comparison verification: ${result.statusType}\n`);
  if (result.modeType !== null) process.stdout.write(`  mode: ${result.modeType}\n`);
  process.stdout.write(
    `  images: ${result.checkedImageCount} verified, ${result.checkedBytes} bytes\n`,
  );
  printDiagnostics(result.diagnostics);
}

export async function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (options.verifyOnly) {
    const target = options.verifyPath ?? options.outDir ?? options.portableOut ?? options.input;
    if (target === undefined) {
      process.stderr.write(`--verify-only needs a report path or --out-dir/--portable-out\n${USAGE}\n`);
      return 2;
    }
    const result = await verifyComparisonReport(resolve(target));
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printVerification(result);
    return result.statusType === 'Ok' ? 0 : 1;
  }

  if (options.input === undefined) {
    process.stderr.write(`--input is required\n${USAGE}\n`);
    return 2;
  }

  const result = await buildComparisonReport({
    input: resolve(options.input),
    outDir: options.outDir === undefined ? undefined : resolve(options.outDir),
    portableOut: options.portableOut === undefined ? undefined : resolve(options.portableOut),
    storeRoot: options.storeRoot === undefined ? undefined : resolve(options.storeRoot),
    assetRoot: options.assetRoot === undefined ? undefined : resolve(options.assetRoot),
  });
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printBuild(result);
  return result.statusType === 'Ok' ? 0 : 1;
}

function isMain() {
  return (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}

if (isMain()) {
  process.exitCode = await main(process.argv.slice(2));
  if (process.exitCode !== 0) {
    process.stderr.write(`exit ${process.exitCode}; the input was rejected, see the diagnostics above\n`);
  }
}

export { USAGE, parseArguments, basename };
