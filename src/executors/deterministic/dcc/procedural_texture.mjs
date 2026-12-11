/**
 * Maho DCC Foundry — procedural PBR texture graph compositor (built-in zero-dependency backend).
 *
 * Registers `op.tex.procedural_pbr_graph` and provides the deterministic texture kernel it is
 * built from:
 *   - `rasterizeMeshMasksToUv`: UV0 barycentric rasterisation of the `COLOR_0` semantic mask set
 *     (R = Curvature, G = VertexAO, B = UpMask, A = GroundGradient) plus multi-round UV-island
 *     edge dilation, so a texture seam never samples an unwritten black texel;
 *   - `heightFieldToNormalMap`: Sobel height-to-tangent-space-normal conversion producing strict
 *     OpenGL +Y unit normals;
 *   - `fbm` / `worley` / `scratches` / `stripes` / `grimeDrips`: deterministic, tileable noise
 *     primitives with zero `Math.random()`;
 *   - `createProceduralPbrCheckerPng`: a 2x2 visual inspection card of the four produced channels.
 *
 * Physical conventions (iron law, never per-asset special cases):
 *   - texture byte order is straight (non-premultiplied) RGBA8, row 0 = v = 0 (the glTF UV
 *     convention, +V downwards), which is also PNG's row order;
 *   - ORM: R = ambient occlusion, G = roughness, B = metallic;
 *   - normal: tangent space, OpenGL +Y up, unit length, `0.5 * n + 0.5` encoded;
 *   - albedo stays inside the physical safe window when `enforceSafeWindow` is on, via a monotone
 *     soft window (`applyAlbedoSafeWindow`) instead of a destructive hard clip.
 *
 * The four channels are audited with the existing Foundry auditors: `auditAlbedo`, `auditRoughness`
 * (over the G channel of ORM) and `auditNormal` (the normal-map audit of `core/pbr_auditor.mjs`);
 * the results are published under `stats.metrics.pbrAudit`.
 *
 * Industrial provenance:
 *   - area/angle weighted vertex normals and the hard-edge model follow
 *     `Engine/Source/Runtime/Engine/Private/StaticMeshBuild.cpp` (`BuildVertexNormals`);
 *   - the four-channel semantic mask stack (curvature / AO / up / ground) is the standard
 *     vertex-colour weathering workflow of UE material functions;
 *   - Sobel height-to-normal is the standard finite-difference tangent-space derivation used by
 *     the engine's normal-from-height helpers;
 *   - whiteout normal composition `normalize(vec3(a.xy + b.xy, a.z * b.z))` is UE's
 *     `BlendAngleCorrectedNormals` model, used here to mix the procedural height normal into an
 *     existing source normal map without flattening it.
 */

import { decodePNG, encodePNG, imageToRGBA } from '../support/png_codec.mjs';
import { auditAlbedo, auditNormal, auditRoughness } from '../support/pbr_auditor.mjs';
import {
  DccParameterError,
  clamp,
  clamp01,
  cloneAssetState,
  computePositionBounds,
  round6,
} from './operator_ir.mjs';

// ---------------------------------------------------------------------------------------
// Frozen layer vocabulary
// ---------------------------------------------------------------------------------------

/**
 * Compact layer codes used by the frozen `layers` parameter (a `vectorList` of
 * `[layerCode, strength, auxiliary]` triples). The operator table can only carry numeric
 * vectors, so every layer type owns a stable integer code; `encodeLayerStack` turns the readable
 * `{ layerType, strength }` specs back into that triple form.
 */
export const PROCEDURAL_LAYER_CODES = Object.freeze({
  RecolorGrade: 1,
  EdgeWear: 2,
  CavityDirt: 3,
  GroundGrime: 4,
  TopDustOrSnow: 5,
  RustPatches: 6,
  EmissiveAccent: 7,
});

const LAYER_TYPE_BY_CODE = Object.freeze(
  Object.fromEntries(Object.entries(PROCEDURAL_LAYER_CODES).map(([layerType, code]) => [code, layerType])),
);

/**
 * Canonical wasteland stack applied when the recipe leaves `layers` empty: a graded base colour,
 * edge wear on convex ridges, dirt in cavities, grime near the ground, dust on upward faces,
 * heavy rust patches and sparse emissive accents, in that physical order.
 */
export const DEFAULT_LAYER_STACK = Object.freeze([
  Object.freeze({ layerType: 'RecolorGrade', strength: 0.6 }),
  Object.freeze({ layerType: 'EdgeWear', strength: 0.78 }),
  Object.freeze({ layerType: 'CavityDirt', strength: 0.82 }),
  Object.freeze({ layerType: 'GroundGrime', strength: 0.8 }),
  Object.freeze({ layerType: 'TopDustOrSnow', strength: 0.45 }),
  Object.freeze({ layerType: 'RustPatches', strength: 0.72 }),
  Object.freeze({ layerType: 'EmissiveAccent', strength: 0.4 }),
]);

/**
 * Default layer palette in sRGB 8-bit triples, indexed by `layerCode - 1`:
 * the grade tint, worn metal, cavity dirt, ground grime, dust/snow, rust and emissive accent.
 */
export const DEFAULT_LAYER_PALETTE = Object.freeze([
  Object.freeze([150, 116, 86]),
  Object.freeze([188, 192, 196]),
  Object.freeze([46, 40, 34]),
  Object.freeze([62, 54, 40]),
  Object.freeze([206, 202, 190]),
  Object.freeze([138, 76, 36]),
  Object.freeze([255, 148, 48]),
]);

export const PROCEDURAL_TEXTURE_OPERATOR_IDS = Object.freeze(['op.tex.procedural_pbr_graph']);

/**
 * Tangential slope per UV unit of height. The height field is expressed in UV space, so a texel
 * step of `1 / resolution` becomes `resolution` UV units; the Sobel derivative of
 * `heightFieldToNormalMap` yields exactly the per-texel difference for a linear slope, which makes
 * `strength = resolution * NORMAL_GRADIENT_SCALE * normalStrength` resolution independent: the
 * same asset at 256 or 1024 keeps the same relief angle. 0.075 reads a 2 cm rust relief as a
 * ~15 degree tilt at `normalStrength = 1`, the only authoring knob above it.
 */
const NORMAL_GRADIENT_SCALE = 0.075;

/**
 * Hard cap on the tangent slope so a single degenerate height texel cannot flip a normal. The cap
 * stays below one so the recovered Z component is always a real square root and every encoded
 * texel is a unit vector.
 */
const NORMAL_SLOPE_LIMIT = 0.98;

// ---------------------------------------------------------------------------------------
// Small scalar helpers
// ---------------------------------------------------------------------------------------

/**
 * @param {number} edge0
 * @param {number} edge1
 * @param {number} value
 * @returns {number}
 */
function smoothstep(edge0, edge1, value) {
  if (!(edge1 > edge0)) {
    return value >= edge1 ? 1 : 0;
  }
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * @param {number} left
 * @param {number} right
 * @param {number} weight
 * @returns {number}
 */
function mix(left, right, weight) {
  return left + (right - left) * weight;
}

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
 * Rec.709 relative luminance of an sRGB 8-bit triple (the same weights the Foundry auditors use).
 *
 * @param {number} red
 * @param {number} green
 * @param {number} blue
 * @returns {number}
 */
export function srgbLuminance(red, green, blue) {
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/**
 * Parse `#RRGGBB` (or `RRGGBB`) into an sRGB 8-bit triple.
 *
 * @param {string} hexValue
 * @returns {number[]}
 */
export function hexToRgb(hexValue) {
  const cleaned = String(hexValue).trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    throw new DccParameterError(`"${String(hexValue)}" is not a #RRGGBB colour literal`);
  }
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ];
}

/**
 * Format an sRGB 8-bit triple as `#rrggbb`.
 *
 * @param {number[]} rgb
 * @returns {string}
 */
export function rgbToHex(rgb) {
  return `#${rgb
    .slice(0, 3)
    .map((value) => clampByte(value).toString(16).padStart(2, '0'))
    .join('')}`;
}

const HSL_SCRATCH = new Float64Array(3);
const RGB_SCRATCH = new Float64Array(3);

/**
 * RGB (0..255) to HSL (0..1) written into `out`; allocation-free so the per-texel stack can call
 * it hundreds of thousands of times without producing garbage.
 *
 * @param {number} red
 * @param {number} green
 * @param {number} blue
 * @param {Float64Array | number[]} out
 * @returns {Float64Array | number[]}
 */
function rgbToHslInto(red, green, blue, out) {
  const r = clamp01(red / 255);
  const g = clamp01(green / 255);
  const b = clamp01(blue / 255);
  const maximum = Math.max(r, g, b);
  const minimum = Math.min(r, g, b);
  const lightness = (maximum + minimum) / 2;
  let hue = 0;
  let saturation = 0;
  if (maximum - minimum > 1e-9) {
    const delta = maximum - minimum;
    saturation = lightness > 0.5 ? delta / (2 - maximum - minimum) : delta / (maximum + minimum);
    if (maximum === r) {
      hue = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
    } else if (maximum === g) {
      hue = ((b - r) / delta + 2) / 6;
    } else {
      hue = ((r - g) / delta + 4) / 6;
    }
  }
  out[0] = hue;
  out[1] = saturation;
  out[2] = lightness;
  return out;
}

