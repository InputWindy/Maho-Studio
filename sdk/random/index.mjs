// Independent module entry for the programmable random streams (C19).
//
// Deliberately not re-exported from sdk/index.mjs: the frozen SDK entry belongs
// to the protocol work order and this module adds no protocol surface. Callers
// import it explicitly as `maho-studio/sdk/random` once the host wires the
// export, or by relative path inside this repository.

export {
  RANDOM_ALGO_VERSION,
  SUPPORTED_RANDOM_ALGO_VERSIONS,
  RandomError,
  DuplicateIdentityKey,
  IDENTITY_FIELDS,
  INSTANCE_FIELDS,
  STABLE_ID_PATTERN,
  UNSTABLE_IDENTITY_KEYS,
  assertStableId,
  assertNoUnstableIdentityKeys,
  normalizeIdentity,
  identityKey,
  instanceIdentityKey,
  createInstanceRegistry,
} from './identity.mjs';

export {
  RANDOM_SEED_BYTES,
  RANDOM_UNIFORM_SCALE,
  encodeIdentityBytes,
  assertDrawIndex,
  deriveSeedBytes,
  deriveUint32,
  deriveUint64,
  deriveUnitFloat,
  deriveRange,
  deriveIntRange,
  deriveNormal,
  createAttributeStream,
  summarizeRegionTransforms,
  diffRegionSummaries,
} from './stream.mjs';

export {
  RANDOM_VECTOR_VERSION,
  RANDOM_VECTOR_INPUTS,
  RANDOM_STANDARD_VECTORS,
  RANDOM_SUMMARY_VECTOR_INPUTS,
  RANDOM_SUMMARY_VECTOR,
} from './vectors.mjs';
