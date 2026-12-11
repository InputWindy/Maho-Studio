/**
 * Maho Studio - look-dev compile driver.
 *
 * THE CONTRACT THIS MODULE EXISTS TO KEEP
 *   The operator pipeline answers requests; it does not remember projects. So the cache lives on the
 *   side that owns the content - the project - and this module is the only place that knows how to
 *   turn a described request into bytes.
 *
 *     describe(request)          -> what would be produced, under which key   (pure, no I/O)
 *     project                    -> keeps what it already has under Content/
 *     compile(request, missKeys) -> bytes for the keys the project is missing (this module)
 *     project                    -> writes those bytes where its own tree says
 *
 * WHY THE KEY IS DERIVED, NOT ASKED FOR
 *   `describeCompileRequest` and the operator share one descriptor implementation, so a key computed
 *   without compiling is the same key the compile would use. That is what lets a project decide what
 *   is stale without paying for a compile, and it is asserted as an identity in the tests rather than
 *   trusted.
 *
 * WHY THIS IS NOT AN OPERATOR
 *   An operator exchanges IR, and IR is JSON that gets hashed and compared. These results are PNG
 *   bytes. Putting bytes inside the IR would make the run report unserialisable and its content hash
 *   meaningless, so the byte-producing half lives beside the operator, not inside it.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { PgpError, isPlainObject } from '../core/canonical.mjs';
import { describeCompileRequest } from '../operators/op_stage4_compile_dcc.mjs';
import { TEXTURE_ROLE_BY_INPUT_TYPE } from '../core/ir_schemas.mjs';
import {
  compileDeclaredSlot,
  createDeterministicRouter,
  loadAssetStateFromGlb,
} from '../executors/deterministic/index.mjs';
import { encodePNG } from '../executors/deterministic/support/png_codec.mjs';



/** Status of one unit in a compile result. */
export const COMPILE_UNIT_STATUS_TYPES = Object.freeze(['Compiled', 'Skipped']);

/** Raised when a compile request cannot be satisfied. */
export class LookDevCompileError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'LookDevCompileError',
      code: options.code ?? 'LOOKDEV_COMPILE_ERROR',
      details: options.details ?? {},
    });
    this.name = 'LookDevCompileError';
  }
}

/**
 * Compile the missing units of a described request.
 *
 * `missKeys` is the whole point: the project tells the pipeline which keys it already holds, and the
 * pipeline produces only the rest. It never asks why, and it never looks at the project.
 *
 * @param {{
 *   declaredScene: object,
 *   assets: object[],
 *   payloadRootDirectory: string,
 *   missKeys?: string[] | null,
 *   bakeResolution?: number,
 *   bakeSeed?: number,
 *   router?: object,
 *   budgets?: object,
 * }} request
 * @returns {Promise<{
 *   request: object,
 *   units: object[],
 *   compiledUnitCount: number,
 *   skippedUnitCount: number,
 *   artifactCount: number,
 * }>}
 */
