/**
 * Maho Studio - asset library viewer: WebGL2 shape preview.
 *
 * WHAT THIS RENDERS, AND WHAT IT DOES NOT
 *   It draws the GEOMETRY of the `.glb` that is actually in the library, with a neutral studio light.
 *   It is a shape preview, not a material preview: the library stores reference textures as
 *   CONSTRAINTS for the look-dev stage, and a restyled project will not look like those references.
 *   Showing the reference albedo here would quietly claim "this is the asset's appearance", which is
 *   exactly the claim the rebuilt library refuses to make - and the reason its stored thumbnails were
 *   removed.
 *
 * ONE CONTEXT, NOT ONE PER TILE
 *   A browser keeps only a small number of live WebGL contexts per page (16 in Chrome) and silently
 *   drops the oldest ones when asked for more. A grid that gave every card its own context therefore
 *   rendered the first screenful and then left the rest blank - which looks exactly like "this asset
 *   has no preview" while the asset is fine. So there is exactly ONE GL context for the whole page:
 *   tiles borrow it, draw, and copy the pixels into their own 2D canvas. Tile count no longer has
 *   anything to do with context count.
 */

const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
uniform mat4 uModelView;
uniform mat4 uProjection;
uniform mat3 uNormalMatrix;
out vec3 vNormal;
out vec3 vViewPosition;
out vec2 vUv;
void main() {
  vec4 viewPosition = uModelView * vec4(aPosition, 1.0);
  vViewPosition = viewPosition.xyz;
  vNormal = uNormalMatrix * aNormal;
  vUv = aUv;
  gl_Position = uProjection * viewPosition;
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec3 vNormal;
in vec3 vViewPosition;
in vec2 vUv;

uniform vec3 uLightDirection;
uniform vec3 uBaseColor;
uniform vec3 uKeyColor;
uniform sampler2D uAlbedo;
uniform sampler2D uNormalMap;
uniform sampler2D uOrmMap;
uniform float uHasAlbedo;
uniform float uHasNormal;
uniform float uHasOrm;
uniform float uMetallicFactor;
uniform float uRoughnessFactor;
uniform float uEmissiveIntensity;

out vec4 outColor;

const float PI = 3.14159265359;

// Trowbridge-Reitz.
float distributionGgx(float nDotH, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float d = nDotH * nDotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 1e-7);
}

// Smith height-correlated visibility term, already divided by the 4*NoL*NoV denominator.
float visibilitySmith(float nDotV, float nDotL, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float lambdaV = nDotL * (nDotV * nDotV * (1.0 - a2) + a2);
  float lambdaL = nDotV * (nDotL * nDotL * (1.0 - a2) + a2);
  return 0.5 / max(lambdaV + lambdaL, 1e-7);
}

