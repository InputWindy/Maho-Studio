// Per process resource sampling for the host worker layer.
//
// A managed process is sampled while it runs, never after it exits, so the
// receipt describes what actually happened. Nothing is estimated:
//
//   * Windows  `tasklist /v /fi "PID eq <pid>" /fo csv /nh` reports the working
//              set and the CPU time of exactly that PID;
//   * Linux    /proc/<pid>/stat and /proc/<pid>/status report user+system jiffies
//              and VmRSS;
//   * other    `ps -o rss=,time= -p <pid>` reports resident set and CPU time.
//
// When the platform cannot answer, the value is null and the corresponding field
// is `Unavailable` with a reason. A number that was never measured is never
// reported as zero.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const SAMPLE_VALUE_TYPES = Object.freeze(['Measured', 'Unavailable']);
export const SAMPLE_SOURCE_TYPES = Object.freeze(['Tasklist', 'ProcStat', 'Ps', 'None']);

const COLLECTOR_TIMEOUT_MS = 3000;
const MAX_COLLECTOR_BYTES = 64 * 1024;

function collect(command, args) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stdout = '';
    let finished = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      finish(null);
    }, COLLECTOR_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (chunk) => {
      if (finished) return;
      const text = chunk.toString('utf8');
      if (stdout.length + text.length > MAX_COLLECTOR_BYTES) {
        finished = true;
        return;
      }
      stdout += text;
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0 && !finished ? stdout : null);
    });
  });
}

function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quoted) {
      if (character === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
      continue;
    }
    if (character === ',') {
      fields.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  fields.push(current);
  return fields;
}

// "1,234,567 K" in any locale: keep the digits only.
function parseLocaleInteger(text) {
  const digits = String(text).replace(/[^0-9]/g, '');
  if (digits === '') return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : null;
}

// "0:00:03" or "1:02:03:04.500": days, hours, minutes, seconds, fraction.
function parseCpuTime(text) {
  const trimmed = String(text).trim();
  if (trimmed === '') return null;
  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 4) return null;
  const numbers = parts.map((part) => Number(part));
  if (numbers.some((value) => !Number.isFinite(value) || value < 0)) return null;
  let seconds = numbers[numbers.length - 1];
  const minutes = numbers.length >= 2 ? numbers[numbers.length - 2] : 0;
  const hours = numbers.length >= 3 ? numbers[numbers.length - 3] : 0;
  const days = numbers.length >= 4 ? numbers[numbers.length - 4] : 0;
  seconds += minutes * 60 + hours * 3600 + days * 86400;
  return Math.round(seconds * 1000);
}

function unavailable(at, pid, sourceType, reasonType, extra = {}) {
  return {
    at,
    pid,
    memoryBytes: null,
    cpuTimeMs: null,
    memoryType: 'Unavailable',
    cpuTimeType: 'Unavailable',
    sampleSourceType: sourceType,
    reasonType,
    ...extra,
  };
}

async function sampleWindows(pid, at) {
  const output = await collect('tasklist', ['/v', '/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh']);
  if (output === null) return unavailable(at, pid, 'None', 'CollectorUnavailable');
  const line = output.split(/\r?\n/).find((entry) => entry.trim().startsWith('"'));
  if (line === undefined) return unavailable(at, pid, 'Tasklist', 'ProcessNotFound');
  const fields = splitCsvLine(line);
  if (fields.length < 9) return unavailable(at, pid, 'Tasklist', 'UnparsableOutput');
  const memoryKilobytes = parseLocaleInteger(fields[4]);
  const cpuTimeMs = parseCpuTime(fields[7]);
  return {
    at,
    pid,
    memoryBytes: memoryKilobytes === null ? null : memoryKilobytes * 1024,
    cpuTimeMs,
    memoryType: memoryKilobytes === null ? 'Unavailable' : 'Measured',
    cpuTimeType: cpuTimeMs === null ? 'Unavailable' : 'Measured',
    sampleSourceType: 'Tasklist',
    reasonType: memoryKilobytes === null ? 'UnparsableOutput' : null,
  };
}

// Linux reports USER_HZ based jiffies; the value is fixed at 100 on every
// mainstream configuration, and is stated here instead of being guessed per run.
const LINUX_CLOCK_TICKS_PER_SECOND = 100;

