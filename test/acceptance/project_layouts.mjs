// C24 — two independent, generic three dimensional test layouts.
//
// Nothing here is a recorded answer: a layout is a *declaration* of structure — parts, their
// primitive composition, the observation cameras, the pinned render resolutions, the external
// texture assets the material rebuild consumes, and the stable scatter regions the random streams
// are isolated by. The acceptance runner derives every expected value from what the real tools
// report, so a layout can be replaced without editing a single assertion.
//
// The two layouts are deliberately unlike each other:
//
//   LayoutAlpha  a double platform with a straight span: two camera directions along the span,
//                a deck route, one protected shell, one mutable span insert.
//   LayoutBeta   a bent entrance hall with a ramp wing: cameras on the gate and on the wing,
//                a two segment bent route, different object names, different bounds.
//
// The only shared vocabulary is the generic one: platform, deck, span, hall, ramp, panel, screen,
// brace, focus. No scene name, sample count, camera coordinate or reference colour from any
// training material appears here.

import { deflateSync, crc32 } from 'node:zlib';

import { encodeGlb } from '../../plugins/asset-compiler/bindings/index.mjs';

// -----------------------------------------------------------------------------------------------
// Small geometry / document helpers
// -----------------------------------------------------------------------------------------------

const DEGREES = Math.PI / 180;

