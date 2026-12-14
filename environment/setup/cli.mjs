// Command line front end for one stop environment setup.
//
//   node environment/setup/cli.mjs --profile InferenceOnly --managed-prefix <dir> --repository <dir>
//   node environment/setup/cli.mjs --profile InferenceOnly ... --plan-out <file>
//   node environment/setup/cli.mjs --approve --plan-file <file> --approver <id> --approval-out <file>
//   node environment/setup/cli.mjs --apply --plan-file <file> --approval <file>
//   node environment/setup/cli.mjs --rollback --receipt <file>
//
// Planning is the default action and writes nothing. `--apply` refuses to run without `--approval`,
// `--approve` re-seals the plan before it approves it, and `--rollback` only ever touches the paths
// recorded in the receipt it is given.
//
// The apply, approve and rollback branches load `host/setup/` with a dynamic import: those phases
// belong to the host layer, and this file is only the single user facing entry that sequences the
// five phases. Planning stays in `environment/setup/` and is the only phase reachable without an
// approval.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { canonicalJson } from "../discovery/digest.mjs";
import { discoverEnvironment } from "../discovery/index.mjs";
import {
  createSetupPlan,
  getProfile,
  shortSetupDigest,
  validateOfflinePackageManifest,
} from "./index.mjs";

const USAGE = `Maho Studio environment setup

Usage:
  node environment/setup/cli.mjs [--plan] [options]     preview a plan (read-only, default)
  node environment/setup/cli.mjs --approve [options]    seal an approval for a plan
  node environment/setup/cli.mjs --apply --approval <file> [options]
  node environment/setup/cli.mjs --rollback --receipt <file>

Planning options:
  --profile <type>            InferenceOnly | IsolatedTraining | Authoring3D (required)
  --managed-prefix <dir>      absolute directory this setup owns (required)
  --repository <dir>          local offline package repository
  --manifest <file>           offline package manifest JSON
  --inventory <file>          saved discovery result; discovered live when omitted
  --tools <ids>               comma separated tools to probe when discovering live
  --search-paths <dirs>       extra probe directories, separated by the platform path delimiter
  --approved-license <name>   a licence already accepted for this setup (repeatable)
  --minimum-free-bytes <n>    keep at least this many bytes free in addition to the payload
  --timeout-ms <n>            per tool probe timeout while discovering live

Phases:
  --plan                      preview only (default)
  --plan-out <file>           write the sealed plan
  --plan-file <file>          reuse a sealed plan instead of planning again
  --approve                   create an approval record for the plan
  --approver <id>             who approves (required with --approve)
  --valid-for-ms <n>          approval validity window
  --approval-out <file>       write the approval record
  --apply                     apply the plan; requires --approval
  --approval <file>           the approval record to apply with
  --receipt-out <file>        write the rollback receipt produced by the apply
  --rollback                  roll back a receipt
  --receipt <file>            the rollback receipt to roll back

Other:
  --json                      print machine readable JSON
  --help                      show this help

Exit codes: 0 success, 1 the plan is blocked or verification failed, 2 usage error.
`;

class UsageError extends Error {}

function splitArgument(argument) {
  if (argument.startsWith("--")) {
    const separator = argument.indexOf("=");
    if (separator > 0) return [argument.slice(0, separator), argument.slice(separator + 1)];
  }
  return [argument, undefined];
}

function parsePositiveInteger(text, flag) {
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) {
    throw new UsageError(`${flag} expects a positive integer, received "${text}"`);
  }
  return value;
}

