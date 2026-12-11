/**
 * Op.0 - pgp.ingest.decompose_asset
 *
 * Decomposes an external finished asset package (UE export, external DCC export,
 * procedural source or a DCC remix) into the frozen `AssetIR`:
 *
 *   precise geometry + vertex streams + material slot declarations
 *     + initial bindings (source textures preserved as a strong prior)
 *
 * The derived `constraintStrengthType` is the industrial contract between asset
 * ingest and the DCC look-dev pipeline:
 *
 *   UniqueBaked / TrimSheet -> LockDetail        (source high-frequency detail is a hard prior)
 *   Tileable / Triplanar    -> GuideStructure    (only structure masks survive)
 *   no source texture       -> IgnoreReference   (fully procedural re-authoring)
 *
 * An explicit per-entry override always wins. The original textures never leak
 * into geometry: they live exclusively inside `initialBindings.textures`.
 */

import {
  PgpError,
  contentHash,
  isPlainObject,
  roundMetric,
} from '../core/canonical.mjs';
import {
  ASSET_IR_SCHEMA,
  ASSET_LIBRARY_SCHEMA,
  ASSET_SOURCE_PACKAGE_SCHEMA,
  PGP_SCHEMA_VERSION,
  sortTextureInputTypes,
  sortVertexStreamTypes,
} from '../core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../core/operator_kernel.mjs';

export const OPERATOR_ID = PGP_CORE_OPERATOR_IDS.decomposeAsset;

const BASE_REQUIRED_VERTEX_STREAM_TYPES = ['Position', 'Normal', 'Tangent', 'TexCoord0'];

/**
 * Semantic surfaces whose stylised re-authoring needs baked curvature/AO
 * masks, so the DCC pipeline must be able to sample `Color0SemanticMasks`.
 */
const MASK_REQUIRING_SURFACE_TYPES = [
  'PaintedMetal',
  'BareMetal',
  'Concrete',
  'Terrain',
  'Stone',
  'Wood',
];

const CONSTRAINT_BY_UV_LAYOUT_TYPE = Object.freeze({
  UniqueBaked: 'LockDetail',
  TrimSheet: 'LockDetail',
  Tileable: 'GuideStructure',
  Triplanar: 'GuideStructure',
});

const CONSTRAINT_STRENGTH_RANK = Object.freeze({
  IgnoreReference: 1,
  GuideStructure: 2,
  LockDetail: 3,
});

export const OPERATOR_DEFINITION = Object.freeze({
  operatorId: OPERATOR_ID,
  operatorScopeType: 'Ingest',
  skillId: 'pgp-asset-decompose',
  inputSchemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
  outputSchemaType: ASSET_LIBRARY_SCHEMA,
  executorModeType: 'DeterministicCode',
  childOperatorIds: [],
  invariantGateIds: [
    'gate.output.canonical-json',
    'gate.output.no-machine-path',
    'gate.output.engine-agnostic',
    'gate.lineage.hashes',
  ],
  description:
    'Decompose external finished assets into canonical AssetIR (geometry + vertex streams + material slots + constrained initial bindings).',
  stageOrdinal: 0,
  expectedInputStageType: null,
  expectedOutputStageType: null,
});

/**
 * Derive the constraint strength for one material slot input.
 * Exposed for tests and for the SKILL contract documentation.
 */
export function deriveConstraintStrengthType(slotInput) {
  const hasTextures = isPlainObject(slotInput?.textures) && Object.keys(slotInput.textures).length > 0;
  if (!hasTextures) {
    return 'IgnoreReference';
  }
  return CONSTRAINT_BY_UV_LAYOUT_TYPE[slotInput.uvLayoutType] ?? 'GuideStructure';
}

