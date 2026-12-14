// C21 — the independent export readback process.
//
// This file is a *process*, not a library. `readbackExportedGlb` starts it with the
// path of a real exported container already on disk; it re-opens the file, decodes
// the accessors itself, walks the node tree itself and writes down what it found. It
// never receives the source snapshot, the expected values or the caller's opinion, so
// it cannot agree with them by accident.
//
// Usage:  node readback_exported_glb.mjs <job.json> [report.json]
//
// The job describes where to look and which transport conventions the *export step*
// declared:
//
//   {
//     jobVersion, glbPath, reportPath,
//     exportProfile: {
//       metersPerUnit, lengthUnitType,
//       axes: { upAxisType, forwardAxisType, handednessType, conversionFromAuthoringType },
//       authorityType, exporterName
//     },
//     includeDecodedGeometry, maximumDecodedCorners
//   }
//
// Output: one `C21_EXPORT_READBACK {…}` marker line on stdout (a summary) and the full
// observation at `reportPath`. A failure exits non-zero *and* writes the report, so the
// caller never has to guess what happened.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { CHANNEL_COLOR_SPACES } from '../../bindings/binding_schema.mjs';
import { decodeDocumentGeometry, parseGlb } from '../../bindings/glb_codec.mjs';
import { deriveEffectTypes } from '../stage_snapshot.mjs';
import { decomposeMatrix, isUniformScale } from '../transform_math.mjs';

const MARKER = 'C21_EXPORT_READBACK';
const REPORT_VERSION = 1;
const DEFAULT_MAXIMUM_DECODED_CORNERS = 120000;
const CHANNEL_FIELDS = Object.freeze({
  BaseColor: 'baseColorTexture',
  MetallicRoughness: 'metallicRoughnessTexture',
  Normal: 'normalTexture',
  Occlusion: 'occlusionTexture',
  Emissive: 'emissiveTexture',
});

function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// ---------------------------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------------------------

function readNodeTransform(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every((entry) => typeof entry === 'number')) {
    return decomposeMatrix(node.matrix);
  }
  const translation = Array.isArray(node.translation) && node.translation.length === 3
    ? node.translation.map(Number)
    : [0, 0, 0];
  const rotationQuaternion = Array.isArray(node.rotation) && node.rotation.length === 4
    ? node.rotation.map(Number)
    : [0, 0, 0, 1];
  const scale = Array.isArray(node.scale) && node.scale.length === 3 ? node.scale.map(Number) : [1, 1, 1];
  return { translation, rotationQuaternion, scale, mirrored: false, authorityType: 'TrsFields' };
}

function objectTypeOf(node) {
  if (node.mesh !== undefined) return 'Mesh';
  if (node.camera !== undefined) return 'Camera';
  if (node.extensions !== undefined && node.extensions.KHR_lights_punctual !== undefined) return 'Light';
  return 'Empty';
}

function nodeNameOf(node, nodeIndex) {
  return typeof node.name === 'string' && node.name.length > 0 ? node.name : `node_${nodeIndex}`;
}

/**
 * Walk every scene root and produce the flat node list, the effective scale of each
 * mesh node and the axis evidence.
 *
 * The node path is the slash joined chain of node names from the scene root, which is
 * the identity a loader also uses; the *index* is deliberately not part of it, because
 * renumbering nodes is a container change that must not look like a hierarchy change.
 */
