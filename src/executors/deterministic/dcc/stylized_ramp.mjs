/**
 * Maho DCC Foundry — stylized ramp generation, albedo delighting and smooth outline normals
 * (built-in zero-dependency Node backend).
 *
 * Registers two frozen operators:
 *   - `op.tex.stylized_ramp_and_delight`: renders a 1D/2D multi-row toon ramp into
 *     `state.textures.ramp`, hard-rejects non-monotone ramps, then flattens the baked lighting of
 *     the source albedo with an edge-preserving bilateral decomposition, posterises the luminance
 *     ladder and softly attracts the result to an authored palette. Materials switch to
 *     `StylizedToon` and record the ramp role plus the band count.
 *   - `op.vertex.bake_smooth_outline_normals`: accumulates position-welded area x interior-angle
 *     weighted normals so every split corner of one physical vertex receives the *same* outline
 *     normal, then writes it as an octahedral `TEXCOORD_1` or as `COLOR_0` RGB and pushes the
 *     outline width onto every material slot.
 *
 * Industrial provenance:
 *   - the outline normal is the standard inverted-hull prerequisite: an expanded shell can only
 *     avoid corner cracks when all split vertices at one physical position share one normal.
 *     Area x angle weighting is the same accumulation model as
 *     `Engine/Source/Runtime/Engine/Private/StaticMeshBuild.cpp` (`BuildVertexNormals`);
 *   - octahedral normal encoding is Cigolle et al. 2014, "A Survey of Efficient Representations
 *     for Independent Unit Vectors" (the same 2D octahedron projection UE uses for packed
 *     normals);
 *   - the bilateral decomposition (base layer = illumination, detail layer = albedo) is the
 *     standard intrinsic-image delighting model used by the Foundry's `delighting_protocol`.
 */

import { encodePNG } from '../support/png_codec.mjs';
import { sha256 } from '../support/canonical_json.mjs';
import { DEFAULT_ALBEDO_RANGE_NON_METAL } from '../support/pbr_auditor.mjs';
import {
  DccError,
  DccParameterError,
  clamp,
  clamp01,
  cloneAssetState,
  cross3,
  dot3,
  normalize3,
  round6,
  subtract3,
} from './operator_ir.mjs';
import {
  applyAlbedoSafeWindow,
  coerceTextureImage,
  hexToRgb,
  resampleRgba,
  srgbLuminance,
} from './procedural_texture.mjs';

// ---------------------------------------------------------------------------------------
// Frozen vocabulary
// ---------------------------------------------------------------------------------------

export const RAMP_TRANSITION_TYPES = Object.freeze(['Stepped', 'SmoothStep']);

export const STYLIZED_RAMP_OPERATOR_IDS = Object.freeze([
  'op.tex.stylized_ramp_and_delight',
  'op.vertex.bake_smooth_outline_normals',
]);

const MAX_RAMP_ROWS = 8;
const MIN_RAMP_STOPS = 3;
const MAX_RAMP_STOPS = 6;

/**
 * Canonical four-row toon ramp: cool shadow, saturated terminator band, main light, specular
 * highlight. Every row is luminance-monotone by construction, so an empty `rampRows` parameter
 * still produces a physically sane ramp instead of failing.
 */
export const DEFAULT_RAMP_ROWS = Object.freeze([
  Object.freeze({
    rowType: 'Skin',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([46, 52, 78]) }),
      Object.freeze({ position: 0.35, rgb: Object.freeze([120, 86, 96]) }),
      Object.freeze({ position: 0.7, rgb: Object.freeze([214, 166, 138]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([255, 236, 214]) }),
    ]),
  }),
  Object.freeze({
    rowType: 'Metal',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([28, 34, 48]) }),
      Object.freeze({ position: 0.4, rgb: Object.freeze([74, 96, 124]) }),
      Object.freeze({ position: 0.75, rgb: Object.freeze([168, 190, 210]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([248, 252, 255]) }),
    ]),
  }),
  Object.freeze({
    rowType: 'Foliage',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([24, 36, 30]) }),
      Object.freeze({ position: 0.4, rgb: Object.freeze([58, 96, 64]) }),
      Object.freeze({ position: 0.72, rgb: Object.freeze([132, 168, 110]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([222, 238, 196]) }),
    ]),
  }),
  Object.freeze({
    rowType: 'Emissive',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([30, 14, 20]) }),
      Object.freeze({ position: 0.35, rgb: Object.freeze([168, 54, 30]) }),
      Object.freeze({ position: 0.7, rgb: Object.freeze([255, 140, 40]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([255, 244, 190]) }),
    ]),
  }),
]);

// ---------------------------------------------------------------------------------------
// Ramp row normalisation
// ---------------------------------------------------------------------------------------

/**
 * @param {number} value
 * @returns {number}
 */
function clampByte(value) {
  const rounded = Math.round(value);
  if (!(rounded > 0)) {
    return 0;
  }
  return rounded > 255 ? 255 : rounded;
}

/**
 * Accept `[[stop, ...], ...]` or `[{ stops: [...] }, ...]` and return the canonical rich form:
 * `[{ rowType?, stops: [{ position, rgb }] }]`. The input is never mutated.
 *
 * @param {Array} rampRows
 * @returns {{ rowType: string|null, stops: { position: number, rgb: number[] }[] }[]}
 */
export function normalizeRampRows(rampRows) {
  if (!Array.isArray(rampRows) || rampRows.length === 0) {
    throw new DccParameterError('A stylized ramp requires at least one row');
  }
  if (rampRows.length > MAX_RAMP_ROWS) {
    throw new DccParameterError(`A stylized ramp supports at most ${MAX_RAMP_ROWS} rows, got ${rampRows.length}`);
  }
  return rampRows.map((row, rowIndex) => {
    const stops = Array.isArray(row) ? row : row?.stops;
    if (!Array.isArray(stops) || stops.length === 0) {
      throw new DccParameterError(`Ramp row ${rowIndex} must contain at least one colour stop`);
    }
    return {
      rowType: Array.isArray(row) ? null : (row?.rowType ?? null),
      stops: stops.map((stop, stopIndex) => {
        if (!stop || typeof stop !== 'object') {
          throw new DccParameterError(`Ramp row ${rowIndex} stop ${stopIndex} must be an object`);
        }
        const position = Number(stop.position);
        if (!Number.isFinite(position)) {
          throw new DccParameterError(`Ramp row ${rowIndex} stop ${stopIndex} requires a finite position`);
        }
        const rgb = stop.rgb ?? stop.color;
        if (!Array.isArray(rgb) || rgb.length < 3) {
          throw new DccParameterError(`Ramp row ${rowIndex} stop ${stopIndex} requires an rgb triple`);
        }
        return {
          position,
          rgb: [0, 1, 2].map((component) => {
            const value = Number(rgb[component]);
            if (!Number.isFinite(value)) {
              throw new DccParameterError(`Ramp row ${rowIndex} stop ${stopIndex} rgb is not finite`);
            }
            return clampByte(value);
          }),
        };
      }),
    };
  });
}

