/**
 * Pure Node.js Binary glTF 2.0 (`.glb`) reader / writer, specialised for the UE -> Maho mesh step.
 *
 * glTF's coordinate system is exactly Maho's (right-handed, `+Y` up, `-Z` forward, column-vector
 * `M * v`, metres), so the conversion here is:
 *
 *   `UE_ZUp_LeftHanded` (raw UE vertex payload):
 *   - positions: `P_maho = (0.01 * y, 0.01 * z, -0.01 * x)`;
 *   - normals / tangents: `D_maho = (y, z, -x)` (renormalised) and the tangent's `w` sign is
 *     flipped, because a reflection inverts the bitangent handedness `cross(N, T) * w`;
 *   - triangle winding: `(i0, i1, i2) -> (i0, i2, i1)`, mandatory because `det(S) = -1` and the
 *     front face must stay counter-clockwise;
 *
 *   `UE_GLTF_SwapYZ` (what UE 5.6's own `GLTFExporter` actually writes):
 *   - positions: `P_maho = unitScale * (p.z, p.y, -p.x)` — the pure `R_y(-90°)` rotation that turns
 *     UE's glTF `SwapYZ` payload into the Maho basis (`det = +1`, no reflection), which is exactly
 *     `0.01 * S * P_ue` once the file's `unitScale` is applied;
 *   - normals / tangents: the same rotation, `w` untouched (a rotation never flips handedness);
 *   - triangle winding: NOT flipped — UE's `SwapYZ` basis change is what turns UE's clockwise front
 *     faces into the counter-clockwise ones glTF requires, so the payload already arrives CCW and a
 *     `det = +1` rotation preserves that;
 *
 *   `GLTF_YUp_RightHanded` (a genuinely glTF-native file): only the unit scale and the bounds.
 *
 *   - `POSITION` min/max are recomputed from the converted vertices (a glTF validator rejects a
 *     stale bounds box);
 *   - UVs, vertex colours and per-primitive extras (collision metadata, source slot index) pass
 *     through untouched.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import {
  CENTIMETERS_PER_METER,
  directionToMaho,
  normalizeVector,
  positionToMaho,
} from './coord_math.mjs';
import { stringifyCanonical } from './canonical_json.mjs';

export const GLB_MAGIC = 0x46546c67; // "glTF"
export const GLB_VERSION = 2;
export const GLB_JSON_CHUNK = 0x4e4f534a; // "JSON"
export const GLB_BIN_CHUNK = 0x004e4942; // "BIN\0"
export const GLTF_COMPONENT_TYPE = Object.freeze({
  BYTE: 5120,
  UNSIGNED_BYTE: 5121,
  SHORT: 5122,
  UNSIGNED_SHORT: 5123,
  UNSIGNED_INT: 5125,
  FLOAT: 5126,
});
export const GLTF_TYPE_COMPONENTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

/** glTF generator string stamped into every emitted asset. */
export const GLB_GENERATOR = 'MahoUEBridge';

function pad4(length) {
  return (4 - (length % 4)) % 4;
}

function assertFiniteVector(vector, length, label) {
  if (!Array.isArray(vector) || vector.length < length) {
    throw new TypeError(`${label} must be an array with at least ${length} components`);
  }
  for (let index = 0; index < length; index += 1) {
    if (!Number.isFinite(vector[index])) {
      throw new TypeError(`${label} contains a non-finite component`);
    }
  }
}

/**
 * Pack a glTF JSON document and its BIN payload into a `.glb` container.
 *
 * @param {object} json
 * @param {Buffer | Uint8Array} [binary]
 * @returns {Buffer}
 */
