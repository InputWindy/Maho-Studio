/**
 * Maho Studio - shared GLB geometry probe.
 *
 * WHY THE GEOMETRY IS READ FROM THE FILE INSTEAD OF THE MANIFEST
 *   The export manifest describes what the editor intended to write. The friction we must surface
 *   is whether the bytes on disk agree: a mesh whose `.glb` is truncated, empty or missing an
 *   accessor must be reported, never guessed. Every value this module returns is therefore read
 *   out of the container, and every primitive it cannot interpret becomes a diagnostic instead of
 *   a zero.
 *
 * WHY STREAMS ARE MAPPED CAREFULLY
 *   `presentStreamTypes` decides which operator steps the pipeline will schedule. Claiming a
 *   stream that is not really there makes a later step believe its input exists. The one genuinely
 *   ambiguous attribute is `COLOR_0`: in a plain engine export it carries authored vertex colour,
 *   which is NOT the same thing as an already-baked semantic mask stream. It is therefore reported
 *   separately and only folded into the mask stream when the caller explicitly asks for it.
 */

import { readFileSync } from 'node:fs';

import { unpackGLB } from '../executors/deterministic/support/glb_codec.mjs';

/** glTF primitive mode for a triangle list. */
const TRIANGLES_MODE = 4;

/**
 * glTF attribute name to Maho vertex stream type.
 *
 * `COLOR_0` is absent on purpose - see the module header.
 */
const ATTRIBUTE_TO_STREAM_TYPE = Object.freeze({
  POSITION: 'Position',
  NORMAL: 'Normal',
  TANGENT: 'Tangent',
  TEXCOORD_0: 'TexCoord0',
  TEXCOORD_1: 'TexCoord1',
});

/** Six decimals is the resolution every passport field is stored at. */
function round6(value) {
  const factor = 1e6;
  return Math.round(Number(value) * factor) / factor;
}

/**
 * Read the geometry facts a downstream stage depends on.
 *
 * `boundsMin` / `boundsMax` are the union of every POSITION accessor extent, so a caller can derive
 * a size and a bottom-center pivot without opening the mesh a second time. They are `null` when no
 * extent could be read, which is a fact the caller must handle rather than a box of zeros.
 *
 * @param {string} glbPath
 * @param {{ treatColor0AsSemanticMasks?: boolean }} [options]
 * @returns {{
 *   triangleCount: number,
 *   vertexCount: number,
 *   presentStreamTypes: string[],
 *   primitiveCount: number,
 *   hasColor0: boolean,
 *   boundsMin: number[] | null,
 *   boundsMax: number[] | null,
 *   diagnostics: object[],
 * }}
 */
