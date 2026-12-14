// Data structures, enumerations and validators for the read-only discovery layer.
//
// Naming follows the frozen `studio.operator/1.0` protocol in three ways that matter for review:
//   * classification fields end with `Type` and use a closed value set defined here;
//   * diagnostics carry { code, severityType, message };
//   * every record that crosses a boundary is validated before it is used or written.
//
// The public record is treated as hostile output: validators reject it when any machine path,
// user name, host name or private key name appears anywhere inside it.

import { DIGEST_PATTERN, canonicalJson, digestOfValue } from "./digest.mjs";
import { assertVersionRange } from "./version_range.mjs";

export const DISCOVERY_SCHEMA_VERSION = "studio.discovery/1.0";
export const PUBLIC_RECORD_SCHEMA_VERSION = "studio.discovery.public/1.0";
export const LOCAL_BINDING_SCHEMA_VERSION = "studio.discovery.binding/1.0";

export const DEFAULT_PROBE_TIMEOUT_MS = 15000;
export const DEFAULT_SMOKE_TIMEOUT_MS = 90000;
export const MIN_PROBE_TIMEOUT_MS = 100;
export const MAX_PROBE_TIMEOUT_MS = 600000;

export const toolTypeValues = Object.freeze(["DccTool", "VersionControl", "LanguageRuntime", "BuildTool", "GenericTool"]);
export const probeStatusTypes = Object.freeze(["Installed", "VersionCompatible", "Runnable", "ManualConfigRequired"]);
export const readinessTypes = Object.freeze(["Ready", "ManualConfigRequired", "Unverified"]);
export const availabilityTypes = Object.freeze(["Ready", "Unavailable", "Unknown"]);
export const managementTypes = Object.freeze(["UserManaged", "UserManagedReadOnly"]);
export const probeScopeTypes = Object.freeze(["ReadOnly"]);
export const probePolicyTypes = Object.freeze(["VersionOnly", "VersionAndSmokeTest"]);
export const versionProbeTypes = Object.freeze(["Passed", "Failed", "TimedOut", "NotRun"]);
export const runtimeProbeTypes = Object.freeze(["Passed", "Failed", "TimedOut", "NotDefined", "NotRun", "Skipped"]);
export const gpuSupportTypes = Object.freeze(["NvidiaGpu", "CpuOnly", "Unknown"]);
export const diskScopeTypes = Object.freeze(["WorkingDirectory", "ExplicitTarget"]);
export const severityTypes = Object.freeze(["Info", "Warning", "Error"]);
export const processStatusTypes = Object.freeze(["Ok", "Missing", "PermissionDenied", "TimedOut", "Failed"]);
export const driftTypes = Object.freeze(["Unchanged", "ExecutableChanged", "Missing", "NotRecorded"]);
export const bindingDriftStatusTypes = Object.freeze(["Unchanged", "Drifted", "Missing", "Empty"]);

export const diagnosticCodes = Object.freeze({
  toolMissing: "ToolMissing",
  executablePermissionDenied: "ExecutablePermissionDenied",
  executableDigestUnavailable: "ExecutableDigestUnavailable",
  versionCommandTimeout: "VersionCommandTimeout",
  versionCommandFailed: "VersionCommandFailed",
  versionParseFailed: "VersionParseFailed",
  versionIncompatible: "VersionIncompatible",
  smokeTestFailed: "SmokeTestFailed",
  smokeTestTimeout: "SmokeTestTimeout",
  smokeTestNotDefined: "SmokeTestNotDefined",
  userConfirmationRequired: "UserConfirmationRequired",
  gpuProbeCommandMissing: "GpuProbeCommandMissing",
  gpuProbeTimeout: "GpuProbeTimeout",
  gpuProbeFailed: "GpuProbeFailed",
  gpuNoDeviceDetected: "GpuNoDeviceDetected",
  diskProbeFailed: "DiskProbeFailed",
  executableRevisionChanged: "ExecutableRevisionChanged",
  bindingDigestMismatch: "BindingDigestMismatch",
  bindingLocationNotPrivate: "BindingLocationNotPrivate",
});

export class DiscoveryValidationError extends Error {
  constructor(pointer, message) {
    super(`${pointer}: ${message}`);
    this.name = "DiscoveryValidationError";
    this.pointer = pointer;
  }
}

