// Read-only command line front end for the discovery layer.
//
//   node environment/discovery/cli.mjs --tools node,git --json
//   node environment/discovery/cli.mjs --tools blender,houdini --search-paths <dir> --public-out <file>
//   node environment/discovery/cli.mjs --tools node --binding-out <private-dir>/binding.json
//
// The command never installs, never logs in, never edits configuration and never writes inside a
// git working tree (the private binding refuses such a location). `--public-out` receives the
// path free record; `--binding-out` receives the private binding and is the only output that
// knows where the executables live.

import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";

import {
  createPublicReport,
  discoverEnvironment,
  formatByteCount,
  publicRecordText,
  saveLocalBinding,
  shortDigest,
} from "./index.mjs";

const USAGE = `Maho Studio environment discovery (read-only)

Usage:
  node environment/discovery/cli.mjs [options]

Options:
  --tools <ids>            Comma separated built-in tool identifiers (default: all built-ins)
  --search-paths <dirs>    Additional directories to search, separated by the platform path delimiter
  --timeout-ms <n>         Timeout for each version query, in milliseconds (default 15000)
  --smoke-timeout-ms <n>   Timeout for each runtime smoke test, in milliseconds (default 90000)
  --public-out <file>      Write the path free public record to this file
  --binding-out <file>     Write the private local binding to this file (must be outside a git tree)
  --json                   Print the public record as JSON instead of a summary
  --help                   Show this help

The environment variable MAHO_PROBE_EXTRA_PATHS may list extra search directories using the
platform path delimiter. Discovery itself is read-only.
`;

class UsageError extends Error {}

/** Split one `--flag=value` or `--flag value` argument into its name and inline value. */
function splitArgument(argument) {
  if (argument.startsWith("--")) {
    const separator = argument.indexOf("=");
    if (separator > 0) return [argument.slice(0, separator), argument.slice(separator + 1)];
  }
  return [argument, undefined];
}

function parsePositiveInteger(text, flag) {
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) throw new UsageError(`${flag} expects a positive integer, received "${text}"`);
  return value;
}

export function parseArguments(argv) {
  const options = {
    tools: [],
    searchPaths: [],
    timeoutMs: undefined,
    smokeTimeoutMs: undefined,
    publicOut: null,
    bindingOut: null,
    json: false,
    help: false,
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
      case "--tools":
        options.tools.push(
          ...readValue()
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
        break;
      case "--search-paths":
        options.searchPaths.push(
          ...readValue()
            .split(path.delimiter)
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
        break;
      case "--timeout-ms":
        options.timeoutMs = parsePositiveInteger(readValue(), argument);
        break;
      case "--smoke-timeout-ms":
        options.smokeTimeoutMs = parsePositiveInteger(readValue(), argument);
        break;
      case "--public-out":
        options.publicOut = readValue();
        break;
      case "--binding-out":
        options.bindingOut = readValue();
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
  return options;
}

/** Extra search directories supplied through the documented environment variable. */
export function environmentSearchPaths(env = process.env) {
  const raw = env.MAHO_PROBE_EXTRA_PATHS ?? "";
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function formatSummary(result, record) {
  const lines = [];
  const cpu = record.device.cpu;
  lines.push("Maho Studio environment discovery (read-only)");
  lines.push(`  platform : ${cpu.platformType} ${cpu.architectureType} / ${cpu.logicalCoreCount} logical cores / ${cpu.modelSummary}`);
  lines.push(`  memory   : ${formatByteCount(record.device.memory.totalBytes)} total, ${formatByteCount(record.device.memory.availableBytes)} available`);
  lines.push(
    `  disk     : ${formatByteCount(record.device.disk.totalBytes)} total, ${formatByteCount(record.device.disk.availableBytes)} available (${record.device.disk.diskScopeType})`,
  );
  const gpuDevices = record.device.gpu.devices;
  lines.push(
    `  gpu      : ${record.device.gpu.gpuSupportType}${gpuDevices.length === 0 ? "" : ` - ${gpuDevices
      .map((device) => `${device.modelSummary} (driver ${device.driverVersion}, ${formatByteCount((device.memoryTotalMib ?? 0) * 1024 * 1024)})`)
      .join("; ")}`}`,
  );
  lines.push(`  overall  : ${record.availabilityType}`);
  lines.push("");
  lines.push("  tools:");
  for (const tool of record.tools) {
    const diagnosticCodes = tool.diagnostics.map((diagnostic) => diagnostic.code).join(", ");
    lines.push(
      `    ${tool.logicalId.padEnd(10)} ${tool.statusType.padEnd(20)} ${String(tool.version ?? "-").padEnd(14)} ${tool.availabilityType.padEnd(12)} ${shortDigest(tool.executableDigest)}${diagnosticCodes === "" ? "" : ` [${diagnosticCodes}]`}`,
    );
  }
  const missing = record.tools.filter((tool) => tool.availabilityType !== "Ready");
  if (missing.length > 0) {
    lines.push("");
    lines.push(`  ${missing.length} tool(s) are not ready; each one carries a diagnostic above.`);
  }
  lines.push("");
  lines.push(`  environment digest: ${record.environmentDigest}`);
  lines.push(`  record digest     : ${record.recordDigest}`);
  if (result.local?.bindingNote) lines.push(`  ${result.local.bindingNote}`);
  return `${lines.join("\n")}\n`;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const searchPaths = [...environmentSearchPaths(env), ...options.searchPaths];
  try {
    const result = await discoverEnvironment({
      tools: options.tools,
      searchPaths,
      timeoutMs: options.timeoutMs,
      smokeTimeoutMs: options.smokeTimeoutMs,
      includeMeasurementSamples: true,
    });
    const record = createPublicReport(result);
    if (options.publicOut !== null) {
      writeFileSync(options.publicOut, publicRecordText(record), { encoding: "utf8" });
    }
    if (options.bindingOut !== null) {
      const saved = saveLocalBinding(options.bindingOut, result);
      result.local.bindingNote = `private binding written for ${saved.toolCount} tool(s)`;
    }
    process.stdout.write(options.json ? publicRecordText(record) : formatSummary(result, record));
    return 0;
  } catch (error) {
    process.stderr.write(`discovery failed: ${error.message}\n`);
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
      process.stderr.write(`discovery failed: ${error.message}\n`);
      process.exitCode = 1;
    });
}
