// C17 — the mandatory independent Node readback.
//
// This file is a *process*, not a library. The rebuild spawns it with the
// rebuilt file already on disk; it re-opens both containers from bytes and
// reports what it observed. It never receives the rebuild's decoded geometry and
// it never receives the rebuild's opinion: it computes its own.
//
// Usage:  node readback_glb.mjs <job.json> [report.json]
//
// The job describes what to look at:
//   { jobVersion, sourceGlbPath, packedGlbPath, epsilon, reportPath }
//
// Output: one `C17_READBACK {…}` marker line on stdout (a summary), and the full
// observation report as JSON at `reportPath`. A failure exits non-zero *and*
// writes the report, so the calling process never has to guess what happened.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { ALPHA_MODES, compareDecodedGeometry, decodeDocumentGeometry, parseGlb } from '../glb_codec.mjs';

const MARKER = 'C17_READBACK';
const REPORT_VERSION = 1;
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

function summarizeGeometry(geometry) {
  return {
    meshCount: geometry.meshCount,
    primitiveCount: geometry.primitiveCount,
    triangleCount: geometry.triangleCount,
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
      uvChannels: primitive.uvChannels.map((entry) => entry.channel),
      sourceIndexType: primitive.sourceIndexType,
    })),
  };
}

function uvChannelsByMaterial(geometry) {
  const table = new Map();
  for (const primitive of geometry.primitives) {
    if (primitive.materialIndex === null) continue;
    const set = table.get(primitive.materialIndex) ?? new Set();
    for (const uv of primitive.uvChannels) set.add(uv.channel);
    table.set(primitive.materialIndex, set);
  }
  const result = {};
  for (const [materialIndex, set] of [...table.entries()].sort((left, right) => left[0] - right[0])) {
    result[materialIndex] = [...set].sort((left, right) => left - right);
  }
  return result;
}

function imageBytes(document, binary, imageIndex) {
  const image = (document.images ?? [])[imageIndex];
  if (image === undefined) return { storageType: 'Missing', bytes: null };
  if (image.bufferView === undefined) {
    return { storageType: image.uri === undefined ? 'Missing' : 'External', bytes: null, uri: image.uri ?? null };
  }
  const view = document.bufferViews[image.bufferView];
  if (view === undefined) return { storageType: 'Dangling', bytes: null };
  const start = view.byteOffset ?? 0;
  if (binary === null || start + view.byteLength > binary.byteLength) return { storageType: 'Overrun', bytes: null };
  return { storageType: 'Embedded', bytes: binary.subarray(start, start + view.byteLength), bufferView: image.bufferView };
}

function vector(value, length, fallback) {
  if (!Array.isArray(value) || value.length !== length) return [...fallback];
  return value.map((entry) => Number(entry));
}

function observeMaterial(document, binary, materialIndex) {
  const material = (document.materials ?? [])[materialIndex];
  if (material === undefined) return null;
  const pbr = material.pbrMetallicRoughness ?? {};
  const alphaMode = material.alphaMode ?? 'OPAQUE';
  const observation = {
    materialIndex,
    materialName: typeof material.name === 'string' ? material.name : null,
    alphaModeType: alphaMode,
    alphaCutoff: alphaMode === 'MASK' ? (material.alphaCutoff === undefined ? 0.5 : material.alphaCutoff) : null,
    doubleSided: material.doubleSided === true,
    baseColorFactor: vector(pbr.baseColorFactor, 4, [1, 1, 1, 1]),
    metallicFactor: pbr.metallicFactor === undefined ? 1 : pbr.metallicFactor,
    roughnessFactor: pbr.roughnessFactor === undefined ? 1 : pbr.roughnessFactor,
    emissiveFactor: vector(material.emissiveFactor, 3, [0, 0, 0]),
    alphaModeKnown: ALPHA_MODES.includes(alphaMode),
    textures: {},
  };
  for (const [channelType, field] of Object.entries(CHANNEL_FIELDS)) {
    const info = channelType === 'BaseColor' || channelType === 'MetallicRoughness' ? pbr[field] : material[field];
    if (info === undefined || info === null) continue;
    const textureIndex = info.index;
    const texture = (document.textures ?? [])[textureIndex];
    if (texture === undefined) {
      observation.textures[channelType] = { textureIndex, statusType: 'DanglingTexture' };
      continue;
    }
    const samplerIndex = texture.sampler === undefined ? null : texture.sampler;
    const sampler = samplerIndex === null ? null : (document.samplers ?? [])[samplerIndex] ?? null;
    const image = imageBytes(document, binary, texture.source);
    const entry = {
      textureIndex,
      imageIndex: texture.source,
      samplerIndex,
      sampler:
        sampler === null
          ? null
          : {
              magFilter: sampler.magFilter ?? null,
              minFilter: sampler.minFilter ?? null,
              wrapS: sampler.wrapS ?? 10497,
              wrapT: sampler.wrapT ?? 10497,
            },
      uvChannel: info.texCoord ?? 0,
      storageType: image.storageType,
      byteLength: image.bytes === null ? 0 : image.bytes.byteLength,
      contentDigest: image.bytes === null ? null : digestOfBytes(image.bytes),
      imageName: (document.images?.[texture.source]?.name) ?? null,
      mimeType: (document.images?.[texture.source]?.mimeType) ?? null,
    };
    if (channelType === 'Normal') entry.scale = info.scale === undefined ? 1 : info.scale;
    if (channelType === 'Occlusion') entry.strength = info.strength === undefined ? 1 : info.strength;
    observation.textures[channelType] = entry;
  }
  return observation;
}

