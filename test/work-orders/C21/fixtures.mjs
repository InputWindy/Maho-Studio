// C21 — fixtures for the delivery roundtrip suite.
//
// Three things are built here, and each is built the hard way on purpose:
//
//   buildLeafGlb        a real GLB written by this file's own container writer. The
//                       accessors, the bufferViews, the embedded PNGs and the material
//                       block are assembled here, so the decoders under test never
//                       validate themselves against their own encoder. Only the outer
//                       chunk assembler is shared with C17's fixture writer, and that
//                       one is itself independent of the codec.
//
//   leafSourceSnapshot  the approved source declaration: unit, axes, hierarchy,
//                       geometry summary, material semantics, required effects. Its
//                       decoded geometry is taken from a *reference container* built
//                       with the authored numbers, so the audit compares decoded
//                       triangle streams rather than two hand written counts.
//
//   stagedReport helpers turn a decoded export into the shape of report a target makes
//                       after loading it (`RuntimeLoad`) or after rendering a frame
//                       (`RuntimeObservation`), including deliberately damaged ones.
//
// Every path in this file comes from `node:os` at run time.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { decodeGlbGeometry } from '../../../plugins/asset-compiler/bindings/index.mjs';
import { encodeContainer, gridMesh, makeTexture, digestOf, temporaryDirectory } from '../C17/fixtures.mjs';

/** One sampler, used by every channel, so a sampler difference is never accidental. */
export const LINEAR_CLAMP = Object.freeze({ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 });

export const ALPHA_CUTOFF = 0.4;

/** The three texture payloads, identical across every container this suite builds. */
export const TEXTURES = Object.freeze({
  baseColor: makeTexture(11),
  normal: makeTexture(12),
  metallicRoughness: makeTexture(13),
});

export const TEXTURE_DIGESTS = Object.freeze({
  baseColor: digestOf(TEXTURES.baseColor),
  normal: digestOf(TEXTURES.normal),
  metallicRoughness: digestOf(TEXTURES.metallicRoughness),
});

export const LEAF_UINT_EXTRAS = Object.freeze({
  mahoUnit: { lengthUnitType: 'Meter', metersPerUnit: 1 },
});

/** The basis a Z-up authoring tool writes, when it declares that it converted. */
export const CONVERTED_AXES_EXTRAS = Object.freeze({
  mahoAxes: { upAxisType: 'Y', forwardAxisType: '+Z', handednessType: 'Right', conversionFromAuthoringType: 'ZUpToYUp' },
});

/** The same delivered orientation with no conversion declared: the silent case. */
export const UNDECLARED_AXES_EXTRAS = Object.freeze({
  mahoAxes: { upAxisType: 'Y', forwardAxisType: '+Z', handednessType: 'Right', conversionFromAuthoringType: 'Identity' },
});

const ALPHA_MODES = Object.freeze({ Opaque: 'OPAQUE', Mask: 'MASK', Blend: 'BLEND' });

function align4(value) {
  return (value + 3) & ~3;
}

/**
 * Build a real GLB from an explicit scene description.
 *
 * `mesh` carries the *authored* numbers; `positionScale` multiplies only the position
 * stream, which is how a unit drift that was baked into the export is produced. The
 * material block is written from the description, including alpha semantics and the
 * embedded image bytes, so what the independent readback decodes is the truth of the
 * file rather than a restatement of the fixture.
 */
