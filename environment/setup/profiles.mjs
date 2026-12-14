// Capability profiles and the offline package manifest.
//
// A profile is a *declaration*, not a script: it names the managed directories, offline packages,
// runtime configuration documents and private bindings a machine needs for one class of work. It
// never names a command to run, a model to fetch or a training job to start — those live in
// separate work orders with their own approval and evidence.
//
// Three profile types exist, each pinned to a closed component list:
//
//   InferenceOnly      a managed inference runtime plus its configuration and binding;
//   IsolatedTraining   managed workspaces plus runtime dependency *configuration* only. It
//                      declares no model payload and no training launch, by construction;
//   Authoring3D        a managed 3D authoring environment that reuses an existing DCC tool
//                      whenever one is discovered and runnable.

import path from "node:path";

import {
  MANIFEST_SCHEMA_VERSION,
  PROFILE_SCHEMA_VERSION,
  SetupValidationError,
  assertArray,
  assertBoolean,
  assertByteCount,
  assertDigest,
  assertEnum,
  assertPlainObject,
  assertRelativeSubpath,
  assertString,
  componentTypeValues,
  deploymentTypeValues,
  forbiddenComponentTypeValues,
  profileTypeValues,
  setupDigest,
} from "./schema.mjs";

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const VERSION_TEXT_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const LICENSE_TEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,79}$/;

/**
 * Tool identifiers this pipeline may never install, replace or shadow.
 *
 * `svn` is the user's own version control client: a setup run that replaced it could silently
 * change which working copies a studio sees. A graphics driver is owned by the operating system and
 * the vendor, and replacing it is a reboot-class operation no in-process setup may perform.
 */
export const PROTECTED_TOOL_IDS = Object.freeze([
  "svn",
  "subversion",
  "gpu-driver",
  "nvidia-driver",
  "display-driver",
  "cuda-driver",
]);

/**
 * Interpreter identifiers that are global when they already exist on the machine.
 *
 * Installing a managed copy beside a user managed interpreter is allowed only when no such
 * interpreter is bound; if one is bound, the setup reuses it. Shadowing a global interpreter would
 * change the behaviour of every other tool on the machine, so it is refused rather than merged.
 */
export const GLOBAL_INTERPRETER_IDS = Object.freeze(["python", "python3", "node", "nodejs"]);

/** Component fields that would turn a declaration into an execution order. */
const FORBIDDEN_COMPONENT_FIELDS = Object.freeze([
  "trainingCommand",
  "launchCommand",
  "modelWeightsUrl",
  "modelDownloadUrl",
  "datasetUri",
  "datasetId",
]);

export function isProtectedToolId(toolId) {
  return typeof toolId === "string" && PROTECTED_TOOL_IDS.includes(toolId);
}

export function isGlobalInterpreterId(toolId) {
  return typeof toolId === "string" && GLOBAL_INTERPRETER_IDS.includes(toolId);
}

// ---------------------------------------------------------------------------------------------
// Profile catalog
// ---------------------------------------------------------------------------------------------

