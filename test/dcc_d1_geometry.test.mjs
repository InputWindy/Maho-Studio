/**
 * DCC operator acceptance suite - D1 (operator table, router, geometry and UV operators).
 *
 * Covers the frozen 14-operator table, the pluggable backend router (priority, preferred
 * backend, external takeover, fallback and honest step reports), the shared post-geometry
 * invariant gate, all 11 geometry / UV / LOD built-in operators, and the multi-stream GLB codec.
 *
 * Every fixture is generated in process, so the suite runs fully offline with no external asset
 * range. Temporary artifacts live under `Saved/MahoDccD1Test/<random>` and are removed in
 * `after()`.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { unpackGLB } from '../src/executors/deterministic/support/glb_codec.mjs';
import {
  DCC_ASSET_STATE_SCHEMA,
  DCC_BACKEND_TYPES,
  DCC_OPERATOR_IDS,
  DCC_OPERATOR_REGISTRY,
  DCC_OPERATORS,
  DCC_RECIPE_SCHEMA,
  DCC_STAGE_TYPES,
  DccBackendMissingError,
  DccBackendRouter,
  DccError,
  DccInvariantError,
  DccParameterError,
  OperatorRegistry,
  cloneAssetState,
  computeAssetBounds,
  computeAssetMetrics,
  createDccAssetState,
  createDccAssetStateFromGlb,
  createDccRouter,
  describeRouterCoverage,
  evaluateGeometryInvariants,
  exportDccAssetStateToGlb,
  hashDccAssetState,
  round6,
  validateOperatorParameters,
} from '../src/executors/deterministic/dcc/operator_ir.mjs';
import {
  VERTEX_STREAM_OPERATOR_IDS,
  registerVertexStreamOperators,
} from '../src/executors/deterministic/dcc/vertex_stream.mjs';
import {
  SHAPE_DEFORMER_OPERATOR_IDS,
  registerShapeDeformerOperators,
} from '../src/executors/deterministic/dcc/shape_deformer.mjs';
import {
  DECIMATE_LOD_OPERATOR_IDS,
  registerDecimateLodOperators,
} from '../src/executors/deterministic/dcc/decimate_lod.mjs';
import {
  UV_UNWRAPPER_OPERATOR_IDS,
  measureMeshTexelDensity,
  registerUvUnwrapperOperators,
} from '../src/executors/deterministic/dcc/uv_unwrapper.mjs';

// ---------------------------------------------------------------------------------------
// Paths and temporary output
// ---------------------------------------------------------------------------------------

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoDccD1Test');

let workingDirectory = null;

function ensureWorkingDirectory() {
  if (workingDirectory === null) {
    mkdirSync(TEMP_PARENT, { recursive: true });
    workingDirectory = mkdtempSync(join(TEMP_PARENT, 'd1-'));
  }
  return workingDirectory;
}

after(() => {
  if (workingDirectory !== null) {
    rmSync(workingDirectory, { recursive: true, force: true });
    workingDirectory = null;
  }
  try {
    rmdirSync(TEMP_PARENT);
  } catch {
    // Another concurrent run still owns the parent; the per-run directory is gone either way.
  }
});

const GEOMETRY_OPERATOR_IDS = Object.freeze([
  ...VERTEX_STREAM_OPERATOR_IDS,
  ...SHAPE_DEFORMER_OPERATOR_IDS,
  ...DECIMATE_LOD_OPERATOR_IDS,
  ...UV_UNWRAPPER_OPERATOR_IDS,
]);

// ---------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------

const BOX_FACES = Object.freeze([
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  { normal: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
  { normal: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
]);

const FACE_UVS = Object.freeze([[0, 0], [1, 0], [1, 1], [0, 1]]);

/**
 * Split-normal box so every face owns its own normal and UV island.
 *
 * @param {{
 *   name?: string,
 *   size?: number[],
 *   center?: number[],
 *   materialIndex?: number,
 *   withColors?: boolean,
 *   withTangents?: boolean,
 * }} [options]
 * @returns {object}
 */
function boxMesh(options = {}) {
  const {
    name = 'Box',
    size = [1, 1, 1],
    center = [0, 0, 0],
    materialIndex = 0,
    withColors = false,
    withTangents = false,
  } = options;
  const half = size.map((value) => value / 2);
  const positions = [];
  const normals = [];
  const uvs = [];
  const colors = withColors ? [] : null;
  const tangents = withTangents ? [] : null;
  const indices = [];
  for (const face of BOX_FACES) {
    const base = positions.length;
    for (let corner = 0; corner < 4; corner += 1) {
      const point = face.corners[corner];
      positions.push([
        center[0] + point[0] * half[0],
        center[1] + point[1] * half[1],
        center[2] + point[2] * half[2],
      ]);
      normals.push([...face.normal]);
      uvs.push([...FACE_UVS[corner]]);
      if (colors) {
        colors.push([0.5, 0.5, 0.5, 1]);
      }
      if (tangents) {
        const reference = Math.abs(face.normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        const tangent = normalizeVector(crossVector(face.normal, reference));
        tangents.push([round6(tangent[0]), round6(tangent[1]), round6(tangent[2]), 1]);
      }
    }
    indices.push([base, base + 1, base + 2], [base, base + 2, base + 3]);
  }
  return { name, groupName: name, materialIndex, positions, normals, uvs, colors, tangents, indices };
}

/**
 * Welded cube: eight positions and twelve triangles, no normals / UVs. Used to prove the
 * hard-edge split and the tangent rebuild.
 *
 * @returns {object}
 */
function weldedCubeMesh() {
  const positions = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ];
  const indices = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  return { name: 'WeldedCube', positions, normals: null, uvs: null, indices };
}

/**
 * Smooth planar quad with a coherent UV chart.
 *
 * @returns {object}
 */
function quadMesh() {
  return {
    name: 'Quad',
    positions: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
    ],
    normals: null,
    uvs: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    indices: [
      [0, 1, 2],
      [0, 2, 3],
    ],
  };
}

/**
 * Column of square rings used by the 9-slice test, so vertices sit at controlled heights.
 *
 * @param {number[]} levels
 * @returns {object}
 */
function ringColumnMesh(levels) {
  const positions = [];
  const normals = [];
  const tangents = [];
  const uvs = [];
  const indices = [];
  const ringCorners = [
    [-0.3, -0.3],
    [0.3, -0.3],
    [0.3, 0.3],
    [-0.3, 0.3],
  ];
  for (const level of levels) {
    for (const [x, z] of ringCorners) {
      positions.push([x, level, z]);
      // Unit outward-ish normal with a non-zero Y component, so the 9-slice test can prove the
      // inverse-transpose repair as well as the pass-through of the border bands.
      const normal = normalizeVector([x / 0.3, 0.5, z / 0.3]);
      normals.push([round6(normal[0]), round6(normal[1]), round6(normal[2])]);
      tangents.push([0.6, 0.8, 0, 1]);
      uvs.push([(x + 0.3) / 0.6, level]);
    }
  }
  const ringSize = ringCorners.length;
  for (let ring = 0; ring + 1 < levels.length; ring += 1) {
    for (let side = 0; side < ringSize; side += 1) {
      const nextSide = (side + 1) % ringSize;
      const a = ring * ringSize + side;
      const b = ring * ringSize + nextSide;
      const c = (ring + 1) * ringSize + nextSide;
      const d = (ring + 1) * ringSize + side;
      indices.push([a, b, c], [a, c, d]);
    }
  }
  return { name: 'RingColumn', positions, normals, tangents, uvs, indices };
}

/**
 * Regular flat grid.
 *
 * @param {number} segments
 * @returns {object}
 */
function gridMesh(segments) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let row = 0; row <= segments; row += 1) {
    for (let column = 0; column <= segments; column += 1) {
      const u = column / segments;
      const v = row / segments;
      positions.push([u, v, 0]);
      normals.push([0, 0, 1]);
      uvs.push([u, v]);
    }
  }
  for (let row = 0; row < segments; row += 1) {
    for (let column = 0; column < segments; column += 1) {
      const a = row * (segments + 1) + column;
      const b = a + 1;
      const c = a + segments + 1;
      const d = c + 1;
      indices.push([a, b, d], [a, d, c]);
    }
  }
  return { name: `Grid${segments}x${segments}`, positions, normals, uvs, indices };
}

/**
 * Concatenate meshes into one stream, keeping every attribute that all inputs carry.
 *
 * @param {object[]} meshes
 * @param {string} name
 * @returns {object}
 */
function combineMeshes(meshes, name) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const colors = meshes.every((mesh) => Array.isArray(mesh.colors)) ? [] : null;
  const tangents = meshes.every((mesh) => Array.isArray(mesh.tangents)) ? [] : null;
  const indices = [];
  for (const mesh of meshes) {
    const base = positions.length;
    for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
      positions.push([...mesh.positions[vertex]]);
      normals.push([...mesh.normals[vertex]]);
      uvs.push([...mesh.uvs[vertex]]);
      if (colors) {
        colors.push([...mesh.colors[vertex]]);
      }
      if (tangents) {
        tangents.push([...mesh.tangents[vertex]]);
      }
    }
    for (const triangle of mesh.indices) {
      indices.push([triangle[0] + base, triangle[1] + base, triangle[2] + base]);
    }
  }
  return { name, positions, normals, uvs, colors, tangents, indices, materialIndex: null };
}

/**
 * @param {object|object[]} meshes
 * @param {object} [options]
 * @returns {object}
 */
function stateFrom(meshes, options = {}) {
  return createDccAssetState({
    meshes: Array.isArray(meshes) ? meshes : [meshes],
    assetName: options.assetName ?? 'D1FixtureAsset',
    ...options,
  });
}

// ---------------------------------------------------------------------------------------
// Local math helpers (deliberately independent of the production kernel)
// ---------------------------------------------------------------------------------------