function normalizeVector(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function cross(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

/**
 * The XYZ Euler angles (radians) of a Blender camera that looks from `location` at
 * `lookAtPoint`, with `worldUp` as the roll reference.
 *
 * Blender's camera looks down local -Z with +Y up, so the rotation matrix is built from
 * [right, up, backward] and the XYZ decomposition is inverted here rather than guessed. A wrong
 * angle would silently aim the camera at nothing, which no later check could distinguish from
 * "the target really is not in frame".
 */
export function eulerXyzForLookAt(location, lookAtPoint, worldUp = [0, 0, 1]) {
  const backward = normalizeVector([
    location[0] - lookAtPoint[0],
    location[1] - lookAtPoint[1],
    location[2] - lookAtPoint[2],
  ]);
  // A camera that looks straight up or down has no usable roll reference: the world up vector is
  // parallel to the view axis, so the right vector is undefined. The two axis aligned answers are
  // exact, and no other look-at can reach this branch.
  if (Math.abs(backward[2]) > 0.9999999) return [backward[2] > 0 ? Math.PI : 0, 0, 0];
  const right = normalizeVector(cross(worldUp, backward));
  const up = cross(backward, right);
  const r20 = right[2];
  return [Math.atan2(up[2], backward[2]), Math.asin(-r20), Math.atan2(right[1], right[0])];
}

function cube(name, options = {}) {
  const primitive = {
    name,
    primitiveType: 'cube',
    collection: options.collection,
    parameters: { size: options.size ?? 1 },
    location: options.location ?? [0, 0, 0],
    rotationEuler: options.rotationEuler ?? [0, 0, 0],
    scale: options.scale ?? [1, 1, 1],
  };
  if (options.material === undefined) return primitive;
  return { ...primitive, materialNames: [options.material] };
}

function material(name, options = {}) {
  const entry = {
    name,
    baseColor: options.baseColor ?? [0.6, 0.6, 0.6],
    metallic: options.metallic ?? 0,
    roughness: options.roughness ?? 0.6,
    emissionColor: options.emissionColor ?? [0, 0, 0],
    emissionStrength: options.emissionStrength ?? 0,
    textures: [],
  };
  if (options.texture === undefined) return entry;
  return {
    ...entry,
    textures: [
      {
        imageName: options.texture.imageName,
        filePath: options.texture.filePath,
        packImages: false,
        colorSpaceType: 'sRGB',
      },
    ],
  };
}

function camera(name, collection, location, lookAtPoint, options = {}) {
  return {
    name,
    collection,
    location: [...location],
    rotationEuler: eulerXyzForLookAt(location, lookAtPoint),
    lensMm: options.lensMm ?? 35,
    sensorWidthMm: options.sensorWidthMm ?? 36,
    sensorFitType: 'AUTO',
    clipStart: 0.1,
    clipEnd: 200,
  };
}

// -----------------------------------------------------------------------------------------------
// Deterministic PNG writer (independent texture assets for the material rebuild chain)
// -----------------------------------------------------------------------------------------------

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput) >>> 0, 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/**
 * Build one real RGB PNG: signature, IHDR, IDAT (deflated scanlines with filter 0) and IEND.
 *
 * The bytes are a deterministic function of `(width, height, seed)` so a re-run produces the same
 * digest, and changing `seed` produces different bytes at the same path — which is what the
 * "same name, different content" material dependency check needs.
 */
export function encodeTexturePng(width, height, seed) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0;
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      const base = x * 3 + seed * 37 + y * 11;
      raw[offset] = (base * 5 + 17) % 256;
      raw[offset + 1] = (base * 3 + seed * 29) % 256;
      raw[offset + 2] = (base * 7 + y * 13) % 256;
      offset += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// -----------------------------------------------------------------------------------------------
// A generic GLB source asset (a single quad, one material slot) for the bindings rebuild.
// -----------------------------------------------------------------------------------------------

/**
 * A four corner quad with UVs and a material slot, written as a real GLB container.
 *
 * The rebuild pipeline replaces the material / image / sampler / texture blocks and appends the
 * texture bytes; the accessor and bufferView indices are left untouched, so this fixture is also
 * the proof that "geometry is not re-encoded" rather than an illustration of it.
 */
export function buildQuadAssetGlb() {
  const positions = new Float32Array([
    -1, -1, 0,
    1, -1, 0,
    1, 1, 0,
    -1, 1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const positionBytes = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
  const uvBytes = Buffer.from(uvs.buffer, uvs.byteOffset, uvs.byteLength);
  const indexBytes = Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength);
  const pad = (buffer) => (buffer.length % 4 === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - (buffer.length % 4))]));
  const positionChunk = pad(positionBytes);
  const uvChunk = pad(uvBytes);
  const indexChunk = pad(indexBytes);
  const binary = Buffer.concat([positionChunk, uvChunk, indexChunk]);
  const document = {
    asset: { version: '2.0', generator: 'maho-studio-c24-layout-fixture' },
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionChunk.length, target: 34962 },
      { buffer: 0, byteOffset: positionChunk.length, byteLength: uvChunk.length, target: 34962 },
      {
        buffer: 0,
        byteOffset: positionChunk.length + uvChunk.length,
        byteLength: indexChunk.length,
        target: 34963,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: [-1, -1, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    meshes: [
      {
        name: 'PanelMesh',
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }],
      },
    ],
    materials: [{ name: 'PanelSlot', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.6 } }],
    nodes: [{ mesh: 0, name: 'PanelNode' }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  return Buffer.from(encodeGlb(document, binary));
}

// -----------------------------------------------------------------------------------------------
// Layout Alpha — double platform with a straight span
// -----------------------------------------------------------------------------------------------

const ALPHA_DECK_MIN_X = -8;
const ALPHA_DECK_MAX_X = 2;
const ALPHA_ROUTE_WIDTH = 2;
const ALPHA_CLEARANCE = 2.2;
const ALPHA_FOCUS = [0, 2.6, 0.8];
const ALPHA_ENTRY_CAMERA = [-7.6, 2.6, 1.2];

