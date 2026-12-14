// C21 — the small amount of transform mathematics the delivery audit needs.
//
// Three things live here, all pure and deterministic:
//
//   * the two basis matrices a transport step may declare it applied, and the
//     conjugation that carries an authored rotation into the delivered basis;
//   * quaternion <-> 3x3 matrix conversion, so a rotation can be conjugated exactly
//     instead of being compared component by component (which would call `q` and
//     `-q` different, and would call a rotated frame the same);
//   * the decomposition of a glTF node `matrix` into translation, rotation and
//     scale, so an exported node that carries a matrix is read the same way as one
//     that carries TRS fields.
//
// No file system, no clock, no process: the readback process and the diff engine
// share this module, so a matrix read from a container and a transform asserted by a
// source are expressed through identical arithmetic.

export const BASIS_MATRICES = Object.freeze({
  Identity: Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]),
  ZUpToYUp: Object.freeze([1, 0, 0, 0, 0, 1, 0, -1, 0]),
});

export function applyMatrix(matrix, vector) {
  return [
    matrix[0] * vector[0] + matrix[1] * vector[1] + matrix[2] * vector[2],
    matrix[3] * vector[0] + matrix[4] * vector[1] + matrix[5] * vector[2],
    matrix[6] * vector[0] + matrix[7] * vector[1] + matrix[8] * vector[2],
  ];
}

export function multiplyMatrices(left, right) {
  const out = new Array(9).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let sum = 0;
      for (let inner = 0; inner < 3; inner += 1) sum += left[row * 3 + inner] * right[inner * 3 + column];
      out[row * 3 + column] = sum;
    }
  }
  return out;
}

export function transposeMatrix(matrix) {
  return [matrix[0], matrix[3], matrix[6], matrix[1], matrix[4], matrix[7], matrix[2], matrix[5], matrix[8]];
}

/** Quaternion `[x, y, z, w]` to a row-major 3x3 rotation matrix. */
export function quaternionToMatrix(quaternion) {
  const [x, y, z, w] = quaternion;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ];
}

/** Row-major 3x3 rotation matrix to the unit quaternion `[x, y, z, w]`. */
export function matrixToQuaternion(matrix) {
  const m00 = matrix[0];
  const m01 = matrix[1];
  const m02 = matrix[2];
  const m10 = matrix[3];
  const m11 = matrix[4];
  const m12 = matrix[5];
  const m20 = matrix[6];
  const m21 = matrix[7];
  const m22 = matrix[8];
  const trace = m00 + m11 + m22;
  let quaternion;
  if (trace > 0) {
    const scale = Math.sqrt(trace + 1) * 2;
    quaternion = [(m21 - m12) / scale, (m02 - m20) / scale, (m10 - m01) / scale, 0.25 * scale];
  } else if (m00 > m11 && m00 > m22) {
    const scale = Math.sqrt(1 + m00 - m11 - m22) * 2;
    quaternion = [0.25 * scale, (m01 + m10) / scale, (m02 + m20) / scale, (m21 - m12) / scale];
  } else if (m11 > m22) {
    const scale = Math.sqrt(1 + m11 - m00 - m22) * 2;
    quaternion = [(m01 + m10) / scale, 0.25 * scale, (m12 + m21) / scale, (m02 - m20) / scale];
  } else {
    const scale = Math.sqrt(1 + m22 - m00 - m11) * 2;
    quaternion = [(m02 + m20) / scale, (m12 + m21) / scale, 0.25 * scale, (m10 - m01) / scale];
  }
  const length = Math.hypot(...quaternion);
  return quaternion.map((value) => value / length);
}

/** Express an authored transform in the basis a transport step declared. */
export function expressInDeliveredBasis(transform, conversionFromAuthoringType) {
  const matrix = BASIS_MATRICES[conversionFromAuthoringType ?? 'Identity'] ?? BASIS_MATRICES.Identity;
  const translation = applyMatrix(matrix, transform.translation);
  const scale = applyMatrix(matrix, transform.scale).map(Math.abs);
  if (conversionFromAuthoringType === undefined || conversionFromAuthoringType === 'Identity') {
    return { translation, rotationQuaternion: [...transform.rotationQuaternion], scale };
  }
  const rotationMatrix = quaternionToMatrix(transform.rotationQuaternion);
  const converted = multiplyMatrices(multiplyMatrices(matrix, rotationMatrix), transposeMatrix(matrix));
  return { translation, rotationQuaternion: matrixToQuaternion(converted), scale };
}

/** The rotation angle between two quaternions, in radians, sign-insensitive. */
export function quaternionAngle(left, right) {
  const dot = Math.abs(left[0] * right[0] + left[1] * right[1] + left[2] * right[2] + left[3] * right[3]);
  return 2 * Math.acos(Math.min(1, dot));
}

/**
 * Decompose a glTF node matrix (column-major, 16 floats) into TRS.
 *
 * A mirrored matrix (negative determinant) cannot be represented as a rotation plus
 * a positive scale; that is reported instead of being folded into the scale, because
 * a mirror reverses triangle winding and a silent repair would hide it.
 */
export function decomposeMatrix(matrix) {
  const translation = [matrix[12], matrix[13], matrix[14]];
  const columns = [
    [matrix[0], matrix[1], matrix[2]],
    [matrix[4], matrix[5], matrix[6]],
    [matrix[8], matrix[9], matrix[10]],
  ];
  const lengths = columns.map((column) => Math.hypot(column[0], column[1], column[2]));
  const scale = lengths.map((length) => (length === 0 ? 0 : length));
  const determinant =
    columns[0][0] * (columns[1][1] * columns[2][2] - columns[1][2] * columns[2][1]) -
    columns[0][1] * (columns[1][0] * columns[2][2] - columns[1][2] * columns[2][0]) +
    columns[0][2] * (columns[1][0] * columns[2][1] - columns[1][1] * columns[2][0]);
  const mirrored = determinant < 0;
  if (mirrored) scale[0] = -scale[0];
  const rotationMatrix = [
    scale[0] === 0 ? 0 : columns[0][0] / scale[0], scale[0] === 0 ? 0 : columns[0][1] / scale[0], scale[0] === 0 ? 0 : columns[0][2] / scale[0],
    scale[1] === 0 ? 0 : columns[1][0] / scale[1], scale[1] === 0 ? 0 : columns[1][1] / scale[1], scale[1] === 0 ? 0 : columns[1][2] / scale[1],
    scale[2] === 0 ? 0 : columns[2][0] / scale[2], scale[2] === 0 ? 0 : columns[2][1] / scale[2], scale[2] === 0 ? 0 : columns[2][2] / scale[2],
  ];
  return {
    translation,
    rotationQuaternion: matrixToQuaternion(rotationMatrix),
    scale,
    mirrored,
    authorityType: 'Matrix',
  };
}

/** True when three axis magnitudes describe one uniform scale. */
export function isUniformScale(scale, tolerance = 1e-4) {
  const magnitudes = scale.map((value) => Math.abs(value));
  const maximum = Math.max(...magnitudes);
  const minimum = Math.min(...magnitudes);
  return maximum === 0 ? minimum === 0 : maximum - minimum <= maximum * tolerance;
}
