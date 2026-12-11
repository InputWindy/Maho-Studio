/**
 * The frozen UE 5.6 (left-handed, Z-up, centimetres) -> Maho (right-handed, Y-up, metres,
 * column-vector `M * v`) mathematics library.
 *
 * Single source of truth (mirrors `docs/WAVE_B_PHYSICS_ANIMATION_ARCHITECTURE.md` §2):
 *
 *   S = [[0,1,0],[0,0,1],[-1,0,0]]     det(S) = -1     S⁻¹ = Sᵀ = [[0,0,-1],[1,0,0],[0,1,0]]
 *
 *   P_maho   = 0.01 * S * P_ue
 *   D_maho   = S * D_ue
 *   Scale    = (ue.y, ue.z, ue.x)                  (axis permutation, no reflection)
 *   q_maho   = (-q_ue.y, -q_ue.z, q_ue.x, q_ue.w)  (normalized, w >= 0)
 *   M_maho   = S * (M_ue)ᵀ * Sᵀ                    (row-major/row-vector -> column-major/column-vector)
 *
 * Because `det(S) = -1`, triangle winding must flip `(i0,i1,i2) -> (i0,i2,i1)` to keep the front
 * face counter-clockwise (see `glb_converter.mjs`).
 */

/** Centimetres per metre (UE's world unit is the centimetre). */
export const CENTIMETERS_PER_METER = 100;

/** Metres per centimetre. */
export const MAHO_METERS_PER_UE_UNIT = 0.01;

/** The reflection matrix that maps the UE left-handed basis onto the Maho right-handed basis. */
export const S_MATRIX = Object.freeze([
  Object.freeze([0, 1, 0]),
  Object.freeze([0, 0, 1]),
  Object.freeze([-1, 0, 0]),
]);

/** `S⁻¹ = Sᵀ` (S is orthogonal but NOT involutory: `S² ≠ I`, so the right factor must be `Sᵀ`). */
export const S_INVERSE_MATRIX = Object.freeze([
  Object.freeze([0, 0, -1]),
  Object.freeze([1, 0, 0]),
  Object.freeze([0, 1, 0]),
]);

const EPSILON = 1e-9;

/**
 * @param {unknown} value
 * @param {string} label
 * @param {number} [length]
 * @returns {number[]}
 */
function assertVector(value, label, length = 3) {
  if (!Array.isArray(value) || value.length < length) {
    throw new TypeError(`${label} must be an array of at least ${length} numbers`);
  }
  const output = [];
  for (let index = 0; index < length; index += 1) {
    const component = value[index];
    if (typeof component !== 'number' || !Number.isFinite(component)) {
      throw new TypeError(`${label}[${index}] must be a finite number`);
    }
    output.push(component);
  }
  return output;
}

/**
 * Determinant of a 3x3 matrix given as three rows.
 *
 * @param {number[][]} matrix
 * @returns {number}
 */
export function determinant3(matrix) {
  const [a, b, c] = matrix;
  return (
    a[0] * (b[1] * c[2] - b[2] * c[1]) -
    a[1] * (b[0] * c[2] - b[2] * c[0]) +
    a[2] * (b[0] * c[1] - b[1] * c[0])
  );
}

/**
 * Transpose a 3x3 matrix given as three rows.
 *
 * @param {number[][]} matrix
 * @returns {number[][]}
 */
export function transpose3(matrix) {
  return [
    [matrix[0][0], matrix[1][0], matrix[2][0]],
    [matrix[0][1], matrix[1][1], matrix[2][1]],
    [matrix[0][2], matrix[1][2], matrix[2][2]],
  ];
}

/**
 * Multiply two 3x3 row-major matrices.
 *
 * @param {number[][]} left
 * @param {number[][]} right
 * @returns {number[][]}
 */
export function multiply3(left, right) {
  const output = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let sum = 0;
      for (let k = 0; k < 3; k += 1) {
        sum += left[row][k] * right[k][column];
      }
      output[row][column] = sum;
    }
  }
  return output;
}

/**
 * Apply `S` to a UE-space vector (pure basis reflection, no unit conversion).
 *
 * @param {number[]} vector
 * @returns {number[]} `(v.y, v.z, -v.x)`
 */