export function packGLB(json, binary = Buffer.alloc(0)) {
  if (!json || typeof json !== 'object') {
    throw new TypeError('packGLB requires a glTF JSON object');
  }
  const binBuffer = Buffer.isBuffer(binary) ? binary : Buffer.from(binary);
  const jsonRaw = Buffer.from(stringifyCanonical(json), 'utf8');
  const jsonChunkData = Buffer.concat([jsonRaw, Buffer.alloc(pad4(jsonRaw.length), 0x20)]);
  const binChunkData = Buffer.concat([binBuffer, Buffer.alloc(pad4(binBuffer.length), 0x00)]);
  const totalLength = 12 + 8 + jsonChunkData.length + (binBuffer.length > 0 ? 8 + binChunkData.length : 0);
  const header = Buffer.allocUnsafe(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(GLB_VERSION, 4);
  header.writeUInt32LE(totalLength, 8);
  const jsonHeader = Buffer.allocUnsafe(8);
  jsonHeader.writeUInt32LE(jsonChunkData.length, 0);
  jsonHeader.writeUInt32LE(GLB_JSON_CHUNK, 4);
  const chunks = [header, jsonHeader, jsonChunkData];
  if (binBuffer.length > 0) {
    const binHeader = Buffer.allocUnsafe(8);
    binHeader.writeUInt32LE(binChunkData.length, 0);
    binHeader.writeUInt32LE(GLB_BIN_CHUNK, 4);
    chunks.push(binHeader, binChunkData);
  }
  return Buffer.concat(chunks, totalLength);
}

/**
 * Unpack a `.glb` container into its JSON document and BIN payload.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {{ json: object, binary: Buffer }}
 */
export function unpackGLB(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < 20) {
    throw new Error('GLB is too short');
  }
  if (buffer.readUInt32LE(0) !== GLB_MAGIC) {
    throw new Error('Invalid GLB magic');
  }
  if (buffer.readUInt32LE(4) !== GLB_VERSION) {
    throw new Error(`Unsupported GLB version ${buffer.readUInt32LE(4)}`);
  }
  const declaredLength = buffer.readUInt32LE(8);
  if (declaredLength !== buffer.length) {
    throw new Error('GLB header length does not match file length');
  }
  let offset = 12;
  let json = null;
  let binary = Buffer.alloc(0);
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) {
      throw new Error('Truncated GLB chunk header');
    }
    const chunkLength = buffer.readUInt32LE(offset);
    const chunkType = buffer.readUInt32LE(offset + 4);
    if (offset + 8 + chunkLength > buffer.length) {
      throw new Error('Truncated GLB chunk payload');
    }
    const payload = buffer.subarray(offset + 8, offset + 8 + chunkLength);
    offset += 8 + chunkLength;
    if (chunkType === GLB_JSON_CHUNK) {
      try {
        json = JSON.parse(payload.toString('utf8').replace(/\u0000+$/g, '').trimEnd());
      } catch (error) {
        throw new Error(`GLB JSON chunk is invalid: ${error.message}`);
      }
    } else if (chunkType === GLB_BIN_CHUNK) {
      binary = Buffer.from(payload);
    }
  }
  if (!json) {
    throw new Error('GLB is missing a JSON chunk');
  }
  return { json, binary };
}

function readAccessor(gltf, binary, accessorIndex) {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor) {
    throw new Error(`glTF accessor ${accessorIndex} does not exist`);
  }
  const components = GLTF_TYPE_COMPONENTS[accessor.type];
  if (!components) {
    throw new Error(`Unsupported glTF accessor type ${accessor.type}`);
  }
  const count = Number.isFinite(accessor.count) ? Math.max(0, Math.trunc(accessor.count)) : 0;
  // A glTF 2.0 accessor may legally omit `bufferView` and supply its values through `sparse` or
  // through nothing at all (implicit zeros). The engine exporter always writes a bufferView, but a
  // strict throw here would reject an otherwise valid file, so the implicit-zero reading wins.
  if (accessor.bufferView === undefined || accessor.bufferView === null) {
    return Array.from({ length: count }, () => new Array(components).fill(0));
  }
  const view = gltf.bufferViews?.[accessor.bufferView];
  if (!view) {
    throw new Error(`glTF bufferView ${accessor.bufferView} does not exist`);
  }
  const componentSize = {
    [GLTF_COMPONENT_TYPE.BYTE]: 1,
    [GLTF_COMPONENT_TYPE.UNSIGNED_BYTE]: 1,
    [GLTF_COMPONENT_TYPE.SHORT]: 2,
    [GLTF_COMPONENT_TYPE.UNSIGNED_SHORT]: 2,
    [GLTF_COMPONENT_TYPE.UNSIGNED_INT]: 4,
    [GLTF_COMPONENT_TYPE.FLOAT]: 4,
  }[accessor.componentType];
  if (!componentSize) {
    throw new Error(`Unsupported glTF accessor component type ${accessor.componentType}`);
  }
  const elementSize = componentSize * components;
  const stride = view.byteStride ?? elementSize;
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const values = [];
  for (let element = 0; element < count; element += 1) {
    const offset = baseOffset + element * stride;
    if (offset + elementSize > binary.length) {
      throw new Error('glTF accessor reads beyond the BIN chunk');
    }
    const entry = [];
    for (let component = 0; component < components; component += 1) {
      const componentOffset = offset + component * componentSize;
      let value;
      switch (accessor.componentType) {
        case GLTF_COMPONENT_TYPE.FLOAT:
          value = binary.readFloatLE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_INT:
          value = binary.readUInt32LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_SHORT:
          value = binary.readUInt16LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.SHORT:
          value = binary.readInt16LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_BYTE:
          value = binary.readUInt8(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.BYTE:
          value = binary.readInt8(componentOffset);
          break;
        default:
          throw new Error('Unsupported glTF component type');
      }
      if (accessor.normalized && accessor.componentType !== GLTF_COMPONENT_TYPE.FLOAT) {
        if (accessor.componentType === GLTF_COMPONENT_TYPE.UNSIGNED_BYTE) {
          value /= 255;
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.UNSIGNED_SHORT) {
          value /= 65535;
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.BYTE) {
          value = Math.max(value / 127, -1);
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.SHORT) {
          value = Math.max(value / 32767, -1);
        }
      }
      entry.push(value);
    }
    values.push(entry);
  }
  return values;
}

