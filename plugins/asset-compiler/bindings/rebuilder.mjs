// C17 — rebuild material bindings into a packed asset, then prove it.
//
// The rebuild is a five step pipeline, and each step refuses rather than guesses:
//
//   1. decode the source geometry and decide which material slots actually exist;
//   2. validate the explicit binding table against the asset and the mesh
//      (slot coverage, UV channels, colour spaces, transparency declarations);
//   3. resolve every declared texture through an *injected* port and verify the
//      declared SHA-256 before the bytes are embedded;
//   4. write the packed GLB into an isolated output directory, leaving the source
//      byte for byte untouched;
//   5. hand the result to independent processes — always a separate Node process,
//      and a separate Blender process when a real executable was supplied — and
//      compare what they observed against what was declared.
//
// Step 5 is what makes the result meaningful. The compiler is not allowed to
// certify itself: the geometry comparison, the per channel digest, the
// transparency semantics, the normal map connection and the sampler settings are
// all read back from the file by another process, and any disagreement becomes a
// `semanticLossReport` entry naming the slot, the channel and the observed value.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

import { CHANNEL_GLTF_FIELDS, TEXTURE_CHANNEL_TYPES, validateBindingTable } from './binding_schema.mjs';
import {
  DEFAULT_GEOMETRY_EPSILON,
  decodeDocumentGeometry,
  packGlb,
  parseGlb,
  uvChannelsByMaterial,
} from './glb_codec.mjs';
import {
  buildBlenderCommand,
  buildNodeReadbackCommand,
  createNodeProcessRunner,
  findMarker,
  normalizeProcessResult,
} from './process_port.mjs';
import { resolveTexture } from './texture_port.mjs';

const BLENDER_MARKER = 'C17_ASSET_READBACK';
const NODE_MARKER = 'C17_READBACK';
const READBACK_JOB_VERSION = 1;

/** Every code this module can report. Exported so a host can branch on them. */
export const REBUILD_CODES = Object.freeze({
  boundTableRejected: 'BindingTableRejected',
  unresolvedMapping: 'UnresolvedSlotMapping',
  ambiguousNameMapping: 'AmbiguousNameMapping',
  sourceMissing: 'SourceMissing',
  sourceNotGlb: 'SourceNotGlb',
  sourceHasNoMaterialSlot: 'SourceHasNoMaterialSlot',
  materialSlotUnassigned: 'MaterialSlotUnassigned',
  materialSlotDangling: 'MaterialSlotDangling',
  slotCoverageMismatch: 'SlotCoverageMismatch',
  materialNameMismatch: 'MaterialNameMismatch',
  missingUvChannel: 'MissingUvChannel',
  textureUnavailable: 'TextureUnavailable',
  textureDigestMismatch: 'TextureDigestMismatch',
  textureFormatUnsupported: 'TextureFormatUnsupported',
  texturePortMissing: 'TexturePortMissing',
  outputExists: 'OutputAlreadyExists',
  outputOverlapsSource: 'OutputOverlapsSource',
  packFailed: 'PackFailed',
  readbackProcessFailed: 'ReadbackProcessFailed',
  readbackReportMissing: 'ReadbackReportMissing',
  blenderFailed: 'BlenderReadbackFailed',
  geometryNotEquivalent: 'GeometryNotEquivalent',
  alphaSemanticsLost: 'AlphaSemanticsLost',
  colorSpaceLost: 'ColorSpaceLost',
  normalMapLost: 'NormalMapLost',
  samplerMismatch: 'SamplerMismatch',
  samplerSettingsCollapsed: 'SamplerSettingsCollapsed',
  textureChannelLost: 'TextureChannelLost',
  unexpectedTextureChannel: 'UnexpectedTextureChannel',
  materialSlotMissing: 'MaterialSlotMissing',
  materialNameObservedMismatch: 'MaterialNameObservedMismatch',
  baseColorFactorMismatch: 'BaseColorFactorMismatch',
  metallicRoughnessMismatch: 'MetallicRoughnessMismatch',
  doubleSidedLost: 'DoubleSidedLost',
  uvChannelLost: 'UvChannelLost',
  blenderReadbackSkipped: 'BlenderReadbackSkipped',
  sourceMutated: 'SourceMutated',
});

const DECLARED_ALPHA_TO_GLTF = Object.freeze({ Opaque: 'OPAQUE', Mask: 'MASK', Blend: 'BLEND' });
const FACTOR_EPSILON = 1e-5;

/**
 * Port failure codes that keep their own meaning when they surface in a result.
 *
 * Everything else a port can answer — a missing file, an unreadable directory, an
 * endpoint that was not injected — is folded into `TextureUnavailable`, because
 * from the caller's point of view the channel could not be resolved either way.
 * The original port code still travels in `detail.portFailureCode`.
 */
const TEXTURE_FAILURE_CODES = Object.freeze({
  TextureDigestMismatch: 'TextureDigestMismatch',
  TextureFormatUnsupported: 'TextureFormatUnsupported',
  TexturePortMissing: 'TexturePortMissing',
});

export class RebuildError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'RebuildError';
    this.code = code;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function diagnostic(code, severityType, message, detail = null) {
  return { code, severityType, message, detail };
}

function geometrySummary(geometry) {
  return {
    meshCount: geometry.meshCount,
    primitiveCount: geometry.primitiveCount,
    triangleCount: geometry.triangleCount,
    uvChannels: geometry.uvChannels,
    materialSlots: geometry.materialSlots,
  };
}

function processSummary(command, result, marker) {
  return {
    roleType: command.roleType,
    executableName: basename(command.executablePath),
    argumentCount: command.argv.length,
    shell: command.shell,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    marker,
    stderrTail: result.stderr.length > 2000 ? result.stderr.slice(-2000) : result.stderr,
  };
}

// ---------------------------------------------------------------------------------------------
// Slot coverage
// ---------------------------------------------------------------------------------------------

/**
 * Decide which material slots the asset actually has, and prove the table covers
 * exactly those.
 *
 * A slot exists if the source declares a material or a primitive references one.
 * Declaring a binding for a slot that does not exist, or leaving a slot that does
 * exist unbound, is refused: either way the table describes a different asset
 * than the one on disk.
 */