export function reflectWithS(vector) {
  const [x, y, z] = assertVector(vector, 'vector');
  return [y, z, -x];
}

/**
 * Apply `Sᵀ` (the inverse reflection) to a Maho-space vector.
 *
 * @param {number[]} vector
 * @returns {number[]} `(-v.z, v.x, v.y)`
 */
export function reflectWithSTranspose(vector) {
  const [x, y, z] = assertVector(vector, 'vector');
  return [-z, x, y];
}

/**
 * `P_maho = (0.01 * ue.y, 0.01 * ue.z, -0.01 * ue.x)` — position / location / bone translation.
 *
 * @param {number[]} ueCentimeters
 * @returns {number[]} metres in Maho space
 */
export function positionToMaho(ueCentimeters) {
  const [x, y, z] = assertVector(ueCentimeters, 'ueCentimeters');
  return [y * MAHO_METERS_PER_UE_UNIT, z * MAHO_METERS_PER_UE_UNIT, -x * MAHO_METERS_PER_UE_UNIT];
}

/**
 * Inverse of `positionToMaho`: `P_ue = (-100 * m.z, 100 * m.x, 100 * m.y)`.
 *
 * @param {number[]} mahoMeters
 * @returns {number[]} centimetres in UE space
 */
export function positionToUnreal(mahoMeters) {
  const [x, y, z] = assertVector(mahoMeters, 'mahoMeters');
  return [-z * CENTIMETERS_PER_METER, x * CENTIMETERS_PER_METER, y * CENTIMETERS_PER_METER];
}

/**
 * `D_maho = (ue.y, ue.z, -ue.x)` — direction / normal / tangent (unit-free, no scaling).
 *
 * @param {number[]} ueDirection
 * @returns {number[]}
 */
export function directionToMaho(ueDirection) {
  return reflectWithS(ueDirection);
}

/**
 * Inverse direction mapping: `D_ue = (-m.z, m.x, m.y)`.
 *
 * @param {number[]} mahoDirection
 * @returns {number[]}
 */
export function directionToUnreal(mahoDirection) {
  return reflectWithSTranspose(mahoDirection);
}

/**
 * `Scale_maho = (ue.y, ue.z, ue.x)` — an axis permutation with NO reflection and NO unit change
 * (a scale ratio is dimensionless; the metre conversion is applied by the position mapping only).
 *
 * @param {number[]} ueScale
 * @returns {number[]}
 */
export function scaleToMaho(ueScale) {
  const [x, y, z] = assertVector(ueScale, 'ueScale');
  return [y, z, x];
}

/**
 * Inverse scale permutation: `Scale_ue = (m.z, m.x, m.y)`.
 *
 * @param {number[]} mahoScale
 * @returns {number[]}
 */
export function scaleToUnreal(mahoScale) {
  const [x, y, z] = assertVector(mahoScale, 'mahoScale');
  return [z, x, y];
}

/**
 * Normalize a quaternion `[x, y, z, w]`.
 *
 * @param {number[]} quaternion
 * @returns {number[]}
 */
export function quatNormalize(quaternion) {
  const [x, y, z, w] = assertVector(quaternion, 'quaternion', 4);
  const length = Math.hypot(x, y, z, w);
  if (!(length > EPSILON)) {
    return [0, 0, 0, 1];
  }
  return [x / length, y / length, z / length, w / length];
}

/**
 * `q_maho = (-q_ue.y, -q_ue.z, q_ue.x, q_ue.w)`, normalized with the `w >= 0` hemisphere rule.
 *
 * The sign canonicalization is legal because `q` and `-q` denote the same rotation; pinning
 * `w >= 0` makes the output byte-stable (the key-frame continuity pass re-applies shortest-arc
 * signs where interpolation needs them).
 *
 * @param {number[]} ueQuaternion `[x, y, z, w]`
 * @returns {number[]} Maho `[x, y, z, w]`
 */