export function buildLeafGlb(options = {}) {
  const {
    positionScale = 1,
    nodeScale = [1, 1, 1],
    alphaModeType = 'Mask',
    alphaCutoff = ALPHA_CUTOFF,
    doubleSided = true,
    includeNormalChannel = true,
    includeMetallicRoughnessChannel = true,
    emissiveFactor = [0, 0, 0],
    nodes: nodeOption = null,
    extras = {},
    meshName = 'LeafMesh',
  } = options;

  const mesh = gridMesh(2, 2);
  const positions = mesh.positions.map(([x, y, z]) => [x * positionScale, y * positionScale, z * positionScale]);
  const vertexCount = positions.length;
  const binaryParts = [];
  let binaryLength = 0;

  const pushSection = (bytes) => {
    const offset = align4(binaryLength);
    if (offset > binaryLength) {
      binaryParts.push(Buffer.alloc(offset - binaryLength, 0));
      binaryLength = offset;
    }
    binaryParts.push(bytes);
    binaryLength += bytes.byteLength;
    return { buffer: 0, byteOffset: offset, byteLength: bytes.byteLength };
  };

  const bufferViews = [];
  const accessors = [];
  const addAccessor = (view, componentType, count, type) => {
    bufferViews.push(view);
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count, type });
    return accessors.length - 1;
  };

  const positionBytes = Buffer.alloc(vertexCount * 12);
  for (let index = 0; index < vertexCount; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) positionBytes.writeFloatLE(positions[index][axis], index * 12 + axis * 4);
  }
  const attributes = { POSITION: addAccessor(pushSection(positionBytes), 5126, vertexCount, 'VEC3') };

  const normalBytes = Buffer.alloc(vertexCount * 12);
  for (let index = 0; index < vertexCount; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) normalBytes.writeFloatLE(mesh.normals[index][axis], index * 12 + axis * 4);
  }
  attributes.NORMAL = addAccessor(pushSection(normalBytes), 5126, vertexCount, 'VEC3');

  const uvSet = mesh.uvSets[0];
  const uvBytes = Buffer.alloc(vertexCount * 8);
  for (let index = 0; index < vertexCount; index += 1) {
    uvBytes.writeFloatLE(uvSet[index][0], index * 8);
    uvBytes.writeFloatLE(uvSet[index][1], index * 8 + 4);
  }
  attributes.TEXCOORD_0 = addAccessor(pushSection(uvBytes), 5126, vertexCount, 'VEC2');

  const indexBytes = Buffer.alloc(align4(mesh.indices.length * 2), 0);
  for (let index = 0; index < mesh.indices.length; index += 1) indexBytes.writeUInt16LE(mesh.indices[index], index * 2);
  const indirectionAccessor = addAccessor(pushSection(indexBytes), 5123, mesh.indices.length, 'SCALAR');

  const imagePayloads = [
    { name: 'leaf-basecolor', mimeType: 'image/png', bytes: TEXTURES.baseColor },
    { name: 'leaf-normal', mimeType: 'image/png', bytes: TEXTURES.normal },
    { name: 'leaf-metallicroughness', mimeType: 'image/png', bytes: TEXTURES.metallicRoughness },
  ];
  const images = [];
  const textures = [];
  for (const [imageIndex, payload] of imagePayloads.entries()) {
    const view = pushSection(payload.bytes);
    bufferViews.push(view);
    images.push({ name: payload.name, mimeType: payload.mimeType, bufferView: bufferViews.length - 1 });
    textures.push({ sampler: 0, source: imageIndex });
  }

  const pbr = {
    baseColorFactor: [0.8, 0.75, 0.7, 1],
    baseColorTexture: { index: 0 },
    metallicFactor: 0,
    roughnessFactor: 0.45,
  };
  if (includeMetallicRoughnessChannel) pbr.metallicRoughnessTexture = { index: 2 };
  const material = {
    name: 'MatLeaf',
    pbrMetallicRoughness: pbr,
    doubleSided,
    alphaMode: ALPHA_MODES[alphaModeType],
    emissiveFactor,
  };
  if (alphaModeType === 'Mask') material.alphaCutoff = alphaCutoff;
  if (includeNormalChannel) material.normalTexture = { index: 1, scale: 1 };

  const nodeDescriptions = nodeOption ?? [
    { name: 'Fence', mesh: 0, translation: [0, 0, 0], scale: nodeScale, children: [1] },
    { name: 'Post', mesh: 0, translation: [1, 0, 0], scale: [1, 1, 1], children: [] },
  ];

  const binary = Buffer.concat(binaryParts);
  const document = {
    asset: { version: '2.0', generator: 'c21-fixture-writer', extras: { ...LEAF_UINT_EXTRAS, ...extras } },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: nodeDescriptions.map((entry) => {
      const node = { name: entry.name };
      if (entry.mesh !== undefined && entry.mesh !== null) node.mesh = entry.mesh;
      if (entry.translation !== undefined) node.translation = entry.translation;
      if (entry.rotation !== undefined) node.rotation = entry.rotation;
      if (entry.scale !== undefined) node.scale = entry.scale;
      if (Array.isArray(entry.children) && entry.children.length > 0) node.children = entry.children;
      return node;
    }),
    meshes: [{ name: meshName, primitives: [{ attributes, indices: indirectionAccessor, material: 0, mode: 4 }] }],
    materials: [material],
    images,
    textures,
    samplers: [{ magFilter: LINEAR_CLAMP.magFilter, minFilter: LINEAR_CLAMP.minFilter, wrapS: LINEAR_CLAMP.wrapS, wrapT: LINEAR_CLAMP.wrapT }],
    buffers: [{ byteLength: binary.byteLength }],
    bufferViews,
    accessors,
  };

  const bytes = encodeContainer(document, binary);
  return { bytes, document, nodeDescriptions, positions };
}