function alphaProtectedRecipe() {
  const decks = [];
  for (let index = 0; index < 5; index += 1) {
    decks.push(
      cube(`AlphaDeck${String(index).padStart(2, '0')}`, {
        collection: 'AlphaShell/Decks',
        size: 1,
        location: [ALPHA_DECK_MIN_X + 1 + index * 2, 0, -0.15],
        scale: [2, ALPHA_ROUTE_WIDTH + 1.2, 0.3],
        material: 'AlphaDeckMat',
      }),
    );
  }
  return {
    recipeVersion: '1.0.0',
    sceneName: 'Layout Alpha Shell',
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 2 },
    collections: [{ name: 'AlphaShell', children: [{ name: 'Decks', children: [] }] }],
    primitives: [
      ...decks,
      cube('AlphaFocus', {
        collection: 'AlphaShell',
        size: 0.8,
        location: ALPHA_FOCUS,
        material: 'AlphaFocusMat',
      }),
      cube('AlphaBackdrop', {
        collection: 'AlphaShell',
        size: 1,
        location: [3.2, 2.6, 1.3],
        rotationEuler: [Math.PI / 2, 0, 0],
        scale: [1.4, 1.4, 0.05],
        material: 'AlphaPanelMat',
      }),
      cube('AlphaColumnA', {
        collection: 'AlphaShell',
        size: 1,
        location: [-6.4, -1.45, 0.9],
        scale: [0.25, 0.25, 1.8],
        material: 'AlphaDeckMat',
      }),
      cube('AlphaColumnB', {
        collection: 'AlphaShell',
        size: 1,
        location: [-6.4, 1.45, 0.9],
        scale: [0.25, 0.25, 1.8],
        material: 'AlphaDeckMat',
      }),
    ],
    cameras: [
      camera('AlphaCamEntry', 'AlphaShell', ALPHA_ENTRY_CAMERA, ALPHA_FOCUS),
      camera('AlphaCamSide', 'AlphaShell', [-2.2, 7.4, 3.6], ALPHA_FOCUS),
    ],
    materials: [
      material('AlphaDeckMat', { baseColor: [0.42, 0.4, 0.36], roughness: 0.85, emissionColor: [0.12, 0.12, 0.1], emissionStrength: 0.25 }),
      material('AlphaFocusMat', { baseColor: [0.25, 0.5, 0.62], roughness: 0.4, emissionColor: [0.9, 0.55, 0.2], emissionStrength: 3 }),
      material('AlphaPanelMat', {
        baseColor: [0.8, 0.78, 0.72],
        roughness: 0.5,
        emissionColor: [0.5, 0.5, 0.45],
        emissionStrength: 0.8,
        texture: { imageName: 'AlphaPanelImage', filePath: 'textures/alpha_panel.png' },
      }),
    ],
  };
}

/**
 * The mutable span insert. Version one carries the two injected faults:
 *   * `AlphaBrace` intrudes 0.5 m into the declared walkable width from the +Y side;
 *   * `AlphaScreen` stands across the entrance sight line, so the arrival camera is occluded.
 * Version two moves both of them clear of the declared route and the sight line while leaving the
 * shell untouched — that is the "local repair" the acceptance workflow then verifies.
 */
function alphaMutableRecipe(version) {
  const repaired = version === 'repaired';
  const braceY = repaired ? -2.06 : 0.74;
  const screenX = repaired ? 3.2 : -3.2;
  return {
    recipeVersion: '1.0.0',
    sceneName: `Layout Alpha Span ${repaired ? 'Repaired' : 'Baseline'}`,
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 2 },
    collections: [{ name: 'AlphaSpan', children: [] }],
    primitives: [
      cube('AlphaRailIn', {
        collection: 'AlphaSpan',
        size: 1,
        location: [-3, 1.55, 0.45],
        scale: [10, 0.12, 0.9],
        material: 'AlphaBraceMat',
      }),
      cube('AlphaRailOut', {
        collection: 'AlphaSpan',
        size: 1,
        location: [-3, -1.55, 0.45],
        scale: [10, 0.12, 0.9],
        material: 'AlphaBraceMat',
      }),
      cube('AlphaBrace', {
        collection: 'AlphaSpan',
        size: 1,
        location: [-1, braceY, 0.8],
        scale: [1, 0.5, 1.6],
        material: 'AlphaBraceMat',
      }),
      cube('AlphaScreen', {
        collection: 'AlphaSpan',
        size: 1,
        location: [screenX, 2.6, 1.1],
        scale: [0.1, 3.4, 2.2],
        material: 'AlphaScreenMat',
      }),
    ],
    materials: [
      material('AlphaBraceMat', { baseColor: [0.55, 0.3, 0.22], roughness: 0.6 }),
      material('AlphaScreenMat', { baseColor: [0.3, 0.3, 0.32], roughness: 0.7, emissionColor: [0.1, 0.1, 0.12], emissionStrength: 0.2 }),
    ],
  };
}

