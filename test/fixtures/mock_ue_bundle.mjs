/**
 * Deterministic synthetic `UE2Maho Intermediate Bundle v1` generator.
 *
 * The fixture is the offline stand-in for a real `UnrealEditor-Cmd.exe` run: it produces the exact
 * same Bundle layout (manifest, world, materials, UE-space `.glb` meshes, DirectX normal maps, a
 * raw 16-bit heightmap and weightmaps) with plausible open-world content — a harbour quarter with
 * buildings, an instanced rock cluster, a grass scatter, a terrain patch, an ocean and a harbour
 * lake, a physical sky, volumetric clouds, height fog, post-process and three benchmark cameras.
 *
 * The materials deliberately cover all three translation strategies:
 *   `SlotMap`       — `M_Brick` (texture/scalar slot map) and `M_Water` (single-layer water);
 *   `BakedFallback` — `M_Foliage_Complex` (Custom HLSL + unknown material function, UE-baked PBR);
 *   `IrTranspile`   — `M_Rock_Procedural` (a 26-node expression DAG that exercises every supported
 *                     node type, including the guarded Divide and Power).
 *
 * Nothing is random: every number below is a literal, so two runs are byte-identical.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { canonicalJsonFile } from '../../plugins/ue_bundle/vendor/converter/canonical_json.mjs';
import { encodePNG, PNG_FILTER_UP } from '../../plugins/ue_bundle/vendor/converter/png_flip.mjs';
import { packGLB } from '../../plugins/ue_bundle/vendor/converter/glb_converter.mjs';

/**
 * Write one deterministic JSON document.
 *
 * @param {string} outDir
 * @param {string} relativePath
 * @param {object} document
 */
function writeJson(outDir, relativePath, document) {
  const absolute = join(outDir, relativePath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, canonicalJsonFile(document, { indent: 2 }), 'utf8');
}

/**
 * @param {number[]} a
 * @param {number[]} b
 * @param {number[]} c
 * @returns {number[]}
 */
function cross(a, b, c) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
}

/**
 * Accumulate one quad as two triangles whose UE-space winding is COUNTER-CLOCKWISE seen from
 * outside (the right-hand-rule convention the Bundle freezes). The converter must flip it, because
 * the reflection `S` inverts orientation: `det(S) = -1`.
 *
 * @param {object} buffer
 * @param {number[][]} quad four corners, counter-clockwise seen from outside
 * @param {number[]} normal outward unit normal
 * @param {number[][]} uvs four UVs matching the corners
 */
function pushQuad(buffer, quad, normal, uvs) {
  const baseIndex = buffer.positions.length;
  for (const corner of quad) {
    buffer.positions.push([...corner]);
    buffer.normals.push([...normal]);
  }
  for (const uv of uvs) {
    buffer.uvs.push([...uv]);
  }
  const triangles = [
    [0, 1, 2],
    [0, 2, 3],
  ];
  for (const triangle of triangles) {
    const [a, b, c] = triangle.map((index) => quad[index]);
    const geometric = cross(a, b, c);
    const dotProduct = geometric[0] * normal[0] + geometric[1] * normal[1] + geometric[2] * normal[2];
    const mapped = triangle.map((index) => baseIndex + index);
    // Keep the right-hand cross product pointing OUTWARD (counter-clockwise front face).
    buffer.indices.push(dotProduct > 0 ? mapped : [mapped[0], mapped[2], mapped[1]]);
  }
}

function createMeshBuffer() {
  return { positions: [], normals: [], uvs: [], indices: [] };
}

/**
 * Accumulate one triangle with UE-space COUNTER-CLOCKWISE front-face winding (right-hand rule).
 *
 * @param {object} buffer
 * @param {number[][]} triangle three corners, counter-clockwise seen from outside
 * @param {number[]} normal outward unit normal
 * @param {number[][]} uvs three UVs
 */
function pushTriangle(buffer, triangle, normal, uvs) {
  const baseIndex = buffer.positions.length;
  for (const corner of triangle) {
    buffer.positions.push([...corner]);
    buffer.normals.push([...normal]);
  }
  for (const uv of uvs) {
    buffer.uvs.push([...uv]);
  }
  const [a, b, c] = triangle;
  const geometric = cross(a, b, c);
  const dotProduct = geometric[0] * normal[0] + geometric[1] * normal[1] + geometric[2] * normal[2];
  const mapped = [baseIndex, baseIndex + 1, baseIndex + 2];
  buffer.indices.push(dotProduct > 0 ? mapped : [mapped[0], mapped[2], mapped[1]]);
}

/**
 * Axis-aligned UE-space box, centred on the origin, in centimetres.
 *
 * @param {number[]} extent full size `[x, y, z]`
 * @returns {{ positions: number[][], normals: number[][], uvs: number[][], indices: number[][] }}
 */
export function makeBox(extent) {
  const [sx, sy, sz] = extent.map((component) => component / 2);
  const buffer = createMeshBuffer();
  const uv = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  pushQuad(buffer, [[-sx, -sy, sz], [sx, -sy, sz], [sx, sy, sz], [-sx, sy, sz]], [0, 0, 1], uv);
  pushQuad(buffer, [[-sx, sy, -sz], [sx, sy, -sz], [sx, -sy, -sz], [-sx, -sy, -sz]], [0, 0, -1], uv);
  pushQuad(buffer, [[sx, -sy, -sz], [sx, sy, -sz], [sx, sy, sz], [sx, -sy, sz]], [1, 0, 0], uv);
  pushQuad(buffer, [[-sx, sy, -sz], [-sx, -sy, -sz], [-sx, -sy, sz], [-sx, sy, sz]], [-1, 0, 0], uv);
  pushQuad(buffer, [[-sx, sy, -sz], [-sx, sy, sz], [sx, sy, sz], [sx, sy, -sz]], [0, 1, 0], uv);
  pushQuad(buffer, [[-sx, -sy, sz], [-sx, -sy, -sz], [sx, -sy, -sz], [sx, -sy, sz]], [0, -1, 0], uv);
  return buffer;
}

/**
 * Octahedron "rock", UE space, centimetres.
 *
 * @param {number} radius
 * @returns {{ positions: number[][], normals: number[][], uvs: number[][], indices: number[][] }}
 */
export function makeOctahedron(radius) {
  const buffer = createMeshBuffer();
  const top = [0, 0, radius];
  const bottom = [0, 0, -radius];
  const ring = [
    [radius, 0, 0],
    [0, radius, 0],
    [-radius, 0, 0],
    [0, -radius, 0],
  ];
  const uv = [
    [0, 0],
    [1, 0],
    [0.5, 1],
  ];
  for (let index = 0; index < 4; index += 1) {
    const a = ring[index];
    const b = ring[(index + 1) % 4];
    const upperNormal = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, radius / 2];
    const upperLength = Math.hypot(...upperNormal);
    pushTriangle(buffer, [a, b, top], upperNormal.map((component) => component / upperLength), uv);
    const lowerNormal = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, -radius / 2];
    const lowerLength = Math.hypot(...lowerNormal);
    pushTriangle(buffer, [b, a, bottom], lowerNormal.map((component) => component / lowerLength), uv);
  }
  return buffer;
}

/**
 * Two crossed quads (a grass tuft), UE space, centimetres.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{ positions: number[][], normals: number[][], uvs: number[][], indices: number[][] }}
 */
export function makeCrossQuads(width, height) {
  const buffer = createMeshBuffer();
  const half = width / 2;
  const uv = [
    [0, 1],
    [1, 1],
    [1, 0],
    [0, 0],
  ];
  pushQuad(buffer, [[-half, 0, 0], [half, 0, 0], [half, 0, height], [-half, 0, height]], [0, 1, 0], uv);
  pushQuad(buffer, [[0, -half, 0], [0, half, 0], [0, half, height], [0, -half, height]], [1, 0, 0], uv);
  return buffer;
}

/**
 * Encode one UE-space mesh as a `.glb` with one primitive.
 *
 * @param {object} mesh
 * @param {string} name
 * @returns {Buffer}
 */
