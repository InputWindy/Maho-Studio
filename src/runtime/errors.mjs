// Runtime failures, protocol diagnostics and Result helpers.
//
// The scheduler never throws at its public boundary: every failure becomes a
// protocol `Result` carrying at least one Error diagnostic, exactly as
// RUN_SEMANTICS.md requires. Inside the module a typed RuntimeError carries the
// stable code, so no caller has to match on message text. Storage failures from
// the C05 journal are re-labelled without losing their original code.

import { StoreError } from '../evidence/errors.mjs';

export class RuntimeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    if (details.port !== undefined) this.port = details.port;
    if (details.taskId !== undefined) this.taskId = details.taskId;
    if (details.resourceId !== undefined) this.resourceId = details.resourceId;
    if (details.diagnostics !== undefined) this.diagnostics = details.diagnostics;
  }
}

export function fail(code, message, details) {
  throw new RuntimeError(code, message, details);
}

export function ok(value) {
  return { statusType: 'Ok', value };
}

export function rejected(code, message, details = {}) {
  const diagnostic = { code, severityType: 'Error', message };
  if (details.port !== undefined) diagnostic.port = details.port;
  if (details.resourceId !== undefined) diagnostic.resourceId = details.resourceId;
  if (details.evidence !== undefined) diagnostic.evidence = details.evidence;
  return {
    statusType: 'Rejected',
    diagnostics: [diagnostic, ...(details.diagnostics ?? [])],
  };
}

// The rejection shape for any failure the scheduler is allowed to surface.
export function rejectionOf(error) {
  if (error instanceof RuntimeError) {
    const diagnostic = { code: error.code, severityType: 'Error', message: error.message };
    if (error.port !== undefined) diagnostic.port = error.port;
    if (error.taskId !== undefined) diagnostic.taskId = error.taskId;
    if (error.resourceId !== undefined) diagnostic.resourceId = error.resourceId;
    const extra = Array.isArray(error.diagnostics) ? error.diagnostics : [];
    return { statusType: 'Rejected', diagnostics: [diagnostic, ...extra] };
  }
  if (error instanceof StoreError) {
    return {
      statusType: 'Rejected',
      diagnostics: [{ code: error.code, severityType: 'Error', message: error.message }],
    };
  }
  if (error instanceof Error && typeof error.code === 'string' && error.code.length > 0) {
    return {
      statusType: 'Rejected',
      diagnostics: [{ code: error.code, severityType: 'Error', message: error.message }],
    };
  }
  throw error;
}

export function isRejection(value) {
  return value !== null && typeof value === 'object' && value.statusType === 'Rejected';
}

// A Result-returning step inside an async command body. Rejections propagate as
// RuntimeError with the upstream diagnostics retained, so the final Result keeps
// the registry's or core's precise explanation instead of a flattened message.
export function unwrap(result, code, message) {
  if (result.statusType === 'Ok') return result.value;
  throw new RuntimeError(code, message ?? result.diagnostics[0]?.message ?? 'the step was rejected', {
    diagnostics: result.diagnostics,
  });
}

export function diagnosticFrom(error) {
  if (error instanceof RuntimeError) {
    return { code: error.code, severityType: 'Error', message: error.message };
  }
  if (error instanceof StoreError) {
    return { code: error.code, severityType: 'Error', message: error.message };
  }
  throw error;
}
