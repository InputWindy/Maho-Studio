/**
 * Binary glTF 2.0 and Wavefront OBJ codecs.
 *
 * The glTF writer produces a self-contained `.glb` with one JSON chunk and one BIN chunk,
 * 4-byte alignment, deterministic accessor ordering, UNSIGNED_INT triangle indices and
 * optional COLOR_0 vertex colours. The reader accepts the same subset plus interleaved
 * buffer views and multi-primitive meshes.
 */

import { readFileSync, writeFileSync } from 'node:fs';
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

function normalizeMeshInput(mesh, meshIndex) {
  if (!mesh || typeof mesh !== 'object') {
    throw new TypeError(`Mesh ${meshIndex} must be an object`);
  }
  if (!Array.isArray(mesh.positions) || mesh.positions.length === 0) {
    throw new TypeError(`Mesh ${meshIndex} requires a non-empty positions array`);
  }
  const positions = mesh.positions.map((position, vertex) => {
    assertFiniteVector(position, 3, `positions[${vertex}]`);
    return [position[0], position[1], position[2]];
  });
  const normals = mesh.normals
    ? mesh.normals.map((normal, vertex) => {
        assertFiniteVector(normal, 3, `normals[${vertex}]`);
        return [normal[0], normal[1], normal[2]];
      })
    : null;
  const uvs = mesh.uvs
    ? mesh.uvs.map((uv, vertex) => {
        assertFiniteVector(uv, 2, `uvs[${vertex}]`);
        return [uv[0], uv[1]];
      })
    : null;
  const colors = mesh.colors
    ? mesh.colors.map((color, vertex) => {
        assertFiniteVector(color, 4, `colors[${vertex}]`);
        return [color[0], color[1], color[2], color[3]];
      })
    : null;
  if (normals && normals.length !== positions.length) {
    throw new RangeError(`Mesh ${meshIndex} normals length must equal positions length`);
  }
  if (uvs && uvs.length !== positions.length) {
    throw new RangeError(`Mesh ${meshIndex} uvs length must equal positions length`);
  }
  if (colors && colors.length !== positions.length) {
    throw new RangeError(`Mesh ${meshIndex} colors length must equal positions length`);
  }
  const indices = (mesh.indices ?? []).map((triangle, triangleIndex) => {
    if (!Array.isArray(triangle) || triangle.length !== 3) {
      throw new TypeError(`Mesh ${meshIndex} triangle ${triangleIndex} must have three indices`);
    }
    for (const index of triangle) {
      if (!Number.isInteger(index) || index < 0 || index >= positions.length) {
        throw new RangeError(`Mesh ${meshIndex} triangle ${triangleIndex} index ${index} is out of range`);
      }
    }
    return [triangle[0], triangle[1], triangle[2]];
  });
  if (indices.length === 0) {
    throw new RangeError(`Mesh ${meshIndex} requires at least one triangle`);
  }
  return {
    name: mesh.name ?? `Mesh_${meshIndex}`,
    positions,
    normals,
    uvs,
    colors,
    indices,
    material: mesh.material ?? null,
    extras: mesh.extras ?? null,
  };
}

function minMax(vectors) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const vector of vectors) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], vector[axis]);
      max[axis] = Math.max(max[axis], vector[axis]);
    }
  }
  return { min, max };
}

