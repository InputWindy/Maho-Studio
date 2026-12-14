// Public surface of the registry module.
//
// createRegistry() implements the host Registry interface from host-v1.d.ts
// (assemble / resolve) and is stateless: every call takes the catalog snapshot
// and returns a fresh value. The remaining exports are the host-only views that
// runtime, evidence and C22 consume: the explanation view, the read-only
// capability snapshot and the snapshot comparison.

import { assemble } from './assemble.mjs';
import { resolve } from './resolve.mjs';
import { compareSnapshots, createCapabilitySnapshot } from './snapshot.mjs';

export { assemble, indexCatalog } from './assemble.mjs';
export { resolve, resolveWithExplanations } from './resolve.mjs';
export {
  SNAPSHOT_SCHEMA_VERSION,
  SNAPSHOT_VIEW_TYPES,
  bindingKeyOf,
  compareSnapshots,
  createCapabilitySnapshot,
} from './snapshot.mjs';
export {
  declarationFor,
  declarationDigestOf,
  evaluateContractSemantics,
  normalizeSemantics,
  profileDigestOf,
  taskDigestOf,
} from './semantics.mjs';
export {
  RegistryError,
  STAGE_TYPES,
  compareProviders,
  deepFreeze,
  normalizeProbes,
  operatorKey,
  providerIdentity,
  providerKey,
  sortProviders,
} from './model.mjs';
export { BLOCKING_VERDICT_TYPES, CODES, VERDICT_TYPES } from './codes.mjs';

export function createRegistry() {
  return Object.freeze({
    assemble,
    resolve,
  });
}