vec3 fresnelSchlick(float cosTheta, vec3 f0) {
  return f0 + (1.0 - f0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

// Analytic environment for the specular term. A cubemap would be better, but a viewer that had to
// pack one would have to choose WHICH studio to light with; this keeps the preview honest and cheap.
vec3 environmentBrdf(float nDotV, float roughness, vec3 f0) {
  vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * nDotV)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}

void main() {
  // A missing normal stream is a fact about the asset; the derivative fallback keeps it visible.
  vec3 geometricNormal = normalize(vNormal);
  if (length(vNormal) < 0.0001) {
    geometricNormal = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
  }
  vec3 viewDirection = normalize(-vViewPosition);
  if (dot(geometricNormal, viewDirection) < 0.0) {
    geometricNormal = -geometricNormal;
  }

  // The reference maps are sRGB where they encode colour, linear where they encode data.
  vec3 baseColor = uBaseColor;
  if (uHasAlbedo > 0.5) {
    baseColor = pow(texture(uAlbedo, vUv).rgb, vec3(2.2));
  }
  float metallic = clamp(uMetallicFactor, 0.0, 1.0);
  float roughness = clamp(uRoughnessFactor, 0.04, 1.0);
  if (uHasOrm > 0.5) {
    // glTF packing: occlusion in R, roughness in G, metallic in B.
    vec3 orm = texture(uOrmMap, vUv).rgb;
    roughness = clamp(orm.g * uRoughnessFactor, 0.04, 1.0);
    metallic = clamp(orm.b * uMetallicFactor, 0.0, 1.0);
  }

  vec3 normal = geometricNormal;
  if (uHasNormal > 0.5) {
    // Tangent frame from screen-space derivatives: the library's meshes do not all carry TANGENT, and
    // requiring one would mean refusing to preview the assets that lack it.
    vec3 dp1 = dFdx(vViewPosition);
    vec3 dp2 = dFdy(vViewPosition);
    vec2 duv1 = dFdx(vUv);
    vec2 duv2 = dFdy(vUv);
    vec3 dp2perp = cross(dp2, geometricNormal);
    vec3 dp1perp = cross(geometricNormal, dp1);
    vec3 tangent = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 bitangent = dp2perp * duv1.y + dp1perp * duv2.y;
    float scale = inversesqrt(max(max(dot(tangent, tangent), dot(bitangent, bitangent)), 1e-8));
    vec3 sampled = texture(uNormalMap, vUv).xyz * 2.0 - 1.0;
    normal = normalize(mat3(tangent * scale, bitangent * scale, geometricNormal) * sampled);
  }

  vec3 lightDirection = normalize(uLightDirection);
  vec3 halfVector = normalize(lightDirection + viewDirection);
  float nDotL = max(dot(normal, lightDirection), 0.0);
  float nDotV = max(dot(normal, viewDirection), 1e-4);
  float nDotH = max(dot(normal, halfVector), 0.0);
  float vDotH = max(dot(viewDirection, halfVector), 0.0);

  vec3 f0 = mix(vec3(0.04), baseColor, metallic);
  vec3 fresnel = fresnelSchlick(vDotH, f0);
  vec3 specular = distributionGgx(nDotH, roughness) * visibilitySmith(nDotV, nDotL, roughness) * fresnel;
  vec3 diffuse = (vec3(1.0) - fresnel) * (1.0 - metallic) * baseColor / PI;

  // One key light plus a fixed fill and a hemispherical ambient, so an asset is readable from any
  // angle without inventing a scene it does not have.
  vec3 keyRadiance = uKeyColor * nDotL;
  vec3 fillDirection = normalize(vec3(-0.6, 0.35, 0.5));
  float fill = max(dot(normal, fillDirection), 0.0) * 0.35;
  vec3 ambientSky = vec3(0.30, 0.34, 0.40);
  vec3 ambientGround = vec3(0.12, 0.11, 0.10);
  vec3 irradiance = mix(ambientGround, ambientSky, normal.y * 0.5 + 0.5);

  vec3 color = (diffuse + specular) * keyRadiance
             + diffuse * irradiance
             + specular * fill
             + environmentBrdf(nDotV, roughness, f0) * mix(ambientGround, ambientSky, 0.8) * (1.0 - roughness * 0.8);

  if (uEmissiveIntensity > 0.0) {
    color += baseColor * uEmissiveIntensity;
  }

  // Tone map, then encode.
  color = color / (color + vec3(1.0));
  outColor = vec4(pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}
`;
const COMPONENT_TYPES = Object.freeze({
  5120: { array: Int8Array, size: 1 },
  5121: { array: Uint8Array, size: 1 },
  5122: { array: Int16Array, size: 2 },
  5123: { array: Uint16Array, size: 2 },
  5125: { array: Uint32Array, size: 4 },
  5126: { array: Float32Array, size: 4 },
});

const TYPE_COMPONENTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT4: 16,
});

function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += a[k * 4 + row] * b[column * 4 + k];
      }
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

function fromTrs(translation, rotation, scale) {
  const [x, y, z, w] = rotation;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * scale[0], (xy + wz) * scale[0], (xz - wy) * scale[0], 0,
    (xy - wz) * scale[1], (1 - (xx + zz)) * scale[1], (yz + wx) * scale[1], 0,
    (xz + wy) * scale[2], (yz - wx) * scale[2], (1 - (xx + yy)) * scale[2], 0,
    translation[0], translation[1], translation[2], 1,
  ];
}

/** Read a glTF accessor, honouring interleaving. */
function readAccessor(json, binary, accessorIndex) {
  const accessor = json.accessors?.[accessorIndex];
  if (!accessor) {
    return null;
  }
  const view = json.bufferViews?.[accessor.bufferView];
  if (!view) {
    return null;
  }
  const component = COMPONENT_TYPES[accessor.componentType];
  const components = TYPE_COMPONENTS[accessor.type];
  if (!component || !components) {
    return null;
  }
  const elementSize = component.size * components;
  const stride = view.byteStride ?? elementSize;
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const out = new component.array(accessor.count * components);
  const dataView = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const readers = {
    5120: (offset) => dataView.getInt8(offset),
    5121: (offset) => dataView.getUint8(offset),
    5122: (offset) => dataView.getInt16(offset, true),
    5123: (offset) => dataView.getUint16(offset, true),
    5125: (offset) => dataView.getUint32(offset, true),
    5126: (offset) => dataView.getFloat32(offset, true),
  };
  const read = readers[accessor.componentType];
  for (let index = 0; index < accessor.count; index += 1) {
    const elementOffset = baseOffset + index * stride;
    for (let componentIndex = 0; componentIndex < components; componentIndex += 1) {
      out[index * components + componentIndex] = read(elementOffset + componentIndex * component.size);
    }
  }
  return out;
}

/** Split a GLB container into its JSON document and its binary chunk. */
export function parseGlb(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, true) !== 0x46546c67) {
    throw new Error('not a GLB container');
  }
  let offset = 12;
  let json = null;
  let binary = null;
  while (offset < arrayBuffer.byteLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (chunkType === 0x4e4f534a) {
      const text = new TextDecoder('utf-8').decode(new Uint8Array(arrayBuffer, chunkStart, chunkLength));
      json = JSON.parse(text);
    } else if (chunkType === 0x004e4942) {
      binary = new Uint8Array(arrayBuffer, chunkStart, chunkLength);
    }
    offset = chunkStart + chunkLength;
  }
  if (json === null) {
    throw new Error('the GLB carries no JSON chunk');
  }
  return { json, binary: binary ?? new Uint8Array(0) };
}

function resolveModelMatrix(json) {
  const scene = json.scenes?.[json.scene ?? 0];
  const rootIndex = scene?.nodes?.[0];
  const node = rootIndex === undefined ? null : json.nodes?.[rootIndex];
  if (!node) {
    return identity();
  }
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return node.matrix;
  }
  return fromTrs(node.translation ?? [0, 0, 0], node.rotation ?? [0, 0, 0, 1], node.scale ?? [1, 1, 1]);
}

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compilation failed: ${message}`);
  }
  return shader;
}