/**
 * Encode one ramp stop into the frozen `[rowIndex, position, packedRgb]` triple the operator table
 * can carry (its list parameters are numeric `vectorList`s of arity three).
 *
 * @param {number} rowIndex
 * @param {number} position
 * @param {number[]} rgb sRGB 8-bit triple
 * @returns {number[]}
 */
export function encodeRampStop(rowIndex, position, rgb) {
  const red = clampByte(rgb[0]);
  const green = clampByte(rgb[1]);
  const blue = clampByte(rgb[2]);
  return [Math.round(rowIndex), clamp(position, 0, 1), red * 65536 + green * 256 + blue];
}

/**
 * @param {number[]} vector `[rowIndex, position, packedRgb]`
 * @returns {{ rowIndex: number, position: number, rgb: number[] }}
 */
export function decodeRampStop(vector) {
  const rowIndex = Math.round(vector[0]);
  const packed = Math.round(clamp(vector[2], 0, 16777215));
  return {
    rowIndex,
    position: clamp(vector[1], 0, 1),
    rgb: [Math.floor(packed / 65536) & 0xff, Math.floor(packed / 256) & 0xff, packed & 0xff],
  };
}

/**
 * Decode the frozen `rampRows` parameter (`[rowIndex, position, packedRgb]` triples) into rich
 * rows. Stop order inside a row is preserved on purpose: the monotonicity audit must be able to
 * reject an unordered ramp instead of silently repairing it.
 *
 * @param {number[][]} vectors
 * @returns {{ rowType: null, stops: { position: number, rgb: number[] }[] }[]}
 */