function walkSceneNodes(document) {
  const nodes = Array.isArray(document.nodes) ? document.nodes : [];
  const scenes = Array.isArray(document.scenes) ? document.scenes : [];
  const scene = scenes[document.scene ?? 0] ?? { nodes: [] };
  const hierarchy = [];
  const meshNodeScales = [];
  const visited = new Set();

  const walk = (nodeIndex, parentNodePath, inheritedScale) => {
    if (!Number.isSafeInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= nodes.length) return null;
    if (visited.has(nodeIndex)) return null;
    visited.add(nodeIndex);
    const node = nodes[nodeIndex] ?? {};
    const name = nodeNameOf(node, nodeIndex);
    const nodePath = parentNodePath === null ? name : `${parentNodePath}/${name}`;
    const transform = readNodeTransform(node);
    const effectiveScale = [
      inheritedScale[0] * transform.scale[0],
      inheritedScale[1] * transform.scale[1],
      inheritedScale[2] * transform.scale[2],
    ];
    const entry = {
      nodePath,
      parentNodePath,
      objectType: objectTypeOf(node),
      meshIndex: node.mesh === undefined ? null : node.mesh,
      meshName: node.mesh === undefined ? null : (document.meshes?.[node.mesh]?.name ?? null),
      transform: {
        translation: transform.translation,
        rotationQuaternion: transform.rotationQuaternion,
        scale: transform.scale,
      },
      effectiveScale,
      transformAuthorityType: transform.authorityType,
      mirrored: transform.mirrored === true,
      childNodePaths: [],
      effectTypes: [],
    };
    hierarchy.push(entry);
    if (node.mesh !== undefined) meshNodeScales.push({ nodePath, scale: effectiveScale });
    for (const childIndex of Array.isArray(node.children) ? node.children : []) {
      const childPath = walk(childIndex, nodePath, effectiveScale);
      if (childPath !== null) entry.childNodePaths.push(childPath);
    }
    return nodePath;
  };

  for (const rootIndex of scene.nodes ?? []) walk(rootIndex, null, [1, 1, 1], 0);
  return { hierarchy, meshNodeScales };
}

function effectiveScaleOf(meshNodeScales) {
  if (meshNodeScales.length === 0) {
    return { scaleFactor: 1, nonUniformScaleDetected: false, scaleAuthorityType: 'Absent' };
  }
  const first = meshNodeScales[0].scale;
  let identical = true;
  let nonUniform = false;
  for (const entry of meshNodeScales) {
    if (!isUniformScale(entry.scale)) nonUniform = true;
    for (let axis = 0; axis < 3; axis += 1) {
      if (Math.abs(entry.scale[axis] - first[axis]) > Math.abs(first[axis]) * 1e-6) identical = false;
    }
  }
  const uniform = !nonUniform && isUniformScale(first);
  return {
    scaleFactor: uniform && identical ? Math.abs(first[0]) : null,
    nonUniformScaleDetected: nonUniform || !identical,
    scaleAuthorityType: 'NodeTransform',
  };
}

// ---------------------------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------------------------

function imageBytes(document, binary, imageIndex) {
  const image = (document.images ?? [])[imageIndex];
  if (image === undefined) return { storageType: 'Missing', bytes: null };
  if (image.bufferView === undefined) {
    return { storageType: image.uri === undefined ? 'Missing' : 'External', bytes: null, uri: image.uri ?? null };
  }
  const view = (document.bufferViews ?? [])[image.bufferView];
  if (view === undefined) return { storageType: 'Dangling', bytes: null };
  const start = view.byteOffset ?? 0;
  if (binary === null || start + view.byteLength > binary.byteLength) return { storageType: 'Overrun', bytes: null };
  return { storageType: 'Embedded', bytes: binary.subarray(start, start + view.byteLength), bufferView: image.bufferView };
}

