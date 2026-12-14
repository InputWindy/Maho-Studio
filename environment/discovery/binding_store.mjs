// Two deliberately separate outputs of one discovery run.
//
//   1. PublicDiscoveryRecord - path free, reproducible, safe to attach to a task, a log or a
//      commit. It carries logical tool identities, versions, executable and revision digests,
//      an environment digest and status classifications. Nothing in it can locate this machine.
//   2. LocalPrivateBinding - written only to a caller supplied private directory. It is the only
//      artifact that knows where the executables actually live, and it is refused when the target
//      sits inside a git working tree.
//
// The public record is assembled through explicit allow-lists rather than by deleting fields, so a
// new private field on a probe result cannot leak by accident.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { canonicalJson, sha256FileSync } from "./digest.mjs";
import {
  DiscoveryValidationError,
  LOCAL_BINDING_SCHEMA_VERSION,
  PUBLIC_RECORD_SCHEMA_VERSION,
  aggregateAvailabilityType,
  assertNoMachinePaths,
  canonicalBindingText,
  computeBindingDigest,
  computePublicRecordDigest,
  createDiagnostic,
  diagnosticCodes,
  driftTypes,
  validateLocalBinding,
  validatePublicRecord,
} from "./schema.mjs";

/**
 * Project a device report into the public record.
 *
 * Live measurements (available memory, free disk, free VRAM) are kept only when
 * `includeMeasurementSamples` is true; identity, capacity and capability are always kept.
 */
export function projectPublicDevice(device, includeMeasurementSamples = true) {
  const memory = { totalBytes: device.memory.totalBytes };
  if (includeMeasurementSamples) memory.availableBytes = device.memory.availableBytes;
  const disk = {
    diskScopeType: device.disk.diskScopeType,
    totalBytes: device.disk.totalBytes,
    blockSizeBytes: device.disk.blockSizeBytes,
  };
  if (includeMeasurementSamples) disk.availableBytes = device.disk.availableBytes;
  const devices = device.gpu.devices.map((item) => {
    const projected = {
      modelSummary: item.modelSummary,
      driverVersion: item.driverVersion,
      memoryTotalMib: item.memoryTotalMib,
    };
    if (includeMeasurementSamples) projected.memoryFreeMib = item.memoryFreeMib;
    return projected;
  });
  return {
    cpu: { ...device.cpu },
    memory,
    disk,
    gpu: {
      gpuSupportType: device.gpu.gpuSupportType,
      devices,
      diagnostics: device.gpu.diagnostics,
    },
    capabilityDigest: device.capabilityDigest,
  };
}

/**
 * Build the public record from a discovery result.
 *
 * Throws when the projection still contains a machine path, a user name, a host name or a
 * private field name. This is the last gate before anything leaves the process.
 */
export function createPublicReport(discoveryResult, options = {}) {
  if (discoveryResult === null || typeof discoveryResult !== "object") {
    throw new DiscoveryValidationError("discoveryResult", "must be an object");
  }
  if (!Array.isArray(discoveryResult.tools)) {
    throw new DiscoveryValidationError("discoveryResult.tools", "must be an array");
  }
  const includeMeasurementSamples =
    options.includeMeasurementSamples === undefined
      ? discoveryResult.includeMeasurementSamples !== false
      : options.includeMeasurementSamples !== false;

  const tools = discoveryResult.tools
    .map((entry) => entry.record ?? entry)
    .sort((left, right) => (left.logicalId < right.logicalId ? -1 : left.logicalId > right.logicalId ? 1 : 0));

  const record = {
    schemaVersion: PUBLIC_RECORD_SCHEMA_VERSION,
    generatedAt: options.generatedAt ?? discoveryResult.generatedAt ?? new Date().toISOString(),
    environmentDigest: discoveryResult.environmentDigest ?? discoveryResult.device.capabilityDigest,
    availabilityType: aggregateAvailabilityType(tools),
    device: projectPublicDevice(discoveryResult.device, includeMeasurementSamples),
    tools,
  };
  record.recordDigest = computePublicRecordDigest(record);
  validatePublicRecord(record);
  assertNoMachinePaths(JSON.parse(JSON.stringify(record)), "publicRecord");
  return record;
}

/**
 * Refuse a binding path that sits inside a git working tree.
 *
 * A private binding is machine specific by design; committing one would publish local paths and a
 * local tool inventory. The check walks up from the target directory because the file itself does
 * not exist yet.
 */
