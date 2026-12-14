// Planning phase: turn a read-only environment inventory plus a setup request into a previewable,
// digest sealed `SetupPlan`.
//
// Planning never writes. It reads exactly three things: the inventory it is handed, the local
// offline repository (to answer "is the payload actually here?"), and the checkpoint file of the
// managed prefix (to answer "does this prefix already belong to this request?"). It does not hash
// package payloads - that is the applier's job, against real bytes, immediately before the first
// write - so planning stays cheap enough to run on every preview.
//
// Four rules shape every decision here:
//
//   1. Reuse before deploy. A compatible, runnable tool that discovery already bound is reused
//      (`ReuseExisting`) instead of being installed a second time.
//   2. The managed prefix is the only writable place. Anything else is refused, including a git
//      working tree, a filesystem root, an operating system directory and an existing install.
//   3. The user's own tools are untouchable. SVN, global interpreters and graphics drivers may
//      never be installed, replaced or shadowed by a setup run.
//   4. A refusal is a first class plan value. It is listed in `blockedItems` or `notReadyItems`
//      with a specific diagnostic, never silently dropped.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { sha256FileSync } from "../discovery/digest.mjs";
import {
  BINDING_SCHEMA_VERSION,
  PLAN_SCHEMA_VERSION,
  RUNTIME_CONFIG_SCHEMA_VERSION,
  SetupPhaseError,
  SetupValidationError,
  assertArray,
  assertBoolean,
  assertDigest,
  assertEnum,
  assertInteger,
  assertOptionalDigest,
  assertPlainObject,
  assertString,
  assertStringArray,
  forbiddenComponentTypeValues,
  planStatePaths,
  planStatusTypes,
  setupDiagnostic,
  setupDiagnosticCodes,
  setupDigest,
  validateSetupState,
} from "./schema.mjs";
import {
  findPackageEntry,
  getProfile,
  isGlobalInterpreterId,
  isProtectedToolId,
  normalizeProfileComponent,
  packagePayloadDirectory,
  validateOfflinePackageManifest,
} from "./profiles.mjs";

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

/** Reserved item identifiers for plan level guards that belong to no profile component. */
export const RESERVED_ITEM_IDS = Object.freeze({
  managedPrefix: "item:managed-prefix",
  diskSpace: "item:disk-space",
  capability: "item:capability",
});

/** Actions run in this phase order; items inside one phase keep their `actionId` order. */
export const ACTION_PHASE_ORDER = Object.freeze({
  ReuseExisting: 0,
  CreateManagedDirectory: 1,
  InstallOfflinePackage: 2,
  WriteRuntimeConfiguration: 3,
  WritePrivateBinding: 4,
});

/** Directory names that belong to the operating system or to shared application installs. */
const PROTECTED_DIRECTORY_LABELS = Object.freeze({
  "Program Files": "shared application directory",
  "Program Files (x86)": "shared application directory",
  Windows: "operating system directory",
  System32: "operating system directory",
  ProgramData: "shared application data directory",
  usr: "operating system directory",
  etc: "operating system configuration directory",
  bin: "operating system directory",
  sbin: "operating system directory",
  lib: "operating system directory",
  opt: "shared application directory",
  System: "operating system directory",
  Library: "shared application directory",
  Applications: "shared application directory",
});

// ---------------------------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------------------------

