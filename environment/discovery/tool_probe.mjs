// Read-only tool probe: identity, version compatibility and real runnability.
//
// For every tool the probe answers four separate questions and never conflates them:
//   1. does the executable file exist here                       -> statusType "Installed"
//   2. does a version parse and satisfy the configured range     -> statusType "VersionCompatible"
//   3. does a minimal real invocation exit 0 inside its timeout  -> statusType "Runnable"
//   4. does the tool need a human decision before it may be used -> readinessType "ManualConfigRequired"
//
// The executable is hashed byte for byte, so replacing the file behind an unchanged path is
// always detected even when the reported version string stays the same.

import process from "node:process";

import { digestOfValue, normalizeNewlines, normalizeOutput, sha256File, sha256Text } from "./digest.mjs";
import { pathEnvironmentDirectories, resolveExecutable, runReadOnlyProcess } from "./exec.mjs";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_SMOKE_TIMEOUT_MS,
  DiscoveryValidationError,
  DISCOVERY_SCHEMA_VERSION,
  createDiagnostic,
  deriveToolReadiness,
  diagnosticCodes,
  validateToolDescriptor,
  validateToolRecord,
} from "./schema.mjs";
import { satisfiesVersionRange } from "./version_range.mjs";

export const PROBE_MARKER = "MAHO_PROBE_OK";

const rawToolSpecs = {
  blender: {
    logicalId: "blender",
    toolType: "DccTool",
    displayName: "Blender",
    searchNames: ["blender"],
    versionArgs: ["--version"],
    versionRegex: "Blender\\s+(\\d+\\.\\d+\\.\\d+)",
    versionRange: ">=3.6.0",
    smokeTest: {
      args: ["--background", "--factory-startup", "--python-expr", `print('${PROBE_MARKER}')`],
      expectMarker: PROBE_MARKER,
    },
  },
  houdini: {
    logicalId: "houdini",
    toolType: "DccTool",
    displayName: "Houdini",
    searchNames: ["hython", "houdini"],
    versionArgs: ["--version"],
    versionRegex: "Houdini\\s+(\\d+\\.\\d+(?:\\.\\d+)?)",
    versionRange: ">=19.5.0",
  },
  python: {
    logicalId: "python",
    toolType: "LanguageRuntime",
    displayName: "Python",
    searchNames: ["python", "python3"],
    versionArgs: ["--version"],
    versionRegex: "Python\\s+(\\d+\\.\\d+\\.\\d+)",
    versionRange: ">=3.9.0",
    smokeTest: { args: ["-c", `print('${PROBE_MARKER}')`], expectMarker: PROBE_MARKER },
  },
  node: {
    logicalId: "node",
    toolType: "LanguageRuntime",
    displayName: "Node.js",
    searchNames: ["node"],
    versionArgs: ["--version"],
    versionRegex: "v(\\d+\\.\\d+\\.\\d+)",
    versionRange: ">=20.0.0",
    smokeTest: { args: ["-e", `process.stdout.write('${PROBE_MARKER}')`], expectMarker: PROBE_MARKER },
  },
  git: {
    logicalId: "git",
    toolType: "BuildTool",
    displayName: "Git",
    searchNames: ["git"],
    versionArgs: ["--version"],
    versionRegex: "git version (\\d+\\.\\d+\\.\\d+)",
    versionRange: ">=2.30.0",
    smokeTest: { args: ["--exec-path"], expectMarker: null },
  },
  svn: {
    logicalId: "svn",
    toolType: "VersionControl",
    displayName: "Subversion client",
    searchNames: ["svn"],
    versionArgs: ["--version", "--quiet"],
    versionRegex: "(\\d+\\.\\d+\\.\\d+)",
    versionRange: ">=1.8.0",
    managementType: "UserManagedReadOnly",
    requiresUserConfirmation: true,
  },
};

/** Identifiers of the built-in read-only tool specifications. */
export const builtInToolIds = Object.freeze(Object.keys(rawToolSpecs));

/**
 * Built-in specifications, validated once at load time.
 *
 * The Subversion entry is deliberately version-query only: it declares `UserManagedReadOnly`,
 * requires explicit user confirmation and carries no smoke test, so discovery can never run a
 * command that reads credentials, edits configuration or opens a network session.
 */