/** Read a vertex attribute and pad/truncate it to `components` floats per vertex. */
function readPaddedAttribute(gltf, binary, accessorIndex, components) {
  const values = readAccessor(gltf, binary, accessorIndex);
  return values.map((entry) => {
    if (entry.length === components) {
      return entry;
    }
    const padded = entry.slice(0, components);
    while (padded.length < components) {
      padded.push(padded.length === 3 ? 1 : 0);
    }
    return padded;
  });
}

/**
 * Decode a `.glb` into plain triangle meshes; every triangle primitive becomes one mesh entry.
 *
 * Real engine exports are not uniform: a file may carry several meshes, several primitives per mesh
 * (one per material), UINT16 or UINT32 indices, interleaved vertex buffers with a `byteStride`,
 * `TANGENT` as `VEC4` or `VEC3`, several `TEXCOORD_n` sets and `COLOR_0` as normalised integers. All
 * of those shapes are accepted. Primitives that carry no triangles (points, lines, strips, or no
 * `POSITION` at all) are skipped and counted instead of aborting the whole conversion, and non-finite
 * vertex data is clamped to zero and counted, because one broken vertex must not lose a whole level.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {{ json: object, meshes: object[], binary: Buffer, skippedPrimitiveCount: number,
 *   sanitizedComponentCount: number }}
 */
export function decodeGLB(input) {
  const { json, binary } = unpackGLB(input);
  if (json.asset?.version !== '2.0') {
    throw new Error(`Unsupported glTF asset version ${json.asset?.version}`);
  }
  const meshes = [];
  let skippedPrimitiveCount = 0;
  let sanitizedComponentCount = 0;
  const gltfMeshes = json.meshes ?? [];
  for (let meshIndex = 0; meshIndex < gltfMeshes.length; meshIndex += 1) {
    const gltfMesh = gltfMeshes[meshIndex];
    for (let primitiveIndex = 0; primitiveIndex < (gltfMesh.primitives ?? []).length; primitiveIndex += 1) {
      const primitive = gltfMesh.primitives[primitiveIndex];
      if (primitive.mode !== undefined && primitive.mode !== 4) {
        skippedPrimitiveCount += 1;
        continue;
      }
      const positionAccessor = primitive.attributes?.POSITION;
      if (positionAccessor === undefined) {
        skippedPrimitiveCount += 1;
        continue;
      }
      const rawPositions = readAccessor(json, binary, positionAccessor);
      if (rawPositions.length === 0) {
        skippedPrimitiveCount += 1;
        continue;
      }
      const positions = rawPositions.map((position, vertex) => {
        const entry = [position[0], position[1], position[2]].map((component) => {
          if (Number.isFinite(component)) {
            return component;
          }
          sanitizedComponentCount += 1;
          return 0;
        });
        if (entry.length < 3) {
          throw new Error(`glTF POSITION of vertex ${vertex} is not VEC3`);
        }
        return entry;
      });
      const normals =
        primitive.attributes?.NORMAL !== undefined
          ? readAccessor(json, binary, primitive.attributes.NORMAL).map((normal) =>
              normal.map((component) => (Number.isFinite(component) ? component : 0)),
            )
          : null;
      // `TANGENT` is VEC4 in glTF 2.0, but VEC3 writes are common enough that the handedness sign is
      // simply defaulted to +1 instead of rejecting the file.
      const tangents =
        primitive.attributes?.TANGENT !== undefined
          ? readPaddedAttribute(json, binary, primitive.attributes.TANGENT, 4)
          : null;
      const uvs =
        primitive.attributes?.TEXCOORD_0 !== undefined
          ? readPaddedAttribute(json, binary, primitive.attributes.TEXCOORD_0, 2)
          : null;
      const colors =
        primitive.attributes?.COLOR_0 !== undefined
          ? readAccessor(json, binary, primitive.attributes.COLOR_0).map((color) =>
              color.length === 3 ? [color[0], color[1], color[2], 1] : color,
            )
          : null;
      let flatIndices;
      if (primitive.indices !== undefined) {
        flatIndices = readAccessor(json, binary, primitive.indices).map((entry) => entry[0]);
        if (flatIndices.length % 3 !== 0) {
          throw new Error('glTF triangle index count is not divisible by three');
        }
        // A dangling index would make the converted file fail every glTF validator downstream.
        for (const index of flatIndices) {
          if (!Number.isInteger(index) || index < 0 || index >= positions.length) {
            throw new Error('glTF triangle index is out of range');
          }
        }
      } else {
        flatIndices = Array.from({ length: positions.length }, (_, index) => index);
      }
      const indices = [];
      for (let index = 0; index < flatIndices.length; index += 3) {
        indices.push([flatIndices[index], flatIndices[index + 1], flatIndices[index + 2]]);
      }
      meshes.push({
        name: gltfMesh.name ?? `Mesh_${meshIndex}`,
        meshIndex,
        primitiveIndex,
        materialIndex: typeof primitive.material === 'number' ? primitive.material : null,
        positions,
        normals,
        tangents,
        uvs,
        colors,
        indices,
        extras: gltfMesh.extras ?? null,
        primitiveExtras: primitive.extras ?? null,
      });
    }
  }
  return { json, meshes, binary, skippedPrimitiveCount, sanitizedComponentCount };
}

