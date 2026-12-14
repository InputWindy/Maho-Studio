// Shared errors at the evidence storage boundary. The host and the runtime
// use the same error identities and stable diagnostic codes.

export class StoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) {
      if (key === 'code' || key === 'message') continue;
      if (value === undefined) continue;
      this[key] = value;
    }
  }
}

export function storeFailure(name, code, message, details = {}) {
  const error = new StoreError(code, message, details);
  error.name = name;
  return error;
}

export function isStoreError(value) {
  return value instanceof StoreError;
}

// Diagnostics use the frozen protocol shape: code, severityType, message.
export function diagnosticOf(error) {
  return {
    code: error.code,
    severityType: 'Error',
    message: error.message,
  };
}

export class EvidenceError extends StoreError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'EvidenceError';
  }
}

export function evidenceFailure(name, code, message, details = {}) {
  const error = new EvidenceError(code, message, details);
  error.name = name;
  return error;
}