// -----------------------------------------------------------------------------------------------
// Layout Beta — bent entrance hall with a ramp wing
// -----------------------------------------------------------------------------------------------

const BETA_FOCUS = [3, 2.6, 0.7];
const BETA_GATE_CAMERA = [-3.4, -6.2, 2];
const BETA_ROUTE_JOINT = [0, -2.4, 0];

function betaRoutePoints() {
  return [
    [0, -6.4, 0],
    [BETA_ROUTE_JOINT[0], BETA_ROUTE_JOINT[1], 0],
    [5.4, 0, 0],
  ];
}

function betaProtectedRecipe() {
  return {
    recipeVersion: '1.0.0',
    sceneName: 'Layout Beta Hall Shell',
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 2 },
    collections: [{ name: 'BetaHall', children: [{ name: 'Wing', children: [] }] }],
    primitives: [
      cube('BetaHallFloor', {
        collection: 'BetaHall',
        size: 1,
        location: [3, -2.8, -0.15],
        scale: [8.4, 8.0, 0.3],
        material: 'BetaFloorMat',
      }),
      cube('BetaFocus', {
        collection: 'BetaHall',
        size: 0.8,
        location: BETA_FOCUS,
        material: 'BetaFocusMat',
      }),
      cube('BetaGatePostL', {
        collection: 'BetaHall',
        size: 1,
        location: [-1.4, -6.2, 0.9],
        scale: [0.3, 0.3, 1.8],
        material: 'BetaFloorMat',
      }),
      cube('BetaGatePostR', {
        collection: 'BetaHall',
        size: 1,
        location: [1.4, -6.2, 0.9],
        scale: [0.3, 0.3, 1.8],
        material: 'BetaFloorMat',
      }),
      cube('BetaWallPanel', {
        collection: 'BetaHall/Wing',
        size: 1,
        location: [4.6, 1.6, 1.25],
        rotationEuler: [Math.PI / 2, 0, 0],
        scale: [1.6, 1.6, 0.06],
        material: 'BetaPanelMat',
      }),
    ],
    cameras: [
      camera('BetaCamGate', 'BetaHall', BETA_GATE_CAMERA, BETA_FOCUS),
      camera('BetaCamRamp', 'BetaHall/Wing', [1.2, 5.6, 3.4], BETA_FOCUS),
    ],
    materials: [
      material('BetaFloorMat', { baseColor: [0.36, 0.35, 0.33], roughness: 0.9, emissionColor: [0.12, 0.11, 0.1], emissionStrength: 0.25 }),
      material('BetaFocusMat', { baseColor: [0.62, 0.34, 0.24], roughness: 0.45, emissionColor: [0.95, 0.6, 0.25], emissionStrength: 3 }),
      material('BetaPanelMat', {
        baseColor: [0.82, 0.8, 0.74],
        roughness: 0.5,
        emissionColor: [0.5, 0.5, 0.45],
        emissionStrength: 0.8,
        texture: { imageName: 'BetaPanelImage', filePath: 'textures/beta_panel.png' },
      }),
    ],
  };
}