/**
 * Compute an axis-aligned bounding box plus derived extents from a vertex array.
 *
 * @param {number[][]} positions
 * @returns {{ min: number[], max: number[], center: number[], extent: number[], sphereRadius: number }}
 */
export function computeBounds(positions) {
  if (!Array.isArray(positions) || positions.length === 0) {
    throw new TypeError('computeBounds requires a non-empty positions array');
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const position of positions) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], position[axis]);
      max[axis] = Math.max(max[axis], position[axis]);
    }
  }
  const center = [0, 0, 0];
  const extent = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    center[axis] = 0.5 * (min[axis] + max[axis]);
    extent[axis] = 0.5 * (max[axis] - min[axis]);
  }
  const sphereRadius = Math.hypot(extent[0], extent[1], extent[2]);
  return { min, max, center, extent, sphereRadius };
}

/**
 * Flip triangle winding `(i0, i1, i2) -> (i0, i2, i1)`.
 *
 * @param {number[][]} indices
 * @returns {number[][]}
 */
export function flipWinding(indices) {
  return indices.map((triangle) => {
    if (!Array.isArray(triangle) || triangle.length !== 3) {
      throw new TypeError('flipWinding requires three-index triangles');
    }
    return [triangle[0], triangle[2], triangle[1]];
  });
}

/**
 * Geometric normal of one triangle (right-handed cross product, un-normalised).
 *
 * @param {number[][]} positions
 * @param {number[]} triangle
 * @returns {number[]}
 */
export function triangleNormal(positions, triangle) {
  const [i0, i1, i2] = triangle;
  const a = positions[i0];
  const b = positions[i1];
  const c = positions[i2];
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
}

/**
 * The three mesh-axis conventions a Bundle may declare.
 *
 *   `UE_ZUp_LeftHanded` (the default and the one the frozen maths is defined for) — the glTF carries
 *       raw UE vertex data: `+X` forward, `+Y` right, `+Z` up, centimetres, and triangles wound
 *       COUNTER-CLOCKWISE seen from outside (right-hand rule). The converter applies `S`, the `0.01`
 *       unit scale, the normal reflection and the mandatory winding flip.
 *   `UE_GLTF_SwapYZ` — the payload of UE 5.6's own `FGLTFCoreUtilities::ConvertVector`, i.e.
 *       `P_gltf = (x_ue, z_ue, y_ue)`: a `SwapYZ` basis change with `det = -1` that turns UE's
 *       clockwise front faces counter-clockwise (the payload arrives CCW). The converter therefore
 *       applies the pure `R_y(-90°)` rotation `(x, y, z) -> (z, y, -x)` (`det = +1`), the declared
 *       unit scale, and NO winding flip.
 *   `GLTF_YUp_RightHanded` — the file is already glTF-native (Y-up, right-handed, metres, CCW front),
 *       which is exactly Maho's convention: only the unit scale and the bounds are applied.
 */
export const MESH_AXIS_CONVENTION_TYPES = Object.freeze([
  'UE_ZUp_LeftHanded',
  'UE_GLTF_SwapYZ',
  'GLTF_YUp_RightHanded',
]);

/**
 * The two source units a Bundle may declare for a `.glb`.
 *
 *   `Centimeter` — the POSITION values are UE centimetres (the engine exporter's
 *       `ExportUniformScale=1.0` behaviour), so the converter multiplies by `0.01`.
 *   `Meter` — the file is already in metres (`ExportUniformScale=0.01`), so nothing is scaled again.
 *
 * The exporter PROVES which one it is by comparing the `.glb`'s POSITION extent against the UE
 * component bounds, so a hard-coded assumption can never make a level 100x too large again.
 */