export function quatToMaho(ueQuaternion) {
  const [x, y, z, w] = quatNormalize(ueQuaternion);
  let converted = [-y, -z, x, w];
  if (converted[3] < 0) {
    converted = converted.map((component) => -component);
  }
  return quatNormalize(converted);
}

/**
 * Inverse of `quatToMaho`: `q_ue = (q_maho.z, -q_maho.x, -q_maho.y, q_maho.w)`.
 *
 * @param {number[]} mahoQuaternion
 * @returns {number[]}
 */
export function quatToUnreal(mahoQuaternion) {
  const [x, y, z, w] = quatNormalize(mahoQuaternion);
  return quatNormalize([z, -x, -y, w]);
}

/**
 * Quaternion from a unit axis and an angle in radians.
 *
 * @param {number[]} axis
 * @param {number} angleRad
 * @returns {number[]}
 */
export function quatFromAxisAngle(axis, angleRad) {
  const [x, y, z] = assertVector(axis, 'axis');
  const length = Math.hypot(x, y, z);
  if (!(length > EPSILON)) {
    return [0, 0, 0, 1];
  }
  if (!Number.isFinite(angleRad)) {
    throw new TypeError('angleRad must be finite');
  }
  const half = 0.5 * angleRad;
  const sinHalf = Math.sin(half);
  return quatNormalize([(x / length) * sinHalf, (y / length) * sinHalf, (z / length) * sinHalf, Math.cos(half)]);
}

/**
 * Hamilton product `left * right` (right applies first, matching `FQuat`).
 *
 * @param {number[]} left
 * @param {number[]} right
 * @returns {number[]}
 */
export function quatMultiply(left, right) {
  const [lx, ly, lz, lw] = assertVector(left, 'left', 4);
  const [rx, ry, rz, rw] = assertVector(right, 'right', 4);
  return [
    lw * rx + lx * rw + ly * rz - lz * ry,
    lw * ry - lx * rz + ly * rw + lz * rx,
    lw * rz + lx * ry - ly * rx + lz * rw,
    lw * rw - lx * rx - ly * ry - lz * rz,
  ];
}

/**
 * Rotate a vector by a (unit) quaternion.
 *
 * @param {number[]} quaternion
 * @param {number[]} vector
 * @returns {number[]}
 */
