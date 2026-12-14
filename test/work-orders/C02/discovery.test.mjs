// Work order C02 - read-only environment discovery and existing tool binding.
//
// The suite mixes two very different sorts of evidence on purpose:
//   * real probes of this machine (CPU, memory, disk, GPU, node/git/python/svn and any DCC tool
//     that PATH or MAHO_PROBE_EXTRA_PATHS happens to provide), so the implementation is exercised
//     against the operating system rather than only against fixtures;
//   * fixture-backed negative cases (missing tool, hanging version command, old version, no GPU),
//     so the failure classification is proven without depending on what is installed here.
//
// No machine path is written into this file. Fixture paths come from `os.tmpdir()` and the tool
// search directories come from the environment at run time.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  auditPublicRecord,
  builtInToolSpecs,
  canonicalJson,
  createPublicReport,
  detectBindingDrift,
  discoverEnvironment,
  loadLocalBinding,
  probeDevice,
  probeTool,
  probeTools,
  saveLocalBinding,
  satisfiesVersionRange,
  validateToolDescriptor,
  validateToolRecord,
} from "../../../environment/discovery/index.mjs";
import { parseArguments } from "../../../environment/discovery/cli.mjs";

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function createTempRoot(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho-c02-${label}-`));
}

/**
 * Write an executable fixture.
 *
 * Windows cannot spawn a batch shim directly, so the writer emits a `.cmd` file with CRLF line
 * endings (the only file in this work order that is not LF, and it lives in the temporary
 * directory, never in the repository). Other platforms get a POSIX shell script.
 */
function writeFakeTool(directory, baseName, lines) {
  if (process.platform === "win32") {
    const toolPath = path.join(directory, `${baseName}.cmd`);
    writeFileSync(toolPath, `${lines.join("\r\n")}\r\n`, { encoding: "utf8" });
    return toolPath;
  }
  const toolPath = path.join(directory, baseName);
  writeFileSync(toolPath, `${["#!/bin/sh", ...lines].join("\n")}\n`, { encoding: "utf8" });
  chmodSync(toolPath, 0o755);
  return toolPath;
}

/** A fake DCC executable that answers both the version query and the smoke test. */
function fakeBlenderLines(version, revisionNote = null) {
  if (process.platform === "win32") {
    const lines = ["@echo off"];
    if (revisionNote !== null) lines.push(`rem ${revisionNote}`);
    lines.push('if /I "%~1"=="--background" goto smoke', `echo Blender ${version}`, "exit /b 0", ":smoke", "echo MAHO_PROBE_OK", "exit /b 0");
    return lines;
  }
  const lines = [];
  if (revisionNote !== null) lines.push(`# ${revisionNote}`);
  lines.push('if [ "$1" = "--background" ]; then', "  echo MAHO_PROBE_OK", "else", `  echo "Blender ${version}"`, "fi");
  return lines;
}

/** A fake executable whose version query blocks far beyond the probe timeout. */
function hangingToolLines() {
  const nodePath = process.execPath;
  if (process.platform === "win32") {
    return ["@echo off", `"${nodePath}" -e "setTimeout(function(){}, 8000)"`];
  }
  return [`"${nodePath}" -e "setTimeout(function(){}, 8000)"`];
}

function descriptorFromBuiltIn(identifier, overrides) {
  return { ...builtInToolSpecs[identifier], ...overrides };
}

function stripGeneratedAt(record) {
  const copy = structuredClone(record);
  delete copy.generatedAt;
  return copy;
}

function stripMeasurementSamples(record) {
  const copy = stripGeneratedAt(record);
  delete copy.device.memory.availableBytes;
  delete copy.device.disk.availableBytes;
  for (const device of copy.device.gpu.devices) delete device.memoryFreeMib;
  return copy;
}