/** Write a container into a temporary directory and return its path. */
export function writeContainer(t, label, bytes) {
  const directory = temporaryDirectory(t, label);
  const path = join(directory, 'asset.glb');
  writeFileSync(path, bytes);
  return { directory, path };
}

/**
 * The approved source declaration.
 *
 * The geometry streams come from a reference container built with the authored
 * numbers, decoded here once. Everything else is declared: the unit, the axes, the
 * node tree, the transforms in the authoring basis, and the presentation semantics
 * the artist required.
 */
export function leafSourceSnapshot(t, options = {}) {
  const { requiredEffects = ['AlphaMask', 'DoubleSided'], revisionId = 'rev:leaf-fence-007', approvalType = 'Approved' } = options;
  const reference = buildLeafGlb({ positionScale: 1 });
  const { geometry } = decodeGlbGeometry(reference.bytes);
  const decoded = {
    compareModeType: 'DecodedStreams',
    meshCount: geometry.meshCount,
    primitiveCount: geometry.primitiveCount,
    triangleCount: geometry.triangleCount,
    sharedVertexCount: geometry.primitives.reduce((total, primitive) => total + primitive.sharedVertexCount, 0),
    hasNormals: true,
    uvChannels: geometry.uvChannels,
    materialSlots: geometry.materialSlots,
    primitives: geometry.primitives.map((primitive) => ({
      primitiveIndex: primitive.primitiveIndex,
      meshIndex: primitive.meshIndex,
      meshName: primitive.meshName,
      modeType: primitive.modeType,
      materialIndex: primitive.materialIndex,
      triangleCount: primitive.triangleCount,
      cornerCount: primitive.cornerCount,
      sharedVertexCount: primitive.sharedVertexCount,
      hasNormals: primitive.hasNormals,
      uvChannels: primitive.uvChannels.map((channel) => channel.channel),
      positions: Array.from(primitive.positions),
      normals: Array.from(primitive.normals),
      uvChannelValues: primitive.uvChannels.map((channel) => ({ channel: channel.channel, values: Array.from(channel.values) })),
    })),
  };
  return {
    stageType: 'SourceAuthoring',
    revisionId,
    approval: { approvalType, approvedBy: 'art-lead', approvedAtUtc: '2026-12-13T00:00:00.000Z' },
    unit: { lengthUnitType: 'Meter', metersPerUnit: 1 },
    axes: { upAxisType: 'Z', forwardAxisType: '-Y', handednessType: 'Right' },
    hierarchy: [
      {
        nodePath: 'Fence',
        objectType: 'Mesh',
        meshIndex: 0,
        meshName: 'LeafMesh',
        transform: { translation: [0, 0, 0], rotationQuaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      },
      {
        nodePath: 'Fence/Post',
        objectType: 'Mesh',
        meshIndex: 0,
        meshName: 'LeafMesh',
        transform: { translation: [1, 0, 0], rotationQuaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      },
    ],
    geometry: decoded,
    materials: [
      {
        slotIndex: 0,
        materialName: 'MatLeaf',
        alphaModeType: 'Mask',
        alphaCutoff: ALPHA_CUTOFF,
        doubleSided: true,
        baseColorFactor: [0.8, 0.75, 0.7, 1],
        metallicFactor: 0,
        roughnessFactor: 0.45,
        emissiveFactor: [0, 0, 0],
        channels: {
          BaseColor: {
            contentDigest: TEXTURE_DIGESTS.baseColor,
            uvChannel: 0,
            sampler: { ...LINEAR_CLAMP },
          },
          Normal: {
            contentDigest: TEXTURE_DIGESTS.normal,
            uvChannel: 0,
            sampler: { ...LINEAR_CLAMP },
            scale: 1,
          },
          MetallicRoughness: {
            contentDigest: TEXTURE_DIGESTS.metallicRoughness,
            uvChannel: 0,
            sampler: { ...LINEAR_CLAMP },
          },
        },
      },
    ],
    effectTypes: [],
    frames: [],
    requiredEffects,
  };
}

/**
 * Turn an `ExportReadback` stage into the report a target makes after loading it.
 *
 * A loader reports entities, transforms, material slot bindings and geometry counts;
 * it does not re-decode the container's triangle streams. The snapshot is therefore
 * summary shaped, which is exactly why the audit compares counts for this pair and
 * says so (`compareModeType: "SummaryOnly"`).
 */
export function loadSnapshotFrom(exportStage, options = {}) {
  const { omitNodePaths = [], alphaModeType = null, dropChannelNames = [], runtimeId = 'load:target-a' } = options;
  const omitted = new Set(omitNodePaths);
  return {
    stageType: 'RuntimeLoad',
    authorityType: 'TargetReport',
    unit: { ...exportStage.unit },
    axes: { ...exportStage.axes },
    hierarchy: exportStage.hierarchy
      .filter((node) => !omitted.has(node.nodePath))
      .map((node) => ({
        nodePath: node.nodePath,
        objectType: node.objectType,
        meshIndex: node.meshIndex,
        meshName: node.meshName,
        transform: node.transform,
      })),
    geometry: {
      compareModeType: 'SummaryOnly',
      meshCount: exportStage.geometry.meshCount,
      primitiveCount: exportStage.geometry.primitiveCount,
      triangleCount: exportStage.geometry.triangleCount,
      uvChannels: exportStage.geometry.uvChannels,
      materialSlots: exportStage.geometry.materialSlots,
    },
    materials: exportStage.materials.map((material) => {
      const channels = {};
      for (const [channelType, channel] of Object.entries(material.channels)) {
        if (dropChannelNames.includes(channelType)) continue;
        channels[channelType] = { ...channel };
      }
      return {
        ...material,
        alphaModeType: alphaModeType ?? material.alphaModeType,
        channels,
      };
    }),
    effectTypes: exportStage.effectTypes,
    frames: [],
    runtimeProcessId: runtimeId,
  };
}

/** A frame digest that is genuinely not a source frame. */
export function runtimeFrameDigest(label) {
  return digestOf(Buffer.from(`c21 runtime frame ${label}`, 'utf8'));
}

/** A source frame digest, used both honestly (source) and dishonestly (masquerade). */
export function sourceFrameDigest(label) {
  return digestOf(Buffer.from(`c21 source frame ${label}`, 'utf8'));
}

/**
 * The report a target makes after rendering a frame.
 *
 * It must cite its own frame; `effectTypes` is what the render actually showed, and
 * leaving an effect out is how "the mask was not rendered" is expressed.
 */
export function observationSnapshot(loadStage, options = {}) {
  const {
    frameLabel = 'run-1-view-a',
    observedEffectTypes = loadStage.effectTypes,
    omitNodePaths = [],
    drawnTriangleCount = loadStage.geometry.triangleCount,
    digest = runtimeFrameDigest('run-1-view-a'),
    runtimeProcessId = 'run:target-a:0001',
    includeFrames = true,
  } = options;
  const omitted = new Set(omitNodePaths);
  return {
    stageType: 'RuntimeObservation',
    authorityType: 'RuntimeCapture',
    runtimeProcessId,
    hierarchy: loadStage.hierarchy
      .filter((node) => !omitted.has(node.nodePath))
      .map((node) => ({ nodePath: node.nodePath, objectType: node.objectType })),
    geometry: { compareModeType: 'SummaryOnly', drawnTriangleCount },
    materials: [],
    effectTypes: observedEffectTypes,
    frames: includeFrames
      ? [
          {
            frameId: frameLabel,
            digest,
            roleType: 'Runtime',
            viewId: 'view-a',
            widthPx: 960,
            heightPx: 540,
            runtimeProcessId,
            capturedAtRevisionId: 'rev:leaf-fence-007',
          },
        ]
      : [],
  };
}

/** A source-side frame summary: this is a render of the approved source, nothing else. */
export function sourceFrames(label = 'source-view-a') {
  return [{ frameId: label, digest: sourceFrameDigest(label), roleType: 'Source', viewId: 'view-a' }];
}

/** The capability declaration of a target that can carry the leaf material. */
export function capableTarget() {
  return {
    capabilityVersion: 1,
    targetName: 'maho-studio-runtime',
    targetId: 'target:runtime-a',
    supportedEffectTypes: [
      'StaticOpaqueSurface',
      'AlphaMask',
      'DoubleSided',
      'Emissive',
      'NormalMapping',
      'TranslucentBlend',
    ],
    declarationSourceType: 'Declared',
  };
}

/** The capability declaration of a target that only draws opaque surfaces. */
export function opaqueOnlyTarget() {
  return {
    capabilityVersion: 1,
    targetName: 'legacy-static-target',
    targetId: 'target:legacy-static',
    supportedEffectTypes: ['StaticOpaqueSurface'],
    declarationSourceType: 'Declared',
  };
}