export const builtInToolSpecs = Object.freeze(
  Object.fromEntries(
    Object.entries(rawToolSpecs).map(([identifier, spec]) => {
      const descriptor = validateToolDescriptor(spec, `builtInToolSpecs.${identifier}`);
      if (descriptor.logicalId !== identifier) {
        throw new Error(`built-in tool spec ${identifier} must use the matching logicalId`);
      }
      return [identifier, descriptor];
    }),
  ),
);

/** Resolve a tool identifier or an inline descriptor into a validated descriptor. */
export function resolveToolDescriptor(entry, pointer = "tool") {
  if (typeof entry === "string") {
    const descriptor = builtInToolSpecs[entry];
    if (descriptor === undefined) {
      throw new DiscoveryValidationError(pointer, `unknown built-in tool "${entry}"; known tools: ${builtInToolIds.join(", ")}`);
    }
    return descriptor;
  }
  return validateToolDescriptor(entry, pointer);
}

/** Build the ordered, de-duplicated directory list used by every tool probe. */
export function buildSearchDirectories({ searchPaths = [], usePathEnvironment = true, env = process.env } = {}) {
  const candidates = [...searchPaths, ...(usePathEnvironment ? pathEnvironmentDirectories(env) : [])];
  const seen = new Set();
  const directories = [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate === "") continue;
    const dedupeKey = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    directories.push(candidate);
  }
  return directories;
}

/**
 * Extract a version from captured command output.
 *
 * A descriptor pattern wins; otherwise the first dotted numeric token is used. The result is
 * returned as text so the public record never has to guess at a numeric representation.
 */
export function extractVersion(output, versionRegex = null) {
  const text = normalizeOutput(output);
  if (versionRegex !== null) {
    const match = new RegExp(versionRegex).exec(text);
    if (match === null) return null;
    const candidate = (match[1] ?? match[0]).trim();
    return candidate === "" ? null : candidate;
  }
  const generic = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(text);
  return generic === null ? null : generic[1];
}

function capturedText(outcome) {
  return `${normalizeOutput(outcome.stdout ?? "")}\n${normalizeOutput(outcome.stderr ?? "")}`.trim();
}

/**
 * Probe one tool.
 *
 * Returns `{ record, local }`: the record is the public, path-free view; the local part holds the
 * absolute executable path and the search trace and must only ever be handed to the private
 * binding store.
 */