function environmentExtraSearchPaths() {
  return (process.env.MAHO_PROBE_EXTRA_PATHS ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Positive case 1 - real device and tool probe, reproducible identity
// ---------------------------------------------------------------------------------------------

test("positive: real device and tool probe is honest and reproducible", async () => {
  const discoveryOptions = {
    tools: ["node", "git", "python", "svn", "blender", "houdini"],
    searchPaths: environmentExtraSearchPaths(),
    usePathEnvironment: true,
    timeoutMs: 20000,
    smokeTimeoutMs: 120000,
    includeMeasurementSamples: false,
  };

  const first = await discoverEnvironment(discoveryOptions);
  const second = await discoverEnvironment(discoveryOptions);

  // Device capability, measured on this machine right now.
  assert.ok(first.device.cpu.logicalCoreCount >= 1, "logical core count must be positive");
  assert.equal(typeof first.device.cpu.architectureType, "string");
  assert.ok(first.device.cpu.modelSummary.length > 0);
  assert.ok(first.device.memory.totalBytes > 0, "total memory must be positive");
  assert.ok(first.device.memory.availableBytes > 0, "available memory must be read");
  assert.ok(first.device.disk.totalBytes > 0, "total disk capacity must be positive");
  assert.ok(first.device.disk.availableBytes >= 0);
  assert.ok(first.device.disk.blockSizeBytes > 0);
  assert.ok(["NvidiaGpu", "CpuOnly", "Unknown"].includes(first.device.gpu.gpuSupportType));
  if (first.device.gpu.gpuSupportType !== "NvidiaGpu") {
    assert.ok(first.device.gpu.diagnostics.length > 0, "a non-NVIDIA answer must carry a diagnostic");
    assert.equal(first.device.gpu.devices.length, 0);
  }
  assert.match(first.device.capabilityDigest, DIGEST_PATTERN);
  assert.equal(first.environmentDigest, first.device.capabilityDigest);

  // The suite itself runs on Node, so this tool must be genuinely runnable.
  const nodeRecord = first.tools.find((entry) => entry.record.logicalId === "node").record;
  assert.equal(nodeRecord.statusType, "Runnable");
  assert.equal(nodeRecord.readinessType, "Ready");
  assert.equal(nodeRecord.availabilityType, "Ready");
  assert.equal(nodeRecord.runtimeProbeType, "Passed");
  assert.equal(nodeRecord.probeScopeType, "ReadOnly");
  assert.match(nodeRecord.executableDigest, DIGEST_PATTERN);
  assert.match(nodeRecord.revisionDigest, DIGEST_PATTERN);
  assert.match(nodeRecord.versionOutputDigest, DIGEST_PATTERN);
  assert.equal(nodeRecord.installAllowed, false);
  assert.equal(nodeRecord.overwriteAllowed, false);

  // Every other record must explain itself; nothing may be reported ready without a real run.
  for (const { record } of first.tools) {
    assert.ok(["Ready", "Unavailable", "Unknown"].includes(record.availabilityType));
    if (record.availabilityType === "Ready") {
      assert.equal(record.statusType, "Runnable");
      assert.equal(record.runtimeProbeType, "Passed");
    } else {
      assert.ok(record.diagnostics.length > 0, `${record.logicalId} must explain why it is not ready`);
    }
    if (record.executableDigest !== null) assert.match(record.executableDigest, DIGEST_PATTERN);
  }

  // DCC tools are recorded honestly: found and probed, or absent with a ToolMissing diagnostic.
  for (const identifier of ["blender", "houdini"]) {
    const record = first.tools.find((entry) => entry.record.logicalId === identifier).record;
    const missing = record.diagnostics.some((diagnostic) => diagnostic.code === "ToolMissing");
    if (missing) {
      assert.equal(record.availabilityType, "Unavailable");
      assert.equal(record.statusType, "ManualConfigRequired");
      assert.equal(record.version, null);
      assert.equal(record.executableDigest, null);
    } else {
      assert.equal(typeof record.version, "string");
      assert.match(record.executableDigest, DIGEST_PATTERN);
    }
  }

  // Reproducible identity: two consecutive runs must agree once timestamps are ignored.
  const firstRecord = createPublicReport(first, { includeMeasurementSamples: false });
  const secondRecord = createPublicReport(second, { includeMeasurementSamples: false });
  assert.equal(canonicalJson(stripGeneratedAt(firstRecord)), canonicalJson(stripGeneratedAt(secondRecord)));
  assert.equal(firstRecord.recordDigest, secondRecord.recordDigest);
  assert.equal(firstRecord.environmentDigest, secondRecord.environmentDigest);

  // With live samples included only the sample values may move; the identity may not.
  const firstWithSamples = createPublicReport(first);
  const secondWithSamples = createPublicReport(second);
  assert.equal(firstWithSamples.recordDigest, secondWithSamples.recordDigest);
  assert.equal(canonicalJson(stripMeasurementSamples(firstWithSamples)), canonicalJson(stripMeasurementSamples(secondWithSamples)));

  // A public record never locates this machine.
  assert.deepEqual(auditPublicRecord(firstRecord), []);
});

// ---------------------------------------------------------------------------------------------
// Positive case 2 - same-path executable replacement is always detected
// ---------------------------------------------------------------------------------------------

test("positive: replacing the executable behind an unchanged path changes the revision digest", async () => {
  const root = createTempRoot("revision");
  try {
    const binDirectory = path.join(root, "bin");
    mkdirSync(binDirectory);
    const toolPath = writeFakeTool(binDirectory, "fake-blender", fakeBlenderLines("3.6.5"));
    const descriptor = descriptorFromBuiltIn("blender", { searchNames: ["fake-blender"] });
    const probeOptions = {
      searchPaths: [binDirectory],
      usePathEnvironment: false,
      timeoutMs: 5000,
      smokeTimeoutMs: 10000,
    };

    const original = await probeTool(descriptor, probeOptions);
    assert.equal(original.record.version, "3.6.5");
    assert.equal(original.record.statusType, "Runnable");
    assert.equal(original.record.availabilityType, "Ready");
    assert.equal(original.local.executablePath, toolPath);

    const bindingPath = path.join(root, "private", "binding.json");
    const discoveryResult = await discoverEnvironment({ tools: [descriptor], ...probeOptions });
    const saved = saveLocalBinding(bindingPath, discoveryResult);
    assert.equal(saved.toolCount, 1);
    assert.ok(existsSync(bindingPath));
    const binding = loadLocalBinding(bindingPath);
    assert.equal(binding.tools[0].executableDigest, original.record.executableDigest);
    assert.equal(binding.tools[0].managementType, "UserManaged");
    assert.equal(detectBindingDrift(binding).statusType, "Unchanged");

    // Same path, same file name, same reported version - different bytes.
    writeFakeTool(binDirectory, "fake-blender", fakeBlenderLines("3.6.5", "revision two"));
    const rebuilt = await probeTool(descriptor, probeOptions);
    assert.equal(rebuilt.record.version, original.record.version);
    assert.notEqual(rebuilt.record.executableDigest, original.record.executableDigest);
    assert.notEqual(rebuilt.record.revisionDigest, original.record.revisionDigest);

    const rebuiltDrift = detectBindingDrift(binding);
    assert.equal(rebuiltDrift.statusType, "Drifted");
    assert.equal(rebuiltDrift.tools[0].driftType, "ExecutableChanged");
    assert.equal(rebuiltDrift.tools[0].currentDigest, rebuilt.record.executableDigest);

    // Same path, different version - still detected, and still runnable.
    writeFakeTool(binDirectory, "fake-blender", fakeBlenderLines("4.1.0"));
    const upgraded = await probeTool(descriptor, probeOptions);
    assert.equal(upgraded.record.version, "4.1.0");
    assert.notEqual(upgraded.record.executableDigest, rebuilt.record.executableDigest);
    assert.notEqual(upgraded.record.revisionDigest, rebuilt.record.revisionDigest);
    assert.equal(upgraded.record.availabilityType, "Ready");

    // A removed executable is reported as missing rather than silently reused.
    rmSync(toolPath, { force: true });
    const missingDrift = detectBindingDrift(binding);
    assert.equal(missingDrift.statusType, "Missing");
    assert.equal(missingDrift.tools[0].driftType, "Missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Positive case 3 - Subversion stays a read-only, user-managed binding
// ---------------------------------------------------------------------------------------------

test("positive: svn binding is read-only, user managed and never confirmed automatically", async () => {
  const spec = builtInToolSpecs.svn;
  assert.equal(spec.managementType, "UserManagedReadOnly");
  assert.equal(spec.installAllowed, false);
  assert.equal(spec.overwriteAllowed, false);
  assert.equal(spec.requiresUserConfirmation, true);
  assert.equal(spec.smokeTest, null, "svn must not get a runtime probe beyond the version query");
  assert.equal(spec.probePolicyType, "VersionOnly");
  assert.deepEqual([...spec.versionArgs].sort(), ["--quiet", "--version"]);
  for (const argument of spec.versionArgs) {
    assert.ok(["--version", "--quiet"].includes(argument), `svn probe arguments must stay read-only, saw ${argument}`);
  }

  const [probed] = await probeTools(["svn"], { timeoutMs: 20000 });
  const record = probed.record;
  assert.equal(record.managementType, "UserManagedReadOnly");
  assert.equal(record.installAllowed, false);
  assert.equal(record.overwriteAllowed, false);
  assert.equal(record.probeScopeType, "ReadOnly");
  assert.equal(record.probePolicyType, "VersionOnly");
  assert.notEqual(record.availabilityType, "Ready");

  const missing = record.diagnostics.some((diagnostic) => diagnostic.code === "ToolMissing");
  if (missing) {
    assert.equal(record.statusType, "ManualConfigRequired");
    assert.equal(record.availabilityType, "Unavailable");
    assert.equal(record.version, null);
    return;
  }

  assert.match(record.version, /^\d+\.\d+\.\d+$/);
  assert.equal(record.versionProbeType, "Passed");
  assert.equal(record.statusType, "VersionCompatible");
  assert.equal(record.readinessType, "ManualConfigRequired");
  assert.equal(record.availabilityType, "Unknown");
  assert.equal(record.runtimeProbeType, "NotDefined");
  assert.ok(record.diagnostics.some((diagnostic) => diagnostic.code === "UserConfirmationRequired"));
  assert.match(record.executableDigest, DIGEST_PATTERN);
});

// ---------------------------------------------------------------------------------------------
// Positive case 4 - the public record is path free, the private binding keeps the path
// ---------------------------------------------------------------------------------------------

test("positive: public record carries no machine path while the private binding keeps it", async () => {
  const root = createTempRoot("privacy");
  try {
    const result = await discoverEnvironment({
      tools: ["node", "git"],
      timeoutMs: 20000,
      smokeTimeoutMs: 30000,
      includeMeasurementSamples: false,
    });
    const record = createPublicReport(result);
    const serialised = JSON.stringify(record);

    assert.deepEqual(auditPublicRecord(record), []);
    assert.equal(/[A-Za-z]:[\\/]/.test(serialised), false, "no Windows drive path may appear");
    assert.equal(/\/(?:Users|home)\//.test(serialised), false, "no POSIX home path may appear");
    assert.equal(serialised.includes("executablePath"), false);
    assert.equal(serialised.includes("searchPaths"), false);
    for (const tool of record.tools) {
      assert.equal("executablePath" in tool, false);
      assert.equal(JSON.stringify(tool).includes(os.homedir()), false);
    }

    const bindingPath = path.join(root, "private", "binding.json");
    saveLocalBinding(bindingPath, result);
    assert.ok(existsSync(bindingPath));
    const binding = loadLocalBinding(bindingPath);
    const nodeBinding = binding.tools.find((tool) => tool.logicalId === "node");
    assert.equal(typeof nodeBinding.executablePath, "string");
    assert.ok(path.isAbsolute(nodeBinding.executablePath));
    assert.match(nodeBinding.executableDigest, DIGEST_PATTERN);
    assert.equal(nodeBinding.managementType, "UserManaged");
    assert.equal(binding.tools.length, record.tools.length);
    assert.ok(binding.searchTrace.searchPaths.length > 0);
    assert.equal(binding.searchTrace.pathEnvironmentUsed, true);

    // A binding may never be written inside a git working tree.
    assert.throws(() => saveLocalBinding(path.join(REPOSITORY_ROOT, "c02-forbidden-binding.json"), result), /git working tree/);
    assert.equal(existsSync(path.join(REPOSITORY_ROOT, "c02-forbidden-binding.json")), false);

    // A descriptor whose label tries to smuggle a local path is rejected outright.
    assert.throws(
      () => validateToolDescriptor({ ...builtInToolSpecs.node, displayName: os.homedir() }),
      /machine paths/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 1 - missing tool
// ---------------------------------------------------------------------------------------------

test("negative: a missing tool is unavailable and needs manual configuration", async () => {
  const root = createTempRoot("missing");
  try {
    const descriptor = descriptorFromBuiltIn("node", {
      logicalId: "absent-tool",
      displayName: "Absent tool",
      searchNames: ["maho-c02-absent-tool"],
    });
    const probed = await probeTool(descriptor, {
      searchPaths: [root],
      usePathEnvironment: false,
      timeoutMs: 1000,
    });
    const record = probed.record;

    assert.equal(record.statusType, "ManualConfigRequired");
    assert.equal(record.readinessType, "ManualConfigRequired");
    assert.equal(record.availabilityType, "Unavailable");
    assert.equal(record.version, null);
    assert.equal(record.executableDigest, null);
    assert.equal(record.versionProbeType, "NotRun");
    assert.equal(probed.local.executablePath, null);
    const toolMissing = record.diagnostics.find((diagnostic) => diagnostic.code === "ToolMissing");
    assert.ok(toolMissing, "a ToolMissing diagnostic is required");
    assert.equal(toolMissing.severityType, "Error");
    assert.equal(JSON.stringify(record).includes(root), false, "the diagnostic must not echo a local path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 2 - the version command hangs
// ---------------------------------------------------------------------------------------------

test("negative: a hanging version command times out and stays unknown", async () => {
  const root = createTempRoot("timeout");
  try {
    const binDirectory = path.join(root, "bin");
    mkdirSync(binDirectory);
    writeFakeTool(binDirectory, "slow-tool", hangingToolLines());
    const descriptor = descriptorFromBuiltIn("node", {
      logicalId: "slow-tool",
      displayName: "Slow tool",
      searchNames: ["slow-tool"],
      smokeTest: null,
    });

    const startedAt = Date.now();
    const probed = await probeTool(descriptor, {
      searchPaths: [binDirectory],
      usePathEnvironment: false,
      timeoutMs: 500,
      smokeTimeoutMs: 500,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 6000, `the probe must return promptly, took ${elapsedMs} ms`);
    assert.equal(probed.record.versionProbeType, "TimedOut");
    assert.equal(probed.record.statusType, "Installed");
    assert.equal(probed.record.readinessType, "ManualConfigRequired");
    assert.equal(probed.record.availabilityType, "Unknown");
    assert.notEqual(probed.record.availabilityType, "Ready");
    assert.equal(probed.record.version, null);
    assert.ok(probed.record.diagnostics.some((diagnostic) => diagnostic.code === "VersionCommandTimeout"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 3 - installed but version incompatible
// ---------------------------------------------------------------------------------------------

test("negative: an installed but too old version is incompatible and never ready", async () => {
  const root = createTempRoot("incompatible");
  try {
    const binDirectory = path.join(root, "bin");
    mkdirSync(binDirectory);
    writeFakeTool(binDirectory, "old-blender", fakeBlenderLines("3.0.1"));
    const descriptor = descriptorFromBuiltIn("blender", {
      searchNames: ["old-blender"],
      versionRange: ">=4.0.0",
    });

    const probed = await probeTool(descriptor, {
      searchPaths: [binDirectory],
      usePathEnvironment: false,
      timeoutMs: 5000,
      smokeTimeoutMs: 5000,
    });
    const record = probed.record;

    assert.equal(record.statusType, "Installed", "the file exists, so the install fact is still true");
    assert.equal(record.version, "3.0.1");
    assert.equal(record.versionProbeType, "Passed");
    assert.equal(record.versionCompatible, false);
    assert.equal(record.readinessType, "ManualConfigRequired");
    assert.equal(record.availabilityType, "Unavailable");
    assert.equal(record.runtimeProbeType, "Skipped", "an incompatible version must not be launched");
    const incompatible = record.diagnostics.find((diagnostic) => diagnostic.code === "VersionIncompatible");
    assert.ok(incompatible, "a VersionIncompatible diagnostic is required");
    assert.equal(incompatible.severityType, "Error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 4 - CPU only / unknown GPU
// ---------------------------------------------------------------------------------------------

test("negative: CPU-only and unknown GPU states carry diagnostics and are never ready", async () => {
  const cpuOnly = await probeDevice({
    gpuProbeRunner: async () => ({ statusType: "Missing", stdout: "", stderr: "" }),
  });
  assert.equal(cpuOnly.gpu.gpuSupportType, "CpuOnly");
  assert.equal(cpuOnly.gpu.devices.length, 0);
  assert.ok(cpuOnly.gpu.diagnostics.some((diagnostic) => diagnostic.code === "GpuProbeCommandMissing"));

  const noDevice = await probeDevice({
    gpuProbeRunner: async () => ({ statusType: "Ok", stdout: "", stderr: "" }),
  });
  assert.equal(noDevice.gpu.gpuSupportType, "CpuOnly");
  assert.ok(noDevice.gpu.diagnostics.some((diagnostic) => diagnostic.code === "GpuNoDeviceDetected"));

  const timedOut = await probeDevice({
    gpuProbeRunner: async () => ({ statusType: "TimedOut", stdout: "", stderr: "" }),
  });
  assert.equal(timedOut.gpu.gpuSupportType, "Unknown");
  assert.ok(timedOut.gpu.diagnostics.some((diagnostic) => diagnostic.code === "GpuProbeTimeout"));

  const unparsable = await probeDevice({
    gpuProbeRunner: async () => ({ statusType: "Ok", stdout: "not a csv row", stderr: "" }),
  });
  assert.equal(unparsable.gpu.gpuSupportType, "Unknown");
  assert.ok(unparsable.gpu.diagnostics.some((diagnostic) => diagnostic.code === "GpuProbeFailed"));

  const injected = await probeDevice({
    gpuProbeRunner: async () => ({ statusType: "Ok", stdout: "Example GPU, 1.2.3, 8192, 4096", stderr: "" }),
  });
  assert.equal(injected.gpu.gpuSupportType, "NvidiaGpu");
  assert.deepEqual(injected.gpu.devices, [
    { modelSummary: "Example GPU", driverVersion: "1.2.3", memoryTotalMib: 8192, memoryFreeMib: 4096 },
  ]);
  assert.deepEqual(injected.gpu.diagnostics, []);

  // The real probe on this machine must be honest in exactly the same way.
  const real = await probeDevice({ timeoutMs: 20000 });
  assert.ok(["NvidiaGpu", "CpuOnly", "Unknown"].includes(real.gpu.gpuSupportType));
  if (real.gpu.gpuSupportType !== "NvidiaGpu") {
    assert.ok(real.gpu.diagnostics.length > 0);
    assert.equal(real.gpu.devices.length, 0);
  } else {
    assert.ok(real.gpu.devices.length > 0);
    assert.equal(typeof real.gpu.devices[0].modelSummary, "string");
  }
});

// ---------------------------------------------------------------------------------------------
// Guards that keep the classifications honest
// ---------------------------------------------------------------------------------------------

test("guard: readiness fields reject a ready claim that no run supports", async () => {
  const result = await discoverEnvironment({ tools: ["node"], timeoutMs: 20000, smokeTimeoutMs: 30000 });
  const record = result.tools[0].record;
  assert.equal(record.availabilityType, "Ready");

  assert.throws(
    () => validateToolRecord({ ...record, statusType: "Installed", runtimeProbeType: "NotRun" }),
    /Ready/,
  );
  assert.throws(
    () => validateToolRecord({ ...record, statusType: "Runnable", runtimeProbeType: "Failed" }),
    /Runnable/,
  );
  assert.throws(
    () => validateToolRecord({ ...record, availabilityType: "Unknown" }),
    /Unknown/,
  );
  assert.throws(
    () => validateToolRecord({ ...record, installAllowed: true }),
    /must be false/,
  );
});

test("guard: version ranges match the documented grammar", () => {
  assert.equal(satisfiesVersionRange("3.6.5", ">=3.6.0"), true);
  assert.equal(satisfiesVersionRange("3.5.9", ">=3.6.0"), false);
  assert.equal(satisfiesVersionRange("4.2.0", ">=3.6.0 <5"), true);
  assert.equal(satisfiesVersionRange("5.0.0", ">=3.6.0 <5"), false);
  assert.equal(satisfiesVersionRange("3.6.2", "^3.6"), true);
  assert.equal(satisfiesVersionRange("4.0.0", "^3.6"), false);
  assert.equal(satisfiesVersionRange("3.6.9", "~3.6.5"), true);
  assert.equal(satisfiesVersionRange("3.7.0", "~3.6.5"), false);
  assert.equal(satisfiesVersionRange("2.56.1", "2.56"), true);
  assert.equal(satisfiesVersionRange("2.57.0", "2.56"), false);
  assert.equal(satisfiesVersionRange("1.15.5", ">=1.8.0"), true);
  assert.equal(satisfiesVersionRange("1.7.9", ">=1.8.0"), false);
  assert.equal(satisfiesVersionRange("20.5.278", ">=19.5.0"), true);
  assert.equal(satisfiesVersionRange("18.0.0", ">=19.5.0"), false);
  assert.equal(satisfiesVersionRange("3.6.5", ">=3.0 || <2"), true);
  assert.equal(satisfiesVersionRange("unknown", ">=1"), false);
});

test("guard: --search-paths accepts repeats and the platform path delimiter", () => {
  const pair = ["alpha", "beta"].join(path.delimiter);
  const repeated = parseArguments(["--tools", "node", "--search-paths", pair, "--search-paths", "gamma"]);
  assert.deepEqual(repeated.searchPaths, ["alpha", "beta", "gamma"], "repeated flags accumulate, the delimiter splits");
  assert.deepEqual(repeated.tools, ["node"]);

  const inline = parseArguments([`--search-paths=${["delta", "epsilon"].join(path.delimiter)}`]);
  assert.deepEqual(inline.searchPaths, ["delta", "epsilon"], "the inline form splits the same way");

  // Empty entries created by leading, trailing or doubled delimiters are dropped, not treated as paths.
  const padded = parseArguments(["--search-paths", `${path.delimiter}zeta${path.delimiter}${path.delimiter}`]);
  assert.deepEqual(padded.searchPaths, ["zeta"]);

  // The split follows the platform: Windows uses a semicolon, POSIX a colon.
  assert.equal(path.delimiter, process.platform === "win32" ? ";" : ":");
});