/**
 * @param {number} hue
 * @param {number} saturation
 * @param {number} lightness
 * @param {Float64Array | number[]} out
 * @returns {Float64Array | number[]}
 */
function hslToRgbInto(hue, saturation, lightness, out) {
  const wrappedHue = ((hue % 1) + 1) % 1;
  if (!(saturation > 1e-9)) {
    const value = lightness * 255;
    out[0] = value;
    out[1] = value;
    out[2] = value;
    return out;
  }
  const q = lightness < 0.5 ? lightness * (1 + saturation) : lightness + saturation - lightness * saturation;
  const p = 2 * lightness - q;
  const channel = (t) => {
    let wrapped = t;
    if (wrapped < 0) {
      wrapped += 1;
    }
    if (wrapped > 1) {
      wrapped -= 1;
    }
    if (wrapped < 1 / 6) {
      return p + (q - p) * 6 * wrapped;
    }
    if (wrapped < 1 / 2) {
      return q;
    }
    if (wrapped < 2 / 3) {
      return p + (q - p) * (2 / 3 - wrapped) * 6;
    }
    return p;
  };
  out[0] = channel(wrappedHue + 1 / 3) * 255;
  out[1] = channel(wrappedHue) * 255;
  out[2] = channel(wrappedHue - 1 / 3) * 255;
  return out;
}

// ---------------------------------------------------------------------------------------
// Deterministic tileable noise
// ---------------------------------------------------------------------------------------

/**
 * 32-bit integer hash ("triple32"-style finaliser). Deterministic on every machine because every
 * multiply goes through `Math.imul`, i.e. exact 32-bit wraparound.
 *
 * @param {number} x
 * @param {number} y
 * @param {number} seed
 * @returns {number} unsigned 32-bit hash
 */
function hashUint32(x, y, seed) {
  let hash = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x85ebca6b) ^ Math.imul(seed | 0, 0xc2b2ae35);
  hash = Math.imul(hash ^ (hash >>> 15), 0x2545f491);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0x27d4eb2d);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} seed
 * @returns {number} uniform value in [0, 1)
 */
function hashUnit(x, y, seed) {
  return hashUint32(x, y, seed) / 4294967296;
}

/**
 * Wrap a lattice cell index into `[0, cells)` so the noise tiles across the UV seam.
 *
 * @param {number} value
 * @param {number} cells
 * @returns {number}
 */
function wrapCell(value, cells) {
  const wrapped = value % cells;
  return wrapped < 0 ? wrapped + cells : wrapped;
}

function quinticFade(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Tileable 2D value noise.
 *
 * @param {number} u coordinate in tile space (0..1 tiles exactly)
 * @param {number} v coordinate in tile space (0..1 tiles exactly)
 * @param {number} [cellsX] lattice cells along U
 * @param {number} [cellsY] lattice cells along V
 * @param {number} [seed]
 * @param {boolean} [tile]
 * @returns {number} value in [0, 1]
 */
export function valueNoise01(u, v, cellsX = 4, cellsY = cellsX, seed = 0, tile = true) {
  const x = u * cellsX;
  const y = v * cellsY;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = quinticFade(x - x0);
  const fy = quinticFade(y - y0);
  const xa = tile ? wrapCell(x0, cellsX) : x0;
  const xb = tile ? wrapCell(x0 + 1, cellsX) : x0 + 1;
  const ya = tile ? wrapCell(y0, cellsY) : y0;
  const yb = tile ? wrapCell(y0 + 1, cellsY) : y0 + 1;
  const c00 = hashUnit(xa, ya, seed);
  const c10 = hashUnit(xb, ya, seed);
  const c01 = hashUnit(xa, yb, seed);
  const c11 = hashUnit(xb, yb, seed);
  return mix(mix(c00, c10, fx), mix(c01, c11, fx), fy);
}

const GRADIENT_TABLE = Object.freeze([
  1, 0, -1, 0, 0, 1, 0, -1, 0.7071067811865476, 0.7071067811865476, -0.7071067811865476,
  0.7071067811865476, 0.7071067811865476, -0.7071067811865476, -0.7071067811865476,
  -0.7071067811865476,
]);

/**
 * Tileable 2D gradient (Perlin) noise, eight discrete gradients selected by the lattice hash.
 *
 * @param {number} u
 * @param {number} v
 * @param {number} [cellsX]
 * @param {number} [cellsY]
 * @param {number} [seed]
 * @param {boolean} [tile]
 * @returns {number} value in [0, 1]
 */
export function perlinNoise01(u, v, cellsX = 4, cellsY = cellsX, seed = 0, tile = true) {
  const x = u * cellsX;
  const y = v * cellsY;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const xa = tile ? wrapCell(x0, cellsX) : x0;
  const xb = tile ? wrapCell(x0 + 1, cellsX) : x0 + 1;
  const ya = tile ? wrapCell(y0, cellsY) : y0;
  const yb = tile ? wrapCell(y0 + 1, cellsY) : y0 + 1;
  const gradientDot = (cellX, cellY, dx, dy) => {
    const index = (hashUint32(cellX, cellY, seed) & 7) * 2;
    return GRADIENT_TABLE[index] * dx + GRADIENT_TABLE[index + 1] * dy;
  };
  const n00 = gradientDot(xa, ya, fx, fy);
  const n10 = gradientDot(xb, ya, fx - 1, fy);
  const n01 = gradientDot(xa, yb, fx, fy - 1);
  const n11 = gradientDot(xb, yb, fx - 1, fy - 1);
  const sx = quinticFade(fx);
  const sy = quinticFade(fy);
  const value = mix(mix(n00, n10, sx), mix(n01, n11, sx), sy);
  // Gradient noise of eight unit vectors peaks near +-0.7; rescale to a stable [0, 1] range.
  return clamp01(0.5 + value * 0.75);
}

/**
 * Fractal Brownian motion over the tileable value / gradient noise above. Every octave keeps the
 * 0..1 tile period, so the sum tiles as well and a repeating surface has no visible wrap seam.
 *
 * @param {number} u
 * @param {number} v
 * @param {{
 *   cells?: number,
 *   cellsY?: number,
 *   octaves?: number,
 *   gain?: number,
 *   lacunarity?: number,
 *   seed?: number,
 *   basisType?: 'Value' | 'Perlin',
 *   tile?: boolean,
 * }} [options]
 * @returns {number} value in [0, 1]
 */
export function fbm(u, v, options = {}) {
  const cells = options.cells ?? 4;
  const cellsY = options.cellsY ?? cells;
  const octaves = Math.max(1, Math.round(options.octaves ?? 4));
  const gain = options.gain ?? 0.5;
  const lacunarity = options.lacunarity ?? 2;
  const seed = options.seed ?? 0;
  const basisType = options.basisType ?? 'Value';
  const tile = options.tile !== false;
  let amplitude = 1;
  let total = 0;
  let normalizer = 0;
  let cellX = Math.max(1, Math.round(cells));
  let cellY = Math.max(1, Math.round(cellsY));
  for (let octave = 0; octave < octaves; octave += 1) {
    const sample =
      basisType === 'Perlin'
        ? perlinNoise01(u, v, cellX, cellY, seed + octave * 101, tile)
        : valueNoise01(u, v, cellX, cellY, seed + octave * 101, tile);
    total += sample * amplitude;
    normalizer += amplitude;
    amplitude *= gain;
    cellX = Math.max(1, Math.round(cellX * lacunarity));
    cellY = Math.max(1, Math.round(cellY * lacunarity));
  }
  return normalizer > 0 ? total / normalizer : 0;
}

const WORLEY_SCRATCH = new Float64Array(4);

/**
 * Tileable Worley / cellular noise. Cells own a jittered feature point; `f1` is the nearest
 * distance, `f2 - f1` the cell border distance used for patch edges, `cellHash` a stable id.
 *
 * @param {number} u
 * @param {number} v
 * @param {{ cells?: number, seed?: number, jitter?: number, tile?: boolean }} [options]
 * @returns {{ f1: number, f2: number, edge: number, cellHash: number }}
 */
export function worley(u, v, options = {}) {
  const scratch = worleyInto(
    u,
    v,
    options.cells ?? 8,
    options.seed ?? 0,
    options.jitter ?? 0.85,
    options.tile !== false,
    WORLEY_SCRATCH,
  );
  return {
    f1: round6(scratch[0]),
    f2: round6(scratch[1]),
    edge: round6(scratch[2]),
    cellHash: round6(scratch[3]),
  };
}

/**
 * Inner Worley sampler without object allocation (the per-texel stack calls this a few hundred
 * thousand times). Writes `[f1, f2, edge, nearestCellHash]` into `out`.
 *
 * @param {number} u
 * @param {number} v
 * @param {number} cells
 * @param {number} seed
 * @param {number} jitter
 * @param {boolean} tile
 * @param {Float64Array | number[]} out
 * @returns {Float64Array | number[]}
 */
function worleyInto(u, v, cells, seed, jitter, tile, out) {
  const x = u * cells;
  const y = v * cells;
  const cellX = Math.floor(x);
  const cellY = Math.floor(y);
  let f1 = Number.POSITIVE_INFINITY;
  let f2 = Number.POSITIVE_INFINITY;
  let nearestHash = 0;
  for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
    for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
      const neighbourX = cellX + offsetX;
      const neighbourY = cellY + offsetY;
      const wrappedX = tile ? wrapCell(neighbourX, cells) : neighbourX;
      const wrappedY = tile ? wrapCell(neighbourY, cells) : neighbourY;
      const hash = hashUint32(wrappedX, wrappedY, seed);
      const featureX = neighbourX + 0.5 + jitter * (((hash & 0xffff) / 65536) - 0.5);
      const featureY = neighbourY + 0.5 + jitter * (((hash >>> 16) / 65536) - 0.5);
      const deltaX = featureX - x;
      const deltaY = featureY - y;
      const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
      if (distance < f1) {
        f2 = f1;
        f1 = distance;
        nearestHash = (hash >>> 8) / 16777216;
      } else if (distance < f2) {
        f2 = distance;
      }
    }
  }
  out[0] = f1;
  out[1] = f2;
  out[2] = f2 - f1;
  out[3] = nearestHash;
  return out;
}

