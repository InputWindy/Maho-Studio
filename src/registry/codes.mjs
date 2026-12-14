// Stable diagnostic codes for capability assembly and discovery.
//
// Every value is a protocol Id. Host views, the evidence trail and C22 match
// these codes literally, so renaming one is a contract change. The three
// verdict values follow the vocabulary the frozen protocol already uses for
// Resolution (Missing) and Probe (Unknown); "NotApplicable" states that a
// candidate was examined and definitively does not implement the requirement.

export const CODES = Object.freeze({
  // Closed-object and field primitives shared by every registry type.
  object: 'registry.object',
  unknownField: 'registry.unknown-field',
  missingField: 'registry.missing-field',
  nullField: 'registry.null-field',
  accessor: 'registry.accessor',
  symbolField: 'registry.symbol-field',
  array: 'registry.array',
  string: 'registry.string',
  id: 'registry.id',
  version: 'registry.version',
  digest: 'registry.digest',
  set: 'registry.set',

  // Catalog assembly.
  protocolUnsupported: 'registry.protocol-unsupported',
  offersEmpty: 'registry.offers-empty',
  offer: 'registry.offer',
  offerDuplicate: 'registry.offer-duplicate',
  offerOperatorUnknown: 'registry.offer-operator-unknown',
  offerOperatorDigest: 'registry.offer-operator-digest',
  offerCommitType: 'registry.offer-commit-type',
  featureSet: 'registry.feature-set',
  repeatabilityType: 'registry.repeatability-type',
  checkpointType: 'registry.checkpoint-type',
  manifestConflict: 'registry.manifest-conflict',
  provider: 'registry.provider',
  providerManifest: 'registry.provider-manifest',
  providerOffer: 'registry.provider-offer',
  providerConflict: 'registry.provider-conflict',

  // Need and contract identity, evaluated before any candidate is examined.
  need: 'resolution.need',
  options: 'resolution.options',
  operatorUnknown: 'resolution.operator-unknown',
  operatorVersion: 'resolution.operator-version',
  operatorDigest: 'resolution.operator-digest',
  effectNotAllowed: 'resolution.effect-not-allowed',
  allowedInvalid: 'resolution.allowed-invalid',
  probeInvalid: 'resolution.probe-invalid',
  noProviders: 'resolution.no-providers',

  // Candidate stages, in matching order.
  manifestUnknown: 'resolution.manifest-unknown',
  offerUnknown: 'resolution.offer-unknown',
  operatorMismatch: 'resolution.operator-mismatch',
  featureUnsatisfied: 'resolution.feature-unsatisfied',
  environmentUnavailable: 'resolution.environment-unavailable',
  environmentUnknown: 'resolution.environment-unknown',
  environmentConflict: 'resolution.environment-conflict',
  notAuthorized: 'resolution.not-authorized',
  pinUnavailable: 'resolution.pin-unavailable',

  // Semantic context and contract-level compatibility gates.
  semanticsContext: 'semantics.context',
  semanticsProfile: 'semantics.profile',
  profileIncomplete: 'semantics.profile-incomplete',
  profileStale: 'semantics.profile-stale',
  portMismatch: 'semantics.port-mismatch',
  effectExceeded: 'semantics.effect-exceeded',
  inputUnit: 'semantics.input-unit',
  inputUnitUndeclared: 'semantics.input-unit-undeclared',
  inputConvention: 'semantics.input-convention',
  inputConventionUndeclared: 'semantics.input-convention-undeclared',
  inputModality: 'semantics.input-modality',
  conversionRequired: 'semantics.conversion-required',
  conversionDuplicate: 'semantics.conversion-duplicate',
  declarationDuplicate: 'semantics.declaration-duplicate',

  // Provider-declared semantics, evaluated per candidate.
  declarationMissing: 'semantics.declaration-missing',
  declarationStale: 'semantics.declaration-stale',
  portUndeclared: 'semantics.port-undeclared',
  unitUndeclared: 'semantics.unit-undeclared',
  unitMismatch: 'semantics.unit-mismatch',
  conventionUndeclared: 'semantics.convention-undeclared',
  conventionMismatch: 'semantics.convention-mismatch',
  modalityUndeclared: 'semantics.modality-undeclared',
  modalityMismatch: 'semantics.modality-mismatch',
  assumptionUndeclared: 'semantics.assumption-undeclared',
  toolUndeclared: 'semantics.tool-undeclared',
  toolVersion: 'semantics.tool-version',
  toolDigest: 'semantics.tool-digest',
  parameterUndeclared: 'semantics.parameter-undeclared',
  parameterBound: 'semantics.parameter-bound',

  // Capability snapshot and comparison.
  snapshotArgument: 'snapshot.argument',
  snapshotCatalog: 'snapshot.catalog',
  snapshotView: 'snapshot.view',
  snapshotComparison: 'snapshot.comparison',
});

// Verdicts used by the explanation and exclusion views.
export const VERDICT_TYPES = Object.freeze(['NotApplicable', 'Missing', 'Unknown', 'Satisfied']);

// Verdicts that stop a resolution from returning a candidate.
export const BLOCKING_VERDICT_TYPES = Object.freeze(['NotApplicable', 'Missing', 'Unknown']);