export function quatRotateVector(quaternion, vector) {
  const [qx, qy, qz, qw] = quatNormalize(quaternion);
  const [vx, vy, vz] = assertVector(vector, 'vector');
  // t = 2 * (q.xyz x v); v' = v + qw * t + q.xyz x t
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * UE `FRotator(Pitch, Yaw, Roll)` in DEGREES -> left-handed `FQuat` (UE's own formula).
 *
 * @param {number[]} rotator `[pitch, yaw, roll]` degrees
 * @returns {number[]} `[x, y, z, w]`
 */
export function rotatorToQuaternionUnreal(rotator) {
  const [pitch, yaw, roll] = assertVector(rotator, 'rotator');
  const toRad = Math.PI / 180;
  const halfPitch = 0.5 * pitch * toRad;
  const halfYaw = 0.5 * yaw * toRad;
  const halfRoll = 0.5 * roll * toRad;
  const sp = Math.sin(halfPitch);
  const cp = Math.cos(halfPitch);
  const sy = Math.sin(halfYaw);
  const cy = Math.cos(halfYaw);
  const sr = Math.sin(halfRoll);
  const cr = Math.cos(halfRoll);
  return quatNormalize([
    cr * sp * sy - sr * cp * cy,
    -cr * sp * cy - sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
    cr * cp * cy + sr * sp * sy,
  ]);
}

/**
 * UE rotator (degrees) -> Maho quaternion in one step.
 *
 * @param {number[]} rotator `[pitch, yaw, roll]` degrees
 * @returns {number[]}
 */
export function rotatorToQuaternionMaho(rotator) {
  return quatToMaho(rotatorToQuaternionUnreal(rotator));
}

/**
 * Quaternion -> 3x3 rotation matrix, ROW-major (`R[row][column]`, column-vector convention).
 *
 * @param {number[]} quaternion
 * @returns {number[][]}
 */
export function quaternionToMatrix3(quaternion) {
  const [x, y, z, w] = quatNormalize(quaternion);
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ];
}

/**
 * Euler XYZ radians -> quaternion with Maho's composition order `q = Qz * Qy * Qx`
 * (`FQuat::FromEulerXYZ`, Rz·Ry·Rx).
 *
 * @param {number[]} eulerRadians `[x, y, z]`
 * @returns {number[]}
 */
export function quatFromEulerXyz(eulerRadians) {
  const [x, y, z] = assertVector(eulerRadians, 'eulerRadians');
  const qx = quatFromAxisAngle([1, 0, 0], x);
  const qy = quatFromAxisAngle([0, 1, 0], y);
  const qz = quatFromAxisAngle([0, 0, 1], z);
  return quatNormalize(quatMultiply(quatMultiply(qz, qy), qx));
}

/**
 * Quaternion -> Euler XYZ radians, the exact inverse of `quatFromEulerXyz`.
 *
 * @param {number[]} quaternion
 * @returns {number[]}
 */
export function quatToEulerXyz(quaternion) {
  const matrix = quaternionToMatrix3(quaternion);
  const sinBeta = Math.max(-1, Math.min(1, -matrix[2][0]));
  const beta = Math.asin(sinBeta);
  if (Math.abs(sinBeta) > 0.9999995) {
    // Gimbal-lock branch: roll is folded into yaw; keep the decomposition deterministic.
    const alpha = 0;
    const gamma = Math.atan2(-matrix[0][1], matrix[1][1]);
    return normalizeEuler([alpha, beta, gamma]);
  }
  const alpha = Math.atan2(matrix[2][1], matrix[2][2]);
  const gamma = Math.atan2(matrix[1][0], matrix[0][0]);
  return normalizeEuler([alpha, beta, gamma]);
}

function normalizeEuler(euler) {
  return euler.map((component) => {
    const value = Math.abs(component) < 1e-12 ? 0 : component;
    return Object.is(value, -0) ? 0 : value;
  });
}

/**
 * UE rotator (degrees) -> Maho Euler radians (`Rz·Ry·Rx`).
 *
 * @param {number[]} rotator `[pitch, yaw, roll]` degrees
 * @returns {number[]}
 */
export function rotatorToEulerMaho(rotator) {
  return quatToEulerXyz(rotatorToQuaternionMaho(rotator));
}

/**
 * Convert a UE row-major 4x4 (row-vector convention, `v' = v * M`, translation in row 3) into the
 * Maho column-major 4x4 (`v' = M * v`, translation in column 3), applying the metre conversion.
 *
 * The 3x3 basis block is the closed form of `S * Aᵀ * Sᵀ` — nine sign/index swaps and not a
 * single multiplication — and the translation column is `0.01 * S * t`, which is exactly the
 * position mapping. `M_ue = Identity -> M_maho = Identity` holds.
 *
 * @param {number[]} ueRowMajor 16 numbers, `M[row * 4 + column]`
 * @returns {number[]} 16 numbers, `M[column * 4 + row]` (glTF / `FMat4` layout)
 */
export function matrix4RowMajorToMaho(ueRowMajor) {
  if (!Array.isArray(ueRowMajor) || ueRowMajor.length !== 16) {
    throw new TypeError('matrix4RowMajorToMaho requires a 16-element array');
  }
  for (const [index, value] of ueRowMajor.entries()) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError(`ueRowMajor[${index}] must be a finite number`);
    }
  }
  const m = ueRowMajor;
  // S * Mᵀ * Sᵀ, expanded: nine assignments, no products.
  const basis = [
    [m[5], m[9], -m[1]],
    [m[6], m[10], -m[2]],
    [-m[4], -m[8], m[0]],
  ];
  const translation = positionToMaho([m[12], m[13], m[14]]);
  const columnMajor = new Array(16).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      columnMajor[column * 4 + row] = basis[row][column];
    }
  }
  columnMajor[12] = translation[0];
  columnMajor[13] = translation[1];
  columnMajor[14] = translation[2];
  columnMajor[15] = 1;
  // Normalize negative zero so an identity input yields a byte-identical identity output.
  return columnMajor.map((component) => (Object.is(component, -0) ? 0 : component));
}