export async function probeTool(toolDescriptor, options = {}) {
  const descriptor = validateToolDescriptor(toolDescriptor);
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const smokeTimeoutMs = options.smokeTimeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS;
  const searchPaths = options.searchPaths ?? [];
  const usePathEnvironment = options.usePathEnvironment !== false;
  const searchDirectories =
    options.searchDirectories ?? buildSearchDirectories({ searchPaths, usePathEnvironment, env });
  const explicitSearchPathCount = Number.isInteger(options.explicitSearchPathCount)
    ? options.explicitSearchPathCount
    : searchPaths.length;
  const environmentDigest =
    options.environmentDigest ?? digestOfValue({ discoverySchemaVersion: DISCOVERY_SCHEMA_VERSION });
  const lastVerifiedAt = new Date().toISOString();

  const diagnostics = [];
  const resolution = resolveExecutable({ searchNames: descriptor.searchNames, searchDirectories });

  if (resolution === null) {
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.toolMissing,
        "Error",
        `No executable named ${descriptor.searchNames.join(" or ")} was found in the ${searchDirectories.length} configured search directories.`,
      ),
    );
    const readiness = deriveToolReadiness({
      executableInstalled: false,
      versionProbeType: "NotRun",
      runtimeProbeType: "NotRun",
    });
    return {
      record: buildRecord({ descriptor, environmentDigest, diagnostics, readiness, version: null, versionCompatible: null, versionProbeType: "NotRun", runtimeProbeType: "NotRun", executableDigest: null, revisionDigest: null, versionOutputDigest: null }),
      local: buildLocal({
        descriptor,
        executablePath: null,
        executableDigest: null,
        revisionDigest: null,
        version: null,
        lastVerifiedAt,
        readiness,
        resolvedFromPathEnvironment: false,
        searchDirectoryIndex: null,
        searchName: null,
      }),
    };
  }

  let executableDigest = null;
  try {
    executableDigest = await sha256File(resolution.executablePath);
  } catch {
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.executableDigestUnavailable,
        "Warning",
        "The executable digest could not be computed, so byte-level revision tracking is unavailable for this tool.",
      ),
    );
  }

  const versionOutcome = await runReadOnlyProcess({
    filePath: resolution.executablePath,
    args: descriptor.versionArgs,
    timeoutMs,
    env,
  });

  let version = null;
  let versionProbeType = "NotRun";
  let versionOutputDigest = null;

  if (versionOutcome.statusType === "Ok") {
    const output = capturedText(versionOutcome);
    versionOutputDigest = sha256Text(output);
    version = extractVersion(output, descriptor.versionRegex);
    if (version === null) {
      versionProbeType = "Failed";
      diagnostics.push(
        createDiagnostic(
          diagnosticCodes.versionParseFailed,
          "Error",
          descriptor.versionRegex === null
            ? "The version command exited 0 but its output contained no recognisable version."
            : "The version command exited 0 but its output did not match the configured version pattern.",
        ),
      );
    } else {
      versionProbeType = "Passed";
    }
  } else if (versionOutcome.statusType === "TimedOut") {
    versionProbeType = "TimedOut";
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.versionCommandTimeout,
        "Error",
        `The version command did not finish inside ${timeoutMs} ms; its process tree was terminated and availability stays unknown.`,
      ),
    );
  } else if (versionOutcome.statusType === "Missing") {
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.toolMissing,
        "Error",
        "The discovered executable could not be started for the version query; the file may have moved between discovery and execution.",
      ),
    );
  } else if (versionOutcome.statusType === "PermissionDenied") {
    versionProbeType = "Failed";
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.executablePermissionDenied,
        "Error",
        "The operating system refused to start the discovered executable for the version query; a manual permission decision is required.",
      ),
    );
  } else {
    versionProbeType = "Failed";
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.versionCommandFailed,
        "Error",
        versionOutcome.exitCode === null || versionOutcome.exitCode === undefined
          ? "The version command ended without an exit code."
          : `The version command exited with code ${versionOutcome.exitCode}.`,
      ),
    );
  }

  let versionCompatible = null;
  if (version !== null && descriptor.versionRange !== null) {
    versionCompatible = satisfiesVersionRange(version, descriptor.versionRange);
    if (versionCompatible === false) {
      diagnostics.push(
        createDiagnostic(
          diagnosticCodes.versionIncompatible,
          "Error",
          `Version ${version} does not satisfy the required range ${descriptor.versionRange}.`,
        ),
      );
    }
  }

  let runtimeProbeType = descriptor.smokeTest === null ? "NotDefined" : "Skipped";
  if (descriptor.smokeTest !== null && versionProbeType === "Passed" && versionCompatible !== false) {
    const smokeTimeout = descriptor.smokeTest.timeoutMs ?? smokeTimeoutMs;
    const smokeOutcome = await runReadOnlyProcess({
      filePath: resolution.executablePath,
      args: descriptor.smokeTest.args,
      timeoutMs: smokeTimeout,
      env,
    });
    if (smokeOutcome.statusType === "Ok") {
      const combined = normalizeNewlines(`${smokeOutcome.stdout ?? ""}\n${smokeOutcome.stderr ?? ""}`);
      if (descriptor.smokeTest.expectMarker === null || combined.includes(descriptor.smokeTest.expectMarker)) {
        runtimeProbeType = "Passed";
      } else {
        runtimeProbeType = "Failed";
        diagnostics.push(
          createDiagnostic(
            diagnosticCodes.smokeTestFailed,
            "Error",
            "The smoke test exited 0 but did not print the expected marker, so the tool is not treated as runnable.",
          ),
        );
      }
    } else if (smokeOutcome.statusType === "TimedOut") {
      runtimeProbeType = "TimedOut";
      diagnostics.push(
        createDiagnostic(
          diagnosticCodes.smokeTestTimeout,
          "Error",
          `The smoke test did not finish inside ${smokeTimeout} ms and its process tree was terminated; the tool is not treated as runnable.`,
        ),
      );
    } else {
      runtimeProbeType = "Failed";
      diagnostics.push(
        createDiagnostic(
          diagnosticCodes.smokeTestFailed,
          "Error",
          "The smoke test could not complete successfully, so the tool is not treated as runnable.",
        ),
      );
    }
  }

  if (descriptor.requiresUserConfirmation) {
    diagnostics.push(
      createDiagnostic(
        diagnosticCodes.userConfirmationRequired,
        "Info",
        "This tool is user managed and read-only: discovery ran only its version query and never read credentials, changed configuration or opened a network session. User confirmation is required before any write, login or repository operation.",
      ),
    );
  }

  const readiness = deriveToolReadiness({
    executableInstalled: true,
    versionProbeType,
    versionParsed: version !== null,
    versionCompatible,
    runtimeProbeType,
    requiresUserConfirmation: descriptor.requiresUserConfirmation,
  });

  const revisionDigest =
    executableDigest === null
      ? null
      : digestOfValue({ logicalId: descriptor.logicalId, version, versionOutputDigest, executableDigest });

  return {
    record: buildRecord({
      descriptor,
      environmentDigest,
      diagnostics,
      readiness,
      version,
      versionCompatible,
      versionProbeType,
      runtimeProbeType,
      executableDigest,
      revisionDigest,
      versionOutputDigest,
    }),
    local: buildLocal({
      descriptor,
      executablePath: resolution.executablePath,
      executableDigest,
      revisionDigest,
      version,
      lastVerifiedAt,
      readiness,
      resolvedFromPathEnvironment: resolution.searchDirectoryIndex >= explicitSearchPathCount,
      searchDirectoryIndex: resolution.searchDirectoryIndex,
      searchName: resolution.searchName,
    }),
  };
}

