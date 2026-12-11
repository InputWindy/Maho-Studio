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

/**
 * Read the geometry facts a downstream stage depends on.
 *
 * @param {string} glbPath
 * @param {{ treatColor0AsSemanticMasks?: boolean }} [options]
 * @returns {{
 *   triangleCount: number,
 *   presentStreamTypes: string[],
 *   primitiveCount: number,
 *   hasColor0: boolean,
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
      presentStreamTypes: [],
      primitiveCount: 0,
      hasColor0: false,
      diagnostics: [
        {
          diagnosticType: 'GlbUnreadable',
          message: `the exported mesh could not be decoded: ${error?.message ?? String(error)}`,
        },
      ],
    };
  }

  const { json } = container;
  const accessors = Array.isArray(json.accessors) ? json.accessors : [];
  const meshes = Array.isArray(json.meshes) ? json.meshes : [];
  const streamTypes = new Set();
  let triangleCount = 0;
  let primitiveCount = 0;
  let hasColor0 = false;

  for (const mesh of meshes) {
    const primitives = Array.isArray(mesh?.primitives) ? mesh.primitives : [];
    for (const primitive of primitives) {
      primitiveCount += 1;
      const attributes = primitive?.attributes ?? {};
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

  return {
    triangleCount,
    presentStreamTypes: [...streamTypes].sort(),
    primitiveCount,
    hasColor0,
    diagnostics,
  };
}