export function encodeUEAsset(mesh, name) {
  const flatPositions = mesh.positions.flat();
  const flatNormals = mesh.normals.flat();
  const flatUvs = mesh.uvs.flat();
  const flatIndices = mesh.indices.flat();
  const positionBytes = Buffer.allocUnsafe(flatPositions.length * 4);
  flatPositions.forEach((value, index) => positionBytes.writeFloatLE(value, index * 4));
  const normalBytes = Buffer.allocUnsafe(flatNormals.length * 4);
  flatNormals.forEach((value, index) => normalBytes.writeFloatLE(value, index * 4));
  const uvBytes = Buffer.allocUnsafe(flatUvs.length * 4);
  flatUvs.forEach((value, index) => uvBytes.writeFloatLE(value, index * 4));
  const indexBytes = Buffer.allocUnsafe(flatIndices.length * 4);
  flatIndices.forEach((value, index) => indexBytes.writeUInt32LE(value, index * 4));

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const position of mesh.positions) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], position[axis]);
      max[axis] = Math.max(max[axis], position[axis]);
    }
  }
  const binParts = [positionBytes, normalBytes, uvBytes, indexBytes];
  const json = {
    asset: { version: '2.0', generator: 'UE5.6 GLTFExporter (mock)', extras: { unitType: 'Centimeter' } },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name, mesh: 0 }],
    meshes: [
      {
        name,
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            mode: 4,
            material: 0,
          },
        ],
      },
    ],
    materials: [{ name: `${name}_Mat`, doubleSided: false }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: mesh.positions.length, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: mesh.normals.length, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: mesh.uvs.length, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: flatIndices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes.length, target: 34962 },
      { buffer: 0, byteOffset: positionBytes.length, byteLength: normalBytes.length, target: 34962 },
      { buffer: 0, byteOffset: positionBytes.length + normalBytes.length, byteLength: uvBytes.length, target: 34962 },
      {
        buffer: 0,
        byteOffset: positionBytes.length + normalBytes.length + uvBytes.length,
        byteLength: indexBytes.length,
        target: 34963,
      },
    ],
    buffers: [{ byteLength: binParts.reduce((total, part) => total + part.length, 0) }],
  };
  return packGLB(json, Buffer.concat(binParts));
}

/**
 * @param {number} width
 * @param {number} height
 * @param {(x: number, y: number) => number[]} sampler
 * @returns {Buffer}
 */
function encodeImagePNG(width, height, sampler) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const [r, g, b, a] = sampler(x, y);
      data[offset] = r & 0xff;
      data[offset + 1] = g & 0xff;
      data[offset + 2] = b & 0xff;
      data[offset + 3] = a & 0xff;
    }
  }
  return encodePNG({ width, height, channels: 4, data }, { filterType: PNG_FILTER_UP, compressionLevel: 9 });
}

const TEXTURE_SIZE = 8;

function brickAlbedo(x, y) {
  const mortar = y % 4 === 3 ? 1 : 0;
  const tone = mortar === 1 ? 190 : 128 + ((x + y) % 3) * 24;
  return [tone, Math.max(0, tone - 46), Math.max(0, tone - 74), 255];
}

function brickNormal(x, y) {
  // A DirectX-convention normal map: G encodes -Y.
  const slope = y % 4 === 3 ? 96 : 150;
  return [128, slope, 255, 255];
}

function rockNoise(x, y) {
  const value = 96 + ((x * 31 + y * 17) % 96);
  return [value, value, value, 255];
}

function bakedFoliageColor(x, y) {
  const value = (x * 29 + y * 13) % 64;
  return [60 + value, 120 + value, 40 + Math.floor(value / 2), 255];
}

function bakedFoliageNormal(x, y) {
  return [128, 112 + ((x + y) % 32), 240, 255];
}

/**
 * The albedo of a UE decal material (`MI_DecalLine_*`): a yellow safety stripe over transparent
 * black, i.e. an RGBA image whose alpha really carries the stripe.
 */
function decalLineAlbedo(x, y) {
  const onStripe = y % 4 < 2;
  return onStripe ? [236, 196, 42, 255] : [0, 0, 0, 0];
}

function grassWeight(x, y) {
  const value = 160 + ((x * 7 + y * 11) % 96);
  return [value, value, value, 255];
}

function rockWeight(x, y) {
  const value = 64 + ((x * 13 + y * 5) % 128);
  return [value, value, value, 255];
}

/**
 * Build the 33x33 UE-space heightmap (little-endian unsigned 16-bit samples).
 *
 * @returns {{ buffer: Buffer, width: number, height: number }}
 */
export function buildHeightmap() {
  const width = 33;
  const height = 33;
  const buffer = Buffer.alloc(width * height * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = (x - 16) / 16;
      const v = (y - 16) / 16;
      const base = 19_000;
      const ridge = 9_000 * Math.exp(-(u * u + v * v) * 2.2);
      const ripple = 1_400 * Math.sin(u * Math.PI * 2.5) * Math.cos(v * Math.PI * 2.5);
      const value = Math.max(0, Math.min(65_535, Math.round(base + ridge + ripple)));
      buffer.writeUInt16LE(value, (y * width + x) * 2);
    }
  }
  return { buffer, width, height };
}

/**
 * The material documents of the fixture Bundle.
 *
 * @returns {object}
 */