function isDirectory(candidate) {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isNonEmptyDirectory(candidate) {
  try {
    return readdirSync(candidate).length > 0;
  } catch {
    return false;
  }
}

function optionalByteCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Normalise an environment inventory into the small, stable view planning needs.
 *
 * Both shapes the discovery layer can produce are accepted: the `{ record, local }` pair of a live
 * probe and the flat record of a saved report. Anything that is not an inventory is refused rather
 * than guessed at.
 */
export function normalizeInventory(inventory) {
  const value = assertPlainObject(inventory, "inventory", "must be an environment discovery result");
  const device = assertPlainObject(value.device, "inventory.device", "must carry the device report");
  const cpu = device.cpu === undefined ? {} : assertPlainObject(device.cpu, "inventory.device.cpu");
  const memory = device.memory === undefined ? {} : assertPlainObject(device.memory, "inventory.device.memory");
  const disk = device.disk === undefined ? {} : assertPlainObject(device.disk, "inventory.device.disk");
  const gpu = device.gpu === undefined ? {} : assertPlainObject(device.gpu, "inventory.device.gpu");

  const environmentDigest = value.environmentDigest === undefined
    ? assertOptionalDigest(device.capabilityDigest ?? null, "inventory.device.capabilityDigest")
    : assertOptionalDigest(value.environmentDigest, "inventory.environmentDigest");

  const gpuSupportType = gpu.gpuSupportType === undefined || gpu.gpuSupportType === null
    ? "Unknown"
    : assertEnum(gpu.gpuSupportType, "inventory.device.gpu.gpuSupportType", ["NvidiaGpu", "CpuOnly", "Unknown"]);

  const tools = [];
  const seen = new Set();
  const entries = Array.isArray(value.tools) ? value.tools : [];
  for (const [index, entry] of entries.entries()) {
    const pointer = `inventory.tools[${index}]`;
    const record = assertPlainObject(entry, pointer).record === undefined
      ? entry
      : assertPlainObject(entry.record, `${pointer}.record`);
    const local = entry.local === undefined ? {} : assertPlainObject(entry.local, `${pointer}.local`);
    const logicalId = assertString(record.logicalId, `${pointer}.logicalId`, { pattern: IDENTIFIER_PATTERN });
    if (seen.has(logicalId)) continue;
    seen.add(logicalId);
    const executablePath = local.executablePath ?? record.executablePath ?? null;
    tools.push({
      logicalId,
      toolType: typeof record.toolType === "string" ? record.toolType : "GenericTool",
      displayName: typeof record.displayName === "string" ? record.displayName : logicalId,
      managementType: typeof record.managementType === "string" ? record.managementType : "UserManaged",
      version: typeof record.version === "string" ? record.version : null,
      versionCompatible: typeof record.versionCompatible === "boolean" ? record.versionCompatible : null,
      statusType: typeof record.statusType === "string" ? record.statusType : "ManualConfigRequired",
      readinessType: typeof record.readinessType === "string" ? record.readinessType : "ManualConfigRequired",
      availabilityType: typeof record.availabilityType === "string" ? record.availabilityType : "Unknown",
      executableDigest: typeof record.executableDigest === "string" ? record.executableDigest : null,
      executablePath: typeof executablePath === "string" ? executablePath : null,
      installed: typeof executablePath === "string" && executablePath.length > 0,
      bindingSourceType: "DiscoveredTool",
      bindingId: null,
      problemType: null,
    });
  }
  tools.sort((left, right) => (left.logicalId < right.logicalId ? -1 : left.logicalId > right.logicalId ? 1 : 0));

  return {
    environmentDigest,
    device: {
      platformType: typeof cpu.platformType === "string" ? cpu.platformType : null,
      architectureType: typeof cpu.architectureType === "string" ? cpu.architectureType : null,
      logicalCoreCount: Number.isInteger(cpu.logicalCoreCount) ? cpu.logicalCoreCount : null,
      memoryTotalBytes: optionalByteCount(memory.totalBytes),
      diskTotalBytes: optionalByteCount(disk.totalBytes),
      diskAvailableBytes: optionalByteCount(disk.availableBytes),
      gpuSupportType,
      gpuDevices: Array.isArray(gpu.devices)
        ? gpu.devices.map((item) => ({
          modelSummary: typeof item?.modelSummary === "string" ? item.modelSummary : null,
          driverVersion: typeof item?.driverVersion === "string" ? item.driverVersion : null,
          memoryTotalMib: optionalByteCount(item?.memoryTotalMib),
        }))
        : [],
    },
    tools,
  };
}

/** The stable projection of an inventory the plan digest is computed against. */
export function inventoryProjection(inventoryView) {
  return {
    environmentDigest: inventoryView.environmentDigest,
    device: inventoryView.device,
    tools: inventoryView.tools.map((tool) => ({
      logicalId: tool.logicalId,
      toolType: tool.toolType,
      managementType: tool.managementType,
      version: tool.version,
      versionCompatible: tool.versionCompatible,
      statusType: tool.statusType,
      readinessType: tool.readinessType,
      availabilityType: tool.availabilityType,
      executableDigest: tool.executableDigest,
      installed: tool.installed,
    })),
  };
}

export function computeInventoryDigest(inventoryView) {
  return setupDigest(inventoryProjection(inventoryView));
}

// ---------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------

function normalizeRequestComponent(input, pointer) {
  const value = assertPlainObject(input, pointer);
  const componentId = assertString(value.componentId, `${pointer}.componentId`, { pattern: IDENTIFIER_PATTERN });
  const componentType = assertString(value.componentType, `${pointer}.componentType`, { maxLength: 64 });
  if (forbiddenComponentTypeValues.includes(componentType)) {
    // Kept, not thrown: the plan must be able to say *why* this request is refused.
    return Object.freeze({ componentId, componentType, forbidden: true });
  }
  return normalizeProfileComponent(value, pointer);
}

function normalizeRequestBinding(input, pointer) {
  const value = assertPlainObject(input, pointer);
  return Object.freeze({
    bindingId: assertString(value.bindingId, `${pointer}.bindingId`, { pattern: IDENTIFIER_PATTERN }),
    toolId: assertString(value.toolId, `${pointer}.toolId`, { maxLength: 64 }),
    executablePath: value.executablePath === undefined || value.executablePath === null
      ? null
      : assertString(value.executablePath, `${pointer}.executablePath`, { maxLength: 4096 }),
    version: value.version === undefined || value.version === null
      ? null
      : assertString(value.version, `${pointer}.version`, { maxLength: 64 }),
  });
}

/**
 * Validate a setup request.
 *
 * A request may not ask for network transfer at all: the pipeline installs from a local, verifiable
 * offline repository, and "download it for me" is a different, separately approved capability.
 */
export function normalizeSetupRequest(request) {
  const value = assertPlainObject(request, "request", "must be a setup request");
  const profileType = assertString(value.profileType, "request.profileType", { maxLength: 64 });
  getProfile(profileType);
  const managedPrefix = assertString(value.managedPrefix, "request.managedPrefix", { maxLength: 4096 });
  if (value.networkAvailable === true) {
    throw new SetupValidationError(
      "request.networkAvailable",
      "setup installs from a local offline repository only; network transfer is not part of this pipeline",
    );
  }
  const approvedLicenses = [
    ...new Set(assertStringArray(value.approvedLicenses ?? [], "request.approvedLicenses", { maxLength: 80 })),
  ].sort();
  const repository = value.repository === undefined || value.repository === null
    ? null
    : Object.freeze({
      directory: assertString(value.repository.directory, "request.repository.directory", { maxLength: 4096 }),
    });
  const manifest = value.manifest === undefined || value.manifest === null
    ? null
    : validateOfflinePackageManifest(value.manifest, "request.manifest");
  const components = (value.components === undefined || value.components === null
    ? []
    : value.components
  ).map((entry, index) => normalizeRequestComponent(entry, `request.components[${index}]`));
  const bindings = (value.bindings === undefined || value.bindings === null
    ? []
    : value.bindings
  ).map((entry, index) => normalizeRequestBinding(entry, `request.bindings[${index}]`));

  return Object.freeze({
    profileType,
    managedPrefix,
    approvedLicenses: Object.freeze(approvedLicenses),
    networkAvailable: false,
    repository,
    manifest,
    components: Object.freeze(components),
    bindings: Object.freeze(bindings),
    minimumFreeDiskBytes: value.minimumFreeDiskBytes === undefined || value.minimumFreeDiskBytes === null
      ? null
      : assertInteger(value.minimumFreeDiskBytes, "request.minimumFreeDiskBytes", { minimum: 0 }),
    reuseExistingTools: value.reuseExistingTools === undefined
      ? true
      : assertBoolean(value.reuseExistingTools, "request.reuseExistingTools"),
  });
}

/**
 * Merge request overrides into the profile component list.
 *
 * Components are keyed by `componentId`: an override replaces the profile's declaration in place, a
 * new identifier adds one more component, and the result is always sorted so two identical
 * requests produce the same plan byte for byte.
 */
export function mergeProfileComponents(profile, overrides = []) {
  const byId = new Map(profile.components.map((component) => [component.componentId, component]));
  for (const override of overrides) byId.set(override.componentId, override);
  return [...byId.values()].sort((left, right) =>
    left.componentId < right.componentId ? -1 : left.componentId > right.componentId ? 1 : 0);
}

// ---------------------------------------------------------------------------------------------
// Prefix inspection
// ---------------------------------------------------------------------------------------------

function isFileSystemRoot(candidate) {
  const resolved = path.resolve(candidate);
  return path.parse(resolved).root === resolved;
}

function isInsideGitWorkingTree(candidate) {
  let directory = path.resolve(candidate);
  for (;;) {
    if (existsSync(path.join(directory, ".git"))) return true;
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function protectedDirectoryLabel(candidate) {
  const resolved = path.resolve(candidate);
  const root = path.parse(resolved).root;
  const segments = resolved.slice(root.length).split(/[\\/]/).filter(Boolean);
  for (const segment of segments) {
    if (Object.prototype.hasOwnProperty.call(PROTECTED_DIRECTORY_LABELS, segment)) {
      return PROTECTED_DIRECTORY_LABELS[segment];
    }
  }
  return null;
}

/** Read the checkpoint header without trusting it. Returns null when there is no state file. */
function readStateHeader(stateFile) {
  if (stateFile === null || !existsSync(stateFile)) return { state: null, errorType: null };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    return { state: validateSetupState(parsed), errorType: null };
  } catch {
    return { state: null, errorType: "unreadable" };
  }
}

/**
 * The static policy every managed prefix must satisfy.
 *
 * Planning reports a violation as a blocked item; the applier re-runs the same function before its
 * first write, so a hand-built plan cannot reach the filesystem with a prefix this pipeline would
 * have refused to plan for.
 */
export function findManagedPrefixViolation(managedPrefix) {
  if (typeof managedPrefix !== "string" || managedPrefix === "") {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the managed prefix must be a non-empty directory path",
    };
  }
  if (!path.isAbsolute(managedPrefix)) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the managed prefix must be an absolute directory path",
    };
  }
  const resolved = path.resolve(managedPrefix);
  if (isFileSystemRoot(resolved)) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the managed prefix must be a dedicated directory, not a filesystem root",
    };
  }
  const label = protectedDirectoryLabel(resolved);
  if (label !== null) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: `the managed prefix must not live inside a ${label}; choose a dedicated directory`,
    };
  }
  if (isInsideGitWorkingTree(resolved)) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the managed prefix must not live inside a git working tree, because a setup install is not a source change",
    };
  }
  if (existsSync(resolved) && !isDirectory(resolved)) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the managed prefix exists and is not a directory",
    };
  }
  return null;
}

