/**
 * Physical PBR texture auditor.
 *
 * All measurements are computed from decoded pixels and real mesh geometry. The module
 * reports actionable metrics rather than a single opaque score: albedo safe-window ratios,
 * baked-shadow likelihood, roughness mean/spread, OpenGL normal validity and texel density.
 */

import { imageToRGBA, flipNormalGreenChannel } from './png_codec.mjs';

export const DEFAULT_ALBEDO_RANGE_NON_METAL = Object.freeze([35, 235]);
export const DEFAULT_ALBEDO_RANGE_METAL = Object.freeze([180, 250]);
export const DEFAULT_MAX_OUT_OF_RANGE_RATIO = 0.05;
export const DEFAULT_TEXEL_DENSITY_TOLERANCE = 0.35;

function round6(value) {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function mean(values) {
  if (values.length === 0) {
    return 0;
  }
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total / values.length;
}

function standardDeviation(values, average = mean(values)) {
  if (values.length === 0) {
    return 0;
  }
  let total = 0;
  for (const value of values) {
    const delta = value - average;
    total += delta * delta;
  }
  return Math.sqrt(total / values.length);
}

function percentile(sortedValues, fraction) {
  if (sortedValues.length === 0) {
    return 0;
  }
  const clamped = Math.min(Math.max(fraction, 0), 1);
  const index = (sortedValues.length - 1) * clamped;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return sortedValues[lower];
  }
  const blend = index - lower;
  return sortedValues[lower] * (1 - blend) + sortedValues[upper] * blend;
}

function luminance8(red, green, blue) {
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/**
 * Audit albedo pixels against a StyleBible safe window.
 *
 * @param {object} image decoded PNG image
 * @param {{ isMetal?: boolean, albedoRangeNonMetal?: number[], albedoRangeMetal?: number[], maxOutOfRangeRatio?: number, shadowScoreThreshold?: number }} [options]
 * @returns {object}
 */
export function auditAlbedo(image, options = {}) {
  const rgba = imageToRGBA(image);
  const isMetal = options.isMetal === true;
  const range = isMetal
    ? options.albedoRangeMetal ?? DEFAULT_ALBEDO_RANGE_METAL
    : options.albedoRangeNonMetal ?? DEFAULT_ALBEDO_RANGE_NON_METAL;
  const [minimum, maximum] = range;
  const maxRatio = options.maxOutOfRangeRatio ?? DEFAULT_MAX_OUT_OF_RANGE_RATIO;
  const width = rgba.width;
  const height = rgba.height;
  const luminances = [];
  const lumByPixel = new Float64Array(width * height);
  let deadBlack = 0;
  let overexposed = 0;
  let opaquePixels = 0;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    if (rgba.data[offset + 3] === 0) {
      continue;
    }
    opaquePixels += 1;
    const luminance = luminance8(rgba.data[offset], rgba.data[offset + 1], rgba.data[offset + 2]);
    lumByPixel[pixel] = luminance;
    luminances.push(luminance);
    if (luminance < minimum) {
      deadBlack += 1;
    }
    if (luminance > maximum) {
      overexposed += 1;
    }
  }
  luminances.sort((left, right) => left - right);
  const average = mean(luminances);
  const median = percentile(luminances, 0.5);
  const p10 = percentile(luminances, 0.1);
  const p90 = percentile(luminances, 0.9);
  const outOfRange = deadBlack + overexposed;
  const deadBlackRatio = opaquePixels === 0 ? 0 : deadBlack / opaquePixels;
  const overexposedRatio = opaquePixels === 0 ? 0 : overexposed / opaquePixels;
  const outOfRangeRatio = opaquePixels === 0 ? 0 : outOfRange / opaquePixels;

  let contrastTotal = 0;
  let contrastSamples = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const center = lumByPixel[y * width + x];
      let localTotal = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          localTotal += lumByPixel[(y + dy) * width + (x + dx)];
        }
      }
      contrastTotal += Math.abs(center - localTotal / 9);
      contrastSamples += 1;
    }
  }
  const localContrast = contrastSamples === 0 ? 0 : contrastTotal / contrastSamples;
  const shadowScore = Math.min(1, Math.max(0, (median - p10) / 255));
  const contrastScore = Math.min(1, localContrast / 48);
  const bakedShadowScore = Math.min(1, Math.max(shadowScore, contrastScore * 0.5));
  const threshold = options.shadowScoreThreshold ?? 0.18;
  return {
    albedoRange: [minimum, maximum],
    metal: isMetal,
    pixelCount: width * height,
    opaquePixelCount: opaquePixels,
    meanLuminance: round6(average),
    medianLuminance: round6(median),
    p10Luminance: round6(p10),
    p90Luminance: round6(p90),
    minimumLuminance: round6(luminances[0] ?? 0),
    maximumLuminance: round6(luminances[luminances.length - 1] ?? 0),
    luminanceStdDev: round6(standardDeviation(luminances, average)),
    localContrast: round6(localContrast),
    deadBlackRatio: round6(deadBlackRatio),
    overexposedRatio: round6(overexposedRatio),
    outOfRangeRatio: round6(outOfRangeRatio),
    maxOutOfRangeRatio: maxRatio,
    withinSafeWindow: outOfRangeRatio <= maxRatio,
    shadowScore: round6(shadowScore),
    localContrastScore: round6(contrastScore),
    bakedShadowScore: round6(bakedShadowScore),
    needsDelighting: bakedShadowScore > threshold,
    pass: outOfRangeRatio <= maxRatio,
  };
}