export function assertPrivateLocation(bindingPath) {
  const resolvedPath = path.resolve(bindingPath);
  let directory = path.dirname(resolvedPath);
  for (;;) {
    if (existsSync(path.join(directory, ".git"))) {
      throw new DiscoveryValidationError(
        "bindingPath",
        `must not live inside a git working tree (${diagnosticCodes.bindingLocationNotPrivate}); pass a private directory outside the repository`,
      );
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return resolvedPath;
}

/**
 * Write the private binding to `bindingPath`.
 *
 * The file records, for every logical tool identity, the absolute executable path, its byte
 * digest, revision digest, verified version, verification time and management policy, plus the
 * local search trace and the device measurements that the public record deliberately omits.
 */
export function saveLocalBinding(bindingPath, discoveryResult) {
  if (discoveryResult === null || typeof discoveryResult !== "object" || !Array.isArray(discoveryResult.tools)) {
    throw new DiscoveryValidationError("discoveryResult", "must carry a tools array");
  }
  const resolvedPath = assertPrivateLocation(bindingPath);

  const binding = {
    bindingSchemaVersion: LOCAL_BINDING_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    environmentDigest: discoveryResult.environmentDigest ?? discoveryResult.device.capabilityDigest,
    tools: discoveryResult.tools.map((entry) => {
      const local = entry.local ?? entry;
      return {
        logicalId: local.logicalId,
        executablePath: local.executablePath ?? null,
        executableDigest: local.executableDigest ?? null,
        revisionDigest: local.revisionDigest ?? null,
        version: local.version ?? null,
        lastVerifiedAt: local.lastVerifiedAt,
        managementType: local.managementType,
        statusType: local.statusType,
        availabilityType: local.availabilityType,
        resolvedFromPathEnvironment: local.resolvedFromPathEnvironment === true,
      };
    }),
    searchTrace: {
      searchPaths: [...(discoveryResult.local?.searchPaths ?? [])],
      pathEnvironmentUsed: discoveryResult.local?.pathEnvironmentUsed === true,
      searchNames: [...(discoveryResult.local?.searchNames ?? [])],
    },
    device: {
      diskTargetDirectory: discoveryResult.local?.targetDirectory ?? null,
      cpuModelSummary: discoveryResult.device.cpu.modelSummary,
      memoryTotalBytes: discoveryResult.device.memory.totalBytes,
      memoryAvailableBytes: discoveryResult.device.memory.availableBytes,
      diskTotalBytes: discoveryResult.device.disk.totalBytes,
      diskAvailableBytes: discoveryResult.device.disk.availableBytes,
      gpuSupportType: discoveryResult.device.gpu.gpuSupportType,
    },
  };
  binding.bindingDigest = computeBindingDigest(binding);
  validateLocalBinding(binding);

  const text = `${canonicalBindingText(binding)}` + "\n";
  mkdirSync(path.dirname(resolvedPath), { recursive: true });
  writeFileSync(resolvedPath, text, { encoding: "utf8", mode: 0o600 });
  return { bindingPath: resolvedPath, toolCount: binding.tools.length, bytes: Buffer.byteLength(text, "utf8") };
}

/** Read and verify a private binding. The stored digest must match the stored content. */
export function loadLocalBinding(bindingPath) {
  const resolvedPath = path.resolve(bindingPath);
  const text = readFileSync(resolvedPath, "utf8");
  const parsed = JSON.parse(text);
  return validateLocalBinding(parsed, "localBinding");
}

/**
 * Compare a private binding with the files that are on disk right now.
 *
 * A fresh hash of the executable is compared with the recorded digest, so a same-path upgrade,
 * downgrade or plain re-build is reported as `ExecutableChanged` even when the version string is
 * identical.
 */
export function detectBindingDrift(binding) {
  const checkedAt = new Date().toISOString();
  const tools = binding.tools.map((tool) => {
    if (tool.executablePath === null || tool.executablePath === undefined) {
      return { logicalId: tool.logicalId, driftType: "NotRecorded", storedDigest: null, currentDigest: null };
    }
    if (!existsSync(tool.executablePath) || !isRegularFile(tool.executablePath)) {
      return {
        logicalId: tool.logicalId,
        driftType: "Missing",
        storedDigest: tool.executableDigest ?? null,
        currentDigest: null,
      };
    }
    let currentDigest = null;
    try {
      currentDigest = sha256FileSync(tool.executablePath);
    } catch {
      return {
        logicalId: tool.logicalId,
        driftType: "Missing",
        storedDigest: tool.executableDigest ?? null,
        currentDigest: null,
      };
    }
    const driftType =
      tool.executableDigest === null || tool.executableDigest === undefined
        ? "NotRecorded"
        : currentDigest === tool.executableDigest
          ? "Unchanged"
          : "ExecutableChanged";
    return { logicalId: tool.logicalId, driftType, storedDigest: tool.executableDigest ?? null, currentDigest };
  });

  let statusType = "Unchanged";
  if (tools.length === 0) statusType = "Empty";
  else if (tools.some((tool) => tool.driftType === "ExecutableChanged")) statusType = "Drifted";
  else if (tools.some((tool) => tool.driftType === "Missing" || tool.driftType === "NotRecorded")) statusType = "Missing";
  return { statusType, checkedAt, tools };
}

/** Describe drift as a public, path free diagnostic list. */
export function describeBindingDrift(drift) {
  const diagnostics = [];
  for (const tool of drift.tools) {
    if (tool.driftType === "Unchanged") continue;
    const changed = tool.driftType === "ExecutableChanged";
    diagnostics.push(
      createDiagnostic(
        changed ? diagnosticCodes.executableRevisionChanged : diagnosticCodes.toolMissing,
        changed ? "Warning" : "Error",
        changed
          ? `The executable recorded for ${tool.logicalId} no longer matches its recorded digest; re-probe before reusing the binding.`
          : `The executable recorded for ${tool.logicalId} is no longer readable at its recorded location; re-probe before reusing the binding.`,
      ),
    );
  }
  return diagnostics;
}

function isRegularFile(candidatePath) {
  try {
    return statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

/** Canonical, human readable text of a public record, for `--public-out`. */
export function publicRecordText(record) {
  return `${canonicalJson(record, { space: 2 })}\n`;
}

export { driftTypes };