export async function compileLookDevRequest(request) {
  if (!isPlainObject(request)) {
    throw new LookDevCompileError('compileLookDevRequest requires a request object', {
      code: 'INVALID_ARGUMENT',
    });
  }
  const { declaredScene, assets, payloadRootDirectory } = request;
  if (typeof payloadRootDirectory !== 'string' || payloadRootDirectory.length === 0) {
    throw new LookDevCompileError(
      'compileLookDevRequest requires payloadRootDirectory so mesh paths can be resolved',
      { code: 'PAYLOAD_ROOT_REQUIRED' },
    );
  }
  const described = describeCompileRequest({
    declaredScene,
    assets,
    bakeResolution: request.bakeResolution,
    bakeSeed: request.bakeSeed,
  });

  const knownKeys =
    Array.isArray(request.missKeys) === false || request.missKeys === null
      ? null
      : new Set(request.missKeys);
  for (const key of knownKeys ?? []) {
    if (!described.units.some((unit) => unit.compileCacheKey === key)) {
      throw new LookDevCompileError(
        `missKeys names "${key}", which is not part of this request`,
        { code: 'UNKNOWN_MISS_KEY', details: { compileCacheKey: key } },
      );
    }
  }
  const assetsById = new Map(assets.map((asset) => [asset.assetId, asset]));
  const router = request.router ?? createDeterministicRouter();
  const units = [];
  let artifactCount = 0;

  for (const unit of described.units) {
    // A listed key is a miss; an unlisted one is already in the caller's tree. A null list means the
    // caller holds nothing and wants everything.
    const shouldCompile = knownKeys === null || knownKeys.has(unit.compileCacheKey);
    if (!shouldCompile) {
      units.push({ ...summariseUnit(unit), statusType: 'Skipped' });
      continue;
    }
    const asset = assetsById.get(unit.assetId);
    if (!asset) {
      throw new LookDevCompileError(`unit "${unit.compileCacheKey}" references unknown asset "${unit.assetId}"`, {
        code: 'ASSET_NOT_IN_LIBRARY',
        details: { assetId: unit.assetId },
      });
    }
    const meshAbsolutePath = path.join(payloadRootDirectory, ...asset.geometry.meshPath.split('/'));
    const state = loadAssetStateFromGlb({ glbBufferOrPath: meshAbsolutePath });
    const compiled = await compileDeclaredSlot({
      state,
      vertexStreamCompletionPlan: unit.vertexStreamCompletionPlan,
      textureCompilationPlan: unit.textureCompilationPlan,
      resolution: described.bakeResolution,
      seed: described.bakeSeed,
      router,
      budgets: request.budgets,
    });

    const artifacts = [];
    const internallySatisfiedTextureInputTypes = [];
    for (const step of unit.textureCompilationPlan) {
      if (step.artifactOutputType === 'InsideBake') {
        internallySatisfiedTextureInputTypes.push(step.textureInputType);
        continue;
      }
      const role = TEXTURE_ROLE_BY_INPUT_TYPE[step.textureInputType];
      if (role === undefined) {
        throw new LookDevCompileError(
          `texture input "${step.textureInputType}" claims a file but has no published role`,
          { code: 'UNKNOWN_TEXTURE_INPUT_TYPE', details: { textureInputType: step.textureInputType } },
        );
      }
      const image = compiled.state.textures?.[role];
      if (!image) {
        throw new LookDevCompileError(
          `the bake produced no "${role}" channel for unit "${unit.compileCacheKey}"`,
          { code: 'MISSING_BAKED_CHANNEL', details: { compileCacheKey: unit.compileCacheKey, role } },
        );
      }
      const bytes = encodePNG({
        width: image.width,
        height: image.height,
        channels: image.channels ?? 4,
        data: image.data,
      });
      artifacts.push({
        artifactPath: step.outputPath,
        textureInputType: step.textureInputType,
        roleName: role,
        byteLength: bytes.length,
        byteHash: createHash('sha256').update(bytes).digest('hex'),
        bytes,
      });
    }
    artifactCount += artifacts.length;
    units.push({
      ...summariseUnit(unit),
      statusType: 'Compiled',
      artifacts,
      internallySatisfiedTextureInputTypes: internallySatisfiedTextureInputTypes.sort(),
    });
  }

  const compiledUnitCount = units.filter((unit) => unit.statusType === 'Compiled').length;
  return {
    request: described,
    units,
    compiledUnitCount,
    skippedUnitCount: units.length - compiledUnitCount,
    artifactCount,
  };
}

/** Drop the bytes from a unit summary so the returned report stays JSON. */
function summariseUnit(unit) {
  return {
    compileCacheKey: unit.compileCacheKey,
    materialArchetypeId: unit.materialArchetypeId,
    semanticSurfaceType: unit.semanticSurfaceType,
    constraintStrengthType: unit.constraintStrengthType,
    assetId: unit.assetId,
    entityId: unit.entityId,
    declarationId: unit.declarationId,
    artifactPaths: [...unit.artifactPaths],
  };
}

/**
 * Decide, for a described request, which keys a project already holds and which it must ask for.
 *
 * This is the project side of the cache, kept here so the identity `has + missing == all` is one
 * expression rather than something every caller re-implements slightly differently.
 *
 * @param {object} described a value returned by `describeCompileRequest`
 * @param {(artifactPath: string) => boolean} isPresent
 * @returns {{ heldKeys: string[], missingKeys: string[] }}
 */
export function partitionByCache(described, isPresent) {
  if (!isPlainObject(described) || !Array.isArray(described.units)) {
    throw new LookDevCompileError('partitionByCache requires a described compile request', {
      code: 'INVALID_ARGUMENT',
    });
  }
  if (typeof isPresent !== 'function') {
    throw new LookDevCompileError('partitionByCache requires an isPresent predicate', {
      code: 'INVALID_ARGUMENT',
    });
  }
  const heldKeys = [];
  const missingKeys = [];
  for (const unit of described.units) {
    // A unit counts as held only when EVERY artifact it produces is already on disk: a half-populated
    // unit is a miss, because compiling half of it is not a thing.
    const complete = unit.artifactPaths.length > 0 && unit.artifactPaths.every((artifactPath) => isPresent(artifactPath) === true);
    (complete ? heldKeys : missingKeys).push(unit.compileCacheKey);
  }
  return { heldKeys, missingKeys };
}