export function probeGlbGeometry(glbPath, options = {}) {
  const diagnostics = [];
  let container;
  try {
    container = unpackGLB(readFileSync(glbPath));
  } catch (error) {
    return {
      triangleCount: 0,
      vertexCount: 0,
      presentStreamTypes: [],
      primitiveCount: 0,
      hasColor0: false,
      boundsMin: null,
      boundsMax: null,
      diagnostics: [
        {
          diagnosticType: 'GlbUnreadable',
          message: `the exported mesh could not be decoded: ${error?.message ?? String(error)}`,
        },
      ],
    };
  }

  const { json, binary } = container;
  const accessors = Array.isArray(json.accessors) ? json.accessors : [];
  const bufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];
  const meshes = Array.isArray(json.meshes) ? json.meshes : [];
  const streamTypes = new Set();
  let triangleCount = 0;
  let primitiveCount = 0;
  let hasColor0 = false;
  const boundsMin = [Infinity, Infinity, Infinity];
  const boundsMax = [-Infinity, -Infinity, -Infinity];
  let boundsReadable = false;
  let vertexCount = 0;

  /** Read one POSITION accessor's extent, preferring the declared min/max and decoding as a fallback. */
  const accumulatePositionBounds = (accessor) => {
    if (accessor === undefined) {
      return;
    }
    if (Array.isArray(accessor.min) && Array.isArray(accessor.max) && accessor.min.length >= 3 && accessor.max.length >= 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        boundsMin[axis] = Math.min(boundsMin[axis], Number(accessor.min[axis]));
        boundsMax[axis] = Math.max(boundsMax[axis], Number(accessor.max[axis]));
      }
      boundsReadable = true;
      return;
    }
    // glTF only *recommends* min/max on POSITION, so a producer may omit it. Decoding the buffer
    // view is the only honest alternative to inventing a box.
    const view = bufferViews[accessor.bufferView];
    if (view === undefined || accessor.type !== 'VEC3' || accessor.componentType !== 5126) {
      return;
    }
    const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = view.byteStride ?? 12;
    for (let element = 0; element < Number(accessor.count ?? 0); element += 1) {
      const offset = base + element * stride;
      if (offset + 12 > binary.length) {
        return;
      }
      for (let axis = 0; axis < 3; axis += 1) {
        const value = binary.readFloatLE(offset + axis * 4);
        boundsMin[axis] = Math.min(boundsMin[axis], value);
        boundsMax[axis] = Math.max(boundsMax[axis], value);
      }
    }
    boundsReadable = true;
  };

  for (const mesh of meshes) {
    const primitives = Array.isArray(mesh?.primitives) ? mesh.primitives : [];
    for (const primitive of primitives) {
      primitiveCount += 1;
      const attributes = primitive?.attributes ?? {};
      if (attributes.POSITION !== undefined) {
        accumulatePositionBounds(accessors[attributes.POSITION]);
        const positionCount = Number(accessors[attributes.POSITION]?.count);
        if (Number.isInteger(positionCount) && positionCount > 0) {
          vertexCount += positionCount;
        }
      }
      for (const [attributeName, streamType] of Object.entries(ATTRIBUTE_TO_STREAM_TYPE)) {
        if (attributes[attributeName] !== undefined) {
          streamTypes.add(streamType);
        }
      }
      if (attributes.COLOR_0 !== undefined) {
        hasColor0 = true;
      }
      const mode = primitive?.mode ?? TRIANGLES_MODE;
      if (mode !== TRIANGLES_MODE) {
        diagnostics.push({
          diagnosticType: 'NonTrianglePrimitiveSkipped',
          message: `primitive mode ${mode} is not a triangle list and contributes no triangles`,
        });
        continue;
      }
      const countAccessorIndex = primitive?.indices ?? attributes.POSITION;
      const accessor = accessors[countAccessorIndex];
      const elementCount = Number(accessor?.count);
      if (!Number.isInteger(elementCount) || elementCount < 3) {
        diagnostics.push({
          diagnosticType: 'PrimitiveElementCountUnreadable',
          message: 'a triangle primitive has no readable element count and contributes no triangles',
        });
        continue;
      }
      const triangles = Math.floor(elementCount / 3);
      if (triangles === 0) {
        diagnostics.push({
          diagnosticType: 'EmptyPrimitive',
          message: 'a triangle primitive carries fewer than three elements',
        });
        continue;
      }
      triangleCount += triangles;
    }
  }

  if (primitiveCount === 0) {
    diagnostics.push({
      diagnosticType: 'NoPrimitives',
      message: 'the exported mesh contains no glTF primitive',
    });
  }
  if (hasColor0) {
    if (options.treatColor0AsSemanticMasks === true) {
      streamTypes.add('Color0SemanticMasks');
    } else {
      diagnostics.push({
        diagnosticType: 'Color0NotSemanticMasks',
        message:
          'COLOR_0 is present but is authored vertex colour, not a baked semantic mask stream; it is not reported as a mask stream unless the caller opts in',
      });
    }
  }
  if (!streamTypes.has('Position')) {
    diagnostics.push({
      diagnosticType: 'PositionStreamMissing',
      message: 'the exported mesh has no POSITION attribute',
    });
  }

  if (!boundsReadable) {
    diagnostics.push({
      diagnosticType: 'BoundsUnreadable',
      message: 'the mesh carries no readable POSITION extent, so no size or pivot offset can be derived',
    });
  }

  return {
    triangleCount,
    vertexCount,
    presentStreamTypes: [...streamTypes].sort(),
    primitiveCount,
    hasColor0,
    boundsMin: boundsReadable ? boundsMin.map((value) => round6(value)) : null,
    boundsMax: boundsReadable ? boundsMax.map((value) => round6(value)) : null,
    diagnostics,
  };
}