function aggregateConstraintStrengthType(slotInputs, overrideType) {
  if (overrideType !== null && overrideType !== undefined) {
    return overrideType;
  }
  let aggregated = 'IgnoreReference';
  for (const slot of slotInputs) {
    const derived = deriveConstraintStrengthType(slot);
    if (CONSTRAINT_STRENGTH_RANK[derived] > CONSTRAINT_STRENGTH_RANK[aggregated]) {
      aggregated = derived;
    }
  }
  return aggregated;
}

function deriveRequiredVertexStreamTypes(entry, slotInputs) {
  const required = new Set(BASE_REQUIRED_VERTEX_STREAM_TYPES);
  // Never silently drop a stream the source already provides.
  for (const streamType of entry.presentStreamTypes) {
    required.add(streamType);
  }
  const needsSemanticMasks =
    entry.categoryType === 'Foliage' ||
    slotInputs.some(
      (slot) =>
        MASK_REQUIRING_SURFACE_TYPES.includes(slot.semanticSurfaceType) ||
        slot.uvLayoutType === 'UniqueBaked' ||
        slot.uvLayoutType === 'TrimSheet',
    );
  if (needsSemanticMasks) {
    required.add('Color0SemanticMasks');
  }
  if (entry.categoryType === 'Foliage') {
    required.add('SmoothOutlineNormal');
  }
  return sortVertexStreamTypes([...required]);
}

function buildMaterialSlot(slotInput, entry, constraintStrengthType) {
  return {
    slotIndex: slotInput.slotIndex,
    slotName: slotInput.slotName,
    semanticSurfaceType: slotInput.semanticSurfaceType,
    uvLayoutType: slotInput.uvLayoutType,
    declaredMaterialArchetypeId: null,
    requiredVertexStreamTypes: sortVertexStreamTypes([
      ...BASE_REQUIRED_VERTEX_STREAM_TYPES,
      ...(MASK_REQUIRING_SURFACE_TYPES.includes(slotInput.semanticSurfaceType)
        ? ['Color0SemanticMasks']
        : []),
      ...(entry.categoryType === 'Foliage' ? ['SmoothOutlineNormal'] : []),
      ...entry.presentStreamTypes,
    ]),
    requiredTextureInputTypes: requiredTextureInputsForSlot(slotInput),
    constraintStrengthType,
  };
}

function requiredTextureInputsForSlot(slotInput) {
  const required = ['Albedo', 'Normal', 'Orm'];
  if (slotInput.semanticSurfaceType === 'Emissive') {
    required.push('Emissive');
  }
  if (slotInput.uvLayoutType === 'UniqueBaked' || slotInput.uvLayoutType === 'TrimSheet') {
    required.push('Height');
  }
  if (slotInput.uvLayoutType === 'Tileable') {
    required.push('CurvatureMask');
  }
  return sortTextureInputTypes(required);
}

/**
 * Decompose a single source entry into a canonical AssetIR.
 */
