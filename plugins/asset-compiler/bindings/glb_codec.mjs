// C17 — glTF 2.0 / GLB binary codec.
//
// Two jobs, deliberately in one module because they must agree bit for bit:
//
//   read    parse the container (JSON chunk + BIN chunk), decode every accessor
//           at its real component width, and expand each triangle into an
//           explicit corner stream. The expansion is the point: two files whose
//           *container* bytes differ (UINT16 versus UINT32 indices, a different
//           bufferView order, an interleaved stride) decode to the same corner
//           stream, so geometry can be compared as geometry instead of as bytes.
//
//   write   rebuild a packed GLB on top of a source document: image bytes are
//           appended to the BIN chunk, and materials/samplers/textures are
//           regenerated from an explicit description. Nothing else in the
//           document is touched, which is what makes "the rebuilt asset is
//           geometrically the source asset" checkable rather than asserted.
//
// Everything here is deterministic and side effect free: no file system, no
// environment, no clock. Node 24 built-ins only (`node:crypto` is used for the
// image identity key that lets the writer reuse one bufferView for one image).

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

export const GLB_MAGIC = 0x46546c67; // "glTF" as a little-endian uint32
export const GLB_MAGIC_TEXT = 'glTF';
export const GLB_VERSION = 2;
export const GLB_HEADER_BYTES = 12;
export const GLB_CHUNK_HEADER_BYTES = 8;
export const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
export const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
export const CHUNK_TYPE_NAMES = { [CHUNK_TYPE_JSON]: 'Json', [CHUNK_TYPE_BIN]: 'Bin' };

export const COMPONENT_TYPE_CODES = Object.freeze({
  BYTE: 5120,
  UNSIGNED_BYTE: 5121,
  SHORT: 5122,
  UNSIGNED_SHORT: 5123,
  UNSIGNED_INT: 5125,
  FLOAT: 5126,
});

/** Every component type a glTF 2.0 accessor may use, with its decode description. */
export const COMPONENT_TYPE_INFO = Object.freeze({
  5120: Object.freeze({ name: 'BYTE', widthBytes: 1, normalizedMax: 127, integer: true }),
  5121: Object.freeze({ name: 'UNSIGNED_BYTE', widthBytes: 1, normalizedMax: 255, integer: true }),
  5122: Object.freeze({ name: 'SHORT', widthBytes: 2, normalizedMax: 32767, integer: true }),
  5123: Object.freeze({ name: 'UNSIGNED_SHORT', widthBytes: 2, normalizedMax: 65535, integer: true }),
  5125: Object.freeze({ name: 'UNSIGNED_INT', widthBytes: 4, normalizedMax: 4294967295, integer: true }),
  5126: Object.freeze({ name: 'FLOAT', widthBytes: 4, normalizedMax: null, integer: false }),
});

/** The three index widths the specification allows, and the width a mesh may omit. */
export const INDEX_COMPONENT_TYPES = Object.freeze([5121, 5123, 5125]);
export const INDEX_WIDTH_BYTES = Object.freeze({ 5121: 1, 5123: 2, 5125: 4 });

export const ACCESSOR_TYPE_COMPONENTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

export const PRIMITIVE_MODES = Object.freeze({
  POINTS: 0,
  LINES: 1,
  LINE_LOOP: 2,
  LINE_STRIP: 3,
  TRIANGLES: 4,
  TRIANGLE_STRIP: 5,
  TRIANGLE_FAN: 6,
});
export const PRIMITIVE_MODE_NAMES = Object.freeze({
  0: 'POINTS',
  1: 'LINES',
  2: 'LINE_LOOP',
  3: 'LINE_STRIP',
  4: 'TRIANGLES',
  5: 'TRIANGLE_STRIP',
  6: 'TRIANGLE_FAN',
});

export const SAMPLER_FILTERS = Object.freeze({
  NEAREST: 9728,
  LINEAR: 9729,
  NEAREST_MIPMAP_NEAREST: 9984,
  LINEAR_MIPMAP_NEAREST: 9985,
  NEAREST_MIPMAP_LINEAR: 9986,
  LINEAR_MIPMAP_LINEAR: 9987,
});
export const SAMPLER_FILTER_CODES = Object.freeze([9728, 9729, 9984, 9985, 9986, 9987]);
export const SAMPLER_WRAPS = Object.freeze({ REPEAT: 10497, CLAMP_TO_EDGE: 33071, MIRRORED_REPEAT: 33648 });
export const SAMPLER_WRAP_CODES = Object.freeze([10497, 33071, 33648]);

export const ALPHA_MODES = Object.freeze(['OPAQUE', 'MASK', 'BLEND']);
export const TEXTURE_CHANNEL_ATTRIBUTE = Object.freeze({
  BaseColor: 'baseColorTexture',
  MetallicRoughness: 'metallicRoughnessTexture',
  Normal: 'normalTexture',
  Occlusion: 'occlusionTexture',
  Emissive: 'emissiveTexture',
});

const TEXTURE_COORDINATE_ATTRIBUTE = /^TEXCOORD_(\d+)$/;

// ---------------------------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------------------------

export class GlbCodecError extends TypeError {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'GlbCodecError';
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, message, detail = null) {
  throw new GlbCodecError(code, message, detail);
}

function isBytes(value) {
  return value instanceof Uint8Array || value instanceof ArrayBuffer;
}

function toBytes(value, label = 'input') {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  fail('GlbBytes', `${label} must be a Uint8Array or an ArrayBuffer`);
  return null;
}

function requireInteger(value, label) {
  if (!Number.isSafeInteger(value)) fail('GlbInteger', `${label} must be a safe integer`);
  return value;
}

function roundUpTo4(value) {
  return (value + 3) & ~3;
}

function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

// ---------------------------------------------------------------------------------------------
// Container: parse
// ---------------------------------------------------------------------------------------------

/**
 * Parse a GLB container.
 *
 * The three header words are `magic`, `version`, `length`, and `length` is
 * cross-checked against the byte array: a truncated download or a file with a
 * trailing fragment is rejected here instead of surfacing later as a mysterious
 * accessor overrun.
 */