function sampleLinux(pid, at) {
  let statText;
  try {
    statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return unavailable(at, pid, 'ProcStat', 'ProcessNotFound');
  }
  const closing = statText.lastIndexOf(')');
  if (closing === -1) return unavailable(at, pid, 'ProcStat', 'UnparsableOutput');
  const rest = statText.slice(closing + 2).trim().split(' ');
  // After the executable name the fields start at field 3, so utime (field 14)
  // is index 11 and stime (field 15) is index 12.
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const cpuTimeMs =
    Number.isFinite(utime) && Number.isFinite(stime)
      ? Math.round(((utime + stime) * 1000) / LINUX_CLOCK_TICKS_PER_SECOND)
      : null;
  let memoryBytes = null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
    if (match !== null) memoryBytes = Number(match[1]) * 1024;
  } catch {
    memoryBytes = null;
  }
  return {
    at,
    pid,
    memoryBytes,
    cpuTimeMs,
    memoryType: memoryBytes === null ? 'Unavailable' : 'Measured',
    cpuTimeType: cpuTimeMs === null ? 'Unavailable' : 'Measured',
    sampleSourceType: 'ProcStat',
    reasonType: memoryBytes === null ? 'MemoryUnavailable' : null,
  };
}

async function samplePosix(pid, at) {
  const output = await collect('ps', ['-o', 'rss=', '-o', 'time=', '-p', String(pid)]);
  if (output === null) return unavailable(at, pid, 'None', 'CollectorUnavailable');
  const fields = output.trim().split(/\s+/);
  if (fields.length < 2) return unavailable(at, pid, 'Ps', 'ProcessNotFound');
  const kilobytes = parseLocaleInteger(fields[0]);
  const cpuTimeMs = parseCpuTime(fields[1]);
  return {
    at,
    pid,
    memoryBytes: kilobytes === null ? null : kilobytes * 1024,
    cpuTimeMs,
    memoryType: kilobytes === null ? 'Unavailable' : 'Measured',
    cpuTimeType: cpuTimeMs === null ? 'Unavailable' : 'Measured',
    sampleSourceType: 'Ps',
    reasonType: null,
  };
}

/** Sample one live process. Never throws and never invents a value. */
export async function sampleProcess(pid, options = {}) {
  const at = (options.clock ? options.clock() : new Date()).toISOString();
  if (!Number.isSafeInteger(pid) || pid <= 0) return unavailable(at, pid ?? null, 'None', 'InvalidPid');
  try {
    if (process.platform === 'win32') return await sampleWindows(pid, at);
    if (process.platform === 'linux') return sampleLinux(pid, at);
    return await samplePosix(pid, at);
  } catch {
    return unavailable(at, pid, 'None', 'CollectorFailed');
  }
}

/**
 * Aggregate the samples of one run. CPU time is cumulative and monotonic, so the
 * last measured value is the total; memory is a snapshot, so the peak is kept.
 */
export function summarizeSamples(samples) {
  const measured = Array.isArray(samples) ? samples.filter((entry) => entry !== null && typeof entry === 'object') : [];
  let peakMemoryBytes = null;
  let latestMemoryBytes = null;
  let cpuTimeMs = null;
  let memoryType = 'Unavailable';
  let cpuTimeType = 'Unavailable';
  let sampleSourceType = 'None';
  for (const sample of measured) {
    if (sample.memoryType === 'Measured' && typeof sample.memoryBytes === 'number') {
      memoryType = 'Measured';
      latestMemoryBytes = sample.memoryBytes;
      peakMemoryBytes = peakMemoryBytes === null ? sample.memoryBytes : Math.max(peakMemoryBytes, sample.memoryBytes);
    }
    if (sample.cpuTimeType === 'Measured' && typeof sample.cpuTimeMs === 'number') {
      cpuTimeType = 'Measured';
      cpuTimeMs = sample.cpuTimeMs;
    }
    if (sample.sampleSourceType !== 'None') sampleSourceType = sample.sampleSourceType;
  }
  return {
    sampleCount: measured.length,
    peakMemoryBytes,
    latestMemoryBytes,
    cpuTimeMs,
    memoryType,
    cpuTimeType,
    sampleSourceType,
  };
}
