/**
 * Synthetic experiments for the C23 suite.
 *
 * Everything here is invented: names, digests, metric values and costs. The
 * fixtures never reference the repository's production source groups, models or
 * checkpoints, so a passing test proves the tools are generic rather than tuned
 * to one dataset.
 *
 * A fixture is built the same way a real producer must build a manifest:
 *
 *   1. write down the file list and the SHA-256 of every declared byte,
 *   2. derive the artifact identity from that index,
 *   3. reference those identities from the adapter, the deployment package and
 *      the evaluation report.
 *
 * Because the identity is derived last, a fixture cannot accidentally declare an
 * identity that its own file list does not reproduce.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import {
  COST_MEASUREMENT_BASIS_TYPE,
  COST_STATUS_TYPE,
  COST_SUMMARY_STATUS_TYPE,
  DENOMINATOR_SCOPE_TYPE,
  OUTCOME_TYPE,
  computeArtifactDigest,
} from '../../../tools/learning-artifacts/schema.mjs';

export const EXPERIMENT_ALPHA = 'synth-exp-alpha';
export const EXPERIMENT_BETA = 'synth-exp-beta';
export const TRAIN_GROUP_IDS = ['synth-train-a', 'synth-train-b'];
export const EVAL_GROUP_IDS = ['synth-eval-a', 'synth-eval-b'];
export const METRIC_NAMES = ['latencyMillis', 'qualityScore'];

const CURRENCY_CODE = 'USD';

function fileContent(artifactId, filePath) {
  return `synthetic fixture\nartifact ${artifactId}\nfile ${filePath}\ncontains no real weights\n`;
}

function fileDefinitions(artifactId, relativePaths) {
  return relativePaths.map((filePath) => ({ filePath, content: fileContent(artifactId, filePath) }));
}

function buildFileIndex(definitions) {
  return definitions
    .map((definition) => ({
      filePath: definition.filePath,
      byteLength: Buffer.byteLength(definition.content, 'utf8'),
      digest: sha256Utf8(definition.content),
    }))
    .sort((left, right) => (left.filePath < right.filePath ? -1 : left.filePath > right.filePath ? 1 : 0));
}

/**
 * Build one artifact plus the bytes its index declares.
 *
 * @param {{artifactId: string, artifactRoleType: string, relativePaths: string[],
 *   extraFields?: object}} input
 * @returns {{artifact: object, contents: Array<{filePath: string, content: string}>}}
 */
export function buildArtifact(input) {
  const definitions = fileDefinitions(input.artifactId, input.relativePaths);
  const files = buildFileIndex(definitions);
  const artifact = {
    artifactId: input.artifactId,
    artifactRoleType: input.artifactRoleType,
    artifactDigest: computeArtifactDigest({
      artifactId: input.artifactId,
      artifactRoleType: input.artifactRoleType,
      files,
    }),
    files,
    ...(input.extraFields ?? {}),
  };
  return {
    artifact,
    contents: definitions.map((definition) => ({ filePath: definition.filePath, content: definition.content })),
  };
}

/**
 * Build the artifacts both experiments share: base model, tokenizer, prompt
 * template and the evaluation dataset release.
 *
 * The three variant options change the declared bytes of one artifact, which
 * changes its derived identity. Two environments built with different variants
 * are both internally consistent, so a test can prove that the matcher and the
 * comparison refuse a cross-variant pairing for the right reason instead of
 * tripping over a broken fixture.
 *
 * @param {{baseModelVariant?: string, templateVariant?: string, datasetVariant?: string}} [options]
 * @returns {object} the shared environment, including the digests each
 *   experiment must reference
 */
