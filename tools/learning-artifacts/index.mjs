/**
 * Public, read-only surface of the learning-artifact verifier.
 *
 * Three entry points answer three different questions:
 *
 *   - `verifyExperimentManifest` — does this experiment's declaration hold
 *     together, and were the declared bytes actually seen?
 *   - `aggregateMetrics` — what do the recorded attempts say, over the full
 *     denominator, with costs accounted honestly?
 *   - `compareExperiments` — may these two runs be compared at all, and if so,
 *     what is the plain difference between them?
 *
 * None of them selects a model, a checkpoint or a course of action. `cli.mjs` is
 * the command-line shell around the same three functions.
 */

export {
  ARTIFACT_ROLE_TYPE,
  ARTIFACT_ROLE_TYPES,
  AGGREGATION_SCOPE_TYPE,
  COMPARISON_STATUS_TYPE,
  CONCLUSION_TYPE,
  COST_MEASUREMENT_BASIS_TYPE,
  COST_POLICY_TYPE,
  COST_STATUS_TYPE,
  COST_SUMMARY_STATUS_TYPE,
  CURRENCY_PATTERN,
  DEFAULT_RULES,
  DENOMINATOR_SCOPE_TYPE,
  DIGEST_PATTERN,
  FILE_VERIFICATION_TYPE,
  IDENTIFIER_PATTERN,
  MANIFEST_SCHEMA_VERSION,
  METRIC_COMPLETENESS_TYPE,
  METRIC_STATUS_TYPE,
  NON_SUCCESS_OUTCOME_TYPES,
  ORDERING_BASIS_TYPE,
  OUTCOME_TYPE,
  OUTCOME_TYPES,
  OVERALL_STATUS_TYPE,
  RECOVERY_CONDITION_TYPE,
  REQUIRED_ARTIFACT_ROLE_TYPES,
  RULES_SCHEMA_VERSION,
  SEVERITY_TYPE,
  SINGLE_INSTANCE_ARTIFACT_ROLE_TYPES,
  addDiagnostic,
  buildLocation,
  computeArtifactDigest,
  computeRulesDigest,
  countBlockingDiagnostics,
  detectRole,
  normalizeManifest,
  normalizeRules,
  sortDiagnostics,
  sortItems,
} from './schema.mjs';

export {
  CHECK_STATUS_TYPE,
  FILE_MATCH_STATUS_TYPE,
  VERIFICATION_REPORT_SCHEMA_VERSION,
  VERIFY_MODE_TYPE,
  checkManifestReferences,
  detectSourceLeakage,
  verifyExperimentManifest,
} from './matcher.mjs';

export {
  AGGREGATION_REPORT_SCHEMA_VERSION,
  COST_COMPARISON_TYPE,
  aggregateMetrics,
  compareExperiments,
} from './aggregator.mjs';