/**
 * Apply a column-major 4x4 to a 3D point / direction.
 *
 * @param {number[]} columnMajor 16 numbers
 * @param {number[]} vector `[x, y, z]`
 * @param {{ w?: number }} [options] use `w: 0` for directions
 * @returns {number[]}
 */
export function transformPointColumnMajor(columnMajor, vector, options = {}) {
  const w = options.w ?? 1;
  const [x, y, z] = assertVector(vector, 'vector');
  const out = [0, 0, 0];
  for (let row = 0; row < 3; row += 1) {
    out[row] = columnMajor[row] * x + columnMajor[4 + row] * y + columnMajor[8 + row] * z + columnMajor[12 + row] * w;
  }
  return out;
}

/**
 * Apply a UE row-major matrix to a point using the row-vector convention (`P * M`).
 *
 * @param {number[]} ueRowMajor 16 numbers
 * @param {number[]} point `[x, y, z]` (homogeneous `w = 1`)
 * @returns {number[]}
 */
export function transformPointRowMajor(ueRowMajor, point) {
  const [x, y, z] = assertVector(point, 'point');
  const m = ueRowMajor;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/**
 * Assert that a 3x3 (row-major) basis is orthonormal within `tolerance`.
 *
 * @param {number[][]} matrix
 * @param {number} [tolerance]
 * @returns {boolean}
 */
export function isOrthonormal3(matrix, tolerance = 1e-5) {
  for (let row = 0; row < 3; row += 1) {
    const dot =
      matrix[row][0] * matrix[row][0] + matrix[row][1] * matrix[row][1] + matrix[row][2] * matrix[row][2];
    if (Math.abs(dot - 1) > tolerance) {
      return false;
    }
    for (let other = row + 1; other < 3; other += 1) {
      const cross =
        matrix[row][0] * matrix[other][0] +
        matrix[row][1] * matrix[other][1] +
        matrix[row][2] * matrix[other][2];
      if (Math.abs(cross) > tolerance) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Extract the 3x3 basis block of a column-major 4x4 as three ROW-major rows.
 *
 * @param {number[]} columnMajor
 * @returns {number[][]}
 */
export function basisRowsFromColumnMajor(columnMajor) {
  return [
    [columnMajor[0], columnMajor[4], columnMajor[8]],
    [columnMajor[1], columnMajor[5], columnMajor[9]],
    [columnMajor[2], columnMajor[6], columnMajor[10]],
  ];
}

/**
 * Convert an axis-aligned UE-space box (`origin` + `boxExtent`, centimetres) to a Maho-space
 * min/max AABB in metres.
 *
 * @param {number[]} origin
 * @param {number[]} boxExtent
 * @returns {{ min: number[], max: number[] }}
 */
export function boxToMahoBounds(origin, boxExtent) {
  const center = assertVector(origin, 'origin');
  const extent = assertVector(boxExtent, 'boxExtent').map((component) => Math.abs(component));
  const corners = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        corners.push(
          positionToMaho([
            center[0] + sx * extent[0],
            center[1] + sy * extent[1],
            center[2] + sz * extent[2],
          ]),
        );
      }
    }
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const corner of corners) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], corner[axis]);
      max[axis] = Math.max(max[axis], corner[axis]);
    }
  }
  return { min, max };
}

/**
 * Convert an axis-aligned UE-space box to a Maho-space box (`center` + `extent`) in metres.
 *
 * @param {number[]} origin
 * @param {number[]} boxExtent
 * @returns {{ center: number[], extent: number[] }}
 */
export function boxToMahoCenterExtent(origin, boxExtent) {
  const bounds = boxToMahoBounds(origin, boxExtent);
  const center = [0, 0, 0];
  const extent = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    center[axis] = 0.5 * (bounds.min[axis] + bounds.max[axis]);
    extent[axis] = 0.5 * (bounds.max[axis] - bounds.min[axis]);
  }
  return { center, extent };
}

