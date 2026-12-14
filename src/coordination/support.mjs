// Shared vocabulary for the coordination layer and the host authority adapter.
// Pure computation: no filesystem access, no environment access and no clock
// read of its own. Time is always supplied by the caller.

import { isValidUtcTime } from '../core/validators.mjs';

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function diagnostic(code, message, extra) {
  const entry = { code, severityType: 'Error', message };
  if (isPlainObject(extra)) {
    if (typeof extra.resourceId === 'string' && extra.resourceId.length > 0) entry.resourceId = extra.resourceId;
    if (Array.isArray(extra.evidence) && extra.evidence.length > 0) entry.evidence = extra.evidence;
  }
  return entry;
}

export function ok(value) {
  return { statusType: 'Ok', value };
}

export function rejected(code, message, extra) {
  return { statusType: 'Rejected', diagnostics: [diagnostic(code, message, extra)] };
}

export function nowIso(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('nowIso expects a valid Date');
  }
  return date.toISOString();
}

export function parseUtcMs(value) {
  if (!isValidUtcTime(value)) return null;
  return Date.parse(value);
}

export function earlierTime(left, right) {
  const leftMs = parseUtcMs(left);
  const rightMs = parseUtcMs(right);
  if (leftMs === null) return right;
  if (rightMs === null) return left;
  return leftMs <= rightMs ? left : right;
}

// A malformed or absent expiry never extends eligibility.
export function isExpired(expiresAt, now) {
  const expiresMs = parseUtcMs(expiresAt);
  const nowMs = parseUtcMs(now);
  if (expiresMs === null || nowMs === null) return true;
  return expiresMs <= nowMs;
}

export function delay(milliseconds) {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

export function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function byPath(left, right) {
  return compareText(left.path, right.path);
}