/**
 * The page's single WebGL2 renderer.
 *
 * Tiles call `upload` when they become visible, `draw` + `present` to paint, and `release` when they
 * leave. Only one tile is ever drawing at a time, so one context is enough and the browser's context
 * budget is never approached.
 */
export class PreviewRenderer {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true });
    this.program = null;
    this.handles = new Set();
    if (this.gl === null) {
      throw new Error('WebGL2 is unavailable in this browser');
    }
  }

  ensureProgram() {
    if (this.program !== null) {
      return this.program;
    }
    const gl = this.gl;
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = {
      program,
      uModelView: gl.getUniformLocation(program, 'uModelView'),
      uProjection: gl.getUniformLocation(program, 'uProjection'),
      uNormalMatrix: gl.getUniformLocation(program, 'uNormalMatrix'),
      uLightDirection: gl.getUniformLocation(program, 'uLightDirection'),
      uBaseColor: gl.getUniformLocation(program, 'uBaseColor'),
      uAlbedo: gl.getUniformLocation(program, 'uAlbedo'),
      uNormalMap: gl.getUniformLocation(program, 'uNormalMap'),
      uOrmMap: gl.getUniformLocation(program, 'uOrmMap'),
      uHasAlbedo: gl.getUniformLocation(program, 'uHasAlbedo'),
      uHasNormal: gl.getUniformLocation(program, 'uHasNormal'),
      uHasOrm: gl.getUniformLocation(program, 'uHasOrm'),
      uMetallicFactor: gl.getUniformLocation(program, 'uMetallicFactor'),
      uRoughnessFactor: gl.getUniformLocation(program, 'uRoughnessFactor'),
      uEmissiveIntensity: gl.getUniformLocation(program, 'uEmissiveIntensity'),
      uKeyColor: gl.getUniformLocation(program, 'uKeyColor'),
    };
    return this.program;
  }

  /**
   * Upload a parsed GLB into the shared context.
   *
   * @param {{ json: object, binary: Uint8Array }} parsed
   * @returns {object} a handle the caller passes back to `draw` and `release`
   */
  upload(parsed) {
    const gl = this.gl;
    const { json, binary } = parsed;
    const mesh = json.meshes?.[0];
    if (!mesh || mesh.primitives.length === 0) {
      throw new Error('the GLB carries no mesh primitive');
    }

    const primitives = [];
    for (const primitive of mesh.primitives) {
      const positions = readAccessor(json, binary, primitive.attributes.POSITION);
      if (!positions) {
        continue;
      }
      const normals = primitive.attributes.NORMAL === undefined
        ? null
        : readAccessor(json, binary, primitive.attributes.NORMAL);
      const uvs = primitive.attributes.TEXCOORD_0 === undefined
        ? null
        : readAccessor(json, binary, primitive.attributes.TEXCOORD_0);
      const indices = primitive.indices === undefined ? null : readAccessor(json, binary, primitive.indices);

      const positionBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);

      let normalBuffer = null;
      if (normals) {
        normalBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, normalBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
      }

      let uvBuffer = null;
      if (uvs && uvs.length / 2 === positions.length / 3) {
        uvBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
      }

      let indexBuffer = null;
      let indexCount = positions.length / 3;
      let indexType = gl.UNSIGNED_SHORT;
      if (indices) {
        indexBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        indexCount = indices.length;
        indexType = indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
      }

      primitives.push({
        positionBuffer,
        normalBuffer,
        uvBuffer,
        indexBuffer,
        indexCount,
        indexType,
        maps: { albedo: null, normal: null, orm: null },
        metallicFactor: 0,
        roughnessFactor: 1,
        emissiveIntensity: 0,
      });
    }
    if (primitives.length === 0) {
      throw new Error('the GLB carries no POSITION accessor');
    }

    // Bounds are taken from the first primitive's accessor when the producer declared them, and
    // measured otherwise; all primitives of one asset share the same node transform.
    const model = resolveModelMatrix(json);
    const firstAccessor = json.accessors?.[mesh.primitives[0].attributes.POSITION];
    let min = firstAccessor?.min ?? null;
    let max = firstAccessor?.max ?? null;
    if (!Array.isArray(min) || !Array.isArray(max)) {
      min = [Infinity, Infinity, Infinity];
      max = [-Infinity, -Infinity, -Infinity];
      for (const primitive of mesh.primitives) {
        const positions = readAccessor(json, binary, primitive.attributes.POSITION);
        const accessor = json.accessors?.[primitive.attributes.POSITION];
        const localMin = accessor?.min ?? null;
        const localMax = accessor?.max ?? null;
        if (Array.isArray(localMin) && Array.isArray(localMax)) {
          for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(min[axis], localMin[axis]);
            max[axis] = Math.max(max[axis], localMax[axis]);
          }
          continue;
        }
        for (let index = 0; index < positions.length; index += 3) {
          for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(min[axis], positions[index + axis]);
            max[axis] = Math.max(max[axis], positions[index + axis]);
          }
        }
      }
    }

    const transformedMin = [Infinity, Infinity, Infinity];
    const transformedMax = [-Infinity, -Infinity, -Infinity];
    for (let corner = 0; corner < 8; corner += 1) {
      const point = [corner & 1 ? max[0] : min[0], corner & 2 ? max[1] : min[1], corner & 4 ? max[2] : min[2]];
      for (let axis = 0; axis < 3; axis += 1) {
        const value =
          model[axis] * point[0] + model[4 + axis] * point[1] + model[8 + axis] * point[2] + model[12 + axis];
        transformedMin[axis] = Math.min(transformedMin[axis], value);
        transformedMax[axis] = Math.max(transformedMax[axis], value);
      }
    }

    const handle = {
      primitives,
      model,
      min: transformedMin,
      max: transformedMax,
    };
    this.handles.add(handle);
    return handle;
  }

  /**
   * Attach a reference albedo to one primitive.
   *
   * The texture is the one the import brought with it, not a baked final look, and the shader treats it
   * as such: it is lifted from sRGB and lit, so what a tile shows is "the imported look under studio
   * light" rather than a claim about the asset's appearance.
   *
   * @param {object} handle
   * @param {number} primitiveIndex
   * @param {ImageBitmap} bitmap
   */
  attachTextures(handle, primitiveIndex, slot) {
    const gl = this.gl;
    const primitive = handle.primitives[primitiveIndex];
    if (!primitive || primitive.uvBuffer === null) {
      return 0;
    }
    let attached = 0;
    for (const role of ['albedo', 'normal', 'orm']) {
      const bitmap = slot?.maps?.[role];
      if (bitmap === undefined || bitmap === null) {
        continue;
      }
      if (primitive.maps[role] !== null) {
        gl.deleteTexture(primitive.maps[role]);
      }
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      // glTF puts the image origin at the top-left; WebGL samples from the bottom-left.
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      primitive.maps[role] = texture;
      attached += 1;
    }
    // The scalar factors are the passport's, not the shader's defaults: a slot that says "roughness
    // 0.2" must preview at 0.2 even though its ORM map may say something else.
    if (typeof slot?.metallicFactor === 'number') {
      primitive.metallicFactor = slot.metallicFactor;
    }
    if (typeof slot?.roughnessFactor === 'number') {
      primitive.roughnessFactor = slot.roughnessFactor;
    }
    if (typeof slot?.emissiveIntensity === 'number') {
      primitive.emissiveIntensity = slot.emissiveIntensity;
    }
    return attached;
  }
  /** Free every GPU object behind one handle, textures included. */
  release(handle) {
    const gl = this.gl;
    for (const primitive of handle.primitives) {
      for (const buffer of [primitive.positionBuffer, primitive.normalBuffer, primitive.uvBuffer, primitive.indexBuffer]) {
        if (buffer) {
          gl.deleteBuffer(buffer);
        }
      }
      for (const texture of Object.values(primitive.maps ?? {})) {
        if (texture) {
          gl.deleteTexture(texture);
        }
      }
    }
    this.handles.delete(handle);
  }

  /**
   * Draw one handle into the shared canvas at the requested pixel size.
   *
   * @param {object} handle a value from `upload`
   * @param {{ yaw: number, pitch: number, distanceScale: number }} camera
   * @param {number} width device pixels
   * @param {number} height device pixels
   */
  draw(handle, camera, width, height, options = {}) {
    const gl = this.gl;
    const useTextures = options.useReferenceTextures !== false;
    this.canvas.width = Math.max(1, Math.floor(width));
    this.canvas.height = Math.max(1, Math.floor(height));
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.051, 0.059, 0.071, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);

    let squared = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      squared += ((handle.max[axis] - handle.min[axis]) / 2) ** 2;
    }
    const radius = Math.max(Math.sqrt(squared), 0.0001);
    const center = [
      (handle.min[0] + handle.max[0]) / 2,
      (handle.min[1] + handle.max[1]) / 2,
      (handle.min[2] + handle.max[2]) / 2,
    ];
    const distance = (radius / Math.sin(Math.PI / 8)) * camera.distanceScale;
    const cosPitch = Math.cos(camera.pitch);
    const eye = [
      center[0] + distance * cosPitch * Math.sin(camera.yaw),
      center[1] + distance * Math.sin(camera.pitch),
      center[2] + distance * cosPitch * Math.cos(camera.yaw),
    ];
    const modelView = multiply(lookAt(eye, center, [0, 1, 0]), handle.model);
    const projection = perspective(
      Math.PI / 4,
      this.canvas.width / this.canvas.height,
      Math.max(distance - radius * 4, 0.001),
      distance + radius * 8,
    );

    const {
      program,
      uModelView,
      uProjection,
      uNormalMatrix,
      uLightDirection,
      uBaseColor,
      uAlbedo,
      uNormalMap,
      uOrmMap,
      uHasAlbedo,
      uHasNormal,
      uHasOrm,
      uMetallicFactor,
      uRoughnessFactor,
      uEmissiveIntensity,
      uKeyColor,
    } = this.ensureProgram();
    gl.useProgram(program);
    gl.uniformMatrix4fv(uModelView, false, modelView);
    gl.uniformMatrix4fv(uProjection, false, projection);
    gl.uniformMatrix3fv(uNormalMatrix, false, normalMatrix(modelView));
    gl.uniform3f(uLightDirection, 0.42, 0.78, 0.46);
    gl.uniform3f(uBaseColor, 0.72, 0.75, 0.79);
    gl.uniform3f(uKeyColor, 3.1, 3.0, 2.85);
    gl.uniform1i(uAlbedo, 0);
    gl.uniform1i(uNormalMap, 1);
    gl.uniform1i(uOrmMap, 2);

    for (const primitive of handle.primitives) {
      gl.bindBuffer(gl.ARRAY_BUFFER, primitive.positionBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

      if (primitive.normalBuffer) {
        gl.bindBuffer(gl.ARRAY_BUFFER, primitive.normalBuffer);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      } else {
        // Zeros make the shader take its derivative-normal path instead of drawing a flat blob.
        gl.disableVertexAttribArray(1);
        gl.vertexAttrib3f(1, 0, 0, 0);
      }

      if (primitive.uvBuffer) {
        gl.bindBuffer(gl.ARRAY_BUFFER, primitive.uvBuffer);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      } else {
        gl.disableVertexAttribArray(2);
        gl.vertexAttrib2f(2, 0, 0);
      }

      const hasAlbedo = useTextures && primitive.maps.albedo !== null;
      const hasNormal = useTextures && primitive.maps.normal !== null;
      const hasOrm = useTextures && primitive.maps.orm !== null;
      gl.uniform1f(uHasAlbedo, hasAlbedo ? 1 : 0);
      gl.uniform1f(uHasNormal, hasNormal ? 1 : 0);
      gl.uniform1f(uHasOrm, hasOrm ? 1 : 0);
      gl.uniform1f(uMetallicFactor, primitive.metallicFactor);
      gl.uniform1f(uRoughnessFactor, primitive.roughnessFactor);
      gl.uniform1f(uEmissiveIntensity, primitive.emissiveIntensity);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, primitive.maps.albedo);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, primitive.maps.normal);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, primitive.maps.orm);
      gl.activeTexture(gl.TEXTURE0);

      if (primitive.indexBuffer) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, primitive.indexBuffer);
        gl.drawElements(gl.TRIANGLES, primitive.indexCount, primitive.indexType, 0);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, primitive.indexCount);
      }
    }
  }
  /** Copy the last draw into a tile's own 2D canvas, sized to that tile. */
  present(targetCanvas) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(targetCanvas.clientWidth * ratio));
    const height = Math.max(1, Math.floor(targetCanvas.clientHeight * ratio));
    if (targetCanvas.width !== width || targetCanvas.height !== height) {
      targetCanvas.width = width;
      targetCanvas.height = height;
    }
    const context = targetCanvas.getContext('2d');
    if (context === null) {
      return;
    }
    context.clearRect(0, 0, width, height);
    context.drawImage(this.canvas, 0, 0, width, height);
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function subtract(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function lookAt(eye, center, up) {
  const forward = normalize(subtract(center, eye));
  const side = normalize(cross(forward, up));
  const trueUp = cross(side, forward);
  return [
    side[0], trueUp[0], -forward[0], 0,
    side[1], trueUp[1], -forward[1], 0,
    side[2], trueUp[2], -forward[2], 0,
    -dot(side, eye), -dot(trueUp, eye), dot(forward, eye), 1,
  ];
}

function perspective(fovY, aspect, near, far) {
  const f = 1 / Math.tan(fovY / 2);
  const rangeInverse = 1 / (near - far);
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (near + far) * rangeInverse, -1,
    0, 0, 2 * near * far * rangeInverse, 0,
  ];
}