/**
 * Anisotropic metal scratch streaks: thin ridges along V with a sparse break-up gate.
 *
 * @param {number} u
 * @param {number} v
 * @param {{ periodX?: number, periodY?: number, seed?: number, threshold?: number }} [options]
 * @returns {number} mask in [0, 1]
 */
export function scratches(u, v, options = {}) {
  const periodX = Math.max(1, Math.round(options.periodX ?? 128));
  const periodY = Math.max(1, Math.round(options.periodY ?? 6));
  const seed = options.seed ?? 0;
  const threshold = clamp01(options.threshold ?? 0.55);
  const ridged = 1 - Math.abs(2 * valueNoise01(u, v, periodX, periodY, seed) - 1);
  const gate = valueNoise01(u, v, Math.max(1, Math.round(periodX / 16)), Math.max(1, Math.round(periodY / 2)), seed + 977);
  return clamp01(smoothstep(threshold, 1, ridged) * (0.35 + 0.65 * gate));
}

/**
 * Industrial hazard stripes along an integer lattice direction, so the pattern tiles exactly for
 * any `periodX` / `periodY` pair (a 45 degree band is simply equal periods).
 *
 * @param {number} u
 * @param {number} v
 * @param {{ periodX?: number, periodY?: number, dutyCycle?: number, softness?: number }} [options]
 * @returns {number} mask in [0, 1]
 */
export function stripes(u, v, options = {}) {
  const periodX = Math.round(options.periodX ?? 8);
  const periodY = Math.round(options.periodY ?? 8);
  const dutyCycle = clamp(options.dutyCycle ?? 0.45, 0.02, 0.98);
  const softness = Math.max(1e-4, options.softness ?? 0.02);
  const coordinate = u * periodX + v * periodY;
  const phase = coordinate - Math.floor(coordinate);
  return clamp01(
    smoothstep(0, softness, phase) * (1 - smoothstep(dutyCycle - softness, dutyCycle + softness, phase)),
  );
}

/**
 * Vertical grime drips: high frequency columns gated by a low frequency mask, elongated along V so
 * the streaks read as gravity driven run-off.
 *
 * @param {number} u
 * @param {number} v
 * @param {{ periodX?: number, periodY?: number, seed?: number, threshold?: number }} [options]
 * @returns {number} mask in [0, 1]
 */
export function grimeDrips(u, v, options = {}) {
  const periodX = Math.max(1, Math.round(options.periodX ?? 26));
  const periodY = Math.max(1, Math.round(options.periodY ?? 3));
  const seed = options.seed ?? 0;
  const threshold = clamp01(options.threshold ?? 0.45);
  const columnGate = valueNoise01(u, v, periodX, 1, seed + 131);
  const streak = valueNoise01(u, v, Math.max(1, periodX * 2), Math.max(1, periodY * 2), seed + 977);
  return clamp01(smoothstep(threshold, threshold + 0.18, columnGate) * (0.35 + 0.75 * streak));
}

// ---------------------------------------------------------------------------------------
// Physical albedo safe window
// ---------------------------------------------------------------------------------------

/**
 * Monotone soft window: maps every 8-bit channel into `[minimum, maximum]` with a `tanh` curve
 * that is close to identity in the middle and compresses (instead of clipping) the extremes.
 *
 * A hard clip would flatten every rust/burn/shadow texel into one flat value and destroy the
 * texture; the soft window keeps ordering, keeps local contrast and still guarantees the audit
 * safe window, which is why it is the only mechanism the operator uses.
 *
 * @param {{ width: number, height: number, channels?: number, data: Buffer }} image
 * @param {{ minimum?: number, maximum?: number, curve?: number }} [options]
 * @returns {{ image: object, stats: object }}
 */
export function applyAlbedoSafeWindow(image, options = {}) {
  const source = imageToRGBA(image);
  const minimum = options.minimum ?? 35;
  const maximum = options.maximum ?? 235;
  if (!(maximum > minimum + 1)) {
    throw new DccParameterError(`Albedo safe window requires minimum < maximum, got [${minimum}, ${maximum}]`);
  }
  const curve = Math.max(0.05, options.curve ?? 1.1);
  const centre = (minimum + maximum) / 2;
  const half = (maximum - minimum) / 2;
  // Each half of the curve is normalised by its own extreme, so 0 lands exactly on the floor and
  // 255 exactly on the ceiling while everything in between stays a monotone soft compression.
  const lowNormaliser = Math.tanh(curve * ((centre - 0) / half));
  const highNormaliser = Math.tanh(curve * ((255 - centre) / half));
  const lut = new Float64Array(256);
  for (let value = 0; value < 256; value += 1) {
    const normalised = (value - centre) / half;
    const normaliser = normalised < 0 ? lowNormaliser : highNormaliser;
    const mapped = centre + half * (Math.tanh(curve * normalised) / normaliser);
    // Guard the exact window: the tanh curve already stays inside it, the clamp only removes
    // sub-pixel rounding at the two endpoints.
    lut[value] = Math.min(maximum, Math.max(minimum, mapped));
  }
  const data = Buffer.from(source.data);
  let remappedChannelCount = 0;
  let channelCount = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    for (let component = 0; component < 3; component += 1) {
      const value = data[offset + component];
      channelCount += 1;
      if (value < minimum || value > maximum) {
        remappedChannelCount += 1;
      }
      data[offset + component] = Math.round(lut[value]);
    }
  }
  return {
    image: { width: source.width, height: source.height, channels: 4, data },
    stats: {
      minimum,
      maximum,
      curve: round6(curve),
      remappedChannelCount,
      channelCount,
      remappedRatio: channelCount === 0 ? 0 : round6(remappedChannelCount / channelCount),
    },
  };
}

/**
 * Extract one channel of an RGBA image as a single channel image (the PBR auditors audit a single
 * scalar map, e.g. the G channel of ORM for roughness).
 *
 * @param {{ width: number, height: number, channels?: number, data: Buffer }} image
 * @param {number} channelIndex
 * @returns {{ width: number, height: number, channels: 1, data: Buffer }}
 */
export function channelImage(image, channelIndex) {
  const source = imageToRGBA(image);
  const data = Buffer.allocUnsafe(source.width * source.height);
  for (let pixel = 0; pixel < source.width * source.height; pixel += 1) {
    data[pixel] = source.data[pixel * 4 + channelIndex];
  }
  return { width: source.width, height: source.height, channels: 1, data };
}

// ---------------------------------------------------------------------------------------
// UV0 mask rasterisation with island dilation
// ---------------------------------------------------------------------------------------

/**
 * A `COLOR_0` stream whose four channels are all constant is a placeholder, not a bake: real
 * curvature / AO / up / ground masks always vary across a mesh. Several DCC exporters write a flat
 * `(1, 0, 0, 1)` COLOR_0, which would silently disable cavity, dust and ground layering and pin
 * curvature at 1. Such a stream is treated as absent so the geometry-derived masks take over.
 *
 * @param {number[][]} colors
 * @returns {boolean}
 */
function hasVaryingMaskChannels(colors) {
  const minimum = [Infinity, Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity, -Infinity];
  for (const color of colors) {
    for (let component = 0; component < 4; component += 1) {
      const value = color[component] ?? 0;
      if (value < minimum[component]) {
        minimum[component] = value;
      }
      if (value > maximum[component]) {
        maximum[component] = value;
      }
    }
  }
  return [0, 1, 2, 3].some((component) => maximum[component] - minimum[component] > 1e-4);
}

