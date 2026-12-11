/**
 * Maho Studio - operator composition root.
 *
 * Registers the six frozen core operators, their deterministic P0 reference
 * executors, the default invariant gates, the lineage tree, the operator kernel
 * and the two first-class engine backends (dry-run reference + Maho Engine).
 *
 * This module is also the single place that owns the deterministic sample
 * world used by the CLI and by the end-to-end tests.
 */

import { PgpError, isPlainObject, uniqueSorted } from '../core/canonical.mjs';
import {
  ASSET_SOURCE_PACKAGE_SCHEMA,
  BLOCKOUT_GUIDELINE_SCHEMA,
  PGP_SCHEMA_VERSION,
  SKILLS_INDEX_SCHEMA,
  validateAssetSourcePackage,
  validateBlockoutGuideline,
} from '../core/ir_schemas.mjs';
import {
  CORE_OPERATOR_ID_LIST,
  ExecutorRegistry,
  InvariantGateRunner,
  LineageTree,
  OperatorKernel,
  OperatorRegistry,
  createDefaultInvariantGateRunner,
} from '../core/operator_kernel.mjs';
import { BackendRegistry } from '../backends/backend_contract.mjs';
import { createDryRunReferenceBackend } from '../backends/dryrun_backend.mjs';
import { createMahoEngineBackend } from '../backends/maho_engine_backend.mjs';
import * as assetDecompose from './op_asset_decompose.mjs';
import * as stage1Blockout from './op_stage1_blockout.mjs';
import * as stage2SculptGeometry from './op_stage2_sculpt_geometry.mjs';
import * as stage3aCalibrate3c from './op_stage3a_calibrate_3c.mjs';
import * as stage3bDeclareMaterials from './op_stage3b_declare_materials.mjs';
import * as stage4CompileDcc from './op_stage4_compile_dcc.mjs';

export const SKILLS_ROOT_RELATIVE_PATH = 'skills';
export const SKILLS_INDEX_RELATIVE_PATH = 'skills/index.json';

export const CORE_OPERATOR_MODULES = Object.freeze([
  assetDecompose,
  stage1Blockout,
  stage2SculptGeometry,
  stage3aCalibrate3c,
  stage3bDeclareMaterials,
  stage4CompileDcc,
]);

/* ------------------------------------------------------------------------- */
/* Deterministic sample world                                                 */
/* ------------------------------------------------------------------------- */