/**
 * UE horizontal field of view (degrees) plus aspect ratio -> Maho vertical FOV (radians).
 *
 * UE's `AspectRatio` divides the horizontal FOV, so the vertical half-angle is
 * `atan(tan(halfHorizontal) / aspect)`.
 *
 * @param {number} horizontalFovDegrees
 * @param {number} [aspectRatio]
 * @returns {number} radians
 */
export function horizontalFovToVerticalRadians(horizontalFovDegrees, aspectRatio = 16 / 9) {
  if (!Number.isFinite(horizontalFovDegrees) || horizontalFovDegrees <= 0 || horizontalFovDegrees >= 180) {
    throw new RangeError('horizontalFovDegrees must be inside (0, 180)');
  }
  if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    throw new RangeError('aspectRatio must be positive');
  }
  const halfHorizontal = 0.5 * horizontalFovDegrees * (Math.PI / 180);
  return 2 * Math.atan(Math.tan(halfHorizontal) / aspectRatio);
}

/**
 * 35 mm-equivalent focal length -> vertical FOV (radians) for a given sensor height in mm.
 *
 * @param {number} focalLengthMm
 * @param {number} [sensorHeightMm]
 * @returns {number}
 */
export function focalLengthToVerticalFovRadians(focalLengthMm, sensorHeightMm = 24) {
  if (!(focalLengthMm > 0) || !(sensorHeightMm > 0)) {
    throw new RangeError('focalLengthMm and sensorHeightMm must be positive');
  }
  return 2 * Math.atan(sensorHeightMm / (2 * focalLengthMm));
}

/**
 * Build a Maho-space camera basis from a Maho quaternion: forward is `-Z`, up is `+Y`.
 *
 * @param {number[]} mahoQuaternion
 * @returns {{ forward: number[], up: number[], right: number[] }}
 */
export function cameraBasisFromQuaternion(mahoQuaternion) {
  const forward = quatRotateVector(mahoQuaternion, [0, 0, -1]);
  const up = quatRotateVector(mahoQuaternion, [0, 1, 0]);
  const right = quatRotateVector(mahoQuaternion, [1, 0, 0]);
  return { forward, up, right };
}

/**
 * Normalize a vector, returning `fallback` for a degenerate input.
 *
 * @param {number[]} vector
 * @param {number[]} [fallback]
 * @returns {number[]}
 */
export function normalizeVector(vector, fallback = [0, 1, 0]) {
  const [x, y, z] = assertVector(vector, 'vector');
  const length = Math.hypot(x, y, z);
  if (!(length > EPSILON)) {
    return [...fallback];
  }
  return [x / length, y / length, z / length];
}

/**
 * Cross product.
 *
 * @param {number[]} left
 * @param {number[]} right
 * @returns {number[]}
 */
export function cross(left, right) {
  const [ax, ay, az] = assertVector(left, 'left');
  const [bx, by, bz] = assertVector(right, 'right');
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

/**
 * Dot product.
 *
 * @param {number[]} left
 * @param {number[]} right
 * @returns {number}
 */
export function dot(left, right) {
  const [ax, ay, az] = assertVector(left, 'left');
  const [bx, by, bz] = assertVector(right, 'right');
  return ax * bx + ay * by + az * bz;
}

/**
 * Convert every Maho-space transform field of one Bundle actor into the Maho transform triple.
 *
 * @param {{ location?: number[], rotation?: number[], quaternion?: number[], scale?: number[] }} transform
 * @returns {{ position: number[], rotationEuler: number[], scale: number[], quaternion: number[] }}
 */
export function ueTransformToMaho(transform) {
  if (transform === null || typeof transform !== 'object') {
    throw new TypeError('ueTransformToMaho requires a transform object');
  }
  const location = assertVector(transform.location ?? [0, 0, 0], 'transform.location');
  const scale = assertVector(transform.scale ?? [1, 1, 1], 'transform.scale');
  const quaternion =
    transform.quaternion !== undefined && transform.quaternion !== null
      ? quatToMaho(transform.quaternion)
      : rotatorToQuaternionMaho(transform.rotation ?? [0, 0, 0]);
  return {
    position: positionToMaho(location),
    rotationEuler: quatToEulerXyz(quaternion),
    scale: scaleToMaho(scale),
    quaternion,
  };
}