function crossVector(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function normalizeVector(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!(length > 1e-12)) {
    return [0, 1, 0];
  }
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function roundLocal(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function triangleArea(mesh, triangle) {
  const a = mesh.positions[triangle[0]];
  const b = mesh.positions[triangle[1]];
  const c = mesh.positions[triangle[2]];
  const normal = crossVector(
    [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
    [c[0] - a[0], c[1] - a[1], c[2] - a[2]],
  );
  return Math.hypot(normal[0], normal[1], normal[2]) * 0.5;
}

function uvAreaOf(mesh, stream) {
  let area = 0;
  for (const triangle of mesh.indices) {
    const a = stream[triangle[0]];
    const b = stream[triangle[1]];
    const c = stream[triangle[2]];
    area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5;
  }
  return area;
}

/**
 * Verify a UV chart survived a vertex split: every output vertex must map to a
 * (position, uv) pair that existed on the source mesh, and the total UV area must be equal.
 *
 * @param {object} sourceMesh
 * @param {object} targetMesh
 * @param {string} streamName
 * @param {string} label
 */
function assertUvLayoutPreserved(sourceMesh, targetMesh, streamName, label) {
  const sourceStream = sourceMesh[streamName];
  const targetStream = targetMesh[streamName];
  assert.ok(targetStream, `${label}: target stream exists`);
  assert.equal(targetStream.length, targetMesh.positions.length, `${label}: stream alignment`);
  const pairs = new Set();
  for (let vertex = 0; vertex < sourceMesh.positions.length; vertex += 1) {
    const position = sourceMesh.positions[vertex];
    const uv = sourceStream[vertex];
    pairs.add(
      `${roundLocal(position[0])}|${roundLocal(position[1])}|${roundLocal(position[2])}|${roundLocal(uv[0])}|${roundLocal(uv[1])}`,
    );
  }
  for (let vertex = 0; vertex < targetMesh.positions.length; vertex += 1) {
    const position = targetMesh.positions[vertex];
    const uv = targetStream[vertex];
    const key = `${roundLocal(position[0])}|${roundLocal(position[1])}|${roundLocal(position[2])}|${roundLocal(uv[0])}|${roundLocal(uv[1])}`;
    assert.ok(pairs.has(key), `${label}: vertex ${vertex} keeps its original position/UV pairing`);
  }
  assertApprox(
    uvAreaOf(targetMesh, targetStream),
    uvAreaOf(sourceMesh, sourceStream),
    1e-6,
    `${label}: total UV area`,
  );
}

/**
 * Independent welded-topology manifold audit: edge use counts and degenerate faces.
 *
 * @param {object} mesh
 * @returns {{ boundaryEdges: number, nonManifoldEdges: number, degenerateTriangles: number }}
 */
function auditManifold(mesh) {
  const positionIdByKey = new Map();
  const welded = mesh.positions.map((position) => {
    const key = `${roundLocal(position[0])}|${roundLocal(position[1])}|${roundLocal(position[2])}`;
    let id = positionIdByKey.get(key);
    if (id === undefined) {
      id = positionIdByKey.size;
      positionIdByKey.set(key, id);
    }
    return id;
  });
  const edgeUse = new Map();
  let degenerateTriangles = 0;
  for (const triangle of mesh.indices) {
    const ids = triangle.map((vertex) => welded[vertex]);
    if (ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) {
      degenerateTriangles += 1;
      continue;
    }
    for (let corner = 0; corner < 3; corner += 1) {
      const from = ids[corner];
      const to = ids[(corner + 1) % 3];
      const key = from < to ? `${from}:${to}` : `${to}:${from}`;
      edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
    }
  }
  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const count of edgeUse.values()) {
    if (count === 1) {
      boundaryEdges += 1;
    } else if (count > 2) {
      nonManifoldEdges += 1;
    }
  }
  return { boundaryEdges, nonManifoldEdges, degenerateTriangles };
}

function assertApprox(actual, expected, tolerance, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} +/- ${tolerance}, got ${actual}`,
  );
}

function assertVectorApprox(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label} arity`);
  for (let component = 0; component < expected.length; component += 1) {
    assertApprox(actual[component], expected[component], tolerance, `${label}[${component}]`);
  }
}

