// Public Core surface for studio.operator/1.0.
// A core instance is stateless: every call takes its inputs and returns a Result.

export * from './canonical.mjs';
export * from './constants.mjs';
export * from './validators.mjs';

import { checkGraph, checkOutputs, validate } from './validators.mjs';

export function createCore() {
  return Object.freeze({
    validate,
    checkGraph,
    checkOutputs,
  });
}