export function parseArguments(argv) {
  const options = {
    action: "plan",
    profileType: null,
    managedPrefix: null,
    repositoryDirectory: null,
    manifestPath: null,
    inventoryPath: null,
    tools: [],
    searchPaths: [],
    approvedLicenses: [],
    minimumFreeDiskBytes: undefined,
    timeoutMs: undefined,
    planOutPath: null,
    planInPath: null,
    approverId: null,
    validForMs: undefined,
    approvalOutPath: null,
    approvalInPath: null,
    receiptInPath: null,
    receiptOutPath: null,
    json: false,
    help: false,
  };
  let action = null;
  const setAction = (next) => {
    if (action !== null && action !== next) {
      throw new UsageError(`--${action} and --${next} cannot be combined`);
    }
    action = next;
    options.action = next;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const [argument, inlineValue] = splitArgument(raw);
    const readValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${argument} requires a value`);
      index += 1;
      return value;
    };
    switch (argument) {
      case "--plan":
        setAction("plan");
        break;
      case "--approve":
        setAction("approve");
        break;
      case "--apply":
        setAction("apply");
        break;
      case "--rollback":
        setAction("rollback");
        break;
      case "--profile":
        options.profileType = readValue();
        break;
      case "--managed-prefix":
        options.managedPrefix = readValue();
        break;
      case "--repository":
        options.repositoryDirectory = readValue();
        break;
      case "--manifest":
        options.manifestPath = readValue();
        break;
      case "--inventory":
        options.inventoryPath = readValue();
        break;
      case "--tools":
        options.tools.push(...readValue().split(",").map((entry) => entry.trim()).filter(Boolean));
        break;
      case "--search-paths":
        options.searchPaths.push(
          ...readValue().split(path.delimiter).map((entry) => entry.trim()).filter(Boolean),
        );
        break;
      case "--approved-license":
        options.approvedLicenses.push(readValue());
        break;
      case "--minimum-free-bytes":
        options.minimumFreeDiskBytes = parsePositiveInteger(readValue(), argument);
        break;
      case "--timeout-ms":
        options.timeoutMs = parsePositiveInteger(readValue(), argument);
        break;
      case "--plan-out":
        options.planOutPath = readValue();
        break;
      case "--plan-file":
        options.planInPath = readValue();
        break;
      case "--approver":
        options.approverId = readValue();
        break;
      case "--valid-for-ms":
        options.validForMs = parsePositiveInteger(readValue(), argument);
        break;
      case "--approval-out":
        options.approvalOutPath = readValue();
        break;
      case "--approval":
        options.approvalInPath = readValue();
        break;
      case "--receipt":
        options.receiptInPath = readValue();
        break;
      case "--receipt-out":
        options.receiptOutPath = readValue();
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new UsageError(`unknown argument "${raw}"`);
    }
  }
  options.approvedLicenses = [...new Set(options.approvedLicenses)].sort();
  return options;
}

function readJsonFile(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new UsageError(`${label} is not readable JSON: ${error.message}`);
  }
}

function writeJsonFile(filePath, value) {
  writeFileSync(filePath, `${canonicalJson(value, { space: 2 })}\n`, { encoding: "utf8" });
}

/** The tool identifiers a profile needs discovery to look for. */
export function profileToolIds(profileType) {
  const profile = getProfile(profileType);
  const identifiers = [...new Set(
    profile.components
      .map((component) => component.providesToolId ?? component.requiresToolId ?? null)
      .filter((identifier) => identifier !== null),
  )];
  return identifiers.length === 0 ? ["node"] : identifiers;
}

async function loadInventory(options, io) {
  if (options.inventoryPath !== null) {
    return readJsonFile(options.inventoryPath, "--inventory");
  }
  const tools = options.tools.length > 0 ? options.tools : profileToolIds(options.profileType);
  io.stderr.write(`probing ${tools.join(", ")} (read-only) ...\n`);
  return discoverEnvironment({
    tools,
    searchPaths: options.searchPaths,
    timeoutMs: options.timeoutMs,
    includeMeasurementSamples: true,
  });
}

function loadManifest(options) {
  if (options.manifestPath === null) return null;
  return validateOfflinePackageManifest(readJsonFile(options.manifestPath, "--manifest"), "request.manifest");
}

function requirePlanningInputs(options) {
  if (options.profileType === null) throw new UsageError("--profile is required to plan a setup");
  if (options.managedPrefix === null) throw new UsageError("--managed-prefix is required to plan a setup");
}

async function obtainPlan(options, io) {
  if (options.planInPath !== null) {
    return readJsonFile(options.planInPath, "--plan-file");
  }
  requirePlanningInputs(options);
  const inventory = await loadInventory(options, io);
  return createSetupPlan(inventory, {
    profileType: options.profileType,
    managedPrefix: options.managedPrefix,
    repository: options.repositoryDirectory === null ? null : { directory: options.repositoryDirectory },
    manifest: loadManifest(options),
    approvedLicenses: options.approvedLicenses,
    minimumFreeDiskBytes: options.minimumFreeDiskBytes,
  });
}

function formatPlanSummary(plan) {
  const lines = [];
  lines.push("Maho Studio environment setup - plan (read-only preview)");
  lines.push(`  plan id     : ${plan.planId}`);
  lines.push(`  profile     : ${plan.profileType}`);
  lines.push(`  prefix      : ${plan.managedPrefix}`);
  lines.push(`  status      : ${plan.statusType}`);
  lines.push(`  ready items : ${plan.readyItems.length}`);
  lines.push(`  actions     : ${plan.plannedActions.length}`);
  lines.push(`  blocked     : ${plan.blockedItems.length}`);
  lines.push(`  not ready   : ${plan.notReadyItems.length}`);
  lines.push(`  payload     : ${plan.requiredBytes} bytes required, ${plan.minimumFreeDiskBytes} bytes kept free`);
  lines.push(`  licences    : ${plan.requiredLicenses.length === 0 ? "(none)" : plan.requiredLicenses.join(", ")}`);
  if (plan.plannedActions.length > 0) {
    lines.push("");
    lines.push("  actions:");
    for (const action of plan.plannedActions) {
      const target = action.relativePath ?? action.targetSubdir ?? action.logicalId ?? "-";
      lines.push(`    ${action.actionType.padEnd(26)} ${action.componentId.padEnd(24)} ${target}`);
    }
  }
  for (const item of [...plan.blockedItems, ...plan.notReadyItems]) {
    lines.push("");
    lines.push(`  ${item.statusType} ${item.componentId}:`);
    for (const diagnostic of item.diagnostics) lines.push(`    ${diagnostic.code}: ${diagnostic.message}`);
  }
  lines.push("");
  lines.push(`  plan digest : ${plan.planDigest}`);
  return `${lines.join("\n")}\n`;
}

function formatApplySummary(result, verification) {
  const lines = [];
  lines.push("Maho Studio environment setup - apply");
  lines.push(`  plan id      : ${result.planId}`);
  lines.push(`  status       : ${result.statusType}${result.resumed ? " (resumed from a checkpoint)" : ""}`);
  lines.push(`  prefix       : ${result.managedPrefix}`);
  lines.push(`  approver     : ${result.approverId}`);
  lines.push("");
  lines.push("  actions:");
  for (const item of result.items) {
    lines.push(`    ${item.outcomeType.padEnd(16)} ${item.componentId}`);
  }
  lines.push("");
  lines.push(`  verification : ${verification.statusType} (${verification.completenessType})`);
  lines.push(`  passed       : ${verification.passedCount}`);
  lines.push(`  failed       : ${verification.failedCount}`);
  lines.push(`  not verified : ${verification.unverifiedItems.length}`);
  for (const diagnostic of verification.diagnostics) {
    lines.push(`    ${diagnostic.code}: ${diagnostic.message}`);
  }
  lines.push("");
  lines.push(`  state file   : ${result.stateFile}`);
  lines.push(`  receipt      : ${result.rollbackReceipt.receiptId}`);
  return `${lines.join("\n")}\n`;
}

function formatRollbackSummary(result) {
  const lines = [];
  lines.push("Maho Studio environment setup - rollback");
  lines.push(`  receipt      : ${result.receiptId}`);
  lines.push(`  status       : ${result.statusType}`);
  lines.push(`  files removed: ${result.removedFiles.length}`);
  lines.push(`  dirs removed : ${result.removedDirectories.length}`);
  lines.push(`  preserved    : ${result.preservedPaths.length}`);
  lines.push(`  tools intact : ${result.userManagedToolsUnchanged}`);
  lines.push(`  env intact   : ${result.environmentDigestUnchanged}`);
  for (const diagnostic of result.diagnostics) {
    lines.push(`    ${diagnostic.code}: ${diagnostic.message}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Run one CLI invocation and return its exit code.
 *
 * `io` exists so a test can capture the output and inject an environment without touching the real
 * console or the real `process.env`.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }

  try {
    if (options.action === "plan") {
      const plan = await obtainPlan(options, { stderr });
      if (options.planOutPath !== null) writeJsonFile(options.planOutPath, plan);
      stdout.write(options.json ? `${canonicalJson(plan, { space: 2 })}\n` : formatPlanSummary(plan));
      return plan.statusType === "Ready" ? 0 : 1;
    }

    if (options.action === "approve") {
      if (options.approverId === null) throw new UsageError("--approve requires --approver");
      if (options.approvalOutPath === null) throw new UsageError("--approve requires --approval-out");
      const plan = await obtainPlan(options, { stderr });
      const { createApprovalRecord } = await import("../../host/setup/index.mjs");
      const approval = createApprovalRecord(plan, {
        approverId: options.approverId,
        approvedLicenses: options.approvedLicenses,
        validForMs: options.validForMs,
      });
      writeJsonFile(options.approvalOutPath, approval);
      stdout.write(options.json
        ? `${canonicalJson(approval, { space: 2 })}\n`
        : `approval ${approval.approvalId} for plan ${plan.planId} (${shortSetupDigest(plan.planDigest)}), expires ${approval.expiresAt}\n`);
      return 0;
    }

    if (options.action === "apply") {
      if (options.approvalInPath === null) {
        throw new UsageError("--apply requires --approval <file>; a setup is never applied without an explicit approval");
      }
      const plan = await obtainPlan(options, { stderr });
      const approval = readJsonFile(options.approvalInPath, "--approval");
      const { applySetupPlan, verifySetup } = await import("../../host/setup/index.mjs");
      const result = applySetupPlan(plan, approval, { environment: env });
      const verification = verifySetup(plan, result, { environment: env });
      if (options.receiptOutPath !== null) writeJsonFile(options.receiptOutPath, result.rollbackReceipt);
      stdout.write(options.json
        ? `${canonicalJson({ result, verification }, { space: 2 })}\n`
        : formatApplySummary(result, verification));
      return verification.statusType === "Verified" ? 0 : 1;
    }

    if (options.action === "rollback") {
      if (options.receiptInPath === null) throw new UsageError("--rollback requires --receipt <file>");
      const receipt = readJsonFile(options.receiptInPath, "--receipt");
      const { rollbackSetup } = await import("../../host/setup/index.mjs");
      const result = rollbackSetup(receipt, { environment: env });
      stdout.write(options.json
        ? `${canonicalJson(result, { space: 2 })}\n`
        : formatRollbackSummary(result));
      return result.statusType === "RolledBack" ? 0 : 1;
    }

    throw new UsageError(`unknown action ${options.action}`);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    const code = typeof error.code === "string" ? error.code : "SetupFailed";
    stderr.write(`setup failed [${code}]: ${error.message}\n`);
    for (const diagnostic of error.diagnostics ?? []) {
      stderr.write(`  ${diagnostic.code}: ${diagnostic.message}\n`);
    }
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`setup failed: ${error.message}\n`);
      process.exitCode = 1;
    });
}