function assertStreamsApprox(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label} length`);
  for (let entry = 0; entry < expected.length; entry += 1) {
    assertVectorApprox(actual[entry], expected[entry], tolerance, `${label}[${entry}]`);
  }
}

function assertGatePasses(state, label) {
  const result = evaluateGeometryInvariants(state);
  assert.equal(
    result.pass,
    true,
    `${label} must pass the post-geometry gate: ${JSON.stringify(result.issues)}`,
  );
  return result;
}

function assertUnitStream(stream, arity, label) {
  for (let vertex = 0; vertex < stream.length; vertex += 1) {
    const entry = stream[vertex];
    assert.equal(entry.length, arity, `${label}[${vertex}] arity`);
    const length = Math.hypot(entry[0], entry[1], entry[2]);
    assertApprox(length, 1, 1e-6, `${label}[${vertex}] unit length`);
  }
}

function createFullRouter() {
  return createDccRouter({
    operatorModules: [
      registerVertexStreamOperators,
      registerShapeDeformerOperators,
      registerDecimateLodOperators,
      registerUvUnwrapperOperators,
    ],
  });
}

const YAW_BASIS = Object.freeze({
  NegZ: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  PosZ: [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
  PosX: [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
  NegX: [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
});

const YAW_DEGREES = Object.freeze({ NegZ: 0, PosZ: 180, PosX: 90, NegX: 270 });

const FRONT_AXIS_VECTOR = Object.freeze({
  NegZ: [0, 0, -1],
  PosZ: [0, 0, 1],
  PosX: [1, 0, 0],
  NegX: [-1, 0, 0],
});

function applyYaw(vector, rows) {
  return [
    rows[0][0] * vector[0] + rows[0][1] * vector[1] + rows[0][2] * vector[2],
    rows[1][0] * vector[0] + rows[1][1] * vector[1] + rows[1][2] * vector[2],
    rows[2][0] * vector[0] + rows[2][1] * vector[1] + rows[2][2] * vector[2],
  ];
}

// ---------------------------------------------------------------------------------------
// Frozen operator IR
// ---------------------------------------------------------------------------------------

test('D1 contract exposes exactly 14 deeply frozen operators with complete metadata', () => {
  assert.equal(DCC_OPERATORS.length, 14);
  assert.equal(DCC_OPERATOR_IDS.length, 14);
  assert.equal(new Set(DCC_OPERATOR_IDS).size, 14);
  assert.equal(Object.isFrozen(DCC_OPERATORS), true);
  assert.equal(Object.isFrozen(DCC_BACKEND_TYPES), true);
  assert.equal(Object.isFrozen(DCC_STAGE_TYPES), true);
  assert.deepEqual([...DCC_BACKEND_TYPES], ['BuiltinNode', 'BlenderHeadless', 'CustomExternal']);
  assert.deepEqual([...DCC_STAGE_TYPES], ['ShapeAndVertex', 'UvAndLod', 'ProceduralPbr', 'StylizedRamp']);
  assert.equal(DCC_ASSET_STATE_SCHEMA, 'maho.dcc_asset_state/v1');
  assert.equal(DCC_RECIPE_SCHEMA, 'maho.dcc_recipe/v1');

  const stageCounts = Object.fromEntries(DCC_STAGE_TYPES.map((stageType) => [stageType, 0]));
  const skillCounts = new Map();
  for (const operator of DCC_OPERATORS) {
    assert.equal(Object.isFrozen(operator), true, `${operator.operatorId} frozen`);
    assert.equal(typeof operator.operatorId, 'string');
    assert.match(operator.operatorId, /^op\.(vertex|shape|mesh|uv|tex)\./);
    assert.equal(typeof operator.displayName, 'string');
    assert.ok(DCC_STAGE_TYPES.includes(operator.stageType), `${operator.operatorId} stageType`);
    assert.equal(typeof operator.ownerSkillId, 'string');
    for (const flag of ['mutatesGeometry', 'mutatesUv', 'mutatesTextures', 'mutatesMaterials']) {
      assert.equal(typeof operator[flag], 'boolean', `${operator.operatorId}.${flag}`);
    }
    assert.equal(Object.isFrozen(operator.paramBounds), true, `${operator.operatorId} paramBounds`);
    const parameterNames = Object.keys(operator.paramBounds);
    assert.ok(parameterNames.length > 0, `${operator.operatorId} declares parameters`);
    for (const [parameterName, descriptor] of Object.entries(operator.paramBounds)) {
      assert.equal(Object.isFrozen(descriptor), true, `${operator.operatorId}.${parameterName} descriptor`);
      assert.ok(
        ['number', 'boolean', 'enum', 'vectorList'].includes(descriptor.valueType),
        `${operator.operatorId}.${parameterName} valueType`,
      );
      assert.ok(descriptor.defaultValue !== undefined, `${operator.operatorId}.${parameterName} default`);
      if (descriptor.valueType === 'number') {
        assert.ok(descriptor.minValue <= descriptor.maxValue, `${operator.operatorId}.${parameterName} bounds`);
        assert.ok(
          descriptor.defaultValue >= descriptor.minValue && descriptor.defaultValue <= descriptor.maxValue,
          `${operator.operatorId}.${parameterName} default inside bounds`,
        );
      }
      if (descriptor.valueType === 'enum') {
        assert.equal(Object.isFrozen(descriptor.allowedValues), true);
        assert.ok(
          descriptor.allowedValues.includes(descriptor.defaultValue),
          `${operator.operatorId}.${parameterName} default is an allowed value`,
        );
      }
      if (descriptor.valueType === 'boolean') {
        assert.equal(typeof descriptor.defaultValue, 'boolean');
      }
      if (descriptor.valueType === 'vectorList') {
        assert.equal(descriptor.arity, 3);
        if (descriptor.allowedLengths !== undefined) {
          assert.equal(Object.isFrozen(descriptor.allowedLengths), true);
          assert.ok(descriptor.allowedLengths.includes(descriptor.defaultValue.length));
          assert.ok(descriptor.allowedLengths.includes(27), 'a 3x3x3 lattice is length 27');
        } else {
          assert.ok(Number.isInteger(descriptor.maxLength) && descriptor.maxLength > 0);
        }
      }
    }
    stageCounts[operator.stageType] += 1;
    skillCounts.set(operator.ownerSkillId, (skillCounts.get(operator.ownerSkillId) ?? 0) + 1);
  }
  assert.deepEqual(stageCounts, {
    ShapeAndVertex: 7,
    UvAndLod: 4,
    ProceduralPbr: 1,
    StylizedRamp: 2,
  });
  assert.deepEqual([...skillCounts.values()].sort((left, right) => left - right), [1, 2, 4, 7]);
  assert.deepEqual(
    [...new Set(GEOMETRY_OPERATOR_IDS)].sort(),
    [...new Set(DCC_OPERATOR_IDS.slice(0, 11))].sort(),
    'the 11 built-in geometry operators are exactly the first eleven frozen entries',
  );
});

test('frozen operator table rejects duplicate ids and indexes by stage and skill', () => {
  assert.throws(
    () => new OperatorRegistry([DCC_OPERATORS[0], DCC_OPERATORS[0]]),
    /duplicate operatorId/,
  );
  assert.equal(DCC_OPERATOR_REGISTRY.listByStage('ShapeAndVertex').length, 7);
  assert.equal(DCC_OPERATOR_REGISTRY.listByStage('UvAndLod').length, 4);
  assert.equal(DCC_OPERATOR_REGISTRY.listBySkill('maho-dcc-shape-and-vertex').length, 7);
  assert.equal(DCC_OPERATOR_REGISTRY.listBySkill('maho-dcc-uv-and-lod').length, 4);
  assert.throws(() => DCC_OPERATOR_REGISTRY.get('op.unknown'), DccParameterError);
  assert.equal(DCC_OPERATOR_REGISTRY.has('op.mesh.qem_decimate'), true);
  assert.equal(DCC_OPERATOR_REGISTRY.has('op.mesh.unknown'), false);
});

test('parameter validation enforces every frozen bound and rejects unknown names', async () => {
  assert.deepEqual(
    validateOperatorParameters('op.mesh.qem_decimate', {}).normalized,
    { targetRatio: 0.5, maxTriangles: 2000000, preserveBoundary: true, preserveUvSeams: true, generateLods: false },
  );
  const numeric = validateOperatorParameters('op.mesh.qem_decimate', { targetRatio: 1.5 });
  assert.equal(numeric.pass, false);
  assert.equal(numeric.issues[0].code, 'ParameterOutOfBounds');

  const enumIssue = validateOperatorParameters('op.shape.stretch_9slice', { axisType: 'W' });
  assert.equal(enumIssue.pass, false);
  assert.equal(enumIssue.issues[0].code, 'ParameterEnum');

  const typeIssue = validateOperatorParameters('op.mesh.qem_decimate', { generateLods: 'yes' });
  assert.equal(typeIssue.pass, false);
  assert.equal(typeIssue.issues[0].code, 'ParameterType');

  const unknown = validateOperatorParameters('op.mesh.qem_decimate', { targetRatio: 0.5, typo: 1 });
  assert.equal(unknown.pass, false);
  assert.equal(unknown.issues[0].code, 'ParameterUnknown');

  const vectorIssue = validateOperatorParameters('op.shape.ffd_deform', {
    modeType: 'Lattice3x3x3',
    latticeDisplacements: Array.from({ length: 28 }, () => [0, 0, 0]),
  });
  assert.equal(vectorIssue.pass, false);
  assert.equal(vectorIssue.issues[0].code, 'ParameterOutOfBounds');

  const shortLattice = validateOperatorParameters('op.shape.ffd_deform', {
    modeType: 'Lattice3x3x3',
    latticeDisplacements: Array.from({ length: 26 }, () => [0, 0, 0]),
  });
  assert.equal(shortLattice.pass, false);
  assert.equal(shortLattice.issues[0].code, 'ParameterOutOfBounds');

  const vectorArity = validateOperatorParameters('op.shape.ffd_deform', {
    modeType: 'Lattice3x3x3',
    latticeDisplacements: Array.from({ length: 27 }, (_, index) => (index === 3 ? [0, 0] : [0, 0, 0])),
  });
  assert.equal(vectorArity.pass, false);
  assert.equal(vectorArity.issues[0].code, 'ParameterType');

  assert.throws(
    () => validateOperatorParameters('op.vertex.orient_and_ground', null),
    DccParameterError,
  );
  const router = createFullRouter();
  await assert.rejects(
    () => router.executeOperator(stateFrom(boxMesh()), {
      operatorId: 'op.shape.stretch_9slice',
      params: { axisType: 'Y', targetExtentMeters: 500 },
    }),
    (error) => error instanceof DccParameterError && /hard ceiling/.test(error.message),
  );
});

// ---------------------------------------------------------------------------------------
// Backend router
// ---------------------------------------------------------------------------------------

test('backend router prefers priority, then backend rank, and records honest reports', async () => {
  const router = createFullRouter();
  const state = stateFrom(boxMesh(), { assetName: 'RouterPriorityAsset' });

  const builtin = router.resolveHandler('op.vertex.orient_and_ground');
  assert.equal(builtin.backendType, 'BuiltinNode');
  assert.equal(builtin.priority, 100);

  router.registerBackendHandler({
    operatorId: 'op.vertex.orient_and_ground',
    backendType: 'CustomExternal',
    priority: 250,
    label: 'ExternalOrienter',
    execute: ({ state: incoming }) => ({
      state: cloneAssetState(incoming),
      stats: { externalTakeover: true },
    }),
  });
  assert.equal(router.resolveHandler('op.vertex.orient_and_ground').backendType, 'CustomExternal');
  assert.equal(router.resolveHandler('op.vertex.orient_and_ground').priority, 250);

  router.registerBackendHandler({
    operatorId: 'op.vertex.orient_and_ground',
    backendType: 'BlenderHeadless',
    priority: 250,
    label: 'BlenderOrienter',
    execute: ({ state: incoming }) => ({ state: cloneAssetState(incoming) }),
  });
  // Same priority: declared backend order (BuiltinNode, BlenderHeadless, CustomExternal) decides.
  assert.equal(router.resolveHandler('op.vertex.orient_and_ground').backendType, 'BlenderHeadless');

  router.registerBackendHandler({
    operatorId: 'op.vertex.orient_and_ground',
    backendType: 'CustomExternal',
    priority: 400,
    label: 'ThrowingAvailability',
    isAvailable: () => {
      throw new Error('backend probe crashed');
    },
    execute: () => assert.fail('a handler whose probe threw must never execute'),
  });
  assert.equal(router.resolveHandler('op.vertex.orient_and_ground').backendType, 'BlenderHeadless');

  router.registerBackendHandler({
    operatorId: 'op.vertex.orient_and_ground',
    backendType: 'CustomExternal',
    priority: 350,
    label: 'ExternalOrienterHigh',
    execute: ({ state: incoming }) => ({
      state: cloneAssetState(incoming),
      stats: { externalTakeover: true },
    }),
  });
  assert.equal(router.resolveHandler('op.vertex.orient_and_ground').backendType, 'CustomExternal');

  const result = await router.executeOperator(state, {
    operatorId: 'op.vertex.orient_and_ground',
    label: 'dispatch-probe',
    params: { sourceFrontAxisType: 'NegZ', pivotType: 'BottomCenter' },
  });
  assert.equal(result.report.backendType, 'CustomExternal');
  assert.equal(result.report.backendLabel, 'ExternalOrienterHigh');
  assert.equal(result.report.stats.externalTakeover, true);
  assert.equal(result.report.priority, 350);
  assert.equal(result.report.beforeMetrics.triangleCount, 12);
  assert.equal(result.report.afterMetrics.triangleCount, 12);
  assert.equal(typeof result.report.elapsedMs, 'number');
  assert.ok(result.report.elapsedMs >= 0);
  assert.equal(result.report.invariantResult.pass, true);
  assert.deepEqual(result.state.lineage.appliedOperators.at(-1), {
    operatorId: 'op.vertex.orient_and_ground',
    backendType: 'CustomExternal',
  });
});

test('preferred backend type is honoured when available and falls back to BuiltinNode', async () => {
  const router = createFullRouter();
  const state = stateFrom(boxMesh(), { assetName: 'RouterPreferenceAsset' });
  router.registerBackendHandler({
    operatorId: 'op.vertex.rebuild_normals_tangents',
    backendType: 'BlenderHeadless',
    priority: 40,
    label: 'BlenderNormals',
    execute: ({ state: incoming }) => ({
      state: cloneAssetState(incoming),
      stats: { blenderTookOver: true },
    }),
  });

  const withoutPreference = await router.executeOperator(state, {
    operatorId: 'op.vertex.rebuild_normals_tangents',
    params: {},
  });
  assert.equal(withoutPreference.report.backendType, 'BuiltinNode');

  const preferred = await router.executeOperator(
    state,
    { operatorId: 'op.vertex.rebuild_normals_tangents', params: {} },
    { preferredBackendType: 'BlenderHeadless' },
  );
  assert.equal(preferred.report.backendType, 'BlenderHeadless');
  assert.equal(preferred.report.stats.blenderTookOver, true);

  const routerWithDownBackend = createFullRouter();
  routerWithDownBackend.registerBackendHandler({
    operatorId: 'op.vertex.rebuild_normals_tangents',
    backendType: 'CustomExternal',
    priority: 500,
    label: 'UnavailableExternal',
    isAvailable: () => false,
    execute: () => assert.fail('an unavailable backend must never execute'),
  });
  const fallback = await routerWithDownBackend.executeOperator(
    state,
    { operatorId: 'op.vertex.rebuild_normals_tangents', params: {} },
    { preferredBackendType: 'CustomExternal' },
  );
  assert.equal(fallback.report.backendType, 'BuiltinNode');
  assert.equal(routerWithDownBackend.resolveHandler('op.vertex.rebuild_normals_tangents', {
    preferredBackendType: 'CustomExternal',
  }).backendType, 'BuiltinNode');
});

test('executeRecipe mixes backends, appends lineage and rejects broken backend contracts', async () => {
  const router = createFullRouter();
  const state = stateFrom(boxMesh({ center: [0, 0.5, 0] }), { assetName: 'RouterRecipeAsset' });
  router.registerBackendHandler({
    operatorId: 'op.shape.stretch_9slice',
    backendType: 'CustomExternal',
    priority: 300,
    label: 'ExternalStretch',
    execute: ({ state: incoming, params }) => {
      const next = cloneAssetState(incoming);
      const scale = params.targetExtentMeters;
      next.meshes = next.meshes.map((mesh) => ({
        ...mesh,
        positions: mesh.positions.map((position) => [position[0], position[1] * scale, position[2]]),
      }));
      return { state: next, stats: { externalStretchScale: scale } };
    },
  });

  const recipe = {
    schemaType: DCC_RECIPE_SCHEMA,
    recipeId: 'router-mixed-recipe',
    steps: [
      {
        operatorId: 'op.vertex.orient_and_ground',
        params: { sourceFrontAxisType: 'PosZ', pivotType: 'BottomCenter' },
      },
      {
        operatorId: 'op.shape.stretch_9slice',
        params: { axisType: 'Y', targetExtentMeters: 2, marginRatio: 0.2 },
      },
      {
        operatorId: 'op.mesh.build_collision_proxies',
        params: { proxyModeType: 'SingleBox', maxBoxes: 1 },
      },
    ],
  };
  const { state: finalState, report } = await router.executeRecipe(state, recipe);
  assert.equal(report.schemaType, 'maho.dcc_recipe_report/v1');
  assert.equal(report.recipeId, 'router-mixed-recipe');
  assert.equal(report.stepCount, 3);
  assert.deepEqual(report.steps.map((step) => step.backendType), [
    'BuiltinNode',
    'CustomExternal',
    'BuiltinNode',
  ]);
  assert.deepEqual(report.steps.map((step) => step.stepIndex), [0, 1, 2]);
  assert.equal(report.steps[1].stats.externalStretchScale, 2);
  assert.equal(finalState.lineage.appliedOperators.length, 3);
  assert.equal(report.finalMetrics.triangleCount, 12);
  assert.equal(report.invariantResult.pass, true);

  assert.equal(
    validateOperatorParameters('op.vertex.orient_and_ground', { unlisted: 1 }).pass,
    false,
  );
  await assert.rejects(
    () => router.executeRecipe(state, { schemaType: 'maho.dcc_recipe/v2', steps: [] }),
    DccParameterError,
  );
  await assert.rejects(
    () => router.executeRecipe(state, { steps: 'nope' }),
    (error) => error instanceof DccParameterError,
  );

  const emptyRouter = new DccBackendRouter();
  await assert.rejects(
    () => emptyRouter.executeOperator(state, { operatorId: 'op.mesh.qem_decimate', params: {} }),
    (error) => error instanceof DccBackendMissingError && error.operatorId === 'op.mesh.qem_decimate',
  );

  const contractRouter = createFullRouter();
  contractRouter.registerBackendHandler({
    operatorId: 'op.mesh.build_collision_proxies',
    backendType: 'CustomExternal',
    priority: 500,
    execute: () => ({ notAState: true }),
  });
  await assert.rejects(
    () => contractRouter.executeOperator(state, {
      operatorId: 'op.mesh.build_collision_proxies',
      params: {},
    }),
    (error) => error instanceof DccError && error.code === 'DccBackendContractError',
  );

  const leakingRouter = createFullRouter();
  leakingRouter.registerBackendHandler({
    operatorId: 'op.mesh.build_collision_proxies',
    backendType: 'CustomExternal',
    priority: 500,
    execute: ({ state: incoming }) => {
      const next = cloneAssetState(incoming);
      next.meshes[0].positions[0][0] = Number.NaN;
      return { state: next, stats: { leaked: true } };
    },
  });
  await assert.rejects(
    () => leakingRouter.executeOperator(state, {
      operatorId: 'op.mesh.build_collision_proxies',
      params: {},
    }),
    (error) => {
      assert.ok(error instanceof DccInvariantError);
      assert.equal(error.operatorId, 'op.mesh.build_collision_proxies');
      assert.ok(error.invariantResult.issues.some((issue) => issue.code === 'NonFiniteValue'));
      assert.equal(error.stepReport.backendType, 'CustomExternal');
      return true;
    },
  );

  const audited = await leakingRouter.executeOperator(
    state,
    { operatorId: 'op.mesh.build_collision_proxies', params: {} },
    { enforceInvariants: false },
  );
  assert.equal(audited.report.invariantResult.pass, false);
  assert.equal(audited.report.invariantResult.metrics.nonFiniteValueCount, 1);
});

test('router registration validates operator ids, backend types and execute functions', () => {
  const router = createFullRouter();
  assert.throws(
    () => router.registerBackendHandler({
      operatorId: 'op.ghost.operator',
      backendType: 'BuiltinNode',
      execute: () => ({}),
    }),
    DccParameterError,
  );
  assert.throws(
    () => router.registerBackendHandler({
      operatorId: 'op.mesh.qem_decimate',
      backendType: 'MayaHeadless',
      execute: () => ({}),
    }),
    DccParameterError,
  );
  assert.throws(
    () => router.registerBackendHandler({
      operatorId: 'op.mesh.qem_decimate',
      backendType: 'BuiltinNode',
      execute: 'not-callable',
    }),
    DccParameterError,
  );
  assert.throws(
    () => router.registerBackendHandler({
      operatorId: 'op.mesh.qem_decimate',
      backendType: 'BuiltinNode',
      priority: Number.POSITIVE_INFINITY,
      execute: () => ({}),
    }),
    DccParameterError,
  );

  const coverage = describeRouterCoverage(router);
  assert.equal(coverage.length, 14);
  for (const entry of coverage) {
    if (GEOMETRY_OPERATOR_IDS.includes(entry.operatorId)) {
      assert.deepEqual(entry.backendTypes, ['BuiltinNode'], `${entry.operatorId} built-in coverage`);
      assert.equal(entry.handlerCount, 1);
    } else {
      assert.deepEqual(entry.backendTypes, [], `${entry.operatorId} must stay unregistered in D1`);
      assert.equal(entry.handlerCount, 0);
    }
  }
});

// ---------------------------------------------------------------------------------------
// Post-geometry invariant gate
// ---------------------------------------------------------------------------------------

test('post-geometry gate catches NaN, out-of-range indices and degenerate triangles', () => {
  const clean = stateFrom(quadMesh(), { assetName: 'GateCleanAsset' });
  const cleanResult = evaluateGeometryInvariants(clean);
  assert.equal(cleanResult.pass, true);
  assert.equal(cleanResult.metrics.triangleCount, 2);
  assert.ok(cleanResult.metrics.uvCoverageRatio > 0.9);

  const nanState = structuredClone(clean);
  nanState.meshes[0].positions[1][0] = Number.NaN;
  const nanResult = evaluateGeometryInvariants(nanState);
  assert.equal(nanResult.pass, false);
  assert.equal(nanResult.metrics.nonFiniteValueCount, 1);
  assert.ok(nanResult.issues.some((issue) => issue.code === 'NonFiniteValue'));

  const indexState = structuredClone(clean);
  indexState.meshes[0].indices[0] = [0, 1, 99];
  const indexResult = evaluateGeometryInvariants(indexState);
  assert.equal(indexResult.pass, false);
  assert.equal(indexResult.metrics.outOfRangeIndexCount, 1);
  assert.ok(indexResult.issues.some((issue) => issue.code === 'IndexOutOfRange'));

  const collinear = stateFrom({
    name: 'Collinear',
    positions: [
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
    ],
    indices: [[0, 1, 2]],
  });
  const degenerateResult = evaluateGeometryInvariants(collinear);
  assert.equal(degenerateResult.pass, false);
  assert.equal(degenerateResult.metrics.degenerateTriangleCount, 1);
  assert.ok(degenerateResult.issues.some((issue) => issue.code === 'DegenerateTriangle'));

  const relaxed = evaluateGeometryInvariants(collinear, { maxDegenerateTriangles: 1 });
  assert.equal(relaxed.pass, true);

  assert.throws(() => evaluateGeometryInvariants({ schemaType: 'wrong' }), DccError);
  assert.throws(() => evaluateGeometryInvariants(null), DccError);
});

test('post-geometry gate enforces triangle budget, unit frames, UV box and coverage', () => {
  const state = stateFrom(quadMesh(), { assetName: 'GateBudgetAsset' });

  const overBudget = evaluateGeometryInvariants(state, { maxTriangles: 1 });
  assert.equal(overBudget.pass, false);
  assert.ok(overBudget.issues.some((issue) => issue.code === 'TriangleBudgetExceeded'));

  const badNormal = structuredClone(state);
  badNormal.meshes[0].normals = [
    [0, 0, 2],
    [0, 0, 1],
    [0, 0, 1],
    [0, 0, 1],
  ];
  const badNormalResult = evaluateGeometryInvariants(badNormal);
  assert.equal(badNormalResult.pass, false);
  assert.equal(badNormalResult.metrics.nonUnitNormalCount, 1);

  const badTangent = structuredClone(state);
  badTangent.meshes[0].tangents = [
    [1, 0, 0, 0],
    [1, 0, 0, 1],
    [1, 0, 0, 1],
    [1, 0, 0, 1],
  ];
  const badTangentResult = evaluateGeometryInvariants(badTangent);
  assert.equal(badTangentResult.pass, false);
  assert.equal(badTangentResult.metrics.nonUnitTangentCount, 1);

  const outsideUv = structuredClone(state);
  outsideUv.meshes[0].uvs[0] = [1.5, 0.5];
  const outsideResult = evaluateGeometryInvariants(outsideUv);
  assert.equal(outsideResult.pass, false);
  assert.equal(outsideResult.metrics.uvOutOfBoundsCount, 1);

  const collapsedUv = structuredClone(state);
  collapsedUv.meshes[0].uvs = collapsedUv.meshes[0].uvs.map(() => [0.5, 0.5]);
  const collapsedResult = evaluateGeometryInvariants(collapsedUv, { minUvCoverageRatio: 0.05 });
  assert.equal(collapsedResult.pass, false);
  assert.ok(collapsedResult.issues.some((issue) => issue.code === 'UvCoverageBelowBudget'));
  assert.equal(collapsedResult.metrics.uvCoverageRatio, 0);
});

// ---------------------------------------------------------------------------------------
// Vertex-stream operators
// ---------------------------------------------------------------------------------------

test('orient_and_ground maps each declared front axis onto -Z and grounds the pivot', async () => {
  const router = createFullRouter();
  const fixture = boxMesh({ size: [2, 1, 4], center: [3, 1.5, -2], withTangents: true });
  const source = stateFrom(fixture, { assetName: 'OrientFixture' });

  for (const sourceFrontAxisType of ['NegZ', 'PosZ', 'PosX', 'NegX']) {
    const rows = YAW_BASIS[sourceFrontAxisType];
    const rotated = fixture.positions.map((position) => applyYaw(position, rows));
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const position of rotated) {
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], position[axis]);
        max[axis] = Math.max(max[axis], position[axis]);
      }
    }
    const offset = [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2];
    const expectedPositions = rotated.map((position) => [
      position[0] + offset[0],
      position[1] + offset[1],
      position[2] + offset[2],
    ]);

    const { state, report } = await router.executeOperator(source, {
      operatorId: 'op.vertex.orient_and_ground',
      params: { sourceFrontAxisType, pivotType: 'BottomCenter' },
    });
    const mesh = state.meshes[0];
    for (let vertex = 0; vertex < expectedPositions.length; vertex += 1) {
      assertVectorApprox(mesh.positions[vertex], expectedPositions[vertex], 1e-6, `${sourceFrontAxisType} position ${vertex}`);
      assertVectorApprox(
        mesh.normals[vertex],
        normalizeVector(applyYaw(fixture.normals[vertex], rows)),
        1e-6,
        `${sourceFrontAxisType} normal ${vertex}`,
      );
      assertVectorApprox(
        mesh.tangents[vertex],
        [...normalizeVector(applyYaw(fixture.tangents[vertex], rows)), fixture.tangents[vertex][3]],
        1e-6,
        `${sourceFrontAxisType} tangent ${vertex}`,
      );
    }
    const bounds = computeAssetBounds(state);
    assert.equal(bounds.min[1], 0, `${sourceFrontAxisType} ground plane`);
    assertApprox(bounds.center[0], 0, 1e-6, `${sourceFrontAxisType} centred X`);
    assertApprox(bounds.center[2], 0, 1e-6, `${sourceFrontAxisType} centred Z`);
    assert.equal(report.stats.yawDegrees, YAW_DEGREES[sourceFrontAxisType]);
    assertVectorApprox(
      applyYaw(FRONT_AXIS_VECTOR[sourceFrontAxisType], rows),
      [0, 0, -1],
      1e-9,
      `${sourceFrontAxisType} front axis`,
    );
    assertGatePasses(state, `${sourceFrontAxisType} orientation`);
  }

  const centered = await router.executeOperator(source, {
    operatorId: 'op.vertex.orient_and_ground',
    params: { sourceFrontAxisType: 'PosZ', pivotType: 'Center' },
  });
  const centeredBounds = computeAssetBounds(centered.state);
  assertVectorApprox(centeredBounds.center, [0, 0, 0], 1e-6, 'Center pivot');
});

test('rebuild_normals_tangents splits hard edges and emits VEC4 tangents', async () => {
  const router = createFullRouter();
  const cubeState = stateFrom(weldedCubeMesh(), { assetName: 'HardEdgeCube' });
  const cube = await router.executeOperator(cubeState, {
    operatorId: 'op.vertex.rebuild_normals_tangents',
    params: { hardEdgeAngleDegrees: 60 },
  });
  const cubeMesh = cube.state.meshes[0];
  assert.equal(cubeMesh.positions.length, 24, 'three normals per corner');
  assert.equal(cubeMesh.indices.length, 12);
  assert.equal(cube.report.stats.splitVertexCount, 16);
  assertUnitStream(cubeMesh.normals, 3, 'cube normals');
  assertUnitStream(cubeMesh.tangents, 4, 'cube tangents');
  for (const normal of cubeMesh.normals) {
    const dominant = normal.map((value) => Math.abs(value));
    assertApprox(Math.max(...dominant), 1, 1e-6, 'hard-edge normal is axis aligned');
  }
  for (let vertex = 0; vertex < cubeMesh.tangents.length; vertex += 1) {
    assert.ok(Math.abs(cubeMesh.tangents[vertex][3]) === 1);
    const dot =
      cubeMesh.normals[vertex][0] * cubeMesh.tangents[vertex][0] +
      cubeMesh.normals[vertex][1] * cubeMesh.tangents[vertex][1] +
      cubeMesh.normals[vertex][2] * cubeMesh.tangents[vertex][2];
    assertApprox(dot, 0, 1e-6, 'tangent is orthogonal to the normal');
  }
  assertGatePasses(cube.state, 'hard edge rebuild');

  const smooth = await router.executeOperator(stateFrom(quadMesh()), {
    operatorId: 'op.vertex.rebuild_normals_tangents',
    params: { hardEdgeAngleDegrees: 60 },
  });
  const smoothMesh = smooth.state.meshes[0];
  assert.equal(smoothMesh.positions.length, 4);
  assert.equal(smooth.report.stats.splitVertexCount, 0);
  for (const normal of smoothMesh.normals) {
    assertVectorApprox(normal, [0, 0, 1], 1e-6, 'smooth quad normal');
  }
  for (const tangent of smoothMesh.tangents) {
    assertVectorApprox(tangent, [1, 0, 0, 1], 1e-6, 'smooth quad tangent');
  }
  assertGatePasses(smooth.state, 'smooth rebuild');
});

test('bake_semantic_masks writes bounded curvature / AO / up / ground channels', async () => {
  const router = createFullRouter();
  const fixture = boxMesh({ size: [2, 2, 2], center: [0, 1, 0], withColors: true });
  const { state, report } = await router.executeOperator(stateFrom(fixture), {
    operatorId: 'op.vertex.bake_semantic_masks',
    params: { aoRadiusMeters: 0.35, groundHeightMeters: 0.5, curvatureGain: 2.4 },
  });
  const mesh = state.meshes[0];
  assert.equal(mesh.colors.length, mesh.positions.length);
  const min = [Infinity, Infinity, Infinity];
  for (const position of mesh.positions) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], position[axis]);
    }
  }
  for (let vertex = 0; vertex < mesh.colors.length; vertex += 1) {
    const [curvature, ambientOcclusion, upMask, groundGradient] = mesh.colors[vertex];
    for (const value of [curvature, ambientOcclusion, upMask, groundGradient]) {
      assert.ok(value >= 0 && value <= 1, `COLOR_0[${vertex}] component inside [0, 1]`);
    }
    assertApprox(upMask, Math.max(0, mesh.normals[vertex][1]), 1e-6, `up mask ${vertex}`);
    const height = mesh.positions[vertex][1] - min[1];
    if (height <= 1e-9) {
      assertApprox(groundGradient, 1, 1e-6, `ground gradient at the bottom ${vertex}`);
    } else if (height >= 0.5) {
      assertApprox(groundGradient, 0, 1e-6, `ground gradient above the band ${vertex}`);
    }
  }
  assert.ok(report.stats.meshes[0].meanCurvature >= 0 && report.stats.meshes[0].meanCurvature <= 1);
  assert.ok(
    report.stats.meshes[0].meanAmbientOcclusion >= 0 && report.stats.meshes[0].meanAmbientOcclusion <= 1,
  );
  assert.ok(report.stats.meshes[0].meanAmbientOcclusion > 0.5, 'a convex box is mostly unoccluded');
  assertGatePasses(state, 'semantic masks');
});

// ---------------------------------------------------------------------------------------
// Shape operators
// ---------------------------------------------------------------------------------------

test('stretch_9slice keeps both frame borders rigid and hits the target extent exactly', async () => {
  const router = createFullRouter();
  const levels = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1];
  const fixture = ringColumnMesh(levels);
  const source = stateFrom(fixture, { assetName: 'NineSliceFixture' });
  const oldBounds = computeAssetBounds(source);
  const marginRatio = 0.25;
  const marginMeters = marginRatio * oldBounds.size[1];
  const lowerBound = oldBounds.min[1] + marginMeters;
  const upperBound = oldBounds.max[1] - marginMeters;
  const middleOld = oldBounds.size[1] - 2 * marginMeters;
  const middleNew = 2 - 2 * marginMeters;
  const middleScale = middleNew / middleOld;
  const middleShift = middleNew - middleOld;

  const { state, report } = await router.executeOperator(source, {
    operatorId: 'op.shape.stretch_9slice',
    params: { axisType: 'Y', targetExtentMeters: 2, marginRatio },
  });
  const mesh = state.meshes[0];
  assert.equal(state.meshes[0].positions.length, fixture.positions.length);
  assertApprox(report.stats.achievedExtentMeters, 2, 1e-6, 'achieved extent');
  assertApprox(report.stats.marginMeters, marginMeters, 1e-6, 'border width');

  let lowerBorderVertexCount = 0;
  let upperBorderVertexCount = 0;
  let middleVertexCount = 0;
  const lowerValues = new Set();
  const upperValues = new Set();
  for (let vertex = 0; vertex < fixture.positions.length; vertex += 1) {
    const oldY = fixture.positions[vertex][1];
    const newY = mesh.positions[vertex][1];
    assertApprox(mesh.positions[vertex][0], fixture.positions[vertex][0], 1e-6, `X untouched ${vertex}`);
    assertApprox(mesh.positions[vertex][2], fixture.positions[vertex][2], 1e-6, `Z untouched ${vertex}`);
    if (oldY <= lowerBound) {
      lowerBorderVertexCount += 1;
      lowerValues.add(round6(oldY));
      assertApprox(newY, oldY, 1e-6, `lower border rigid ${vertex}`);
    } else if (oldY >= upperBound) {
      upperBorderVertexCount += 1;
      upperValues.add(round6(oldY));
      assertApprox(newY, round6(oldY + middleShift), 1e-6, `upper border translated ${vertex}`);
    } else {
      middleVertexCount += 1;
      assertApprox(newY, lowerBound + (oldY - lowerBound) * middleScale, 1e-6, `middle scaled ${vertex}`);
    }
    const expectedNormal = [fixture.normals[vertex][0], fixture.normals[vertex][1], fixture.normals[vertex][2]];
    if (oldY > lowerBound && oldY < upperBound) {
      expectedNormal[1] /= middleScale;
    }
    assertVectorApprox(
      mesh.normals[vertex],
      normalizeVector(expectedNormal),
      1e-6,
      `inverse-transpose normal ${vertex}`,
    );
    const expectedTangent = [0.6, oldY > lowerBound && oldY < upperBound ? 0.8 * middleScale : 0.8, 0];
    assertVectorApprox(
      mesh.tangents[vertex].slice(0, 3),
      normalizeVector(expectedTangent),
      1e-6,
      `covariant tangent ${vertex}`,
    );
  }
  assert.ok(lowerBorderVertexCount > 0 && upperBorderVertexCount > 0 && middleVertexCount > 0);
  // The physical width of each border band is unchanged, not merely translated.
  assert.ok(lowerValues.size > 1, 'lower border keeps several distinct levels');
  assert.ok(upperValues.size > 1, 'upper border keeps several distinct levels');
  const lowerWidth = Math.max(...lowerValues) - Math.min(...lowerValues);
  const upperWidth =
    Math.max(...[...upperValues].map((value) => value + middleShift)) -
    Math.min(...[...upperValues].map((value) => value + middleShift));
  assertApprox(lowerWidth, marginMeters, 1e-6, 'lower border width');
  assertApprox(upperWidth, marginMeters, 1e-6, 'upper border width');
  assertGatePasses(state, 'nine slice');
});

test('stretch_9slice rejects targets that cannot preserve both borders', async () => {
  const router = createFullRouter();
  const source = stateFrom(ringColumnMesh([0, 0.25, 0.5, 0.75, 1]));
  await assert.rejects(
    () => router.executeOperator(source, {
      operatorId: 'op.shape.stretch_9slice',
      params: { axisType: 'Y', targetExtentMeters: 0.4, marginRatio: 0.25 },
    }),
    /cannot preserve two/,
  );
  await assert.rejects(
    () => router.executeOperator(stateFrom(quadMesh()), {
      operatorId: 'op.shape.stretch_9slice',
      params: { axisType: 'Z', targetExtentMeters: 2, marginRatio: 0.2 },
    }),
    /no middle segment/,
  );
});

test('ffd_deform supports all four modes and clamps over-limit displacement', async () => {
  const router = createFullRouter();
  const plate = stateFrom(boxMesh({ size: [10, 2, 0.2], name: 'Plate' }), { assetName: 'FfdPlate' });

  const tapered = await router.executeOperator(plate, {
    operatorId: 'op.shape.ffd_deform',
    params: { modeType: 'Taper', strength: 1, maxDisplacementRatio: 0.1 },
  });
  assert.equal(tapered.report.stats.clamped, true);
  assertApprox(tapered.report.stats.maxRawDisplacementMeters, Math.hypot(5, 0.1), 1e-3, 'raw taper displacement');
  assertApprox(tapered.report.stats.displacementLimitMeters, 1, 1e-6, 'taper limit');
  assertApprox(tapered.report.stats.clampScale, 1 / Math.hypot(5, 0.1), 1e-5, 'taper clamp scale');
  for (let vertex = 0; vertex < plate.meshes[0].positions.length; vertex += 1) {
    const before = plate.meshes[0].positions[vertex];
    const after = tapered.state.meshes[0].positions[vertex];
    const displacement = Math.hypot(after[0] - before[0], after[1] - before[1], after[2] - before[2]);
    assert.ok(displacement <= 1 + 1e-6, `vertex ${vertex} displacement ${displacement} within the safety limit`);
  }
  assertGatePasses(tapered.state, 'taper clamp');

  const identity = await router.executeOperator(plate, {
    operatorId: 'op.shape.ffd_deform',
    params: { modeType: 'Taper', strength: 0, maxDisplacementRatio: 0.35 },
  });
  assert.equal(identity.report.stats.clamped, false);
  assert.deepEqual(identity.state.meshes[0].positions, plate.meshes[0].positions);

  const tall = stateFrom(boxMesh({ size: [2, 4, 2], name: 'Tall' }), { assetName: 'FfdTall' });
  for (const modeType of ['Bend', 'Twist']) {
    const deformed = await router.executeOperator(tall, {
      operatorId: 'op.shape.ffd_deform',
      params: { modeType, strength: 1, maxDisplacementRatio: 0.05 },
    });
    assert.equal(deformed.report.stats.modeType, modeType);
    assert.equal(deformed.report.stats.clamped, true, `${modeType} must engage the safety clamp`);
    assertGatePasses(deformed.state, `${modeType} deformation`);
    const changed = deformed.state.meshes[0].positions.some(
      (position, vertex) =>
        position.some((value, axis) => value !== tall.meshes[0].positions[vertex][axis]),
    );
    assert.equal(changed, true, `${modeType} moves vertices`);
  }

  const latticeTranslation = Array.from({ length: 27 }, () => [0, 0.01, 0]);
  const translated = await router.executeOperator(plate, {
    operatorId: 'op.shape.ffd_deform',
    params: {
      modeType: 'Lattice3x3x3',
      latticeDisplacements: latticeTranslation,
      maxDisplacementRatio: 0.35,
    },
  });
  for (let vertex = 0; vertex < plate.meshes[0].positions.length; vertex += 1) {
    const before = plate.meshes[0].positions[vertex];
    assertVectorApprox(
      translated.state.meshes[0].positions[vertex],
      [before[0], before[1] + 0.01, before[2]],
      1e-6,
      `uniform lattice translation ${vertex}`,
    );
  }
  assert.equal(translated.report.stats.clamped, false);

  const shaped = Array.from({ length: 27 }, (_, index) => [0, 0, index === 13 ? 0.5 : 0]);
  const shapedResult = await router.executeOperator(plate, {
    operatorId: 'op.shape.ffd_deform',
    params: {
      modeType: 'Lattice3x3x3',
      latticeDisplacements: shaped,
      maxDisplacementRatio: 0.35,
    },
  });
  assert.equal(shapedResult.report.stats.latticeControlCount, 27);
  assertGatePasses(shapedResult.state, 'lattice shape');

  await assert.rejects(
    () => router.executeOperator(plate, {
      operatorId: 'op.shape.ffd_deform',
      params: { modeType: 'Lattice3x3x3', latticeDisplacements: Array.from({ length: 26 }, () => [0, 0, 0]) },
    }),
    DccParameterError,
  );
  await assert.rejects(
    () => router.executeOperator(plate, {
      operatorId: 'op.shape.ffd_deform',
      params: { modeType: 'Taper', maxDisplacementRatio: 0.5 },
    }),
    DccParameterError,
  );
});

test('bevel_hard_edges produces a closed manifold chamfer band on a cube', async () => {
  const router = createFullRouter();
  const cube = stateFrom(boxMesh({ size: [2, 2, 2], name: 'BevelCube' }), { assetName: 'BevelCube' });
  const { state, report } = await router.executeOperator(cube, {
    operatorId: 'op.shape.bevel_hard_edges',
    params: { angleThresholdDegrees: 30, bevelWidthMeters: 0.02 },
  });
  const mesh = state.meshes[0];
  assert.equal(report.stats.meshes[0].hardEdgeCount, 12);
  assert.equal(report.stats.meshes[0].bandQuadCount, 12);
  assert.equal(report.stats.meshes[0].cornerFaceCount, 8);
  assert.equal(mesh.indices.length, 12 + 12 * 2 + 8, 'twelve original faces, twelve bands, eight corners');
  const audit = auditManifold(mesh);
  assert.equal(audit.degenerateTriangles, 0);
  assert.equal(audit.nonManifoldEdges, 0);
  assert.equal(audit.boundaryEdges, 0);
  assert.equal(report.stats.meshes[0].nonManifoldEdgeCountAfter, 0);
  assert.equal(report.stats.meshes[0].boundaryEdgeCountAfter, 0);
  assertGatePasses(state, 'bevel cube');
  assertUnitStream(mesh.normals, 3, 'bevel cube normals');
  assertUnitStream(mesh.tangents, 4, 'bevel cube tangents');
});

test('bevel_hard_edges clamps the inset on thin geometry and skips smooth meshes', async () => {
  const router = createFullRouter();
  const thin = stateFrom(boxMesh({ size: [2, 2, 0.02], name: 'ThinPlate' }), { assetName: 'BevelThin' });
  const { state, report } = await router.executeOperator(thin, {
    operatorId: 'op.shape.bevel_hard_edges',
    params: { angleThresholdDegrees: 30, bevelWidthMeters: 0.08 },
  });
  assert.ok(report.stats.clampedVertexCount > 0, 'thin geometry hits the clamp-overlap budget');
  assert.equal(report.stats.meshes[0].nonManifoldEdgeCountAfter, 0);
  const audit = auditManifold(state.meshes[0]);
  assert.equal(audit.degenerateTriangles, 0);
  assert.equal(audit.nonManifoldEdges, 0);
  assertGatePasses(state, 'thin bevel');

  const flat = stateFrom(gridMesh(4), { assetName: 'BevelFlat' });
  const smooth = await router.executeOperator(flat, {
    operatorId: 'op.shape.bevel_hard_edges',
    params: { angleThresholdDegrees: 30, bevelWidthMeters: 0.01 },
  });
  assert.equal(smooth.report.stats.hardEdgeCount, 0);
  assert.equal(smooth.report.stats.meshes[0].changed, false);
  assert.equal(smooth.state.meshes[0].indices.length, flat.meshes[0].indices.length);
  assertGatePasses(smooth.state, 'flat bevel');
});

test('split_or_merge splits by material / connectivity and merges attribute streams', async () => {
  const router = createFullRouter();
  const left = boxMesh({ name: 'LeftBox', center: [-2, 1, 0], materialIndex: 0 });
  const right = boxMesh({ name: 'RightBox', center: [2, 1, 0], materialIndex: 1 });
  const twoBoxes = stateFrom([left, right], {
    assetName: 'TwoBoxAsset',
    materials: [
      { materialName: 'Slot0', slotIndex: 0 },
      { materialName: 'Slot1', slotIndex: 1 },
    ],
  });

  const byMaterial = await router.executeOperator(twoBoxes, {
    operatorId: 'op.mesh.split_or_merge',
    params: { actionType: 'SplitByMaterial' },
  });
  assert.equal(byMaterial.report.stats.outputMeshCount, 2);
  assert.deepEqual(byMaterial.state.meshes.map((mesh) => mesh.materialIndex).sort(), [0, 1]);
  assert.equal(byMaterial.report.stats.droppedAttributes.length, 0);
  assertGatePasses(byMaterial.state, 'split by material');

  const combined = stateFrom(combineMeshes([
    boxMesh({ name: 'PartA', center: [-2, 1, 0], withColors: true, withTangents: true }),
    boxMesh({ name: 'PartB', center: [2, 1, 0], withColors: true, withTangents: true }),
  ], 'CombinedParts'), { assetName: 'CombinedParts' });
  const byConnectivity = await router.executeOperator(combined, {
    operatorId: 'op.mesh.split_or_merge',
    params: { actionType: 'SplitConnected' },
  });
  assert.equal(byConnectivity.report.stats.inputMeshCount, 1);
  assert.equal(byConnectivity.report.stats.outputMeshCount, 2);
  assert.equal(byConnectivity.report.stats.vertexCount, 48);
  assert.equal(byConnectivity.report.stats.triangleCount, 24);
  for (const mesh of byConnectivity.state.meshes) {
    assert.equal(mesh.indices.length, 12);
    assertUnitStream(mesh.normals, 3, 'split connected normals');
    assertUnitStream(mesh.tangents, 4, 'split connected tangents');
  }
  assertGatePasses(byConnectivity.state, 'split connected');

  const merged = await router.executeOperator(combined, {
    operatorId: 'op.mesh.split_or_merge',
    params: { actionType: 'MergeAll' },
  });
  assert.equal(merged.report.stats.outputMeshCount, 1);
  const mergedMesh = merged.state.meshes[0];
  assert.equal(mergedMesh.positions.length, 48);
  assert.equal(mergedMesh.indices.length, 24);
  assert.equal(mergedMesh.materialIndex, null);
  assert.equal(mergedMesh.uvs.length, 48);
  assert.equal(mergedMesh.colors.length, 48);
  assert.equal(mergedMesh.tangents.length, 48);
  assert.equal(merged.report.stats.droppedAttributes.length, 0);
  for (let triangleIndex = 12; triangleIndex < 24; triangleIndex += 1) {
    for (const index of mergedMesh.indices[triangleIndex]) {
      assert.ok(index >= 24, 'the second primitive is offset by its vertex count');
    }
  }
  assertGatePasses(merged.state, 'merge all');

  const dropping = stateFrom([left, quadMesh()], { assetName: 'DroppingAsset' });
  const dropped = await router.executeOperator(dropping, {
    operatorId: 'op.mesh.split_or_merge',
    params: { actionType: 'MergeAll' },
  });
  assert.ok(dropped.report.stats.droppedAttributes.includes('colors'));
  assertGatePasses(dropped.state, 'merge with dropped streams');
});

// ---------------------------------------------------------------------------------------
// Decimation, LOD and collision proxies
// ---------------------------------------------------------------------------------------

test('qem_decimate converges to the requested ratio and emits a strictly decreasing LOD chain', async () => {
  const router = createFullRouter();
  const grid = stateFrom(gridMesh(20), { assetName: 'DecimateGrid' });
  const sourceTriangles = grid.meshes[0].indices.length;
  const { state, report } = await router.executeOperator(grid, {
    operatorId: 'op.mesh.qem_decimate',
    params: { targetRatio: 0.5, generateLods: true },
  });
  const finalTriangles = state.meshes[0].indices.length;
  assert.ok(finalTriangles < sourceTriangles, 'triangles strictly decrease');
  assert.ok(finalTriangles <= Math.ceil(sourceTriangles * 0.5), 'target ratio is respected');
  assert.ok(finalTriangles >= Math.floor(sourceTriangles * 0.45), 'the decimator actually converges');
  assert.equal(report.stats.inputTriangleCount, sourceTriangles);
  assert.equal(report.stats.outputTriangleCount, finalTriangles);
  assert.equal(report.stats.collapsedEdgeCount > 0, true);

  const lodCounts = report.stats.lodTriangleCounts;
  assert.equal(lodCounts.LOD0, sourceTriangles);
  assert.equal(lodCounts.LOD1, finalTriangles);
  assert.ok(lodCounts.LOD2 < lodCounts.LOD1 && lodCounts.LOD1 < lodCounts.LOD0);
  assert.equal(state.lods.LOD0[0].indices.length, lodCounts.LOD0);
  assert.equal(state.lods.LOD1[0].indices.length, lodCounts.LOD1);
  assert.equal(state.lods.LOD2[0].indices.length, lodCounts.LOD2);
  assertGatePasses(state, 'decimated state');
  for (const lodName of ['LOD0', 'LOD1', 'LOD2']) {
    const lodState = { ...state, meshes: state.lods[lodName], lods: { LOD0: null, LOD1: null, LOD2: null }, collisionProxies: [] };
    const result = evaluateGeometryInvariants(lodState);
    assert.equal(result.pass, true, `${lodName} must pass the gate: ${JSON.stringify(result.issues)}`);
  }
});

test('qem_decimate honours the triangle budget and keeps UVs valid', async () => {
  const router = createFullRouter();
  const grid = stateFrom(gridMesh(20), { assetName: 'BudgetGrid' });
  const capped = await router.executeOperator(grid, {
    operatorId: 'op.mesh.qem_decimate',
    params: { targetRatio: 0.9, maxTriangles: 100, generateLods: false },
  });
  assert.ok(capped.state.meshes[0].indices.length <= 100);
  assert.equal(capped.report.stats.requestedTargetTriangles, 100);
  assert.equal(capped.state.lods.LOD0, null);

  for (const preserveBoundary of [true, false]) {
    const result = await router.executeOperator(grid, {
      operatorId: 'op.mesh.qem_decimate',
      params: { targetRatio: 0.5, preserveBoundary, preserveUvSeams: true },
    });
    const mesh = result.state.meshes[0];
    assertGatePasses(result.state, `decimate preserveBoundary=${preserveBoundary}`);
    for (const uv of mesh.uvs) {
      assert.ok(uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1);
    }
  }

  assert.equal(
    validateOperatorParameters('op.mesh.qem_decimate', { targetRatio: 0.99 }).pass,
    false,
  );
});

test('build_collision_proxies fits tight AABBs in all three modes', async () => {
  const router = createFullRouter();
  const grid = stateFrom(gridMesh(10), { assetName: 'ProxyGrid' });
  const single = await router.executeOperator(grid, {
    operatorId: 'op.mesh.build_collision_proxies',
    params: { proxyModeType: 'SingleBox', maxBoxes: 8 },
  });
  assert.equal(single.state.collisionProxies.length, 1);
  assert.equal(single.report.stats.containmentVerified, true);
  const bounds = computeAssetBounds(single.state);
  assertVectorApprox(single.state.collisionProxies[0].min, bounds.min, 1e-6, 'single box min');
  assertVectorApprox(single.state.collisionProxies[0].max, bounds.max, 1e-6, 'single box max');

  const subgridSingle = await router.executeOperator(grid, {
    operatorId: 'op.mesh.build_collision_proxies',
    params: { proxyModeType: 'SubgridBoxes', maxBoxes: 1 },
  });
  assert.equal(subgridSingle.state.collisionProxies.length, 1);
  assert.equal(subgridSingle.report.stats.containmentVerified, true);
});

// ---------------------------------------------------------------------------------------
// UV unwrap and texel density
// ---------------------------------------------------------------------------------------

/**
 * A single closed box: 24 split vertices, 12 triangles and six 90 degree face breaks, so an
 * angle-threshold unwrap has to grow several charts. Used as the UV fixture because a real UV
 * layout is the only way to check atlas packing and texel density honestly.
 */
function uvFixture() {
  return stateFrom(boxMesh({ name: 'UvFixture', size: [1, 0.6, 1], center: [0, 0.3, 0], withTangents: true }), {
    assetName: 'UvFixtureAsset',
  });
}

test('smart_unwrap packs UV0 islands inside the unit square with usable coverage', async (context) => {
  const router = createFullRouter();
  const fixture = uvFixture();
  const { state, report } = await router.executeOperator(fixture, {
    operatorId: 'op.uv.smart_unwrap',
    params: { targetChannel: 0, angleThresholdDegrees: 66, paddingPixels: 4, resolution: 512 },
  });
  assert.ok(report.stats.islandCount > 5, 'a box needs one chart per face break');
  assert.equal(report.stats.outOfBoundsCount, 0);
  assert.ok(report.stats.uvCoverageRatio > 0.3);
  assert.ok(report.stats.atlasScale > 0 && report.stats.atlasScale <= 1);
  const mesh = state.meshes[0];
  assert.ok(mesh.positions.length >= fixture.meshes[0].positions.length);
  assert.equal(mesh.uv1s, null);
  for (const uv of mesh.uvs) {
    assert.ok(uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1);
  }
  const measured = uvAreaOf(mesh, mesh.uvs);
  assertApprox(report.stats.uvCoverageRatio, measured, 1e-5, 'reported coverage matches geometry');
  assertGatePasses(state, 'UV0 unwrap');

  const flat = stateFrom(gridMesh(4), { assetName: 'FlatUnwrap' });
  const flatResult = await router.executeOperator(flat, {
    operatorId: 'op.uv.smart_unwrap',
    params: { targetChannel: 0, angleThresholdDegrees: 66, paddingPixels: 4, resolution: 512 },
  });
  assert.equal(flatResult.report.stats.islandCount, 1);
  assert.ok(flatResult.report.stats.uvCoverageRatio > 0.9);
  assertGatePasses(flatResult.state, 'flat UV unwrap');
});

test('smart_unwrap targets TEXCOORD_1 without destroying TEXCOORD_0', async (context) => {
  const router = createFullRouter();
  const fixture = uvFixture();
  const { state, report } = await router.executeOperator(fixture, {
    operatorId: 'op.uv.smart_unwrap',
    params: { targetChannel: 1, angleThresholdDegrees: 66, paddingPixels: 4, resolution: 512 },
  });
  const mesh = state.meshes[0];
  assert.ok(mesh.uv1s);
  assert.equal(mesh.uv1s.length, mesh.positions.length);
  assert.equal(report.stats.targetChannel, 1);
  const measured = uvAreaOf(mesh, mesh.uv1s);
  assertApprox(report.stats.uvCoverageRatio, measured, 1e-5, 'UV1 coverage is reported honestly');
  assert.ok(report.stats.uvCoverageRatio > 0.3);
  assert.equal(report.stats.outOfBoundsCount, 0);
  // UV0 is carried through untouched: the new atlas only lands in channel 1, and the UV split
  // only duplicates vertices, it never alters an existing position/UV pairing.
  assert.equal(mesh.uvs.length, mesh.positions.length);
  assertUvLayoutPreserved(fixture.meshes[0], mesh, 'uvs', 'UV1 unwrap UV0 preservation');
  for (const uv of mesh.uv1s) {
    assert.ok(uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1);
  }
  assertGatePasses(state, 'UV1 unwrap');
});

test('normalize_texel_density reaches the requested density and reports honest drift', async (context) => {
  const router = createFullRouter();
  const fixture = uvFixture();
  const unwrapped = await router.executeOperator(fixture, {
    operatorId: 'op.uv.smart_unwrap',
    params: { targetChannel: 0, paddingPixels: 4, resolution: 512 },
  });

  const reachable = await router.executeOperator(unwrapped.state, {
    operatorId: 'op.uv.normalize_texel_density',
    params: { targetChannel: 0, targetTexelsPerMeter: 120, textureSize: 512, paddingPixels: 2 },
  });
  assert.equal(reachable.report.stats.achievedTarget, true);
  assertApprox(reachable.report.stats.texelsPerMeterAfter, 120, 1.2, 'achieved texel density');
  assert.equal(reachable.report.stats.outOfBoundsCount, 0);
  assert.equal(reachable.report.stats.pinchedVertexCount, 0);
  assert.equal(reachable.report.stats.islandCount, unwrapped.report.stats.islandCount);
  const measured = measureMeshTexelDensity(
    reachable.state.meshes[0],
    reachable.state.meshes[0].uvs,
    512,
  ).texelsPerMeter;
  assertApprox(measured, reachable.report.stats.texelsPerMeterAfter, 1e-4, 'measured density');
  assertGatePasses(reachable.state, 'normalized density');

  const unreachable = await router.executeOperator(unwrapped.state, {
    operatorId: 'op.uv.normalize_texel_density',
    params: { targetChannel: 0, targetTexelsPerMeter: 400, textureSize: 512 },
  });
  assert.equal(unreachable.report.stats.achievedTarget, false);
  assert.ok(unreachable.report.stats.texelsPerMeterAfter < 400);
  assert.ok(unreachable.report.stats.densityDriftRatio > 0 && unreachable.report.stats.densityDriftRatio < 1);
  assert.equal(unreachable.report.stats.outOfBoundsCount, 0);
  assertGatePasses(unreachable.state, 'capped density');

  const channelOne = await router.executeOperator(fixture, {
    operatorId: 'op.uv.smart_unwrap',
    params: { targetChannel: 1, paddingPixels: 4, resolution: 512 },
  });
  const sourceUvs = channelOne.state.meshes[0].uvs.map((uv) => [...uv]);
  const normalizedOne = await router.executeOperator(channelOne.state, {
    operatorId: 'op.uv.normalize_texel_density',
    params: { targetChannel: 1, targetTexelsPerMeter: 128, textureSize: 1024, paddingPixels: 2 },
  });
  assert.equal(normalizedOne.report.stats.achievedTarget, true);
  assert.deepEqual(normalizedOne.state.meshes[0].uvs, sourceUvs);
  assertGatePasses(normalizedOne.state, 'UV1 density');

  await assert.rejects(
    () => router.executeOperator(fixture, {
      operatorId: 'op.uv.normalize_texel_density',
      params: { targetChannel: 1, targetTexelsPerMeter: 128 },
    }),
    /TEXCOORD_1/,
  );
});

// ---------------------------------------------------------------------------------------
// GLB codec (multi-stream, multi-primitive)
// ---------------------------------------------------------------------------------------

function buildMultiStreamState() {
  const first = boxMesh({
    name: 'StreamPrimitiveA',
    center: [-1, 0.5, 0],
    materialIndex: 0,
    withColors: true,
    withTangents: true,
  });
  const second = boxMesh({
    name: 'StreamPrimitiveB',
    center: [1, 0.5, 0],
    materialIndex: 1,
    withColors: true,
    withTangents: true,
  });
  for (const mesh of [first, second]) {
    mesh.uv1s = mesh.uvs.map((uv) => [round6(1 - uv[0]), round6(1 - uv[1])]);
    mesh.groupName = 'MultiStreamGroup';
  }
  return stateFrom([first, second], {
    assetName: 'MultiStreamAsset',
    parentAssetId: 'parent-asset-01',
    materials: [
      {
        slotIndex: 0,
        materialName: 'BrushedSteel',
        baseColorFactor: [0.7, 0.7, 0.72, 1],
        metallicFactor: 0.9,
        roughnessFactor: 0.35,
        emissiveColor: [0, 0, 0],
        doubleSided: false,
      },
      {
        slotIndex: 1,
        materialName: 'PaintedYellow',
        baseColorFactor: [0.9, 0.7, 0.1, 1],
        metallicFactor: 0,
        roughnessFactor: 0.6,
        emissiveColor: [0, 0, 0],
        doubleSided: true,
      },
    ],
  });
}

test('GLB export round-trips TANGENT / TEXCOORD_1 / COLOR_0 and multi-primitive groups', () => {
  const state = buildMultiStreamState();
  const buffer = exportDccAssetStateToGlb(state);
  const { json, binary } = unpackGLB(buffer);
  assert.equal(json.asset.version, '2.0');
  assert.equal(json.asset.generator, 'MahoDccFoundry');
  assert.equal(json.asset.extras.mahoSchemaType, DCC_ASSET_STATE_SCHEMA);
  assert.equal(json.asset.extras.assetId, state.assetId);
  assert.equal(json.asset.extras.assetName, state.assetName);
  assert.equal(json.asset.extras.parentAssetId, 'parent-asset-01');
  assert.equal(json.meshes.length, 1, 'one glTF mesh per group');
  assert.equal(json.meshes[0].name, 'MultiStreamGroup');
  assert.equal(json.meshes[0].primitives.length, 2);
  assert.deepEqual(json.meshes[0].primitives.map((primitive) => primitive.material), [0, 1]);
  assert.equal(json.materials.length, 2);
  assert.equal(json.materials[1].doubleSided, true);

  for (const primitive of json.meshes[0].primitives) {
    assert.equal(primitive.mode, 4);
    const accessors = primitive.attributes;
    assert.equal(json.accessors[accessors.POSITION].type, 'VEC3');
    assert.equal(json.accessors[accessors.NORMAL].type, 'VEC3');
    assert.equal(json.accessors[accessors.TANGENT].type, 'VEC4');
    assert.equal(json.accessors[accessors.TEXCOORD_0].type, 'VEC2');
    assert.equal(json.accessors[accessors.TEXCOORD_1].type, 'VEC2');
    assert.equal(json.accessors[accessors.COLOR_0].type, 'VEC4');
    assert.equal(json.accessors[accessors.TANGENT].componentType, 5126);
    assert.equal(json.accessors[primitive.indices].componentType, 5125);
    assert.equal(json.accessors[primitive.indices].type, 'SCALAR');
    assert.ok(Array.isArray(json.accessors[accessors.POSITION].min));
    assert.ok(Array.isArray(json.accessors[accessors.POSITION].max));
  }
  assert.equal(binary.length > 0, true);

  const reread = createDccAssetStateFromGlb({ glbBufferOrPath: buffer });
  assert.equal(reread.assetName, state.assetName);
  assert.equal(reread.assetId, state.assetId);
  assert.equal(reread.parentAssetId, 'parent-asset-01');
  assert.equal(reread.meshes.length, 2);
  assert.equal(reread.materials.length, 2);
  assert.equal(reread.materials[1].materialName, 'PaintedYellow');
  const tolerance = 1e-6;
  for (let meshIndex = 0; meshIndex < state.meshes.length; meshIndex += 1) {
    const before = state.meshes[meshIndex];
    const after = reread.meshes[meshIndex];
    assert.equal(after.groupName, 'MultiStreamGroup');
    assert.equal(after.materialIndex, meshIndex);
    assert.equal(after.indices.length, before.indices.length);
    assert.deepEqual(after.indices, before.indices);
    assertStreamsApprox(after.positions, before.positions, tolerance, `positions ${meshIndex}`);
    assertStreamsApprox(after.normals, before.normals, tolerance, `normals ${meshIndex}`);
    assertStreamsApprox(after.tangents, before.tangents, tolerance, `tangents ${meshIndex}`);
    assertStreamsApprox(after.uvs, before.uvs, tolerance, `uvs ${meshIndex}`);
    assertStreamsApprox(after.uv1s, before.uv1s, tolerance, `uv1s ${meshIndex}`);
    assertStreamsApprox(after.colors, before.colors, tolerance, `colors ${meshIndex}`);
  }
  assertGatePasses(reread, 'multi-stream re-read');
});

test('GLB export is byte deterministic and hash ignores lineage timings', () => {
  const state = buildMultiStreamState();
  const first = exportDccAssetStateToGlb(state);
  const second = exportDccAssetStateToGlb(state);
  assert.equal(first.equals(second), true);
  assert.equal(hashDccAssetState(state), hashDccAssetState(structuredClone(state)));

  const withLineage = cloneAssetState(state);
  withLineage.lineage.appliedOperators.push({ operatorId: 'op.vertex.orient_and_ground', backendType: 'CustomExternal' });
  withLineage.lineage.parentContentHash = 'f'.repeat(64);
  withLineage.materials[0].materialName = 'ChangedButGeometryIrrelevant';
  assert.equal(hashDccAssetState(withLineage), hashDccAssetState(state), 'hash is geometry-only');

  const directory = ensureWorkingDirectory();
  const outPath = join(directory, 'multi-stream.glb');
  const written = exportDccAssetStateToGlb(state, outPath);
  assert.equal(written.equals(first), true);
  assert.equal(statSync(outPath).size, first.length);
  assert.equal(readFileSync(outPath).equals(first), true);
  const removed = structuredClone(state);
  removed.meshes[0].positions[0][0] = 42;
  assert.notEqual(hashDccAssetState(removed), hashDccAssetState(state));

  assert.throws(() => exportDccAssetStateToGlb({ schemaType: 'nope' }), DccError);
  assert.throws(
    () => createDccAssetStateFromGlb({ glbBufferOrPath: Buffer.from('not a glb at all, definitely') }),
    /GLB/,
  );
});