export const MESH_UNIT_TYPES = Object.freeze(['Centimeter', 'Meter']);

/**
 * Resolve the uniform scale a mesh needs to become metres.
 *
 * `UE_ZUp_LeftHanded` is always UE centimetres; the two `*_GLTF_*` conventions honour the declared
 * `unitType` (centimetres by default for the UE exporter, metres for a glTF-native file).
 *
 * @param {{ axisConventionType?: string, unitType?: string, unitScale?: number }} [options]
 * @returns {number}
 */
export function resolveMeshUnitScale(options = {}) {
  if (typeof options.unitScale === 'number' && options.unitScale > 0) {
    return options.unitScale;
  }
  const axisConventionType = options.axisConventionType ?? 'UE_ZUp_LeftHanded';
  if (axisConventionType === 'UE_ZUp_LeftHanded') {
    return 0.01;
  }
  const defaultUnitType = axisConventionType === 'UE_GLTF_SwapYZ' ? 'Centimeter' : 'Meter';
  return (options.unitType ?? defaultUnitType) === 'Centimeter' ? 0.01 : 1;
}


/**
 * Convert one decoded primitive into Maho space under the declared axis convention.
 *
 * @param {object} primitive
 * @param {{ axisConventionType?: string, unitType?: string, unitScale?: number }} [options]
 * @returns {object}
 */
export function convertPrimitiveToMaho(primitive, options = {}) {
  const axisConventionType = options.axisConventionType ?? 'UE_ZUp_LeftHanded';
  if (!MESH_AXIS_CONVENTION_TYPES.includes(axisConventionType)) {
    throw new TypeError(`unknown mesh axis convention "${axisConventionType}"`);
  }
  const ueSpace = axisConventionType === 'UE_ZUp_LeftHanded';
  // UE's glTFExporter writes `SwapYZ` (det = -1, the payload is already CCW); the last step into
  // Maho is therefore a PURE rotation about +Y, not a second reflection.
  const swapYZ = axisConventionType === 'UE_GLTF_SwapYZ';
  const unitScale =
    options.unitScale ?? resolveMeshUnitScale({ axisConventionType, unitType: options.unitType });
  if (!(unitScale > 0)) {
    throw new RangeError('mesh unitScale must be positive');
  }
  const toPosition = (vector) => {
    if (ueSpace) {
      return positionToMaho(vector);
    }
    if (swapYZ) {
      // P_maho = R_y(-90°) * P_gltf = (p.z, p.y, -p.x), then the unit conversion.
      return [vector[2] * unitScale, vector[1] * unitScale, -vector[0] * unitScale];
    }
    return vector.map((component) => component * unitScale);
  };
  const toDirection = (vector) => {
    if (ueSpace) {
      return normalizeVector(directionToMaho(vector));
    }
    if (swapYZ) {
      return normalizeVector([vector[2], vector[1], -vector[0]]);
    }
    return normalizeVector(vector);
  };
  const positions = primitive.positions.map((position, vertex) => {
    assertFiniteVector(position, 3, `positions[${vertex}]`);
    return toPosition([position[0], position[1], position[2]]);
  });
  // glTF requires every attribute of a primitive to have the same element count as POSITION. An
  // exporter that disagrees (a stale LOD, a hand-edited file) would otherwise produce a Maho `.glb`
  // that no validator accepts, so the offending attribute is dropped instead.
  const aligned = (attribute) => (Array.isArray(attribute) && attribute.length === positions.length ? attribute : null);
  const normals = aligned(primitive.normals)
    ? primitive.normals.map((normal, vertex) => {
        assertFiniteVector(normal, 3, `normals[${vertex}]`);
        return toDirection([normal[0], normal[1], normal[2]]);
      })
    : null;
  const tangents = aligned(primitive.tangents)
    ? primitive.tangents.map((tangent, vertex) => {
        assertFiniteVector(tangent, 4, `tangents[${vertex}]`);
        const converted = toDirection([tangent[0], tangent[1], tangent[2]]);
        // A reflection inverts the bitangent handedness, so `w` must flip sign. `UE_GLTF_SwapYZ`
        // is a pure rotation (`det = +1`), so `w` is carried through untouched — flipping it there
        // would invert every normal map's green-mirrored lighting response.
        const w = ueSpace ? (tangent[3] < 0 ? 1 : -1) : tangent[3];
        return [converted[0], converted[1], converted[2], w];
      })
    : null;
  const uvs = aligned(primitive.uvs) ? primitive.uvs.map((uv) => [uv[0], uv[1]]) : null;
  const colors = aligned(primitive.colors)
    ? primitive.colors.map((color) => [color[0], color[1], color[2], color[3] ?? 1])
    : null;
  return {
    name: primitive.name,
    positions,
    normals,
    tangents,
    uvs,
    colors,
    // `UE_GLTF_SwapYZ` already carries CCW front faces (UE's SwapYZ inverts its clockwise winding).
    indices: ueSpace ? flipWinding(primitive.indices) : primitive.indices,
    bounds: computeBounds(positions),
    materialSlotIndex: primitive.materialIndex,
    extras: primitive.primitiveExtras ?? primitive.extras ?? null,
  };
}