function readContainer(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const parsed = parseGlb(bytes);
  return { path, bytes, parsed, geometry: decodeDocumentGeometry(parsed) };
}

function main(argv) {
  const jobPath = argv[2];
  if (typeof jobPath !== 'string' || jobPath.length === 0) {
    throw new Error('usage: readback_glb.mjs <job.json> [report.json]');
  }
  const job = JSON.parse(readFileSync(jobPath, 'utf8'));
  const reportPath = argv[3] ?? job.reportPath;
  const epsilon = job.epsilon ?? 1e-6;
  const report = {
    reportVersion: REPORT_VERSION,
    statusType: 'Failed',
    decoder: { nodeVersion: process.versions.node },
    source: null,
    packed: null,
    geometryComparison: null,
    diagnostics: [],
  };

  try {
    const source = readContainer(job.sourceGlbPath);
    const packed = readContainer(job.packedGlbPath);
    const document = packed.parsed.document;
    const materialCount = (document.materials ?? []).length;
    const materials = [];
    for (let materialIndex = 0; materialIndex < materialCount; materialIndex += 1) {
      materials.push(observeMaterial(document, packed.parsed.binary, materialIndex));
    }
    const comparison = compareDecodedGeometry(source.geometry, packed.geometry, { epsilon });

    report.statusType = 'Observed';
    report.source = {
      contentDigest: source.parsed.contentDigest,
      byteLength: source.parsed.byteLength,
      geometry: summarizeGeometry(source.geometry),
      uvChannelsByMaterial: uvChannelsByMaterial(source.geometry),
      diagnostics: source.geometry.diagnostics,
    };
    report.packed = {
      contentDigest: packed.parsed.contentDigest,
      byteLength: packed.parsed.byteLength,
      header: packed.parsed.header,
      chunks: packed.parsed.chunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        chunkTypeName: chunk.chunkTypeName,
        byteLength: chunk.byteLength,
      })),
      geometry: summarizeGeometry(packed.geometry),
      uvChannelsByMaterial: uvChannelsByMaterial(packed.geometry),
      materialCount,
      materials,
      images: (document.images ?? []).map((image, imageIndex) => {
        const bytes = imageBytes(document, packed.parsed.binary, imageIndex);
        return {
          imageIndex,
          imageName: image.name ?? null,
          mimeType: image.mimeType ?? null,
          storageType: bytes.storageType,
          byteLength: bytes.bytes === null ? 0 : bytes.bytes.byteLength,
          contentDigest: bytes.bytes === null ? null : digestOfBytes(bytes.bytes),
        };
      }),
      samplerCount: (document.samplers ?? []).length,
      textureCount: (document.textures ?? []).length,
      declaredExtensionUse: document.extensionsUsed ?? [],
    };
    report.geometryComparison = comparison;

    // A container that lost its BIN chunk has lost every embedded image; say so
    // here, where the bytes are visible, instead of leaving the caller to infer it.
    if (packed.parsed.binary === null && (document.images ?? []).length > 0) {
      report.diagnostics.push({
        code: 'BinChunkMissing',
        severityType: 'Error',
        message: 'the rebuilt container declares images but carries no BIN chunk',
      });
    }
    for (const channelType of Object.keys(CHANNEL_FIELDS)) {
      for (const [slotIndex, material] of materials.entries()) {
        const entry = material === null ? undefined : material.textures[channelType];
        if (entry === undefined || entry.statusType === undefined) continue;
        if (entry.storageType !== 'Embedded') {
          report.diagnostics.push({
            code: 'ImageNotEmbedded',
            severityType: 'Error',
            message: `slot ${slotIndex} ${channelType} image ${entry.imageIndex} is ${entry.storageType}, not embedded`,
          });
        }
      }
    }
    if (report.diagnostics.some((diagnostic) => diagnostic.severityType === 'Error')) report.statusType = 'Failed';
  } catch (error) {
    report.statusType = 'Failed';
    report.diagnostics.push({
      code: error && error.code ? String(error.code) : 'ReadbackFailed',
      severityType: 'Error',
      message: String(error && error.message ? error.message : error),
    });
  }

  if (typeof reportPath === 'string' && reportPath.length > 0) {
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  const summary = {
    statusType: report.statusType,
    geometryEquivalent: report.geometryComparison === null ? false : report.geometryComparison.geometryEquivalent,
    materialCount: report.packed === null ? 0 : report.packed.materialCount,
    diagnosticCodes: report.diagnostics.map((diagnostic) => diagnostic.code),
  };
  process.stdout.write(`${MARKER} ${JSON.stringify(summary)}\n`);
  return report.statusType === 'Observed' ? 0 : 1;
}

process.exitCode = main(process.argv);