export function decomposeAssetEntry(entry) {
  if (!isPlainObject(entry)) {
    throw new PgpError('asset source entry must be a plain object', { code: 'INVALID_ASSET_ENTRY' });
  }
  const slotInputs = [...entry.materialSlotInputs].sort((left, right) => left.slotIndex - right.slotIndex);
  const constraintStrengthType = aggregateConstraintStrengthType(
    slotInputs,
    entry.constraintStrengthOverrideType,
  );
  const heroSlot = slotInputs[0];

  const sizeMeters = [0, 1, 2].map((axis) =>
    roundMetric(entry.boundsMax[axis] - entry.boundsMin[axis], 4),
  );

  const assetBody = {
    schemaType: ASSET_IR_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    assetId: entry.assetId,
    assetName: entry.assetName,
    sourceType: entry.sourceType ?? 'UeImported',
    categoryType: entry.categoryType,
    geometry: {
      meshPath: entry.meshPath,
      boundsMin: entry.boundsMin.map((value) => roundMetric(value, 4)),
      boundsMax: entry.boundsMax.map((value) => roundMetric(value, 4)),
      sizeMeters,
      frontAxisType: entry.frontAxisType,
      pivotType: entry.pivotType,
      triangleCount: entry.triangleCount,
      lodPaths: [...entry.lodPaths],
    },
    vertexStreams: {
      presentStreamTypes: sortVertexStreamTypes(entry.presentStreamTypes),
      requiredStreamTypes: deriveRequiredVertexStreamTypes(entry, slotInputs),
      streamLayoutNotes: Object.fromEntries(
        sortVertexStreamTypes(entry.presentStreamTypes).map((streamType) => [
          streamType,
          streamType === 'Position' ? 'float32x3 object space' : 'source layout preserved',
        ]),
      ),
    },
    materialSlots: slotInputs.map((slotInput) => buildMaterialSlot(slotInput, entry, constraintStrengthType)),
    initialBindings: {
      constraintStrengthType,
      scalars: { ...entry.initialScalars },
      vectors: Object.fromEntries(
        Object.keys(entry.initialVectors)
          .sort()
          .map((key) => [key, [...entry.initialVectors[key]]]),
      ),
      // The hero slot owns the flat initial binding map; every slot keeps its own
      // texture declaration above, so nothing is lost.
      textures: heroSlot ? { ...heroSlot.textures } : {},
    },
  };

  const digest = contentHash(assetBody);
  return {
    ...assetBody,
    lineage: {
      sourceAssetId: entry.assetName,
      operatorId: OPERATOR_ID,
      contentHash: digest,
    },
  };
}

export async function executor({ inputIR, params }) {
  if (!isPlainObject(inputIR) || inputIR.schemaType !== ASSET_SOURCE_PACKAGE_SCHEMA) {
    throw new PgpError(`Op.0 requires an ${ASSET_SOURCE_PACKAGE_SCHEMA} input`, {
      code: 'INVALID_INPUT_SCHEMA',
      details: { received: inputIR?.schemaType ?? null },
    });
  }
  const sourceType = inputIR.sourceType;
  const overrides = isPlainObject(params?.constraintStrengthOverrideByAssetId)
    ? params.constraintStrengthOverrideByAssetId
    : {};

  const assets = inputIR.assetEntries
    .map((entry) =>
      decomposeAssetEntry({
        ...entry,
        sourceType,
        constraintStrengthOverrideType:
          overrides[entry.assetId] ?? entry.constraintStrengthOverrideType ?? null,
      }),
    )
    .sort((left, right) => (left.assetId < right.assetId ? -1 : 1));

  const library = {
    schemaType: ASSET_LIBRARY_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    assets,
  };

  const constraintCounts = {};
  for (const asset of assets) {
    const strength = asset.initialBindings.constraintStrengthType;
    constraintCounts[strength] = (constraintCounts[strength] ?? 0) + 1;
  }

  return {
    outputIR: library,
    diagnostics: {
      packageId: inputIR.packageId,
      assetCount: assets.length,
      constraintCounts: Object.fromEntries(Object.keys(constraintCounts).sort().map((key) => [key, constraintCounts[key]])),
      vertexStreamGapCount: assets.filter((asset) =>
        asset.vertexStreams.requiredStreamTypes.some(
          (streamType) => !asset.vertexStreams.presentStreamTypes.includes(streamType),
        ),
      ).length,
    },
    metrics: {
      assetCount: assets.length,
      triangleCount: assets.reduce((sum, asset) => sum + asset.geometry.triangleCount, 0),
      materialSlotCount: assets.reduce((sum, asset) => sum + asset.materialSlots.length, 0),
    },
  };
}

export function registerOperator({ operatorRegistry, executorRegistry }) {
  operatorRegistry.register(OPERATOR_DEFINITION);
  executorRegistry.register({
    operatorId: OPERATOR_ID,
    executorModeType: 'DeterministicCode',
    backendTypes: ['*'],
    label: 'deterministic asset decomposition reference executor',
    handler: executor,
  });
  return OPERATOR_DEFINITION;
}