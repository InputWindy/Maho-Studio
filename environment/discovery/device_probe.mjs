// Read-only device capability probe.
//
// Sources, all of them built into Node 24 or the operating system:
//   * CPU and memory            - `node:os`
//   * disk capacity and free    - `node:fs.statfs` (no temporary file is ever written)
//   * GPU name/driver/VRAM      - `nvidia-smi --query-gpu=...` with a hard timeout
//
// The probe never reads a host name, a user name or a home directory. Every measured value is
// optional in the schema so that a failed probe reports a diagnostic instead of inventing a
// number, and the capability digest is computed only over stable identity fields - never over
// free memory or free disk, which change between two runs.

import { statfs } from "node:fs/promises";
import os from "node:os";
import process from "node:process";

import { normalizeNewlines } from "./digest.mjs";
import { pathEnvironmentDirectories, resolveExecutable, runReadOnlyProcess } from "./exec.mjs";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  DISCOVERY_SCHEMA_VERSION,
  computeDeviceCapabilityDigest,
  createDiagnostic,
  diagnosticCodes,
  validateDeviceReport,
} from "./schema.mjs";

export const GPU_QUERY_ARGS = Object.freeze([
  "--query-gpu=name,driver_version,memory.total,memory.free",
  "--format=csv,noheader,nounits",
]);

/** Default GPU probe: resolve `nvidia-smi` on PATH and ask it one read-only question. */
export async function defaultGpuProbeRunner({ timeoutMs, env = process.env }) {
  const resolution = resolveExecutable({
    searchNames: ["nvidia-smi"],
    searchDirectories: pathEnvironmentDirectories(env),
  });
  if (resolution === null) return { statusType: "Missing", stdout: "", stderr: "" };
  return runReadOnlyProcess({ filePath: resolution.executablePath, args: GPU_QUERY_ARGS, timeoutMs, env });
}

/**
 * Probe CPU, memory, disk and GPU capability.
 *
 * `options.gpuProbeRunner` is injectable so a test can pin down the CPU-only, timeout and
 * missing-command answers without depending on the machine it runs on.
 */
export async function probeDevice(options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const targetDirectory = options.targetDirectory ?? process.cwd();
  const gpuProbeRunner = options.gpuProbeRunner ?? defaultGpuProbeRunner;

  const cpu = probeCpu();
  const memory = probeMemory();
  const disk = await probeDisk(targetDirectory, options.targetDirectory !== undefined && options.targetDirectory !== null);
  const gpu = await probeGpu({ timeoutMs, env, gpuProbeRunner });

  const report = {
    schemaVersion: DISCOVERY_SCHEMA_VERSION,
    cpu,
    memory,
    disk,
    gpu,
    diagnostics: [...disk.diagnostics],
  };
  delete report.disk.diagnostics;
  const capabilityDigest = computeDeviceCapabilityDigest(report);
  report.capabilityDigest = capabilityDigest;
  validateDeviceReport(report);
  return report;
}

function probeCpu() {
  const processors = os.cpus();
  return {
    platformType: process.platform,
    architectureType: os.arch(),
    logicalCoreCount: Math.max(1, processors.length),
    modelSummary: processors.length > 0 ? String(processors[0].model ?? "").trim() || "Unknown processor" : "Unknown processor",
    operatingSystemRelease: os.release(),
    runtimeVersion: process.version,
  };
}

function probeMemory() {
  return {
    totalBytes: os.totalmem(),
    availableBytes: os.freemem(),
  };
}

async function probeDisk(targetDirectory, explicitTarget) {
  const diskScopeType = explicitTarget ? "ExplicitTarget" : "WorkingDirectory";
  try {
    const stats = await statfs(targetDirectory, { bigint: true });
    return {
      diskScopeType,
      totalBytes: Number(stats.bsize * stats.blocks),
      availableBytes: Number(stats.bsize * stats.bavail),
      blockSizeBytes: Number(stats.bsize),
      diagnostics: [],
    };
  } catch {
    return {
      diskScopeType,
      totalBytes: null,
      availableBytes: null,
      blockSizeBytes: null,
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.diskProbeFailed,
          "Warning",
          "The disk capacity query failed for the selected volume; capacity and free space are reported as unknown rather than guessed.",
        ),
      ],
    };
  }
}

async function probeGpu({ timeoutMs, env, gpuProbeRunner }) {
  let outcome;
  try {
    outcome = await gpuProbeRunner({ timeoutMs, env, args: GPU_QUERY_ARGS });
  } catch {
    return {
      gpuSupportType: "Unknown",
      devices: [],
      diagnostics: [
        createDiagnostic(diagnosticCodes.gpuProbeFailed, "Warning", "The GPU probe runner failed before it could return an answer."),
      ],
    };
  }

  const statusType = outcome?.statusType ?? "Failed";
  if (statusType === "Missing") {
    return {
      gpuSupportType: "CpuOnly",
      devices: [],
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.gpuProbeCommandMissing,
          "Info",
          "No NVIDIA query command is available on the search path; this machine is treated as CPU only.",
        ),
      ],
    };
  }
  if (statusType === "TimedOut") {
    return {
      gpuSupportType: "Unknown",
      devices: [],
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.gpuProbeTimeout,
          "Warning",
          "The NVIDIA query command did not answer inside the probe timeout; GPU capability is unknown.",
        ),
      ],
    };
  }
  if (statusType !== "Ok") {
    return {
      gpuSupportType: "CpuOnly",
      devices: [],
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.gpuProbeFailed,
          "Warning",
          "The NVIDIA query command exited without a device list; the probe records CPU-only capability instead of assuming a working GPU.",
        ),
      ],
    };
  }

  const devices = parseNvidiaSmiOutput(outcome.stdout ?? "");
  if (devices === null) {
    return {
      gpuSupportType: "Unknown",
      devices: [],
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.gpuProbeFailed,
          "Warning",
          "The NVIDIA query command returned output this probe could not parse; GPU capability is unknown.",
        ),
      ],
    };
  }
  if (devices.length === 0) {
    return {
      gpuSupportType: "CpuOnly",
      devices: [],
      diagnostics: [
        createDiagnostic(
          diagnosticCodes.gpuNoDeviceDetected,
          "Info",
          "The NVIDIA query command returned no device rows; this machine is treated as CPU only.",
        ),
      ],
    };
  }
  return { gpuSupportType: "NvidiaGpu", devices, diagnostics: [] };
}

/**
 * Parse `nvidia-smi --format=csv,noheader,nounits` rows.
 *
 * Returns null when the output is malformed. GPU names may contain commas, so the last three
 * columns are read from the right and every preceding column is part of the model name.
 */
export function parseNvidiaSmiOutput(stdout) {
  const devices = [];
  for (const line of normalizeNewlines(stdout).split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const columns = trimmed.split(",").map((column) => column.trim());
    if (columns.length < 4) return null;
    const memoryFreeMib = Number(columns[columns.length - 1]);
    const memoryTotalMib = Number(columns[columns.length - 2]);
    const driverVersion = columns[columns.length - 3];
    const modelSummary = columns.slice(0, columns.length - 3).join(", ");
    if (!Number.isFinite(memoryTotalMib) || !Number.isFinite(memoryFreeMib)) return null;
    if (modelSummary === "" || driverVersion === "") return null;
    devices.push({ modelSummary, driverVersion, memoryTotalMib, memoryFreeMib });
  }
  return devices;
}

/** Render a byte count for CLI output without exposing any path. */
export function formatByteCount(bytes) {
  if (bytes === null || bytes === undefined) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}