function checkSlotCoverage(parsed, geometry, table) {
  const diagnostics = [];
  const materials = Array.isArray(parsed.document.materials) ? parsed.document.materials : [];
  const primitiveIndicesBySlot = new Map();
  for (const primitive of geometry.primitives) {
    if (primitive.materialIndex === null) {
      diagnostics.push(
        diagnostic(
          REBUILD_CODES.materialSlotUnassigned,
          'Error',
          `meshes[${primitive.meshIndex}].primitives[${primitive.primitiveIndex}] is not assigned to any material slot`,
        ),
      );
      continue;
    }
    const list = primitiveIndicesBySlot.get(primitive.materialIndex) ?? [];
    list.push(primitive.primitiveIndex);
    primitiveIndicesBySlot.set(primitive.materialIndex, list);
  }
  const existing = new Set();
  for (let index = 0; index < materials.length; index += 1) existing.add(index);
  for (const slotIndex of primitiveIndicesBySlot.keys()) {
    if (slotIndex >= materials.length) {
      diagnostics.push(
        diagnostic(
          REBUILD_CODES.materialSlotDangling,
          'Error',
          `a primitive references material slot ${slotIndex}, the source declares ${materials.length} material(s)`,
        ),
      );
      continue;
    }
    existing.add(slotIndex);
  }
  if (existing.size === 0) {
    diagnostics.push(
      diagnostic(REBUILD_CODES.sourceHasNoMaterialSlot, 'Error', 'the source asset declares no material slot to bind'),
    );
    return { diagnostics, primitiveIndicesBySlot, materials };
  }
  const declared = new Set(table.slots.map((slot) => slot.slotIndex));
  for (const slotIndex of [...existing].sort((left, right) => left - right)) {
    if (!declared.has(slotIndex)) {
      diagnostics.push(
        diagnostic(
          REBUILD_CODES.slotCoverageMismatch,
          'Error',
          `material slot ${slotIndex} exists in the asset but the binding table does not declare it`,
          { slotIndex, sourceMaterialName: materials[slotIndex] === undefined ? null : materials[slotIndex].name ?? null },
        ),
      );
    }
  }
  for (const slotIndex of [...declared].sort((left, right) => left - right)) {
    if (!existing.has(slotIndex)) {
      diagnostics.push(
        diagnostic(
          REBUILD_CODES.slotCoverageMismatch,
          'Error',
          `the binding table declares slot ${slotIndex} but the asset has no such material slot`,
          { slotIndex },
        ),
      );
    }
  }
  for (const slot of table.slots) {
    const sourceName = materials[slot.slotIndex] === undefined ? null : materials[slot.slotIndex].name ?? null;
    if (sourceName !== slot.materialName) {
      diagnostics.push(
        diagnostic(
          REBUILD_CODES.materialNameMismatch,
          'Error',
          `slot ${slot.slotIndex} is named ${JSON.stringify(sourceName)} in the asset, the table declares ${JSON.stringify(slot.materialName)}`,
          { slotIndex: slot.slotIndex, declaredName: slot.materialName, sourceName },
        ),
      );
    }
  }
  return { diagnostics, primitiveIndicesBySlot, materials };
}

// ---------------------------------------------------------------------------------------------
// Declared textures
// ---------------------------------------------------------------------------------------------

function checkUvChannels(table, geometry, primitiveIndicesBySlot) {
  const diagnostics = [];
  const availableBySlot = uvChannelsByMaterial(geometry);
  for (const slot of table.slots) {
    if (slot.modeType !== 'Textured') continue;
    const available = availableBySlot[slot.slotIndex] ?? [];
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const channel = slot.textures[channelType];
      if (channel === undefined) continue;
      if (!available.includes(channel.uvChannel)) {
        const availableText = available.length === 0 ? 'no UV set' : `TEXCOORD_${available.join(', TEXCOORD_')}`;
        diagnostics.push(
          diagnostic(
            REBUILD_CODES.missingUvChannel,
            'Error',
            `slot ${slot.slotIndex} (${slot.materialName}) binds ${channelType} to TEXCOORD_${channel.uvChannel}, ` +
              `but the mesh primitives of that slot only carry ${availableText}`,
            {
              slotIndex: slot.slotIndex,
              materialName: slot.materialName,
              channelType,
              uvChannel: channel.uvChannel,
              availableUvChannels: available,
              primitiveIndices: primitiveIndicesBySlot.get(slot.slotIndex) ?? [],
            },
          ),
        );
      }
    }
  }
  return diagnostics;
}

async function resolveDeclaredTextures(table, port) {
  const diagnostics = [];
  const images = [];
  const samplers = [];
  const samplerByKey = new Map();
  const resolved = new Map();
  for (const slot of table.slots) {
    if (slot.modeType !== 'Textured') continue;
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const channel = slot.textures[channelType];
      if (channel === undefined) continue;
      const answer = await resolveTexture(port, channel);
      if (answer.statusType !== 'Ok') {
        for (const entry of answer.diagnostics) {
          diagnostics.push({
            code: entry.code === 'TextureDigestMismatch' ? REBUILD_CODES.textureDigestMismatch : REBUILD_CODES.textureUnavailable,
            severityType: 'Error',
            message: entry.message,
            detail: { slotIndex: slot.slotIndex, materialName: slot.materialName, ...(entry.detail ?? {}) },
          });
        }
        continue;
      }
      const value = answer.value;
      const samplerKey = JSON.stringify(channel.sampler);
      let samplerIndex = samplerByKey.get(samplerKey);
      if (samplerIndex === undefined) {
        samplerIndex = samplers.length;
        samplers.push({ ...channel.sampler });
        samplerByKey.set(samplerKey, samplerIndex);
      }
      const imageIndex = images.length;
      images.push({
        logicalName: `slot${slot.slotIndex}_${channelType}`,
        mimeType: value.mimeType,
        bytes: value.bytes,
        contentDigest: value.contentDigest,
      });
      resolved.set(`${slot.slotIndex}:${channelType}`, {
        imageIndex,
        samplerIndex,
        uvChannel: channel.uvChannel,
        contentDigest: value.contentDigest,
        byteLength: value.byteLength,
        mimeType: value.mimeType,
        endpointId: value.endpointId,
        relativePath: value.relativePath,
      });
    }
  }
  return { diagnostics, images, samplers, resolved };
}

function buildPackMaterials(table, resolved) {
  return table.slots.map((slot) => {
    const material = {
      materialName: slot.materialName,
      modeType: slot.modeType,
      alphaModeType: slot.alphaModeType,
      alphaCutoff: slot.alphaCutoff,
      doubleSided: slot.doubleSided,
      baseColorFactor: slot.baseColorFactor,
      emissiveFactor: slot.emissiveFactor,
    };
    if (slot.modeType === 'SolidColor') {
      material.baseColorFactor = [...slot.solidColorFactor];
      material.metallicFactor = slot.metallic;
      material.roughnessFactor = slot.roughness;
      return material;
    }
    if (slot.metallicFactor !== undefined) material.metallicFactor = slot.metallicFactor;
    if (slot.roughnessFactor !== undefined) material.roughnessFactor = slot.roughnessFactor;
    material.textures = {};
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const channel = slot.textures[channelType];
      if (channel === undefined) continue;
      const entry = resolved.get(`${slot.slotIndex}:${channelType}`);
      const texture = { imageIndex: entry.imageIndex, samplerIndex: entry.samplerIndex, uvChannel: channel.uvChannel };
      if (channelType === 'Normal') texture.scale = channel.scale;
      if (channelType === 'Occlusion') texture.strength = channel.strength;
      material.textures[channelType] = texture;
    }
    return material;
  });
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

function readBackJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

async function runProcess(command, runner, options) {
  const result = normalizeProcessResult(
    await runner({
      roleType: command.roleType,
      executablePath: command.executablePath,
      argv: [...command.argv],
      cwd: command.workingDirectory ?? undefined,
      environment: options.environment,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    }),
    { roleType: command.roleType },
  );
  const marker = findMarker(result.stdout, command.roleType === 'NodeReadback' ? NODE_MARKER : BLENDER_MARKER);
  return { command, result, marker };
}

// ---------------------------------------------------------------------------------------------
// Verification helpers
// ---------------------------------------------------------------------------------------------

function recordLoss(losses, code, severityType, message, detail) {
  losses.push({ code, severityType, message, detail });
}

function near(left, right, epsilon = FACTOR_EPSILON) {
  return typeof left === 'number' && Math.abs(left - right) <= epsilon;
}

function vectorsNear(left, right, length, epsilon = FACTOR_EPSILON) {
  if (!Array.isArray(left)) return false;
  for (let index = 0; index < length; index += 1) {
    if (!near(left[index], right[index], epsilon)) return false;
  }
  return true;
}