export function createSampleAssetSourcePackage() {
  const packageValue = {
    schemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    packageId: 'pkg_demo_asset_export',
    sourceType: 'UeImported',
    assetEntries: [
      {
        assetId: 'env_prop_sm_control_console01',
        assetName: 'SM_ControlConsole01',
        categoryType: 'Props',
        meshPath: 'assets/props/env_prop_sm_control_console01/mesh.glb',
        boundsMin: [-0.6, 0, -0.4],
        boundsMax: [0.6, 1.35, 0.4],
        triangleCount: 4820,
        lodPaths: [],
        frontAxisType: 'NegZ',
        pivotType: 'BottomCenter',
        presentStreamTypes: ['Position', 'Normal', 'Tangent', 'TexCoord0'],
        materialSlotInputs: [
          {
            slotIndex: 0,
            slotName: 'MainChassis',
            semanticSurfaceType: 'PaintedMetal',
            uvLayoutType: 'UniqueBaked',
            textures: {
              albedo: 'assets/shared/textures/console_albedo.png',
              normal: 'assets/shared/textures/console_normal.png',
              orm: 'assets/shared/textures/console_orm.png',
            },
          },
        ],
        initialScalars: { roughnessFactor: 0.62, metallicFactor: 0.45 },
        initialVectors: { baseColorTint: [1, 1, 1, 1] },
        constraintStrengthOverrideType: null,
      },
      {
        assetId: 'env_arch_sm_wall_panel02',
        assetName: 'SM_WallPanel02',
        categoryType: 'Architecture',
        meshPath: 'assets/architecture/env_arch_sm_wall_panel02/mesh.glb',
        boundsMin: [-2, 0, -0.15],
        boundsMax: [2, 3.2, 0.15],
        triangleCount: 1260,
        lodPaths: ['assets/architecture/env_arch_sm_wall_panel02/mesh_lod1.glb'],
        frontAxisType: 'NegZ',
        pivotType: 'BottomCenter',
        presentStreamTypes: ['Position', 'Normal', 'Tangent', 'TexCoord0'],
        materialSlotInputs: [
          {
            slotIndex: 0,
            slotName: 'ModularWall',
            semanticSurfaceType: 'Concrete',
            uvLayoutType: 'Tileable',
            textures: {
              albedo: 'assets/shared/textures/wall_panel_albedo.png',
              normal: 'assets/shared/textures/wall_panel_normal.png',
              orm: 'assets/shared/textures/wall_panel_orm.png',
            },
          },
        ],
        initialScalars: { roughnessFactor: 0.78, metallicFactor: 0.02 },
        initialVectors: { baseColorTint: [0.82, 0.8, 0.76, 1] },
        constraintStrengthOverrideType: null,
      },
      {
        assetId: 'env_foliage_sm_broadleaf03',
        assetName: 'SM_Broadleaf03',
        categoryType: 'Foliage',
        meshPath: 'assets/foliage/env_foliage_sm_broadleaf03/mesh.glb',
        boundsMin: [-1.4, 0, -1.4],
        boundsMax: [1.4, 5.6, 1.4],
        triangleCount: 2380,
        lodPaths: [],
        frontAxisType: 'PosZ',
        pivotType: 'BottomCenter',
        presentStreamTypes: ['Position', 'Normal', 'TexCoord0'],
        materialSlotInputs: [
          {
            slotIndex: 0,
            slotName: 'Canopy',
            semanticSurfaceType: 'Foliage',
            uvLayoutType: 'Tileable',
            textures: {},
          },
        ],
        initialScalars: { roughnessFactor: 0.86, metallicFactor: 0 },
        initialVectors: { baseColorTint: [0.36, 0.52, 0.28, 1] },
        constraintStrengthOverrideType: null,
      },
      {
        assetId: 'env_prop_sm_crate04',
        assetName: 'SM_Crate04',
        categoryType: 'Props',
        meshPath: 'assets/props/env_prop_sm_crate04/mesh.glb',
        boundsMin: [-0.5, 0, -0.5],
        boundsMax: [0.5, 1, 0.5],
        triangleCount: 760,
        lodPaths: [],
        frontAxisType: 'NegZ',
        pivotType: 'BottomCenter',
        presentStreamTypes: ['Position', 'Normal', 'TexCoord0'],
        materialSlotInputs: [
          {
            slotIndex: 0,
            slotName: 'CrateShell',
            semanticSurfaceType: 'Wood',
            uvLayoutType: 'TrimSheet',
            textures: {
              albedo: 'assets/shared/textures/crate_trim_albedo.png',
              normal: 'assets/shared/textures/crate_trim_normal.png',
              orm: 'assets/shared/textures/crate_trim_orm.png',
            },
          },
        ],
        initialScalars: { roughnessFactor: 0.7, metallicFactor: 0 },
        initialVectors: { baseColorTint: [0.72, 0.55, 0.35, 1] },
        constraintStrengthOverrideType: null,
      },
    ],
  };
  const check = validateAssetSourcePackage(packageValue);
  if (!check.ok) {
    throw new PgpError('the built-in sample asset package violates its own schema', {
      code: 'INVALID_SAMPLE_PACKAGE',
      details: { errors: check.errors.slice(0, 6) },
    });
  }
  return packageValue;
}

export function createSampleBlockoutGuideline() {
  const guidelineValue = {
    schemaType: BLOCKOUT_GUIDELINE_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    guidelineId: 'demo_world',
    styleType: 'Stylized',
    designSpineNotes: [
      'A northern mountain ridge dominates the skyline and hides a lake valley to the east.',
      'The western forest is the quiet approach; the ridge pass is the authored traversal climax.',
      'Landmark beacons stay visible from every biome entry so the player never loses orientation.',
    ],
    worldBoundsMeters: [1200, 220, 1200],
    biomePlans: [
      {
        regionId: 'biome_forest_west',
        regionName: 'West Forest',
        biomeType: 'Forest',
        centerXZ: [-520, 0],
        radiusMeters: 300,
        blendBufferMeters: 36,
        neighborRegionIds: ['biome_mountain_north'],
        subZoneCount: 4,
        rough3cFlowIntent: {
          entryDirections: ['South'],
          exitDirections: ['NorthEast'],
          traversalIntentType: 'AscendingPath',
          landmarkVisibilityTargets: ['world_summit_beacon'],
        },
      },
      {
        regionId: 'biome_lake_east',
        regionName: 'East Lake',
        biomeType: 'Lake',
        centerXZ: [480, 120],
        radiusMeters: 260,
        blendBufferMeters: 30,
        neighborRegionIds: ['biome_mountain_north'],
        subZoneCount: 2,
        rough3cFlowIntent: {
          entryDirections: ['NorthWest'],
          exitDirections: ['West'],
          traversalIntentType: 'DescendingPath',
          landmarkVisibilityTargets: ['world_summit_beacon', 'lake_shrine'],
        },
      },
      {
        regionId: 'biome_mountain_north',
        regionName: 'North Mountain',
        biomeType: 'Mountain',
        centerXZ: [0, -420],
        radiusMeters: 320,
        blendBufferMeters: 42,
        neighborRegionIds: ['biome_forest_west', 'biome_lake_east'],
        subZoneCount: 5,
        rough3cFlowIntent: {
          entryDirections: ['South'],
          exitDirections: ['East'],
          traversalIntentType: 'VerticalAscent',
          landmarkVisibilityTargets: ['world_summit_beacon'],
        },
      },
    ],
    assetLibraryAssetIds: [
      'env_arch_sm_wall_panel02',
      'env_foliage_sm_broadleaf03',
      'env_prop_sm_control_console01',
      'env_prop_sm_crate04',
    ],
    microAreaFanoutRange: [2, 5],
    maxDepth: 3,
  };
  const check = validateBlockoutGuideline(guidelineValue);
  if (!check.ok) {
    throw new PgpError('the built-in sample blockout guideline violates its own schema', {
      code: 'INVALID_SAMPLE_GUIDELINE',
      details: { errors: check.errors.slice(0, 6) },
    });
  }
  return guidelineValue;
}