export function decodeRampRows(vectors) {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    return DEFAULT_RAMP_ROWS.map((row) => ({
      rowType: row.rowType,
      stops: row.stops.map((stop) => ({ position: stop.position, rgb: [...stop.rgb] })),
    }));
  }
  const rows = [];
  for (const [index, vector] of vectors.entries()) {
    const stop = decodeRampStop(vector);
    if (stop.rowIndex < 0 || stop.rowIndex >= MAX_RAMP_ROWS) {
      throw new DccParameterError(`rampRows[${index}] row index ${stop.rowIndex} is outside [0, ${MAX_RAMP_ROWS})`);
    }
    while (rows.length <= stop.rowIndex) {
      rows.push({ rowType: null, stops: [] });
    }
    rows[stop.rowIndex].stops.push({ position: stop.position, rgb: stop.rgb });
  }
  for (const [rowIndex, row] of rows.entries()) {
    if (row.stops.length === 0) {
      throw new DccParameterError(`rampRows is missing every stop of row ${rowIndex}`);
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------------------
// Monotonicity audit
// ---------------------------------------------------------------------------------------

/**
 * Audit a ramp for authoring errors: stop count, position range, strictly increasing positions and
 * non-decreasing perceived luminance (the "no inverted cliff" rule).
 *
 * The luminance test is what makes a toon ramp usable: an artist editing a gradient can easily
 * drag the terminator band past the main light and produce a band that gets *darker* as light
 * increases, which no shading model can compensate for. It is rejected here, not silently sorted.
 *
 * @param {Array} rampRows
 * @param {{ luminanceTolerance?: number }} [options] allowed luminance decrease, in 0..255 units
 * @returns {object}
 */
export function auditRampMonotonicity(rampRows, options = {}) {
  const tolerance = Math.max(0, options.luminanceTolerance ?? 0.5);
  const issues = [];
  const rows = [];
  let rowInput;
  try {
    rowInput = normalizeRampRows(rampRows);
  } catch (error) {
    return {
      pass: false,
      rowCount: 0,
      issues: [{ code: 'RampRowMissing', severity: 'Error', message: error.message }],
      rows: [],
      totalLuminanceGain: 0,
    };
  }
  for (const [rowIndex, row] of rowInput.entries()) {
    const luminances = row.stops.map((stop) => srgbLuminance(stop.rgb[0], stop.rgb[1], stop.rgb[2]));
    let positionsStrictlyIncreasing = true;
    let positionsInRange = true;
    for (let index = 0; index < row.stops.length; index += 1) {
      const position = row.stops[index].position;
      if (position < 0 || position > 1) {
        positionsInRange = false;
      }
      if (index > 0 && !(position > row.stops[index - 1].position)) {
        positionsStrictlyIncreasing = false;
      }
    }
    let luminanceMonotonic = true;
    let worstInversion = 0;
    for (let index = 1; index < luminances.length; index += 1) {
      const drop = luminances[index - 1] - luminances[index];
      if (drop > tolerance) {
        luminanceMonotonic = false;
        worstInversion = Math.max(worstInversion, drop);
      }
    }
    if (row.stops.length < MIN_RAMP_STOPS || row.stops.length > MAX_RAMP_STOPS) {
      issues.push({
        code: 'RampStopCount',
        severity: 'Error',
        rowIndex,
        stopCount: row.stops.length,
        message: `Ramp row ${rowIndex} has ${row.stops.length} stops; the contract is ${MIN_RAMP_STOPS}..${MAX_RAMP_STOPS}`,
      });
    }
    if (!positionsInRange) {
      issues.push({
        code: 'RampPositionRange',
        severity: 'Error',
        rowIndex,
        message: `Ramp row ${rowIndex} has a stop position outside [0, 1]`,
      });
    }
    if (!positionsStrictlyIncreasing) {
      issues.push({
        code: 'RampPositionOrder',
        severity: 'Error',
        rowIndex,
        message: `Ramp row ${rowIndex} stop positions are not strictly increasing`,
      });
    }
    if (!luminanceMonotonic) {
      issues.push({
        code: 'RampLuminanceInverted',
        severity: 'Error',
        rowIndex,
        worstInversion: round6(worstInversion),
        message: `Ramp row ${rowIndex} luminance drops by ${round6(worstInversion)} of 255 towards the highlight`,
      });
    }
    rows.push({
      rowIndex,
      rowType: row.rowType,
      stopCount: row.stops.length,
      positions: row.stops.map((stop) => round6(stop.position)),
      luminances: luminances.map(round6),
      positionsStrictlyIncreasing,
      positionsInRange,
      luminanceMonotonic,
      worstInversion: round6(worstInversion),
      luminanceGain: round6(luminances[luminances.length - 1] - luminances[0]),
    });
  }
  return {
    pass: issues.length === 0,
    rowCount: rowInput.length,
    issues,
    rows,
    totalLuminanceGain: round6(rows.reduce((total, row) => total + Math.max(0, row.luminanceGain), 0)),
  };
}

// ---------------------------------------------------------------------------------------
// Ramp rendering
// ---------------------------------------------------------------------------------------

/**
 * Sample one ramp row at normalised position `t`.
 *
 * `Stepped` quantises the ramp into exactly one band per stop, with band boundaries at the
 * midpoints between neighbouring stop positions; that is the only banding that keeps every
 * authored stop visible (a "next stop wins" scheme would drop the highlight band entirely).
 * `SmoothStep` interpolates each segment with the same `t^2(3-2t)` easing the engine uses for
 * smooth thresholds.
 *
 * @param {{ position: number, rgb: number[] }[]} stops sorted ascending
 * @param {number} t
 * @param {string} transitionType
 * @returns {number[]}
 */
function sampleRampColour(stops, t, transitionType) {
  if (stops.length === 1 || t <= stops[0].position) {
    return stops[0].rgb;
  }
  const last = stops[stops.length - 1];
  if (t >= last.position) {
    return last.rgb;
  }
  if (transitionType === 'Stepped') {
    let band = 0;
    for (let index = 1; index < stops.length; index += 1) {
      const boundary = (stops[index - 1].position + stops[index].position) / 2;
      if (t >= boundary) {
        band = index;
      }
    }
    return stops[band].rgb;
  }
  let segment = 0;
  for (let index = 1; index < stops.length; index += 1) {
    if (t >= stops[index].position) {
      segment = index;
    }
  }
  const left = stops[segment];
  const right = stops[Math.min(stops.length - 1, segment + 1)];
  const span = right.position - left.position;
  const local = span > 1e-9 ? clamp01((t - left.position) / span) : 1;
  const eased = local * local * (3 - 2 * local);
  return [
    left.rgb[0] + (right.rgb[0] - left.rgb[0]) * eased,
    left.rgb[1] + (right.rgb[1] - left.rgb[1]) * eased,
    left.rgb[2] + (right.rgb[2] - left.rgb[2]) * eased,
  ];
}

/**
 * Render a 1D/2D multi-row ramp into an RGBA8 image of exactly `width x (rowCount * rowHeight)`.
 *
 * @param {Array} rampRows
 * @param {number} [width] 32..1024
 * @param {number} [rowHeight] 4..256
 * @param {'Stepped' | 'SmoothStep'} [transitionType]
 * @returns {{
 *   width: number,
 *   height: number,
 *   channels: 4,
 *   data: Buffer,
 *   rowCount: number,
 *   rowHeight: number,
 *   transitionType: string,
 * }}
 */
export function renderStylizedRampImage(rampRows, width = 256, rowHeight = 32, transitionType = 'SmoothStep') {
  if (!Number.isInteger(width) || width < 2 || width > 1024) {
    throw new DccParameterError(`Ramp width must be an integer in 2..1024, got ${String(width)}`);
  }
  if (!Number.isInteger(rowHeight) || rowHeight < 1 || rowHeight > 256) {
    throw new DccParameterError(`Ramp row height must be an integer in 1..256, got ${String(rowHeight)}`);
  }
  if (!RAMP_TRANSITION_TYPES.includes(transitionType)) {
    throw new DccParameterError(
      `rampTransitionType must be one of ${RAMP_TRANSITION_TYPES.join('|')}, got "${String(transitionType)}"`,
    );
  }
  const rows = normalizeRampRows(rampRows).map((row) => ({
    rowType: row.rowType,
    stops: [...row.stops].sort((left, right) => left.position - right.position),
  }));
  const height = rows.length * rowHeight;
  const data = Buffer.allocUnsafe(width * height * 4);
  for (const [rowIndex, row] of rows.entries()) {
    for (let x = 0; x < width; x += 1) {
      const t = width === 1 ? 0 : x / (width - 1);
      const colour = sampleRampColour(row.stops, t, transitionType);
      const red = clampByte(colour[0]);
      const green = clampByte(colour[1]);
      const blue = clampByte(colour[2]);
      for (let offsetY = 0; offsetY < rowHeight; offsetY += 1) {
        const offset = ((rowIndex * rowHeight + offsetY) * width + x) * 4;
        data[offset] = red;
        data[offset + 1] = green;
        data[offset + 2] = blue;
        data[offset + 3] = 255;
      }
    }
  }
  return {
    width,
    height,
    channels: 4,
    data,
    rowCount: rows.length,
    rowHeight,
    transitionType,
    rowTypes: rows.map((row) => row.rowType),
  };
}

/**
 * Render the ramp and encode it as a PNG byte buffer (the artifact a DCC tool imports).
 *
 * @param {Array} rampRows
 * @param {number} [width]
 * @param {number} [rowHeight]
 * @param {'Stepped' | 'SmoothStep'} [transitionType]
 * @returns {Buffer}
 */
export function generateStylizedRampPng(rampRows, width = 256, rowHeight = 32, transitionType = 'SmoothStep') {
  return encodePNG(renderStylizedRampImage(rampRows, width, rowHeight, transitionType));
}

// ---------------------------------------------------------------------------------------
// Octahedral normal codec
// ---------------------------------------------------------------------------------------

/**
 * Project a unit vector onto the 2D octahedron and map it into the unit square.
 *
 * A zero-length vector is not a direction: it resolves to the `normalize3` fallback (+Y) instead of
 * producing NaN, and the outline bake never reaches this path because it guarantees unit input.
 *
 * @param {number[]} normal
 * @returns {number[]} `[u, v]` inside [0, 1]
 */
export function encodeOctahedralNormal(normal) {
  if (!Array.isArray(normal) || normal.length < 3 || normal.slice(0, 3).some((value) => !Number.isFinite(value))) {
    throw new DccParameterError('encodeOctahedralNormal requires a finite 3-component vector');
  }
  const unit = normalize3([normal[0], normal[1], normal[2]]);
  const l1 = Math.abs(unit[0]) + Math.abs(unit[1]) + Math.abs(unit[2]);
  let projectedX = l1 > 1e-12 ? unit[0] / l1 : 0;
  let projectedY = l1 > 1e-12 ? unit[1] / l1 : 0;
  if (unit[2] < 0) {
    const signX = unit[0] >= 0 ? 1 : -1;
    const signY = unit[1] >= 0 ? 1 : -1;
    const wrappedX = (1 - Math.abs(projectedY)) * signX;
    const wrappedY = (1 - Math.abs(projectedX)) * signY;
    projectedX = wrappedX;
    projectedY = wrappedY;
  }
  return [round6(projectedX * 0.5 + 0.5), round6(projectedY * 0.5 + 0.5)];
}

/**
 * Reverse of `encodeOctahedralNormal`.
 *
 * @param {number} u
 * @param {number} v
 * @returns {number[]} unit normal
 */
export function decodeOctahedralNormal(u, v) {
  let projectedX = clamp(u, 0, 1) * 2 - 1;
  let projectedY = clamp(v, 0, 1) * 2 - 1;
  let z = 1 - Math.abs(projectedX) - Math.abs(projectedY);
  if (z < 0) {
    const signX = projectedX >= 0 ? 1 : -1;
    const signY = projectedY >= 0 ? 1 : -1;
    const wrappedX = (1 - Math.abs(projectedY)) * signX;
    const wrappedY = (1 - Math.abs(projectedX)) * signY;
    projectedX = wrappedX;
    projectedY = wrappedY;
  }
  return normalize3([projectedX, projectedY, z]);
}

/**
 * Angle in radians between two unit vectors (used to verify the octahedral round trip).
 *
 * @param {number[]} left
 * @param {number[]} right
 * @returns {number}
 */
export function normalAngleErrorRadians(left, right) {
  const dot = dot3(normalize3(left), normalize3(right));
  return Math.acos(clamp(dot, -1, 1));
}

// ---------------------------------------------------------------------------------------
// Edge preserving bilateral filter
// ---------------------------------------------------------------------------------------

/**
 * Single-channel bilateral filter with a precomputed spatial kernel and a 0..255 range LUT.
 *
 * The bilateral filter is the illumination estimator of the delighting model: it smooths shading
 * while keeping albedo edges, which is exactly the property that stops delighting from smearing
 * painted details into flat patches.
 *
 * @param {Float32Array} values
 * @param {number} width
 * @param {number} height
 * @param {number} radius integer >= 1
 * @param {number} sigmaSpatial in pixels
 * @param {number} sigmaRange in 0..255 units
 * @returns {Float32Array}
 */
export function bilateralFilterScalar(values, width, height, radius, sigmaSpatial, sigmaRange) {
  const clampedRadius = Math.max(1, Math.round(radius));
  const output = new Float32Array(values.length);
  const offsets = [];
  const spatialWeights = [];
  const spatialDenominator = 2 * Math.max(1e-6, sigmaSpatial) * Math.max(1e-6, sigmaSpatial);
  for (let offsetY = -clampedRadius; offsetY <= clampedRadius; offsetY += 1) {
    for (let offsetX = -clampedRadius; offsetX <= clampedRadius; offsetX += 1) {
      offsets.push([offsetX, offsetY]);
      spatialWeights.push(Math.exp(-(offsetX * offsetX + offsetY * offsetY) / spatialDenominator));
    }
  }
  const rangeDenominator = 2 * Math.max(1e-6, sigmaRange) * Math.max(1e-6, sigmaRange);
  const rangeLut = new Float32Array(256);
  for (let delta = 0; delta < 256; delta += 1) {
    rangeLut[delta] = Math.exp(-(delta * delta) / rangeDenominator);
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const centre = values[y * width + x];
      let weightTotal = 0;
      let valueTotal = 0;
      for (let tap = 0; tap < offsets.length; tap += 1) {
        const neighbourX = x + offsets[tap][0];
        const neighbourY = y + offsets[tap][1];
        if (neighbourX < 0 || neighbourX >= width || neighbourY < 0 || neighbourY >= height) {
          continue;
        }
        const neighbour = values[neighbourY * width + neighbourX];
        const delta = Math.min(255, Math.round(Math.abs(neighbour - centre)));
        const weight = spatialWeights[tap] * rangeLut[delta];
        weightTotal += weight;
        valueTotal += neighbour * weight;
      }
      output[y * width + x] = weightTotal > 0 ? valueTotal / weightTotal : centre;
    }
  }
  return output;
}

function meanOf(values) {
  let total = 0;
  for (let index = 0; index < values.length; index += 1) {
    total += values[index];
  }
  return values.length === 0 ? 0 : total / values.length;
}

function standardDeviationOf(values, average = meanOf(values)) {
  let total = 0;
  for (let index = 0; index < values.length; index += 1) {
    const delta = values[index] - average;
    total += delta * delta;
  }
  return values.length === 0 ? 0 : Math.sqrt(total / values.length);
}

function meanAbsoluteDeviation(values, reference) {
  let total = 0;
  for (let index = 0; index < values.length; index += 1) {
    total += Math.abs(values[index] - reference[index]);
  }
  return values.length === 0 ? 0 : total / values.length;
}

/**
 * Value of a 256-bin histogram at a cumulative fraction.
 *
 * @param {Uint32Array} histogram
 * @param {number} fraction
 * @returns {number}
 */
function percentileFromHistogram(histogram, fraction) {
  let total = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    total += histogram[value];
  }
  const target = total * fraction;
  let cumulative = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    cumulative += histogram[value];
    if (cumulative >= target) {
      return value;
    }
  }
  return histogram.length - 1;
}