/** Probe a list of tool identifiers and/or inline descriptors, sequentially. */
export async function probeTools(toolEntries, options = {}) {
  const descriptors = toolEntries.map((entry, index) => resolveToolDescriptor(entry, `tools[${index}]`));
  const searchDirectories =
    options.searchDirectories ?? buildSearchDirectories({ searchPaths: options.searchPaths ?? [], usePathEnvironment: options.usePathEnvironment !== false, env: options.env ?? process.env });
  const results = [];
  for (const descriptor of descriptors) {
    results.push(await probeTool(descriptor, { ...options, searchDirectories, explicitSearchPathCount: options.searchPaths?.length ?? 0 }));
  }
  return results;
}

function buildRecord({
  descriptor,
  environmentDigest,
  diagnostics,
  readiness,
  version,
  versionCompatible,
  versionProbeType,
  runtimeProbeType,
  executableDigest,
  revisionDigest,
  versionOutputDigest,
}) {
  return validateToolRecord({
    logicalId: descriptor.logicalId,
    toolType: descriptor.toolType,
    displayName: descriptor.displayName,
    version,
    versionRange: descriptor.versionRange,
    versionCompatible,
    versionProbeType,
    runtimeProbeType,
    probePolicyType: descriptor.probePolicyType,
    probeScopeType: "ReadOnly",
    managementType: descriptor.managementType,
    installAllowed: false,
    overwriteAllowed: false,
    executableDigest,
    revisionDigest,
    versionOutputDigest,
    environmentDigest,
    statusType: readiness.statusType,
    readinessType: readiness.readinessType,
    availabilityType: readiness.availabilityType,
    diagnostics,
  });
}

function buildLocal({
  descriptor,
  executablePath,
  executableDigest,
  revisionDigest,
  version,
  lastVerifiedAt,
  readiness,
  resolvedFromPathEnvironment,
  searchDirectoryIndex,
  searchName,
}) {
  return {
    logicalId: descriptor.logicalId,
    executablePath,
    executableDigest,
    revisionDigest,
    version,
    lastVerifiedAt,
    managementType: descriptor.managementType,
    statusType: readiness.statusType,
    readinessType: readiness.readinessType,
    availabilityType: readiness.availabilityType,
    resolvedFromPathEnvironment,
    searchDirectoryIndex,
    searchName,
  };
}