/**
 * Audit a roughness map.
 *
 * @param {object} image
 * @param {{ isMetal?: boolean, deadFlatThreshold?: number, plasticThreshold?: number }} [options]
 * @returns {object}
 */
export function auditRoughness(image, options = {}) {
  const rgba = imageToRGBA(image);
  const values = [];
  for (let offset = 0; offset < rgba.data.length; offset += 4) {
    if (rgba.data[offset + 3] === 0) {
      continue;
    }
    values.push(luminance8(rgba.data[offset], rgba.data[offset + 1], rgba.data[offset + 2]) / 255);
  }
  const average = mean(values);
  const deviation = standardDeviation(values, average);
  let minimum = 0;
  let maximum = 0;
  if (values.length > 0) {
    minimum = values[0];
    maximum = values[0];
    for (const value of values) {
      minimum = Math.min(minimum, value);
      maximum = Math.max(maximum, value);
    }
  }
  const warnings = [];
  const plasticThreshold = options.plasticThreshold ?? 0.15;
  const deadFlatThreshold = options.deadFlatThreshold ?? 0.01;
  if (options.isMetal !== true && average < plasticThreshold) {
    warnings.push({
      code: 'PlasticLike',
      message: 'Roughness mean is below 0.15 on a non-metal surface',
      value: round6(average),
    });
  }
  if (deviation < deadFlatThreshold) {
    warnings.push({
      code: 'DeadFlat',
      message: 'Roughness standard deviation is below 0.01',
      value: round6(deviation),
    });
  }
  if (average > 0.97) {
    warnings.push({
      code: 'FullyRough',
      message: 'Roughness mean is effectively 1.0 and removes specular response',
      value: round6(average),
    });
  }
  return {
    mean: round6(average),
    stdDev: round6(deviation),
    minimum: round6(minimum),
    maximum: round6(maximum),
    sampleCount: values.length,
    warnings,
    pass: warnings.length === 0,
  };
}

/**
 * Audit an OpenGL-convention (+Y up in tangent space) normal map.
 *
 * @param {object} image
 * @param {{ minimumMeanLength?: number, maximumMeanLength?: number }} [options]
 * @returns {object}
 */
export function auditNormal(image, options = {}) {
  const rgba = imageToRGBA(image);
  let totalBlue = 0;
  let totalLength = 0;
  let totalGreen = 0;
  let positiveBlue = 0;
  let samples = 0;
  for (let offset = 0; offset < rgba.data.length; offset += 4) {
    const x = (rgba.data[offset] / 255) * 2 - 1;
    const y = (rgba.data[offset + 1] / 255) * 2 - 1;
    const z = (rgba.data[offset + 2] / 255) * 2 - 1;
    totalBlue += rgba.data[offset + 2] / 255;
    totalGreen += rgba.data[offset + 1] / 255;
    totalLength += Math.sqrt(x * x + y * y + z * z);
    if (z > 0) {
      positiveBlue += 1;
    }
    samples += 1;
  }
  const meanBlue = samples === 0 ? 0 : totalBlue / samples;
  const meanGreen = samples === 0 ? 0 : totalGreen / samples;
  const meanLength = samples === 0 ? 0 : totalLength / samples;
  const minimumMeanLength = options.minimumMeanLength ?? 0.85;
  const maximumMeanLength = options.maximumMeanLength ?? 1.15;
  const lengthValid = meanLength >= minimumMeanLength && meanLength <= maximumMeanLength;
  const positiveZRatio = samples === 0 ? 0 : positiveBlue / samples;
  return {
    meanBlue: round6(meanBlue),
    meanGreen: round6(meanGreen),
    meanLength: round6(meanLength),
    positiveZRatio: round6(positiveZRatio),
    minimumMeanLength,
    maximumMeanLength,
    hasPositiveY: meanGreen > 0.5,
    pass: meanBlue > 0.5 && lengthValid,
  };
}

function triangleArea3(a, b, c) {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const crossX = aby * acz - abz * acy;
  const crossY = abz * acx - abx * acz;
  const crossZ = abx * acy - aby * acx;
  return 0.5 * Math.sqrt(crossX * crossX + crossY * crossY + crossZ * crossZ);
}

function triangleArea2(a, b, c) {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
}

/**
 * Estimate real texel density from mesh world-space area and UV area.
 *
 * @param {{ mesh: object, textureWidth: number, textureHeight: number }} input
 * @returns {{ texelDensityPxPerCm: number, worldAreaM2: number, uvArea: number, textureWidth: number, textureHeight: number }}
 */