/**
 * O(n) box blur through a summed-area table. Used only to *measure* how much low frequency
 * illumination is left in the albedo before and after delighting; the delighting itself uses the
 * edge-preserving bilateral base layer, because a box blur would leak albedo edges into the
 * illumination estimate.
 *
 * @param {Float32Array} values
 * @param {number} width
 * @param {number} height
 * @param {number} radius
 * @returns {Float32Array}
 */
function boxBlurScalar(values, width, height, radius) {
  const clampedRadius = Math.max(1, Math.round(radius));
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowTotal = 0;
    for (let x = 0; x < width; x += 1) {
      rowTotal += values[y * width + x];
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowTotal;
    }
  }
  const output = new Float32Array(values.length);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - clampedRadius);
    const y1 = Math.min(height - 1, y + clampedRadius);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - clampedRadius);
      const x1 = Math.min(width - 1, x + clampedRadius);
      const total =
        integral[(y1 + 1) * stride + (x1 + 1)] -
        integral[y0 * stride + (x1 + 1)] -
        integral[(y1 + 1) * stride + x0] +
        integral[y0 * stride + x0];
      output[y * width + x] = total / ((x1 - x0 + 1) * (y1 - y0 + 1));
    }
  }
  return output;
}

/**
 * Resolve `paletteHex` entries: accepts `#rrggbb`, `rrggbb` or an sRGB 8-bit triple.
 *
 * @param {Array<string | number[]>} [paletteHex]
 * @returns {number[][]}
 */
export function resolvePalette(paletteHex = []) {
  if (!Array.isArray(paletteHex)) {
    throw new DccParameterError('paletteHex must be an array of colours');
  }
  return paletteHex.map((entry, index) => {
    if (typeof entry === 'string') {
      return hexToRgb(entry);
    }
    if (Array.isArray(entry) && entry.length >= 3) {
      const triple = [0, 1, 2].map((component) => Number(entry[component]));
      if (triple.some((value) => !Number.isFinite(value))) {
        throw new DccParameterError(`paletteHex[${index}] is not a finite colour triple`);
      }
      return triple.map((value) => clamp(value, 0, 255));
    }
    throw new DccParameterError(`paletteHex[${index}] must be "#rrggbb" or an sRGB triple`);
  });
}

// ---------------------------------------------------------------------------------------
// Albedo delighting + stylisation
// ---------------------------------------------------------------------------------------

/**
 * Flatten baked lighting out of a photoreal albedo and push it towards a stylised palette.
 *
 * Pipeline (each step is a physical model, never a per-image special case):
 *   1. extract luminance and build the *base* layer with a wide edge-preserving bilateral filter —
 *      the base is the estimated illumination;
 *   2. divide the detail layer by the base (damped ratio) and re-centre it on the base mean, which
 *      removes shadow gradients while preserving painted detail and albedo edges;
 *   3. quantise the luminance ladder to `posterizeLevels` bands and restore the chroma;
 *   4. attract colours to the authored palette with a Gaussian falloff, so only colours already
 *      close to the target move;
 *   5. keep the result inside the physical albedo safe window with the monotone soft window.
 *
 * @param {object} albedo image or PNG bytes
 * @param {object} [options]
 * @returns {{ image: object, metrics: object }}
 */