function inspectManagedPrefix(context) {
  const { request, tools } = context;
  const result = {
    usable: true,
    ownedByRequest: false,
    priorState: null,
    diagnostics: [],
  };
  const block = (code, message) => {
    result.usable = false;
    result.diagnostics.push(setupDiagnostic(code, "Error", message));
  };

  const violation = findManagedPrefixViolation(request.managedPrefix);
  if (violation !== null) {
    block(violation.code, violation.message);
    return result;
  }
  const resolved = path.resolve(request.managedPrefix);
  for (const tool of tools) {
    if (tool.executablePath === null) continue;
    const toolDirectory = path.dirname(tool.executablePath);
    if (isInside(toolDirectory, resolved)) {
      block(
        setupDiagnosticCodes.managedPrefixViolation,
        `the managed prefix must not live inside the installation directory of ${tool.logicalId}`,
      );
      return result;
    }
  }

  if (existsSync(resolved)) {
    const { state, errorType } = readStateHeader(context.statePaths.stateFile);
    if (errorType !== null) {
      block(
        setupDiagnosticCodes.stateUnreadable,
        "the checkpoint inside the managed prefix is unreadable; restore or remove it before planning again",
      );
      return result;
    }
    if (state !== null) {
      if (state.requestDigest !== context.requestDigest) {
        block(
          setupDiagnosticCodes.overwriteExistingForbidden,
          "the managed prefix is already owned by a different setup request; roll that one back before planning this one",
        );
        return result;
      }
      result.ownedByRequest = true;
      result.priorState = state;
      return result;
    }
    if (isNonEmptyDirectory(resolved)) {
      block(
        setupDiagnosticCodes.overwriteExistingForbidden,
        "the managed prefix is not empty and carries no setup checkpoint, so its content is not ours to replace",
      );
      return result;
    }
  }
  return result;
}

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

// ---------------------------------------------------------------------------------------------
// Tool views
// ---------------------------------------------------------------------------------------------

/**
 * Build the tool table planning resolves against.
 *
 * Discovery's answer wins for a tool that was probed. A manual binding may add a tool discovery did
 * not find, or point at a different executable; that path is hashed here (read only) so the plan
 * can pin the exact bytes the user bound.
 */
function buildToolViews(context) {
  const views = new Map();
  for (const tool of context.inventory.tools) views.set(tool.logicalId, tool);
  for (const binding of context.request.bindings) {
    const existing = views.get(binding.toolId) ?? null;
    let executablePath = binding.executablePath === null ? null : path.resolve(binding.executablePath);
    let executableDigest = null;
    let installed = false;
    let problemType = null;
    if (executablePath !== null) {
      if (isRegularFile(executablePath)) {
        installed = true;
        try {
          executableDigest = sha256FileSync(executablePath);
        } catch {
          problemType = "unreadable";
        }
      } else {
        problemType = "missing";
      }
    } else if (existing !== null) {
      executablePath = existing.executablePath;
      executableDigest = existing.executableDigest;
      installed = existing.installed;
    }
    views.set(binding.toolId, {
      logicalId: binding.toolId,
      toolType: existing?.toolType ?? "GenericTool",
      displayName: existing?.displayName ?? binding.toolId,
      managementType: "UserManaged",
      version: binding.version ?? existing?.version ?? null,
      versionCompatible: existing?.versionCompatible ?? null,
      statusType: installed ? "Installed" : "ManualConfigRequired",
      readinessType: "Unverified",
      availabilityType: "Unknown",
      executableDigest,
      executablePath,
      installed: installed || (existing?.installed ?? false),
      bindingSourceType: "UserBinding",
      bindingId: binding.bindingId,
      problemType,
    });
  }
  return [...views.values()].sort((left, right) =>
    left.logicalId < right.logicalId ? -1 : left.logicalId > right.logicalId ? 1 : 0);
}