function appendAligned(bufferParts, byteLength) {
  const padding = pad4(byteLength);
  if (padding > 0) {
    bufferParts.push(Buffer.alloc(padding));
    byteLength += padding;
  }
  return byteLength;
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

function normalizeMeshGroups(meshes) {
  return meshes.map((mesh, meshIndex) => {
    if (!mesh || typeof mesh !== 'object') {
      throw new TypeError(`Mesh group ${meshIndex} must be an object`);
    }
    if (Array.isArray(mesh.primitives)) {
      if (mesh.primitives.length === 0) {
        throw new RangeError(`Mesh group ${meshIndex} has no primitives`);
      }
      const groupName = mesh.name ?? `Mesh_${meshIndex}`;
      return {
        name: groupName,
        extras: mesh.extras ?? null,
        primitives: mesh.primitives.map((primitive, primitiveIndex) =>
          normalizeMeshInput(
            {
              ...primitive,
              name: primitive.name ?? `${groupName}_Primitive_${primitiveIndex}`,
            },
            primitiveIndex,
          ),
        ),
      };
    }
    const normalized = normalizeMeshInput(mesh, meshIndex);
    return {
      name: normalized.name,
      extras: normalized.extras,
      primitives: [normalized],
    };
  });
}

function primitiveForMesh(mesh, addBufferView, addAccessor) {
  const attributes = {};
  const bounds = minMax(mesh.positions);
  const positionData = makeFloat32Buffer(mesh.positions.flat());
  const positionView = addBufferView(positionData, 34962);
  attributes.POSITION = addAccessor(
    positionView,
    GLTF_COMPONENT_TYPE.FLOAT,
    mesh.positions.length,
    'VEC3',
    bounds.min,
    bounds.max,
  );
  if (mesh.normals) {
    const normalView = addBufferView(makeFloat32Buffer(mesh.normals.flat()), 34962);
    attributes.NORMAL = addAccessor(
      normalView,
      GLTF_COMPONENT_TYPE.FLOAT,
      mesh.normals.length,
      'VEC3',
    );
  }
  if (mesh.uvs) {
    const uvView = addBufferView(makeFloat32Buffer(mesh.uvs.flat()), 34962);
    attributes.TEXCOORD_0 = addAccessor(
      uvView,
      GLTF_COMPONENT_TYPE.FLOAT,
      mesh.uvs.length,
      'VEC2',
    );
  }
  if (mesh.colors) {
    const colorView = addBufferView(makeFloat32Buffer(mesh.colors.flat()), 34962);
    attributes.COLOR_0 = addAccessor(
      colorView,
      GLTF_COMPONENT_TYPE.FLOAT,
      mesh.colors.length,
      'VEC4',
    );
  }
  const indexData = makeUInt32Buffer(mesh.indices.flat());
  const indexView = addBufferView(indexData, 34963);
  const indexAccessor = addAccessor(
    indexView,
    GLTF_COMPONENT_TYPE.UNSIGNED_INT,
    mesh.indices.length * 3,
    'SCALAR',
  );
  const primitive = { attributes, indices: indexAccessor, mode: 4 };
  if (mesh.material !== null) {
    primitive.material = mesh.material;
  }
  if (mesh.extras) {
    primitive.extras = mesh.extras;
  }
  return primitive;
}

/**
 * Convert one or more triangle meshes to a glTF document plus BIN payload.
 *
 * Each input entry may either be a single mesh or a group with a `primitives` array. A group
 * is emitted as one glTF mesh with multiple primitives, which is the representation used by
 * multi-material DCC assets.
 *
 * @param {Array<object>} meshes
 * @param {{ extras?: object, materials?: object[], generator?: string, assetExtras?: object }} [options]
 * @returns {{ json: object, binary: Buffer }}
 */
export function buildGLTF(meshes, options = {}) {
  if (!Array.isArray(meshes) || meshes.length === 0) {
    throw new TypeError('buildGLTF requires at least one mesh');
  }
  const groups = normalizeMeshGroups(meshes);
  const bufferParts = [];
  const bufferViews = [];
  const accessors = [];
  const gltfMeshes = [];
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
    byteLength = appendAligned(bufferParts, byteLength);
    return bufferViews.length - 1;
  };

  const addAccessor = (viewIndex, componentType, count, type, min, max) => {
    const accessor = {
      bufferView: viewIndex,
      componentType,
      count,
      type,
    };
    if (componentType === GLTF_COMPONENT_TYPE.FLOAT && type === 'VEC3' && min && max) {
      accessor.min = min;
      accessor.max = max;
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };

  for (const group of groups) {
    const primitives = group.primitives.map((mesh) => primitiveForMesh(mesh, addBufferView, addAccessor));
    gltfMeshes.push({
      name: group.name,
      primitives,
      extras: group.extras ?? undefined,
    });
  }

  const materials = options.materials ?? [
    {
      name: 'MahoDefaultPBR',
      pbrMetallicRoughness: {
        baseColorFactor: [0.8, 0.8, 0.8, 1],
        metallicFactor: 0,
        roughnessFactor: 0.5,
      },
      doubleSided: false,
    },
  ];

  const json = {
    asset: {
      version: '2.0',
      generator: options.generator ?? 'MahoStudio',
      ...(options.assetExtras ? { extras: options.assetExtras } : {}),
    },
    scene: 0,
    scenes: [{ name: 'MahoScene', nodes: groups.map((_, index) => index) }],
    nodes: groups.map((group, index) => ({
      name: group.name,
      mesh: index,
    })),
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
    ...(options.extras ? { extras: options.extras } : {}),
  };

  // Remove undefined members before canonical serialization.
  const clean = JSON.parse(JSON.stringify(json));
  return {
    json: clean,
    binary: Buffer.concat(bufferParts),
  };
}

/**
 * Pack a glTF JSON document and optional BIN payload into a Binary glTF 2.0 container.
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
  const jsonText = stringifyCanonical(json);
  const jsonRaw = Buffer.from(jsonText, 'utf8');
  const jsonPadding = pad4(jsonRaw.length);
  const jsonChunkData = Buffer.concat([jsonRaw, Buffer.alloc(jsonPadding, 0x20)]);
  const binPadding = pad4(binBuffer.length);
  const binChunkData = Buffer.concat([binBuffer, Buffer.alloc(binPadding, 0x00)]);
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
 * @returns {{ json: object, binary: Buffer, jsonChunk: Buffer }}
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
  let jsonChunk = null;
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
      jsonChunk = payload;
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
  return { json, binary, jsonChunk };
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
  for (let element = 0; element < accessor.count; element += 1) {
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

/**
 * Decode a `.glb` into plain triangle meshes. Every primitive becomes one mesh entry.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {{ json: object, meshes: object[], binary: Buffer }}
 */
export function decodeGLB(input) {
  const { json, binary } = unpackGLB(input);
  if (json.asset?.version !== '2.0') {
    throw new Error(`Unsupported glTF asset version ${json.asset?.version}`);
  }
  const meshes = [];
  const gltfMeshes = json.meshes ?? [];
  for (let meshIndex = 0; meshIndex < gltfMeshes.length; meshIndex += 1) {
    const gltfMesh = gltfMeshes[meshIndex];
    for (let primitiveIndex = 0; primitiveIndex < (gltfMesh.primitives ?? []).length; primitiveIndex += 1) {
      const primitive = gltfMesh.primitives[primitiveIndex];
      if (primitive.mode !== undefined && primitive.mode !== 4) {
        throw new Error(`Only triangle primitives are supported, got mode ${primitive.mode}`);
      }
      const positionAccessor = primitive.attributes?.POSITION;
      if (positionAccessor === undefined) {
        throw new Error('glTF primitive is missing POSITION');
      }
      const positions = readAccessor(json, binary, positionAccessor);
      const normals =
        primitive.attributes?.NORMAL !== undefined
          ? readAccessor(json, binary, primitive.attributes.NORMAL)
          : null;
      const uvs =
        primitive.attributes?.TEXCOORD_0 !== undefined
          ? readAccessor(json, binary, primitive.attributes.TEXCOORD_0)
          : null;
      const colors =
        primitive.attributes?.COLOR_0 !== undefined
          ? readAccessor(json, binary, primitive.attributes.COLOR_0).map((color) => {
              if (color.length === 3) {
                return [color[0], color[1], color[2], 1];
              }
              return color;
            })
          : null;
      let indices;
      if (primitive.indices !== undefined) {
        indices = readAccessor(json, binary, primitive.indices).map((entry) => entry[0]);
        if (indices.length % 3 !== 0) {
          throw new Error('glTF triangle index count is not divisible by three');
        }
      } else {
        indices = Array.from({ length: positions.length }, (_, index) => index);
      }
      const triangles = [];
      for (let index = 0; index < indices.length; index += 3) {
        triangles.push([indices[index], indices[index + 1], indices[index + 2]]);
      }
      meshes.push({
        name: gltfMesh.name ?? `Mesh_${meshIndex}`,
        meshIndex,
        primitiveIndex,
        materialIndex: primitive.material ?? null,
        positions,
        normals,
        uvs,
        colors,
        indices: triangles,
        extras: gltfMesh.extras ?? null,
      });
    }
  }
  return { json, meshes, binary };
}

/**
 * Build and pack a `.glb` from one or more meshes.
 *
 * @param {object | object[]} meshes
 * @param {object} [options]
 * @returns {Buffer}
 */
export function encodeGLB(meshes, options = {}) {
  const list = Array.isArray(meshes) ? meshes : [meshes];
  const { json, binary } = buildGLTF(list, options);
  return packGLB(json, binary);
}

/**
 * Read and decode a `.glb` file.
 *
 * @param {string} filePath
 * @returns {ReturnType<typeof decodeGLB>}
 */
export function readGLB(filePath) {
  return decodeGLB(readFileSync(filePath));
}

/**
 * Encode and write a `.glb` file.
 *
 * @param {string} filePath
 * @param {object | object[]} meshes
 * @param {object} [options]
 */
export function writeGLB(filePath, meshes, options = {}) {
  writeFileSync(filePath, encodeGLB(meshes, options));
}

function parseFaceToken(token, counts) {
  const parts = token.split('/');
  const resolve = (raw, count, label) => {
    if (raw === undefined || raw === '') {
      return null;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed === 0) {
      throw new Error(`Invalid OBJ ${label} index "${raw}"`);
    }
    const resolved = parsed > 0 ? parsed - 1 : count + parsed;
    if (resolved < 0 || resolved >= count) {
      throw new Error(`OBJ ${label} index "${raw}" is out of range`);
    }
    return resolved;
  };
  return {
    position: resolve(parts[0], counts.positions, 'position'),
    uv: resolve(parts[1], counts.uvs, 'uv'),
    normal: resolve(parts[2], counts.normals, 'normal'),
  };
}

/**
 * Parse a Wavefront OBJ string into one triangle mesh. Polygons are fan-triangulated.
 * Multiple `o`/`g` sections are merged while preserving global OBJ indices.
 *
 * @param {string} text
 * @returns {{ name: string, positions: number[][], normals: number[][] | null, uvs: number[][] | null, indices: number[][], objectNames: string[] }}
 */
export function parseOBJ(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseOBJ requires text');
  }
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const objectNames = [];
  const vertexKeyToIndex = new Map();
  const outputPositions = [];
  const outputNormals = [];
  const outputUvs = [];
  let hasNormals = false;
  let hasUvs = false;
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line.length === 0) {
      continue;
    }
    const parts = line.split(/\s+/);
    const keyword = parts[0];
    if (keyword === 'v') {
      if (parts.length < 4) {
        throw new Error('OBJ vertex requires three coordinates');
      }
      positions.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (keyword === 'vn') {
      if (parts.length < 4) {
        throw new Error('OBJ normal requires three coordinates');
      }
      normals.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (keyword === 'vt') {
      if (parts.length < 3) {
        throw new Error('OBJ texture coordinate requires two coordinates');
      }
      uvs.push([Number(parts[1]), Number(parts[2])]);
    } else if (keyword === 'f') {
      if (parts.length < 4) {
        throw new Error('OBJ face requires at least three vertices');
      }
      const counts = { positions: positions.length, uvs: uvs.length, normals: normals.length };
      const corners = parts.slice(1).map((token) => parseFaceToken(token, counts));
      const localIndices = corners.map((corner) => {
        const key = `${corner.position}/${corner.uv ?? ''}/${corner.normal ?? ''}`;
        if (vertexKeyToIndex.has(key)) {
          return vertexKeyToIndex.get(key);
        }
        const outputIndex = outputPositions.length;
        outputPositions.push(positions[corner.position]);
        if (corner.uv !== null) {
          hasUvs = true;
          outputUvs[outputIndex] = uvs[corner.uv];
        }
        if (corner.normal !== null) {
          hasNormals = true;
          outputNormals[outputIndex] = normals[corner.normal];
        }
        vertexKeyToIndex.set(key, outputIndex);
        return outputIndex;
      });
      for (let index = 1; index + 1 < localIndices.length; index += 1) {
        indices.push([localIndices[0], localIndices[index], localIndices[index + 1]]);
      }
    } else if (keyword === 'o' || keyword === 'g') {
      const name = parts.slice(1).join(' ').trim();
      if (name.length > 0) {
        objectNames.push(name);
      }
    }
  }
  if (positions.length === 0 || indices.length === 0) {
    throw new Error('OBJ contains no triangle faces');
  }
  if (hasUvs) {
    for (let index = 0; index < outputPositions.length; index += 1) {
      if (!outputUvs[index]) {
        outputUvs[index] = [0, 0];
      }
    }
  }
  if (hasNormals) {
    for (let index = 0; index < outputPositions.length; index += 1) {
      if (!outputNormals[index]) {
        outputNormals[index] = [0, 1, 0];
      }
    }
  }
  return {
    name: objectNames[0] ?? 'OBJMesh',
    positions: outputPositions,
    normals: hasNormals ? outputNormals : null,
    uvs: hasUvs ? outputUvs : null,
    indices,
    objectNames,
  };
}