function describeSampler(sampler) {
  if (sampler === null || sampler === undefined) return null;
  return {
    magFilter: sampler.magFilter ?? null,
    minFilter: sampler.minFilter ?? null,
    wrapS: sampler.wrapS ?? 10497,
    wrapT: sampler.wrapT ?? 10497,
  };
}

/**
 * The base colour a slot actually declares.
 *
 * A Textured slot carries `baseColorFactor`; a SolidColor slot carries the whole
 * colour in `solidColorFactor`. Comparing the textured field for a solid slot
 * would compare the default white, so the two are collapsed through here instead
 * of at each call site.
 */
function effectiveBaseColorFactor(slot) {
  return slot.modeType === 'SolidColor' ? slot.solidColorFactor : slot.baseColorFactor;
}

function samplersEqual(left, right) {
  const a = describeSampler(left);
  const b = describeSampler(right);
  if (a === null || b === null) return a === b;
  return a.magFilter === b.magFilter && a.minFilter === b.minFilter && a.wrapS === b.wrapS && a.wrapT === b.wrapT;
}

function finishLossReport(losses) {
  const counts = { error: 0, warning: 0 };
  for (const entry of losses) {
    if (entry.severityType === 'Error') counts.error += 1;
    else counts.warning += 1;
  }
  return {
    statusType: counts.error > 0 ? 'Blocked' : counts.warning > 0 ? 'Warning' : 'Clean',
    entries: losses,
    counts,
    blockingCodes: [...new Set(losses.filter((entry) => entry.severityType === 'Error').map((entry) => entry.code))],
  };
}