/**
 * Per-vertex semantic mask streams for one mesh.
 *
 * `COLOR_0` is the authority when it carries real variation (R = Curvature, G = VertexAO,
 * B = UpMask, A = GroundGradient). When a mesh carries no usable `COLOR_0` the streams are derived
 * from geometry instead of falling back to constants: the up mask is the clamped +Y normal
 * component and the ground gradient is a smoothstep over 25% of the mesh height, so an un-masked
 * asset still gets a physically meaningful stack instead of a flat, unusable one.
 *
 * @param {object} mesh
 * @returns {object}
 */
function buildVertexMaskStreams(mesh) {
  const vertexCount = mesh.positions.length;
  const curvature = new Float32Array(vertexCount);
  const ambientOcclusion = new Float32Array(vertexCount);
  const upMask = new Float32Array(vertexCount);
  const groundGradient = new Float32Array(vertexCount);
  if (mesh.colors && mesh.colors.length === vertexCount && hasVaryingMaskChannels(mesh.colors)) {
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      const color = mesh.colors[vertex];
      curvature[vertex] = clamp01(color[0]);
      ambientOcclusion[vertex] = clamp01(color[1]);
      upMask[vertex] = clamp01(color[2]);
      groundGradient[vertex] = clamp01(color[3]);
    }
    return { curvature, ambientOcclusion, upMask, groundGradient, maskSourceType: 'Color0' };
  }
  let bounds;
  try {
    bounds = computePositionBounds(mesh.positions);
  } catch {
    bounds = { min: [0, 0, 0], max: [0, 1, 0] };
  }
  const height = Math.max(1e-6, bounds.max[1] - bounds.min[1]);
  const groundHeight = Math.max(1e-5, height * 0.25);
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    const normal = mesh.normals?.[vertex];
    upMask[vertex] = normal ? clamp01(normal[1]) : 0.5;
    ambientOcclusion[vertex] = 1;
    curvature[vertex] = 0;
    groundGradient[vertex] = 1 - smoothstep(0, groundHeight, mesh.positions[vertex][1] - bounds.min[1]);
  }
  return { curvature, ambientOcclusion, upMask, groundGradient, maskSourceType: 'GeometryFallback' };
}

function allocateMaskSet(pixelCount) {
  return {
    curvature: new Float32Array(pixelCount),
    ambientOcclusion: new Float32Array(pixelCount),
    upMask: new Float32Array(pixelCount),
    groundGradient: new Float32Array(pixelCount),
    coverage: new Uint8Array(pixelCount),
  };
}

function copyMaskSet(source) {
  return {
    curvature: new Float32Array(source.curvature),
    ambientOcclusion: new Float32Array(source.ambientOcclusion),
    upMask: new Float32Array(source.upMask),
    groundGradient: new Float32Array(source.groundGradient),
    coverage: new Uint8Array(source.coverage),
  };
}

const DILATION_NEIGHBOUR_OFFSETS = Object.freeze([
  Object.freeze([-1, -1]),
  Object.freeze([0, -1]),
  Object.freeze([1, -1]),
  Object.freeze([-1, 0]),
  Object.freeze([1, 0]),
  Object.freeze([-1, 1]),
  Object.freeze([0, 1]),
  Object.freeze([1, 1]),
]);

/**
 * Rasterise the per-vertex `COLOR_0` semantic masks into a UV0 texture-space mask set and expand
 * every UV island border by `dilationPixels` rounds of neighbour propagation.
 *
 * Dilation is not cosmetic: bilinear sampling at a seam reads texels outside the island, and any
 * unwritten texel there is black, which is the classic "black seam" every DCC foundry has to fix.
 * The propagation averages the 8-neighbourhood of already valid texels, so a 4+ px border carries
 * the island's own colours and roughness outward.
 *
 * @param {object[]} meshes `DccAssetState` meshes
 * @param {number} width
 * @param {number} height
 * @param {number} [dilationPixels]
 * @returns {object}
 */
export function rasterizeMeshMasksToUv(meshes, width, height, dilationPixels = 4) {
  if (!Array.isArray(meshes) || meshes.length === 0) {
    throw new DccParameterError('rasterizeMeshMasksToUv requires a non-empty mesh list');
  }
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new DccParameterError('rasterizeMeshMasksToUv requires positive integer dimensions');
  }
  if (!Number.isInteger(dilationPixels) || dilationPixels < 0) {
    throw new DccParameterError('rasterizeMeshMasksToUv requires a non-negative integer dilation');
  }
  const pixelCount = width * height;
  const target = allocateMaskSet(pixelCount);
  const sampleWeights = new Float32Array(pixelCount);
  const maskSourceTypes = [];
  const fallbackSums = [0, 0, 0, 0];
  let fallbackSamples = 0;
  let triangleCount = 0;
  let rasterizedTriangleCount = 0;
  let outOfBoundsUvCount = 0;
  let uvMeshCount = 0;
  for (const mesh of meshes) {
    const streams = buildVertexMaskStreams(mesh);
    maskSourceTypes.push({ name: mesh.name ?? null, maskSourceType: streams.maskSourceType });
    for (let vertex = 0; vertex < streams.curvature.length; vertex += 1) {
      fallbackSums[0] += streams.curvature[vertex];
      fallbackSums[1] += streams.ambientOcclusion[vertex];
      fallbackSums[2] += streams.upMask[vertex];
      fallbackSums[3] += streams.groundGradient[vertex];
      fallbackSamples += 1;
    }
    if (!mesh.uvs || mesh.uvs.length !== mesh.positions.length) {
      continue;
    }
    uvMeshCount += 1;
    for (const uv of mesh.uvs) {
      if (uv[0] < 0 || uv[0] > 1 || uv[1] < 0 || uv[1] > 1) {
        outOfBoundsUvCount += 1;
      }
    }
    for (const triangle of mesh.indices) {
      triangleCount += 1;
      const [indexA, indexB, indexC] = triangle;
      const ux = [mesh.uvs[indexA][0] * width, mesh.uvs[indexB][0] * width, mesh.uvs[indexC][0] * width];
      const uy = [mesh.uvs[indexA][1] * height, mesh.uvs[indexB][1] * height, mesh.uvs[indexC][1] * height];
      const area = (ux[1] - ux[0]) * (uy[2] - uy[0]) - (ux[2] - ux[0]) * (uy[1] - uy[0]);
      if (!(Math.abs(area) > 1e-12)) {
        continue;
      }
      const minX = Math.max(0, Math.floor(Math.min(ux[0], ux[1], ux[2])));
      const maxX = Math.min(width - 1, Math.ceil(Math.max(ux[0], ux[1], ux[2])));
      const minY = Math.max(0, Math.floor(Math.min(uy[0], uy[1], uy[2])));
      const maxY = Math.min(height - 1, Math.ceil(Math.max(uy[0], uy[1], uy[2])));
      let covered = false;
      for (let y = minY; y <= maxY; y += 1) {
        const sampleY = y + 0.5;
        for (let x = minX; x <= maxX; x += 1) {
          const sampleX = x + 0.5;
          const weightA = ((ux[1] - sampleX) * (uy[2] - sampleY) - (ux[2] - sampleX) * (uy[1] - sampleY)) / area;
          const weightB = ((ux[2] - sampleX) * (uy[0] - sampleY) - (ux[0] - sampleX) * (uy[2] - sampleY)) / area;
          const weightC = 1 - weightA - weightB;
          if (weightA < -1e-9 || weightB < -1e-9 || weightC < -1e-9) {
            continue;
          }
          const pixel = y * width + x;
          target.curvature[pixel] +=
            weightA * streams.curvature[indexA] +
            weightB * streams.curvature[indexB] +
            weightC * streams.curvature[indexC];
          target.ambientOcclusion[pixel] +=
            weightA * streams.ambientOcclusion[indexA] +
            weightB * streams.ambientOcclusion[indexB] +
            weightC * streams.ambientOcclusion[indexC];
          target.upMask[pixel] +=
            weightA * streams.upMask[indexA] + weightB * streams.upMask[indexB] + weightC * streams.upMask[indexC];
          target.groundGradient[pixel] +=
            weightA * streams.groundGradient[indexA] +
            weightB * streams.groundGradient[indexB] +
            weightC * streams.groundGradient[indexC];
          sampleWeights[pixel] += 1;
          covered = true;
        }
      }
      if (covered) {
        rasterizedTriangleCount += 1;
      }
    }
  }
  let sourceCoveredPixelCount = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const weight = sampleWeights[pixel];
    if (weight > 0) {
      target.curvature[pixel] = clamp01(target.curvature[pixel] / weight);
      target.ambientOcclusion[pixel] = clamp01(target.ambientOcclusion[pixel] / weight);
      target.upMask[pixel] = clamp01(target.upMask[pixel] / weight);
      target.groundGradient[pixel] = clamp01(target.groundGradient[pixel] / weight);
      target.coverage[pixel] = 1;
      sourceCoveredPixelCount += 1;
    }
  }
  // Dilation: ping-pong buffers so a round never reads values written by itself, which keeps the
  // result independent of scan order.
  let active = target;
  let scratch = copyMaskSet(target);
  let dilatedPixelCount = 0;
  let rounds = 0;
  if (dilationPixels > 0 && sourceCoveredPixelCount > 0) {
    for (let round = 0; round < dilationPixels; round += 1) {
      // Snapshot the current state so a round never reads a texel it wrote itself; without this
      // the frontier would propagate diagonally in scan order and leave a dither pattern.
      scratch.curvature.set(active.curvature);
      scratch.ambientOcclusion.set(active.ambientOcclusion);
      scratch.upMask.set(active.upMask);
      scratch.groundGradient.set(active.groundGradient);
      scratch.coverage.set(active.coverage);
      let filledThisRound = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const pixel = y * width + x;
          if (active.coverage[pixel]) {
            continue;
          }
          let count = 0;
          let curvature = 0;
          let ambientOcclusion = 0;
          let upMask = 0;
          let groundGradient = 0;
          for (const [offsetX, offsetY] of DILATION_NEIGHBOUR_OFFSETS) {
            const neighbourX = x + offsetX;
            const neighbourY = y + offsetY;
            if (neighbourX < 0 || neighbourX >= width || neighbourY < 0 || neighbourY >= height) {
              continue;
            }
            const neighbour = neighbourY * width + neighbourX;
            if (!active.coverage[neighbour]) {
              continue;
            }
            count += 1;
            curvature += active.curvature[neighbour];
            ambientOcclusion += active.ambientOcclusion[neighbour];
            upMask += active.upMask[neighbour];
            groundGradient += active.groundGradient[neighbour];
          }
          if (count === 0) {
            continue;
          }
          scratch.curvature[pixel] = curvature / count;
          scratch.ambientOcclusion[pixel] = ambientOcclusion / count;
          scratch.upMask[pixel] = upMask / count;
          scratch.groundGradient[pixel] = groundGradient / count;
          scratch.coverage[pixel] = 1;
          filledThisRound += 1;
        }
      }
      if (filledThisRound === 0) {
        break;
      }
      const previous = active;
      active = scratch;
      scratch = previous;
      dilatedPixelCount += filledThisRound;
      rounds += 1;
    }
  }
  let coveredPixelCount = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    if (active.coverage[pixel]) {
      coveredPixelCount += 1;
    }
  }
  const hasCoverage = sourceCoveredPixelCount > 0;
  if (!hasCoverage) {
    // No UV island at all: publish the mesh-average vertex masks as a constant field instead of
    // leaving uninitialised buffers, so a downstream layer still sees a physically sane surface.
    const denominator = Math.max(1, fallbackSamples);
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      active.curvature[pixel] = fallbackSums[0] / denominator;
      active.ambientOcclusion[pixel] = fallbackSums[1] / denominator;
      active.upMask[pixel] = fallbackSums[2] / denominator;
      active.groundGradient[pixel] = fallbackSums[3] / denominator;
    }
  }
  return {
    width,
    height,
    pixelCount,
    curvature: active.curvature,
    ambientOcclusion: active.ambientOcclusion,
    upMask: active.upMask,
    groundGradient: active.groundGradient,
    coverage: active.coverage,
    hasCoverage,
    coverageRatio: round6(coveredPixelCount / pixelCount),
    sourceCoverageRatio: round6(sourceCoveredPixelCount / pixelCount),
    sourceCoveredPixelCount,
    coveredPixelCount,
    dilatedPixelCount,
    dilationRounds: rounds,
    dilationPixels,
    uvMeshCount,
    triangleCount,
    rasterizedTriangleCount,
    outOfBoundsUvCount,
    maskSourceTypes,
  };
}