const rawProfiles = [
  {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    profileType: "InferenceOnly",
    displayName: "Inference environment only",
    summaryType: "Managed inference runtime, its configuration and a binding to the interpreter.",
    requiresGpu: true,
    minimumFreeDiskBytes: 256 * 1024 * 1024,
    declaration: {
      installTargetType: "ManagedPrefixOnly",
      downloadsModelWeights: false,
      startsTraining: false,
      modifiesUserManagedTools: false,
    },
    managedDirectories: ["cache/inference", "config", "bindings"],
    components: [
      {
        componentId: "inference-runtime",
        componentType: "OfflinePackage",
        packageId: "inference-runtime",
        providesToolId: "python",
        targetSubdir: "runtime/inference",
        deploymentType: "Auto",
      },
      {
        componentId: "inference-binding",
        componentType: "ToolBinding",
        bindingId: "inference-runtime-binding",
        requiresToolId: "python",
      },
      {
        componentId: "inference-config",
        componentType: "RuntimeConfiguration",
        relativePath: "config/inference.json",
        configurationId: "inference-runtime-dependencies",
      },
      {
        componentId: "inference-directory",
        componentType: "ManagedDirectory",
        relativePath: "cache/inference",
      },
    ],
  },
  {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    profileType: "IsolatedTraining",
    displayName: "Isolated training environment",
    summaryType: "Managed workspaces and runtime dependency configuration; no model payload, no training launch.",
    requiresGpu: true,
    minimumFreeDiskBytes: 512 * 1024 * 1024,
    declaration: {
      installTargetType: "ManagedPrefixOnly",
      downloadsModelWeights: false,
      startsTraining: false,
      modifiesUserManagedTools: false,
    },
    managedDirectories: ["workspaces/training", "cache/training", "config", "bindings"],
    components: [
      {
        componentId: "training-runtime",
        componentType: "OfflinePackage",
        packageId: "training-runtime",
        providesToolId: "python",
        targetSubdir: "runtime/training",
        deploymentType: "Auto",
      },
      {
        componentId: "training-binding",
        componentType: "ToolBinding",
        bindingId: "training-runtime-binding",
        requiresToolId: "python",
      },
      {
        componentId: "training-config",
        componentType: "RuntimeConfiguration",
        relativePath: "config/training.json",
        configurationId: "isolated-training-dependencies",
      },
      {
        componentId: "training-workspaces",
        componentType: "ManagedDirectory",
        relativePath: "workspaces/training",
      },
    ],
  },
  {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    profileType: "Authoring3D",
    displayName: "3D authoring environment",
    summaryType: "Managed authoring cache and configuration that reuses an existing DCC tool when possible.",
    requiresGpu: true,
    minimumFreeDiskBytes: 512 * 1024 * 1024,
    declaration: {
      installTargetType: "ManagedPrefixOnly",
      downloadsModelWeights: false,
      startsTraining: false,
      modifiesUserManagedTools: false,
    },
    managedDirectories: ["cache/scenes", "config", "bindings"],
    components: [
      {
        componentId: "dcc-tool",
        componentType: "OfflinePackage",
        packageId: "dcc-blender",
        providesToolId: "blender",
        targetSubdir: "tools/blender",
        deploymentType: "Auto",
      },
      {
        componentId: "dcc-binding",
        componentType: "ToolBinding",
        bindingId: "dcc-binding",
        requiresToolId: "blender",
      },
      {
        componentId: "authoring-config",
        componentType: "RuntimeConfiguration",
        relativePath: "config/authoring.json",
        configurationId: "authoring-dcc-dependencies",
      },
      {
        componentId: "scene-directory",
        componentType: "ManagedDirectory",
        relativePath: "cache/scenes",
      },
    ],
  },
];

/**
 * Validate one profile component.
 *
 * The same normaliser is used for the built-in profile catalog and for a request override, so an
 * override can never introduce a field shape the catalog itself would reject.
 */
export function normalizeProfileComponent(component, pointer) {
  const value = assertPlainObject(component, pointer);
  const componentId = assertString(value.componentId, `${pointer}.componentId`, { pattern: IDENTIFIER_PATTERN });
  const componentType = assertString(value.componentType, `${pointer}.componentType`, { maxLength: 64 });
  for (const field of FORBIDDEN_COMPONENT_FIELDS) {
    if (value[field] !== undefined && value[field] !== null) {
      throw new SetupValidationError(
        `${pointer}.${field}`,
        "a profile component may not carry an execution order or a model location",
      );
    }
  }
  const normalized = { componentId, componentType };
  switch (componentType) {
    case "ManagedDirectory":
      normalized.relativePath = assertRelativeSubpath(value.relativePath, `${pointer}.relativePath`);
      break;
    case "RuntimeConfiguration":
      normalized.relativePath = assertRelativeSubpath(value.relativePath, `${pointer}.relativePath`);
      normalized.configurationId = assertString(value.configurationId, `${pointer}.configurationId`, {
        pattern: IDENTIFIER_PATTERN,
      });
      break;
    case "ToolBinding":
      normalized.bindingId = assertString(value.bindingId, `${pointer}.bindingId`, { pattern: IDENTIFIER_PATTERN });
      normalized.requiresToolId = assertString(value.requiresToolId, `${pointer}.requiresToolId`, {
        maxLength: 64,
      });
      break;
    case "OfflinePackage":
      normalized.packageId = assertString(value.packageId, `${pointer}.packageId`, { pattern: IDENTIFIER_PATTERN });
      normalized.providesToolId = assertString(value.providesToolId, `${pointer}.providesToolId`, { maxLength: 64 });
      normalized.targetSubdir = assertRelativeSubpath(value.targetSubdir, `${pointer}.targetSubdir`);
      normalized.deploymentType = assertEnum(
        value.deploymentType === undefined ? "Auto" : value.deploymentType,
        `${pointer}.deploymentType`,
        deploymentTypeValues,
      );
      normalized.version = value.version === undefined || value.version === null
        ? null
        : assertString(value.version, `${pointer}.version`, { pattern: VERSION_TEXT_PATTERN });
      break;
    default:
      throw new SetupValidationError(
        `${pointer}.componentType`,
        `must be one of ${componentTypeValues.join(", ")}`,
      );
  }
  return Object.freeze(normalized);
}

/**
 * Enforce the profile declaration rules.
 *
 * This is the load-bearing check behind "IsolatedTraining never downloads a model and never starts
 * training": the declaration must say so explicitly, every component must be one of the closed
 * component types, and no component may carry a command or a location that would contradict it.
 */