export function buildEnvironment(options = {}) {
  const baseModelVariant = options.baseModelVariant ?? 'default';
  const templateVariant = options.templateVariant ?? 'default';
  const datasetVariant = options.datasetVariant ?? 'default';

  const baseModel = buildArtifact({
    artifactId: 'synth-artifact-base',
    artifactRoleType: 'BaseModel',
    relativePaths: [`weights/base-model-${baseModelVariant}.safetensors`, 'config/base-model.json'],
    extraFields: { baseModelId: 'synth-base-model' },
  });
  const tokenizer = buildArtifact({
    artifactId: 'synth-artifact-tokenizer',
    artifactRoleType: 'Tokenizer',
    relativePaths: ['tokenizer/tokenizer.json', 'tokenizer/vocab.txt'],
    extraFields: { tokenizerId: 'synth-tokenizer' },
  });
  const promptTemplate = buildArtifact({
    artifactId: 'synth-artifact-template',
    artifactRoleType: 'PromptTemplate',
    relativePaths: [`templates/system-prompt-${templateVariant}.md`],
    extraFields: { templateId: 'synth-prompt-template' },
  });
  const datasetRelease = buildArtifact({
    artifactId: 'synth-artifact-dataset',
    artifactRoleType: 'DatasetRelease',
    relativePaths: [`datasets/release-${datasetVariant}.jsonl`, 'datasets/groups.json'],
    extraFields: {
      datasetReleaseId: 'synth-dataset-release',
      trainGroupIds: TRAIN_GROUP_IDS.slice(),
      evalGroupIds: EVAL_GROUP_IDS.slice(),
    },
  });

  return {
    baseModelId: baseModel.artifact.baseModelId,
    baseModelDigest: baseModel.artifact.artifactDigest,
    tokenizerDigest: tokenizer.artifact.artifactDigest,
    templateDigest: promptTemplate.artifact.artifactDigest,
    datasetDigest: datasetRelease.artifact.artifactDigest,
    datasetReleaseId: datasetRelease.artifact.datasetReleaseId,
    artifacts: [
      baseModel.artifact,
      tokenizer.artifact,
      promptTemplate.artifact,
      datasetRelease.artifact,
    ],
    contents: [
      ...baseModel.contents,
      ...tokenizer.contents,
      ...promptTemplate.contents,
      ...datasetRelease.contents,
    ],
  };
}

function measuredCost(amountMicros, measurementBasisType = COST_MEASUREMENT_BASIS_TYPE.PROVIDER_INVOICE) {
  return {
    statusType: COST_STATUS_TYPE.MEASURED,
    amountMicros,
    currencyCode: CURRENCY_CODE,
    measurementBasisType,
  };
}

function unmeasuredCost(reasonCode) {
  return { statusType: COST_STATUS_TYPE.UNKNOWN, unknownReasonCode: reasonCode };
}

function buildRecord(input) {
  const metrics = { qualityScore: input.qualityScore };
  if (input.latencyMillis !== null) metrics.latencyMillis = input.latencyMillis;
  return {
    sampleId: input.sampleId,
    groupId: input.groupId,
    outcomeType: input.outcomeType,
    metrics,
    cost: input.cost,
  };
}

/**
 * Six attempts covering every outcome, with all costs measured.
 *
 * One record is deliberately priced at zero with the `LocalComputeNoCharge`
 * basis: a zero is acceptable only when it is declared as unbilled compute. One
 * latency reading is absent so the metric denominator can be exercised.
 *
 * @returns {Array<object>} evaluation records
 */
export function measuredRecords() {
  return [
    buildRecord({
      sampleId: 'synth-sample-a-01',
      groupId: 'synth-eval-a',
      outcomeType: OUTCOME_TYPE.SUCCESS,
      qualityScore: 0.9,
      latencyMillis: 1200,
      cost: measuredCost(1200),
    }),
    buildRecord({
      sampleId: 'synth-sample-a-02',
      groupId: 'synth-eval-a',
      outcomeType: OUTCOME_TYPE.SUCCESS,
      qualityScore: 0.8,
      latencyMillis: 1500,
      cost: measuredCost(1500),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-01',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.FAILED,
      qualityScore: 0.1,
      latencyMillis: 2100,
      cost: measuredCost(900),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-02',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.TIMEOUT,
      qualityScore: 0,
      latencyMillis: null,
      cost: measuredCost(400),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-03',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.REFUSED,
      qualityScore: 0.35,
      latencyMillis: 800,
      cost: measuredCost(0, COST_MEASUREMENT_BASIS_TYPE.LOCAL_COMPUTE_NO_CHARGE),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-04',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.ERROR,
      qualityScore: 0.2,
      latencyMillis: 650,
      cost: measuredCost(300),
    }),
  ];
}