function readMaterial(document, binary, materialIndex) {
  const material = (document.materials ?? [])[materialIndex];
  if (material === undefined) return null;
  const pbr = material.pbrMetallicRoughness ?? {};
  const alphaModeType = material.alphaMode === 'MASK' ? 'Mask' : material.alphaMode === 'BLEND' ? 'Blend' : 'Opaque';
  const observation = {
    slotIndex: materialIndex,
    materialName: typeof material.name === 'string' ? material.name : null,
    alphaModeType,
    alphaCutoff: alphaModeType === 'Mask' ? (material.alphaCutoff === undefined ? 0.5 : material.alphaCutoff) : null,
    doubleSided: material.doubleSided === true,
    baseColorFactor: Array.isArray(pbr.baseColorFactor) && pbr.baseColorFactor.length === 4
      ? pbr.baseColorFactor.map(Number)
      : [1, 1, 1, 1],
    metallicFactor: pbr.metallicFactor === undefined ? 1 : Number(pbr.metallicFactor),
    roughnessFactor: pbr.roughnessFactor === undefined ? 1 : Number(pbr.roughnessFactor),
    emissiveFactor: Array.isArray(material.emissiveFactor) && material.emissiveFactor.length === 3
      ? material.emissiveFactor.map(Number)
      : [0, 0, 0],
    channels: {},
  };
  for (const [channelType, field] of Object.entries(CHANNEL_FIELDS)) {
    const info = channelType === 'BaseColor' || channelType === 'MetallicRoughness' ? pbr[field] : material[field];
    if (info === undefined || info === null) continue;
    const textureIndex = info.index;
    const texture = (document.textures ?? [])[textureIndex];
    if (texture === undefined) {
      observation.channels[channelType] = {
        contentDigest: null,
        colorSpaceType: CHANNEL_COLOR_SPACES[channelType],
        uvChannel: info.texCoord ?? 0,
        sampler: null,
        textureIndex,
        imageIndex: null,
        storageType: 'DanglingTexture',
        byteLength: null,
        mimeType: null,
        scale: channelType === 'Normal' ? (info.scale ?? 1) : null,
        strength: channelType === 'Occlusion' ? (info.strength ?? 1) : null,
      };
      continue;
    }
    const samplerIndex = texture.sampler === undefined ? null : texture.sampler;
    const sampler = samplerIndex === null ? null : ((document.samplers ?? [])[samplerIndex] ?? null);
    const image = imageBytes(document, binary, texture.source);
    observation.channels[channelType] = {
      contentDigest: image.bytes === null ? null : digestOfBytes(image.bytes),
      colorSpaceType: CHANNEL_COLOR_SPACES[channelType],
      uvChannel: info.texCoord ?? 0,
      sampler: sampler === null
        ? null
        : {
            magFilter: sampler.magFilter ?? null,
            minFilter: sampler.minFilter ?? null,
            wrapS: sampler.wrapS ?? 10497,
            wrapT: sampler.wrapT ?? 10497,
          },
      textureIndex,
      imageIndex: texture.source,
      storageType: image.storageType,
      byteLength: image.bytes === null ? 0 : image.bytes.byteLength,
      mimeType: (document.images?.[texture.source]?.mimeType) ?? null,
      scale: channelType === 'Normal' ? (info.scale ?? 1) : null,
      strength: channelType === 'Occlusion' ? (info.strength ?? 1) : null,
    };
  }
  return observation;
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

function boundsOfPositions(positions) {
  if (positions === null || positions.length === 0) return null;
  const min = [positions[0], positions[1], positions[2]];
  const max = [...min];
  for (let index = 0; index < positions.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = positions[index + axis];
      if (value < min[axis]) min[axis] = value;
      if (value > max[axis]) max[axis] = value;
    }
  }
  return { min, max };
}