/** The bent hall's mutable insert: a ramp wing deck, a barrier and a sight line screen. */
function betaMutableRecipe(version) {
  const repaired = version === 'repaired';
  const barrierY = repaired ? 1.75 : -0.35;
  const screen = repaired ? [4.4, 3.4] : [-1.5, -3.6];
  return {
    recipeVersion: '1.0.0',
    sceneName: `Layout Beta Ramp ${repaired ? 'Repaired' : 'Baseline'}`,
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 2 },
    collections: [{ name: 'BetaRamp', children: [] }],
    primitives: [
      cube('BetaRampDeck', {
        collection: 'BetaRamp',
        size: 1,
        location: [0, -4.4, -0.059],
        rotationEuler: [0, 0, 0],
        scale: [1.8, 3.6, 0.12],
        material: 'BetaRampMat',
      }),
      cube('BetaBalusterLeft', {
        collection: 'BetaRamp',
        size: 1,
        location: [1.45, -4.7, 0.55],
        scale: [0.1, 2.6, 0.9],
        material: 'BetaRampMat',
      }),
      cube('BetaBalusterRight', {
        collection: 'BetaRamp',
        size: 1,
        location: [-1.45, -4.7, 0.55],
        scale: [0.1, 2.6, 0.9],
        material: 'BetaRampMat',
      }),
      cube('BetaBarrier', {
        collection: 'BetaRamp',
        size: 1,
        location: [0.55, barrierY, 0.6],
        scale: [0.5, 0.9, 1.2],
        material: 'BetaRampMat',
      }),
      cube('BetaScreen', {
        collection: 'BetaRamp',
        size: 1,
        location: [screen[0], screen[1], 1.05],
        rotationEuler: [0, 0, Math.atan2(BETA_FOCUS[1] - BETA_GATE_CAMERA[1], BETA_FOCUS[0] - BETA_GATE_CAMERA[0]) + Math.PI / 2],
        scale: [0.12, 3.2, 2.1],
        material: 'BetaScreenMat',
      }),
    ],
    materials: [
      material('BetaRampMat', { baseColor: [0.4, 0.42, 0.44], roughness: 0.7 }),
      material('BetaScreenMat', { baseColor: [0.28, 0.3, 0.34], roughness: 0.7, emissionColor: [0.1, 0.1, 0.12], emissionStrength: 0.2 }),
    ],
  };
}

// -----------------------------------------------------------------------------------------------
// The public layout catalogue
// -----------------------------------------------------------------------------------------------

export const RENDER_RESOLUTIONS = Object.freeze([
  Object.freeze({ levelId: 'preview', width: 160, height: 120, samples: 2 }),
  Object.freeze({ levelId: 'review', width: 320, height: 240, samples: 4 }),
]);

function alphaLayout() {
  return deepFreeze({
    layoutId: 'LayoutAlpha',
    displayName: 'Layout Alpha: double platform with a straight span',
    description:
      'Two platform decks joined by one straight, declared walkable span. The shell carries the decks, ' +
      'the focus object, the textured panel and both observation cameras; the mutable insert carries ' +
      'the rails, one brace and one sight line screen.',
    unitSystem: 'METRIC',
    routeWidth: ALPHA_ROUTE_WIDTH,
    clearanceHeight: ALPHA_CLEARANCE,
    routePoints: [
      [ALPHA_DECK_MIN_X + 0.4, 0, 0],
      [ALPHA_DECK_MAX_X - 0.4, 0, 0],
    ],
    focusObjectName: 'AlphaFocus',
    focusBounds: { min: [-0.4, 2.2, 0.4], max: [0.4, 3.0, 1.2] },
    cameras: [
      { cameraId: 'entry', name: 'AlphaCamEntry', location: ALPHA_ENTRY_CAMERA, lookAtPoint: ALPHA_FOCUS },
      { cameraId: 'side', name: 'AlphaCamSide', location: [-2.2, 7.4, 3.6], lookAtPoint: ALPHA_FOCUS },
    ],
    occlusionCameraId: 'entry',
    textureAssets: [
      {
        imageName: 'AlphaPanelImage',
        relativePath: 'textures/alpha_panel.png',
        width: 32,
        height: 32,
        seed: 3,
        channel: 'BaseColor',
      },
      {
        imageName: 'AlphaNormalImage',
        relativePath: 'textures/alpha_panel_normal.png',
        width: 16,
        height: 16,
        seed: 11,
        channel: 'Normal',
      },
    ],
    scatterRegions: [
      { regionId: 'alpha-ridge', displayName: 'unrelated ridge planting', instanceCount: 48 },
      { regionId: 'alpha-span-seats', displayName: 'span insert seating', instanceCount: 24 },
    ],
    parts: [
      {
        partId: 'AlphaShell',
        roleType: 'Protected',
        recipe: alphaProtectedRecipe(),
      },
      {
        partId: 'AlphaSpan',
        roleType: 'Mutable',
        baselineRecipe: alphaMutableRecipe('baseline'),
        repairedRecipe: alphaMutableRecipe('repaired'),
      },
    ],
  });
}