/** The same six outcomes with different values and prices, still fully measured. */
export function alternativeRecords() {
  return [
    buildRecord({
      sampleId: 'synth-sample-a-01',
      groupId: 'synth-eval-a',
      outcomeType: OUTCOME_TYPE.SUCCESS,
      qualityScore: 0.95,
      latencyMillis: 1100,
      cost: measuredCost(1800),
    }),
    buildRecord({
      sampleId: 'synth-sample-a-02',
      groupId: 'synth-eval-a',
      outcomeType: OUTCOME_TYPE.SUCCESS,
      qualityScore: 0.85,
      latencyMillis: 1400,
      cost: measuredCost(2250),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-01',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.FAILED,
      qualityScore: 0.15,
      latencyMillis: 2000,
      cost: measuredCost(1350),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-02',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.TIMEOUT,
      qualityScore: 0.05,
      latencyMillis: null,
      cost: measuredCost(600),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-03',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.REFUSED,
      qualityScore: 0.4,
      latencyMillis: 750,
      cost: measuredCost(0, COST_MEASUREMENT_BASIS_TYPE.LOCAL_COMPUTE_NO_CHARGE),
    }),
    buildRecord({
      sampleId: 'synth-sample-b-04',
      groupId: 'synth-eval-b',
      outcomeType: OUTCOME_TYPE.ERROR,
      qualityScore: 0.25,
      latencyMillis: 600,
      cost: measuredCost(450),
    }),
  ];
}

/** Replace one measured cost with an explicit unknown reading. */
export function withUnknownCost(records) {
  return records.map((record) =>
    record.outcomeType === OUTCOME_TYPE.ERROR
      ? { ...record, cost: unmeasuredCost('ProviderDidNotReportUsage') }
      : record,
  );
}

/** Sum the measured records exactly; an unknown reading is never folded into zero. */
export function summarizeFixtureCost(records) {
  let knownCostMicros = 0;
  let unknownCostCount = 0;
  for (const record of records) {
    if (record.cost.statusType === COST_STATUS_TYPE.MEASURED) knownCostMicros += record.cost.amountMicros;
    else unknownCostCount += 1;
  }
  const complete = unknownCostCount === 0;
  return {
    costStatusType: complete
      ? COST_SUMMARY_STATUS_TYPE.COMPLETE_MEASURED
      : COST_SUMMARY_STATUS_TYPE.INCOMPLETE_UNKNOWN_COST,
    totalCostMicros: complete ? knownCostMicros : null,
    unknownCostCount,
  };
}

/** Count every recorded attempt by outcome, never only the successes. */
export function summarizeFixtureCounts(records) {
  const counts = {
    totalCount: records.length,
    successCount: 0,
    failedCount: 0,
    timeoutCount: 0,
    refusedCount: 0,
    errorCount: 0,
  };
  const fieldByOutcomeType = {
    [OUTCOME_TYPE.SUCCESS]: 'successCount',
    [OUTCOME_TYPE.FAILED]: 'failedCount',
    [OUTCOME_TYPE.TIMEOUT]: 'timeoutCount',
    [OUTCOME_TYPE.REFUSED]: 'refusedCount',
    [OUTCOME_TYPE.ERROR]: 'errorCount',
  };
  for (const record of records) counts[fieldByOutcomeType[record.outcomeType]] += 1;
  return counts;
}

/**
 * Build one complete experiment manifest.
 *
 * @param {{experimentId: string, environment: object, records: Array<object>,
 *   withDeploymentPackage?: boolean}} input
 * @returns {{manifest: object, contents: Array<{filePath: string, content: string}>}}
 */