function summarizePrimitive(primitive, includeStreams) {
  const entry = {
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
  };
  if (!includeStreams) {
    // A summary is still a real observation; it simply does not carry the corner
    // stream, and the caller is told that the comparison will be a count comparison.
    return { ...entry, positions: null, normals: null, uvChannelValues: [] };
  }
  return {
    ...entry,
    positions: Array.from(primitive.positions),
    normals: primitive.normals === null ? null : Array.from(primitive.normals),
    uvChannelValues: primitive.uvChannels.map((channel) => ({
      channel: channel.channel,
      values: Array.from(channel.values),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

function unitFromDocument(document, exportProfile) {
  const extras = isPlainObject(document.asset) && isPlainObject(document.asset.extras) ? document.asset.extras : {};
  const declared = isPlainObject(extras.mahoUnit) ? extras.mahoUnit : null;
  if (declared !== null && typeof declared.metersPerUnit === 'number' && declared.metersPerUnit > 0) {
    return {
      lengthUnitType: typeof declared.lengthUnitType === 'string' ? declared.lengthUnitType : 'Unspecified',
      metersPerUnit: declared.metersPerUnit,
      declarationSourceType: 'ContainerExtras',
    };
  }
  if (exportProfile !== null && typeof exportProfile.metersPerUnit === 'number' && exportProfile.metersPerUnit > 0) {
    return {
      lengthUnitType: typeof exportProfile.lengthUnitType === 'string' ? exportProfile.lengthUnitType : 'Unspecified',
      metersPerUnit: exportProfile.metersPerUnit,
      declarationSourceType: 'ExportProfileDeclaration',
    };
  }
  return { lengthUnitType: 'Meter', metersPerUnit: 1, declarationSourceType: 'FormatDefault' };
}

function axesFromDocument(document, exportProfile) {
  const extras = isPlainObject(document.asset) && isPlainObject(document.asset.extras) ? document.asset.extras : {};
  const declared = isPlainObject(extras.mahoAxes) ? extras.mahoAxes : null;
  const profile = exportProfile !== null && isPlainObject(exportProfile.axes) ? exportProfile.axes : null;
  const source = declared ?? profile;
  if (source !== null) {
    return {
      upAxisType: typeof source.upAxisType === 'string' ? source.upAxisType : 'Y',
      forwardAxisType: typeof source.forwardAxisType === 'string' ? source.forwardAxisType : '+Z',
      handednessType: typeof source.handednessType === 'string' ? source.handednessType : 'Right',
      conversionFromAuthoringType: typeof source.conversionFromAuthoringType === 'string'
        ? source.conversionFromAuthoringType
        : 'Identity',
      authorityType: declared === null ? 'ExportProfileDeclaration' : 'ContainerExtras',
    };
  }
  // glTF is Y-up by specification. Nothing in the container records what the source
  // authored, so the conversion is *not* claimed here: a Z-up source delivered as
  // Y-up with no declared conversion must stay visible as an axis difference.
  return {
    upAxisType: 'Y',
    forwardAxisType: '+Z',
    handednessType: 'Right',
    conversionFromAuthoringType: 'Identity',
    authorityType: 'FormatDefault',
  };
}

function main(argv) {
  const jobPath = argv[2];
  const report = {
    reportVersion: REPORT_VERSION,
    statusType: 'Failed',
    stageSnapshot: null,
    container: null,
    geometry: null,
    diagnostics: [],
    decoder: { nodeVersion: process.versions.node, scriptVersion: 'c21-export-readback/1' },
  };
  let reportPath = argv[3] ?? null;

  try {
    if (typeof jobPath !== 'string' || jobPath.length === 0) {
      throw new Error('usage: readback_exported_glb.mjs <job.json> [report.json]');
    }
    const job = JSON.parse(readFileSync(jobPath, 'utf8'));
    reportPath = reportPath ?? (typeof job.reportPath === 'string' ? job.reportPath : null);
    const exportProfile = isPlainObject(job.exportProfile) ? job.exportProfile : null;
    const includeStreams = job.includeDecodedGeometry !== false;
    const maximumDecodedCorners = Number.isSafeInteger(job.maximumDecodedCorners)
      ? job.maximumDecodedCorners
      : DEFAULT_MAXIMUM_DECODED_CORNERS;

    const bytes = new Uint8Array(readFileSync(job.glbPath));
    const parsed = parseGlb(bytes);
    const decoded = decodeDocumentGeometry(parsed);
    const document = parsed.document;
    const binary = parsed.binary;

    const walked = walkSceneNodes(document);
    const scale = effectiveScaleOf(walked.meshNodeScales);
    const unit = unitFromDocument(document, exportProfile);
    const axes = axesFromDocument(document, exportProfile);
    const materials = [];
    for (let materialIndex = 0; materialIndex < (document.materials ?? []).length; materialIndex += 1) {
      const observation = readMaterial(document, binary, materialIndex);
      if (observation !== null) materials.push(observation);
    }

    const totalCorners = decoded.primitives.reduce((total, primitive) => total + primitive.cornerCount, 0);
    const withStreams = includeStreams && totalCorners <= maximumDecodedCorners;
    const primitives = decoded.primitives.map((primitive) => summarizePrimitive(primitive, withStreams));
    const bounds = primitives.map((primitive) => boundsOfPositions(primitive.positions));
    const overallBounds = (() => {
      let min = null;
      let max = null;
      for (const entry of bounds) {
        if (entry === null) continue;
        if (min === null) {
          min = [...entry.min];
          max = [...entry.max];
          continue;
        }
        for (let axis = 0; axis < 3; axis += 1) {
          if (entry.min[axis] < min[axis]) min[axis] = entry.min[axis];
          if (entry.max[axis] > max[axis]) max[axis] = entry.max[axis];
        }
      }
      return min === null ? null : { min, max };
    })();

    if (includeStreams && !withStreams) {
      report.diagnostics.push({
        codeType: 'DecodedGeometryOmitted',
        severityType: 'Warning',
        message:
          `the export holds ${totalCorners} corners, above the ${maximumDecodedCorners} corner budget; ` +
          'the geometry comparison degrades to counts instead of streams',
      });
    }

    report.statusType = 'Observed';
    report.container = {
      contentDigest: parsed.contentDigest,
      byteLength: parsed.byteLength,
      jsonByteLength: parsed.jsonByteLength,
      binaryByteLength: parsed.binaryByteLength,
      assetVersion: document.asset?.version ?? null,
      generator: document.asset?.generator ?? null,
      extensionsUsed: document.extensionsUsed ?? [],
      sceneCount: (document.scenes ?? []).length,
      nodeCount: (document.nodes ?? []).length,
      meshCount: decoded.meshCount,
      materialCount: materials.length,
      imageCount: (document.images ?? []).length,
      binChunkPresent: binary !== null,
    };
    report.geometry = {
      compareModeType: withStreams ? 'DecodedStreams' : 'SummaryOnly',
      triangleCount: decoded.triangleCount,
      primitiveCount: decoded.primitiveCount,
      cornerCount: totalCorners,
      bounds: overallBounds,
    };
    report.stageSnapshot = {
      stageVersion: 1,
      stageType: 'ExportReadback',
      stageStatusType: 'Executed',
      authorityType: 'IndependentProcess',
      unit: {
        lengthUnitType: unit.lengthUnitType,
        metersPerUnit: unit.metersPerUnit,
        declarationSourceType: unit.declarationSourceType,
        effectiveScaleFactor: scale.scaleFactor ?? 1,
        scaleAuthorityType: scale.scaleAuthorityType,
        nonUniformScaleDetected: scale.nonUniformScaleDetected,
      },
      axes,
      hierarchy: walked.hierarchy.map((node) => ({
        nodePath: node.nodePath,
        parentNodePath: node.parentNodePath,
        objectType: node.objectType,
        meshIndex: node.meshIndex,
        meshName: node.meshName,
        transform: node.transform,
        childNodePaths: node.childNodePaths,
        effectTypes: [],
      })),
      geometry: {
        compareModeType: withStreams ? 'DecodedStreams' : 'SummaryOnly',
        meshCount: decoded.meshCount,
        primitiveCount: decoded.primitiveCount,
        triangleCount: decoded.triangleCount,
        sharedVertexCount: decoded.primitives.reduce((total, primitive) => total + primitive.sharedVertexCount, 0),
        hasNormals: decoded.primitives.length === 0 ? null : decoded.primitives.every((primitive) => primitive.hasNormals),
        uvChannels: decoded.uvChannels,
        materialSlots: decoded.materialSlots,
        bounds: overallBounds,
        primitives: primitives.map((primitive, index) => ({
          ...primitive,
          bounds: bounds[index],
        })),
      },
      materials,
      // An export is a file, not a run. It carries no frame, and the audit treats any
      // frame a later stage claims as its own responsibility.
      frames: [],
      effectTypes: deriveEffectTypes(materials),
      approval: null,
      revisionId: null,
      provenance: {
        decoder: report.decoder,
        containerDigest: parsed.contentDigest,
        exportProfileAuthorityType: exportProfile === null ? 'Absent' : 'Declared',
        exporterName: exportProfile === null ? null : (exportProfile.exporterName ?? null),
      },
    };
  } catch (error) {
    report.statusType = 'Failed';
    report.diagnostics.push({
      codeType: error && error.code ? String(error.code) : 'GlbReadFailed',
      severityType: 'Error',
      message: String(error && error.message ? error.message : error),
    });
  }

  if (typeof reportPath === 'string' && reportPath.length > 0) {
    writeFileSync(reportPath, `${JSON.stringify(report)}\n`);
  }
  const summary = {
    statusType: report.statusType,
    stageType: report.stageSnapshot === null ? null : report.stageSnapshot.stageType,
    triangleCount: report.stageSnapshot === null ? null : report.stageSnapshot.geometry.triangleCount,
    materialCount: report.stageSnapshot === null ? null : report.stageSnapshot.materials.length,
    nodeCount: report.stageSnapshot === null ? null : report.stageSnapshot.hierarchy.length,
    geometryCompareModeType: report.stageSnapshot === null ? null : report.stageSnapshot.geometry.compareModeType,
    diagnosticCodeTypes: report.diagnostics.map((diagnostic) => diagnostic.codeType),
  };
  process.stdout.write(`${MARKER} ${JSON.stringify(summary)}\n`);
  return report.statusType === 'Observed' ? 0 : 1;
}

process.exitCode = main(process.argv);