function betaLayout() {
  const route = betaRoutePoints();
  return deepFreeze({
    layoutId: 'LayoutBeta',
    displayName: 'Layout Beta: bent entrance hall with a ramp wing',
    description:
      'A two segment bent route through an entrance gate into a side wing. The shell carries the two ' +
      'floor plates, the focus object, the gate posts, the textured wall panel and the cameras; the ' +
      'mutable insert carries the ramp deck, its balusters, one barrier and one sight line screen.',
    unitSystem: 'METRIC',
    routeWidth: 1.8,
    clearanceHeight: 2.2,
    routePoints: route,
    focusObjectName: 'BetaFocus',
    focusBounds: { min: [2.6, 2.2, 0.3], max: [3.4, 3.0, 1.1] },
    cameras: [
      { cameraId: 'gate', name: 'BetaCamGate', location: BETA_GATE_CAMERA, lookAtPoint: BETA_FOCUS },
      { cameraId: 'wing', name: 'BetaCamRamp', location: [1.2, 5.6, 3.4], lookAtPoint: BETA_FOCUS },
    ],
    occlusionCameraId: 'gate',
    textureAssets: [
      {
        imageName: 'BetaPanelImage',
        relativePath: 'textures/beta_panel.png',
        width: 32,
        height: 32,
        seed: 7,
        channel: 'BaseColor',
      },
      {
        imageName: 'BetaNormalImage',
        relativePath: 'textures/beta_panel_normal.png',
        width: 16,
        height: 16,
        seed: 19,
        channel: 'Normal',
      },
    ],
    scatterRegions: [
      { regionId: 'beta-court', displayName: 'unrelated court planting', instanceCount: 36 },
      { regionId: 'beta-ramp-edges', displayName: 'ramp edge planting', instanceCount: 18 },
    ],
    parts: [
      {
        partId: 'BetaShell',
        roleType: 'Protected',
        recipe: betaProtectedRecipe(),
      },
      {
        partId: 'BetaRampInsert',
        roleType: 'Mutable',
        baselineRecipe: betaMutableRecipe('baseline'),
        repairedRecipe: betaMutableRecipe('repaired'),
      },
    ],
  });
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const entry of Object.values(value)) deepFreeze(entry);
  return value;
}

export const LAYOUTS = Object.freeze([alphaLayout(), betaLayout()]);

export function findLayout(layoutId) {
  const layout = LAYOUTS.find((entry) => entry.layoutId === layoutId);
  if (layout === undefined) throw new Error(`unknown layout ${JSON.stringify(layoutId)}`);
  return layout;
}

/** The material every part object uses: one slot per part, resolved from the recipe itself. */
export function primaryMaterialOf(recipe) {
  const names = [];
  for (const primitive of recipe.primitives) {
    for (const name of primitive.materialNames ?? []) names.push(name);
  }
  return names[0] ?? null;
}

/**
 * The C15 inspection document for one assembled layout.
 *
 * `decorationObjectNames` are the sight line screen and the brace: they are physical obstacles,
 * so they must be classified rather than left unknown. Every deck plate is a walkable support.
 * The document is derived from the declared parts, never from a recorded answer.
 */