function buildUserManagedBindings(context) {
  return context.tools
    .filter((tool) => tool.executablePath !== null)
    .map((tool) => ({
      logicalId: tool.logicalId,
      managementType: tool.managementType,
      version: tool.version,
      executablePath: tool.executablePath,
      executableDigest: tool.executableDigest,
    }))
    .sort((left, right) => (left.logicalId < right.logicalId ? -1 : left.logicalId > right.logicalId ? 1 : 0));
}

function isReusableTool(tool) {
  return tool.installed
    && tool.readinessType === "Ready"
    && tool.versionCompatible !== false
    && tool.executableDigest !== null
    && tool.executablePath !== null;
}

function isUserManaged(tool) {
  return typeof tool.managementType === "string" && tool.managementType.startsWith("UserManaged");
}

// ---------------------------------------------------------------------------------------------
// Plan records
// ---------------------------------------------------------------------------------------------

function createItem(fields) {
  return {
    itemId: fields.itemId,
    componentId: fields.componentId,
    componentType: fields.componentType,
    sourceType: fields.sourceType ?? "ProfileComponent",
    requirementType: fields.requirementType,
    statusType: fields.statusType,
    actionId: fields.actionId ?? null,
    targetPath: fields.targetPath ?? null,
    providesToolId: fields.providesToolId ?? null,
    reuseToolId: fields.reuseToolId ?? null,
    packageId: fields.packageId ?? null,
    version: fields.version ?? null,
    bytes: fields.bytes ?? null,
    licenseType: fields.licenseType ?? null,
    requiresLicenseApproval: fields.requiresLicenseApproval === true,
    priorStatusType: fields.priorStatusType ?? null,
    diagnostics: fields.diagnostics ?? [],
  };
}

function createAction(fields) {
  return {
    actionId: fields.actionId,
    actionType: fields.actionType,
    itemId: fields.itemId,
    componentId: fields.componentId,
    targetPath: fields.targetPath,
    relativePath: fields.relativePath ?? null,
    targetSubdir: fields.targetSubdir ?? null,
    packageId: fields.packageId ?? null,
    version: fields.version ?? null,
    packageDigest: fields.packageDigest ?? null,
    bytes: fields.bytes ?? null,
    licenseType: fields.licenseType ?? null,
    requiresLicenseApproval: fields.requiresLicenseApproval === true,
    providesToolId: fields.providesToolId ?? null,
    logicalId: fields.logicalId ?? null,
    managementType: fields.managementType ?? null,
    executablePath: fields.executablePath ?? null,
    executableDigest: fields.executableDigest ?? null,
    bindingId: fields.bindingId ?? null,
    bindingSourceType: fields.bindingSourceType ?? null,
    configurationId: fields.configurationId ?? null,
    files: fields.files ?? null,
    content: fields.content ?? null,
    contentDigest: fields.contentDigest ?? null,
    priorStatusType: null,
  };
}

function blockedItem(base, code, message) {
  return {
    item: createItem({
      ...base,
      statusType: "Blocked",
      diagnostics: [setupDiagnostic(code, "Error", message)],
    }),
    action: null,
  };
}

function notReadyItem(base, code, message) {
  return {
    item: createItem({
      ...base,
      statusType: "NotReady",
      diagnostics: [setupDiagnostic(code, "Warning", message)],
    }),
    action: null,
  };
}

// ---------------------------------------------------------------------------------------------
// Component resolvers
// ---------------------------------------------------------------------------------------------

function baseFields(component, requirementType) {
  return {
    itemId: `item:${component.componentId}`,
    componentId: component.componentId,
    componentType: component.componentType,
    requirementType,
  };
}

function resolveForbiddenComponent(component) {
  const freeform = component.componentType;
  const downloadsModel = freeform === "ModelDownload" || freeform === "ModelArtifact";
  return blockedItem(
    {
      itemId: `item:${component.componentId}`,
      componentId: component.componentId,
      componentType: freeform,
      requirementType: "OfflinePackage",
    },
    downloadsModel ? setupDiagnosticCodes.modelDownloadForbidden : setupDiagnosticCodes.trainingExecutionForbidden,
    downloadsModel
      ? "a setup plan may not fetch model weights; model acquisition is a separate, explicitly approved work order"
      : "a setup plan may not start a training run; training is a separate, explicitly approved work order",
  );
}

function resolveManagedDirectory(context, component) {
  const base = baseFields(component, "ManagedDirectory");
  const targetPath = path.join(context.managedPrefix, ...component.relativePath.split("/"));
  if (existsSync(targetPath) && !isDirectory(targetPath)) {
    return blockedItem(
      base,
      setupDiagnosticCodes.overwriteExistingForbidden,
      `the managed directory ${component.relativePath} is occupied by a file, so the setup will not replace it`,
    );
  }
  const action = createAction({
    actionId: `action:${component.componentId}`,
    actionType: "CreateManagedDirectory",
    itemId: base.itemId,
    componentId: component.componentId,
    targetPath,
    relativePath: component.relativePath,
  });
  return {
    item: createItem({ ...base, statusType: "Ready", actionId: action.actionId, targetPath }),
    action,
  };
}

function buildRuntimeConfiguration(context, component) {
  return {
    schemaVersion: RUNTIME_CONFIG_SCHEMA_VERSION,
    configurationId: component.configurationId,
    profileType: context.profile.profileType,
    requestDigest: context.requestDigest,
    capabilityDeclaration: {
      downloadsModelWeights: false,
      startsTraining: false,
      modifiesUserManagedTools: false,
      installTargetType: "ManagedPrefixOnly",
    },
    managedDirectories: [...context.profile.managedDirectories],
    runtimeDependencies: context.toolFacts
      .map((fact) => ({
        toolId: fact.toolId,
        sourceType: fact.sourceType,
        managementType: fact.managementType,
        version: fact.version,
        executableDigest: fact.executableDigest,
        relativeSubdir: fact.relativeSubdir,
      }))
      .sort((left, right) => (left.toolId < right.toolId ? -1 : left.toolId > right.toolId ? 1 : 0)),
  };
}