function normalMatrix(modelView) {
  const a00 = modelView[0];
  const a01 = modelView[1];
  const a02 = modelView[2];
  const a10 = modelView[4];
  const a11 = modelView[5];
  const a12 = modelView[6];
  const a20 = modelView[8];
  const a21 = modelView[9];
  const a22 = modelView[10];
  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  const determinant = a00 * b01 + a01 * b11 + a02 * b21;
  if (Math.abs(determinant) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const inverse = 1 / determinant;
  return [
    b01 * inverse, (-a22 * a01 + a02 * a21) * inverse, (a12 * a01 - a02 * a11) * inverse,
    b11 * inverse, (a22 * a00 - a02 * a20) * inverse, (-a12 * a00 + a02 * a10) * inverse,
    b21 * inverse, (-a21 * a00 + a01 * a20) * inverse, (a11 * a00 - a01 * a10) * inverse,
  ];
}

/** Clamp an orbit pitch and a zoom factor; exported so a tile keeps the same limits as the renderer. */
export const CAMERA_LIMITS = Object.freeze({ pitch: 1.35, distance: [0.35, 4] });

export function clampCamera(camera) {
  return {
    yaw: camera.yaw,
    pitch: clamp(camera.pitch, -CAMERA_LIMITS.pitch, CAMERA_LIMITS.pitch),
    distanceScale: clamp(camera.distanceScale, CAMERA_LIMITS.distance[0], CAMERA_LIMITS.distance[1]),
  };
}