// Read-only child-process execution with hard timeouts and process-tree termination.
//
// Every probe in this layer runs through this module. Nothing here writes files, changes
// configuration or opens a network session; it only starts a short-lived child process and
// captures its stdout/stderr. Windows batch shims are launched through the command interpreter
// because Node cannot spawn them directly, and every timeout kills the whole child tree so a
// hanging wrapper cannot outlive the probe.

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const MAX_CAPTURED_BYTES = 256 * 1024;
const TERMINATION_GRACE_MS = 2000;

/** Executable extensions searched on Windows; empty on other platforms. */
export function platformPathExtensions() {
  if (process.platform !== "win32") return [];
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  return raw
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean);
}

/** Directories listed by the PATH environment variable, in search order. */
export function pathEnvironmentDirectories(env = process.env) {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(path.delimiter)
    .map((directory) => directory.trim())
    .filter(Boolean);
}

/**
 * Resolve the first regular file matching one of `searchNames` inside `searchDirectories`.
 *
 * Only existing regular files are returned; a directory that happens to share the tool name is
 * never treated as an executable. The returned `searchDirectory` lets the private binding record
 * the local search trace without ever shipping it in the public record.
 */
export function resolveExecutable({ searchNames, searchDirectories, pathExtensions = platformPathExtensions() }) {
  for (let index = 0; index < searchDirectories.length; index += 1) {
    const directory = searchDirectories[index];
    for (const name of searchNames) {
      for (const candidateName of candidateNames(name, pathExtensions)) {
        const candidatePath = path.resolve(directory, candidateName);
        if (isRegularFile(candidatePath)) {
          return { executablePath: candidatePath, searchDirectory: directory, searchDirectoryIndex: index, searchName: name };
        }
      }
    }
  }
  return null;
}

function candidateNames(name, pathExtensions) {
  const names = [name];
  if (path.extname(name) === "") {
    for (const extension of pathExtensions) {
      const lowered = extension.toLowerCase();
      names.push(name + lowered);
      const upper = extension.toUpperCase();
      if (upper !== lowered) names.push(name + upper);
    }
  }
  return [...new Set(names)];
}

function isRegularFile(candidatePath) {
  try {
    return statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Run one child process and capture a bounded amount of output.
 *
 * Resolves - never rejects - with a statusType of "Ok", "Missing", "PermissionDenied", "TimedOut"
 * or "Failed". The caller turns that into a diagnostic; no raw filesystem error message leaves
 * this module because those messages tend to embed local absolute paths.
 */
export function runReadOnlyProcess({
  filePath,
  args = [],
  timeoutMs,
  cwd,
  env = process.env,
  maxBytes = MAX_CAPTURED_BYTES,
}) {
  return new Promise((resolve) => {
    const invocation = buildInvocation(filePath, args);
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let child;
    let timer = null;
    let hardDeadline = null;

    const finish = (statusType, details = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardDeadline);
      resolve({ statusType, stdout, stderr, truncated, timedOut, ...details });
    };

    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
    } catch (error) {
      clearTimeout(timer);
      clearTimeout(hardDeadline);
      settled = true;
      resolve({
        statusType: mapSpawnError(error),
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
        exitCode: null,
        signalType: null,
        errorCode: error?.code ?? null,
      });
      return;
    }

    const appendCaptured = (existing, chunk) => {
      const text = chunk.toString("utf8");
      if (existing.length >= maxBytes) {
        truncated = true;
        return existing;
      }
      const remaining = maxBytes - existing.length;
      if (text.length > remaining) truncated = true;
      return existing + text.slice(0, remaining);
    };

    child.stdout.on("data", (chunk) => {
      stdout = appendCaptured(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendCaptured(stderr, chunk);
    });

    timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutMs);
    hardDeadline = setTimeout(() => finish("TimedOut", { exitCode: null, signalType: null, errorCode: null }), timeoutMs + TERMINATION_GRACE_MS);
    child.on("error", (error) => {
      finish(mapSpawnError(error), { exitCode: null, signalType: null, errorCode: error?.code ?? null });
    });

    child.on("close", (exitCode, signalType) => {
      const statusType = timedOut ? "TimedOut" : exitCode === 0 ? "Ok" : "Failed";
      finish(statusType, { exitCode: exitCode === undefined ? null : exitCode, signalType: signalType ?? null, errorCode: null });
    });
  });
}

function buildInvocation(filePath, args) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(filePath)) {
    const commandInterpreter = process.env.ComSpec || "cmd.exe";
    const quotedArgs = args.map(quoteWindowsArgument).join(" ");
    const commandLine = `"${filePath}"${quotedArgs === "" ? "" : ` ${quotedArgs}`}`;
    return {
      command: commandInterpreter,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: filePath, args, windowsVerbatimArguments: false };
}

function quoteWindowsArgument(value) {
  const text = String(value);
  if (text === "") return '""';
  if (!/[\s"&|<>^()]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function terminateProcessTree(child) {
  if (!child || typeof child.pid !== "number") return;
  if (process.platform === "win32") {
    try {
      const killer = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `taskkill /pid ${child.pid} /t /f`], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {});
      killer.unref();
    } catch {
      // The fallback below still tries to signal the direct child.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone; the close event settles the promise.
  }
}

function mapSpawnError(error) {
  const code = error?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "Missing";
  if (code === "EACCES" || code === "EPERM") return "PermissionDenied";
  return "Failed";
}