function resolveRuntimeConfiguration(context, component) {
  const base = baseFields(component, "RuntimeConfiguration");
  const targetPath = path.join(context.managedPrefix, ...component.relativePath.split("/"));
  if (existsSync(targetPath)) {
    if (!isRegularFile(targetPath)) {
      return blockedItem(
        base,
        setupDiagnosticCodes.overwriteExistingForbidden,
        `the configuration target ${component.relativePath} is not a regular file`,
      );
    }
    if (!context.prefix.ownedByRequest) {
      return blockedItem(
        base,
        setupDiagnosticCodes.overwriteExistingForbidden,
        `an existing configuration file at ${component.relativePath} carries no setup checkpoint, so it is not ours to replace`,
      );
    }
  }
  const content = buildRuntimeConfiguration(context, component);
  const action = createAction({
    actionId: `action:${component.componentId}`,
    actionType: "WriteRuntimeConfiguration",
    itemId: base.itemId,
    componentId: component.componentId,
    targetPath,
    relativePath: component.relativePath,
    configurationId: component.configurationId,
    content,
    contentDigest: setupDigest(content),
  });
  return {
    item: createItem({ ...base, statusType: "Ready", actionId: action.actionId, targetPath }),
    action,
  };
}

function resolveToolBinding(context, component) {
  const base = baseFields(component, "ToolBinding");
  base.providesToolId = component.requiresToolId;
  const tool = context.tools.find((entry) => entry.logicalId === component.requiresToolId) ?? null;
  const installedFact = context.toolFacts.find(
    (fact) => fact.toolId === component.requiresToolId && fact.sourceType === "Installed",
  ) ?? null;

  let targetPath;
  let content;
  if (tool !== null && tool.executablePath !== null) {
    if (tool.problemType !== null) {
      return notReadyItem(
        base,
        setupDiagnosticCodes.bindingTargetMissing,
        `the manual binding for ${component.requiresToolId} does not point at a readable executable`,
      );
    }
    targetPath = path.join(context.managedPrefix, "bindings", `${component.bindingId}.json`);
    content = {
      schemaVersion: BINDING_SCHEMA_VERSION,
      bindingId: component.bindingId,
      requestDigest: context.requestDigest,
      toolId: component.requiresToolId,
      locationType: "Existing",
      managementType: tool.managementType,
      version: tool.version,
      executablePath: tool.executablePath,
      executableDigest: tool.executableDigest,
      relativeSubdir: null,
      bindingSourceType: tool.bindingSourceType,
    };
  } else if (installedFact !== null) {
    targetPath = path.join(context.managedPrefix, "bindings", `${component.bindingId}.json`);
    content = {
      schemaVersion: BINDING_SCHEMA_VERSION,
      bindingId: component.bindingId,
      requestDigest: context.requestDigest,
      toolId: component.requiresToolId,
      locationType: "ManagedPrefix",
      managementType: installedFact.managementType,
      version: installedFact.version,
      executablePath: null,
      executableDigest: null,
      relativeSubdir: installedFact.relativeSubdir,
      bindingSourceType: installedFact.sourceType,
    };
  } else {
    return notReadyItem(
      base,
      setupDiagnosticCodes.bindingTargetMissing,
      `no discovered tool and no planned package provides ${component.requiresToolId}, so there is nothing to bind`,
    );
  }

  const action = createAction({
    actionId: `action:${component.componentId}`,
    actionType: "WritePrivateBinding",
    itemId: base.itemId,
    componentId: component.componentId,
    targetPath,
    relativePath: `bindings/${component.bindingId}.json`,
    bindingId: component.bindingId,
    providesToolId: component.requiresToolId,
    logicalId: component.requiresToolId,
    content,
    contentDigest: setupDigest(content),
  });
  return {
    item: createItem({ ...base, statusType: "Ready", actionId: action.actionId, targetPath }),
    action,
  };
}

function guardInstallTarget(context, component, tool) {
  const targetPath = path.join(context.managedPrefix, ...component.targetSubdir.split("/"));
  if (isProtectedToolId(component.providesToolId)) {
    return {
      code: setupDiagnosticCodes.protectedUserManagedTool,
      message: `${component.providesToolId} is user managed and may never be installed, replaced or shadowed by a setup run`,
    };
  }
  if (isGlobalInterpreterId(component.providesToolId) && tool !== null && isUserManaged(tool)) {
    return {
      code: setupDiagnosticCodes.protectedUserManagedTool,
      message: `a global ${component.providesToolId} interpreter is already bound; reuse it or bind it explicitly instead of installing a second copy`,
    };
  }
  if (tool !== null && tool.executablePath !== null && isInside(targetPath, tool.executablePath)) {
    return {
      code: setupDiagnosticCodes.protectedUserManagedTool,
      message: `the install target already contains the executable discovery bound for ${component.providesToolId}, so it is an existing installation`,
    };
  }
  if (!isInside(context.managedPrefix, targetPath)) {
    return {
      code: setupDiagnosticCodes.managedPrefixViolation,
      message: "the install target resolves outside the managed prefix and is therefore refused",
    };
  }
  if (existsSync(targetPath)) {
    if (!isDirectory(targetPath)) {
      return {
        code: setupDiagnosticCodes.overwriteExistingForbidden,
        message: `the install target ${component.targetSubdir} is occupied by a file`,
      };
    }
    if (isNonEmptyDirectory(targetPath) && !context.prefix.ownedByRequest) {
      return {
        code: setupDiagnosticCodes.overwriteExistingForbidden,
        message: `the install target ${component.targetSubdir} is an existing non-empty directory that no setup checkpoint owns`,
      };
    }
  }
  return null;
}