// ---------------------------------------------------------------------------------------
// Height field -> tangent space normal map
// ---------------------------------------------------------------------------------------

/**
 * Convert a normalised height field into an RGBA8 tangent-space normal map.
 *
 * The derivative is taken with a Sobel operator (which is what the engine's normal-from-height
 * helpers use) and mapped as `n = normalize(-dH/du, -dH/dv, 1)`; image rows grow downwards while
 * the tangent basis grows upwards, hence the sign split between X and Y. Border texels replicate,
 * so the map never darkens at the edge.
 *
 * `strength` is expressed in per-texel height units (the Sobel result is scaled by 1/8 to recover a
 * single-texel central difference); a caller working in UV units multiplies by the resolution, as
 * the compositor does through `NORMAL_GRADIENT_SCALE`.
 *
 * @param {Float32Array | number[]} heightField row major, length `width * height`
 * @param {number} width
 * @param {number} height
 * @param {number} [strength]
 * @returns {{ width: number, height: number, channels: 4, data: Buffer }}
 */
export function heightFieldToNormalMap(heightField, width, height, strength = 1) {
  if (!heightField || heightField.length !== width * height) {
    throw new DccParameterError(
      `heightFieldToNormalMap requires ${width * height} samples, got ${heightField?.length ?? 0}`,
    );
  }
  const data = Buffer.allocUnsafe(width * height * 4);
  const sample = (x, y) => {
    const clampedX = x < 0 ? 0 : x >= width ? width - 1 : x;
    const clampedY = y < 0 ? 0 : y >= height ? height - 1 : y;
    return heightField[clampedY * width + clampedX];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const left = sample(x - 1, y - 1) + 2 * sample(x - 1, y) + sample(x - 1, y + 1);
      const right = sample(x + 1, y - 1) + 2 * sample(x + 1, y) + sample(x + 1, y + 1);
      const top = sample(x - 1, y - 1) + 2 * sample(x, y - 1) + sample(x + 1, y - 1);
      const bottom = sample(x - 1, y + 1) + 2 * sample(x, y + 1) + sample(x + 1, y + 1);
      // Sobel gives 8x the central difference; 0.125 normalises it back to a unit pixel step.
      const slopeX = -((right - left) * 0.125) * strength;
      // +Y of the tangent basis points up while texture rows grow down, so the sign flips.
      const slopeY = (bottom - top) * 0.125 * strength;
      const slopeLength = Math.hypot(slopeX, slopeY);
      const scale = slopeLength > NORMAL_SLOPE_LIMIT ? NORMAL_SLOPE_LIMIT / slopeLength : 1;
      const normalX = slopeX * scale;
      const normalY = slopeY * scale;
      const normalZ = Math.sqrt(Math.max(0, 1 - normalX * normalX - normalY * normalY));
      const offset = (y * width + x) * 4;
      data[offset] = clampByte((normalX * 0.5 + 0.5) * 255);
      data[offset + 1] = clampByte((normalY * 0.5 + 0.5) * 255);
      data[offset + 2] = clampByte((normalZ * 0.5 + 0.5) * 255);
      data[offset + 3] = 255;
    }
  }
  return { width, height, channels: 4, data };
}

// ---------------------------------------------------------------------------------------
// Source texture ingestion and resampling
// ---------------------------------------------------------------------------------------

/**
 * Accept an in-memory image, a PNG byte buffer or `null` and return straight RGBA8.
 *
 * @param {object | Buffer | Uint8Array | null | undefined} texture
 * @param {string} roleType
 * @returns {{ width: number, height: number, channels: 4, data: Buffer } | null}
 */
export function coerceTextureImage(texture, roleType = 'texture') {
  if (texture === null || texture === undefined) {
    return null;
  }
  if (Buffer.isBuffer(texture) || texture instanceof Uint8Array) {
    try {
      return imageToRGBA(decodePNG(texture));
    } catch (error) {
      throw new DccParameterError(`Source ${roleType} texture could not be decoded: ${error.message}`);
    }
  }
  if (typeof texture === 'object' && texture.width && texture.height && texture.data) {
    try {
      return imageToRGBA(texture);
    } catch (error) {
      throw new DccParameterError(`Source ${roleType} texture is not a valid image: ${error.message}`);
    }
  }
  throw new DccParameterError(`Source ${roleType} texture is neither an image nor PNG bytes`);
}

/**
 * Bilinear resample of an RGBA image to `width x height` with clamped borders.
 *
 * @param {{ width: number, height: number, data: Buffer }} source
 * @param {number} width
 * @param {number} height
 * @returns {Buffer}
 */
export function resampleRgba(source, width, height) {
  if (source.width === width && source.height === height) {
    return Buffer.from(source.data);
  }
  const output = Buffer.allocUnsafe(width * height * 4);
  const scaleX = source.width / width;
  const scaleY = source.height / height;
  const clampX = (value) => (value < 0 ? 0 : value >= source.width ? source.width - 1 : value);
  const clampY = (value) => (value < 0 ? 0 : value >= source.height ? source.height - 1 : value);
  for (let y = 0; y < height; y += 1) {
    const sourceY = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.floor(sourceY);
    const fy = sourceY - y0;
    const rowTop = clampY(y0) * source.width;
    const rowBottom = clampY(y0 + 1) * source.width;
    for (let x = 0; x < width; x += 1) {
      const sourceX = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.floor(sourceX);
      const fx = sourceX - x0;
      const columnLeft = clampX(x0);
      const columnRight = clampX(x0 + 1);
      const offset = (y * width + x) * 4;
      for (let component = 0; component < 4; component += 1) {
        const topLeft = source.data[(rowTop + columnLeft) * 4 + component];
        const topRight = source.data[(rowTop + columnRight) * 4 + component];
        const bottomLeft = source.data[(rowBottom + columnLeft) * 4 + component];
        const bottomRight = source.data[(rowBottom + columnRight) * 4 + component];
        const top = topLeft + (topRight - topLeft) * fx;
        const bottom = bottomLeft + (bottomRight - bottomLeft) * fx;
        output[offset + component] = Math.round(top + (bottom - top) * fy);
      }
    }
  }
  return output;
}