/** Compare one declared slot against what the independent process read from the file. */
function verifySlotAgainstContainer(slot, observation, losses, sourceRow) {
  if (observation === null || observation === undefined) {
    recordLoss(losses, REBUILD_CODES.materialSlotMissing, 'Error', `slot ${slot.slotIndex} (${slot.materialName}) is absent from the rebuilt container`, {
      slotIndex: slot.slotIndex,
      materialName: slot.materialName,
      observedBy: 'NodeReadback',
    });
    return;
  }
  if (observation.materialName !== slot.materialName) {
    recordLoss(
      losses,
      REBUILD_CODES.materialNameObservedMismatch,
      'Error',
      `slot ${slot.slotIndex} is named ${JSON.stringify(observation.materialName)} in the rebuilt container, the table declares ${JSON.stringify(slot.materialName)}`,
      { slotIndex: slot.slotIndex, declaredName: slot.materialName, observedName: observation.materialName, observedBy: 'NodeReadback' },
    );
  }
  const expectedAlphaMode = DECLARED_ALPHA_TO_GLTF[slot.alphaModeType];
  if (observation.alphaModeType !== expectedAlphaMode) {
    recordLoss(
      losses,
      REBUILD_CODES.alphaSemanticsLost,
      'Error',
      `slot ${slot.slotIndex} declares ${slot.alphaModeType} transparency, the rebuilt container carries ${observation.alphaModeType}`,
      {
        slotIndex: slot.slotIndex,
        materialName: slot.materialName,
        detailType: 'AlphaModeRegressed',
        expectedAlphaModeType: expectedAlphaMode,
        observedAlphaModeType: observation.alphaModeType,
        observedBy: 'NodeReadback',
      },
    );
  } else if (slot.alphaModeType === 'Mask' && !near(observation.alphaCutoff ?? -1, slot.alphaCutoff, 1e-9)) {
    recordLoss(
      losses,
      REBUILD_CODES.alphaSemanticsLost,
      'Error',
      `slot ${slot.slotIndex} declares alphaCutoff ${slot.alphaCutoff}, the rebuilt container carries ${observation.alphaCutoff}`,
      {
        slotIndex: slot.slotIndex,
        materialName: slot.materialName,
        detailType: 'AlphaCutoffDrifted',
        expectedAlphaCutoff: slot.alphaCutoff,
        observedAlphaCutoff: observation.alphaCutoff,
        observedBy: 'NodeReadback',
      },
    );
  }
  if (observation.doubleSided !== slot.doubleSided) {
    recordLoss(
      losses,
      REBUILD_CODES.doubleSidedLost,
      'Error',
      `slot ${slot.slotIndex} declares doubleSided=${slot.doubleSided}, the rebuilt container carries ${observation.doubleSided}`,
      { slotIndex: slot.slotIndex, expected: slot.doubleSided, observed: observation.doubleSided, observedBy: 'NodeReadback' },
    );
  }
  // For Opaque and Mask the importer routes alpha through the clip chain and not
  // through the factor, so only the RGB part of the factor is comparable there;
  // Blend keeps the alpha component as an actual multiplier.
  const declaredFactor = effectiveBaseColorFactor(slot);
  const factorLength = slot.alphaModeType === 'Blend' ? 4 : 3;
  if (!vectorsNear(observation.baseColorFactor, declaredFactor, factorLength)) {
    recordLoss(
      losses,
      REBUILD_CODES.baseColorFactorMismatch,
      'Error',
      `slot ${slot.slotIndex} baseColorFactor does not survive the rebuild`,
      { slotIndex: slot.slotIndex, expected: declaredFactor, observed: observation.baseColorFactor, observedBy: 'NodeReadback' },
    );
  }
  if (slot.modeType === 'SolidColor') {
    if (!near(observation.roughnessFactor ?? -1, slot.roughness) || !near(observation.metallicFactor ?? -1, slot.metallic)) {
      recordLoss(
        losses,
        REBUILD_CODES.metallicRoughnessMismatch,
        'Error',
        `slot ${slot.slotIndex} solid roughness/metallic does not survive the rebuild`,
        {
          slotIndex: slot.slotIndex,
          expected: { roughness: slot.roughness, metallic: slot.metallic },
          observed: { roughness: observation.roughnessFactor, metallic: observation.metallicFactor },
          observedBy: 'NodeReadback',
        },
      );
    }
  }
  const declaredChannels = slot.modeType === 'Textured' ? Object.keys(slot.textures) : [];
  for (const channelType of declaredChannels) {
    const channel = slot.textures[channelType];
    const observed = observation.textures[channelType];
    const row = sourceRow === undefined ? undefined : sourceRow.channels.find((entry) => entry.channelType === channelType);
    if (observed === undefined) {
      recordLoss(
        losses,
        REBUILD_CODES.textureChannelLost,
        'Error',
        `slot ${slot.slotIndex} ${channelType} texture is absent from the rebuilt container`,
        { slotIndex: slot.slotIndex, channelType, observedBy: 'NodeReadback' },
      );
      continue;
    }
    if (row !== undefined) {
      row.embeddedContentDigest = observed.contentDigest;
      row.embeddedImageIndex = observed.imageIndex;
      row.embeddedStorageType = observed.storageType;
      row.embeddedByteLength = observed.byteLength;
      row.digestVerified = observed.contentDigest === channel.contentDigest;
    }
    if (observed.contentDigest !== channel.contentDigest) {
      recordLoss(
        losses,
        REBUILD_CODES.textureDigestMismatch,
        'Error',
        `slot ${slot.slotIndex} ${channelType} embeds ${observed.contentDigest}, the table confirmed ${channel.contentDigest}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          declaredContentDigest: channel.contentDigest,
          observedContentDigest: observed.contentDigest,
          observedBy: 'NodeReadback',
        },
      );
    }
    if (observed.uvChannel !== channel.uvChannel) {
      recordLoss(
        losses,
        REBUILD_CODES.uvChannelLost,
        'Error',
        `slot ${slot.slotIndex} ${channelType} reads TEXCOORD_${observed.uvChannel}, the table declares TEXCOORD_${channel.uvChannel}`,
        { slotIndex: slot.slotIndex, channelType, expected: channel.uvChannel, observed: observed.uvChannel, observedBy: 'NodeReadback' },
      );
    }
    if (!samplersEqual(observed.sampler, channel.sampler)) {
      recordLoss(
        losses,
        REBUILD_CODES.samplerMismatch,
        'Error',
        `slot ${slot.slotIndex} ${channelType} sampler does not survive the rebuild`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          expected: describeSampler(channel.sampler),
          observed: describeSampler(observed.sampler),
          observedBy: 'NodeReadback',
        },
      );
    }
    if (channelType === 'Normal' && observed.scale !== undefined && !near(observed.scale, channel.scale)) {
      recordLoss(
        losses,
        REBUILD_CODES.normalMapLost,
        'Error',
        `slot ${slot.slotIndex} normal map scale is ${observed.scale}, the table declares ${channel.scale}`,
        { slotIndex: slot.slotIndex, expected: channel.scale, observed: observed.scale, observedBy: 'NodeReadback' },
      );
    }
  }
  for (const channelType of Object.keys(observation.textures)) {
    if (!declaredChannels.includes(channelType)) {
      recordLoss(
        losses,
        REBUILD_CODES.unexpectedTextureChannel,
        'Error',
        `slot ${slot.slotIndex} carries a ${channelType} texture the table never declared`,
        { slotIndex: slot.slotIndex, channelType, observedBy: 'NodeReadback' },
      );
    }
  }
}

function blenderColorSpaceType(textureEntry) {
  if (textureEntry.colorspaceIsData === true) return 'NonColor';
  if (textureEntry.colorspaceName === 'Non-Color' || textureEntry.colorspaceName === 'Raw') return 'NonColor';
  if (textureEntry.colorspaceName === 'sRGB') return 'sRGB';
  return textureEntry.colorspaceName ?? 'Unknown';
}

/** Compare one declared slot against what Blender itself reports. */
function verifySlotAgainstBlender(slot, material, losses, sourceRow) {
  if (material === null || material === undefined) {
    recordLoss(losses, REBUILD_CODES.materialSlotMissing, 'Error', `Blender did not import a material named ${JSON.stringify(slot.materialName)}`, {
      slotIndex: slot.slotIndex,
      materialName: slot.materialName,
      observedBy: 'Blender',
    });
    return;
  }
  sourceRow.blender = {
    materialName: material.materialName,
    doubleSided: material.doubleSided,
    alphaModeType: material.alphaModeType,
    alphaCutoff: material.alphaCutoff,
    surfaceRenderMethod: material.alpha.surfaceRenderMethod,
    legacyBlendMethod: material.alpha.legacyBlendMethod,
    alphaFactor: material.alpha.alphaFactor,
    alphaDerivationBasis: material.alpha.alphaDerivationBasis,
    baseColorFactor: material.baseColor.factor,
    baseColorFactorBasis: material.baseColor.factorBasis,
    metallic: material.principledFactors.metallic,
    roughness: material.principledFactors.roughness,
    normalMap: material.normalMap,
    textureCount: material.textures.length,
  };

  if (material.doubleSided !== slot.doubleSided) {
    recordLoss(
      losses,
      REBUILD_CODES.doubleSidedLost,
      'Error',
      `Blender reads doubleSided=${material.doubleSided} for slot ${slot.slotIndex}, the table declares ${slot.doubleSided}`,
      { slotIndex: slot.slotIndex, expected: slot.doubleSided, observed: material.doubleSided, observedBy: 'Blender' },
    );
  }
  if (material.alphaModeType !== slot.alphaModeType) {
    recordLoss(
      losses,
      REBUILD_CODES.alphaSemanticsLost,
      'Error',
      `Blender reads ${material.alphaModeType} transparency for slot ${slot.slotIndex}, the table declares ${slot.alphaModeType}`,
      {
        slotIndex: slot.slotIndex,
        materialName: slot.materialName,
        detailType: 'AlphaModeRegressed',
        expectedAlphaModeType: slot.alphaModeType,
        observedAlphaModeType: material.alphaModeType,
        surfaceRenderMethod: material.alpha.surfaceRenderMethod,
        observedBy: 'Blender',
      },
    );
  } else if (slot.alphaModeType === 'Mask' && !near(material.alphaCutoff ?? -1, slot.alphaCutoff, 1e-6)) {
    recordLoss(
      losses,
      REBUILD_CODES.alphaSemanticsLost,
      'Error',
      `Blender reads alphaCutoff ${material.alphaCutoff} for slot ${slot.slotIndex}, the table declares ${slot.alphaCutoff}`,
      {
        slotIndex: slot.slotIndex,
        materialName: slot.materialName,
        detailType: 'AlphaCutoffDrifted',
        expectedAlphaCutoff: slot.alphaCutoff,
        observedAlphaCutoff: material.alphaCutoff,
        observedBy: 'Blender',
      },
    );
  }
  if (slot.alphaModeType !== 'Opaque' && effectiveBaseColorFactor(slot)[3] !== 1) {
    const observedFactor = material.alpha.alphaFactor;
    if (observedFactor === null || !near(observedFactor, effectiveBaseColorFactor(slot)[3])) {
      recordLoss(
        losses,
        REBUILD_CODES.alphaSemanticsLost,
        'Error',
        `Blender reads alphaFactor ${observedFactor} for slot ${slot.slotIndex}, the table declares ${effectiveBaseColorFactor(slot)[3]}`,
        {
          slotIndex: slot.slotIndex,
          detailType: 'AlphaFactorDrifted',
          expectedAlphaFactor: effectiveBaseColorFactor(slot)[3],
          observedAlphaFactor: observedFactor,
          observedBy: 'Blender',
        },
      );
    }
  }

  // The importer proves "white base colour factor" by *not* building a factor
  // node; every other factor lives in the Color Factor mix node's B input.
  const expectedRgb = effectiveBaseColorFactor(slot).slice(0, 3);
  const observedRgb = material.baseColor.factor === null ? [1, 1, 1] : material.baseColor.factor.slice(0, 3);
  if (!vectorsNear(observedRgb, expectedRgb, 3, 1e-4)) {
    recordLoss(
      losses,
      REBUILD_CODES.baseColorFactorMismatch,
      'Error',
      `Blender reads base colour ${observedRgb.join(', ')} for slot ${slot.slotIndex}, the table declares ${expectedRgb.join(', ')}`,
      { slotIndex: slot.slotIndex, expected: expectedRgb, observed: observedRgb, observedBy: 'Blender' },
    );
  }
  if (slot.modeType === 'SolidColor') {
    const metallic = material.principledFactors.metallic;
    const roughness = material.principledFactors.roughness;
    if (metallic === null || roughness === null || !near(metallic, slot.metallic, 1e-4) || !near(roughness, slot.roughness, 1e-4)) {
      recordLoss(
        losses,
        REBUILD_CODES.metallicRoughnessMismatch,
        'Error',
        `Blender reads roughness ${roughness} / metallic ${metallic} for slot ${slot.slotIndex}, the table declares ${slot.roughness} / ${slot.metallic}`,
        {
          slotIndex: slot.slotIndex,
          expected: { roughness: slot.roughness, metallic: slot.metallic },
          observed: { roughness, metallic },
          observedBy: 'Blender',
        },
      );
    }
  }

  const declaredChannels = slot.modeType === 'Textured' ? Object.keys(slot.textures) : [];
  const observedByChannel = new Map(material.textures.map((entry) => [entry.channelType, entry]));
  for (const channelType of declaredChannels) {
    const channel = slot.textures[channelType];
    const observed = observedByChannel.get(channelType);
    const row = sourceRow === undefined ? undefined : sourceRow.channels.find((entry) => entry.channelType === channelType);
    if (observed === undefined) {
      recordLoss(
        losses,
        REBUILD_CODES.textureChannelLost,
        'Error',
        `Blender found no ${channelType} texture node for slot ${slot.slotIndex}`,
        { slotIndex: slot.slotIndex, channelType, observedBy: 'Blender' },
      );
      continue;
    }
    if (row !== undefined) {
      row.blender = {
        imageName: observed.imageName,
        contentSha256: observed.contentSha256,
        colorspaceName: observed.colorspaceName,
        colorspaceIsData: observed.colorspaceIsData,
        colorSpaceType: blenderColorSpaceType(observed),
        interpolation: observed.interpolation,
        extension: observed.extension,
        uvChannel: observed.uvChannel,
        uvChannelBasis: observed.uvChannelBasis,
        nodeLabel: observed.nodeLabel,
        digestVerified: observed.contentSha256 === channel.contentDigest,
      };
    }
    if (observed.contentSha256 !== channel.contentDigest) {
      recordLoss(
        losses,
        REBUILD_CODES.textureDigestMismatch,
        'Error',
        `Blender holds ${observed.contentSha256} for slot ${slot.slotIndex} ${channelType}, the table confirmed ${channel.contentDigest}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          declaredContentDigest: channel.contentDigest,
          observedContentDigest: observed.contentSha256,
          observedBy: 'Blender',
        },
      );
    }
    const observedColorSpaceType = blenderColorSpaceType(observed);
    if (observedColorSpaceType !== channel.colorSpaceType) {
      recordLoss(
        losses,
        REBUILD_CODES.colorSpaceLost,
        'Error',
        `Blender assigned colour space ${observedColorSpaceType} to slot ${slot.slotIndex} ${channelType}, the table declares ${channel.colorSpaceType}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          expectedColorSpaceType: channel.colorSpaceType,
          observedColorSpaceType,
          observedColorspaceName: observed.colorspaceName,
          observedBy: 'Blender',
        },
      );
    }
    const predicted = channel.blenderSamplerView;
    if (observed.interpolation !== predicted.interpolationType) {
      recordLoss(
        losses,
        REBUILD_CODES.samplerMismatch,
        'Error',
        `Blender reads interpolation ${observed.interpolation} for slot ${slot.slotIndex} ${channelType}, the declaration predicts ${predicted.interpolationType}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          expected: predicted.interpolationType,
          observed: observed.interpolation,
          observedBy: 'Blender',
        },
      );
    }
    if (observed.extension !== predicted.extensionType) {
      recordLoss(
        losses,
        REBUILD_CODES.samplerMismatch,
        'Error',
        `Blender reads extension ${observed.extension} for slot ${slot.slotIndex} ${channelType}, the declaration predicts ${predicted.extensionType}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          expected: predicted.extensionType,
          observed: observed.extension,
          observedBy: 'Blender',
        },
      );
    }
    if (observed.uvChannel !== channel.uvChannel) {
      recordLoss(
        losses,
        REBUILD_CODES.uvChannelLost,
        'Error',
        `Blender reads TEXCOORD_${observed.uvChannel} for slot ${slot.slotIndex} ${channelType}, the table declares TEXCOORD_${channel.uvChannel}`,
        {
          slotIndex: slot.slotIndex,
          channelType,
          expected: channel.uvChannel,
          observed: observed.uvChannel,
          observedBasis: observed.uvChannelBasis,
          observedBy: 'Blender',
        },
      );
    }
  }
  if (declaredChannels.includes('Normal')) {
    const normalMap = material.normalMap;
    if (normalMap === null || normalMap.present !== true || normalMap.colorInputLinked !== true) {
      recordLoss(
        losses,
        REBUILD_CODES.normalMapLost,
        'Error',
        `Blender did not connect a normal map for slot ${slot.slotIndex}`,
        { slotIndex: slot.slotIndex, detailType: 'NormalMapDisconnected', observed: normalMap, observedBy: 'Blender' },
      );
    } else {
      const channel = slot.textures.Normal;
      if (normalMap.strength !== null && !near(normalMap.strength, channel.scale, 1e-4)) {
        recordLoss(
          losses,
          REBUILD_CODES.normalMapLost,
          'Error',
          `Blender reads normal map strength ${normalMap.strength} for slot ${slot.slotIndex}, the table declares ${channel.scale}`,
          { slotIndex: slot.slotIndex, detailType: 'NormalScaleDrifted', expected: channel.scale, observed: normalMap.strength, observedBy: 'Blender' },
        );
      }
    }
  }
  for (const channelType of observedByChannel.keys()) {
    if (!declaredChannels.includes(channelType)) {
      recordLoss(
        losses,
        REBUILD_CODES.unexpectedTextureChannel,
        'Error',
        `Blender sees a ${channelType} texture on slot ${slot.slotIndex} that the table never declared`,
        { slotIndex: slot.slotIndex, channelType, observedBy: 'Blender' },
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Result assembly
// ---------------------------------------------------------------------------------------------

function buildSourceTable(table, resolved) {
  return table.slots.map((slot) => {
    const row = {
      slotIndex: slot.slotIndex,
      materialName: slot.materialName,
      modeType: slot.modeType,
      alphaModeType: slot.alphaModeType,
      alphaCutoff: slot.alphaCutoff,
      doubleSided: slot.doubleSided,
      baseColorFactor: effectiveBaseColorFactor(slot),
      channels: [],
      blender: null,
    };
    if (slot.modeType === 'SolidColor') {
      row.solidColorFactor = slot.solidColorFactor;
      row.roughness = slot.roughness;
      row.metallic = slot.metallic;
      return row;
    }
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const channel = slot.textures[channelType];
      if (channel === undefined) continue;
      const entry = resolved.get(`${slot.slotIndex}:${channelType}`);
      row.channels.push({
        channelType,
        gltfField: CHANNEL_GLTF_FIELDS[channelType],
        assetId: channel.assetId,
        declaredContentDigest: channel.contentDigest,
        embeddedContentDigest: null,
        digestVerified: false,
        endpointId: channel.sourceOrigin.endpointId,
        relativePath: channel.sourceOrigin.relativePath,
        displayName: channel.displayName,
        colorSpaceType: channel.colorSpaceType,
        colorSpaceVerificationType: 'DeclaredByChannel',
        uvChannel: channel.uvChannel,
        sampler: describeSampler(channel.sampler),
        blenderSamplerPrediction: channel.blenderSamplerView,
        imageIndex: entry === undefined ? null : entry.imageIndex,
        byteLength: entry === undefined ? 0 : entry.byteLength,
        mimeType: entry === undefined ? null : entry.mimeType,
        embeddedImageIndex: null,
        embeddedStorageType: null,
        embeddedByteLength: null,
        blender: null,
      });
    }
    return row;
  });
}

function emptyResult(statusType, validated) {
  return {
    statusType,
    code: null,
    diagnostics: [],
    bindingTableDigest: validated === null ? null : validated.digest,
    bindingTable: validated === null ? null : validated.value,
    unresolvedCandidates: [],
    source: null,
    geometry: null,
    packed: null,
    verification: { statusType: 'NotRun', geometry: null, slots: [], nodeReadback: null, blenderReadback: null },
    sourceTable: [],
    semanticLossReport: { statusType: 'Clean', entries: [], counts: { error: 0, warning: 0 }, blockingCodes: [] },
    processes: [],
  };
}

async function executeReadback(context) {
  const { sourcePath, packedPath, table, workDirectory, epsilon, readback, processes, sourceRows } = context;
  const losses = [];
  const verification = { statusType: 'NotRun', geometry: null, slots: [], nodeReadback: null, blenderReadback: null };

  // 1. Declaration level losses are known before any process runs.
  for (const slot of table.slots) {
    if (slot.modeType !== 'Textured') continue;
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const channel = slot.textures[channelType];
      if (channel === undefined) continue;
      for (const lossCode of channel.blenderSamplerView.lossCodes) {
        recordLoss(
          losses,
          REBUILD_CODES.samplerSettingsCollapsed,
          'Warning',
          `slot ${slot.slotIndex} ${channelType} declares a sampler Blender cannot hold verbatim (${lossCode}); ` +
            `the readback compares the collapsed form ${channel.blenderSamplerView.interpolationType}/${channel.blenderSamplerView.extensionType}`,
          {
            slotIndex: slot.slotIndex,
            channelType,
            detailType: lossCode,
            declared: channel.blenderSamplerView.declared,
            collapsedView: {
              interpolationType: channel.blenderSamplerView.interpolationType,
              extensionType: channel.blenderSamplerView.extensionType,
            },
            observedBy: 'Declaration',
          },
        );
      }
    }
  }

  // 2. The mandatory independent Node readback.
  const jobPath = join(workDirectory, 'readback-node-job.json');
  const nodeReportPath = join(workDirectory, 'readback-node-report.json');
  writeFileSync(
    jobPath,
    `${JSON.stringify(
      { jobVersion: READBACK_JOB_VERSION, sourceGlbPath: sourcePath, packedGlbPath: packedPath, epsilon, reportPath: nodeReportPath },
      null,
      2,
    )}\n`,
  );
  const nodeCommand = buildNodeReadbackCommand({
    executablePath: readback.nodeExecutable,
    scriptPath: readback.nodeScriptPath,
    jobPath,
  });
  const nodeRun = await runProcess(nodeCommand, readback.processRunner, readback);
  processes.push(processSummary(nodeCommand, nodeRun.result, nodeRun.marker));
  const nodeReport = readBackJson(nodeReportPath);
  verification.nodeReadback = { reportPath: nodeReportPath, marker: nodeRun.marker, report: nodeReport };
  if (nodeReport === null) {
    recordLoss(losses, REBUILD_CODES.readbackReportMissing, 'Error', 'the independent Node readback process produced no report', {
      exitCode: nodeRun.result.exitCode,
      stderrTail: nodeRun.result.stderr.slice(-2000),
    });
    return { losses, verification };
  }
  if (nodeReport.statusType !== 'Observed' || nodeRun.result.exitCode !== 0) {
    recordLoss(
      losses,
      REBUILD_CODES.readbackProcessFailed,
      'Error',
      `the independent Node readback process reported ${nodeReport.statusType} (exit ${nodeRun.result.exitCode})`,
      {
        exitCode: nodeRun.result.exitCode,
        diagnosticCodes: (nodeReport.diagnostics ?? []).map((entry) => entry.code),
        stderrTail: nodeRun.result.stderr.slice(-2000),
      },
    );
    return { losses, verification };
  }

  // 3. Geometry: the decoded triangle streams of source and rebuild must agree.
  const comparison = nodeReport.geometryComparison;
  verification.geometry = comparison;
  if (comparison === null || comparison === undefined || comparison.geometryEquivalent !== true) {
    recordLoss(
      losses,
      REBUILD_CODES.geometryNotEquivalent,
      'Error',
      'the rebuilt asset does not decode to the same triangle geometry as the source asset',
      {
        epsilon,
        differenceCount: comparison === null || comparison === undefined ? null : comparison.differenceCount,
        differences: comparison === null || comparison === undefined ? [] : comparison.differences,
        observedBy: 'NodeReadback',
      },
    );
  }

  // 4. Per slot, per channel: what the container carries.
  const observedMaterials = (nodeReport.packed && nodeReport.packed.materials) || [];
  for (const slot of table.slots) {
    const observation = observedMaterials[slot.slotIndex] ?? null;
    const row = sourceRows.find((entry) => entry.slotIndex === slot.slotIndex);
    verifySlotAgainstContainer(slot, observation, losses, row);
    verification.slots.push({
      slotIndex: slot.slotIndex,
      materialName: slot.materialName,
      modeType: slot.modeType,
      observedAlphaModeType: observation === null ? null : observation.alphaModeType,
      observedAlphaCutoff: observation === null ? null : observation.alphaCutoff,
      observedDoubleSided: observation === null ? null : observation.doubleSided,
      observedChannels: observation === null ? [] : Object.keys(observation.textures),
      blenderVerified: false,
    });
  }

  // 5. Optional but mandatory when a real Blender was supplied.
  if (readback.blenderPath === null) {
    recordLoss(
      losses,
      REBUILD_CODES.blenderReadbackSkipped,
      'Warning',
      'no Blender executable was supplied, so the transparency, colour space and sampler evidence comes from the container only',
      { observedBy: 'Declaration' },
    );
    return { losses, verification };
  }

  const projectPath = join(workDirectory, 'packed-project.blend');
  if (readback.writeBlenderProject) {
    const packageCommand = buildBlenderCommand({
      roleType: 'Package',
      executablePath: readback.blenderPath,
      scriptPath: readback.blenderScriptPath,
      arguments: ['package', packedPath, projectPath],
    });
    const packageRun = await runProcess(packageCommand, readback.processRunner, readback);
    processes.push(processSummary(packageCommand, packageRun.result, packageRun.marker));
    if (packageRun.result.exitCode !== 0 || packageRun.marker === null || packageRun.marker.statusType !== 'Packaged') {
      recordLoss(
        losses,
        REBUILD_CODES.blenderFailed,
        'Error',
        `the Blender packaging process failed (exit ${packageRun.result.exitCode})`,
        { stageType: 'Package', stderrTail: packageRun.result.stderr.slice(-2000), marker: packageRun.marker },
      );
      verification.blenderReadback = { projectPath: null, reportPath: null, marker: packageRun.marker, report: null };
      return { losses, verification };
    }
  }

  const readTarget = readback.writeBlenderProject ? projectPath : packedPath;
  const blenderReportPath = join(workDirectory, 'readback-blender-report.json');
  const readbackCommand = buildBlenderCommand({
    roleType: 'Readback',
    executablePath: readback.blenderPath,
    scriptPath: readback.blenderScriptPath,
    arguments: ['readback', readTarget, blenderReportPath],
  });
  const readbackRun = await runProcess(readbackCommand, readback.processRunner, readback);
  processes.push(processSummary(readbackCommand, readbackRun.result, readbackRun.marker));
  const blenderReport = readBackJson(blenderReportPath);
  verification.blenderReadback = {
    projectPath: readback.writeBlenderProject ? projectPath : null,
    reportPath: blenderReportPath,
    sourceType: readback.writeBlenderProject ? 'Blend' : 'Gltf',
    marker: readbackRun.marker,
    report: blenderReport,
  };
  if (blenderReport === null || readbackRun.result.exitCode !== 0 || blenderReport.statusType !== 'Read') {
    recordLoss(
      losses,
      REBUILD_CODES.blenderFailed,
      'Error',
      `the Blender readback process failed (exit ${readbackRun.result.exitCode})`,
      {
        stageType: 'Readback',
        stderrTail: readbackRun.result.stderr.slice(-2000),
        marker: readbackRun.marker,
        reportPresent: blenderReport !== null,
      },
    );
    return { losses, verification };
  }
  for (const slot of table.slots) {
    const material = blenderReport.materials.find((entry) => entry.materialName === slot.materialName) ?? null;
    const row = sourceRows.find((entry) => entry.slotIndex === slot.slotIndex);
    verifySlotAgainstBlender(slot, material, losses, row);
    const verificationRow = verification.slots.find((entry) => entry.slotIndex === slot.slotIndex);
    if (verificationRow !== undefined) {
      verificationRow.blenderVerified = material !== null;
      verificationRow.blenderAlphaModeType = material === null ? null : material.alphaModeType;
      verificationRow.blenderAlphaCutoff = material === null ? null : material.alphaCutoff;
      verificationRow.blenderSurfaceRenderMethod = material === null ? null : material.alpha.surfaceRenderMethod;
    }
  }
  return { losses, verification };
}

function normalizeReadbackOptions(options) {
  const readback = isPlainObject(options.readback) ? { ...options.readback } : {};
  const blenderPath = readback.blenderPath ?? null;
  if (blenderPath !== null && (typeof blenderPath !== 'string' || !isAbsolute(blenderPath))) {
    throw new RebuildError('ReadbackBlenderPath', 'readback.blenderPath must be an absolute executable path when present');
  }
  const nodeExecutable = readback.nodeExecutable ?? process.execPath;
  if (typeof nodeExecutable !== 'string' || !isAbsolute(nodeExecutable)) {
    throw new RebuildError('ReadbackNodePath', 'readback.nodeExecutable must be an absolute executable path');
  }
  const timeoutMs = readback.timeoutMs ?? 300000;
  return {
    nodeExecutable,
    nodeScriptPath: readback.nodeScriptPath ?? join(import.meta.dirname, 'scripts', 'readback_glb.mjs'),
    blenderScriptPath: readback.blenderScriptPath ?? join(import.meta.dirname, 'scripts', 'readback_asset.py'),
    blenderPath: blenderPath === null ? null : resolve(blenderPath),
    writeBlenderProject: readback.writeBlenderProject !== false,
    timeoutMs,
    environment: readback.environment ?? undefined,
    signal: readback.signal ?? undefined,
    processRunner: readback.processRunner ?? createNodeProcessRunner({ timeoutMs }),
  };
}

// ---------------------------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------------------------

/**
 * Rebuild one asset's material bindings.
 *
 * Returns a structured result in every case; the only things that throw are
 * programming errors in the call itself (a missing required option, a malformed
 * `readback` object). Anything that is a fact about the asset, the table or the
 * environment is a diagnostic.
 */
export async function rebuildMaterialBindings(options) {
  if (!isPlainObject(options)) throw new RebuildError('Options', 'rebuildMaterialBindings expects an options object');

  const tableResult = validateBindingTable(options.bindingTable);
  const result = emptyResult('Rejected', tableResult.statusType === 'Ok' ? tableResult : null);
  result.diagnostics = [...tableResult.diagnostics];
  if (tableResult.statusType === 'Unresolved') {
    result.statusType = 'Unresolved';
    result.code = tableResult.diagnostics[0].code;
    result.unresolvedCandidates = tableResult.unresolvedCandidates;
    result.semanticLossReport = finishLossReport(
      tableResult.diagnostics.map((entry) => ({
        code: entry.code,
        severityType: 'Error',
        message: entry.message,
        detail: entry.detail ?? { path: entry.path },
      })),
    );
    return result;
  }
  if (tableResult.statusType !== 'Ok') {
    result.code = REBUILD_CODES.boundTableRejected;
    result.semanticLossReport = finishLossReport(
      tableResult.diagnostics.map((entry) => ({
        code: entry.code,
        severityType: 'Error',
        message: entry.message,
        detail: { path: entry.path },
      })),
    );
    return result;
  }
  const table = tableResult.value;

  let sourceBytes;
  let sourcePath = null;
  if (typeof options.sourceGlbPath === 'string' && options.sourceGlbPath.length > 0) {
    sourcePath = resolve(options.sourceGlbPath);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      result.code = REBUILD_CODES.sourceMissing;
      result.diagnostics.push(diagnostic(REBUILD_CODES.sourceMissing, 'Error', `the source asset ${basename(sourcePath)} does not exist`));
      return result;
    }
    sourceBytes = new Uint8Array(readFileSync(sourcePath));
  } else if (options.sourceGlbBytes instanceof Uint8Array) {
    sourceBytes = options.sourceGlbBytes;
  } else {
    result.code = REBUILD_CODES.sourceMissing;
    result.diagnostics.push(diagnostic(REBUILD_CODES.sourceMissing, 'Error', 'sourceGlbPath or sourceGlbBytes is required'));
    return result;
  }

  let parsed;
  let geometry;
  try {
    parsed = parseGlb(sourceBytes);
    geometry = decodeDocumentGeometry(parsed);
  } catch (error) {
    result.code = REBUILD_CODES.sourceNotGlb;
    result.diagnostics.push(diagnostic(REBUILD_CODES.sourceNotGlb, 'Error', `the source asset is not a readable GLB: ${error.message}`));
    return result;
  }
  result.source = {
    path: sourcePath,
    contentDigest: parsed.contentDigest,
    byteLength: parsed.byteLength,
    unchanged: true,
    digestAfter: parsed.contentDigest,
    geometry: geometrySummary(geometry),
  };

  const coverage = checkSlotCoverage(parsed, geometry, table);
  const uvDiagnostics = checkUvChannels(table, geometry, coverage.primitiveIndicesBySlot);
  if (coverage.diagnostics.length > 0 || uvDiagnostics.length > 0) {
    result.diagnostics.push(...coverage.diagnostics, ...uvDiagnostics);
    result.code = (coverage.diagnostics[0] ?? uvDiagnostics[0]).code;
    result.semanticLossReport = finishLossReport(
      [...coverage.diagnostics, ...uvDiagnostics].map((entry) => ({
        code: entry.code,
        severityType: 'Error',
        message: entry.message,
        detail: entry.detail ?? {},
      })),
    );
    return result;
  }

  const outputDirectory = options.outputDirectory;
  if (typeof outputDirectory !== 'string' || !isAbsolute(outputDirectory)) {
    throw new RebuildError('OutputDirectory', 'outputDirectory must be an absolute path');
  }
  const packedPath = join(resolve(outputDirectory), options.outputFileName ?? 'packed.glb');
  if (sourcePath !== null && resolve(packedPath) === sourcePath) {
    result.code = REBUILD_CODES.outputOverlapsSource;
    result.diagnostics.push(diagnostic(REBUILD_CODES.outputOverlapsSource, 'Error', 'the rebuild target is the source asset itself'));
    return result;
  }
  if (existsSync(packedPath) && options.overwrite !== true) {
    result.code = REBUILD_CODES.outputExists;
    result.diagnostics.push(diagnostic(REBUILD_CODES.outputExists, 'Error', 'the rebuild target already exists; a rebuild never overwrites'));
    return result;
  }

  const texturePlan = await resolveDeclaredTextures(table, options.texturePort ?? null);
  if (texturePlan.diagnostics.length > 0) {
    result.diagnostics.push(...texturePlan.diagnostics);
    result.code = texturePlan.diagnostics[0].code;
    result.semanticLossReport = finishLossReport(
      texturePlan.diagnostics.map((entry) => ({
        code: entry.code,
        severityType: 'Error',
        message: entry.message,
        detail: entry.detail ?? {},
      })),
    );
    return result;
  }

  let packed;
  try {
    packed = packGlb({
      source: parsed,
      images: texturePlan.images,
      samplers: texturePlan.samplers,
      materials: buildPackMaterials(table, texturePlan.resolved),
    });
  } catch (error) {
    result.code = REBUILD_CODES.packFailed;
    result.diagnostics.push(diagnostic(REBUILD_CODES.packFailed, 'Error', `the GLB writer refused the declaration: ${error.message}`));
    return result;
  }

  mkdirSync(resolve(outputDirectory), { recursive: true });
  writeFileSync(packedPath, packed.bytes);

  // The independent readback opens the source from disk, so a bytes-only source
  // is materialised once inside the isolated output. It is a copy; the caller's
  // bytes and the original file are never touched.
  let readbackSourcePath = sourcePath;
  if (readbackSourcePath === null) {
    readbackSourcePath = join(resolve(outputDirectory), 'source-copy.glb');
    writeFileSync(readbackSourcePath, sourceBytes);
  }

  const readback = normalizeReadbackOptions(options);
  const processes = [];
  const sourceRows = buildSourceTable(table, texturePlan.resolved);
  const outcome = await executeReadback({
    sourcePath: readbackSourcePath,
    packedPath,
    table,
    workDirectory: resolve(outputDirectory),
    epsilon: options.epsilon ?? DEFAULT_GEOMETRY_EPSILON,
    readback,
    processes,
    sourceRows,
  });

  let unchanged = true;
  let digestAfter = parsed.contentDigest;
  if (sourcePath !== null) {
    digestAfter = `sha256:${createHash('sha256').update(readFileSync(sourcePath)).digest('hex')}`;
    unchanged = digestAfter === parsed.contentDigest;
    if (!unchanged) {
      recordLoss(outcome.losses, REBUILD_CODES.sourceMutated, 'Error', 'the source asset changed while it was being rebuilt', {
        before: parsed.contentDigest,
        after: digestAfter,
      });
    }
  }

  const lossReport = finishLossReport(outcome.losses);
  outcome.verification.statusType = lossReport.statusType === 'Blocked' ? 'Failed' : 'Verified';
  return {
    statusType: lossReport.statusType === 'Blocked' ? 'Failed' : 'Rebuilt',
    code: lossReport.statusType === 'Blocked' ? lossReport.blockingCodes[0] : null,
    diagnostics: result.diagnostics,
    bindingTableDigest: tableResult.digest,
    bindingTable: table,
    unresolvedCandidates: [],
    source: { ...result.source, digestAfter, unchanged },
    geometry: geometrySummary(geometry),
    packed: {
      path: packedPath,
      contentDigest: packed.contentDigest,
      byteLength: packed.byteLength,
      binaryByteLength: packed.binaryByteLength,
      materialCount: packed.materials.length,
      images: packed.images,
      textures: packed.textures,
      samplers: packed.samplers,
      materialIndexByName: Object.fromEntries(packed.materials.map((entry) => [entry.materialName, entry.materialIndex])),
    },
    verification: outcome.verification,
    sourceTable: sourceRows,
    semanticLossReport: lossReport,
    processes,
  };
}

/**
 * Verify an already written pair of files.
 *
 * `rebuildMaterialBindings` calls this internally; it is exported because a host
 * may want to re-verify a file it produced earlier — and because the C17 suite
 * proves that a *tampered* rebuild is caught by the same path that certified the
 * good one.
 */
export async function verifyPackedAsset(options) {
  if (!isPlainObject(options)) throw new RebuildError('Options', 'verifyPackedAsset expects an options object');
  const tableResult = validateBindingTable(options.bindingTable);
  if (tableResult.statusType !== 'Ok') {
    return {
      statusType: 'Rejected',
      code: tableResult.statusType === 'Unresolved' ? tableResult.diagnostics[0].code : REBUILD_CODES.boundTableRejected,
      diagnostics: tableResult.diagnostics,
      unresolvedCandidates: tableResult.unresolvedCandidates,
      verification: { statusType: 'NotRun', geometry: null, slots: [], nodeReadback: null, blenderReadback: null },
      sourceTable: [],
      semanticLossReport: finishLossReport(
        tableResult.diagnostics.map((entry) => ({
          code: entry.code,
          severityType: 'Error',
          message: entry.message,
          detail: entry.detail ?? { path: entry.path },
        })),
      ),
      processes: [],
    };
  }
  const table = tableResult.value;
  if (typeof options.sourceGlbPath !== 'string' || !isAbsolute(options.sourceGlbPath)) {
    throw new RebuildError('SourcePath', 'sourceGlbPath must be an absolute path');
  }
  if (typeof options.packedGlbPath !== 'string' || !isAbsolute(options.packedGlbPath)) {
    throw new RebuildError('PackedPath', 'packedGlbPath must be an absolute path');
  }
  const parsed = parseGlb(new Uint8Array(readFileSync(options.sourceGlbPath)));
  const geometry = decodeDocumentGeometry(parsed);
  const coverage = checkSlotCoverage(parsed, geometry, table);
  if (coverage.diagnostics.length > 0) {
    return {
      statusType: 'Rejected',
      code: coverage.diagnostics[0].code,
      diagnostics: coverage.diagnostics,
      verification: { statusType: 'NotRun', geometry: null, slots: [], nodeReadback: null, blenderReadback: null },
      sourceTable: [],
      semanticLossReport: finishLossReport(
        coverage.diagnostics.map((entry) => ({
          code: entry.code,
          severityType: 'Error',
          message: entry.message,
          detail: entry.detail ?? {},
        })),
      ),
      processes: [],
    };
  }

  let workDirectory = options.workDirectory ?? null;
  let ownedDirectory = false;
  if (workDirectory === null) {
    workDirectory = mkdtempSync(join(tmpdir(), 'c17-readback-'));
    ownedDirectory = true;
  }
  mkdirSync(workDirectory, { recursive: true });
  const readback = normalizeReadbackOptions(options);
  const processes = [];
  const sourceRows = buildSourceTable(table, new Map());
  try {
    const outcome = await executeReadback({
      sourcePath: resolve(options.sourceGlbPath),
      packedPath: resolve(options.packedGlbPath),
      table,
      workDirectory,
      epsilon: options.epsilon ?? DEFAULT_GEOMETRY_EPSILON,
      readback,
      processes,
      sourceRows,
    });
    const lossReport = finishLossReport(outcome.losses);
    outcome.verification.statusType = lossReport.statusType === 'Blocked' ? 'Failed' : 'Verified';
    return {
      statusType: lossReport.statusType === 'Blocked' ? 'Failed' : 'Verified',
      code: lossReport.statusType === 'Blocked' ? lossReport.blockingCodes[0] : null,
      diagnostics: [],
      bindingTableDigest: tableResult.digest,
      verification: outcome.verification,
      sourceTable: sourceRows,
      semanticLossReport: lossReport,
      processes,
    };
  } finally {
    if (ownedDirectory) rmSync(workDirectory, { recursive: true, force: true });
  }
}