export function buildExperiment(input) {
  const { experimentId, environment } = input;
  const records = input.records.map((record) => JSON.parse(JSON.stringify(record)));
  const withDeploymentPackage = input.withDeploymentPackage !== false;

  const adapter = buildArtifact({
    artifactId: `synth-artifact-adapter-${experimentId}`,
    artifactRoleType: 'Adapter',
    relativePaths: [`adapters/${experimentId}.safetensors`, `adapters/${experimentId}.json`],
    extraFields: {
      adapterId: `synth-adapter-${experimentId}`,
      baseModelId: environment.baseModelId,
      baseModelDigest: environment.baseModelDigest,
      tokenizerDigest: environment.tokenizerDigest,
      templateDigest: environment.templateDigest,
    },
  });

  const artifacts = [
    ...environment.artifacts.map((artifact) => JSON.parse(JSON.stringify(artifact))),
    adapter.artifact,
  ];
  const contents = [...environment.contents, ...adapter.contents];

  if (withDeploymentPackage) {
    const deploymentPackage = buildArtifact({
      artifactId: `synth-artifact-deployment-${experimentId}`,
      artifactRoleType: 'DeploymentPackage',
      relativePaths: [`packages/${experimentId}-deployment.json`],
      extraFields: {
        packageId: `synth-package-${experimentId}`,
        packagedBaseModelDigest: environment.baseModelDigest,
        packagedAdapterDigest: adapter.artifact.artifactDigest,
        packagedTokenizerDigest: environment.tokenizerDigest,
        packagedTemplateDigest: environment.templateDigest,
        recovery: {
          recoveryConditionType: 'RollbackToPreviousPackage',
          recoveryEvidenceDigest: environment.baseModelDigest,
          recoverySteps: ['stop the inference worker', 'restore the previous package digest', 'rerun the readiness probe'],
        },
      },
    });
    artifacts.push(deploymentPackage.artifact);
    contents.push(...deploymentPackage.contents);
  }

  const manifest = {
    manifestSchemaVersion: 1,
    experimentId,
    description: `synthetic fixture for ${experimentId}`,
    artifacts: artifacts,
    evalReport: {
      reportId: `synth-report-${experimentId}`,
      datasetReleaseId: environment.datasetReleaseId,
      datasetDigest: environment.datasetDigest,
      baseModelId: environment.baseModelId,
      baseModelDigest: environment.baseModelDigest,
      adapterDigest: adapter.artifact.artifactDigest,
      tokenizerDigest: environment.tokenizerDigest,
      templateDigest: environment.templateDigest,
      metricNames: METRIC_NAMES.slice(),
      denominatorScopeType: DENOMINATOR_SCOPE_TYPE.ALL_ATTEMPTS,
      declaredCounts: summarizeFixtureCounts(records),
      costSummary: summarizeFixtureCost(records),
      records,
    },
  };

  return { manifest, contents };
}

// ---------------------------------------------------------------------------
// File helpers shared by the suite
// ---------------------------------------------------------------------------

/** Create a temporary directory that is removed when the test finishes. */
export function createTempRoot(t, label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-c23-${label}-`));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/** Write every declared file below `root`, creating parent directories. */
export function writeContents(root, contents) {
  for (const entry of contents) {
    const absolute = path.join(root, ...entry.filePath.split('/'));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, entry.content, 'utf8');
  }
}

/** Write one JSON document with a trailing newline. */
export function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Deep copy a manifest through JSON so tests can mutate it safely. */
export function cloneManifest(manifest) {
  return JSON.parse(JSON.stringify(manifest));
}

/**
 * Reverse every array in a JSON value, leaving objects and scalars intact.
 *
 * Used to prove that reports do not depend on declaration or record order.
 */
export function reverseArrays(value) {
  if (Array.isArray(value)) return value.map(reverseArrays).reverse();
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value)) result[key] = reverseArrays(value[key]);
    return result;
  }
  return value;
}

/** Find an artifact by role in a raw manifest. */
export function findArtifact(manifest, roleType) {
  const artifact = (manifest.artifacts ?? []).find((entry) => entry.artifactRoleType === roleType);
  if (artifact === undefined) throw new Error(`fixture has no ${roleType} artifact`);
  return artifact;
}

/**
 * Build the two comparable experiments used by most tests.
 *
 * @returns {{environment: object, alpha: object, beta: object, contents: Array<object>}}
 */
export function buildComparablePair() {
  const environment = buildEnvironment();
  const alpha = buildExperiment({
    experimentId: EXPERIMENT_ALPHA,
    environment,
    records: measuredRecords(),
  });
  const beta = buildExperiment({
    experimentId: EXPERIMENT_BETA,
    environment,
    records: alternativeRecords(),
  });
  return {
    environment,
    alpha,
    beta,
    contents: [...alpha.contents, ...beta.contents],
  };
}