export function estimateTexelDensity(input) {
  const { mesh, textureWidth, textureHeight } = input;
  if (!mesh || !Array.isArray(mesh.positions) || !Array.isArray(mesh.indices)) {
    throw new TypeError('estimateTexelDensity requires a triangle mesh');
  }
  if (!Array.isArray(mesh.uvs) || mesh.uvs.length !== mesh.positions.length) {
    throw new TypeError('estimateTexelDensity requires one UV per vertex');
  }
  if (!Number.isInteger(textureWidth) || textureWidth <= 0 || !Number.isInteger(textureHeight) || textureHeight <= 0) {
    throw new TypeError('Textures dimensions must be positive integers');
  }
  let worldArea = 0;
  let uvArea = 0;
  for (const triangle of mesh.indices) {
    const [a, b, c] = triangle;
    worldArea += triangleArea3(mesh.positions[a], mesh.positions[b], mesh.positions[c]);
    uvArea += triangleArea2(mesh.uvs[a], mesh.uvs[b], mesh.uvs[c]);
  }
  if (worldArea <= 0 || uvArea <= 0) {
    return { texelDensityPxPerCm: 0, worldAreaM2: round6(worldArea), uvArea: round6(uvArea), textureWidth, textureHeight };
  }
  const pixelsPerSquareMeter = (textureWidth * textureHeight * uvArea) / worldArea;
  const pixelsPerMeter = Math.sqrt(pixelsPerSquareMeter);
  return {
    texelDensityPxPerCm: round6(pixelsPerMeter / 100),
    worldAreaM2: round6(worldArea),
    uvArea: round6(uvArea),
    textureWidth,
    textureHeight,
  };
}

/**
 * Compare estimated texel density to a StyleBible target.
 *
 * @param {number} actual
 * @param {number} target
 * @param {number} [tolerance]
 * @returns {{ actual: number, target: number, tolerance: number, relativeError: number, pass: boolean, directionType: 'Under' | 'Over' | 'Aligned' }}
 */
export function compareTexelDensity(actual, target, tolerance = DEFAULT_TEXEL_DENSITY_TOLERANCE) {
  if (!Number.isFinite(actual) || !Number.isFinite(target) || target <= 0) {
    throw new TypeError('Texel density comparison requires positive finite values');
  }
  const relativeError = (actual - target) / target;
  const pass = Math.abs(relativeError) <= tolerance;
  let directionType = 'Aligned';
  if (relativeError < -tolerance) {
    directionType = 'Under';
  } else if (relativeError > tolerance) {
    directionType = 'Over';
  }
  return {
    actual: round6(actual),
    target: round6(target),
    tolerance,
    relativeError: round6(relativeError),
    pass,
    directionType,
  };
}

/**
 * Full PBR audit for one asset draft.
 *
 * @param {{
 *   albedo: object,
 *   roughness?: object | null,
 *   normal?: object | null,
 *   isMetal?: boolean,
 *   styleBible: object,
 *   mesh?: object | null,
 *   textureWidth?: number,
 *   textureHeight?: number,
 *   texelDensityTarget?: number,
 * }} input
 * @returns {object}
 */
export function auditPBRSuite(input) {
  const style = input.styleBible;
  if (!style) {
    throw new TypeError('auditPBRSuite requires a StyleBible');
  }
  const albedo = auditAlbedo(input.albedo, {
    isMetal: input.isMetal,
    albedoRangeNonMetal: style.albedoRangeNonMetal,
    albedoRangeMetal: style.albedoRangeMetal,
    maxOutOfRangeRatio: style.maxOutOfRangeRatio,
    shadowScoreThreshold: style.delighting?.shadowScoreThreshold,
  });
  const roughness = input.roughness
    ? auditRoughness(input.roughness, { isMetal: input.isMetal })
    : { mean: 0, stdDev: 0, minimum: 0, maximum: 0, sampleCount: 0, warnings: [], pass: true };
  const normal = input.normal ? auditNormal(input.normal) : { pass: true, meanBlue: 0, meanGreen: 0, meanLength: 0 };
  let texelDensity = null;
  let densityComparison = null;
  if (input.mesh && input.mesh.uvs && input.textureWidth && input.textureHeight) {
    texelDensity = estimateTexelDensity({
      mesh: input.mesh,
      textureWidth: input.textureWidth,
      textureHeight: input.textureHeight,
    });
    const target = input.texelDensityTarget ?? style.texelDensityPxPerCm;
    densityComparison = compareTexelDensity(
      texelDensity.texelDensityPxPerCm,
      target,
      style.texelDensityTolerance,
    );
  }
  return {
    albedo,
    roughness,
    normal,
    texelDensity,
    densityComparison,
    pass:
      albedo.pass &&
      roughness.pass &&
      normal.pass &&
      (densityComparison === null || densityComparison.pass),
  };
}

export { flipNormalGreenChannel };