/**
 * Read the four source texture roles out of `state.textures`, resampled to the target resolution.
 *
 * @param {object} textures
 * @param {number} resolution
 * @returns {{ albedo: Buffer|null, normal: Buffer|null, orm: Buffer|null, emissive: Buffer|null, sourceRoles: string[] }}
 */
function readSourceTextureSet(textures, resolution) {
  const sourceRoles = [];
  const resampled = { albedo: null, normal: null, orm: null, emissive: null };
  for (const roleType of ['albedo', 'normal', 'orm', 'emissive']) {
    const image = coerceTextureImage(textures?.[roleType], roleType);
    if (!image) {
      continue;
    }
    resampled[roleType] = resampleRgba(image, resolution, resolution);
    sourceRoles.push(roleType);
  }
  return { ...resampled, sourceRoles };
}

// ---------------------------------------------------------------------------------------
// Layer stack decoding
// ---------------------------------------------------------------------------------------

/**
 * Decode the frozen `layers` parameter (`[layerCode, strength, auxiliary]` triples) into readable
 * layer specs. An empty list means the canonical wasteland stack.
 *
 * @param {number[][]} [vectors]
 * @returns {{ layerType: string, strength: number, auxiliary: number }[]}
 */
export function decodeLayerStack(vectors = []) {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    return DEFAULT_LAYER_STACK.map((spec) => ({ ...spec, auxiliary: 0.5 }));
  }
  const decoded = [];
  const seen = new Set();
  for (const [index, vector] of vectors.entries()) {
    const code = Math.round(vector[0]);
    const layerType = LAYER_TYPE_BY_CODE[code];
    if (!layerType) {
      throw new DccParameterError(
        `layers[${index}] uses unknown layer code ${String(vector[0])}; allowed codes are 1..7`,
      );
    }
    if (seen.has(layerType)) {
      throw new DccParameterError(`layers[${index}] repeats the "${layerType}" layer`);
    }
    seen.add(layerType);
    const strength = clamp01(vector[1]);
    decoded.push({ layerType, strength, auxiliary: clamp01(vector[2]) });
  }
  return decoded;
}

/**
 * Encode readable layer specs into the frozen `[layerCode, strength, auxiliary]` triples.
 *
 * @param {{ layerType: string, strength?: number, auxiliary?: number }[]} specs
 * @returns {number[][]}
 */
export function encodeLayerStack(specs) {
  return specs.map((spec) => {
    const code = PROCEDURAL_LAYER_CODES[spec.layerType];
    if (!code) {
      throw new DccParameterError(`Unknown procedural layer type "${String(spec.layerType)}"`);
    }
    return [code, clamp01(spec.strength ?? 1), clamp01(spec.auxiliary ?? 0.5)];
  });
}

/**
 * Resolve the seven-entry layer palette, filling missing entries from the defaults.
 *
 * @param {number[][]} [palette]
 * @returns {number[][]}
 */