function formatNumber(value) {
  if (!Number.isFinite(value)) {
    throw new TypeError('OBJ emitter received a non-finite number');
  }
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Emit a deterministic Wavefront OBJ string.
 *
 * @param {object} mesh
 * @param {{ objectName?: string, header?: string }} [options]
 * @returns {string}
 */
export function emitOBJ(mesh, options = {}) {
  if (!mesh || !Array.isArray(mesh.positions) || !Array.isArray(mesh.indices)) {
    throw new TypeError('emitOBJ requires a mesh with positions and indices');
  }
  const lines = [];
  const header = options.header ?? 'Maho Asset Foundry OBJ';
  lines.push(`# ${header}`);
  lines.push(`o ${options.objectName ?? mesh.name ?? 'MahoMesh'}`);
  for (const position of mesh.positions) {
    lines.push(`v ${formatNumber(position[0])} ${formatNumber(position[1])} ${formatNumber(position[2])}`);
  }
  if (mesh.uvs) {
    for (const uv of mesh.uvs) {
      lines.push(`vt ${formatNumber(uv[0])} ${formatNumber(uv[1])}`);
    }
  }
  if (mesh.normals) {
    for (const normal of mesh.normals) {
      lines.push(`vn ${formatNumber(normal[0])} ${formatNumber(normal[1])} ${formatNumber(normal[2])}`);
    }
  }
  for (const triangle of mesh.indices) {
    const corners = triangle.map((index) => {
      const vertex = index + 1;
      if (mesh.uvs && mesh.normals) {
        return `${vertex}/${vertex}/${vertex}`;
      }
      if (mesh.uvs) {
        return `${vertex}/${vertex}`;
      }
      if (mesh.normals) {
        return `${vertex}//${vertex}`;
      }
      return String(vertex);
    });
    lines.push(`f ${corners.join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param {string} filePath
 */
export function readOBJFile(filePath) {
  return parseOBJ(readFileSync(filePath, 'utf8'));
}

/**
 * @param {string} filePath
 * @param {object} mesh
 * @param {object} [options]
 */
export function writeOBJFile(filePath, mesh, options = {}) {
  writeFileSync(filePath, emitOBJ(mesh, options));
}