function resolveOfflinePackage(context, component) {
  const base = baseFields(component, "OfflinePackage");
  base.providesToolId = component.providesToolId;
  base.packageId = component.packageId;
  const tool = context.tools.find((entry) => entry.logicalId === component.providesToolId) ?? null;
  const deploymentType = component.deploymentType;

  if (deploymentType !== "Install") {
    if (tool !== null && isReusableTool(tool)) {
      const fact = {
        toolId: component.providesToolId,
        sourceType: tool.bindingSourceType,
        managementType: tool.managementType,
        version: tool.version,
        executableDigest: tool.executableDigest,
        executablePath: tool.executablePath,
        relativeSubdir: null,
      };
      context.toolFacts.push(fact);
      const action = createAction({
        actionId: `action:${component.componentId}`,
        actionType: "ReuseExisting",
        itemId: base.itemId,
        componentId: component.componentId,
        targetPath: tool.executablePath,
        logicalId: tool.logicalId,
        managementType: tool.managementType,
        providesToolId: component.providesToolId,
        version: tool.version,
        executablePath: tool.executablePath,
        executableDigest: tool.executableDigest,
        bindingSourceType: tool.bindingSourceType,
      });
      return {
        item: createItem({
          ...base,
          requirementType: "ReuseExisting",
          statusType: "Ready",
          actionId: action.actionId,
          targetPath: tool.executablePath,
          reuseToolId: tool.logicalId,
          version: tool.version,
        }),
        action,
      };
    }
    if (tool !== null && tool.installed) {
      return notReadyItem(
        base,
        deploymentType === "Reuse" ? setupDiagnosticCodes.reuseNotAvailable : setupDiagnosticCodes.existingToolNotReady,
        `an existing ${component.providesToolId} installation is present but not runnable yet; the setup will not shadow it with a managed copy`,
      );
    }
    if (deploymentType === "Reuse") {
      return notReadyItem(
        base,
        setupDiagnosticCodes.reuseNotAvailable,
        `no runnable ${component.providesToolId} is available to reuse`,
      );
    }
  }

  const guard = guardInstallTarget(context, component, tool);
  if (guard !== null) return blockedItem(base, guard.code, guard.message);

  const manifest = context.request.manifest;
  if (manifest === null) {
    return blockedItem(
      base,
      setupDiagnosticCodes.packageSourceUnavailable,
      `no offline package manifest was supplied, so ${component.packageId} cannot be resolved`,
    );
  }
  const entry = findPackageEntry(manifest, component.packageId, component.version);
  if (entry === null) {
    return blockedItem(
      base,
      setupDiagnosticCodes.packageSourceUnavailable,
      `the offline package manifest does not provide ${component.packageId}`,
    );
  }
  if (entry.targetSubdir !== component.targetSubdir) {
    return blockedItem(
      base,
      setupDiagnosticCodes.requestInvalid,
      `the manifest places ${component.packageId} at ${entry.targetSubdir} while the component asks for ${component.targetSubdir}`,
    );
  }
  if (context.request.repository === null) {
    return blockedItem(
      base,
      setupDiagnosticCodes.packageSourceUnavailable,
      `no local offline repository was supplied, so the payload of ${component.packageId} cannot be found`,
    );
  }
  const payloadRoot = packagePayloadDirectory(context.request.repository.directory, entry);
  if (!existsSync(payloadRoot) || !isDirectory(payloadRoot)) {
    return blockedItem(
      base,
      setupDiagnosticCodes.packageSourceUnavailable,
      `the local offline repository does not contain ${component.packageId} version ${entry.version}`,
    );
  }
  const files = [];
  for (const file of entry.files) {
    const sourcePath = path.join(payloadRoot, ...file.relativePath.split("/"));
    if (!isRegularFile(sourcePath)) {
      return blockedItem(
        base,
        setupDiagnosticCodes.packageSourceUnavailable,
        `the local copy of ${component.packageId} version ${entry.version} is missing a file declared by its manifest`,
      );
    }
    const size = statSync(sourcePath).size;
    if (size !== file.bytes) {
      return blockedItem(
        base,
        setupDiagnosticCodes.packageSourceUnavailable,
        `the local copy of ${component.packageId} version ${entry.version} declares ${file.bytes} bytes but holds ${size}, so it is truncated or was replaced`,
      );
    }
    files.push({
      relativePath: file.relativePath,
      sha256: file.sha256,
      bytes: file.bytes,
      sourcePath,
      targetPath: path.join(context.managedPrefix, ...component.targetSubdir.split("/"), ...file.relativePath.split("/")),
    });
  }
  if (entry.requiresLicenseApproval && !context.request.approvedLicenses.includes(entry.licenseType)) {
    return blockedItem(
      base,
      setupDiagnosticCodes.licenseNotApproved,
      `${component.packageId} is distributed under ${entry.licenseType}, which has not been approved for this setup`,
    );
  }

  const targetPath = path.join(context.managedPrefix, ...component.targetSubdir.split("/"));
  const action = createAction({
    actionId: `action:${component.componentId}`,
    actionType: "InstallOfflinePackage",
    itemId: base.itemId,
    componentId: component.componentId,
    targetPath,
    targetSubdir: component.targetSubdir,
    packageId: component.packageId,
    version: entry.version,
    packageDigest: entry.sha256,
    bytes: entry.bytes,
    licenseType: entry.licenseType,
    requiresLicenseApproval: entry.requiresLicenseApproval,
    providesToolId: component.providesToolId,
    files,
  });
  context.toolFacts.push({
    toolId: component.providesToolId,
    sourceType: "Installed",
    managementType: "Managed",
    version: entry.version,
    executableDigest: null,
    executablePath: null,
    relativeSubdir: component.targetSubdir,
  });
  return {
    item: createItem({
      ...base,
      statusType: "Ready",
      actionId: action.actionId,
      targetPath,
      version: entry.version,
      bytes: entry.bytes,
      licenseType: entry.licenseType,
      requiresLicenseApproval: entry.requiresLicenseApproval,
    }),
    action,
  };
}