function makeFloat32Buffer(values) {
  const buffer = Buffer.allocUnsafe(values.length * 4);
  values.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}

function makeUInt32Buffer(values) {
  const buffer = Buffer.allocUnsafe(values.length * 4);
  values.forEach((value, index) => buffer.writeUInt32LE(value, index * 4));
  return buffer;
}

/**
 * Build a glTF document + BIN payload from converted primitive groups.
 *
 * `options.images` embeds real PNG bytes as glTF images; `options.materials[i].baseColorImageIndex`
 * then points at one of them, which is what makes the DCC importer on the other side produce a
 * material that actually carries the UE albedo instead of a flat white surface.
 *
 * @param {Array<{ name: string, primitives: object[], extras?: object|null }>} groups
 * @param {{ materials?: object[], extras?: object, assetExtras?: object, generator?: string,
 *   images?: Buffer[] }} [options]
 * @returns {{ json: object, binary: Buffer }}
 */
export function buildGLTF(groups, options = {}) {
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new TypeError('buildGLTF requires at least one mesh group');
  }
  const bufferParts = [];
  const bufferViews = [];
  const accessors = [];
  let byteLength = 0;

  const addBufferView = (data, target) => {
    const byteOffset = byteLength;
    bufferParts.push(data);
    byteLength += data.length;
    const view = { buffer: 0, byteOffset, byteLength: data.length };
    if (target !== undefined) {
      view.target = target;
    }
    bufferViews.push(view);
    const padding = pad4(byteLength);
    if (padding > 0) {
      bufferParts.push(Buffer.alloc(padding));
      byteLength += padding;
    }
    return bufferViews.length - 1;
  };

  const addAccessor = (viewIndex, componentType, count, type, min, max) => {
    const accessor = { bufferView: viewIndex, componentType, count, type };
    if (min && max) {
      accessor.min = min;
      accessor.max = max;
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };

  const gltfMeshes = groups.map((group) => {
    const primitives = group.primitives.map((primitive) => {
      const attributes = {};
      const bounds = primitive.bounds ?? computeBounds(primitive.positions);
      attributes.POSITION = addAccessor(
        addBufferView(makeFloat32Buffer(primitive.positions.flat()), 34962),
        GLTF_COMPONENT_TYPE.FLOAT,
        primitive.positions.length,
        'VEC3',
        bounds.min,
        bounds.max,
      );
      if (primitive.normals) {
        attributes.NORMAL = addAccessor(
          addBufferView(makeFloat32Buffer(primitive.normals.flat()), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          primitive.normals.length,
          'VEC3',
        );
      }
      if (primitive.tangents) {
        attributes.TANGENT = addAccessor(
          addBufferView(makeFloat32Buffer(primitive.tangents.flat()), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          primitive.tangents.length,
          'VEC4',
        );
      }
      if (primitive.uvs) {
        attributes.TEXCOORD_0 = addAccessor(
          addBufferView(makeFloat32Buffer(primitive.uvs.flat()), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          primitive.uvs.length,
          'VEC2',
        );
      }
      if (primitive.colors) {
        attributes.COLOR_0 = addAccessor(
          addBufferView(makeFloat32Buffer(primitive.colors.flat()), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          primitive.colors.length,
          'VEC4',
        );
      }
      const flatIndices = primitive.indices.flat();
      const indexAccessor = addAccessor(
        addBufferView(makeUInt32Buffer(flatIndices), 34963),
        GLTF_COMPONENT_TYPE.UNSIGNED_INT,
        flatIndices.length,
        'SCALAR',
      );
      const output = { attributes, indices: indexAccessor, mode: 4 };
      if (typeof primitive.materialIndex === 'number' && primitive.materialIndex >= 0) {
        output.material = primitive.materialIndex;
      }
      if (primitive.extras) {
        output.extras = primitive.extras;
      }
      return output;
    });
    const mesh = { name: group.name, primitives };
    if (group.extras) {
      mesh.extras = group.extras;
    }
    return mesh;
  });

  const materials = options.materials ?? [
    {
      name: 'M_DefaultSurface',
      pbrMetallicRoughness: {
        baseColorFactor: [0.8, 0.8, 0.8, 1],
        metallicFactor: 0,
        roughnessFactor: 0.5,
      },
      doubleSided: false,
    },
  ];

  // ── Embedded albedo images ────────────────────────────────────────────────────────────────────
  // A glTF material may point at a texture whose pixels live inside the BIN chunk. That is the only
  // way the albedo survives the trip: a DCC importer builds its material (and its texture
  // dependency) FROM this document, so a texture-less .glb yields a material with no albedo and a
  // live host paints the mesh flat white no matter what the scene document says.
  const imageSources = options.images ?? [];
  const externalImageUris = options.imageUris ?? [];
  const gltfImages = [];
  const gltfTextures = [];
  const gltfSamplers = [
    { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
  ];
  externalImageUris.forEach((uri) => {
    if (typeof uri !== 'string' || uri.length === 0) {
      gltfImages.push(null);
      gltfTextures.push(null);
      return;
    }
    const imageIndex = gltfImages.length;
    gltfImages.push({ uri });
    gltfTextures.push({ sampler: 0, source: imageIndex });
  });
  imageSources.forEach((buffer) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      gltfImages.push(null);
      gltfTextures.push(null);
      return;
    }
    const viewIndex = addBufferView(buffer, undefined);
    const imageIndex = gltfImages.length;
    gltfImages.push({ bufferView: viewIndex, mimeType: 'image/png' });
    gltfTextures.push({ sampler: 0, source: imageIndex });
  });
  const resolvedMaterials = materials.map((material) => {
    const clone = JSON.parse(JSON.stringify(material));
    const imageIndex = typeof clone.baseColorImageIndex === 'number' ? clone.baseColorImageIndex : null;
    delete clone.baseColorImageIndex;
    if (imageIndex !== null && gltfTextures[imageIndex] !== null && gltfTextures[imageIndex] !== undefined) {
      clone.pbrMetallicRoughness = clone.pbrMetallicRoughness ?? {};
      clone.pbrMetallicRoughness.baseColorTexture = { index: imageIndex, texCoord: 0 };
      // The texture carries the authored colour; a factor other than white would double-tint it.
      clone.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1];
    }
    return clone;
  });

  const json = {
    asset: {
      version: '2.0',
      generator: options.generator ?? GLB_GENERATOR,
      ...(options.assetExtras ? { extras: options.assetExtras } : {}),
    },
    scene: 0,
    scenes: [{ name: 'MahoScene', nodes: groups.map((_, index) => index) }],
    nodes: groups.map((group, index) => ({ name: group.name, mesh: index })),
    meshes: gltfMeshes,
    materials: resolvedMaterials,
    ...(gltfImages.some((image) => image !== null)
      ? { images: gltfImages.filter((image) => image !== null), textures: gltfTextures.filter((texture) => texture !== null), samplers: gltfSamplers }
      : {}),
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
    ...(options.extras ? { extras: options.extras } : {}),
  };
  return { json: JSON.parse(JSON.stringify(json)), binary: Buffer.concat(bufferParts, byteLength) };
}

/**
 * Encode converted groups into a deterministic `.glb` buffer.
 *
 * @param {Array<object>} groups
 * @param {object} [options]
 * @returns {Buffer}
 */
export function encodeGLB(groups, options = {}) {
  const { json, binary } = buildGLTF(groups, options);
  return packGLB(json, binary);
}

/**
 * Full UE -> Maho mesh conversion for one Bundle `.glb`.
 *
 * @param {Buffer | Uint8Array} glbBuffer UE-exported GLB (centimetres, left-handed, CW front)
 * @param {object} [options]
 * @param {string} [options.meshName]
 * @param {object[]} [options.materials] glTF material documents to embed
 * @param {object} [options.extras] extra glTF-level extras (mesh guid, source path, ...)
 * @returns {{
 *   buffer: Buffer,
 *   json: object,
 *   primitives: object[],
 *   stats: { vertexCount: number, triangleCount: number, primitiveCount: number,
 *            bounds: object, materials: Array<number|null>, collision: object|null },
 * }}
 */
export function convertUnrealGLB(glbBuffer, options = {}) {
  const decoded = decodeGLB(glbBuffer);
  if (decoded.meshes.length === 0) {
    throw new Error('The UE GLB contains no mesh primitive');
  }
  const meshName = options.meshName ?? decoded.meshes[0].name ?? 'Mesh';
  const axisConventionType = options.axisConventionType ?? 'UE_ZUp_LeftHanded';
  const defaultUnitType =
    axisConventionType === 'UE_ZUp_LeftHanded' || axisConventionType === 'UE_GLTF_SwapYZ' ? 'Centimeter' : 'Meter';
  const unitType = options.unitType ?? defaultUnitType;
  const unitScale = resolveMeshUnitScale({ axisConventionType, unitType, unitScale: options.unitScale });
  const converted = decoded.meshes.map((primitive) =>
    convertPrimitiveToMaho(primitive, { axisConventionType, unitType, unitScale }),
  );
  // A glTF `material` index that points past the embedded material array is a dangling reference
  // every validator rejects, and the source file's material order need not match the Bundle's slot
  // order anyway. Out-of-range slot indices are dropped rather than propagated.
  const materialCount = Array.isArray(options.materials) ? options.materials.length : 0;
  for (const primitive of converted) {
    if (
      typeof primitive.materialSlotIndex === 'number' &&
      (primitive.materialSlotIndex < 0 || primitive.materialSlotIndex >= materialCount)
    ) {
      primitive.materialSlotIndex = null;
    }
  }
  const groups = [
    {
      name: meshName,
      primitives: converted,
      extras: options.extras ?? null,
    },
  ];
  const encodeOptions = {
    materials: options.materials,
    images: options.images,
    imageUris: options.imageUris,
    extras: options.extras ?? undefined,
    assetExtras: {
      unitType: 'Meter',
      coordSystemType: 'Maho_RightHanded_YUp',
      sourceMeshAxisConventionType: axisConventionType,
      sourceUnit: {
        unitType,
        centimetersPerMeter: CENTIMETERS_PER_METER,
        uniformScaleToMeters: unitScale,
      },
      normalConventionType: 'OpenGL',
    },
  };
  const { json, binary } = buildGLTF(groups, encodeOptions);
  const buffer = packGLB(json, binary);

  let vertexCount = 0;
  let triangleCount = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const primitive of converted) {
    vertexCount += primitive.positions.length;
    triangleCount += primitive.indices.length;
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], primitive.bounds.min[axis]);
      max[axis] = Math.max(max[axis], primitive.bounds.max[axis]);
    }
  }
  const bounds = computeBounds([
    [min[0], min[1], min[2]],
    [max[0], max[1], max[2]],
  ]);

  return {
    buffer,
    json,
    primitives: converted,
    stats: {
      vertexCount,
      triangleCount,
      primitiveCount: converted.length,
      bounds,
      materials: converted.map((primitive) => primitive.materialSlotIndex),
      collision: collectCollisionMetadata(options.meshMeta ?? null),
      unitType,
      unitScale,
      skippedPrimitiveCount: decoded.skippedPrimitiveCount,
      sanitizedComponentCount: decoded.sanitizedComponentCount,
    },
  };
}