/* ------------------------------------------------------------------------- */
/* Runtime composition                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Build a fully wired, frozen studio runtime.
 */
export function createStudioRuntime(options = {}) {
  const operatorRegistry = new OperatorRegistry();
  const executorRegistry = new ExecutorRegistry();
  const invariantGateRunner =
    options.invariantGateRunner ?? createDefaultInvariantGateRunner();
  const lineageTree = options.lineageTree ?? new LineageTree();

  if (!(invariantGateRunner instanceof InvariantGateRunner)) {
    throw new PgpError('invariantGateRunner option must be an InvariantGateRunner', {
      code: 'INVALID_RUNTIME_OPTIONS',
    });
  }
  if (!(lineageTree instanceof LineageTree)) {
    throw new PgpError('lineageTree option must be a LineageTree', { code: 'INVALID_RUNTIME_OPTIONS' });
  }

  for (const operatorModule of CORE_OPERATOR_MODULES) {
    operatorModule.registerOperator({ operatorRegistry, executorRegistry });
  }

  // Every gate referenced by an operator contract must exist before freezing.
  for (const definition of operatorRegistry.list()) {
    for (const gateId of definition.invariantGateIds) {
      if (!invariantGateRunner.has(gateId)) {
        throw new PgpError(
          `operator "${definition.operatorId}" references unregistered invariant gate "${gateId}"`,
          { code: 'UNKNOWN_GATE_BINDING', details: { operatorId: definition.operatorId, gateId } },
        );
      }
    }
  }

  operatorRegistry.freeze();
  executorRegistry.freeze();
  invariantGateRunner.freeze();

  const kernel = new OperatorKernel({
    operatorRegistry,
    executorRegistry,
    invariantGateRunner,
    lineageTree,
  });

  const backendRegistry = new BackendRegistry();
  backendRegistry.register(createDryRunReferenceBackend());
  backendRegistry.register(createMahoEngineBackend());
  for (const backend of options.additionalBackends ?? []) {
    backendRegistry.register(backend);
  }

  return {
    operatorRegistry,
    executorRegistry,
    invariantGateRunner,
    lineageTree,
    kernel,
    backendRegistry,
  };
}

/* ------------------------------------------------------------------------- */
/* Skills index correlation                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Strict 1:1 correlation between `skills/index.json` and the frozen operator
 * registry. File existence of every SKILL.md is validated by the caller (CLI and
 * tests) so this function stays pure and filesystem-free.
 */