function fail(pointer, message) {
  throw new DiscoveryValidationError(pointer, message);
}

// ---------------------------------------------------------------------------------------------
// Machine path detection
// ---------------------------------------------------------------------------------------------

const MACHINE_PATH_PATTERNS = Object.freeze([
  { label: "driveLetter", pattern: /(^|[\s"'([{=,:;])[A-Za-z]:[\\/]/ },
  { label: "uncShare", pattern: /\\\\[A-Za-z0-9._$-]+\\[A-Za-z0-9._$-]+/ },
  { label: "windowsUserProfile", pattern: /[\\]Users[\\][A-Za-z0-9._-]+/i },
  { label: "posixUserHome", pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+/ },
  { label: "posixSystemRoot", pattern: /\/(?:usr|opt|etc|var|Library|Applications|System)\/[A-Za-z0-9._-]+/ },
  { label: "homeShortcut", pattern: /(^|[\s"'([{=,:;])~[\\/]/ },
  { label: "posixAbsolute", pattern: /(^|[\s"'([{=,:;])\/(?:[A-Za-z0-9._-]+\/)+/ },
]);

const PRIVATE_KEY_PATTERN = /(executablepath|searchpath|searchpaths|homedirectory|homedir|username|hostname|targetdirectory|credential|password|token|bindings?path)/i;

/**
 * Find every string in a JSON value that looks like a machine absolute path.
 *
 * Returns JSON pointers only - never the offending text - so an error message cannot itself
 * leak the path it is complaining about.
 */
export function findMachinePathLeaks(value, pointer = "") {
  const leaks = [];
  const visit = (node, at) => {
    if (typeof node === "string") {
      for (const { label, pattern } of MACHINE_PATH_PATTERNS) {
        if (pattern.test(node)) leaks.push({ pointer: at === "" ? "$" : at, label });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${at}[${index}]`));
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        const childPointer = at === "" ? key : `${at}.${key}`;
        if (PRIVATE_KEY_PATTERN.test(key)) leaks.push({ pointer: childPointer, label: "privateKeyName" });
        visit(child, childPointer);
      }
    }
  };
  visit(value, pointer);
  return leaks;
}

/** Throw when a value contains a machine path or a private key name. */
export function assertNoMachinePaths(value, pointer = "record") {
  const leaks = findMachinePathLeaks(value);
  if (leaks.length > 0) {
    const summary = leaks
      .slice(0, 5)
      .map((leak) => `${leak.pointer} (${leak.label})`)
      .join(", ");
    fail(pointer, `must not contain machine paths or private fields; found ${leaks.length}: ${summary}`);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------------------------

function expectObject(value, pointer) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(pointer, "must be an object");
  return value;
}

function expectString(value, pointer, options = {}) {
  if (typeof value !== "string") fail(pointer, "must be a string");
  if (options.allowEmpty !== true && value.length === 0) fail(pointer, "must not be empty");
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    fail(pointer, `must be at most ${options.maxLength} characters`);
  }
  if (options.pattern !== undefined && !options.pattern.test(value)) fail(pointer, `must match ${options.pattern}`);
  return value;
}

function expectOptionalString(value, pointer, options = {}) {
  if (value === null || value === undefined) return null;
  return expectString(value, pointer, options);
}

function expectInteger(value, pointer, options = {}) {
  if (!Number.isInteger(value)) fail(pointer, "must be an integer");
  if (options.minimum !== undefined && value < options.minimum) fail(pointer, `must be >= ${options.minimum}`);
  if (options.maximum !== undefined && value > options.maximum) fail(pointer, `must be <= ${options.maximum}`);
  return value;
}

function expectOptionalByteCount(value, pointer) {
  if (value === null || value === undefined) return null;
  return expectInteger(value, pointer, { minimum: 0 });
}

function expectBoolean(value, pointer) {
  if (typeof value !== "boolean") fail(pointer, "must be a boolean");
  return value;
}

function expectEnum(value, pointer, values) {
  if (!values.includes(value)) fail(pointer, `must be one of ${values.join(", ")}`);
  return value;
}

function expectDigest(value, pointer) {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) fail(pointer, "must be a sha256: digest");
  return value;
}

function expectOptionalDigest(value, pointer) {
  if (value === null || value === undefined) return null;
  return expectDigest(value, pointer);
}

function expectStringArray(value, pointer, options = {}) {
  if (!Array.isArray(value)) fail(pointer, "must be an array");
  if (options.minItems !== undefined && value.length < options.minItems) fail(pointer, `must contain at least ${options.minItems} item(s)`);
  return value.map((item, index) => expectString(item, `${pointer}[${index}]`, options));
}

function expectIsoTimestamp(value, pointer) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) fail(pointer, "must be an ISO-8601 timestamp");
  return value;
}

// ---------------------------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------------------------

/** Build a validated diagnostic. Messages must never carry a local path. */
export function createDiagnostic(code, severityType, message) {
  const diagnostic = {
    code: expectString(code, "diagnostic.code", { pattern: /^[A-Za-z][A-Za-z0-9]{1,63}$/ }),
    severityType: expectEnum(severityType, "diagnostic.severityType", severityTypes),
    message: expectString(message, "diagnostic.message", { maxLength: 600 }),
  };
  assertNoMachinePaths(diagnostic.message, "diagnostic.message");
  return diagnostic;
}

export function validateDiagnostic(value, pointer = "diagnostic") {
  const diagnostic = expectObject(value, pointer);
  return createDiagnostic(diagnostic.code, diagnostic.severityType, diagnostic.message);
}

export function validateDiagnostics(value, pointer = "diagnostics") {
  if (!Array.isArray(value)) fail(pointer, "must be an array");
  return value.map((item, index) => validateDiagnostic(item, `${pointer}[${index}]`));
}

// ---------------------------------------------------------------------------------------------
// Tool descriptors and discovery options
// ---------------------------------------------------------------------------------------------

const LOGICAL_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

/**
 * Validate one tool descriptor and return a normalised copy.
 *
 * `installAllowed` and `overwriteAllowed` may only ever be false: the discovery layer is a
 * read-only observer, so a descriptor that asks to install or overwrite is rejected outright.
 */
export function validateToolDescriptor(input, pointer = "toolDescriptor") {
  const value = expectObject(input, pointer);
  const logicalId = expectString(value.logicalId, `${pointer}.logicalId`, { pattern: LOGICAL_ID_PATTERN });
  const toolType = expectEnum(value.toolType === undefined ? "GenericTool" : value.toolType, `${pointer}.toolType`, toolTypeValues);
  const displayName =
    value.displayName === undefined ? logicalId : expectString(value.displayName, `${pointer}.displayName`, { maxLength: 120 });
  assertNoMachinePaths(displayName, `${pointer}.displayName`);

  const searchNames = expectStringArray(value.searchNames, `${pointer}.searchNames`, { minItems: 1, maxLength: 120 });
  searchNames.forEach((name, index) => {
    if (/[\\/]/.test(name)) fail(`${pointer}.searchNames[${index}]`, "must be a bare executable name; search paths belong in searchPaths");
  });

  const versionArgs = value.versionArgs === undefined ? ["--version"] : expectStringArray(value.versionArgs, `${pointer}.versionArgs`);

  let versionRegex = null;
  if (value.versionRegex !== undefined && value.versionRegex !== null) {
    versionRegex = expectString(value.versionRegex, `${pointer}.versionRegex`, { maxLength: 400 });
    try {
      new RegExp(versionRegex);
    } catch (error) {
      fail(`${pointer}.versionRegex`, `is not a valid regular expression: ${error.message}`);
    }
  }

  const versionRange = expectOptionalString(value.versionRange, `${pointer}.versionRange`, { maxLength: 200 });
  if (versionRange !== null) {
    try {
      assertVersionRange(versionRange);
    } catch (error) {
      fail(`${pointer}.versionRange`, error.message);
    }
  }

  let smokeTest = null;
  if (value.smokeTest !== undefined && value.smokeTest !== null) {
    const smoke = expectObject(value.smokeTest, `${pointer}.smokeTest`);
    const args = expectStringArray(smoke.args === undefined ? [] : smoke.args, `${pointer}.smokeTest.args`);
    const expectMarker = expectOptionalString(smoke.expectMarker, `${pointer}.smokeTest.expectMarker`, { maxLength: 200 });
    const timeoutMs =
      smoke.timeoutMs === undefined || smoke.timeoutMs === null
        ? null
        : expectInteger(smoke.timeoutMs, `${pointer}.smokeTest.timeoutMs`, { minimum: MIN_PROBE_TIMEOUT_MS, maximum: MAX_PROBE_TIMEOUT_MS });
    smokeTest = { args, expectMarker, timeoutMs };
  }

  const managementType = expectEnum(
    value.managementType === undefined ? "UserManaged" : value.managementType,
    `${pointer}.managementType`,
    managementTypes,
  );
  const requiresUserConfirmation =
    value.requiresUserConfirmation === undefined ? managementType === "UserManagedReadOnly" : expectBoolean(value.requiresUserConfirmation, `${pointer}.requiresUserConfirmation`);

  for (const key of ["installAllowed", "overwriteAllowed"]) {
    if (value[key] === undefined) continue;
    expectBoolean(value[key], `${pointer}.${key}`);
    if (value[key] !== false) fail(`${pointer}.${key}`, "must be false: discovery never installs or overwrites software");
  }

  return Object.freeze({
    logicalId,
    toolType,
    displayName,
    searchNames: Object.freeze([...searchNames]),
    versionArgs: Object.freeze([...versionArgs]),
    versionRegex,
    versionRange,
    smokeTest: smokeTest === null ? null : Object.freeze(smokeTest),
    managementType,
    requiresUserConfirmation,
    installAllowed: false,
    overwriteAllowed: false,
    probePolicyType: smokeTest === null ? "VersionOnly" : "VersionAndSmokeTest",
  });
}

/** Validate discovery options; returns a normalised copy that the probes can consume directly. */
export function validateDiscoveryOptions(options = {}) {
  const value = expectObject(options, "options");
  const tools = value.tools === undefined ? [] : value.tools;
  if (!Array.isArray(tools)) fail("options.tools", "must be an array of tool identifiers or descriptors");
  const normalisedTools = tools.map((entry, index) => {
    if (typeof entry === "string") return expectString(entry, `options.tools[${index}]`, { pattern: LOGICAL_ID_PATTERN });
    return validateToolDescriptor(entry, `options.tools[${index}]`);
  });

  const searchPaths = value.searchPaths === undefined ? [] : expectStringArray(value.searchPaths, "options.searchPaths", { maxLength: 1024 });
  const usePathEnvironment = value.usePathEnvironment === undefined ? true : expectBoolean(value.usePathEnvironment, "options.usePathEnvironment");
  if (searchPaths.length === 0 && usePathEnvironment !== true) {
    fail("options.searchPaths", "must contain at least one directory when the PATH environment is not searched");
  }

  const timeoutMs =
    value.timeoutMs === undefined
      ? DEFAULT_PROBE_TIMEOUT_MS
      : expectInteger(value.timeoutMs, "options.timeoutMs", { minimum: MIN_PROBE_TIMEOUT_MS, maximum: MAX_PROBE_TIMEOUT_MS });
  const smokeTimeoutMs =
    value.smokeTimeoutMs === undefined
      ? DEFAULT_SMOKE_TIMEOUT_MS
      : expectInteger(value.smokeTimeoutMs, "options.smokeTimeoutMs", { minimum: MIN_PROBE_TIMEOUT_MS, maximum: MAX_PROBE_TIMEOUT_MS });
  const targetDirectory = expectOptionalString(value.targetDirectory, "options.targetDirectory", { maxLength: 1024 });
  const includeMeasurementSamples =
    value.includeMeasurementSamples === undefined ? true : expectBoolean(value.includeMeasurementSamples, "options.includeMeasurementSamples");

  return {
    tools: normalisedTools,
    searchPaths,
    usePathEnvironment,
    timeoutMs,
    smokeTimeoutMs,
    targetDirectory,
    includeMeasurementSamples,
    gpuProbeRunner: typeof value.gpuProbeRunner === "function" ? value.gpuProbeRunner : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Device report
// ---------------------------------------------------------------------------------------------

export function validateDeviceReport(report, pointer = "device") {
  const value = expectObject(report, pointer);
  const cpu = expectObject(value.cpu, `${pointer}.cpu`);
  expectString(cpu.platformType, `${pointer}.cpu.platformType`, { maxLength: 40 });
  expectString(cpu.architectureType, `${pointer}.cpu.architectureType`, { maxLength: 40 });
  expectInteger(cpu.logicalCoreCount, `${pointer}.cpu.logicalCoreCount`, { minimum: 1 });
  expectString(cpu.modelSummary, `${pointer}.cpu.modelSummary`, { maxLength: 200 });
  expectString(cpu.operatingSystemRelease, `${pointer}.cpu.operatingSystemRelease`, { maxLength: 120, allowEmpty: true });
  expectString(cpu.runtimeVersion, `${pointer}.cpu.runtimeVersion`, { maxLength: 40 });

  const memory = expectObject(value.memory, `${pointer}.memory`);
  expectOptionalByteCount(memory.totalBytes, `${pointer}.memory.totalBytes`);
  expectOptionalByteCount(memory.availableBytes, `${pointer}.memory.availableBytes`);

  const disk = expectObject(value.disk, `${pointer}.disk`);
  expectEnum(disk.diskScopeType, `${pointer}.disk.diskScopeType`, diskScopeTypes);
  expectOptionalByteCount(disk.totalBytes, `${pointer}.disk.totalBytes`);
  expectOptionalByteCount(disk.availableBytes, `${pointer}.disk.availableBytes`);
  expectOptionalByteCount(disk.blockSizeBytes, `${pointer}.disk.blockSizeBytes`);

  const gpu = expectObject(value.gpu, `${pointer}.gpu`);
  expectEnum(gpu.gpuSupportType, `${pointer}.gpu.gpuSupportType`, gpuSupportTypes);
  if (!Array.isArray(gpu.devices)) fail(`${pointer}.gpu.devices`, "must be an array");
  gpu.devices.forEach((device, index) => {
    const item = expectObject(device, `${pointer}.gpu.devices[${index}]`);
    expectString(item.modelSummary, `${pointer}.gpu.devices[${index}].modelSummary`, { maxLength: 200 });
    expectString(item.driverVersion, `${pointer}.gpu.devices[${index}].driverVersion`, { maxLength: 80, allowEmpty: true });
    expectOptionalByteCount(item.memoryTotalMib, `${pointer}.gpu.devices[${index}].memoryTotalMib`);
    expectOptionalByteCount(item.memoryFreeMib, `${pointer}.gpu.devices[${index}].memoryFreeMib`);
  });
  validateDiagnostics(gpu.diagnostics, `${pointer}.gpu.diagnostics`);
  validateDiagnostics(value.diagnostics ?? [], `${pointer}.diagnostics`);

  if (value.capabilityDigest !== undefined) expectDigest(value.capabilityDigest, `${pointer}.capabilityDigest`);
  assertNoMachinePaths(value, pointer);
  return value;
}

/** Stable projection of a device report: identity and capacity, never a live measurement. */
export function deviceCapabilityProjection(report) {
  const value = expectObject(report, "device");
  return {
    cpu: {
      platformType: value.cpu.platformType,
      architectureType: value.cpu.architectureType,
      logicalCoreCount: value.cpu.logicalCoreCount,
      modelSummary: value.cpu.modelSummary,
      operatingSystemRelease: value.cpu.operatingSystemRelease,
      runtimeVersion: value.cpu.runtimeVersion,
    },
    memoryTotalBytes: value.memory.totalBytes,
    diskTotalBytes: value.disk.totalBytes,
    gpu: {
      gpuSupportType: value.gpu.gpuSupportType,
      devices: value.gpu.devices.map((device) => ({
        modelSummary: device.modelSummary,
        driverVersion: device.driverVersion,
        memoryTotalMib: device.memoryTotalMib,
      })),
    },
  };
}

export function computeDeviceCapabilityDigest(report) {
  return digestOfValue(deviceCapabilityProjection(report));
}

// ---------------------------------------------------------------------------------------------
// Public tool records and readiness derivation
// ---------------------------------------------------------------------------------------------

/**
 * Derive the three readiness fields from the evidence that was actually gathered.
 *
 * `statusType` is the deepest verified fact. `readinessType` says whether the tool may be used
 * right now. `availabilityType` is the protocol value. "Ready" is only ever produced by an
 * executed smoke test that exited 0 inside its timeout, so a file that merely exists, a version
 * that merely parses, a timeout and an unknown state can never be reported as ready.
 */
export function deriveToolReadiness(input) {
  const installed = input.executableInstalled === true;
  const versionProbeType = input.versionProbeType ?? "NotRun";
  const versionParsed = input.versionParsed === true;
  const versionCompatible = input.versionCompatible === undefined ? null : input.versionCompatible;
  const runtimeProbeType = input.runtimeProbeType ?? "NotRun";
  const requiresUserConfirmation = input.requiresUserConfirmation === true;

  if (!installed) {
    return { statusType: "ManualConfigRequired", readinessType: "ManualConfigRequired", availabilityType: "Unavailable" };
  }
  if (versionProbeType === "TimedOut") {
    return { statusType: "Installed", readinessType: "ManualConfigRequired", availabilityType: "Unknown" };
  }
  if (versionProbeType !== "Passed" || !versionParsed) {
    return { statusType: "Installed", readinessType: "ManualConfigRequired", availabilityType: "Unavailable" };
  }
  if (versionCompatible === false) {
    return { statusType: "Installed", readinessType: "ManualConfigRequired", availabilityType: "Unavailable" };
  }
  if (requiresUserConfirmation) {
    return { statusType: "VersionCompatible", readinessType: "ManualConfigRequired", availabilityType: "Unknown" };
  }
  if (runtimeProbeType === "Passed") {
    return { statusType: "Runnable", readinessType: "Ready", availabilityType: "Ready" };
  }
  if (runtimeProbeType === "Failed") {
    return { statusType: "VersionCompatible", readinessType: "ManualConfigRequired", availabilityType: "Unavailable" };
  }
  if (runtimeProbeType === "TimedOut") {
    return { statusType: "VersionCompatible", readinessType: "ManualConfigRequired", availabilityType: "Unknown" };
  }
  return { statusType: "VersionCompatible", readinessType: "Unverified", availabilityType: "Unknown" };
}

/** Aggregate per-tool availability into a single protocol availability value. */
export function aggregateAvailabilityType(records) {
  if (!Array.isArray(records) || records.length === 0) return "Unknown";
  if (records.some((record) => record.availabilityType === "Unavailable")) return "Unavailable";
  if (records.some((record) => record.availabilityType === "Unknown")) return "Unknown";
  return "Ready";
}

const PUBLIC_TOOL_FIELDS = Object.freeze([
  "logicalId",
  "toolType",
  "displayName",
  "version",
  "versionRange",
  "versionCompatible",
  "versionProbeType",
  "runtimeProbeType",
  "probePolicyType",
  "managementType",
  "installAllowed",
  "overwriteAllowed",
  "executableDigest",
  "revisionDigest",
  "versionOutputDigest",
  "environmentDigest",
  "statusType",
  "readinessType",
  "availabilityType",
]);

export function validateToolRecord(record, pointer = "toolRecord") {
  const value = expectObject(record, pointer);
  for (const key of PUBLIC_TOOL_FIELDS) {
    if (!(key in value)) fail(`${pointer}.${key}`, "is required");
  }
  expectString(value.logicalId, `${pointer}.logicalId`, { pattern: LOGICAL_ID_PATTERN });
  expectEnum(value.toolType, `${pointer}.toolType`, toolTypeValues);
  expectString(value.displayName, `${pointer}.displayName`, { maxLength: 120 });
  expectOptionalString(value.version, `${pointer}.version`, { maxLength: 120 });
  expectOptionalString(value.versionRange, `${pointer}.versionRange`, { maxLength: 200 });
  if (value.versionCompatible !== null) expectBoolean(value.versionCompatible, `${pointer}.versionCompatible`);
  expectEnum(value.versionProbeType, `${pointer}.versionProbeType`, versionProbeTypes);
  expectEnum(value.runtimeProbeType, `${pointer}.runtimeProbeType`, runtimeProbeTypes);
  expectEnum(value.probePolicyType, `${pointer}.probePolicyType`, probePolicyTypes);
  expectEnum(value.managementType, `${pointer}.managementType`, managementTypes);
  expectBoolean(value.installAllowed, `${pointer}.installAllowed`);
  expectBoolean(value.overwriteAllowed, `${pointer}.overwriteAllowed`);
  if (value.installAllowed !== false) fail(`${pointer}.installAllowed`, "must be false");
  if (value.overwriteAllowed !== false) fail(`${pointer}.overwriteAllowed`, "must be false");
  expectOptionalDigest(value.executableDigest, `${pointer}.executableDigest`);
  expectOptionalDigest(value.revisionDigest, `${pointer}.revisionDigest`);
  expectOptionalDigest(value.versionOutputDigest, `${pointer}.versionOutputDigest`);
  expectDigest(value.environmentDigest, `${pointer}.environmentDigest`);
  expectEnum(value.statusType, `${pointer}.statusType`, probeStatusTypes);
  expectEnum(value.readinessType, `${pointer}.readinessType`, readinessTypes);
  expectEnum(value.availabilityType, `${pointer}.availabilityType`, availabilityTypes);

  if (value.probeScopeType !== undefined) expectEnum(value.probeScopeType, `${pointer}.probeScopeType`, probeScopeTypes);
  validateDiagnostics(value.diagnostics, `${pointer}.diagnostics`);

  if (value.availabilityType === "Ready" && (value.statusType !== "Runnable" || value.readinessType !== "Ready")) {
    fail(`${pointer}.availabilityType`, 'may only be "Ready" when statusType is "Runnable" and readinessType is "Ready"');
  }
  if (value.statusType === "Runnable" && value.runtimeProbeType !== "Passed") {
    fail(`${pointer}.statusType`, 'may only be "Runnable" when runtimeProbeType is "Passed"');
  }
  if (value.availabilityType === "Unknown" && value.statusType === "Runnable") {
    fail(`${pointer}.availabilityType`, 'must not be "Unknown" for a runnable tool');
  }
  assertNoMachinePaths(value, pointer);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Public discovery record
// ---------------------------------------------------------------------------------------------

/** Drop timestamps and live measurements; what remains is the reproducible identity of a run. */
export function stableRecordProjection(record) {
  const value = expectObject(record, "record");
  const projection = {
    schemaVersion: value.schemaVersion,
    environmentDigest: value.environmentDigest,
    availabilityType: value.availabilityType,
    device: {
      cpu: value.device?.cpu,
      memory: { totalBytes: value.device?.memory?.totalBytes ?? null },
      disk: {
        diskScopeType: value.device?.disk?.diskScopeType,
        totalBytes: value.device?.disk?.totalBytes ?? null,
        blockSizeBytes: value.device?.disk?.blockSizeBytes ?? null,
      },
      gpu: {
        gpuSupportType: value.device?.gpu?.gpuSupportType,
        devices: (value.device?.gpu?.devices ?? []).map((device) => ({
          modelSummary: device.modelSummary,
          driverVersion: device.driverVersion,
          memoryTotalMib: device.memoryTotalMib,
        })),
        diagnostics: value.device?.gpu?.diagnostics ?? [],
      },
      capabilityDigest: value.device?.capabilityDigest,
    },
    tools: (value.tools ?? []).map((tool) => {
      const copy = {};
      for (const key of PUBLIC_TOOL_FIELDS) copy[key] = tool[key];
      copy.probeScopeType = tool.probeScopeType;
      copy.diagnostics = tool.diagnostics;
      return copy;
    }),
  };
  return projection;
}

export function computePublicRecordDigest(record) {
  return digestOfValue(stableRecordProjection(record));
}

export function validatePublicRecord(record, pointer = "publicRecord") {
  const value = expectObject(record, pointer);
  if (value.schemaVersion !== PUBLIC_RECORD_SCHEMA_VERSION) {
    fail(`${pointer}.schemaVersion`, `must be "${PUBLIC_RECORD_SCHEMA_VERSION}"`);
  }
  expectIsoTimestamp(value.generatedAt, `${pointer}.generatedAt`);
  expectDigest(value.environmentDigest, `${pointer}.environmentDigest`);
  expectEnum(value.availabilityType, `${pointer}.availabilityType`, availabilityTypes);
  expectDigest(value.recordDigest, `${pointer}.recordDigest`);
  validateDeviceReport(value.device, `${pointer}.device`);
  if (!Array.isArray(value.tools)) fail(`${pointer}.tools`, "must be an array");
  value.tools.forEach((tool, index) => validateToolRecord(tool, `${pointer}.tools[${index}]`));

  const identifiers = value.tools.map((tool) => tool.logicalId);
  const sorted = [...identifiers].sort();
  if (identifiers.join("\u0000") !== sorted.join("\u0000")) fail(`${pointer}.tools`, "must be sorted by logicalId");
  if (new Set(identifiers).size !== identifiers.length) fail(`${pointer}.tools`, "must not repeat a logicalId");
  if (value.availabilityType !== aggregateAvailabilityType(value.tools)) {
    fail(`${pointer}.availabilityType`, "must equal the aggregate of its tool records");
  }
  if (value.recordDigest !== computePublicRecordDigest(value)) {
    fail(`${pointer}.recordDigest`, "does not match the stable projection of this record");
  }
  assertNoMachinePaths(value, pointer);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Local private binding
// ---------------------------------------------------------------------------------------------

export function validateLocalBinding(binding, pointer = "localBinding") {
  const value = expectObject(binding, pointer);
  if (value.bindingSchemaVersion !== LOCAL_BINDING_SCHEMA_VERSION) {
    fail(`${pointer}.bindingSchemaVersion`, `must be "${LOCAL_BINDING_SCHEMA_VERSION}"`);
  }
  expectIsoTimestamp(value.savedAt, `${pointer}.savedAt`);
  expectDigest(value.environmentDigest, `${pointer}.environmentDigest`);
  expectDigest(value.bindingDigest, `${pointer}.bindingDigest`);

  if (!Array.isArray(value.tools)) fail(`${pointer}.tools`, "must be an array");
  value.tools.forEach((tool, index) => {
    const item = expectObject(tool, `${pointer}.tools[${index}]`);
    expectString(item.logicalId, `${pointer}.tools[${index}].logicalId`, { pattern: LOGICAL_ID_PATTERN });
    expectOptionalString(item.executablePath, `${pointer}.tools[${index}].executablePath`, { maxLength: 4096 });
    expectOptionalDigest(item.executableDigest, `${pointer}.tools[${index}].executableDigest`);
    expectOptionalDigest(item.revisionDigest, `${pointer}.tools[${index}].revisionDigest`);
    expectOptionalString(item.version, `${pointer}.tools[${index}].version`, { maxLength: 120 });
    expectIsoTimestamp(item.lastVerifiedAt, `${pointer}.tools[${index}].lastVerifiedAt`);
    expectEnum(item.managementType, `${pointer}.tools[${index}].managementType`, managementTypes);
    expectEnum(item.statusType, `${pointer}.tools[${index}].statusType`, probeStatusTypes);
    expectEnum(item.availabilityType, `${pointer}.tools[${index}].availabilityType`, availabilityTypes);
    expectBoolean(item.resolvedFromPathEnvironment, `${pointer}.tools[${index}].resolvedFromPathEnvironment`);
  });

  const searchTrace = expectObject(value.searchTrace, `${pointer}.searchTrace`);
  expectStringArray(searchTrace.searchPaths, `${pointer}.searchTrace.searchPaths`, { maxLength: 4096 });
  expectBoolean(searchTrace.pathEnvironmentUsed, `${pointer}.searchTrace.pathEnvironmentUsed`);
  expectStringArray(searchTrace.searchNames, `${pointer}.searchTrace.searchNames`, { maxLength: 120 });

  const device = expectObject(value.device, `${pointer}.device`);
  expectOptionalString(device.diskTargetDirectory, `${pointer}.device.diskTargetDirectory`, { maxLength: 4096 });
  expectOptionalString(device.cpuModelSummary, `${pointer}.device.cpuModelSummary`, { maxLength: 200 });
  expectOptionalByteCount(device.memoryTotalBytes, `${pointer}.device.memoryTotalBytes`);
  expectOptionalByteCount(device.memoryAvailableBytes, `${pointer}.device.memoryAvailableBytes`);
  expectOptionalByteCount(device.diskTotalBytes, `${pointer}.device.diskTotalBytes`);
  expectOptionalByteCount(device.diskAvailableBytes, `${pointer}.device.diskAvailableBytes`);
  expectEnum(device.gpuSupportType, `${pointer}.device.gpuSupportType`, gpuSupportTypes);

  if (value.bindingDigest !== computeBindingDigest(value)) {
    fail(`${pointer}.bindingDigest`, "does not match the content of this binding");
  }
  return value;
}

export function computeBindingDigest(binding) {
  const { bindingDigest, ...rest } = expectObject(binding, "localBinding");
  return digestOfValue(rest);
}

/** Canonical text form used for stable comparisons and for writing the private binding. */
export function canonicalBindingText(binding, space = 2) {
  return canonicalJson(binding, { space });
}