export function delightAndStylizeAlbedo(albedo, options = {}) {
  const source = coerceTextureImage(albedo, 'albedo');
  if (!source) {
    throw new DccParameterError('delightAndStylizeAlbedo requires an albedo image');
  }
  const width = source.width;
  const height = source.height;
  const pixelCount = width * height;
  const delightStrength = clamp01(options.delightStrength ?? 0.65);
  const posterizeLevels = Math.max(2, Math.min(16, Math.round(options.posterizeLevels ?? 5)));
  const palette = resolvePalette(options.paletteHex ?? []);
  const palettePullStrength = clamp01(options.palettePullStrength ?? 0.45);
  const bilateralRadius = Math.max(1, Math.min(6, Math.round(options.bilateralRadius ?? 2)));
  const sigmaRange = clamp(options.sigmaRange ?? 0.25, 0.05, 1) * 255;
  const enforceSafeWindow = options.enforceSafeWindow !== false;
  const safeWindowMinimum = options.safeWindowMinimum ?? 35;
  const safeWindowMaximum = options.safeWindowMaximum ?? 235;

  const luminance = new Float32Array(pixelCount);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    luminance[pixel] = srgbLuminance(source.data[offset], source.data[offset + 1], source.data[offset + 2]);
  }
  const denoised = bilateralFilterScalar(
    luminance,
    width,
    height,
    bilateralRadius,
    Math.max(1, bilateralRadius * 0.7),
    sigmaRange,
  );
  const base = bilateralFilterScalar(
    denoised,
    width,
    height,
    bilateralRadius * 3 + 1,
    Math.max(1.5, (bilateralRadius * 3 + 1) * 0.7),
    sigmaRange * 1.6,
  );
  const baseMean = meanOf(base);
  // Pass 1: intrinsic reflectance. The base layer is the estimated illumination, so dividing the
  // detail layer by it removes baked lighting while painted detail and albedo edges survive.
  const delightLuminance = new Float32Array(pixelCount);
  const histogram = new Uint32Array(256);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const detailLuminance = denoised[pixel];
    const illumination = base[pixel];
    const ratio = clamp((detailLuminance + 1) / (illumination + 1), 0.2, 5);
    const delightedLuminance = clamp(baseMean * Math.pow(ratio, 0.75), 0, 255);
    const targetLuminance = detailLuminance + (delightedLuminance - detailLuminance) * delightStrength;
    delightLuminance[pixel] = targetLuminance;
    histogram[Math.min(255, Math.max(0, Math.round(targetLuminance)))] += 1;
  }
  // The posterised ladder spans the material's own value range with a bounded contrast
  // separation: a very flat delighted albedo is opened up at most 2.5x, so the bands read without
  // amplifying whatever illumination gradient survived. Stretching to the full 0..255 range would
  // turn a flat albedo's residual shading into the dominant signal, which is exactly what
  // delighting removed.
  const lowerPercentile = percentileFromHistogram(histogram, 0.02);
  const upperPercentile = percentileFromHistogram(histogram, 0.98);
  const sourceSpan = Math.max(1, upperPercentile - lowerPercentile);
  const ladderGain = Math.min(2.5, Math.max(1, 96 / sourceSpan));
  const ladderCentre = (lowerPercentile + upperPercentile) / 2;
  const ladderMinimum = clamp(ladderCentre - (sourceSpan * ladderGain) / 2, 0, 255);
  const ladderMaximum = clamp(ladderCentre + (sourceSpan * ladderGain) / 2, 0, 255);
  const ladderSpan = Math.max(1e-6, ladderMaximum - ladderMinimum);
  const output = Buffer.allocUnsafe(pixelCount * 4);
  const posterizeBands = new Set();
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    const detailLuminance = denoised[pixel];
    const expanded = clamp(ladderCentre + (delightLuminance[pixel] - ladderCentre) * ladderGain, 0, 255);
    const bandIndex = Math.min(
      posterizeLevels - 1,
      Math.max(0, Math.round(((expanded - ladderMinimum) / ladderSpan) * (posterizeLevels - 1))),
    );
    const finalLuminance = clamp(
      ladderMinimum + (bandIndex / (posterizeLevels - 1)) * ladderSpan,
      0,
      255,
    );
    posterizeBands.add(Math.round(finalLuminance));
    const scale = detailLuminance > 1e-3 ? finalLuminance / detailLuminance : 0;
    let red = clamp(source.data[offset] * scale, 0, 255);
    let green = clamp(source.data[offset + 1] * scale, 0, 255);
    let blue = clamp(source.data[offset + 2] * scale, 0, 255);
    if (palette.length > 0) {
      let nearest = palette[0];
      let nearestDistance = Number.POSITIVE_INFINITY;
      for (const entry of palette) {
        const deltaRed = red - entry[0];
        const deltaGreen = green - entry[1];
        const deltaBlue = blue - entry[2];
        const distance = deltaRed * deltaRed + deltaGreen * deltaGreen + deltaBlue * deltaBlue;
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearest = entry;
        }
      }
      const distance = Math.sqrt(nearestDistance);
      const influence = Math.exp(-(distance * distance) / (2 * 170 * 170));
      const weight = palettePullStrength * influence;
      red = red + (nearest[0] - red) * weight;
      green = green + (nearest[1] - green) * weight;
      blue = blue + (nearest[2] - blue) * weight;
    }
    output[offset] = clampByte(red);
    output[offset + 1] = clampByte(green);
    output[offset + 2] = clampByte(blue);
    output[offset + 3] = source.data[offset + 3];
  }
  let image = { width, height, channels: 4, data: output };
  let safeWindowStats = null;
  if (enforceSafeWindow) {
    const windowed = applyAlbedoSafeWindow(image, { minimum: safeWindowMinimum, maximum: safeWindowMaximum });
    image = windowed.image;
    safeWindowStats = windowed.stats;
  }
  const finalLuminance = new Float32Array(pixelCount);
  const distinctLevels = new Set();
  const posterizeLevelsBeforeWindow = new Set();
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    const value = srgbLuminance(image.data[offset], image.data[offset + 1], image.data[offset + 2]);
    finalLuminance[pixel] = value;
    distinctLevels.add(Math.round(value));
    posterizeLevelsBeforeWindow.add(
      Math.round(srgbLuminance(output[offset], output[offset + 1], output[offset + 2])),
    );
  }
  const illuminationRadius = bilateralRadius * 3 + 1;
  const illuminationBefore = boxBlurScalar(luminance, width, height, illuminationRadius);
  const illuminationAfter = boxBlurScalar(finalLuminance, width, height, illuminationRadius);
  const illuminationMeanBefore = meanOf(illuminationBefore);
  const illuminationMeanAfter = meanOf(illuminationAfter);
  const luminanceMeanBefore = meanOf(luminance);
  const luminanceMeanAfter = meanOf(finalLuminance);
  return {
    image,
    metrics: {
      width,
      height,
      delightStrength: round6(delightStrength),
      posterizeLevels,
      paletteColourCount: palette.length,
      palettePullStrength: round6(palettePullStrength),
      bilateralRadius,
      luminanceMeanBefore: round6(luminanceMeanBefore),
      luminanceMeanAfter: round6(luminanceMeanAfter),
      luminanceStdDevBefore: round6(standardDeviationOf(luminance, luminanceMeanBefore)),
      luminanceStdDevAfter: round6(standardDeviationOf(finalLuminance, luminanceMeanAfter)),
      detailEnergyBefore: round6(meanAbsoluteDeviation(luminance, base)),
      detailEnergyAfter: round6(meanAbsoluteDeviation(finalLuminance, base)),
      illuminationStdDevBefore: round6(standardDeviationOf(illuminationBefore, illuminationMeanBefore)),
      illuminationStdDevAfter: round6(standardDeviationOf(illuminationAfter, illuminationMeanAfter)),
      illuminationMeanBefore: round6(illuminationMeanBefore),
      illuminationMeanAfter: round6(illuminationMeanAfter),
      illuminationRadiusPixels: illuminationRadius,
      posterizeBandCount: posterizeBands.size,
      ladderMinimum: round6(ladderMinimum),
      ladderMaximum: round6(ladderMaximum),
      ladderGain: round6(ladderGain),
      ladderSourcePercentiles: [lowerPercentile, upperPercentile],
      distinctLuminanceLevelsBeforeWindow: posterizeLevelsBeforeWindow.size,
      distinctLuminanceLevelsAfter: distinctLevels.size,
      safeWindow: safeWindowStats,
      safeWindowMinimum,
      safeWindowMaximum,
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.tex.stylized_ramp_and_delight
// ---------------------------------------------------------------------------------------

/**
 * @param {object} state
 * @param {number} resolution
 * @returns {{ image: object, sourceType: string }}
 */
function readStylizedAlbedoSource(state, resolution) {
  const source = coerceTextureImage(state.textures?.albedo, 'albedo');
  if (source) {
    return {
      image: { width: resolution, height: resolution, channels: 4, data: resampleRgba(source, resolution, resolution) },
      sourceType: 'AlbedoTexture',
    };
  }
  const material = state.materials?.[0] ?? {};
  const factor = Array.isArray(material.baseColorFactor) ? material.baseColorFactor : [0.8, 0.8, 0.8, 1];
  const data = Buffer.allocUnsafe(resolution * resolution * 4);
  const red = clampByte(clamp01(factor[0]) * 255);
  const green = clampByte(clamp01(factor[1]) * 255);
  const blue = clampByte(clamp01(factor[2]) * 255);
  for (let pixel = 0; pixel < resolution * resolution; pixel += 1) {
    data[pixel * 4] = red;
    data[pixel * 4 + 1] = green;
    data[pixel * 4 + 2] = blue;
    data[pixel * 4 + 3] = 255;
  }
  return {
    image: { width: resolution, height: resolution, channels: 4, data },
    sourceType: 'MaterialBaseColor',
  };
}

/**
 * Soften the tangent-space normal map by scaling the XY perturbation of every texel.
 *
 * @param {object} image
 * @param {number} softenFactor 0 = untouched, 1 = almost flat
 * @returns {object}
 */
export function softenNormalMap(image, softenFactor) {
  const source = coerceTextureImage(image, 'normal');
  if (!source) {
    return null;
  }
  const soften = clamp01(softenFactor);
  const factor = 1 - soften * 0.85;
  const data = Buffer.allocUnsafe(source.width * source.height * 4);
  for (let pixel = 0; pixel < source.width * source.height; pixel += 1) {
    const offset = pixel * 4;
    let normalX = (source.data[offset] / 255) * 2 - 1;
    let normalY = (source.data[offset + 1] / 255) * 2 - 1;
    const normalZ = Math.max(0.02, (source.data[offset + 2] / 255) * 2 - 1);
    normalX *= factor;
    normalY *= factor;
    const unit = normalize3([normalX, normalY, normalZ]);
    data[offset] = clampByte((unit[0] * 0.5 + 0.5) * 255);
    data[offset + 1] = clampByte((unit[1] * 0.5 + 0.5) * 255);
    data[offset + 2] = clampByte((unit[2] * 0.5 + 0.5) * 255);
    data[offset + 3] = source.data[offset + 3];
  }
  return { width: source.width, height: source.height, channels: 4, data };
}

/**
 * Converge the roughness channel of an ORM map into the stylised band.
 *
 * Convergence is deliberately partial (half by default): the authored roughness variation is what
 * keeps a toon material from turning into flat plastic, so the operator pulls the mean into the
 * band instead of overwriting the map.
 *
 * @param {object} image
 * @param {number} targetRoughness 0..1
 * @param {number} [convergeStrength]
 * @returns {object}
 */
export function convergeOrmRoughness(image, targetRoughness, convergeStrength = 0.5) {
  const source = coerceTextureImage(image, 'orm');
  if (!source) {
    return null;
  }
  const target = clamp01(targetRoughness) * 255;
  const strength = clamp01(convergeStrength);
  const data = Buffer.from(source.data);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset + 1] = clampByte(data[offset + 1] + (target - data[offset + 1]) * strength);
  }
  return { width: source.width, height: source.height, channels: 4, data };
}