export function assertProfileDeclaration(profile) {
  const value = assertPlainObject(profile, "profile");
  const declaration = assertPlainObject(value.declaration, "profile.declaration");
  if (declaration.installTargetType !== "ManagedPrefixOnly") {
    throw new SetupValidationError(
      "profile.declaration.installTargetType",
      "a setup profile may only write inside its managed prefix",
    );
  }
  for (const flag of ["downloadsModelWeights", "startsTraining", "modifiesUserManagedTools"]) {
    if (declaration[flag] !== false) {
      throw new SetupValidationError(`profile.declaration.${flag}`, "must be false for a setup profile");
    }
  }
  for (const [index, component] of value.components.entries()) {
    if (forbiddenComponentTypeValues.includes(component.componentType)) {
      throw new SetupValidationError(
        `profile.components[${index}].componentType`,
        `${component.componentType} is not part of environment setup`,
      );
    }
    if (!componentTypeValues.includes(component.componentType)) {
      throw new SetupValidationError(
        `profile.components[${index}].componentType`,
        `must be one of ${componentTypeValues.join(", ")}`,
      );
    }
  }
  return value;
}

function buildProfile(raw, pointer) {
  const profile = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    profileType: assertEnum(raw.profileType, `${pointer}.profileType`, profileTypeValues),
    displayName: assertString(raw.displayName, `${pointer}.displayName`, { maxLength: 120 }),
    summaryType: assertString(raw.summaryType, `${pointer}.summaryType`, { maxLength: 400 }),
    requiresGpu: assertBoolean(raw.requiresGpu, `${pointer}.requiresGpu`),
    minimumFreeDiskBytes: assertByteCount(raw.minimumFreeDiskBytes, `${pointer}.minimumFreeDiskBytes`),
    declaration: Object.freeze({ ...raw.declaration }),
    managedDirectories: Object.freeze(
      raw.managedDirectories.map((entry, index) => assertRelativeSubpath(entry, `${pointer}.managedDirectories[${index}]`)),
    ),
    components: Object.freeze(
      raw.components.map((entry, index) => normalizeProfileComponent(entry, `${pointer}.components[${index}]`)),
    ),
  };
  assertProfileDeclaration(profile);
  return Object.freeze(profile);
}

/** The three profiles, validated and frozen once at load time. */
export const profileCatalog = Object.freeze(
  Object.fromEntries(rawProfiles.map((raw) => {
    const profile = buildProfile(raw, `profileCatalog.${raw.profileType}`);
    return [profile.profileType, profile];
  })),
);

export const profileTypes = Object.freeze(Object.keys(profileCatalog));

/** Resolve a profile by type. Unknown types are refused, never silently downgraded. */
export function getProfile(profileType) {
  const value = assertString(profileType, "request.profileType", { maxLength: 64 });
  const profile = profileCatalog[value];
  if (profile === undefined) {
    throw new SetupValidationError(
      "request.profileType",
      `unknown profile type "${value}"; known types: ${profileTypes.join(", ")}`,
    );
  }
  return profile;
}

// ---------------------------------------------------------------------------------------------
// Offline package manifest
// ---------------------------------------------------------------------------------------------