export function correlateSkillsIndex(skillsIndex, operatorRegistry) {
  const errors = [];
  const fail = (path, message, code = 'SKILLS_INDEX_MISMATCH') => {
    errors.push({ path, message, code });
  };

  if (!isPlainObject(skillsIndex)) {
    return {
      ok: false,
      errors: [{ path: '$', message: 'skills index must be a plain object', code: 'TYPE_OBJECT' }],
      entries: [],
    };
  }
  if (skillsIndex.schemaType !== SKILLS_INDEX_SCHEMA) {
    fail('$.schemaType', `schemaType must be ${SKILLS_INDEX_SCHEMA}`, 'SCHEMA_TYPE_MISMATCH');
  }
  if (skillsIndex.schemaVersion !== PGP_SCHEMA_VERSION) {
    fail('$.schemaVersion', `schemaVersion must be ${PGP_SCHEMA_VERSION}`, 'SCHEMA_VERSION_MISMATCH');
  }
  if (!Array.isArray(skillsIndex.skills)) {
    fail('$.skills', 'skills must be an array', 'TYPE_ARRAY');
    return { ok: false, errors, entries: [] };
  }
  if (skillsIndex.skillCount !== skillsIndex.skills.length) {
    fail('$.skillCount', 'skillCount must equal skills.length', 'SKILL_COUNT_MISMATCH');
  }

  const definitions = operatorRegistry.list();
  const definitionById = new Map(definitions.map((definition) => [definition.operatorId, definition]));
  if (skillsIndex.skillCount !== definitions.length) {
    fail(
      '$.skillCount',
      `skillCount must equal the number of registered operators (${definitions.length})`,
      'SKILL_COUNT_MISMATCH',
    );
  }

  const seenSkillIds = new Set();
  const seenOperatorIds = new Set();
  const entries = [];
  for (let index = 0; index < skillsIndex.skills.length; index += 1) {
    const entry = skillsIndex.skills[index];
    const path = `$.skills[${index}]`;
    if (!isPlainObject(entry)) {
      fail(path, 'skill entry must be a plain object', 'TYPE_OBJECT');
      continue;
    }
    for (const field of [
      'skillId',
      'operatorId',
      'skillPath',
      'operatorScopeType',
      'inputSchemaType',
      'outputSchemaType',
      'executorModeType',
      'childSkillIds',
      'summary',
    ]) {
      if (!Object.prototype.hasOwnProperty.call(entry, field)) {
        fail(`${path}.${field}`, 'missing required key', 'MISSING_KEY');
      }
    }
    if (typeof entry.skillId !== 'string' || entry.skillId.length === 0) {
      fail(`${path}.skillId`, 'skillId must be a non-empty string', 'INVALID_SKILL_ID');
      continue;
    }
    if (seenSkillIds.has(entry.skillId)) {
      fail(`${path}.skillId`, `duplicate skillId "${entry.skillId}"`, 'DUPLICATE_SKILL_ID');
    }
    seenSkillIds.add(entry.skillId);
    if (typeof entry.operatorId !== 'string') {
      fail(`${path}.operatorId`, 'operatorId must be a string', 'INVALID_OPERATOR_ID');
      continue;
    }
    if (seenOperatorIds.has(entry.operatorId)) {
      fail(`${path}.operatorId`, `duplicate operatorId "${entry.operatorId}"`, 'DUPLICATE_OPERATOR_ID');
    }
    seenOperatorIds.add(entry.operatorId);

    const definition = definitionById.get(entry.operatorId);
    if (!definition) {
      fail(path, `operatorId "${entry.operatorId}" is not registered`, 'UNKNOWN_OPERATOR_ID');
      continue;
    }
    if (entry.skillId !== definition.skillId) {
      fail(
        `${path}.skillId`,
        `skillId must match the operator contract ("${definition.skillId}")`,
        'SKILL_ID_MISMATCH',
      );
    }
    if (entry.operatorScopeType !== definition.operatorScopeType) {
      fail(`${path}.operatorScopeType`, 'operatorScopeType must match the operator contract', 'SCOPE_MISMATCH');
    }
    if (entry.inputSchemaType !== definition.inputSchemaType) {
      fail(`${path}.inputSchemaType`, 'inputSchemaType must match the operator contract', 'SCHEMA_MISMATCH');
    }
    if (entry.outputSchemaType !== definition.outputSchemaType) {
      fail(`${path}.outputSchemaType`, 'outputSchemaType must match the operator contract', 'SCHEMA_MISMATCH');
    }
    if (entry.executorModeType !== definition.executorModeType) {
      fail(`${path}.executorModeType`, 'executorModeType must match the operator contract', 'EXECUTOR_MODE_MISMATCH');
    }
    if (!Array.isArray(entry.childSkillIds)) {
      fail(`${path}.childSkillIds`, 'childSkillIds must be an array', 'TYPE_ARRAY');
    } else {
      const expected = uniqueSorted(definition.childOperatorIds).length;
      if (entry.childSkillIds.length !== expected) {
        fail(
          `${path}.childSkillIds`,
          'childSkillIds must mirror childOperatorIds one-to-one',
          'CHILD_SKILL_MISMATCH',
        );
      }
    }
    if (typeof entry.skillPath !== 'string' || !entry.skillPath.endsWith('/SKILL.md')) {
      fail(`${path}.skillPath`, 'skillPath must point to a <skillId>/SKILL.md file', 'INVALID_SKILL_PATH');
    } else if (!entry.skillPath.startsWith(`${entry.skillId}/`)) {
      fail(`${path}.skillPath`, 'skillPath must live under its own skillId directory', 'INVALID_SKILL_PATH');
    }
    if (typeof entry.summary !== 'string' || entry.summary.length === 0) {
      fail(`${path}.summary`, 'summary must be a non-empty string', 'INVALID_SUMMARY');
    }
    entries.push(entry);
  }

  for (const definition of definitions) {
    if (!seenOperatorIds.has(definition.operatorId)) {
      fail(
        '$.skills',
        `operator "${definition.operatorId}" has no matching skill entry`,
        'MISSING_SKILL_ENTRY',
      );
    }
  }

  return { ok: errors.length === 0, errors, entries };
}

export { CORE_OPERATOR_ID_LIST };