/**
 * `op.tex.stylized_ramp_and_delight`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function stylizedRampAndDelight({ state, params }) {
  const rows = decodeRampRows(params.rampRows);
  const audit = auditRampMonotonicity(rows, { luminanceTolerance: params.rampMonotonicityTolerance });
  if (!audit.pass) {
    throw new DccParameterError(
      `Stylized ramp rejected: ${audit.issues.map((issue) => issue.message).join('; ')}`,
      audit.issues,
    );
  }
  const rampImage = renderStylizedRampImage(
    rows,
    params.rampWidth,
    params.rampRowHeight,
    params.rampTransitionType,
  );
  const rampPng = generateStylizedRampPng(rows, params.rampWidth, params.rampRowHeight, params.rampTransitionType);
  const resolution = params.resolution;
  const albedoSource = readStylizedAlbedoSource(state, resolution);
  const [safeWindowMinimum, safeWindowMaximum] = DEFAULT_ALBEDO_RANGE_NON_METAL;
  const delighted = delightAndStylizeAlbedo(albedoSource.image, {
    delightStrength: params.delightStrength,
    posterizeLevels: params.posterizeLevels,
    paletteHex: params.paletteHex,
    palettePullStrength: params.palettePullStrength,
    bilateralRadius: params.bilateralRadius,
    sigmaRange: params.bilateralSigmaRange,
    enforceSafeWindow: true,
    safeWindowMinimum,
    safeWindowMaximum,
  });
  const next = cloneAssetState(state);
  next.textures = {
    ...next.textures,
    albedo: { ...delighted.image, roleType: 'Albedo' },
    ramp: {
      ...rampImage,
      roleType: 'Ramp',
      rampTextureRole: 'ramp',
      transitionType: params.rampTransitionType,
      toonBandCount: rampImage.rowCount,
    },
  };
  if (next.textures.normal) {
    const softened = softenNormalMap(next.textures.normal, params.normalSoftenFactor);
    if (softened) {
      next.textures.normal = { ...softened, roleType: 'Normal' };
    }
  }
  if (next.textures.orm) {
    const converged = convergeOrmRoughness(next.textures.orm, params.targetRoughness);
    if (converged) {
      next.textures.orm = { ...converged, roleType: 'Orm' };
    }
  }
  const materials = next.materials.length > 0 ? next.materials : [{ slotIndex: 0, materialName: `MI_${next.assetName}` }];
  next.materials = materials.map((material) => ({
    ...material,
    shadingModelType: 'StylizedToon',
    rampTextureRole: 'ramp',
    toonBandCount: rampImage.rowCount,
    toonRampRowHeight: rampImage.rowHeight,
    toonRampTransitionType: params.rampTransitionType,
    toonPosterizeLevels: params.posterizeLevels,
    roughnessFactor: round6(params.targetRoughness),
    stylizedNormalSoftenFactor: round6(params.normalSoftenFactor),
  }));
  return {
    state: next,
    stats: {
      resolution,
      rampWidth: rampImage.width,
      rampRowHeight: rampImage.rowHeight,
      rampRowCount: rampImage.rowCount,
      rampTransitionType: params.rampTransitionType,
      rampTextureRole: 'ramp',
      toonBandCount: rampImage.rowCount,
      rampPngSha256: sha256(rampPng),
      rampPngByteLength: rampPng.length,
      rampAudit: {
        pass: audit.pass,
        rowCount: audit.rowCount,
        totalLuminanceGain: audit.totalLuminanceGain,
        rows: audit.rows,
      },
      albedoSourceType: albedoSource.sourceType,
      delight: delighted.metrics,
      normalSoftenFactor: round6(params.normalSoftenFactor),
      targetRoughness: round6(params.targetRoughness),
    },
  };
}

// ---------------------------------------------------------------------------------------
// op.vertex.bake_smooth_outline_normals
// ---------------------------------------------------------------------------------------

/**
 * Weld vertices whose positions are within `tolerance` of each other using a spatial hash, so a
 * hard-edge split corner (three duplicated vertices) resolves to one physical vertex.
 *
 * @param {number[][]} positions
 * @param {number} tolerance meters
 * @returns {{ weldIndexOf: number[], weldedPositions: number[][], weldedVertexCount: number }}
 */