export function parseGlb(input) {
  const bytes = toBytes(input);
  if (bytes.byteLength < GLB_HEADER_BYTES) {
    fail('GlbTruncated', `a GLB needs at least ${GLB_HEADER_BYTES} header bytes, received ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    fail('GlbMagic', `the container does not start with "${GLB_MAGIC_TEXT}"`);
  }
  const version = view.getUint32(4, true);
  if (version !== GLB_VERSION) {
    fail('GlbVersion', `only GLB version ${GLB_VERSION} is supported, the container declares ${version}`);
  }
  const declaredLength = view.getUint32(8, true);
  if (declaredLength !== bytes.byteLength) {
    fail(
      'GlbLength',
      `the header declares ${declaredLength} bytes but the container holds ${bytes.byteLength}`,
      { declaredLength, byteLength: bytes.byteLength },
    );
  }

  const chunks = [];
  let jsonChunk = null;
  let binChunk = null;
  let offset = GLB_HEADER_BYTES;
  while (offset < bytes.byteLength) {
    if (offset + GLB_CHUNK_HEADER_BYTES > bytes.byteLength) {
      fail('GlbTruncated', `a chunk header at offset ${offset} is truncated`);
    }
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    if (chunkLength % 4 !== 0) {
      fail('GlbChunkAlignment', `the chunk at offset ${offset} has a ${chunkLength}-byte payload, which is not 4-byte aligned`);
    }
    const dataOffset = offset + GLB_CHUNK_HEADER_BYTES;
    if (dataOffset + chunkLength > bytes.byteLength) {
      fail('GlbTruncated', `the chunk at offset ${offset} declares ${chunkLength} bytes past the end of the container`);
    }
    const payload = bytes.subarray(dataOffset, dataOffset + chunkLength);
    const entry = {
      chunkIndex: chunks.length,
      chunkTypeName: CHUNK_TYPE_NAMES[chunkType] ?? `Unknown(${chunkType})`,
      chunkTypeCode: chunkType,
      byteLength: chunkLength,
      byteOffset: dataOffset,
    };
    chunks.push(entry);
    if (chunkType === CHUNK_TYPE_JSON) {
      if (jsonChunk !== null) fail('GlbJsonChunk', 'a GLB may carry exactly one JSON chunk');
      jsonChunk = entry;
      entry.text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    } else if (chunkType === CHUNK_TYPE_BIN) {
      if (binChunk !== null) fail('GlbBinChunk', 'a GLB may carry at most one BIN chunk');
      if (chunks.length !== 2) fail('GlbBinChunk', 'the BIN chunk must directly follow the JSON chunk');
      binChunk = entry;
      entry.bytes = payload;
    }
    offset = dataOffset + chunkLength;
  }
  if (jsonChunk === null) fail('GlbJsonChunk', 'the first chunk of a GLB must be the JSON chunk');
  if (chunks[0] !== jsonChunk) fail('GlbJsonChunk', 'the JSON chunk must be the first chunk');

  let document;
  try {
    document = JSON.parse(jsonChunk.text.replace(/[\u0000\s]+$/u, ''));
  } catch (error) {
    fail('GlbJsonParse', `the JSON chunk does not parse: ${error.message}`);
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    fail('GlbJsonShape', 'the JSON chunk must hold a glTF object');
  }
  const assetVersion = document.asset && typeof document.asset.version === 'string' ? document.asset.version : null;
  if (assetVersion === null || !/^2(\.\d+)?$/.test(assetVersion)) {
    fail('GltfVersion', `only glTF 2.x is supported, the document declares asset.version ${JSON.stringify(assetVersion)}`);
  }

  return {
    bytes,
    byteLength: bytes.byteLength,
    header: { magic, magicText: GLB_MAGIC_TEXT, version, declaredLength },
    chunks,
    document,
    binary: binChunk === null ? null : binChunk.bytes,
    binaryByteLength: binChunk === null ? 0 : binChunk.byteLength,
    jsonByteLength: jsonChunk.byteLength,
    contentDigest: digestOfBytes(bytes),
  };
}

// ---------------------------------------------------------------------------------------------
// Buffers and accessors
// ---------------------------------------------------------------------------------------------

function decodeDataUri(uri) {
  const marker = ';base64,';
  const index = uri.indexOf(marker);
  if (!uri.startsWith('data:') || index === -1) {
    fail('BufferExternalUnsupported', 'only the GLB BIN chunk and base64 data URIs are supported; an external buffer is not');
  }
  return new Uint8Array(Buffer.from(uri.slice(index + marker.length), 'base64'));
}

/** Resolve `buffers[index]` to bytes, without ever touching the file system. */
export function resolveBuffer(parsed, bufferIndex) {
  const buffers = parsed.document.buffers;
  if (!Array.isArray(buffers) || bufferIndex >= buffers.length) {
    fail('BufferMissing', `the document declares no buffer ${bufferIndex}`);
  }
  const buffer = buffers[bufferIndex];
  if (typeof buffer.uri === 'string') return decodeDataUri(buffer.uri);
  if (bufferIndex === 0 && parsed.binary !== null) return parsed.binary;
  fail('BufferExternalUnsupported', `buffer ${bufferIndex} has no in-container payload`);
  return null;
}

function readComponent(view, offset, componentType) {
  switch (componentType) {
    case 5120:
      return view.getInt8(offset);
    case 5121:
      return view.getUint8(offset);
    case 5122:
      return view.getInt16(offset, true);
    case 5123:
      return view.getUint16(offset, true);
    case 5125:
      return view.getUint32(offset, true);
    case 5126:
      return view.getFloat32(offset, true);
    default:
      fail('AccessorComponentType', `component type ${componentType} is not part of glTF 2.0`);
      return 0;
  }
}

/**
 * Decode one accessor into a Float64Array of `count * components` values.
 *
 * Interleaving (`bufferView.byteStride`) and a non-zero `accessor.byteOffset`
 * are both honoured, and every read is bounds checked against the bufferView so
 * a corrupt file reports `AccessorOverrun` instead of reading a neighbouring
 * accessor's bytes. Normalised integer accessors are scaled exactly once, here,
 * so downstream code never sees two encodings of the same value.
 */
export function decodeAccessor(parsed, accessorIndex) {
  const document = parsed.document;
  const accessors = document.accessors;
  if (!Array.isArray(accessors) || accessorIndex >= accessors.length) {
    fail('AccessorMissing', `the document declares no accessor ${accessorIndex}`);
  }
  const accessor = accessors[accessorIndex];
  const count = requireInteger(accessor.count, `accessors[${accessorIndex}].count`);
  if (count < 0) fail('AccessorCount', `accessors[${accessorIndex}].count must not be negative`);
  const type = accessor.type;
  const components = ACCESSOR_TYPE_COMPONENTS[type];
  if (components === undefined) fail('AccessorType', `accessors[${accessorIndex}].type ${JSON.stringify(type)} is not part of glTF 2.0`);
  const componentType = accessor.componentType;
  const info = COMPONENT_TYPE_INFO[componentType];
  if (info === undefined) {
    fail('AccessorComponentType', `accessors[${accessorIndex}].componentType ${JSON.stringify(componentType)} is not part of glTF 2.0`);
  }
  if (accessor.sparse !== undefined) {
    fail('AccessorSparseUnsupported', `accessors[${accessorIndex}] is sparse, which this codec does not decode`);
  }
  const normalized = accessor.normalized === true;
  const values = new Float64Array(count * components);

  if (accessor.bufferView === undefined) {
    // A viewless accessor is by definition all zeros; normalisation then maps
    // a signed type to 0 as well, so no special case is needed below.
    return {
      accessorIndex,
      count,
      components,
      type,
      componentType,
      componentTypeName: info.name,
      normalized,
      values,
      byteStride: 0,
      interleaved: false,
      viewless: true,
    };
  }

  const bufferViews = document.bufferViews;
  const bufferViewIndex = accessor.bufferView;
  if (!Array.isArray(bufferViews) || bufferViewIndex >= bufferViews.length) {
    fail('BufferViewMissing', `accessors[${accessorIndex}] references bufferView ${bufferViewIndex}, which does not exist`);
  }
  const bufferView = bufferViews[bufferViewIndex];
  const buffer = resolveBuffer(parsed, bufferView.buffer ?? 0);
  const viewBase = bufferView.byteOffset ?? 0;
  const viewLength = requireInteger(bufferView.byteLength, `bufferViews[${bufferViewIndex}].byteLength`);
  if (viewBase + viewLength > buffer.byteLength) {
    fail(
      'BufferViewOverrun',
      `bufferView ${bufferViewIndex} spans ${viewBase}..${viewBase + viewLength} of a ${buffer.byteLength}-byte buffer`,
    );
  }
  const elementBytes = info.widthBytes * components;
  const declaredStride = bufferView.byteStride ?? 0;
  const stride = declaredStride === 0 ? elementBytes : declaredStride;
  if (declaredStride !== 0 && declaredStride < elementBytes) {
    fail('BufferViewStride', `bufferView ${bufferViewIndex} declares a ${declaredStride}-byte stride below its ${elementBytes}-byte element`);
  }
  if (count > 0) {
    const required = (count - 1) * stride + elementBytes;
    if (required > viewLength) {
      fail(
        'AccessorOverrun',
        `accessors[${accessorIndex}] needs ${required} bytes inside a ${viewLength}-byte bufferView`,
      );
    }
  }
  const accessorOffset = accessor.byteOffset ?? 0;
  if (accessorOffset + (count === 0 ? 0 : (count - 1) * stride + elementBytes) > viewLength) {
    fail('AccessorOverrun', `accessors[${accessorIndex}].byteOffset ${accessorOffset} pushes the accessor past its bufferView`);
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const base = viewBase + accessorOffset;
  const divisor = info.normalizedMax;
  for (let element = 0; element < count; element += 1) {
    const elementOffset = base + element * stride;
    for (let component = 0; component < components; component += 1) {
      const raw = readComponent(view, elementOffset + component * info.widthBytes, componentType);
      let value = raw;
      if (normalized && divisor !== null) {
        // The specification's exact clamp: signed types clamp at -1.
        value = raw / divisor;
        if (value < -1) value = -1;
      }
      values[element * components + component] = value;
    }
  }

  return {
    accessorIndex,
    count,
    components,
    type,
    componentType,
    componentTypeName: info.name,
    normalized,
    values,
    byteStride: stride,
    interleaved: declaredStride !== 0 && declaredStride !== elementBytes,
    viewless: false,
  };
}

/** Decode a primitive's index accessor, or synthesise the trivial index list. */
export function decodeIndices(parsed, primitive, vertexCount) {
  if (primitive.indices === undefined) {
    const indices = new Uint32Array(vertexCount);
    for (let index = 0; index < vertexCount; index += 1) indices[index] = index;
    return {
      indexed: false,
      indexComponentType: null,
      indexComponentTypeName: null,
      indexWidthBytes: 0,
      indices,
      accessorIndex: null,
    };
  }
  const decoded = decodeAccessor(parsed, primitive.indices);
  if (decoded.components !== 1) {
    fail('IndexAccessorType', `primitive indices must be SCALAR, accessor ${primitive.indices} is ${decoded.type}`);
  }
  if (!INDEX_COMPONENT_TYPES.includes(decoded.componentType)) {
    fail(
      'IndexComponentType',
      `primitive indices must be UNSIGNED_BYTE, UNSIGNED_SHORT or UNSIGNED_INT, accessor ${primitive.indices} is ${decoded.componentTypeName}`,
    );
  }
  const indices = new Uint32Array(decoded.count);
  for (let index = 0; index < decoded.count; index += 1) {
    const value = decoded.values[index];
    if (!Number.isInteger(value) || value < 0 || value >= vertexCount) {
      fail(
        'IndexOutOfRange',
        `accessor ${primitive.indices} index ${index} is ${value}, outside the ${vertexCount}-vertex primitive`,
      );
    }
    indices[index] = value;
  }
  return {
    indexed: true,
    indexComponentType: decoded.componentType,
    indexComponentTypeName: decoded.componentTypeName,
    indexWidthBytes: INDEX_WIDTH_BYTES[decoded.componentType],
    indices,
    accessorIndex: primitive.indices,
  };
}

// ---------------------------------------------------------------------------------------------
// Geometry decoding
// ---------------------------------------------------------------------------------------------

function collectTexCoordAttributes(attributes) {
  const found = [];
  for (const [name, accessorIndex] of Object.entries(attributes)) {
    const match = TEXTURE_COORDINATE_ATTRIBUTE.exec(name);
    if (match === null) continue;
    found.push({ channel: Number(match[1]), attributeName: name, accessorIndex });
  }
  found.sort((left, right) => left.channel - right.channel);
  for (let index = 0; index < found.length; index += 1) {
    if (found[index].channel !== index) {
      fail(
        'UvChannelGap',
        `the primitive declares TEXCOORD_${found[index].channel} without TEXCOORD_${index}; channels must be contiguous`,
      );
    }
  }
  return found;
}

/** Expand a strip or a fan into the same triangle list a TRIANGLES primitive uses. */
function triangulate(indices, modeName) {
  const triangles = [];
  if (modeName === 'TRIANGLES') {
    if (indices.length % 3 !== 0) {
      fail('PrimitiveIndexCount', `a TRIANGLES primitive needs a multiple of three indices, received ${indices.length}`);
    }
    for (let index = 0; index < indices.length; index += 3) triangles.push([indices[index], indices[index + 1], indices[index + 2]]);
    return triangles;
  }
  if (modeName === 'TRIANGLE_STRIP') {
    for (let index = 0; index + 2 < indices.length; index += 1) {
      // Even triangles keep the winding, odd ones flip it; both are the
      // specification's rule, not a tolerance.
      if (index % 2 === 0) triangles.push([indices[index], indices[index + 1], indices[index + 2]]);
      else triangles.push([indices[index + 1], indices[index], indices[index + 2]]);
    }
    return triangles;
  }
  if (modeName === 'TRIANGLE_FAN') {
    for (let index = 1; index + 1 < indices.length; index += 1) {
      triangles.push([indices[0], indices[index], indices[index + 1]]);
    }
    return triangles;
  }
  // Points and lines carry no triangle. They are reported with a zero triangle
  // count rather than being folded into a fan, so a caller comparing geometry
  // sees that the two files do not even agree about what they contain.
  return triangles;
}

function decodePrimitiveGeometry(parsed, meshIndex, primitiveIndex, primitive) {
  const attributes = primitive.attributes;
  if (attributes === null || typeof attributes !== 'object') {
    fail('PrimitiveAttributes', `meshes[${meshIndex}].primitives[${primitiveIndex}] declares no attributes`);
  }
  if (attributes.POSITION === undefined) {
    fail('MissingPositionAttribute', `meshes[${meshIndex}].primitives[${primitiveIndex}] has no POSITION attribute`);
  }
  const modeCode = primitive.mode === undefined ? PRIMITIVE_MODES.TRIANGLES : primitive.mode;
  const modeName = PRIMITIVE_MODE_NAMES[modeCode];
  if (modeName === undefined) fail('PrimitiveMode', `primitive mode ${JSON.stringify(modeCode)} is not part of glTF 2.0`);

  const position = decodeAccessor(parsed, attributes.POSITION);
  if (position.type !== 'VEC3') fail('AttributeType', `POSITION must be VEC3, accessor ${attributes.POSITION} is ${position.type}`);
  const vertexCount = position.count;
  const normal = attributes.NORMAL === undefined ? null : decodeAccessor(parsed, attributes.NORMAL);
  if (normal !== null && (normal.type !== 'VEC3' || normal.count !== vertexCount)) {
    fail('AttributeCountMismatch', `NORMAL on meshes[${meshIndex}].primitives[${primitiveIndex}] must be VEC3 with ${vertexCount} elements`);
  }
  const uvAttributes = collectTexCoordAttributes(attributes);
  const uvSets = uvAttributes.map((entry) => {
    const decoded = decodeAccessor(parsed, entry.accessorIndex);
    if (decoded.type !== 'VEC2' || decoded.count !== vertexCount) {
      fail(
        'AttributeCountMismatch',
        `${entry.attributeName} on meshes[${meshIndex}].primitives[${primitiveIndex}] must be VEC2 with ${vertexCount} elements`,
      );
    }
    return { channel: entry.channel, attributeName: entry.attributeName, decoded };
  });

  const indexInfo = decodeIndices(parsed, primitive, vertexCount);
  const triangles = triangulate(indexInfo.indices, modeName);
  const cornerCount = triangles.length * 3;

  // The decoded geometry is a flat corner stream: three corners per triangle,
  // in triangle order. Everything that can differ between two containers but
  // not between two meshes (index width, stride, bufferView placement,
  // vertex sharing) has already been erased at this point.
  const positions = new Float64Array(cornerCount * 3);
  const normals = normal === null ? null : new Float64Array(cornerCount * 3);
  const uvChannels = uvSets.map((entry) => ({
    channel: entry.channel,
    attributeName: entry.attributeName,
    values: new Float64Array(cornerCount * 2),
  }));
  for (let triangle = 0; triangle < triangles.length; triangle += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = triangles[triangle][corner];
      const target = triangle * 3 + corner;
      positions[target * 3] = position.values[vertex * 3];
      positions[target * 3 + 1] = position.values[vertex * 3 + 1];
      positions[target * 3 + 2] = position.values[vertex * 3 + 2];
      if (normals !== null) {
        normals[target * 3] = normal.values[vertex * 3];
        normals[target * 3 + 1] = normal.values[vertex * 3 + 1];
        normals[target * 3 + 2] = normal.values[vertex * 3 + 2];
      }
      for (let channelIndex = 0; channelIndex < uvSets.length; channelIndex += 1) {
        const source = uvSets[channelIndex].decoded.values;
        uvChannels[channelIndex].values[target * 2] = source[vertex * 2];
        uvChannels[channelIndex].values[target * 2 + 1] = source[vertex * 2 + 1];
      }
    }
  }

  const materialIndex = primitive.material === undefined ? null : primitive.material;
  const mesh = parsed.document.meshes[meshIndex];
  return {
    meshIndex,
    meshName: typeof mesh.name === 'string' ? mesh.name : `mesh_${meshIndex}`,
    primitiveIndex,
    modeCode,
    modeType: modeName,
    materialIndex,
    sharedVertexCount: vertexCount,
    triangleCount: triangles.length,
    cornerCount,
    positions,
    normals,
    uvChannels,
    hasNormals: normals !== null,
    sourceIndexType: {
      indexed: indexInfo.indexed,
      indexComponentType: indexInfo.indexComponentType,
      indexComponentTypeName: indexInfo.indexComponentTypeName,
      indexWidthBytes: indexInfo.indexWidthBytes,
    },
    attributes: {
      positionAccessor: attributes.POSITION,
      normalAccessor: attributes.NORMAL ?? null,
      uvAccessors: uvAttributes.map((entry) => ({ channel: entry.channel, accessorIndex: entry.accessorIndex })),
    },
  };
}

/**
 * Decode every mesh primitive of a parsed document into corner streams.
 *
 * Non-triangular primitives (points, lines) keep their mode and report zero
 * triangles instead of being silently dropped: a caller comparing geometry must
 * be able to see that the two files disagree about what they even contain.
 */
export function decodeDocumentGeometry(parsed) {
  const meshes = parsed.document.meshes ?? [];
  const primitives = [];
  const diagnostics = [];
  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex += 1) {
    const mesh = meshes[meshIndex];
    const meshPrimitives = mesh.primitives ?? [];
    for (let primitiveIndex = 0; primitiveIndex < meshPrimitives.length; primitiveIndex += 1) {
      const decoded = decodePrimitiveGeometry(parsed, meshIndex, primitiveIndex, meshPrimitives[primitiveIndex]);
      if (decoded.triangleCount === 0) {
        diagnostics.push({
          code: 'NonTriangularPrimitive',
          severityType: 'Warning',
          message: `meshes[${meshIndex}].primitives[${primitiveIndex}] is ${decoded.modeType} and contributes no triangle`,
        });
      }
      primitives.push(decoded);
    }
  }
  const uvChannelSet = new Set();
  const materialSlots = new Set();
  let triangleCount = 0;
  for (const primitive of primitives) {
    triangleCount += primitive.triangleCount;
    for (const uv of primitive.uvChannels) uvChannelSet.add(uv.channel);
    if (primitive.materialIndex !== null) materialSlots.add(primitive.materialIndex);
  }
  return {
    meshCount: meshes.length,
    primitiveCount: primitives.length,
    triangleCount,
    primitives,
    uvChannels: [...uvChannelSet].sort((left, right) => left - right),
    materialSlots: [...materialSlots].sort((left, right) => left - right),
    diagnostics,
  };
}

/** Parse a GLB and decode its geometry in one call. */
export function decodeGlbGeometry(input) {
  const parsed = parseGlb(input);
  return { parsed, geometry: decodeDocumentGeometry(parsed) };
}

/** The UV channels a given material slot is used with, read from the mesh side. */
export function uvChannelsByMaterial(geometry) {
  const table = new Map();
  for (const primitive of geometry.primitives) {
    if (primitive.materialIndex === null) continue;
    const set = table.get(primitive.materialIndex) ?? new Set();
    for (const uv of primitive.uvChannels) set.add(uv.channel);
    table.set(primitive.materialIndex, set);
  }
  const result = {};
  for (const [materialIndex, set] of [...table.entries()].sort((left, right) => left[0] - right[0])) {
    result[materialIndex] = [...set].sort((left, right) => left - right);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Geometry comparison
// ---------------------------------------------------------------------------------------------

const MAX_REPORTED_DIFFERENCES = 32;

function newDifferenceState() {
  return { count: 0, entries: [], truncated: false };
}

function reportDifference(state, entry) {
  state.count += 1;
  if (state.entries.length < MAX_REPORTED_DIFFERENCES) state.entries.push(entry);
  else state.truncated = true;
}

function comparePrimitiveOrdered(state, epsilon, expected, actual) {
  const positionCount = Math.min(expected.positions.length, actual.positions.length);
  for (let index = 0; index < positionCount; index += 1) {
    const difference = Math.abs(expected.positions[index] - actual.positions[index]);
    if (difference > epsilon) {
      reportDifference(state, {
        code: 'VertexPositionMismatch',
        primitiveIndex: expected.primitiveIndex,
        cornerIndex: Math.floor(index / 3),
        axis: index % 3,
        expected: expected.positions[index],
        actual: actual.positions[index],
        difference,
      });
    }
  }
  if (expected.hasNormals !== actual.hasNormals) {
    reportDifference(state, {
      code: 'NormalPresenceMismatch',
      primitiveIndex: expected.primitiveIndex,
      expected: expected.hasNormals,
      actual: actual.hasNormals,
    });
  } else if (expected.hasNormals) {
    const normalCount = Math.min(expected.normals.length, actual.normals.length);
    for (let index = 0; index < normalCount; index += 1) {
      const difference = Math.abs(expected.normals[index] - actual.normals[index]);
      if (difference > epsilon) {
        reportDifference(state, {
          code: 'VertexNormalMismatch',
          primitiveIndex: expected.primitiveIndex,
          cornerIndex: Math.floor(index / 3),
          axis: index % 3,
          expected: expected.normals[index],
          actual: actual.normals[index],
          difference,
        });
      }
    }
  }
  if (expected.uvChannels.length !== actual.uvChannels.length) {
    reportDifference(state, {
      code: 'UvChannelCountMismatch',
      primitiveIndex: expected.primitiveIndex,
      expected: expected.uvChannels.map((entry) => entry.channel),
      actual: actual.uvChannels.map((entry) => entry.channel),
    });
    return;
  }
  for (let channelIndex = 0; channelIndex < expected.uvChannels.length; channelIndex += 1) {
    const expectedChannel = expected.uvChannels[channelIndex];
    const actualChannel = actual.uvChannels[channelIndex];
    if (expectedChannel.channel !== actualChannel.channel) {
      reportDifference(state, {
        code: 'UvChannelMismatch',
        primitiveIndex: expected.primitiveIndex,
        expected: expectedChannel.channel,
        actual: actualChannel.channel,
      });
      continue;
    }
    const count = Math.min(expectedChannel.values.length, actualChannel.values.length);
    for (let index = 0; index < count; index += 1) {
      const difference = Math.abs(expectedChannel.values[index] - actualChannel.values[index]);
      if (difference > epsilon) {
        reportDifference(state, {
          code: 'VertexUvMismatch',
          primitiveIndex: expected.primitiveIndex,
          uvChannel: expectedChannel.channel,
          cornerIndex: Math.floor(index / 2),
          axis: index % 2,
          expected: expectedChannel.values[index],
          actual: actualChannel.values[index],
          difference,
        });
      }
    }
  }
}

/**
 * A single triangle's canonical signature.
 *
 * Six corner rotations are three; the spec fixes the winding, so only a cyclic
 * rotation of the corner list is canonicalisation, never a reflection. The
 * rotation that sorts first wins, so a triangle written `(a,b,c)` and one
 * written `(b,c,a)` produce the same signature. Values are quantised onto a
 * decimal grid derived from `epsilon`, which is what makes this comparison
 * "exact modulo the requested tolerance".
 */
function triangleSignature(primitive, triangleIndex, decimals) {
  const rotations = [];
  for (let rotation = 0; rotation < 3; rotation += 1) {
    const parts = [];
    for (let corner = 0; corner < 3; corner += 1) {
      const index = triangleIndex * 3 + ((corner + rotation) % 3);
      parts.push(primitive.positions[index * 3].toFixed(decimals));
      parts.push(primitive.positions[index * 3 + 1].toFixed(decimals));
      parts.push(primitive.positions[index * 3 + 2].toFixed(decimals));
      if (primitive.normals !== null) {
        parts.push(primitive.normals[index * 3].toFixed(decimals));
        parts.push(primitive.normals[index * 3 + 1].toFixed(decimals));
        parts.push(primitive.normals[index * 3 + 2].toFixed(decimals));
      }
      for (const uv of primitive.uvChannels) {
        parts.push(uv.values[index * 2].toFixed(decimals));
        parts.push(uv.values[index * 2 + 1].toFixed(decimals));
      }
    }
    rotations.push(parts.join('|'));
  }
  rotations.sort();
  return rotations[0];
}

function comparePrimitivePermuted(state, expected, actual, decimals) {
  if (expected.triangleCount !== actual.triangleCount) return false;
  if (expected.uvChannels.length !== actual.uvChannels.length) return false;
  if (expected.hasNormals !== actual.hasNormals) return false;
  // The signatures are ordered by channel, so channel identity has to match
  // before the values are compared: otherwise UV0 and UV1 could be compared to
  // each other and a real difference would look like an ordering difference.
  for (let index = 0; index < expected.uvChannels.length; index += 1) {
    if (expected.uvChannels[index].channel !== actual.uvChannels[index].channel) {
      reportDifference(state, {
        code: 'UvChannelMismatch',
        primitiveIndex: expected.primitiveIndex,
        expected: expected.uvChannels[index].channel,
        actual: actual.uvChannels[index].channel,
      });
      return false;
    }
  }
  const expectedSignatures = [];
  const actualSignatures = [];
  for (let triangle = 0; triangle < expected.triangleCount; triangle += 1) {
    expectedSignatures.push(triangleSignature(expected, triangle, decimals));
    actualSignatures.push(triangleSignature(actual, triangle, decimals));
  }
  expectedSignatures.sort();
  actualSignatures.sort();
  for (let index = 0; index < expectedSignatures.length; index += 1) {
    if (expectedSignatures[index] !== actualSignatures[index]) {
      reportDifference(state, {
        code: 'TriangleMultisetMismatch',
        primitiveIndex: expected.primitiveIndex,
        triangleIndex: index,
        expected: expectedSignatures[index],
        actual: actualSignatures[index],
      });
      return false;
    }
  }
  return true;
}

export const DEFAULT_GEOMETRY_EPSILON = 1e-6;

/**
 * Compare two decoded geometries.
 *
 * The ordered comparison is the authoritative one: it walks the corner streams
 * in triangle order and reports the first `MAX_REPORTED_DIFFERENCES`
 * mismatches with the primitive, the corner, the channel and the axis. When the
 * ordered comparison fails but the triangle *multiset* is identical, the two
 * files are the same geometry written in a different triangle order; that is
 * reported as `triangleOrderType: "Permuted"` together with a clean verdict, so
 * a caller can still assert equivalence without pretending the containers were
 * identical.
 */
export function compareDecodedGeometry(expected, actual, options = {}) {
  const epsilon = options.epsilon ?? DEFAULT_GEOMETRY_EPSILON;
  if (!Number.isFinite(epsilon) || epsilon < 0) {
    fail('CompareEpsilon', 'epsilon must be a finite non-negative number');
  }
  const decimals = Math.max(0, Math.min(12, Math.ceil(-Math.log10(Math.max(epsilon, 1e-12))) + 2));
  const state = newDifferenceState();

  if (expected.primitiveCount !== actual.primitiveCount) {
    reportDifference(state, {
      code: 'PrimitiveCountMismatch',
      expected: expected.primitiveCount,
      actual: actual.primitiveCount,
    });
  }
  const pairCount = Math.min(expected.primitives.length, actual.primitives.length);
  let orderedEqual = true;
  const modeDifferences = [];
  for (let index = 0; index < pairCount; index += 1) {
    const expectedPrimitive = expected.primitives[index];
    const actualPrimitive = actual.primitives[index];
    if (expectedPrimitive.modeType !== actualPrimitive.modeType) {
      // The mode is not part of the comparison answer: both primitives have
      // already been expanded to triangles, so a strip and the triangle list it
      // describes carry exactly the same geometry. The difference is still worth
      // reporting, because it tells a reader why the containers look different.
      modeDifferences.push({
        code: 'PrimitiveModeMismatch',
        primitiveIndex: expectedPrimitive.primitiveIndex,
        expected: expectedPrimitive.modeType,
        actual: actualPrimitive.modeType,
      });
    }
    if (expectedPrimitive.materialIndex !== actualPrimitive.materialIndex) {
      reportDifference(state, {
        code: 'MaterialSlotMismatch',
        primitiveIndex: expectedPrimitive.primitiveIndex,
        expected: expectedPrimitive.materialIndex,
        actual: actualPrimitive.materialIndex,
      });
      orderedEqual = false;
    }
    if (expectedPrimitive.triangleCount !== actualPrimitive.triangleCount) {
      reportDifference(state, {
        code: 'TriangleCountMismatch',
        primitiveIndex: expectedPrimitive.primitiveIndex,
        expected: expectedPrimitive.triangleCount,
        actual: actualPrimitive.triangleCount,
      });
      orderedEqual = false;
      continue;
    }
    const before = state.count;
    comparePrimitiveOrdered(state, epsilon, expectedPrimitive, actualPrimitive);
    if (state.count !== before) orderedEqual = false;
  }
  if (orderedEqual && state.count === 0) {
    return {
      statusType: 'Equivalent',
      geometryEquivalent: true,
      epsilon,
      triangleOrderType: 'SameOrder',
      differenceCount: 0,
      differences: [],
      modeDifferences,
      truncated: false,
      compared: {
        primitiveCount: expected.primitiveCount,
        triangleCount: expected.triangleCount,
        uvChannels: expected.uvChannels,
      },
    };
  }
  if (!orderedEqual && state.count > 0) {
    // Try again as a triangle multiset. A failure there is definitive; the
    // ordered differences are then reported because they are the more useful
    // diagnosis than "the multisets differ".
    const permutedState = newDifferenceState();
    let permutationHeld = true;
    for (let index = 0; index < pairCount; index += 1) {
      const expectedPrimitive = expected.primitives[index];
      const actualPrimitive = actual.primitives[index];
      if (expectedPrimitive.triangleCount !== actualPrimitive.triangleCount) {
        permutationHeld = false;
        break;
      }
      if (!comparePrimitivePermuted(permutedState, expectedPrimitive, actualPrimitive, decimals)) {
        permutationHeld = false;
        break;
      }
    }
    // A different material slot, a different primitive count or a different
    // triangle count is not an ordering difference and must never be rescued by
    // the multiset retry.
    const structuralFailure = state.entries.some(
      (entry) =>
        entry.code === 'PrimitiveCountMismatch' ||
        entry.code === 'MaterialSlotMismatch' ||
        entry.code === 'TriangleCountMismatch' ||
        entry.code === 'UvChannelCountMismatch' ||
        entry.code === 'NormalPresenceMismatch',
    );
    if (permutationHeld && !structuralFailure) {
      return {
        statusType: 'Equivalent',
        geometryEquivalent: true,
        epsilon,
        triangleOrderType: 'Permuted',
        differenceCount: 0,
        differences: [],
        modeDifferences,
        truncated: false,
        compared: {
          primitiveCount: expected.primitiveCount,
          triangleCount: expected.triangleCount,
          uvChannels: expected.uvChannels,
        },
      };
    }
  }
  return {
    statusType: 'Different',
    geometryEquivalent: false,
    epsilon,
    triangleOrderType: 'SameOrder',
    differenceCount: state.count,
    differences: state.entries,
    modeDifferences,
    truncated: state.truncated,
    compared: {
      primitiveCount: expected.primitiveCount,
      actualPrimitiveCount: actual.primitiveCount,
      triangleCount: expected.triangleCount,
      actualTriangleCount: actual.triangleCount,
      uvChannels: expected.uvChannels,
      actualUvChannels: actual.uvChannels,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Container: write
// ---------------------------------------------------------------------------------------------

/**
 * Assemble a GLB container from a document and a binary payload.
 *
 * Both chunks are padded exactly as the specification requires — spaces for the
 * JSON chunk, zeros for the BIN chunk — so the result round-trips through
 * `parseGlb` byte for byte.
 */
export function encodeGlb(document, binary = null) {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    fail('GlbJsonShape', 'the document must be a plain object');
  }
  const jsonBytes = Buffer.from(`${JSON.stringify(document)}\n`, 'utf8');
  const jsonLength = roundUpTo4(jsonBytes.byteLength);
  const binBytes = binary === null ? null : toBytes(binary, 'binary');
  const binLength = binBytes === null ? 0 : roundUpTo4(binBytes.byteLength);
  const total = GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES + jsonLength + (binBytes === null ? 0 : GLB_CHUNK_HEADER_BYTES + binLength);

  const out = Buffer.alloc(total, 0);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(jsonBytes, 20);
  let cursor = 20 + jsonLength;
  if (binBytes !== null) {
    out.writeUInt32LE(binLength, cursor);
    out.writeUInt32LE(CHUNK_TYPE_BIN, cursor + 4);
    out.set(binBytes, cursor + 8);
    cursor += GLB_CHUNK_HEADER_BYTES + binLength;
  }
  if (cursor !== total) fail('GlbEncode', 'internal length bookkeeping disagreed with the assembled container');
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function checkSampler(sampler, index) {
  const checks = [
    ['magFilter', SAMPLER_FILTER_CODES],
    ['minFilter', SAMPLER_FILTER_CODES],
    ['wrapS', SAMPLER_WRAP_CODES],
    ['wrapT', SAMPLER_WRAP_CODES],
  ];
  for (const [field, allowed] of checks) {
    const value = sampler[field];
    if (value === undefined || value === null) continue;
    if (!allowed.includes(value)) {
      fail('PackSamplerValue', `samplers[${index}].${field} ${JSON.stringify(value)} is not a glTF 2.0 sampler value`);
    }
  }
}

function checkTextureInfo(channelType, info, imageCount, samplerCount) {
  if (!Number.isSafeInteger(info.imageIndex) || info.imageIndex < 0 || info.imageIndex >= imageCount) {
    fail('PackImageIndex', `${channelType} references image ${JSON.stringify(info.imageIndex)} of ${imageCount}`);
  }
  if (!Number.isSafeInteger(info.samplerIndex) || info.samplerIndex < 0 || info.samplerIndex >= samplerCount) {
    fail('PackSamplerIndex', `${channelType} references sampler ${JSON.stringify(info.samplerIndex)} of ${samplerCount}`);
  }
  if (!Number.isSafeInteger(info.uvChannel) || info.uvChannel < 0) {
    fail('PackUvChannel', `${channelType}.uvChannel must be a non-negative integer`);
  }
}

/**
 * Rebuild a packed GLB on top of a source document.
 *
 * Geometry is *carried*, never re-encoded: existing accessors and bufferViews
 * keep their bytes and their indices, and new bufferViews are appended after
 * the last existing one. That is what allows the readback to prove geometric
 * equivalence — if this function silently re-encoded positions, "equivalent"
 * would be a statement about the writer rather than about the asset.
 *
 * `images` are embedded into the BIN chunk. Two channels that resolve to the
 * same bytes share one image and one bufferView, keyed by content digest, so
 * deduplication is a property of the bytes and not of the file name.
 */
export function packGlb(options) {
  const source = isBytes(options.source) ? parseGlb(options.source) : options.source;
  if (source === null || typeof source !== 'object' || source.document === undefined) {
    fail('PackSource', 'source must be GLB bytes or a parsed GLB');
  }
  const images = options.images ?? [];
  const samplers = options.samplers ?? [];
  const materials = options.materials ?? [];
  if (!Array.isArray(images) || !Array.isArray(samplers) || !Array.isArray(materials)) {
    fail('PackShape', 'images, samplers and materials must be arrays');
  }

  const document = JSON.parse(JSON.stringify(source.document));
  const originalBinary = source.binary === null ? new Uint8Array(0) : source.binary;
  const binaryParts = [];
  let binaryLength = 0;
  const appendBinary = (bytes) => {
    // Every bufferView must start on a 4-byte boundary relative to the buffer.
    const aligned = roundUpTo4(binaryLength);
    if (aligned > binaryLength) {
      binaryParts.push(Buffer.alloc(aligned - binaryLength, 0));
      binaryLength = aligned;
    }
    const offset = binaryLength;
    binaryParts.push(bytes);
    binaryLength += bytes.byteLength;
    return offset;
  };
  if (originalBinary.byteLength > 0) {
    binaryParts.push(originalBinary);
    binaryLength = originalBinary.byteLength;
  }

  document.bufferViews = Array.isArray(document.bufferViews) ? document.bufferViews : [];
  document.images = [];
  const imageByDigest = new Map();
  const imageReports = [];
  // A caller addresses images by *its* declaration order; the container may hold
  // fewer because identical bytes share one image. This map is the translation
  // between the two, and it exists so deduplication never silently renumbers a
  // channel onto a different texture.
  const sourceToImageIndex = new Map();
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const bytes = toBytes(image.bytes, `images[${index}].bytes`);
    if (typeof image.mimeType !== 'string' || !/^image\/(png|jpeg)$/.test(image.mimeType)) {
      fail('PackImageMime', `images[${index}].mimeType must be image/png or image/jpeg`);
    }
    const contentDigest = image.contentDigest ?? digestOfBytes(bytes);
    const existing = imageByDigest.get(contentDigest);
    if (existing !== undefined) {
      sourceToImageIndex.set(index, existing.imageIndex);
      imageReports.push({
        sourceImageIndex: index,
        imageIndex: existing.imageIndex,
        logicalName: image.logicalName ?? `image_${index}`,
        mimeType: image.mimeType,
        byteLength: bytes.byteLength,
        contentDigest,
        deduplicated: true,
      });
      continue;
    }
    const byteOffset = appendBinary(bytes);
    const bufferViewIndex = document.bufferViews.length;
    document.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength });
    const imageIndex = document.images.length;
    document.images.push({
      name: image.logicalName ?? `image_${index}`,
      mimeType: image.mimeType,
      bufferView: bufferViewIndex,
    });
    imageByDigest.set(contentDigest, { imageIndex, bufferViewIndex, byteOffset });
    sourceToImageIndex.set(index, imageIndex);
    imageReports.push({
      sourceImageIndex: index,
      imageIndex,
      bufferViewIndex,
      byteOffset,
      logicalName: image.logicalName ?? `image_${index}`,
      mimeType: image.mimeType,
      byteLength: bytes.byteLength,
      contentDigest,
      deduplicated: false,
    });
  }

  for (const [index, sampler] of samplers.entries()) checkSampler(sampler, index);
  document.samplers = samplers.map((sampler) => {
    const out = {};
    for (const field of ['magFilter', 'minFilter', 'wrapS', 'wrapT']) {
      if (sampler[field] !== undefined && sampler[field] !== null) out[field] = sampler[field];
    }
    return out;
  });

  document.textures = [];
  const textureByKey = new Map();
  const textureIndexFor = (imageIndex, samplerIndex) => {
    const key = `${imageIndex}:${samplerIndex}`;
    const existing = textureByKey.get(key);
    if (existing !== undefined) return existing;
    const textureIndex = document.textures.length;
    document.textures.push({ sampler: samplerIndex, source: imageIndex });
    textureByKey.set(key, textureIndex);
    return textureIndex;
  };

  document.materials = [];
  const materialReports = [];
  for (let slotIndex = 0; slotIndex < materials.length; slotIndex += 1) {
    const material = materials[slotIndex];
    const modeType = material.modeType;
    const textures = material.textures ?? {};
    if (modeType === 'Textured') {
      if (textures.BaseColor === undefined) {
        fail('PackBaseColor', `materials[${slotIndex}] is Textured and must declare a BaseColor texture`);
      }
    } else if (modeType === 'SolidColor') {
      for (const channelType of Object.keys(textures)) {
        fail('PackSolidColorTexture', `materials[${slotIndex}] is SolidColor and may not declare a ${channelType} texture`);
      }
    } else {
      fail('PackMode', `materials[${slotIndex}].modeType must be Textured or SolidColor`);
    }
    for (const [channelType, info] of Object.entries(textures)) {
      if (TEXTURE_CHANNEL_ATTRIBUTE[channelType] === undefined) {
        fail('PackChannel', `materials[${slotIndex}] declares an unknown texture channel ${channelType}`);
      }
      checkTextureInfo(channelType, info, images.length, samplers.length);
    }
    const baseColorFactor = material.baseColorFactor ?? [1, 1, 1, 1];
    if (!Array.isArray(baseColorFactor) || baseColorFactor.length !== 4) {
      fail('PackBaseColorFactor', `materials[${slotIndex}].baseColorFactor must have four components`);
    }
    const alphaModeType = material.alphaModeType ?? 'Opaque';
    const gltf = {
      name: material.materialName,
      pbrMetallicRoughness: {
        baseColorFactor: baseColorFactor.map((value) => Number(value)),
      },
      doubleSided: material.doubleSided === true,
    };
    if (material.metallicFactor !== undefined) gltf.pbrMetallicRoughness.metallicFactor = material.metallicFactor;
    if (material.roughnessFactor !== undefined) gltf.pbrMetallicRoughness.roughnessFactor = material.roughnessFactor;
    if (material.emissiveFactor !== undefined) gltf.emissiveFactor = material.emissiveFactor.map((value) => Number(value));

    const assign = (target, info) => {
      const containerImageIndex = sourceToImageIndex.get(info.imageIndex);
      if (containerImageIndex === undefined) {
        fail('PackImageIndex', `materials[${slotIndex}] references image ${info.imageIndex}, which was not embedded`);
      }
      const textureIndex = textureIndexFor(containerImageIndex, info.samplerIndex);
      target.index = textureIndex;
      if (info.uvChannel !== 0) target.texCoord = info.uvChannel;
    };
    if (textures.BaseColor !== undefined) {
      gltf.pbrMetallicRoughness.baseColorTexture = {};
      assign(gltf.pbrMetallicRoughness.baseColorTexture, textures.BaseColor);
    }
    if (textures.MetallicRoughness !== undefined) {
      gltf.pbrMetallicRoughness.metallicRoughnessTexture = {};
      assign(gltf.pbrMetallicRoughness.metallicRoughnessTexture, textures.MetallicRoughness);
    }
    if (textures.Normal !== undefined) {
      gltf.normalTexture = { scale: textures.Normal.scale ?? 1 };
      assign(gltf.normalTexture, textures.Normal);
    }
    if (textures.Occlusion !== undefined) {
      gltf.occlusionTexture = { strength: textures.Occlusion.strength ?? 1 };
      assign(gltf.occlusionTexture, textures.Occlusion);
    }
    if (textures.Emissive !== undefined) {
      gltf.emissiveTexture = {};
      assign(gltf.emissiveTexture, textures.Emissive);
    }
    if (alphaModeType === 'Opaque') {
      gltf.alphaMode = 'OPAQUE';
    } else if (alphaModeType === 'Mask') {
      const cutoff = material.alphaCutoff;
      if (!Number.isFinite(cutoff) || cutoff <= 0 || cutoff > 1) {
        fail('PackAlphaCutoff', `materials[${slotIndex}] is Mask and needs an alphaCutoff in (0, 1]`);
      }
      gltf.alphaMode = 'MASK';
      gltf.alphaCutoff = cutoff;
    } else if (alphaModeType === 'Blend') {
      gltf.alphaMode = 'BLEND';
    } else {
      fail('PackAlphaMode', `materials[${slotIndex}].alphaModeType must be Opaque, Mask or Blend`);
    }
    document.materials.push(gltf);
    materialReports.push({
      slotIndex,
      materialIndex: document.materials.length - 1,
      materialName: material.materialName,
      modeType,
      alphaModeType,
      alphaCutoff: gltf.alphaCutoff ?? null,
      doubleSided: gltf.doubleSided,
    });
  }

  const binary = binaryParts.length === 0 ? null : Buffer.concat(binaryParts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))));
  if (document.buffers === undefined || document.buffers.length === 0) {
    document.buffers = [{ byteLength: binary === null ? 0 : binary.byteLength }];
  } else {
    document.buffers = document.buffers.map((buffer, index) =>
      index === 0 ? { ...buffer, byteLength: binary === null ? 0 : binary.byteLength } : buffer,
    );
  }
  // A solid colour material leaves no image, no texture and no sampler behind.
  // Emitting the empty arrays would be legal glTF that says nothing; the packed
  // asset carries only what the declaration actually referenced.
  const imageReportsCopy = imageReports;
  const textureReports = document.textures.map((texture, index) => ({ textureIndex: index, ...texture }));
  const samplerReports = document.samplers;
  for (const field of ['images', 'textures', 'samplers']) {
    if (Array.isArray(document[field]) && document[field].length === 0) delete document[field];
  }
  const bytes = encodeGlb(document, binary);
  return {
    statusType: 'Packed',
    bytes,
    document,
    byteLength: bytes.byteLength,
    binaryByteLength: binary === null ? 0 : binary.byteLength,
    images: imageReportsCopy,
    textures: textureReports,
    samplers: samplerReports,
    materials: materialReports,
    contentDigest: digestOfBytes(bytes),
  };
}

/** Digest of a byte array, in the repository's `sha256:<hex>` form. */
export function glbDigest(bytes) {
  return digestOfBytes(toBytes(bytes));
}