function resolveComponent(context, component) {
  if (component.forbidden === true) return resolveForbiddenComponent(component);
  switch (component.componentType) {
    case "OfflinePackage":
      return resolveOfflinePackage(context, component);
    case "ToolBinding":
      return resolveToolBinding(context, component);
    case "ManagedDirectory":
      return resolveManagedDirectory(context, component);
    case "RuntimeConfiguration":
      return resolveRuntimeConfiguration(context, component);
    default:
      return blockedItem(
        baseFields(component, "ManagedDirectory"),
        setupDiagnosticCodes.requestInvalid,
        `component type ${component.componentType} is not part of environment setup`,
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Plan level guards
// ---------------------------------------------------------------------------------------------

function evaluateDiskSpace(context, actions) {
  const requiredBytes = actions.reduce((total, action) =>
    total + (action.actionType === "InstallOfflinePackage" ? action.bytes : 0), 0);
  const minimumFreeBytes = Math.max(
    context.profile.minimumFreeDiskBytes,
    context.request.minimumFreeDiskBytes ?? 0,
  );
  const available = context.inventory.device.diskAvailableBytes;
  const base = {
    itemId: RESERVED_ITEM_IDS.diskSpace,
    componentId: "disk-space",
    componentType: "OfflinePackage",
    sourceType: "PlanGuard",
    requirementType: "OfflinePackage",
  };
  if (available === null) {
    return {
      item: createItem({
        ...base,
        statusType: "Blocked",
        diagnostics: [
          setupDiagnostic(
            setupDiagnosticCodes.diskSpaceUnknown,
            "Error",
            "the free space of the target volume could not be measured, so the plan cannot prove that the payload fits; re-run discovery against the managed prefix volume",
          ),
        ],
      }),
      requiredBytes,
      minimumFreeBytes,
    };
  }
  if (requiredBytes + minimumFreeBytes > available) {
    return {
      item: createItem({
        ...base,
        statusType: "Blocked",
        bytes: requiredBytes,
        diagnostics: [
          setupDiagnostic(
            setupDiagnosticCodes.insufficientDiskSpace,
            "Error",
            `the setup needs ${requiredBytes} bytes of package payload and must keep ${minimumFreeBytes} bytes free, but only ${available} bytes are available`,
          ),
        ],
      }),
      requiredBytes,
      minimumFreeBytes,
    };
  }
  return { item: null, requiredBytes, minimumFreeBytes };
}

function evaluateCapability(context) {
  if (!context.profile.requiresGpu) return null;
  const supportType = context.inventory.device.gpuSupportType;
  if (supportType === "NvidiaGpu") return null;
  return createItem({
    itemId: RESERVED_ITEM_IDS.capability,
    componentId: "capability",
    componentType: "RuntimeConfiguration",
    sourceType: "PlanGuard",
    requirementType: "RuntimeConfiguration",
    statusType: "NotReady",
    diagnostics: [
      setupDiagnostic(
        setupDiagnosticCodes.capabilityNotAvailable,
        "Warning",
        `this profile needs a GPU that discovery could not confirm (it reported ${supportType}); the ready items stay executable but the environment is not complete`,
      ),
    ],
  });
}

// ---------------------------------------------------------------------------------------------
// Plan assembly
// ---------------------------------------------------------------------------------------------

/**
 * The part of a plan its digest covers.
 *
 * Timestamps, the derived identifier and `priorStatusType` are excluded. The first two are volatile;
 * `priorStatusType` is an observation about the checkpoint that already exists, not a decision the
 * approver made, so re-planning over a partially applied prefix still produces the same digest and
 * the same plan can be resumed instead of being re-approved.
 */
export function planDigestPayload(plan) {
  const { planDigest, planId, createdAt, ...rest } = plan;
  return {
    ...rest,
    readyItems: rest.readyItems.map(withoutPriorStatus),
    plannedActions: rest.plannedActions.map(withoutPriorStatus),
    blockedItems: rest.blockedItems.map(withoutPriorStatus),
    notReadyItems: rest.notReadyItems.map(withoutPriorStatus),
  };
}

function withoutPriorStatus(record) {
  const { priorStatusType, ...rest } = record;
  return rest;
}

export function computePlanDigest(plan) {
  return setupDigest(planDigestPayload(plan));
}

/**
 * Refuse a plan whose content no longer matches its digest.
 *
 * This is what makes an approval meaningful: an approval names a `planDigest`, and a plan that was
 * edited afterwards (a redirected install target, an added action) can never carry that digest.
 */
export function assertPlanIntegrity(plan) {
  const value = assertPlainObject(plan, "plan", "must be a setup plan");
  if (value.schemaVersion !== PLAN_SCHEMA_VERSION) {
    throw new SetupValidationError("plan.schemaVersion", `must be "${PLAN_SCHEMA_VERSION}"`);
  }
  assertDigest(value.planDigest, "plan.planDigest");
  assertString(value.planId, "plan.planId", { maxLength: 120 });
  assertString(value.managedPrefix, "plan.managedPrefix", { maxLength: 4096 });
  assertEnum(value.statusType, "plan.statusType", planStatusTypes);
  for (const key of ["readyItems", "plannedActions", "blockedItems", "notReadyItems"]) {
    assertArray(value[key], `plan.${key}`);
  }
  const recomputed = computePlanDigest(value);
  if (recomputed !== value.planDigest) {
    throw new SetupPhaseError(
      setupDiagnosticCodes.planDigestMismatch,
      "the plan content does not match its plan digest; re-plan and obtain a new approval",
      {
        diagnostics: [
          setupDiagnostic(
            setupDiagnosticCodes.planDigestMismatch,
            "Error",
            "the plan content was modified after it was sealed; discard it, plan again and obtain a new approval",
          ),
        ],
      },
    );
  }
  return value;
}

function computeRequestDigest({ profile, managedPrefix, components, bindings }) {
  return setupDigest({
    profileType: profile.profileType,
    managedPrefix,
    components: components.map((component) => ({
      componentId: component.componentId,
      componentType: component.componentType,
      relativePath: component.relativePath ?? null,
      targetSubdir: component.targetSubdir ?? null,
      packageId: component.packageId ?? null,
      providesToolId: component.providesToolId ?? null,
      requiresToolId: component.requiresToolId ?? null,
      bindingId: component.bindingId ?? null,
      configurationId: component.configurationId ?? null,
      deploymentType: component.deploymentType ?? null,
      version: component.version ?? null,
    })),
    bindings: bindings.map((binding) => ({
      bindingId: binding.bindingId,
      toolId: binding.toolId,
      executablePath: binding.executablePath,
    })),
  });
}

/**
 * Build a `SetupPlan` from an inventory and a request.
 *
 * The returned plan is a closed, JSON safe value: it contains the exact configuration documents and
 * package file digests the apply phase will use, so an approval that binds `planDigest` binds the
 * work itself and not a description of it.
 */
export function createSetupPlan(inventory, request, options = {}) {
  const createdAt = options.now ?? new Date().toISOString();
  const inventoryView = normalizeInventory(inventory);
  const normalizedRequest = normalizeSetupRequest(request);
  const profile = getProfile(normalizedRequest.profileType);

  const absolutePrefix = path.isAbsolute(normalizedRequest.managedPrefix);
  const managedPrefix = absolutePrefix ? path.resolve(normalizedRequest.managedPrefix) : normalizedRequest.managedPrefix;
  const statePaths = absolutePrefix
    ? planStatePaths(managedPrefix)
    : { stateDirectory: null, stateFile: null };

  const components = mergeProfileComponents(profile, normalizedRequest.components);
  const requestDigest = computeRequestDigest({
    profile,
    managedPrefix,
    components,
    bindings: normalizedRequest.bindings,
  });

  const context = {
    createdAt,
    profile,
    request: normalizedRequest,
    inventory: inventoryView,
    managedPrefix,
    statePaths,
    requestDigest,
    toolFacts: [],
  };
  context.tools = buildToolViews(context);
  context.userManagedBindings = buildUserManagedBindings(context);
  context.prefix = inspectManagedPrefix(context);

  const resolved = [];
  if (!context.prefix.usable) {
    resolved.push({
      item: createItem({
        itemId: RESERVED_ITEM_IDS.managedPrefix,
        componentId: "managed-prefix",
        componentType: "ManagedDirectory",
        sourceType: "PlanGuard",
        requirementType: "ManagedDirectory",
        statusType: "Blocked",
        diagnostics: context.prefix.diagnostics,
      }),
      action: null,
    });
  } else {
    // Three buckets, resolved in this order: a refusal or a package establishes the tool table,
    // a private binding records it, and only then can a configuration describe it.
    const ordered = [
      ...components.filter((component) =>
        component.forbidden === true || component.componentType === "OfflinePackage"),
      ...components.filter((component) =>
        component.forbidden !== true && component.componentType === "ToolBinding"),
      ...components.filter((component) =>
        component.forbidden !== true
        && component.componentType !== "OfflinePackage"
        && component.componentType !== "ToolBinding"),
    ];
    for (const component of ordered) resolved.push(resolveComponent(context, component));
  }

  const items = resolved.map((entry) => entry.item);
  const actions = resolved.map((entry) => entry.action).filter((action) => action !== null);

  const disk = evaluateDiskSpace(context, actions);
  if (disk.item !== null) items.push(disk.item);
  const capabilityItem = evaluateCapability(context);
  if (capabilityItem !== null) items.push(capabilityItem);

  const priorStatuses = new Map();
  if (context.prefix.priorState !== null) {
    for (const action of context.prefix.priorState.actions) priorStatuses.set(action.actionId, action.statusType);
  }
  for (const action of actions) action.priorStatusType = priorStatuses.get(action.actionId) ?? null;
  for (const item of items) {
    if (item.actionId !== null) item.priorStatusType = priorStatuses.get(item.actionId) ?? null;
  }

  actions.sort((left, right) => {
    const phase = ACTION_PHASE_ORDER[left.actionType] - ACTION_PHASE_ORDER[right.actionType];
    if (phase !== 0) return phase;
    return left.actionId < right.actionId ? -1 : left.actionId > right.actionId ? 1 : 0;
  });
  items.sort((left, right) => (left.itemId < right.itemId ? -1 : left.itemId > right.itemId ? 1 : 0));

  const readyItems = items.filter((item) => item.statusType === "Ready");
  const blockedItems = items.filter((item) => item.statusType === "Blocked");
  const notReadyItems = items.filter((item) => item.statusType === "NotReady");

  const diagnostics = [];
  const seenDiagnostics = new Set();
  for (const diagnostic of [...context.prefix.diagnostics, ...items.flatMap((item) => item.diagnostics)]) {
    const key = `${diagnostic.code}|${diagnostic.severityType}|${diagnostic.message}`;
    if (seenDiagnostics.has(key)) continue;
    seenDiagnostics.add(key);
    diagnostics.push(diagnostic);
  }
  diagnostics.sort((left, right) => {
    if (left.code !== right.code) return left.code < right.code ? -1 : 1;
    return left.message < right.message ? -1 : left.message > right.message ? 1 : 0;
  });

  const requiredLicenses = [...new Set(
    actions
      .filter((action) => action.actionType === "InstallOfflinePackage" && action.requiresLicenseApproval)
      .map((action) => action.licenseType),
  )].sort();

  const plan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    planId: null,
    createdAt,
    profileType: profile.profileType,
    profileDigest: setupDigest(profile),
    capabilityDeclaration: { ...profile.declaration },
    managedPrefix,
    stateDirectory: statePaths.stateDirectory,
    stateFile: statePaths.stateFile,
    requestDigest,
    inventoryDigest: computeInventoryDigest(inventoryView),
    environmentDigest: inventoryView.environmentDigest,
    networkTransferAllowed: false,
    repositoryDirectory: normalizedRequest.repository === null ? null : normalizedRequest.repository.directory,
    manifestDigest: normalizedRequest.manifest === null ? null : normalizedRequest.manifest.manifestDigest,
    approvedLicenses: [...normalizedRequest.approvedLicenses],
    requiredLicenses,
    requiredBytes: disk.requiredBytes,
    minimumFreeDiskBytes: disk.minimumFreeBytes,
    availableDiskBytes: inventoryView.device.diskAvailableBytes,
    statusType: blockedItems.length === 0 ? "Ready" : "Blocked",
    executable: blockedItems.length === 0,
    readyItems,
    plannedActions: actions,
    blockedItems,
    notReadyItems,
    diagnostics,
    inventorySummary: {
      environmentDigest: inventoryView.environmentDigest,
      device: inventoryView.device,
      tools: inventoryView.tools.map((tool) => ({
        logicalId: tool.logicalId,
        toolType: tool.toolType,
        managementType: tool.managementType,
        version: tool.version,
        statusType: tool.statusType,
        readinessType: tool.readinessType,
        availabilityType: tool.availabilityType,
        executableDigest: tool.executableDigest,
      })),
    },
    userManagedBindings: context.userManagedBindings,
    boundTools: context.toolFacts
      .map((fact) => ({
        toolId: fact.toolId,
        sourceType: fact.sourceType,
        managementType: fact.managementType,
        version: fact.version,
        executableDigest: fact.executableDigest,
        executablePath: fact.executablePath,
        relativeSubdir: fact.relativeSubdir,
      }))
      .sort((left, right) => (left.toolId < right.toolId ? -1 : left.toolId > right.toolId ? 1 : 0)),
  };
  plan.planDigest = computePlanDigest(plan);
  plan.planId = `setup-plan:${plan.planDigest.slice(7, 19)}`;
  return plan;
}