function resolveLayerPalette(palette) {
  const resolved = DEFAULT_LAYER_PALETTE.map((entry) => [...entry]);
  if (Array.isArray(palette)) {
    for (let index = 0; index < Math.min(palette.length, resolved.length); index += 1) {
      const entry = palette[index];
      if (!entry) {
        continue;
      }
      resolved[index] = [0, 1, 2].map((component) => clamp(Number(entry[component]) || 0, 0, 255));
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------------------
// The compositor
// ---------------------------------------------------------------------------------------

/**
 * Compose the four PBR channels from a source texture set, the rasterised mesh masks and the
 * layer stack. Pure and deterministic: same inputs, same bytes.
 *
 * @param {object} input
 * @returns {object}
 */
export function composeProceduralPbrTextures(input) {
  const {
    resolution,
    seed,
    masks,
    source,
    layerStack,
    palette,
    baseColorRgb,
    baseRoughness,
    baseMetallic,
    normalStrength,
    wearScale,
    rustCoverage,
    emissiveIntensity,
    enforceSafeWindow,
    safeWindowMinimum,
    safeWindowMaximum,
  } = input;
  const pixelCount = resolution * resolution;
  const seedOffset = Math.round(seed) % 100000;
  const macroCells = 3;
  const detailCells = Math.max(8, Math.round(wearScale));
  const scratchPeriod = Math.max(24, Math.round(wearScale * 16));
  const rustCells = Math.max(4, Math.round(6 + rustCoverage * 8));
  const albedo = Buffer.allocUnsafe(pixelCount * 4);
  const normal = Buffer.allocUnsafe(pixelCount * 4);
  const orm = Buffer.allocUnsafe(pixelCount * 4);
  const emissive = Buffer.allocUnsafe(pixelCount * 4);
  const heightField = new Float32Array(pixelCount);
  let metallicTotal = 0;
  let roughnessTotal = 0;
  let occlusionTotal = 0;
  let redTotal = 0;
  let greenTotal = 0;
  let blueTotal = 0;
  let emissivePixelCount = 0;
  let emissivePeak = 0;
  let wearTexelCount = 0;
  let rustTexelCount = 0;
  let wearSignalTotal = 0;
  const scratchScratch = new Float64Array(4);
  const hasLayer = (layerType) => layerStack.some((layer) => layer.layerType === layerType && layer.strength > 0.0005);
  const usesWearMask = hasLayer('EdgeWear') || hasLayer('RustPatches');
  for (let y = 0; y < resolution; y += 1) {
    const v = (y + 0.5) / resolution;
    for (let x = 0; x < resolution; x += 1) {
      const u = (x + 0.5) / resolution;
      const pixel = y * resolution + x;
      const offset = pixel * 4;
      const macro = fbm(u, v, { cells: macroCells, octaves: 4, seed: seedOffset });
      const detail = fbm(u, v, { cells: detailCells, octaves: 2, seed: seedOffset + 71, basisType: 'Perlin' });

      let red;
      let green;
      let blue;
      let roughness;
      let metallic;
      let ambientOcclusion = 1;
      if (source.albedo) {
        red = source.albedo[offset];
        green = source.albedo[offset + 1];
        blue = source.albedo[offset + 2];
      } else {
        const colourJitter = 1 + (macro - 0.5) * 0.14;
        red = baseColorRgb[0] * colourJitter;
        green = baseColorRgb[1] * colourJitter;
        blue = baseColorRgb[2] * colourJitter;
      }
      if (source.orm) {
        ambientOcclusion = source.orm[offset] / 255;
        roughness = source.orm[offset + 1] / 255;
        metallic = source.orm[offset + 2] / 255;
      } else {
        roughness = baseRoughness;
        metallic = baseMetallic;
      }
      roughness = clamp01(roughness + (detail - 0.5) * 0.08);
      let heightValue = 0.5 + (macro - 0.5) * 0.36 + (detail - 0.5) * 0.12;
      let emissiveRed = 0;
      let emissiveGreen = 0;
      let emissiveBlue = 0;
      const curvature = masks.curvature[pixel];
      const maskUp = masks.upMask[pixel];
      const maskGround = masks.groundGradient[pixel];
      let occlusion = ambientOcclusion;
      // Convex ridges abrade; the same signal both exposes metal and keeps rust off the wear edge,
      // so a worn corner stays metal instead of being re-covered by the later rust layer.
      const wearSignal = usesWearMask
        ? clamp01(curvature * 1.6) *
          clamp01(
            0.35 +
              1.35 *
                scratches(u, v, {
                  periodX: scratchPeriod,
                  periodY: Math.max(2, Math.round(scratchPeriod / 24)),
                  seed: seedOffset + 313,
                  threshold: 0.5,
                }),
          )
        : 0;
      wearSignalTotal += wearSignal;
      if (wearSignal > 0.35) {
        wearTexelCount += 1;
      }

      for (const layer of layerStack) {
        const strength = layer.strength;
        if (strength <= 0.0005) {
          continue;
        }
        if (layer.layerType === 'RecolorGrade') {
          rgbToHslInto(red, green, blue, HSL_SCRATCH);
          const hue = HSL_SCRATCH[0] + (macro - 0.5) * 0.16 * strength + 0.012 * strength;
          const saturation = clamp01(HSL_SCRATCH[1] * (1 + 0.55 * strength));
          const lightness = clamp01(0.5 + (HSL_SCRATCH[2] - 0.5) * (1 + 0.24 * strength));
          hslToRgbInto(hue, saturation, lightness, RGB_SCRATCH);
          red = RGB_SCRATCH[0];
          green = RGB_SCRATCH[1];
          blue = RGB_SCRATCH[2];
          const tintWeight = 0.42 * strength * (0.55 + 0.45 * macro);
          const tint = palette[0];
          red = mix(red, tint[0], tintWeight);
          green = mix(green, tint[1], tintWeight);
          blue = mix(blue, tint[2], tintWeight);
          continue;
        }
        if (layer.layerType === 'EdgeWear') {
          const wear = wearSignal * strength;
          if (wear > 0.001) {
            const metal = palette[1];
            red = mix(red, metal[0], wear * 0.85);
            green = mix(green, metal[1], wear * 0.85);
            blue = mix(blue, metal[2], wear * 0.85);
            roughness = mix(roughness, 0.22, wear * 0.8);
            metallic = mix(metallic, 0.9, wear * 0.85);
            heightValue -= 0.05 * wear;
          }
          continue;
        }
        if (layer.layerType === 'CavityDirt') {
          const cavitySignal = clamp01(Math.max(1 - occlusion, 0.35 * (1 - maskUp)));
          // Freshly abraded metal carries no dirt film, so wear keeps its metallic response.
          const dirt = cavitySignal * clamp01(0.55 + 0.9 * detail) * (1 - 0.75 * wearSignal) * strength;
          if (dirt > 0.001) {
            const dirtColour = palette[2];
            red = mix(red, dirtColour[0], dirt * 0.8);
            green = mix(green, dirtColour[1], dirt * 0.8);
            blue = mix(blue, dirtColour[2], dirt * 0.8);
            roughness = mix(roughness, 0.9, dirt * 0.85);
            metallic = mix(metallic, 0.04, dirt * 0.9);
            occlusion = clamp01(occlusion * (1 - 0.28 * dirt));
            heightValue += 0.07 * dirt;
          }
          continue;
        }
        if (layer.layerType === 'GroundGrime') {
          const drip = grimeDrips(u, v, {
            periodX: Math.max(8, Math.round(24 + rustCoverage * 24)),
            periodY: 3,
            seed: seedOffset + 617,
          });
          const grime = Math.pow(clamp01(maskGround), 0.75) * clamp01(0.3 + 1.15 * drip) * (1 - 0.75 * wearSignal) * strength;
          if (grime > 0.001) {
            const grimeColour = palette[3];
            red = mix(red, grimeColour[0], grime * 0.78);
            green = mix(green, grimeColour[1], grime * 0.78);
            blue = mix(blue, grimeColour[2], grime * 0.78);
            roughness = mix(roughness, 0.92, grime * 0.8);
            metallic = mix(metallic, 0.03, grime * 0.85);
            heightValue += 0.05 * grime;
          }
          continue;
        }
        if (layer.layerType === 'TopDustOrSnow') {
          const dust = Math.pow(clamp01(maskUp), 1.35) * clamp01(0.4 + 0.95 * macro) * (1 - 0.75 * wearSignal) * strength;
          if (dust > 0.001) {
            const dustColour = palette[4];
            red = mix(red, dustColour[0], dust * 0.72);
            green = mix(green, dustColour[1], dust * 0.72);
            blue = mix(blue, dustColour[2], dust * 0.72);
            roughness = mix(roughness, 0.84, dust * 0.7);
            metallic = mix(metallic, 0.04, dust * 0.8);
            heightValue += 0.1 * dust;
          }
          continue;
        }
        if (layer.layerType === 'RustPatches') {
          worleyInto(u, v, rustCells, seedOffset + 911, 0.85, true, scratchScratch);
          const rustSignal = clamp01(scratchScratch[2] * 0.85 + macro * 0.5 + detail * 0.18);
          const threshold = clamp(0.74 - rustCoverage * 0.4, 0.08, 0.95);
          const patch = smoothstep(threshold, threshold + 0.16, rustSignal) * (1 - 0.85 * wearSignal) * strength;
          if (patch > 0.25) {
            rustTexelCount += 1;
          }
          if (patch > 0.001) {
            const cellShade = 0.6 + 0.4 * scratchScratch[3];
            const rustColour = palette[5];
            red = mix(red, rustColour[0] * cellShade, patch * 0.88);
            green = mix(green, rustColour[1] * cellShade, patch * 0.88);
            blue = mix(blue, rustColour[2] * cellShade, patch * 0.88);
            roughness = mix(roughness, 0.93, patch * 0.9);
            metallic = mix(metallic, 0.02, patch * 0.92);
            occlusion = clamp01(occlusion * (1 - 0.12 * patch));
            heightValue += (0.16 + 0.1 * cellShade) * patch;
          }
          continue;
        }
        if (layer.layerType === 'EmissiveAccent') {
          let accent;
          if (source.emissive) {
            const sourceGlow = srgbLuminance(
              source.emissive[offset],
              source.emissive[offset + 1],
              source.emissive[offset + 2],
            );
            accent = clamp01(sourceGlow / 200);
          } else {
            worleyInto(u, v, Math.max(6, Math.round(8 + rustCoverage * 6)), seedOffset + 1777, 0.8, true, scratchScratch);
            // A procedurally guessed accent only exists on texels the mesh actually covers; texels
            // outside every UV island have no surface to emit from.
            accent = masks.coverage[pixel]
              ? (1 - smoothstep(0.06, 0.22, scratchScratch[0])) * smoothstep(0.35, 0.6, macro)
              : 0;
          }
          accent *= strength;
          if (accent > 0.002) {
            const glow = palette[6];
            emissiveRed = Math.max(emissiveRed, glow[0] * accent);
            emissiveGreen = Math.max(emissiveGreen, glow[1] * accent);
            emissiveBlue = Math.max(emissiveBlue, glow[2] * accent);
            if (accent > 0.05) {
              emissivePixelCount += 1;
              emissivePeak = Math.max(emissivePeak, accent);
            }
          }
          continue;
        }
      }

      red = clamp(red, 0, 255);
      green = clamp(green, 0, 255);
      blue = clamp(blue, 0, 255);
      roughness = clamp01(roughness);
      metallic = clamp01(metallic);
      occlusion = clamp01(occlusion);
      heightField[pixel] = heightValue;
      albedo[offset] = clampByte(red);
      albedo[offset + 1] = clampByte(green);
      albedo[offset + 2] = clampByte(blue);
      albedo[offset + 3] = 255;
      orm[offset] = clampByte(occlusion * 255);
      orm[offset + 1] = clampByte(roughness * 255);
      orm[offset + 2] = clampByte(metallic * 255);
      orm[offset + 3] = 255;
      emissive[offset] = clampByte(emissiveRed);
      emissive[offset + 1] = clampByte(emissiveGreen);
      emissive[offset + 2] = clampByte(emissiveBlue);
      emissive[offset + 3] = 255;
      redTotal += red;
      greenTotal += green;
      blueTotal += blue;
      roughnessTotal += roughness;
      metallicTotal += metallic;
      occlusionTotal += occlusion;
    }
  }

  // Normal map: the procedural height field, whiteout-composed with any source normal map.
  const heightNormal = heightFieldToNormalMap(
    heightField,
    resolution,
    resolution,
    normalStrength * resolution * NORMAL_GRADIENT_SCALE,
  );
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 4;
    let normalX = heightNormal.data[offset] / 255 * 2 - 1;
    let normalY = heightNormal.data[offset + 1] / 255 * 2 - 1;
    if (source.normal) {
      const sourceX = source.normal[offset] / 255 * 2 - 1;
      const sourceY = source.normal[offset + 1] / 255 * 2 - 1;
      const sourceZ = Math.max(0.02, source.normal[offset + 2] / 255 * 2 - 1);
      const detailZ = Math.sqrt(Math.max(0, 1 - normalX * normalX - normalY * normalY));
      // Whiteout composition: the standard a.xy + b.xy / a.z * b.z detail blend.
      const blendedX = sourceX + normalX;
      const blendedY = sourceY + normalY;
      const blendedZ = sourceZ * detailZ;
      const length = Math.hypot(blendedX, blendedY, blendedZ);
      normalX = length > 1e-9 ? blendedX / length : 0;
      normalY = length > 1e-9 ? blendedY / length : 0;
      const normalZ = length > 1e-9 ? blendedZ / length : 1;
      normal[offset] = clampByte((normalX * 0.5 + 0.5) * 255);
      normal[offset + 1] = clampByte((normalY * 0.5 + 0.5) * 255);
      normal[offset + 2] = clampByte((normalZ * 0.5 + 0.5) * 255);
    } else {
      normal[offset] = heightNormal.data[offset];
      normal[offset + 1] = heightNormal.data[offset + 1];
      normal[offset + 2] = heightNormal.data[offset + 2];
    }
    normal[offset + 3] = 255;
  }

  let albedoImage = { width: resolution, height: resolution, channels: 4, data: albedo };
  let safeWindowStats = null;
  if (enforceSafeWindow) {
    const windowed = applyAlbedoSafeWindow(albedoImage, { minimum: safeWindowMinimum, maximum: safeWindowMaximum });
    albedoImage = windowed.image;
    safeWindowStats = windowed.stats;
  }
  const normalImage = { width: resolution, height: resolution, channels: 4, data: normal };
  const ormImage = { width: resolution, height: resolution, channels: 4, data: orm };
  const emissiveImage = { width: resolution, height: resolution, channels: 4, data: emissive };
  const albedoAudit = auditAlbedo(albedoImage);
  const roughnessAudit = auditRoughness(channelImage(ormImage, 1));
  const normalAudit = auditNormal(normalImage);
  return {
    albedo: albedoImage,
    normal: normalImage,
    orm: ormImage,
    emissive: emissiveImage,
    metrics: {
      pbrAudit: {
        albedo: albedoAudit,
        roughness: roughnessAudit,
        normal: normalAudit,
        safeWindow: safeWindowStats,
        pass: albedoAudit.pass && roughnessAudit.pass && normalAudit.pass,
      },
      meanAlbedoRgb: [round6(redTotal / pixelCount), round6(greenTotal / pixelCount), round6(blueTotal / pixelCount)],
      meanRoughness: round6(roughnessTotal / pixelCount),
      meanMetallic: round6(metallicTotal / pixelCount),
      meanAmbientOcclusion: round6(occlusionTotal / pixelCount),
      emissiveCoverageRatio: round6(emissivePixelCount / pixelCount),
      emissivePeak: round6(emissivePeak),
      emissiveIntensity: round6(emissiveIntensity),
      wearTexelRatio: round6(wearTexelCount / pixelCount),
      rustTexelRatio: round6(rustTexelCount / pixelCount),
      meanWearSignal: round6(wearSignalTotal / pixelCount),
    },
    heightField,
  };
}

// ---------------------------------------------------------------------------------------
// Operator handler
// ---------------------------------------------------------------------------------------

/**
 * `op.tex.procedural_pbr_graph`
 *
 * Reads whatever real textures the state already carries (a UE-exported albedo / normal / ORM /
 * emissive set), rasterises the mesh semantic masks into UV space, applies the requested layer
 * stack and publishes a strictly aligned `state.textures.{albedo, normal, orm, emissive}` set
 * together with the material values that depend on it.
 *
 * @param {{ state: object, params: object }} context
 * @returns {{ state: object, stats: object }}
 */
export function proceduralPbrGraph({ state, params }) {
  const resolution = params.resolution;
  if (params.safeWindowMaximum <= params.safeWindowMinimum + 1) {
    throw new DccParameterError(
      `safeWindowMaximum=${params.safeWindowMaximum} must exceed safeWindowMinimum=${params.safeWindowMinimum} by more than one`,
    );
  }
  const layerStack = decodeLayerStack(params.layers);
  const palette = resolveLayerPalette(params.layerPaletteRgb);
  const baseColorRgb = Array.isArray(params.baseColorRgb) && params.baseColorRgb.length > 0
    ? params.baseColorRgb[0].map((value) => clamp(value, 0, 255))
    : [132, 138, 141];
  const masks = rasterizeMeshMasksToUv(state.meshes, resolution, resolution, params.dilationPixels);
  const source = readSourceTextureSet(state.textures, resolution);
  const composed = composeProceduralPbrTextures({
    resolution,
    seed: params.seed,
    masks,
    source,
    layerStack,
    palette,
    baseColorRgb,
    baseRoughness: params.baseRoughness,
    baseMetallic: params.baseMetallic,
    normalStrength: params.normalStrength,
    wearScale: params.wearScale,
    rustCoverage: params.rustCoverage,
    emissiveIntensity: params.emissiveIntensity,
    enforceSafeWindow: params.enforceSafeWindow,
    safeWindowMinimum: params.safeWindowMin,
    safeWindowMaximum: params.safeWindowMax,
  });
  const next = cloneAssetState(state);
  next.textures = {
    ...next.textures,
    albedo: { ...composed.albedo, roleType: 'Albedo' },
    normal: { ...composed.normal, roleType: 'Normal' },
    orm: { ...composed.orm, roleType: 'Orm' },
    emissive: { ...composed.emissive, roleType: 'Emissive' },
  };
  const meanAlbedo = composed.metrics.meanAlbedoRgb;
  const emissiveColor = palette[6].map((value) => round6(value / 255));
  const materials = next.materials.length > 0 ? next.materials : [{ slotIndex: 0, materialName: `MI_${next.assetName}` }];
  next.materials = materials.map((material) => ({
    ...material,
    baseColorFactor: [
      round6(meanAlbedo[0] / 255),
      round6(meanAlbedo[1] / 255),
      round6(meanAlbedo[2] / 255),
      1,
    ],
    metallicFactor: composed.metrics.meanMetallic,
    roughnessFactor: composed.metrics.meanRoughness,
    emissiveColor,
    emissiveIntensity: round6(params.emissiveIntensity),
    pbrTextureRoles: { albedo: 'albedo', normal: 'normal', orm: 'orm', emissive: 'emissive' },
    proceduralPbrSeed: params.seed,
    proceduralPbrResolution: resolution,
  }));
  return {
    state: next,
    stats: {
      resolution,
      seed: params.seed,
      textureRoles: ['albedo', 'normal', 'orm', 'emissive'],
      sourceTextureRoles: source.sourceRoles,
      layerStack: layerStack.map((layer) => ({ layerType: layer.layerType, strength: round6(layer.strength) })),
      dilationPixels: params.dilationPixels,
      dilationRounds: masks.dilationRounds,
      maskSourceTypeSummary: masks.maskSourceTypes,
      coverageRatio: masks.coverageRatio,
      sourceCoverageRatio: masks.sourceCoverageRatio,
      dilatedPixelCount: masks.dilatedPixelCount,
      outOfBoundsUvCount: masks.outOfBoundsUvCount,
      enforceSafeWindow: params.enforceSafeWindow,
      metrics: composed.metrics,
      meanAlbedoRgb: composed.metrics.meanAlbedoRgb,
      meanRoughness: composed.metrics.meanRoughness,
      meanMetallic: composed.metrics.meanMetallic,
    },
  };
}

/**
 * Register the procedural PBR operator against a router.
 *
 * @param {import('./operator_ir.mjs').DccBackendRouter} router
 * @returns {import('./operator_ir.mjs').DccBackendRouter}
 */
export function registerProceduralTextureOperators(router) {
  router.registerBackendHandler({
    operatorId: 'op.tex.procedural_pbr_graph',
    backendType: 'BuiltinNode',
    priority: 100,
    label: 'BuiltinNode:op.tex.procedural_pbr_graph',
    isAvailable: () => true,
    execute: proceduralPbrGraph,
  });
  return router;
}

// ---------------------------------------------------------------------------------------
// Visual inspection card
// ---------------------------------------------------------------------------------------

/**
 * Compose a 2x2 inspection card (albedo | normal, orm | emissive) as a PNG buffer.
 *
 * The card exists so a human can eyeball the four physical channels of one asset at once; the
 * checkerboard only shows through transparent texels, it never alters the channel data.
 *
 * @param {{ albedo?: object|null, normal?: object|null, orm?: object|null, emissive?: object|null }} textures
 * @param {{ tileSize?: number, checkerSize?: number }} [options]
 * @returns {Buffer}
 */
export function createProceduralPbrCheckerPng(textures, options = {}) {
  const tileSize = Math.max(32, Math.round(options.tileSize ?? 256));
  const gutter = Math.max(2, Math.round(tileSize / 32));
  const checkerSize = Math.max(4, Math.round(options.checkerSize ?? 16));
  const width = tileSize * 2 + gutter * 3;
  const height = width;
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 26;
    data[offset + 1] = 26;
    data[offset + 2] = 30;
    data[offset + 3] = 255;
  }
  const placements = [
    { roleType: 'albedo', originX: gutter, originY: gutter },
    { roleType: 'normal', originX: gutter * 2 + tileSize, originY: gutter },
    { roleType: 'orm', originX: gutter, originY: gutter * 2 + tileSize },
    { roleType: 'emissive', originX: gutter * 2 + tileSize, originY: gutter * 2 + tileSize },
  ];
  for (const placement of placements) {
    const image = coerceTextureImage(textures?.[placement.roleType], placement.roleType);
    for (let y = 0; y < tileSize; y += 1) {
      for (let x = 0; x < tileSize; x += 1) {
        const targetOffset = ((placement.originY + y) * width + placement.originX + x) * 4;
        const checkerLight = (Math.floor(x / checkerSize) + Math.floor(y / checkerSize)) % 2 === 0;
        const checker = checkerLight ? 96 : 64;
        if (!image) {
          data[targetOffset] = checker;
          data[targetOffset + 1] = checker;
          data[targetOffset + 2] = checker;
          data[targetOffset + 3] = 255;
          continue;
        }
        const sourceX = Math.min(image.width - 1, Math.floor((x / tileSize) * image.width));
        const sourceY = Math.min(image.height - 1, Math.floor((y / tileSize) * image.height));
        const sourceOffset = (sourceY * image.width + sourceX) * 4;
        const alpha = image.data[sourceOffset + 3] / 255;
        data[targetOffset] = clampByte(image.data[sourceOffset] * alpha + checker * (1 - alpha));
        data[targetOffset + 1] = clampByte(image.data[sourceOffset + 1] * alpha + checker * (1 - alpha));
        data[targetOffset + 2] = clampByte(image.data[sourceOffset + 2] * alpha + checker * (1 - alpha));
        data[targetOffset + 3] = 255;
      }
    }
  }
  return encodePNG({ width, height, channels: 4, data });
}