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
 *
 * WHAT A COMPILED UNIT CARRIES (AND WHY THE MESH IS ONE OF THE BYTES)
 *   A material slot is not the only thing a project has to store. The mesh the slot bakes onto is a
 *   *different* mesh per slot once the vertex-stream phase has run: tangents, the COLOR_0 semantic
 *   masks and the octahedral smooth outline normal in TEXCOORD_1 are all written by the operators,
 *   not present in the source `.glb`. Handing the engine the source mesh would silently drop every
 *   one of them, so the same compile that returns the PNG set also returns the completed mesh as GLB
 *   bytes, the local-space collision AABBs, and the explicit glTF-attribute -> generic AuxSlot
 *   bindings the mesh loader needs in order to fill those slots by declaration rather than by guess.
 *
 * WHY ZERO FILES ARE WRITTEN HERE
 *   Every byte this module returns is produced in memory. The GLB codec's export entry point takes an
 *   *optional* destination path and only touches the filesystem when one is supplied; this module
 *   never supplies one, so a compile leaves no temporary file, no scratch directory and no partially
 *   written artifact behind. Where the bytes land is entirely the project exporter's decision, which
 *   is what keeps this driver stateless.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { PgpError, isPlainObject } from '../core/canonical.mjs';
import { describeCompileRequest } from '../operators/op_stage4_compile_dcc.mjs';
import { TEXTURE_ROLE_BY_INPUT_TYPE } from '../core/ir_schemas.mjs';
import {
  compileDeclaredSlot,
  createDeterministicRouter,
  exportAssetStateToGlb,
  loadAssetStateFromGlb,
} from '../executors/deterministic/index.mjs';
import { round6 } from '../executors/deterministic/dcc/operator_ir.mjs';
import { GLB_MAGIC } from '../executors/deterministic/support/glb_codec.mjs';
import { encodePNG } from '../executors/deterministic/support/png_codec.mjs';



/** Status of one unit in a compile result. */
export const COMPILE_UNIT_STATUS_TYPES = Object.freeze(['Compiled', 'Skipped']);

/** Content-relative folder every compiled mesh artifact lands in. */
export const MESH_ARTIFACT_DIRECTORY = 'meshes/compiled';

/** How many characters of a compile key name a mesh file (enough to be unique, short enough to read). */
export const MESH_ARTIFACT_KEY_LENGTH = 12;

/** Minimum bytes of a well-formed GLB header (magic, version, total length). */
const GLB_HEADER_BYTE_LENGTH = 12;

/** The frozen proxy operator this driver routes mesh collision through. */
export const COLLISION_PROXY_OPERATOR_ID = 'op.mesh.build_collision_proxies';

/**
 * One AABB per part is the tightest proxy family the frozen operator produces at a bounded cost, and
 * it is the one an engine wants: a single box around a multi-part asset over-blocks the gaps between
 * the parts, which is exactly the case collision queries notice.
 */
export const COLLISION_PROXY_MODE_TYPE = 'SplitByPart';

/** The frozen operator's own upper bound, asked for rather than exceeded. */
export const COLLISION_PROXY_MAX_BOXES = 8;

/**
 * glTF attribute -> Maho generic `AuxSlot0..2` declarations.
 *
 * The three fixed base slots (`Position` / `Normal` / `UV0`) are not listed: every mesh has them, so
 * they need no declaration, and the engine maps them unconditionally. Only the generic data slots
 * carry a role at all, and the role is what the material side binds against (`TangentSlot`,
 * `SemanticMaskSlot`, `OutlineNormalSlot`).
 *
 * `interpolationType` / `transformType` are the engine's physical metadata for the slot, not a
 * business name: a tangent must be interpolated as a VEC4 with handedness and transformed by the
 * tangent basis plus the mirror sign, while a mask and an octahedral normal are passed through
 * untouched (`None`). Getting this wrong is what turns a semantic mask into a vertex tint.
 *
 * `slotIndex` is deliberately the canonical index, not a compacted position: the engine location is
 * `3 + slotIndex`, so an asset that carries no tangents must leave slot 0 empty rather than shift the
 * mask into the tangent slot.
 */
export const GENERIC_VERTEX_SLOT_BINDINGS = Object.freeze([
  Object.freeze({
    slotIndex: 0,
    gltfAttribute: 'TANGENT',
    roleType: 'Tangent',
    interpolationType: 'TangentVec4',
    transformType: 'Tangent4',
  }),
  Object.freeze({
    slotIndex: 1,
    gltfAttribute: 'COLOR_0',
    roleType: 'SemanticMask',
    interpolationType: 'Linear',
    transformType: 'None',
  }),
  Object.freeze({
    slotIndex: 2,
    gltfAttribute: 'TEXCOORD_1',
    roleType: 'OutlineNormal',
    interpolationType: 'Linear',
    transformType: 'None',
  }),
]);

