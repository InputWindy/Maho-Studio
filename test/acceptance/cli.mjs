// C24 — command line entry for the cross module acceptance workflow.
//
// Exit codes are part of the contract:
//   0  the whole workflow completed and every positive and negative case behaved as declared
//   2  no real Blender was reachable, so the workflow reported `BlockedToolUnavailable`
//   1  the workflow ran but a check failed
//
// The CLI prints a short human summary by default and the complete report with `--json`. It never
// prints an artistic score and never claims approval: the report always carries
// `approvalStatusType: "RequiresIndependentReview"`.

import { runAcceptanceWorkflow } from './workflow_runner.mjs';

export const USAGE = `Usage: node test/acceptance/cli.mjs [options]

Options:
  --out-dir <dir>       directory for the evidence packages and the summary (required for a re-run)
  --blender-dir <dir>   Blender installation directory (otherwise MAHO_BLENDER_DIR / PATH)
  --json                print the complete machine readable report
  --help                print this message

Exit codes: 0 = passed, 2 = tool unavailable (blocked, not skipped), 1 = acceptance failed.`;

function parseArguments(argv) {
  const options = { outDir: null, blenderDir: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (argument === '--json') {
      options.json = true;
      continue;
    }
    if (argument === '--out-dir' || argument === '--blender-dir') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new Error(`${argument} needs a value`);
      }
      index += 1;
      if (argument === '--out-dir') options.outDir = value;
      else options.blenderDir = value;
      continue;
    }
    throw new Error(`unknown option ${argument}`);
  }
  return options;
}

function describe(report) {
  const lines = [];
  lines.push(`statusType: ${report.statusType}`);
  lines.push(`approvalStatusType: ${report.approvalStatusType}`);
  if (report.statusType === 'BlockedToolUnavailable') {
    lines.push(`blocker: ${report.blocker?.reasonType} (${report.message})`);
    return lines.join('\n');
  }
  if (report.statusType !== 'Completed') {
    lines.push(`code: ${report.code}`);
    lines.push(`message: ${report.message}`);
    return lines.join('\n');
  }
  for (const layout of report.layouts) {
    lines.push(
      `${layout.layoutId}: ${layout.partIds.join(' + ')} | cameras ${layout.cameras.join(', ')} | ` +
        `resolutions ${layout.resolutions.join(', ')} | inspection ${layout.inspectionVerdictBefore} -> ${layout.inspectionVerdictAfter}`,
    );
  }
  lines.push(`counterexamples: ${report.counterexamples.length} measured, all blocked`);
  for (const entry of report.counterexamples) {
    lines.push(`  - ${entry.caseId}: ${entry.statusType} (${entry.code}) via ${entry.detectedBy}`);
  }
  lines.push(`frames: ${report.renders.before.length} before + ${report.renders.after.length} after`);
  lines.push(`evidence: ${report.outputs.evidencePortable} (${report.evidence.embeddedImages} embedded images)`);
  lines.push(`timingsMs.total: ${report.timingsMs.total}`);
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 1;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const report = await runAcceptanceWorkflow({
    outDir: options.outDir ?? undefined,
    blenderDir: options.blenderDir ?? undefined,
  });
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(describe(report));
  }
  if (report.statusType === 'Completed') return 0;
  if (report.statusType === 'BlockedToolUnavailable') return 2;
  return 1;
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('cli.mjs')) {
  const code = await main();
  process.exitCode = code;
}