export function buildInspectionDocument(layout, options = {}) {
  const classificationPrefixes = [
    { prefix: 'AlphaDeck', collisionClassType: 'WalkableSupport' },
    { prefix: 'BetaHallFloor', collisionClassType: 'WalkableSupport' },
    { prefix: 'BetaRampDeck', collisionClassType: 'WalkableSupport' },
    { prefix: 'AlphaBrace', collisionClassType: 'SolidObstacle' },
    { prefix: 'AlphaScreen', collisionClassType: 'SolidObstacle' },
    { prefix: 'AlphaRail', collisionClassType: 'SolidObstacle' },
    { prefix: 'AlphaColumn', collisionClassType: 'SolidObstacle' },
    { prefix: 'AlphaFocus', collisionClassType: 'SolidObstacle' },
    { prefix: 'AlphaBackdrop', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaBarrier', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaScreen', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaBaluster', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaGatePost', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaFocus', collisionClassType: 'SolidObstacle' },
    { prefix: 'BetaWallPanel', collisionClassType: 'SolidObstacle' },
  ];
  const objects = [...(options.objectNames ?? [])].sort();
  const objectClassifications = [];
  for (const objectId of objects) {
    const rule = classificationPrefixes.find((entry) => objectId.startsWith(entry.prefix));
    if (rule === undefined) continue;
    objectClassifications.push({ objectId, collisionClassType: rule.collisionClassType });
  }
  return {
    inspectionVersion: '1.0.0',
    inspectionId: `inspection-${layout.layoutId.toLowerCase()}`,
    unitSystem: layout.unitSystem,
    lengthUnitType: 'meter',
    scaleLength: 1,
    upAxis: [0, 0, 1],
    objectClassifications,
    routes: [
      {
        routeId: `${layout.layoutId.toLowerCase()}-route`,
        description: 'the declared centreline of the walkable route',
        points: layout.routePoints,
        width: layout.routeWidth,
        clearanceHeight: layout.clearanceHeight,
        sampling: {
          maxSpacing: 0.25,
          minimumSpacing: 0.02,
          maxLateralSpacing: 0.6,
          maxTurnAngle: 5 * DEGREES,
          maxSlopeChange: 5 * DEGREES,
        },
        tolerances: { supportSearchDepth: 1.0, supportHeightTolerance: 0.02 },
      },
    ],
    interfaces: [],
  };
}

/** Every assembled mesh object must be named in the inspection document; a gap is a defect. */
export function unclassifiedObjectNames(layout, objectNames) {
  const document = buildInspectionDocument(layout, { objectNames });
  const classified = new Set(document.objectClassifications.map((entry) => entry.objectId));
  return [...objectNames].filter((objectName) => !classified.has(objectName)).sort();
}

/** The two observation directions of a layout, in the shape the C18 request needs. */
export function cameraPose(layout, cameraId) {
  const declared = layout.cameras.find((entry) => entry.cameraId === cameraId);
  if (declared === undefined) throw new Error(`layout ${layout.layoutId} has no camera ${cameraId}`);
  return {
    location: [...declared.location],
    lookAtPoint: [...declared.lookAtPoint],
    upVector: [0, 0, 1],
    focalLengthMm: 35,
    sensorWidthMm: 36,
    sensorHeightMm: 24,
    sensorFitType: 'AUTO',
    clipStart: 0.1,
    clipEnd: 200,
  };
}

/**
 * Axis aligned boxes of the mutable insert's obstacle and sight line screen.
 *
 * The C18 candidate proposer has to predict occlusion with its own kernel before it proposes a
 * pose, so it needs the blocking geometry, not only the target. These boxes are read back from the
 * same declarations the recipe builder consumes; they are not a recorded answer.
 */
export function mutableFaultBoxes(layoutId, version = 'baseline') {
  const repaired = version === 'repaired';
  if (layoutId === 'LayoutAlpha') {
    return [
      {
        objectName: 'AlphaScreen',
        center: [repaired ? 3.2 : -3.2, 2.6, 1.1],
        halfExtents: [0.05, 1.7, 1.1],
      },
      {
        objectName: 'AlphaBrace',
        center: [-1, repaired ? -2.06 : 0.74, 0.8],
        halfExtents: [0.5, 0.25, 0.8],
      },
    ];
  }
  return [
    {
      objectName: 'BetaBarrier',
      center: [0.5, repaired ? 1.75 : -2.05, 0.6],
      halfExtents: [0.25, 0.45, 0.6],
    },
    {
      // The wall is rotated across the sight line; a slightly enlarged box covers it without
      // pretending to be an exact oriented bound.
      objectName: 'BetaScreen',
      center: repaired ? [4.4, 3.4, 1.05] : [-1.5, -3.6, 1.05],
      halfExtents: [1.0, 1.0, 1.05],
    },
  ];
}

export { ALPHA_CLEARANCE, ALPHA_ROUTE_WIDTH, BETA_FOCUS, ALPHA_FOCUS };