function compareVersionText(left, right) {
  const leftParts = String(left).split(/(\d+)/).filter((part) => part !== "");
  const rightParts = String(right).split(/(\d+)/).filter((part) => part !== "");
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? "";
    const rightPart = rightParts[index] ?? "";
    if (leftPart === rightPart) continue;
    const leftNumber = /^\d+$/.test(leftPart);
    const rightNumber = /^\d+$/.test(rightPart);
    if (leftNumber && rightNumber) {
      const difference = Number(leftPart) - Number(rightPart);
      if (difference !== 0) return difference < 0 ? -1 : 1;
      continue;
    }
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function normalizePackageFile(file, pointer) {
  const value = assertPlainObject(file, pointer);
  return Object.freeze({
    relativePath: assertRelativeSubpath(value.relativePath, `${pointer}.relativePath`),
    sha256: assertDigest(value.sha256, `${pointer}.sha256`),
    bytes: assertByteCount(value.bytes, `${pointer}.bytes`),
  });
}

/**
 * Validate one package entry and fill its sealed digest when it is omitted.
 *
 * `sha256` is the digest of the canonical `{ packageId, version, files }` record, so a manifest
 * that was edited by hand (a swapped file digest, an added file, a changed version) is detected
 * before any byte is copied. `bytes` must equal the sum of the file sizes, because the planner uses
 * it - together with the measured free space - to decide whether the install can fit at all.
 */
export function validatePackageEntry(entry, pointer = "packageEntry") {
  const value = assertPlainObject(entry, pointer);
  const packageId = assertString(value.packageId, `${pointer}.packageId`, { pattern: IDENTIFIER_PATTERN });
  const version = assertString(value.version, `${pointer}.version`, { pattern: VERSION_TEXT_PATTERN });
  const files = assertArray(value.files, `${pointer}.files`)
    .map((file, index) => normalizePackageFile(file, `${pointer}.files[${index}]`))
    .sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
  if (files.length === 0) throw new SetupValidationError(`${pointer}.files`, "must contain at least one file");
  for (let index = 1; index < files.length; index += 1) {
    if (files[index].relativePath === files[index - 1].relativePath) {
      throw new SetupValidationError(`${pointer}.files`, "must not repeat a relativePath");
    }
  }

  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  const sealedDigest = setupDigest({ packageId, version, files });
  const declaredDigest = value.sha256 === undefined || value.sha256 === null
    ? sealedDigest
    : assertDigest(value.sha256, `${pointer}.sha256`);
  if (declaredDigest !== sealedDigest) {
    throw new SetupValidationError(`${pointer}.sha256`, "does not match the canonical package file list");
  }
  const declaredBytes = value.bytes === undefined || value.bytes === null
    ? bytes
    : assertByteCount(value.bytes, `${pointer}.bytes`);
  if (declaredBytes !== bytes) {
    throw new SetupValidationError(`${pointer}.bytes`, "does not equal the sum of its file sizes");
  }

  return Object.freeze({
    packageId,
    version,
    sha256: sealedDigest,
    bytes,
    licenseType: assertString(value.licenseType, `${pointer}.licenseType`, { pattern: LICENSE_TEXT_PATTERN }),
    requiresLicenseApproval: assertBoolean(
      value.requiresLicenseApproval === undefined ? true : value.requiresLicenseApproval,
      `${pointer}.requiresLicenseApproval`,
    ),
    targetSubdir: assertRelativeSubpath(value.targetSubdir, `${pointer}.targetSubdir`),
    files: Object.freeze(files),
  });
}

/**
 * Build a validated `OfflinePackageManifest`.
 *
 * Packages are sorted by `(packageId, version)` so two manifests with the same content produce the
 * same digest regardless of authoring order.
 */
export function createOfflinePackageManifest(input) {
  const value = assertPlainObject(input, "manifest");
  const manifestId = value.manifestId === undefined || value.manifestId === null
    ? "offline-packages"
    : assertString(value.manifestId, "manifest.manifestId", { pattern: IDENTIFIER_PATTERN });
  const packages = assertArray(value.packages, "manifest.packages")
    .map((entry, index) => validatePackageEntry(entry, `manifest.packages[${index}]`))
    .sort((left, right) => compareVersionText(left.packageId, right.packageId) || compareVersionText(left.version, right.version));
  const seen = new Set();
  for (const entry of packages) {
    const key = `${entry.packageId}@${entry.version}`;
    if (seen.has(key)) {
      throw new SetupValidationError("manifest.packages", `repeats the package ${entry.packageId} version ${entry.version}`);
    }
    seen.add(key);
  }
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    manifestId,
    packages: Object.freeze(packages),
  };
  manifest.manifestDigest = setupDigest({ manifestId, packages });
  return Object.freeze(manifest);
}

/** Re-validate a manifest that came from a file, a request or a plan. */
export function validateOfflinePackageManifest(input, pointer = "manifest") {
  const value = assertPlainObject(input, pointer);
  if (value.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new SetupValidationError(`${pointer}.schemaVersion`, `must be "${MANIFEST_SCHEMA_VERSION}"`);
  }
  const rebuilt = createOfflinePackageManifest({ manifestId: value.manifestId, packages: value.packages });
  if (value.manifestDigest !== undefined && value.manifestDigest !== rebuilt.manifestDigest) {
    throw new SetupValidationError(`${pointer}.manifestDigest`, "does not match the manifest content");
  }
  return rebuilt;
}

/**
 * Choose the package entry a component refers to.
 *
 * An exact `version` wins. Otherwise the highest version wins by a numeric aware comparison, so
 * `1.10.0` beats `1.9.0`. The answer never depends on manifest authoring order.
 */
export function findPackageEntry(manifest, packageId, version = null) {
  const candidates = manifest.packages.filter((entry) => entry.packageId === packageId);
  if (candidates.length === 0) return null;
  if (version !== null) {
    return candidates.find((entry) => entry.version === version) ?? null;
  }
  return candidates.reduce((best, entry) => (compareVersionText(entry.version, best.version) > 0 ? entry : best));
}

/** Absolute directory the payload of one package lives in inside the local, offline repository. */
export function packagePayloadDirectory(repositoryDirectory, entry) {
  return path.join(repositoryDirectory, entry.packageId, entry.version);
}

export { compareVersionText };