export function buildMaterialsDocument() {
  return {
    version: 1,
    masterMaterials: [
      {
        materialId: 'm_brick',
        materialName: 'M_Brick',
        sourceAssetPath: '/Game/Harbor/Materials/M_Brick',
        materialStrategyType: 'SlotMap',
        domainType: 'MD_Surface',
        blendModeType: 'BLEND_Opaque',
        shadingModelType: 'MSM_DefaultLit',
        twoSided: false,
        castShadow: true,
        usageFlags: ['LocalMesh', 'GpuDrivenCluster', 'SurfaceCache'],
        commercialSafe: true,
        scalarParameters: [
          { name: 'Roughness', value: 0.42, minValue: 0, maxValue: 1, group: 'Surface' },
          { name: 'Metallic', value: 0, minValue: 0, maxValue: 1, group: 'Surface' },
          { name: 'Specular', value: 0.5, minValue: 0, maxValue: 1, group: 'Surface' },
        ],
        vectorParameters: [{ name: 'BaseColorTint', value: [0.85, 0.36, 0.28, 1], group: 'Surface' }],
        textureParameters: [
          {
            name: 'BaseColorTex',
            textureId: 't_brick_albedo',
            samplerType: 'Color',
            srgb: true,
            isNormalMap: false,
            normalConventionType: null,
          },
          {
            name: 'NormalTex',
            textureId: 't_brick_normal',
            samplerType: 'Normal',
            srgb: false,
            isNormalMap: true,
            normalConventionType: 'DirectX',
          },
        ],
        staticSwitchParameters: [{ name: 'UseDetailNormal', value: true }],
        slotMap: {
          BaseColor: { bindingType: 'TextureParameter', parameterName: 'BaseColorTex' },
          Normal: { bindingType: 'TextureParameter', parameterName: 'NormalTex' },
          Roughness: { bindingType: 'ScalarParameter', parameterName: 'Roughness' },
          Metallic: { bindingType: 'ScalarParameter', parameterName: 'Metallic' },
          Specular: { bindingType: 'ScalarParameter', parameterName: 'Specular' },
        },
        // PBR slots + factors, exactly as `ue_material_extractor.py` now emits them.
        baseColorTextureId: 't_brick_albedo',
        normalTextureId: 't_brick_normal',
        ormTextureId: null,
        roughnessTextureId: null,
        metallicTextureId: null,
        ambientOcclusionTextureId: null,
        emissiveTextureId: null,
        baseColorFactor: [0.85, 0.36, 0.28, 1],
        roughnessFactor: 0.42,
        metallicFactor: 0,
        emissiveFactor: null,
        alphaCutoff: null,
        bakedTextures: null,
        expressionGraph: null,
        untranslatableNodeTypeNames: [],
      },
      {
        materialId: 'm_foliage_complex',
        materialName: 'M_Foliage_Complex',
        sourceAssetPath: '/Game/EngineContent/Foliage/M_Foliage_Complex',
        materialStrategyType: 'BakedFallback',
        domainType: 'MD_Surface',
        blendModeType: 'BLEND_Masked',
        shadingModelType: 'MSM_TwoSidedFoliage',
        twoSided: true,
        castShadow: true,
        usageFlags: ['Foliage', 'LocalMesh'],
        commercialSafe: false,
        scalarParameters: [{ name: 'WindStrength', value: 0.35, minValue: 0, maxValue: 1, group: 'Wind' }],
        vectorParameters: [{ name: 'FoliageTint', value: [0.3, 0.55, 0.2, 1], group: 'Appearance' }],
        textureParameters: [
          {
            name: 'BaseColorTex',
            textureId: 't_baked_foliage_color',
            samplerType: 'Color',
            srgb: true,
            isNormalMap: false,
          },
          {
            name: 'NormalTex',
            textureId: 't_baked_foliage_normal',
            samplerType: 'Normal',
            srgb: false,
            isNormalMap: true,
            normalConventionType: 'DirectX',
          },
        ],
        staticSwitchParameters: [],
        slotMap: {
          BaseColor: { bindingType: 'TextureParameter', parameterName: 'BaseColorTex' },
          Normal: { bindingType: 'TextureParameter', parameterName: 'NormalTex' },
        },
        bakedTextures: {
          baseColorTextureId: 't_baked_foliage_color',
          normalTextureId: 't_baked_foliage_normal',
          roughnessTextureId: null,
          metallicTextureId: null,
          emissiveTextureId: null,
          ambientOcclusionTextureId: null,
        },
        expressionGraph: null,
        untranslatableNodeTypeNames: ['Custom', 'MaterialFunctionCall'],
      },
      {
        materialId: 'm_rock_procedural',
        materialName: 'M_Rock_Procedural',
        sourceAssetPath: '/Game/Harbor/Materials/M_Rock_Procedural',
        materialStrategyType: 'IrTranspile',
        domainType: 'MD_Surface',
        blendModeType: 'BLEND_Opaque',
        shadingModelType: 'MSM_DefaultLit',
        twoSided: false,
        castShadow: true,
        usageFlags: ['LocalMesh', 'GpuDrivenCluster', 'Terrain'],
        commercialSafe: true,
        scalarParameters: [
          { name: 'RoughnessBase', value: 0.62, minValue: 0, maxValue: 1, group: 'Surface' },
          { name: 'MossCoverage', value: 0.35, minValue: 0, maxValue: 1, group: 'Surface' },
        ],
        vectorParameters: [{ name: 'RockTint', value: [0.52, 0.5, 0.47, 1], group: 'Appearance' }],
        textureParameters: [
          {
            name: 'RockNoiseTex',
            textureId: 't_rock_noise',
            samplerType: 'Color',
            srgb: false,
            isNormalMap: false,
          },
        ],
        staticSwitchParameters: [],
        slotMap: {},
        baseColorTextureId: null,
        normalTextureId: null,
        // A channel-packed mask feeds roughness + metallic + AO at once; the composite id must survive.
        ormTextureId: 't_rock_noise',
        roughnessTextureId: 't_rock_noise',
        metallicTextureId: 't_rock_noise',
        ambientOcclusionTextureId: 't_rock_noise',
        emissiveTextureId: null,
        baseColorFactor: [0.52, 0.5, 0.47, 1],
        roughnessFactor: 0.62,
        metallicFactor: 0.05,
        emissiveFactor: [0.02, 0.03, 0.01],
        alphaCutoff: null,
        bakedTextures: null,
        untranslatableNodeTypeNames: [],
        expressionGraph: {
          nodes: [
            { nodeId: 'n01', nodeType: 'Constant', constantValue: 0.5 },
            { nodeId: 'n02', nodeType: 'Constant2Vector', constantValue: [3, 3] },
            { nodeId: 'n03', nodeType: 'Constant3Vector', constantValue: [0.52, 0.5, 0.47] },
            { nodeId: 'n04', nodeType: 'Constant4Vector', constantValue: [1, 1, 1, 1] },
            { nodeId: 'n05', nodeType: 'TextureCoordinate', coordinateIndex: 0 },
            { nodeId: 'n06', nodeType: 'Panner', pannerSpeed: [0.02, 0.01] },
            {
              nodeId: 'n07',
              nodeType: 'TextureSample',
              parameterName: 'RockNoiseTex',
              textureId: 't_rock_noise',
              samplerType: 'Color',
              inputs: [{ inputName: 'UVs', sourceNodeId: 'n05' }],
            },
            { nodeId: 'n08', nodeType: 'ScalarParameter', parameterName: 'RoughnessBase' },
            { nodeId: 'n09', nodeType: 'ScalarParameter', parameterName: 'MossCoverage' },
            { nodeId: 'n10', nodeType: 'VectorParameter', parameterName: 'RockTint' },
            { nodeId: 'n11', nodeType: 'Multiply', inputs: [{ inputName: 'A', sourceNodeId: 'n07' }, { inputName: 'B', sourceNodeId: 'n03' }] },
            { nodeId: 'n12', nodeType: 'Add', inputs: [{ inputName: 'A', sourceNodeId: 'n11' }, { inputName: 'B', sourceNodeId: 'n04' }] },
            { nodeId: 'n13', nodeType: 'Subtract', inputs: [{ inputName: 'A', sourceNodeId: 'n12' }, { inputName: 'B', sourceNodeId: 'n04' }] },
            { nodeId: 'n14', nodeType: 'Divide', inputs: [{ inputName: 'A', sourceNodeId: 'n13' }, { inputName: 'B', sourceNodeId: 'n02' }] },
            { nodeId: 'n15', nodeType: 'Power', inputs: [{ inputName: 'A', sourceNodeId: 'n14' }, { inputName: 'B', sourceNodeId: 'n01' }] },
            { nodeId: 'n16', nodeType: 'OneMinus', inputs: [{ inputName: 'A', sourceNodeId: 'n09' }] },
            { nodeId: 'n17', nodeType: 'Clamp', inputs: [{ inputName: 'A', sourceNodeId: 'n16' }, { inputName: 'Min' }, { inputName: 'Max' }] },
            { nodeId: 'n18', nodeType: 'Saturate', inputs: [{ inputName: 'A', sourceNodeId: 'n08' }] },
            { nodeId: 'n19', nodeType: 'Lerp', inputs: [{ inputName: 'A', sourceNodeId: 'n10' }, { inputName: 'B', sourceNodeId: 'n15' }, { inputName: 'Alpha', sourceNodeId: 'n09' }] },
            { nodeId: 'n20', nodeType: 'WorldPosition' },
            { nodeId: 'n21', nodeType: 'VertexColor' },
            { nodeId: 'n22', nodeType: 'DotProduct', inputs: [{ inputName: 'A', sourceNodeId: 'n20' }, { inputName: 'B', sourceNodeId: 'n03' }] },
            { nodeId: 'n23', nodeType: 'Normalize', inputs: [{ inputName: 'A', sourceNodeId: 'n20' }] },
            { nodeId: 'n24', nodeType: 'Fresnel', inputs: [{ inputName: 'Exponent' }, { inputName: 'Normal' }] },
            { nodeId: 'n25', nodeType: 'Time' },
            { nodeId: 'n26', nodeType: 'HeightLerp', inputs: [{ inputName: 'A', sourceNodeId: 'n19' }, { inputName: 'B', sourceNodeId: 'n21' }, { inputName: 'Height', sourceNodeId: 'n22' }] },
          ],
          outputs: {
            baseColor: { nodeId: 'n26', outputName: 'RGB' },
            roughness: { nodeId: 'n18', outputName: 'R' },
            metallic: { nodeId: 'n17', outputName: 'R' },
            emissiveColor: { nodeId: 'n14', outputName: 'RGB' },
            normal: { nodeId: 'n23', outputName: 'XYZ' },
            opacity: { nodeId: 'n24', outputName: 'R' },
          },
        },
      },
      {
        // A deferred DECAL material (`MD_DeferredDecal`): the factory's yellow safety floor lines and
        // warning signs are exactly this class of material, and before the completeness upgrade none of
        // them reached `materials.json` at all.
        materialId: 'm_decal_line',
        materialName: 'M_DecalLine',
        sourceAssetPath: '/Game/Harbor/Materials/Decals/M_DecalLine',
        materialStrategyType: 'SlotMap',
        domainType: 'MD_DeferredDecal',
        blendModeType: 'BLEND_Translucent',
        shadingModelType: 'MSM_DefaultLit',
        twoSided: false,
        castShadow: false,
        usageFlags: ['DeferredDecal', 'LocalMesh'],
        commercialSafe: true,
        scalarParameters: [{ name: 'Opacity', value: 1, minValue: 0, maxValue: 1, group: 'Surface' }],
        vectorParameters: [{ name: 'DecalTint', value: [0.92, 0.77, 0.16, 1], group: 'Appearance' }],
        textureParameters: [
          {
            name: 'BaseColorTex',
            textureId: 't_decal_line_albedo',
            samplerType: 'Color',
            srgb: true,
            isNormalMap: false,
            normalConventionType: null,
          },
        ],
        staticSwitchParameters: [],
        slotMap: {
          BaseColor: { bindingType: 'TextureParameter', parameterName: 'BaseColorTex' },
          Opacity: { bindingType: 'ScalarParameter', parameterName: 'Opacity' },
        },
        baseColorTextureId: 't_decal_line_albedo',
        normalTextureId: null,
        ormTextureId: null,
        roughnessTextureId: null,
        metallicTextureId: null,
        ambientOcclusionTextureId: null,
        emissiveTextureId: null,
        baseColorFactor: [0.92, 0.77, 0.16, 1],
        roughnessFactor: 0.6,
        metallicFactor: 0,
        emissiveFactor: null,
        alphaCutoff: null,
        bakedTextures: null,
        expressionGraph: null,
        untranslatableNodeTypeNames: [],
      },
      {
        materialId: 'm_water',
        materialName: 'M_Water',
        sourceAssetPath: '/Game/Harbor/Materials/M_Water',
        materialStrategyType: 'SlotMap',
        domainType: 'MD_Surface',
        blendModeType: 'BLEND_Translucent',
        shadingModelType: 'MSM_SingleLayerWater',
        twoSided: false,
        castShadow: false,
        usageFlags: ['Water', 'LocalMesh'],
        commercialSafe: true,
        scalarParameters: [
          { name: 'Roughness', value: 0.08, minValue: 0, maxValue: 1, group: 'Surface' },
          { name: 'WaveHeight', value: 0.4, minValue: 0, maxValue: 4, group: 'Waves' },
        ],
        vectorParameters: [{ name: 'WaterColor', value: [0.02, 0.32, 0.48, 1], group: 'Appearance' }],
        textureParameters: [],
        staticSwitchParameters: [],
        slotMap: {
          BaseColor: { bindingType: 'VectorParameter', parameterName: 'WaterColor' },
          Roughness: { bindingType: 'ScalarParameter', parameterName: 'Roughness' },
        },
        baseColorTextureId: null,
        normalTextureId: null,
        ormTextureId: null,
        roughnessTextureId: null,
        metallicTextureId: null,
        ambientOcclusionTextureId: null,
        emissiveTextureId: null,
        baseColorFactor: [0.02, 0.32, 0.48, 1],
        roughnessFactor: 0.08,
        metallicFactor: 0,
        emissiveFactor: null,
        alphaCutoff: null,
        bakedTextures: null,
        expressionGraph: null,
        untranslatableNodeTypeNames: [],
      },
    ],
    materialInstances: [
      {
        materialInstanceId: 'mi_brick_red',
        materialInstanceName: 'MI_Brick_Red',
        sourceAssetPath: '/Game/Harbor/Materials/MI_Brick_Red',
        parentMaterialId: 'm_brick',
        scalarOverrides: [{ name: 'Roughness', value: 0.22 }],
        vectorOverrides: [{ name: 'BaseColorTint', value: [0.92, 0.24, 0.18, 1] }],
        textureOverrides: [],
        staticSwitchOverrides: [{ name: 'UseDetailNormal', value: false }],
        baseColorFactor: [0.92, 0.24, 0.18, 1],
        roughnessFactor: 0.22,
        metallicFactor: null,
        emissiveFactor: null,
        alphaCutoff: null,
        commercialSafe: true,
      },
      {
        materialInstanceId: 'mi_brick_red_weathered',
        materialInstanceName: 'MI_Brick_Red_Weathered',
        sourceAssetPath: '/Game/Harbor/Materials/MI_Brick_Red_Weathered',
        parentMaterialId: 'mi_brick_red',
        scalarOverrides: [{ name: 'Roughness', value: 0.58 }],
        vectorOverrides: [],
        textureOverrides: [{ name: 'NormalTex', textureId: 't_brick_normal' }],
        staticSwitchOverrides: [],
        normalTextureId: null,
        baseColorFactor: null,
        roughnessFactor: 0.58,
        metallicFactor: null,
        emissiveFactor: null,
        alphaCutoff: null,
        commercialSafe: true,
      },
      {
        materialInstanceId: 'mi_decal_line',
        materialInstanceName: 'MI_DecalLine_Yellow',
        sourceAssetPath: '/Game/Harbor/Materials/Decals/MI_DecalLine_Yellow',
        parentMaterialId: 'm_decal_line',
        parentChainIds: ['m_decal_line'],
        scalarOverrides: [{ name: 'Opacity', value: 0.85 }],
        vectorOverrides: [{ name: 'DecalTint', value: [0.95, 0.79, 0.18, 1] }],
        textureOverrides: [],
        staticSwitchOverrides: [],
        baseColorFactor: [0.95, 0.79, 0.18, 0.85],
        roughnessFactor: 0.6,
        metallicFactor: null,
        emissiveFactor: null,
        alphaCutoff: null,
        commercialSafe: true,
      },
      {
        materialInstanceId: 'mi_water_calm',
        materialInstanceName: 'MI_Water_Calm',
        sourceAssetPath: '/Game/Harbor/Materials/MI_Water_Calm',
        parentMaterialId: 'm_water',
        scalarOverrides: [{ name: 'WaveHeight', value: 0.12 }],
        vectorOverrides: [],
        textureOverrides: [],
        staticSwitchOverrides: [],
        commercialSafe: true,
      },
    ],
    textures: [
      {
        textureId: 't_brick_albedo',
        textureName: 'T_Brick_Albedo',
        sourceAssetPath: '/Game/Harbor/Textures/T_Brick_Albedo',
        file: 'textures/t_brick_albedo.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: true,
        isNormalMap: false,
        normalConventionType: null,
        compressionType: 'Default',
        commercialSafe: true,
      },
      {
        textureId: 't_brick_normal',
        textureName: 'T_Brick_Normal',
        sourceAssetPath: '/Game/Harbor/Textures/T_Brick_Normal',
        file: 'textures/t_brick_normal.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: false,
        isNormalMap: true,
        normalConventionType: 'DirectX',
        compressionType: 'Normalmap',
        commercialSafe: true,
      },
      {
        textureId: 't_rock_noise',
        textureName: 'T_Rock_Noise',
        sourceAssetPath: '/Game/Harbor/Textures/T_Rock_Noise',
        file: 'textures/t_rock_noise.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: false,
        isNormalMap: false,
        normalConventionType: null,
        compressionType: 'Masks',
        commercialSafe: true,
      },
      {
        textureId: 't_decal_line_albedo',
        textureName: 'T_DecalLine_Albedo',
        sourceAssetPath: '/Game/Harbor/Textures/T_DecalLine_Albedo',
        file: 'textures/t_decal_line_albedo.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: true,
        isNormalMap: false,
        normalConventionType: null,
        compressionType: 'Default',
        commercialSafe: true,
      },
      {
        textureId: 't_baked_foliage_color',
        textureName: 'T_Baked_FoliageColor',
        sourceAssetPath: '/Game/EngineContent/Foliage/T_Baked_FoliageColor',
        file: 'textures/t_baked_foliage_color.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: true,
        isNormalMap: false,
        normalConventionType: null,
        compressionType: 'Default',
        commercialSafe: false,
      },
      {
        textureId: 't_baked_foliage_normal',
        textureName: 'T_Baked_FoliageNormal',
        sourceAssetPath: '/Game/EngineContent/Foliage/T_Baked_FoliageNormal',
        file: 'textures/t_baked_foliage_normal.png',
        width: TEXTURE_SIZE,
        height: TEXTURE_SIZE,
        srgb: false,
        isNormalMap: true,
        normalConventionType: 'DirectX',
        compressionType: 'Normalmap',
        commercialSafe: false,
      },
    ],
  };
}