/**
 * Normalise the Bundle's collision metadata block into the Maho mesh record shape.
 *
 * @param {object | null} meshMeta
 * @returns {object | null}
 */
export function collectCollisionMetadata(meshMeta) {
  if (meshMeta === null || typeof meshMeta !== 'object') {
    return null;
  }
  const collision = meshMeta.collision ?? null;
  if (collision === null || typeof collision !== 'object') {
    return null;
  }
  const boxExtent = collision.boxExtent ?? meshMeta.bounds?.boxExtent ?? null;
  return {
    collisionType: collision.collisionType ?? 'Unknown',
    hasComplexCollision: collision.hasComplexCollision === true,
    convexElementCount: Number.isInteger(collision.convexElementCount) ? collision.convexElementCount : 0,
    simpleCollisionBoxCount: Number.isInteger(collision.simpleCollisionBoxCount)
      ? collision.simpleCollisionBoxCount
      : 0,
    // `UBodySetup::bNeverNeedsCookedCollisionData` (`BodySetup.h:204-205`): the author declared this
    // mesh never needs cooked collision data. The Bundle exporter reads it, and `world_emitter.mjs`
    // turns it into `meshes[].isBackdrop`; a Bundle that predates the field means `false` (UE's default).
    neverNeedsCookedCollisionData: collision.neverNeedsCookedCollisionData === true,
    ...(Array.isArray(boxExtent) && boxExtent.length === 3
      ? { halfExtentMeters: [boxExtent[1] * 0.01, boxExtent[2] * 0.01, -boxExtent[0] * 0.01].map(Math.abs) }
      : {}),
  };
}

/**
 * Read and convert a `.glb` file.
 *
 * @param {string} filePath
 * @param {object} [options]
 * @returns {ReturnType<typeof convertUnrealGLB>}
 */
export function convertUnrealGLBFile(filePath, options = {}) {
  return convertUnrealGLB(readFileSync(filePath), options);
}

/**
 * Write converted geometry to a `.glb` file.
 *
 * @param {string} filePath
 * @param {Buffer} buffer
 */
export function writeGLBFile(filePath, buffer) {
  writeFileSync(filePath, buffer);
}
