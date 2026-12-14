// Single entry point for the environment discovery layer.
//
// `discoverEnvironment` performs one read-only pass over device capability and the requested
// tools, and returns a result that can be projected into either of the two outputs:
//   * `createPublicReport(result)`     - path free, safe to store anywhere;
//   * `saveLocalBinding(path, result)` - private, machine specific, never committed.

import process from "node:process";

import { probeDevice } from "./device_probe.mjs";
import {
  DISCOVERY_SCHEMA_VERSION,
  aggregateAvailabilityType,
  findMachinePathLeaks,
  validateDiscoveryOptions,
} from "./schema.mjs";
import { buildSearchDirectories, builtInToolIds, probeTool, resolveToolDescriptor } from "./tool_probe.mjs";

export * from "./digest.mjs";
export * from "./version_range.mjs";
export * from "./exec.mjs";
export * from "./schema.mjs";
export {
  createPublicReport,
  describeBindingDrift,
  detectBindingDrift,
  loadLocalBinding,
  projectPublicDevice,
  publicRecordText,
  saveLocalBinding,
} from "./binding_store.mjs";
export { defaultGpuProbeRunner, formatByteCount, parseNvidiaSmiOutput, probeDevice } from "./device_probe.mjs";
export {
  PROBE_MARKER,
  buildSearchDirectories,
  builtInToolIds,
  builtInToolSpecs,
  extractVersion,
  probeTool,
  probeTools,
  resolveToolDescriptor,
} from "./tool_probe.mjs";

/**
 * Run one complete read-only discovery pass.
 *
 * `options.tools` accepts built-in identifiers ("node", "git", ...) and/or inline descriptors, so
 * a caller can probe an additional tool without changing this module. The result keeps the local
 * search trace and executable paths under `local` / `tools[].local`; only
 * `createPublicReport(result)` may leave the machine.
 */
export async function discoverEnvironment(options = {}) {
  const normalized = validateDiscoveryOptions(options);
  const toolEntries = normalized.tools.length === 0 ? [...builtInToolIds] : normalized.tools;
  const descriptors = toolEntries.map((entry, index) => resolveToolDescriptor(entry, `options.tools[${index}]`));
  const searchDirectories = buildSearchDirectories({
    searchPaths: normalized.searchPaths,
    usePathEnvironment: normalized.usePathEnvironment,
  });

  const generatedAt = new Date().toISOString();
  const device = await probeDevice({
    targetDirectory: normalized.targetDirectory ?? undefined,
    timeoutMs: normalized.timeoutMs,
    gpuProbeRunner: normalized.gpuProbeRunner ?? undefined,
  });

  const tools = [];
  for (const descriptor of descriptors) {
    tools.push(
      await probeTool(descriptor, {
        searchDirectories,
        explicitSearchPathCount: normalized.searchPaths.length,
        timeoutMs: normalized.timeoutMs,
        smokeTimeoutMs: normalized.smokeTimeoutMs,
        environmentDigest: device.capabilityDigest,
      }),
    );
  }

  const records = tools.map((entry) => entry.record);
  return {
    schemaVersion: DISCOVERY_SCHEMA_VERSION,
    generatedAt,
    environmentDigest: device.capabilityDigest,
    availabilityType: aggregateAvailabilityType(records),
    includeMeasurementSamples: normalized.includeMeasurementSamples,
    device,
    tools,
    local: {
      searchPaths: searchDirectories,
      pathEnvironmentUsed: normalized.usePathEnvironment,
      searchNames: [...new Set(descriptors.flatMap((descriptor) => descriptor.searchNames))],
      targetDirectory: normalized.targetDirectory ?? process.cwd(),
    },
  };
}

/**
 * Project a discovery result into the frozen protocol `Probe` shape.
 *
 * `environment` is the environment digest, `diagnostics` carry the per-tool codes with the logical
 * tool identity in `resourceId`, and nothing beyond the protocol fields is added.
 */
export function toProtocolProbe(discoveryResult, options = {}) {
  const records = discoveryResult.tools.map((entry) => entry.record ?? entry);
  const diagnostics = [];
  for (const record of records) {
    for (const diagnostic of record.diagnostics) {
      diagnostics.push({ ...diagnostic, resourceId: record.logicalId });
    }
  }
  return {
    offerId: options.offerId ?? "studio.discovery.environment/1.0",
    availabilityType: aggregateAvailabilityType(records),
    environment: discoveryResult.environmentDigest,
    diagnostics,
  };
}

/** Return only the machine path leaks found in a public record; an empty array means clean. */
export function auditPublicRecord(record) {
  return findMachinePathLeaks(record);
}