/**
 * The world document of the fixture Bundle.
 *
 * @returns {object}
 */
export function buildWorldDocument() {
  const rockInstances = [
    { location: [-320, 860, 40], rotation: [0, 12, 0], scale: [1.4, 1.4, 1.1] },
    { location: [-180, 900, 30], rotation: [0, 48, 0], scale: [1.1, 1.1, 0.9] },
    { location: [-410, 1010, 20], rotation: [0, -30, 0], scale: [1.7, 1.7, 1.3] },
    { location: [-260, 1080, 55], rotation: [0, 87, 0], scale: [0.9, 0.9, 0.8] },
    { location: [-500, 920, 10], rotation: [0, 145, 0], scale: [1.2, 1.2, 1] },
    { location: [-90, 780, 25], rotation: [0, -75, 0], scale: [1.5, 1.5, 1.15] },
  ];
  const grassInstances = [
    { location: [420, -180, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    { location: [455, -150, 0], rotation: [0, 23, 0], scale: [0.9, 0.9, 1.1] },
    { location: [490, -120, 0], rotation: [0, 47, 0], scale: [1.1, 1.1, 0.95] },
    { location: [525, -90, 0], rotation: [0, 71, 0], scale: [1, 1, 1.05] },
    { location: [560, -60, 0], rotation: [0, 95, 0], scale: [0.85, 0.85, 0.9] },
    { location: [595, -30, 0], rotation: [0, 118, 0], scale: [1.2, 1.2, 1.2] },
    { location: [630, 0, 0], rotation: [0, 141, 0], scale: [1, 1, 1] },
    { location: [665, 30, 0], rotation: [0, 164, 0], scale: [0.95, 0.95, 1] },
    { location: [700, 60, 0], rotation: [0, 187, 0], scale: [1.05, 1.05, 1.08] },
  ];
  return {
    version: 1,
    worldName: 'Mainland',
    actors: [
      {
        actorGuid: '7f3a9c12b4e85d0612a3f9c8e7b40516',
        actorName: 'SM_Building_A',
        actorClassType: 'StaticMeshActor',
        region: 'HarborCity',
        dataLayers: ['DL_Base'],
        tags: ['architecture', 'harbor'],
        transform: {
          location: [1200, -400, 0],
          rotation: [0, 15, 0],
          scale: [1, 1, 1],
        },
        meshId: 'sm_building_a',
        materialIds: ['mi_brick_red'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [1200, -400, 450], boxExtent: [200, 150, 450] },
      },
      {
        actorGuid: '2b81e044a1b2c3d4e5f60718293a4b5c',
        actorName: 'SM_Building_B',
        actorClassType: 'StaticMeshActor',
        region: 'HarborCity',
        dataLayers: ['DL_Base', 'DL_NightLights'],
        tags: ['architecture'],
        transform: {
          location: [1500, 200, 0],
          rotation: [0, -22, 0],
          scale: [1.15, 1.15, 1.4],
        },
        meshId: 'sm_building_b',
        materialIds: ['mi_brick_red_weathered'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [1500, 200, 700], boxExtent: [180, 180, 700] },
      },
      {
        actorGuid: '5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f',
        actorName: 'SM_Rock_Landmark',
        actorClassType: 'StaticMeshActor',
        region: 'Meadows',
        dataLayers: ['DL_Base'],
        tags: ['rock', 'landmark'],
        transform: {
          location: [-300, 800, 30],
          rotation: [4, 33, -2],
          scale: [1.8, 1.8, 1.6],
        },
        meshId: 'sm_rock_a',
        materialIds: ['m_rock_procedural'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [-300, 800, 130], boxExtent: [180, 180, 150] },
      },
      {
        actorGuid: '9a8b7c6d5e4f3021120f3e4d5c6b7a89',
        actorName: 'Ocean_Plane',
        actorClassType: 'WaterBodyOcean',
        region: 'HarborCity',
        dataLayers: ['DL_Base'],
        tags: ['water'],
        transform: { location: [0, 2000, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        meshId: 'sm_water_plane',
        materialIds: ['mi_water_calm'],
        mobilityType: 'Static',
        castShadow: false,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        bounds: { origin: [0, 2000, -10], boxExtent: [4000, 3000, 10] },
      },
      {
        // The NON_VISUAL_NAME_SEGMENTS regression: an art static mesh the artists NAMED "Billboard".
        // The old `billboard` name token killed it before it ever reached `world.actors[]`; a real
        // `StaticMeshComponent` with a valid mesh and a valid material must always be exported.
        actorGuid: '61b1c2d3e4f5a6978899aabbccddeeff',
        actorName: 'SM_Billboard_01',
        actorClassType: 'StaticMeshActor',
        region: 'HarborCity',
        dataLayers: ['DL_Base'],
        tags: ['signage', 'advertising'],
        transform: { location: [2400, -300, 350], rotation: [0, -90, 0], scale: [1, 1, 1] },
        meshId: 'sm_billboard_01',
        materialIds: ['m_brick'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [2400, -300, 350], boxExtent: [120, 20, 80] },
      },
      {
        // `SM_Sign*` is the other half of that regression: a warning sign is an ordinary static mesh.
        actorGuid: '72c2d3e4f5a6b7089900aabbccddeeff',
        actorName: 'SM_Sign_Warning',
        actorClassType: 'StaticMeshActor',
        region: 'HarborCity',
        dataLayers: ['DL_Base'],
        tags: ['signage'],
        transform: { location: [2380, -280, 120], rotation: [0, -90, 0], scale: [1, 1, 1] },
        meshId: 'sm_sign_warning',
        materialIds: ['mi_brick_red'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: false,
        scaleDeterminant: 1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [2380, -280, 120], boxExtent: [40, 5, 40] },
      },
      {
        // A MIRRORED placement: `det(scale) < 0`. The negative scale must survive `scaleToMaho` and the
        // record must carry `isMirrored: true` / `scaleDeterminant: -1` as explicit, auditable proof.
        actorGuid: '83d3e4f5a6b7c8090a11aabbccddeeff',
        actorName: 'SM_ControlRoom_Mirrored',
        actorClassType: 'StaticMeshActor',
        region: 'Meadows',
        dataLayers: ['DL_Base'],
        tags: ['architecture', 'mirrored'],
        transform: { location: [1800, 900, 0], rotation: [0, 0, 0], scale: [-1, 1, 1] },
        meshId: 'sm_building_a',
        materialIds: ['mi_brick_red'],
        mobilityType: 'Static',
        castShadow: true,
        componentName: 'StaticMeshComponent0',
        isMirrored: true,
        scaleDeterminant: -1,
        collisionProfileName: 'BlockAll',
        bounds: { origin: [1800, 900, 450], boxExtent: [200, 150, 450] },
      },
    ],
    hismClusters: [
      {
        clusterId: 'cls_harbor_rocks',
        clusterName: 'HarborRocks',
        meshId: 'sm_rock_a',
        materialIds: ['m_rock_procedural'],
        region: 'Meadows',
        dataLayers: ['DL_Base'],
        cullDistance: 24_000,
        castShadow: true,
        scatterSeed: 20_260_417,
        instances: rockInstances,
      },
    ],
    foliageClusters: [
      {
        clusterId: 'cls_meadow_grass',
        clusterName: 'MeadowGrass',
        meshId: 'sm_grass_tuft',
        materialIds: ['m_foliage_complex'],
        region: 'Meadows',
        dataLayers: ['DL_Base', 'DL_NightLights'],
        cullDistance: 18_000,
        castShadow: false,
        scatterSeed: 20_260_501,
        instances: grassInstances,
      },
    ],
    dataLayers: [
      { layerName: 'DL_Base', usageType: 'Runtime', initialStateType: 'Activated', parentLayerName: '', priority: 0 },
      { layerName: 'DL_NightLights', usageType: 'Runtime', initialStateType: 'Unloaded', parentLayerName: 'DL_Base', priority: 100 },
      { layerName: 'DL_EditorOnly', usageType: 'Editor', initialStateType: 'Unloaded', parentLayerName: '', priority: 1000 },
    ],
    lights: [
      {
        lightId: 'light_sun',
        lightName: 'DirectionalLight_Sun',
        lightType: 'Directional',
        componentName: 'DirectionalLightComponent0',
        transform: { location: [0, 0, 6000], rotation: [-42, 35, 0], scale: [1, 1, 1] },
        color: [1, 0.96, 0.88],
        intensity: 3.14159,
        intensityUnit: 'Lux',
        temperatureKelvin: 5800,
        useTemperature: true,
        castShadow: true,
        useInverseSquaredFalloff: true,
        sourceRadius: 0,
        sourceLength: 0,
        lightFalloffExponent: 8,
        indirectLightingIntensity: 1,
        volumetricScatteringIntensity: 0,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
      {
        lightId: 'light_lantern',
        lightName: 'PointLight_Lantern',
        lightType: 'Point',
        componentName: 'PointLightComponent0',
        transform: { location: [1200, -400, 320], rotation: [0, 0, 0], scale: [1, 1, 1] },
        color: [1, 0.78, 0.55],
        intensity: 12_000,
        // F4: the AUTHORED unit, not the component class's nominal one. A point light's authored
        // `Candelas` must not be relabelled `Lumens` on the way out.
        intensityUnit: 'Candelas',
        attenuationRadius: 4500,
        temperatureKelvin: 3200,
        useTemperature: true,
        castShadow: true,
        useInverseSquaredFalloff: true,
        sourceRadius: 12,
        sourceLength: 0,
        lightFalloffExponent: 8,
        indirectLightingIntensity: 0.5,
        volumetricScatteringIntensity: 1.5,
        dataLayers: ['DL_NightLights'],
        region: 'HarborCity',
      },
      {
        lightId: 'light_spot_harbor',
        lightName: 'SpotLight_Harbor',
        lightType: 'Spot',
        componentName: 'SpotLightComponent0',
        transform: { location: [900, 600, 1800], rotation: [-55, 120, 0], scale: [1, 1, 1] },
        color: [0.82, 0.9, 1],
        intensity: 45_000,
        intensityUnit: 'Candelas',
        attenuationRadius: 9000,
        innerConeAngle: 12,
        outerConeAngle: 34,
        castShadow: true,
        useInverseSquaredFalloff: true,
        sourceRadius: 35,
        sourceLength: 0,
        lightFalloffExponent: 8,
        indirectLightingIntensity: 1,
        volumetricScatteringIntensity: 2,
        dataLayers: ['DL_NightLights'],
        region: 'HarborCity',
      },
    ],
    decals: [
      {
        decalId: 'decal_line_harbor_01',
        decalName: 'DecalActor_FloorLine_01',
        actorGuid: '94e4f5a6b7c8d90a1b22aabbccddeeff',
        actorName: 'DecalActor_FloorLine_01',
        actorClassType: 'DecalActor',
        componentName: 'DecalComponent0',
        transform: { location: [1180, -380, 2], rotation: [-90, 0, 0], scale: [1, 1, 1] },
        decalSize: [40, 260, 40],
        materialId: 'mi_decal_line',
        sortOrder: 0,
        fadeScreenSize: 0.02,
        fadeStartDelay: 0,
        fadeInDuration: 0,
        fadeDuration: 1,
        bVisible: true,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
      {
        decalId: 'decal_sign_warning_02',
        decalName: 'DecalActor_WarningSign_02',
        actorGuid: 'a5f5a6b7c8d9e01b2c33aabbccddeeff',
        actorName: 'DecalActor_WarningSign_02',
        actorClassType: 'DecalActor',
        componentName: 'DecalComponent1',
        transform: { location: [2360, -260, 130], rotation: [0, -90, 0], scale: [1, 1, 1] },
        decalSize: [60, 60, 20],
        materialId: 'mi_decal_line',
        sortOrder: 1,
        fadeScreenSize: 0.02,
        fadeStartDelay: 0,
        fadeInDuration: 0,
        fadeDuration: 1,
        bVisible: true,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
    ],
    skeletalMeshes: [
      {
        // The truck cab the plan calls out by name: `SK_Truck_Cockpit` on a `SkeletalMeshComponent`.
        actorGuid: 'b6a6b7c8d9e0f12c3d44aabbccddeeff',
        actorName: 'BP_Truck_4',
        actorClassType: 'SkeletalMeshActor',
        componentName: 'SkeletalMeshComponent0',
        skeletalMeshName: 'SK_Truck_Cockpit',
        skeletalMeshAssetPath: '/Game/Harbor/Vehicles/SK_Truck_Cockpit',
        meshId: 'sk_truck_cockpit',
        transform: { location: [600, -1200, 0], rotation: [0, 90, 0], scale: [1, 1, 1] },
        bounds: { origin: [0, 0, 0], boxExtent: [150, 90, 130] },
        materialIds: ['mi_brick_red'],
        mobilityType: 'Movable',
        castShadow: true,
        bVisible: true,
        isMirrored: false,
        skeletonAssetPath: '/Game/Harbor/Vehicles/SK_Truck_Cockpit_Skeleton',
        boneCount: 42,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
      {
        // A mirrored skeletal placement: the flag has to survive on this path too.
        actorGuid: 'c7b7c8d9e0f1a23c4d55aabbccddeeff',
        actorName: 'BP_Truck_4_Mirrored',
        actorClassType: 'SkeletalMeshActor',
        componentName: 'SkeletalMeshComponent0',
        skeletalMeshName: 'SK_Truck_Cockpit',
        skeletalMeshAssetPath: '/Game/Harbor/Vehicles/SK_Truck_Cockpit',
        meshId: 'sk_truck_cockpit',
        transform: { location: [600, -1500, 0], rotation: [0, 90, 0], scale: [-1, 1, 1] },
        bounds: { origin: [0, 0, 0], boxExtent: [150, 90, 130] },
        materialIds: ['mi_brick_red'],
        mobilityType: 'Movable',
        castShadow: true,
        bVisible: true,
        isMirrored: true,
        skeletonAssetPath: '/Game/Harbor/Vehicles/SK_Truck_Cockpit_Skeleton',
        boneCount: 42,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
    ],
    reflectionCaptures: [
      {
        captureId: 'capture_harbor_interior',
        captureName: 'SphereReflectionCapture_HarborInterior',
        captureType: 'Sphere',
        actorGuid: 'd8c8d9e0f1a2b34c5d66aabbccddeeff',
        actorName: 'SphereReflectionCapture_HarborInterior',
        actorClassType: 'SphereReflectionCapture',
        componentName: 'SphereReflectionCaptureComponent0',
        transform: { location: [1300, -350, 600], rotation: [0, 0, 0], scale: [1, 1, 1] },
        influenceRadius: 3500,
        boxTransitionDistance: 100,
        brightness: 1.25,
        bVisible: true,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
    ],
    emitters: [
      {
        emitterId: 'emitter_smoke_stack',
        emitterName: 'ParticleSystem_SmokeStack',
        actorGuid: 'e9d9e0f1a2b3c45d6e77aabbccddeeff',
        actorName: 'ParticleSystem_SmokeStack',
        actorClassType: 'Emitter',
        componentName: 'ParticleSystemComponent0',
        emitterSystemType: 'Cascade',
        templateAssetPath: '/Game/Harbor/FX/P_SmokeStack',
        templateName: 'P_SmokeStack',
        transform: { location: [1450, 180, 900], rotation: [0, 0, 0], scale: [1, 1, 1] },
        bAutoActivate: true,
        bVisible: true,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
      {
        emitterId: 'emitter_dust_harbor',
        emitterName: 'Niagara_DustHarbor',
        actorGuid: 'f0e0f1a2b3c4d56e7f88aabbccddeeff',
        actorName: 'Niagara_DustHarbor',
        actorClassType: 'NiagaraActor',
        componentName: 'NiagaraComponent0',
        emitterSystemType: 'Niagara',
        templateAssetPath: '/Game/Harbor/FX/NS_DustHarbor',
        templateName: 'NS_DustHarbor',
        transform: { location: [900, 400, 260], rotation: [0, 45, 0], scale: [1, 1, 1] },
        bAutoActivate: true,
        bVisible: true,
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
    ],
    audioSources: [
      {
        audioId: 'audio_machine_hum',
        audioName: 'AmbientSound_MachineHum',
        actorGuid: '01f1a2b3c4d5e67f8099aabbccddeeff',
        actorName: 'AmbientSound_MachineHum',
        actorClassType: 'AmbientSound',
        componentName: 'AudioComponent0',
        soundAssetPath: '/Game/Harbor/Audio/S_MachineHum',
        soundName: 'S_MachineHum',
        transform: { location: [1250, -420, 150], rotation: [0, 0, 0], scale: [1, 1, 1] },
        volumeMultiplier: 0.65,
        pitchMultiplier: 1,
        bAutoActivate: true,
        attenuationRadius: 1800,
        soundClassPath: '/Game/Harbor/Audio/SC_Ambient',
        dataLayers: ['DL_Base'],
        region: 'HarborCity',
      },
    ],
    worldFx: {
      atmosphere: {
        rayleighScatteringScale: 1,
        rayleighScattering: [5.802, 13.558, 33.1],
        mieScatteringScale: 1,
        mieAnisotropy: 0.8,
        groundAlbedo: [0.32, 0.36, 0.3],
        atmosphereHeightKm: 60,
        rayleighDensityLayerHeightKm: 8,
        multiScatteringFactor: 1,
      },
      volumetricCloud: {
        layerBottomAltitudeKm: 4,
        layerHeightKm: 10,
        tracingStartMaxDistanceKm: 350,
        planetRadiusKm: 6360,
        densityMultiplier: 1.1,
        extinctionScale: 1,
        albedo: [1, 1, 1],
      },
      heightFog: {
        fogDensity: 0.02,
        fogHeightFalloff: 0.2,
        fogInscatteringColor: [0.68, 0.76, 0.86],
        startDistance: 2000,
        fogMaxOpacity: 1,
        volumetricFog: true,
      },
      skyLight: {
        sourceType: 'SLS_CapturedScene',
        cubemapAssetPath: '',
        intensityScale: 1,
        intensity: 1,
        color: [1, 1, 1],
        lowerHemisphereColor: [0.1, 0.12, 0.16],
        bLowerHemisphereIsSolidColor: false,
        bRealTimeCapture: true,
        realTimeCapture: true,
        skyDistanceThreshold: 150_000,
        indirectLightingIntensity: 1.25,
        volumetricScatteringIntensity: 1,
      },
      postProcess: {
        // A complete `FPostProcessSettings` surface — the factory really authors every one of these,
        // and the converter must carry all of them into `.mworldfx.json` and the scene manifest.
        filmSlope: 0.84,
        filmToe: 0.55,
        filmShoulder: 0.26,
        filmBlackClip: 0,
        filmWhiteClip: 1,
        whiteTemp: 6500,
        whiteTint: 0,
        vignetteIntensity: 0.59,
        ambientOcclusionIntensity: 1,
        ambientOcclusionRadius: 100,
        ambientOcclusionPower: 1,
        ambientOcclusionBias: 0,
        colorSaturation: [1.02, 1, 0.98, 1],
        colorContrast: [1.03, 1.03, 1.03, 1],
        colorGamma: [1, 1, 1, 1],
        colorGain: [1, 1, 1, 1],
        colorOffset: [0, 0, 0, 0],
        exposureCompensation: 0.25,
        bloomIntensity: 0.65,
        bloomThreshold: 1.05,
        autoExposureMinBrightness: 1,
        autoExposureMaxBrightness: 1,
        autoExposure: true,
        autoExposureMethodType: 'AEM_Histogram',
        ambientOcclusion: true,
        filmGrainIntensity: 0.02,
        motionBlurAmount: 0.35,
        overrides: [
          'ambientOcclusionIntensity',
          'ambientOcclusionRadius',
          'autoExposureMaxBrightness',
          'autoExposureMinBrightness',
          'bloomIntensity',
          'bloomThreshold',
          'colorContrast',
          'colorSaturation',
          'exposureCompensation',
          'filmBlackClip',
          'filmShoulder',
          'filmSlope',
          'filmToe',
          'filmWhiteClip',
          'vignetteIntensity',
          'whiteTemp',
          'whiteTint',
        ],
      },
    },
    landscape: {
      landscapeName: 'Landscape_Mainland',
      sourceAssetPath: '/Game/Harbor/Landscape/Landscape_Mainland',
      location: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [100, 100, 100],
      componentCountX: 2,
      componentCountY: 2,
      sectionSize: 63,
      heightmapFile: 'landscape/heightmap_u16.bin',
      heightmapResolution: { width: 33, height: 33 },
      heightScale: 15_000,
      heightOffset: 19_000,
      collisionType: 'ComplexOnly',
      castShadow: true,
      materialId: 'm_rock_procedural',
      weightmaps: [
        { layerName: 'Grass', textureId: 't_weight_grass', file: 'landscape/weightmap_grass.png' },
        { layerName: 'Rock', textureId: 't_weight_rock', file: 'landscape/weightmap_rock.png' },
      ],
    },
    waterBodies: [
      {
        waterBodyId: 'water_ocean_harbor',
        waterBodyType: 'Ocean',
        transform: { location: [0, 2000, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        boxExtent: [400_000, 300_000, 10],
        wavesHeight: 60,
        waveSpeed: 1.4,
        waterColor: [0.02, 0.3, 0.45],
        extinctionScale: 1.2,
        generateCollision: true,
      },
      {
        waterBodyId: 'water_lake_harbor',
        waterBodyType: 'Lake',
        transform: { location: [-1500, 600, 40], rotation: [0, 20, 0], scale: [1, 1, 1] },
        boxExtent: [30_000, 22_000, 8],
        wavesHeight: 12,
        waveSpeed: 0.8,
        waterColor: [0.05, 0.28, 0.36],
        extinctionScale: 0.9,
        generateCollision: true,
      },
    ],
    bookmarkCameras: [
      {
        cameraId: 'cam_harbor_view',
        cameraName: 'CameraActor_HarborView',
        cameraSourceType: 'CameraActor',
        transform: { location: [1600, -1500, 900], rotation: [-12, 145, 0], scale: [1, 1, 1] },
        fieldOfViewDegrees: 90,
        aspectRatio: 1.7777777777777777,
        nearClipPlane: 10,
        farClipPlane: 100_000,
        region: 'HarborCity',
      },
      {
        cameraId: 'cam_lighthouse_cine',
        cameraName: 'CineCameraActor_Lighthouse',
        cameraSourceType: 'CineCameraActor',
        transform: { location: [-320, 780, 620], rotation: [-18, -55, 0], scale: [1, 1, 1] },
        focalLengthMm: 35,
        sensorHeightMm: 24,
        aperture: 2.8,
        focusDistance: 4200,
        fieldOfViewDegrees: 61.9,
        aspectRatio: 1.7777777777777777,
        nearClipPlane: 10,
        farClipPlane: 150_000,
        region: 'Meadows',
      },
      {
        cameraId: 'cam_overview_bookmark',
        cameraName: 'EditorBookmark_Overview',
        cameraSourceType: 'EditorBookmark',
        transform: { location: [0, -4000, 2400], rotation: [-28, 118, 0], scale: [1, 1, 1] },
        fieldOfViewDegrees: 75,
        aspectRatio: 1.7777777777777777,
        nearClipPlane: 20,
        farClipPlane: 200_000,
        region: 'HarborCity',
      },
    ],
    worldPartition: {
      enabled: true,
      cellSize: 25_600,
      loadingRange: 51_200,
      regions: [
        { regionName: 'HarborCity', bounds: { min: [800, -1800, 0], max: [2200, 1000, 2400] } },
        { regionName: 'Meadows', bounds: { min: [-2200, -900, 0], max: [900, 1800, 1800] } },
      ],
    },
    playerStarts: [
      {
        playerStartId: 'ps_harbor_dock',
        playerStartName: 'PlayerStart_HarborDock',
        playerStartClassType: 'PlayerStart',
        transform: { location: [1250, -420, 90], rotation: [0, 20, 0], scale: [1, 1, 1] },
        region: 'HarborCity',
      },
      {
        playerStartId: 'ps_meadow_path',
        playerStartName: 'CustomPlayerStart_MeadowPath',
        playerStartClassType: 'CustomPlayerStart',
        transform: { location: [-350, 850, 60], rotation: [0, 200, 0], scale: [1, 1, 1] },
        region: 'Meadows',
      },
    ],
  };
}

/**
 * Generate a complete mock Bundle on disk.
 *
 * @param {{ outDir: string, licensePoolType?: string }} request
 * @returns {{ bundleDir: string, summary: object }}
 */
export function generateMockBundle(request) {
  const outDir = request.outDir;
  if (typeof outDir !== 'string' || outDir.length === 0) {
    throw new TypeError('generateMockBundle requires an outDir');
  }
  const bundleDir = join(outDir, 'ue_bundle');
  mkdirSync(join(bundleDir, 'meshes'), { recursive: true });
  mkdirSync(join(bundleDir, 'textures'), { recursive: true });
  mkdirSync(join(bundleDir, 'landscape'), { recursive: true });

  // ── Meshes ────────────────────────────────────────────────────────────────────────────────
  const buildingA = makeBox([400, 300, 900]);
  const buildingB = makeBox([360, 360, 1400]);
  const rock = makeOctahedron(120);
  const grass = makeCrossQuads(60, 90);
  const waterPlane = makeBox([8000, 6000, 20]);

  const meshes = [
    {
      meshId: 'sm_building_a',
      meshName: 'SM_Building_A',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Building_A',
      geometry: buildingA,
      materialIds: ['mi_brick_red'],
      bounds: { origin: [0, 0, 0], boxExtent: [200, 150, 450] },
      collision: {
        collisionType: 'SimpleAndComplex',
        hasComplexCollision: true,
        convexElementCount: 0,
        simpleCollisionBoxCount: 1,
        boxExtent: [200, 150, 450],
      },
      commercialSafe: true,
    },
    {
      meshId: 'sm_building_b',
      meshName: 'SM_Building_B',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Building_B',
      geometry: buildingB,
      materialIds: ['mi_brick_red_weathered'],
      bounds: { origin: [0, 0, 0], boxExtent: [180, 180, 700] },
      collision: {
        collisionType: 'SimpleAndComplex',
        hasComplexCollision: true,
        convexElementCount: 0,
        simpleCollisionBoxCount: 1,
        boxExtent: [180, 180, 700],
      },
      commercialSafe: true,
    },
    {
      meshId: 'sm_rock_a',
      meshName: 'SM_Rock_A',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Rock_A',
      geometry: rock,
      materialIds: ['m_rock_procedural'],
      bounds: { origin: [0, 0, 0], boxExtent: [120, 120, 120] },
      collision: {
        collisionType: 'UseComplexAsSimple',
        hasComplexCollision: true,
        convexElementCount: 0,
        simpleCollisionBoxCount: 0,
        boxExtent: [120, 120, 120],
      },
      commercialSafe: true,
    },
    {
      meshId: 'sm_grass_tuft',
      meshName: 'SM_Grass_Tuft',
      sourceAssetPath: '/Game/EngineContent/Foliage/SM_Grass_Tuft',
      geometry: grass,
      materialIds: ['m_foliage_complex'],
      bounds: { origin: [0, 0, 45], boxExtent: [30, 30, 45] },
      collision: {
        collisionType: 'NoCollision',
        hasComplexCollision: false,
        convexElementCount: 0,
        simpleCollisionBoxCount: 0,
        boxExtent: [30, 30, 45],
      },
      commercialSafe: false,
    },
    {
      meshId: 'sm_water_plane',
      meshName: 'SM_Water_Plane',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Water_Plane',
      geometry: waterPlane,
      materialIds: ['mi_water_calm'],
      bounds: { origin: [0, 0, 0], boxExtent: [4000, 3000, 10] },
      collision: {
        collisionType: 'NoCollision',
        hasComplexCollision: false,
        convexElementCount: 0,
        simpleCollisionBoxCount: 0,
        boxExtent: [4000, 3000, 10],
      },
      commercialSafe: true,
    },
    {
      // Art named "Billboard": the mesh must be exported like any other static mesh.
      meshId: 'sm_billboard_01',
      meshName: 'SM_Billboard_01',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Billboard_01',
      geometry: makeBox([120, 20, 80]),
      materialIds: ['m_brick'],
      bounds: { origin: [0, 0, 0], boxExtent: [120, 20, 80] },
      collision: {
        collisionType: 'SimpleAndComplex',
        hasComplexCollision: true,
        convexElementCount: 0,
        simpleCollisionBoxCount: 1,
        boxExtent: [120, 20, 80],
      },
      commercialSafe: true,
    },
    {
      meshId: 'sm_sign_warning',
      meshName: 'SM_Sign_Warning',
      sourceAssetPath: '/Game/Harbor/Meshes/SM_Sign_Warning',
      geometry: makeBox([40, 5, 40]),
      materialIds: ['mi_brick_red'],
      bounds: { origin: [0, 0, 0], boxExtent: [40, 5, 40] },
      collision: {
        collisionType: 'SimpleAndComplex',
        hasComplexCollision: true,
        convexElementCount: 0,
        simpleCollisionBoxCount: 1,
        boxExtent: [40, 5, 40],
      },
      commercialSafe: true,
    },
    {
      // A SKELETAL mesh, exported through the same `GLTFExporter` path and tagged `meshType`.
      meshId: 'sk_truck_cockpit',
      meshName: 'SK_Truck_Cockpit',
      meshType: 'SkeletalMesh',
      sourceAssetPath: '/Game/Harbor/Vehicles/SK_Truck_Cockpit',
      geometry: makeBox([300, 180, 260]),
      materialIds: ['mi_brick_red'],
      bounds: { origin: [0, 0, 0], boxExtent: [150, 90, 130] },
      collision: {
        collisionType: 'NoCollision',
        hasComplexCollision: false,
        convexElementCount: 0,
        simpleCollisionBoxCount: 0,
        boxExtent: [150, 90, 130],
      },
      commercialSafe: true,
    },
  ];

  const meshIndex = { version: 1, meshes: [] };
  for (const mesh of meshes) {
    const relativePath = `meshes/${mesh.meshId}.glb`;
    writeFileSync(join(bundleDir, relativePath), encodeUEAsset(mesh.geometry, mesh.meshName));
    meshIndex.meshes.push({
      meshId: mesh.meshId,
      meshName: mesh.meshName,
      meshType: mesh.meshType === 'SkeletalMesh' ? 'SkeletalMesh' : 'StaticMesh',
      file: relativePath,
      sourceAssetPath: mesh.sourceAssetPath,
      axisConventionType: 'UE_ZUp_LeftHanded',
      unitType: 'Centimeter',
      vertexCount: mesh.geometry.positions.length,
      triangleCount: mesh.geometry.indices.length,
      lodCount: 1,
      bounds: mesh.bounds,
      collision: mesh.collision,
      materialSlots: mesh.materialIds.map((materialId, slotIndex) => ({
        slotIndex,
        materialId,
        slotName: slotIndex === 0 ? 'Surface' : `Slot_${slotIndex}`,
      })),
      commercialSafe: mesh.commercialSafe,
    });
  }
  writeJson(bundleDir, 'meshes/index.json', meshIndex);

  // ── Textures ─────────────────────────────────────────────────────────────────────────────
  const textures = [
    ['t_brick_albedo.png', brickAlbedo],
    ['t_brick_normal.png', brickNormal],
    ['t_rock_noise.png', rockNoise],
    ['t_baked_foliage_color.png', bakedFoliageColor],
    ['t_baked_foliage_normal.png', bakedFoliageNormal],
    ['t_decal_line_albedo.png', decalLineAlbedo],
  ];
  for (const [fileName, sampler] of textures) {
    writeFileSync(
      join(bundleDir, 'textures', fileName),
      encodeImagePNG(TEXTURE_SIZE, TEXTURE_SIZE, sampler),
    );
  }

  // ── Landscape ────────────────────────────────────────────────────────────────────────────
  const heightmap = buildHeightmap();
  writeFileSync(join(bundleDir, 'landscape', 'heightmap_u16.bin'), heightmap.buffer);
  writeFileSync(
    join(bundleDir, 'landscape', 'weightmap_grass.png'),
    encodeImagePNG(TEXTURE_SIZE, TEXTURE_SIZE, grassWeight),
  );
  writeFileSync(
    join(bundleDir, 'landscape', 'weightmap_rock.png'),
    encodeImagePNG(TEXTURE_SIZE, TEXTURE_SIZE, rockWeight),
  );

  // ── Documents ───────────────────────────────────────────────────────────────────────────
  const manifest = {
    version: 1,
    sourceEngine: 'UE5.6',
    projectName: 'HarborBenchmark',
    mapName: 'Mainland',
    licensePoolType: request.licensePoolType ?? 'LocalBenchmarkOnly',
    unitType: 'Centimeter',
    coordSystemType: 'UE_LeftHanded_ZUp',
    exporterVersion: '1.0.0',
    counts: {
      actorCount: 4,
      meshCount: meshes.length,
      textureCount: 5,
      masterMaterialCount: 4,
      materialInstanceCount: 3,
      cameraCount: 3,
      lightCount: 3,
    },
  };
  writeJson(bundleDir, 'bundle_manifest.json', manifest);
  writeJson(bundleDir, 'world.json', buildWorldDocument());
  writeJson(bundleDir, 'materials.json', buildMaterialsDocument());
  writeJson(bundleDir, 'export_completeness_report.json', buildCompletenessReport());

  return {
    bundleDir,
    summary: {
      meshCount: meshes.length,
      textureCount: textures.length + 2,
      heightmapSamples: heightmap.width * heightmap.height,
      licensePoolType: manifest.licensePoolType,
    },
  };
}

/**
 * The exporter's own reconciliation file for the mock level.
 *
 * The counts must agree EXACTLY with `buildWorldDocument()`, because that is the whole point of the
 * file: it is the denominator every downstream audit measures the Bundle against. A class the fixture
 * never authors counts 0 / 0, which is a complete (if empty) export.
 *
 * @returns {object}
 */
export function buildCompletenessReport() {
  const makeClass = (ueTotalCount, exportedCount, refusedCount = 0, nonAssetCount = 0) => {
    const unexportedCount = Math.max(0, ueTotalCount - exportedCount - refusedCount);
    return {
      ueTotalCount,
      exportedCount,
      refusedAsCollisionOrHiddenCount: refusedCount,
      unexportedCount,
      nonAssetComponentCount: nonAssetCount,
      coverageRatio:
        ueTotalCount > 0 ? Number(((exportedCount + refusedCount) / ueTotalCount).toFixed(6)) : 1,
      exportedRatio: ueTotalCount > 0 ? Number((exportedCount / ueTotalCount).toFixed(6)) : 1,
      unexportedBreakdown:
        unexportedCount === 0
          ? []
          : [{ reason: 'NotExported', count: unexportedCount }],
    };
  };
  const classes = {
    StaticMeshComponent: makeClass(7, 7),
    InstancedStaticMeshComponent: makeClass(1, 1),
    SkeletalMeshComponent: makeClass(2, 2),
    DecalComponent: makeClass(2, 2),
    LightComponent: makeClass(3, 3),
    SkyLightComponent: makeClass(1, 1),
    ReflectionCaptureComponent: makeClass(1, 1),
    ParticleSystemComponent: makeClass(1, 1),
    NiagaraComponent: makeClass(1, 1),
    AudioComponent: makeClass(1, 1),
    // Three bookmark viewpoints are exported, but only ONE of them is a `UCameraComponent`: the other
    // two are an editor bookmark and a PlayerStart eye camera the exporter synthesises.
    CameraComponent: makeClass(1, 1),
    SkyAtmosphereComponent: makeClass(1, 1),
    VolumetricCloudComponent: makeClass(1, 1),
    ExponentialHeightFogComponent: makeClass(1, 1),
    PostProcessVolume: makeClass(1, 1),
    Landscape: makeClass(1, 1),
    WaterBody: makeClass(2, 2),
    PlayerStart: makeClass(2, 2),
    Foliage: makeClass(1, 1),
  };
  const totals = {
    ueTotalCount: Object.values(classes).reduce((total, entry) => total + entry.ueTotalCount, 0),
    exportedCount: Object.values(classes).reduce((total, entry) => total + entry.exportedCount, 0),
    refusedAsCollisionOrHiddenCount: Object.values(classes).reduce(
      (total, entry) => total + entry.refusedAsCollisionOrHiddenCount,
      0,
    ),
    unexportedCount: 0,
    nonAssetComponentCount: 0,
  };
  totals.coverageRatio = 1;
  totals.exportedRatio = 1;
  return {
    $type: 'FExportCompletenessReport',
    $version: 1,
    exporterVersion: '1.0.0',
    mapName: 'Mainland',
    levelActorCount: 7,
    classes,
    totals,
  };
}