/**
 * How the presence of each declared attribute is decided on a compiled mesh.
 *
 * Presence is read off the stream the operators wrote, never off the request: a plan can ask for
 * tangents and an operator can still legitimately emit none (a mesh with no UV gradient to derive
 * them from), and the loader must be told what the file actually holds.
 */
const GLTF_ATTRIBUTE_PRESENCE = Object.freeze({
  TANGENT: (mesh) => Array.isArray(mesh.tangents) && mesh.tangents.length > 0,
  COLOR_0: (mesh) => Array.isArray(mesh.colors) && mesh.colors.length > 0,
  TEXCOORD_1: (mesh) => Array.isArray(mesh.uv1s) && mesh.uv1s.length > 0,
});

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
 * Content-relative path of the compiled mesh that belongs to one described unit.
 *
 * Exported because the project side has to derive the same path *without* compiling in order to tell
 * a warm unit from a stale one: keep the naming in one place and a cache lookup can never disagree
 * with what a compile would have written.
 *
 * @param {{ assetId: string, compileCacheKey: string }} unit
 * @returns {string}
 */
export function meshArtifactPathFor(unit) {
  if (!isPlainObject(unit)) {
    throw new LookDevCompileError('meshArtifactPathFor requires a described compile unit', {
      code: 'INVALID_ARGUMENT',
    });
  }
  const { assetId, compileCacheKey } = unit;
  if (typeof assetId !== 'string' || assetId.length === 0) {
    throw new LookDevCompileError('meshArtifactPathFor requires a unit with an assetId', {
      code: 'INVALID_ARGUMENT',
    });
  }
  if (typeof compileCacheKey !== 'string' || compileCacheKey.length === 0) {
    throw new LookDevCompileError('meshArtifactPathFor requires a unit with a compileCacheKey', {
      code: 'INVALID_ARGUMENT',
    });
  }
  return `${MESH_ARTIFACT_DIRECTORY}/${assetId}_${compileCacheKey.slice(0, MESH_ARTIFACT_KEY_LENGTH)}.glb`;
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
 *   meshArtifactCount: number,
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
  let meshArtifactCount = 0;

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

    // The three mesh-side products are derived from the SAME compiled state the PNG set came from, so
    // a unit can never describe geometry that disagrees with the maps baked onto it.
    const meshArtifact = buildMeshArtifact({ unit, state: compiled.state });
    meshArtifactCount += 1;
    const collisionProxies = await compileCollisionProxies({
      state: compiled.state,
      router,
      budgets: request.budgets,
    });

    units.push({
      ...summariseUnit(unit),
      statusType: 'Compiled',
      artifacts,
      internallySatisfiedTextureInputTypes: internallySatisfiedTextureInputTypes.sort(),
      meshArtifact,
      collisionProxies,
      vertexSlotBindings: describeVertexSlotBindings(compiled.state),
    });
  }

  const compiledUnitCount = units.filter((unit) => unit.statusType === 'Compiled').length;
  return {
    request: described,
    units,
    compiledUnitCount,
    skippedUnitCount: units.length - compiledUnitCount,
    artifactCount,
    meshArtifactCount,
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
 * Serialise one compiled asset state into GLB bytes, entirely in memory.
 *
 * `exportAssetStateToGlb` forwards to the DCC codec's `exportDccAssetStateToGlb(state, [outPath])`,
 * whose destination path is optional: without it the codec packs the container and returns the
 * buffer, and the only `writeFileSync` on that path is skipped. Omitting the argument is therefore
 * both the pure-buffer builder and the zero-temp-file guarantee, so this driver never passes one.
 *
 * The magic check is a contract guard, not a nicety: if a future codec ever returned something that
 * is not a GLB (a JSON `.gltf` rewrite, an empty buffer), the project would otherwise only discover
 * it after writing an unloadable file into its content tree.
 *
 * @param {{ unit: object, state: object }} input
 * @returns {{ artifactPath: string, byteLength: number, byteHash: string, bytes: Buffer }}
 */
function buildMeshArtifact({ unit, state }) {
  const bytes = exportAssetStateToGlb(state);
  if (!Buffer.isBuffer(bytes)) {
    throw new LookDevCompileError(
      `the GLB codec produced ${typeof bytes} instead of a buffer for unit "${unit.compileCacheKey}"`,
      { code: 'MESH_ARTIFACT_NOT_A_BUFFER', details: { compileCacheKey: unit.compileCacheKey } },
    );
  }
  if (bytes.length < GLB_HEADER_BYTE_LENGTH || bytes.readUInt32LE(0) !== GLB_MAGIC) {
    throw new LookDevCompileError(
      `the GLB codec produced a buffer that is not a glTF container for unit "${unit.compileCacheKey}"`,
      { code: 'MESH_ARTIFACT_NOT_GLB', details: { compileCacheKey: unit.compileCacheKey } },
    );
  }
  return {
    artifactPath: meshArtifactPathFor(unit),
    byteLength: bytes.length,
    byteHash: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

/**
 * Local-space collision AABBs for one compiled asset, through the frozen operator.
 *
 * The operator is the authority on what a tight proxy is: it derives boxes from the real triangle
 * distribution and verifies containment itself. It is routed rather than called directly so a vendor
 * backend that wins the same operator id is honoured without this driver knowing it exists.
 *
 * If it emits no usable box the vertices still have volume, and an empty proxy list would silently
 * turn a solid asset into one the engine cannot collide against. The measured bounds of those same
 * vertices are the honest floor in that case - not a fabricated box, but the box the geometry itself
 * describes.
 *
 * @param {{ state: object, router: object, budgets?: object }} input
 * @returns {Promise<Array<{ min: number[], max: number[] }>>}
 */
async function compileCollisionProxies({ state, router, budgets }) {
  const executed = await router.executeOperator(
    state,
    {
      operatorId: COLLISION_PROXY_OPERATOR_ID,
      params: { proxyModeType: COLLISION_PROXY_MODE_TYPE, maxBoxes: COLLISION_PROXY_MAX_BOXES },
    },
    { stepIndex: 0, budgets: budgets ?? {} },
  );
  const collisionProxies = [];
  for (const proxy of executed.state.collisionProxies ?? []) {
    const box = toLocalAabb(proxy);
    if (box) {
      collisionProxies.push(box);
    }
  }
  if (collisionProxies.length > 0) {
    return collisionProxies;
  }
  return measuredBoundsAabb(state);
}

/**
 * Reduce one operator proxy record to the `{ min, max }` pair the engine consumes.
 *
 * A record whose bounds are not finite, or whose `min` exceeds its `max`, is dropped rather than
 * repaired: a box that is wrong on its own terms must not be silently rewritten into one that looks
 * plausible, because containment would then be asserted against geometry nobody measured.
 *
 * @param {object} proxy
 * @returns {{ min: number[], max: number[] } | null}
 */
function toLocalAabb(proxy) {
  if (!isPlainObject(proxy)) {
    return null;
  }
  const { min, max } = proxy;
  if (!Array.isArray(min) || !Array.isArray(max) || min.length < 3 || max.length < 3) {
    return null;
  }
  const box = { min: [0, 1, 2].map((axis) => round6(min[axis])), max: [0, 1, 2].map((axis) => round6(max[axis])) };
  for (let axis = 0; axis < 3; axis += 1) {
    if (!Number.isFinite(box.min[axis]) || !Number.isFinite(box.max[axis])) {
      return null;
    }
    if (box.min[axis] > box.max[axis]) {
      return null;
    }
  }
  return box;
}

/**
 * The AABB the compiled vertices themselves describe, as a one-element proxy list.
 *
 * Returns an empty list only when the state carries no vertex at all, or when a vertex is not finite:
 * a state with non-finite positions has no measurable bounds, and inventing one would let the engine
 * collide against geometry that does not exist.
 *
 * @param {object} state
 * @returns {Array<{ min: number[], max: number[] }>}
 */
function measuredBoundsAabb(state) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let vertexCount = 0;
  for (const mesh of state.meshes ?? []) {
    for (const position of mesh.positions ?? []) {
      vertexCount += 1;
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], position[axis]);
        max[axis] = Math.max(max[axis], position[axis]);
      }
    }
  }
  if (vertexCount === 0) {
    return [];
  }
  if (![...min, ...max].every((value) => Number.isFinite(value))) {
    return [];
  }
  return [{ min: min.map(round6), max: max.map(round6) }];
}

/**
 * Resolve the generic AuxSlot declarations for one compiled asset.
 *
 * A declaration is emitted per attribute the compiled GLB actually carries, across all of its
 * primitives: the mesh loader fills slots from the file, so a slot declared for a stream that is not
 * there would be a promise the file cannot keep. The returned declarations are copies, so a caller
 * that annotates its own report cannot mutate the frozen table for everyone else.
 *
 * @param {object} state a compiled `DccAssetState`
 * @returns {Array<{ slotIndex: number, gltfAttribute: string, roleType: string, interpolationType: string, transformType: string }>}
 */
function describeVertexSlotBindings(state) {
  const presentAttributes = new Set();
  for (const mesh of state.meshes ?? []) {
    for (const [gltfAttribute, isPresent] of Object.entries(GLTF_ATTRIBUTE_PRESENCE)) {
      if (isPresent(mesh)) {
        presentAttributes.add(gltfAttribute);
      }
    }
  }
  return GENERIC_VERTEX_SLOT_BINDINGS.filter((binding) => presentAttributes.has(binding.gltfAttribute)).map(
    (binding) => ({ ...binding }),
  );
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