export function buildToleranceWeld(positions, tolerance) {
  const cellSize = Math.max(1e-9, tolerance);
  const toleranceSquared = cellSize * cellSize;
  const buckets = new Map();
  const weldIndexOf = new Array(positions.length);
  const weldedPositions = [];
  for (let vertex = 0; vertex < positions.length; vertex += 1) {
    const position = positions[vertex];
    const cellX = Math.floor(position[0] / cellSize);
    const cellY = Math.floor(position[1] / cellSize);
    const cellZ = Math.floor(position[2] / cellSize);
    let match = -1;
    for (let offsetX = -1; offsetX <= 1 && match < 0; offsetX += 1) {
      for (let offsetY = -1; offsetY <= 1 && match < 0; offsetY += 1) {
        for (let offsetZ = -1; offsetZ <= 1 && match < 0; offsetZ += 1) {
          const key = `${cellX + offsetX}|${cellY + offsetY}|${cellZ + offsetZ}`;
          const bucket = buckets.get(key);
          if (!bucket) {
            continue;
          }
          for (const candidate of bucket) {
            const reference = weldedPositions[candidate];
            const deltaX = reference[0] - position[0];
            const deltaY = reference[1] - position[1];
            const deltaZ = reference[2] - position[2];
            if (deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ <= toleranceSquared + 1e-18) {
              match = candidate;
              break;
            }
          }
        }
      }
    }
    if (match < 0) {
      match = weldedPositions.length;
      weldedPositions.push([position[0], position[1], position[2]]);
    }
    weldIndexOf[vertex] = match;
    const key = `${cellX}|${cellY}|${cellZ}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(match);
    } else {
      buckets.set(key, [match]);
    }
  }
  return { weldIndexOf, weldedPositions, weldedVertexCount: weldedPositions.length };
}

/**
 * Angle at `corner` of the triangle (`a`, `b`, `c`) in radians.
 *
 * @param {number[]} a
 * @param {number[]} b
 * @param {number[]} c
 * @returns {number}
 */
function interiorAngleAtCorner(a, b, c) {
  const edgeAB = subtract3(b, a);
  const edgeAC = subtract3(c, a);
  const lengthAB = Math.hypot(edgeAB[0], edgeAB[1], edgeAB[2]);
  const lengthAC = Math.hypot(edgeAC[0], edgeAC[1], edgeAC[2]);
  if (!(lengthAB > 1e-12) || !(lengthAC > 1e-12)) {
    return 0;
  }
  const cosine = clamp(dot3(edgeAB, edgeAC) / (lengthAB * lengthAC), -1, 1);
  return Math.acos(cosine);
}

/**
 * Position-welded area x angle weighted smooth normals for one mesh.
 *
 * @param {object} mesh
 * @param {number} tolerance
 * @returns {object}
 */
function buildSmoothOutlineNormals(mesh, tolerance) {
  const weld = buildToleranceWeld(mesh.positions, tolerance);
  const accumulated = weld.weldedPositions.map(() => [0, 0, 0]);
  const areaAccumulated = weld.weldedPositions.map(() => [0, 0, 0]);
  const vertexNormalAccumulated = weld.weldedPositions.map(() => [0, 0, 0]);
  const vertexNormalCount = new Float64Array(weld.weldedVertexCount);
  for (const triangle of mesh.indices) {
    const [indexA, indexB, indexC] = triangle;
    const positionA = mesh.positions[indexA];
    const positionB = mesh.positions[indexB];
    const positionC = mesh.positions[indexC];
    const edgeAB = subtract3(positionB, positionA);
    const edgeAC = subtract3(positionC, positionA);
    const normalVector = cross3(edgeAB, edgeAC);
    const magnitude = Math.hypot(normalVector[0], normalVector[1], normalVector[2]);
    const area = magnitude * 0.5;
    const faceNormal =
      magnitude > 1e-12 ? [normalVector[0] / magnitude, normalVector[1] / magnitude, normalVector[2] / magnitude] : [0, 1, 0];
    for (const [cornerIndex, corner] of [indexA, indexB, indexC].entries()) {
      const welded = weld.weldIndexOf[corner];
      const angle =
        cornerIndex === 0
          ? interiorAngleAtCorner(positionA, positionB, positionC)
          : cornerIndex === 1
            ? interiorAngleAtCorner(positionB, positionC, positionA)
            : interiorAngleAtCorner(positionC, positionA, positionB);
      const weight = area * angle;
      accumulated[welded][0] += faceNormal[0] * weight;
      accumulated[welded][1] += faceNormal[1] * weight;
      accumulated[welded][2] += faceNormal[2] * weight;
      areaAccumulated[welded][0] += faceNormal[0] * area;
      areaAccumulated[welded][1] += faceNormal[1] * area;
      areaAccumulated[welded][2] += faceNormal[2] * area;
    }
  }
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const welded = weld.weldIndexOf[vertex];
    const normal = mesh.normals?.[vertex];
    if (normal) {
      vertexNormalAccumulated[welded][0] += normal[0];
      vertexNormalAccumulated[welded][1] += normal[1];
      vertexNormalAccumulated[welded][2] += normal[2];
      vertexNormalCount[welded] += 1;
    }
  }
  let fallbackNormalCount = 0;
  let zeroVectorCount = 0;
  const weldedNormals = weld.weldedPositions.map((_, welded) => {
    let value = accumulated[welded];
    if (!(Math.hypot(value[0], value[1], value[2]) > 1e-12)) {
      fallbackNormalCount += 1;
      value = areaAccumulated[welded];
    }
    if (!(Math.hypot(value[0], value[1], value[2]) > 1e-12)) {
      fallbackNormalCount += 1;
      value = vertexNormalAccumulated[welded];
    }
    if (!(Math.hypot(value[0], value[1], value[2]) > 1e-12)) {
      // Fully degenerate welded vertex (no valid triangle, no input normal): +Y is the documented
      // identity, and it is counted so a caller can assert that no encoding is ever a zero vector.
      zeroVectorCount += 1;
      return [0, 1, 0];
    }
    return normalize3(value).map(round6);
  });
  return { weld, weldedNormals, fallbackNormalCount, zeroVectorCount };
}

/**
 * `op.vertex.bake_smooth_outline_normals`
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function bakeSmoothOutlineNormals({ state, params }) {
  const attributeType = params.targetAttributeType;
  if (!['TexCoord1Octahedral', 'Color0Rgb'].includes(attributeType)) {
    throw new DccParameterError(
      `targetAttributeType must be TexCoord1Octahedral|Color0Rgb, got "${String(attributeType)}"`,
    );
  }
  const tolerance = Math.max(1e-9, params.weldToleranceMeters);
  const next = cloneAssetState(state);
  const meshStats = [];
  let maximumRoundTripError = 0;
  let totalRoundTripError = 0;
  let encodedVertexCount = 0;
  let zeroVectorCount = 0;
  let fallbackNormalCount = 0;
  next.meshes = next.meshes.map((mesh) => {
    const { weld, weldedNormals, fallbackNormalCount: meshFallback, zeroVectorCount: meshZero } =
      buildSmoothOutlineNormals(mesh, tolerance);
    const uv1s = attributeType === 'TexCoord1Octahedral' ? new Array(mesh.positions.length) : null;
    const colors = attributeType === 'Color0Rgb' ? new Array(mesh.positions.length) : null;
    for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
      const normal = weldedNormals[weld.weldIndexOf[vertex]];
      if (uv1s) {
        const [u, v] = encodeOctahedralNormal(normal);
        uv1s[vertex] = [u, v];
        const decoded = decodeOctahedralNormal(u, v);
        const error = normalAngleErrorRadians(normal, decoded);
        maximumRoundTripError = Math.max(maximumRoundTripError, error);
        totalRoundTripError += error;
        encodedVertexCount += 1;
      }
      if (colors) {
        const alpha = mesh.colors?.[vertex]?.[3];
        colors[vertex] = [
          round6(normal[0] * 0.5 + 0.5),
          round6(normal[1] * 0.5 + 0.5),
          round6(normal[2] * 0.5 + 0.5),
          round6(alpha === undefined ? 1 : clamp01(alpha)),
        ];
        // COLOR_0 stores the unit vector directly; the round trip is a plain remap, not an
        // octahedral projection, so the verification mirrors that.
        const decoded = normalize3([
          colors[vertex][0] * 2 - 1,
          colors[vertex][1] * 2 - 1,
          colors[vertex][2] * 2 - 1,
        ]);
        const error = normalAngleErrorRadians(normal, decoded);
        maximumRoundTripError = Math.max(maximumRoundTripError, error);
        totalRoundTripError += error;
        encodedVertexCount += 1;
      }
    }
    zeroVectorCount += meshZero;
    fallbackNormalCount += meshFallback;
    meshStats.push({
      name: mesh.name,
      vertexCount: mesh.positions.length,
      weldedVertexCount: weld.weldedVertexCount,
      splitCornerCount: mesh.positions.length - weld.weldedVertexCount,
      fallbackNormalCount: meshFallback,
      zeroVectorCount: meshZero,
    });
    return {
      ...mesh,
      uv1s: uv1s ?? mesh.uv1s,
      colors: colors ?? mesh.colors,
    };
  });
  const materials = next.materials.length > 0 ? next.materials : [{ slotIndex: 0, materialName: `MI_${next.assetName}` }];
  next.materials = materials.map((material) => ({
    ...material,
    outlineWidthMeters: round6(params.outlineWidthMeters),
    outlineNormalAttributeType: attributeType,
  }));
  // Hard guarantee, not a hope: the octahedral/COLOR_0 codecs are lossless enough that a violation
  // here would mean a real regression, so the operator refuses to publish a broken bake.
  if (maximumRoundTripError > 0.02) {
    throw new DccError(
      `Smooth outline normals do not survive their own encoding: worst round trip ${round6(maximumRoundTripError)} rad`,
      'DccOutlineNormalError',
    );
  }
  return {
    state: next,
    stats: {
      targetAttributeType: attributeType,
      outlineWidthMeters: round6(params.outlineWidthMeters),
      weldToleranceMeters: round6(tolerance),
      meshes: meshStats,
      weldedVertexCount: meshStats.reduce((total, entry) => total + entry.weldedVertexCount, 0),
      splitCornerCount: meshStats.reduce((total, entry) => total + entry.splitCornerCount, 0),
      encodedVertexCount,
      zeroVectorCount,
      fallbackNormalCount,
      maximumRoundTripErrorRadians: round6(maximumRoundTripError),
      meanRoundTripErrorRadians: encodedVertexCount === 0 ? 0 : round6(totalRoundTripError / encodedVertexCount),
      materialSlotCount: next.materials.length,
    },
  };
}

/**
 * Register the two stylized-ramp operators against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerStylizedRampOperators(router) {
  router.registerBackendHandler({
    operatorId: 'op.tex.stylized_ramp_and_delight',
    backendType: 'BuiltinNode',
    priority: 100,
    label: 'BuiltinNode:op.tex.stylized_ramp_and_delight',
    isAvailable: () => true,
    execute: stylizedRampAndDelight,
  });
  router.registerBackendHandler({
    operatorId: 'op.vertex.bake_smooth_outline_normals',
    backendType: 'BuiltinNode',
    priority: 100,
    label: 'BuiltinNode:op.vertex.bake_smooth_outline_normals',
    isAvailable: () => true,
    execute: bakeSmoothOutlineNormals,
  });
  return router;
}