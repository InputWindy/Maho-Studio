// C17 — the explicit material binding table.
//
// This module owns exactly one idea: **a material slot is bound because a human
// or a host wrote it down, never because the compiler found something that
// looked like it fit.** Everything else follows from that:
//
//   * a `Textured` slot must name, per channel, the asset identity, the content
//     digest, the logical origin, the colour space, the UV channel and the
//     sampler — six independent facts, none of which can be inferred from a
//     file name;
//   * a `SolidColor` slot must declare its colour, roughness and metallic, and
//     may not declare a texture at all, so "the texture was missing so the
//     compiler used a default colour" cannot be represented here;
//   * a channel that the caller could not resolve may carry the *candidates* it
//     found. Those candidates are returned to the caller verbatim, with the
//     objective basis that distinguishes them, and the table is reported as
//     unresolved. There is deliberately no function in this module that picks
//     one.
//
// The colour space of a glTF texture is not stored in the file: it is implied by
// the channel the texture is bound to (base colour and emissive are sRGB, normal
// and metallic-roughness and occlusion are linear data). `channelColorSpace`
// states that implication once, and the validator rejects a declaration that
// contradicts it instead of silently correcting it.

import { DIGEST_REGEX, ID_REGEX, canonicalDigest } from '../../../sdk/index.mjs';
import { SAMPLER_FILTER_CODES, SAMPLER_WRAP_CODES } from './glb_codec.mjs';

export const BINDING_TABLE_VERSION = 1;
export const BINDING_TABLE_SCHEMA = 'maho.asset-compiler.material-binding-table/1';

export const MODE_TYPES = Object.freeze(['Textured', 'SolidColor']);
export const ALPHA_MODE_TYPES = Object.freeze(['Opaque', 'Mask', 'Blend']);
export const COLOR_SPACE_TYPES = Object.freeze(['sRGB', 'NonColor']);
export const TEXTURE_CHANNEL_TYPES = Object.freeze(['BaseColor', 'Normal', 'MetallicRoughness', 'Occlusion', 'Emissive']);

/** The colour space each channel implies, by the glTF convention. */
export const CHANNEL_COLOR_SPACES = Object.freeze({
  BaseColor: 'sRGB',
  Emissive: 'sRGB',
  Normal: 'NonColor',
  MetallicRoughness: 'NonColor',
  Occlusion: 'NonColor',
});

/** The glTF material field each channel is written to. */
export const CHANNEL_GLTF_FIELDS = Object.freeze({
  BaseColor: 'pbrMetallicRoughness.baseColorTexture',
  MetallicRoughness: 'pbrMetallicRoughness.metallicRoughnessTexture',
  Normal: 'normalTexture',
  Occlusion: 'occlusionTexture',
  Emissive: 'emissiveTexture',
});

export const SAMPLER_FIELDS = Object.freeze(['magFilter', 'minFilter', 'wrapS', 'wrapT']);
const MIPMAP_FILTERS = Object.freeze([9984, 9985, 9986, 9987]);

export class BindingSchemaError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'BindingSchemaError';
    this.code = code;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUnitNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isUnitTriple(value) {
  return Array.isArray(value) && value.length === 3 && value.every(isUnitNumber);
}

function isUnitQuad(value) {
  return Array.isArray(value) && value.length === 4 && value.every(isUnitNumber);
}

/**
 * The logical path shape an injected repository port speaks.
 *
 * A declared origin is a logical reference, not a machine location, so the same
 * rule C16's catalog applies applies here: forward slashes, endpoint relative,
 * no drive letter, no scheme, no `.` or `..` segment. `null` means valid.
 */
export function checkLogicalRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0) return 'the path must be a non-empty string';
  if (path.includes('\\')) return 'the path must use forward slashes';
  if (path.startsWith('/')) return 'the path must be endpoint relative';
  if (path.includes(':')) return 'the path must not carry a drive letter or a scheme';
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return 'the path must not contain empty, "." or ".." segments';
  }
  return null;
}

/** The logical-origin shape: an endpoint id and a POSIX relative path. */
function checkSourceOrigin(origin) {
  if (!isPlainObject(origin)) return 'sourceOrigin must be an object';
  if (typeof origin.endpointId !== 'string' || !ID_REGEX.test(origin.endpointId)) {
    return 'sourceOrigin.endpointId must be a protocol Id';
  }
  return checkLogicalRelativePath(origin.relativePath);
}

function checkSampler(sampler) {
  if (!isPlainObject(sampler)) return { error: 'sampler must be an object' };
  const normalized = {};
  for (const field of SAMPLER_FIELDS) {
    const value = sampler[field];
    if (value === undefined || value === null) return { error: `sampler.${field} must be declared explicitly` };
    const allowed = field.startsWith('wrap') ? SAMPLER_WRAP_CODES : SAMPLER_FILTER_CODES;
    if (!allowed.includes(value)) return { error: `sampler.${field} ${JSON.stringify(value)} is not a glTF sampler value` };
    normalized[field] = value;
  }
  return { value: normalized };
}

function checkCandidate(candidate, path) {
  if (!isPlainObject(candidate)) return `${path} must be an object`;
  if (typeof candidate.assetId !== 'string' || candidate.assetId.length === 0) return `${path}.assetId is required`;
  if (typeof candidate.contentDigest !== 'string' || !DIGEST_REGEX.test(candidate.contentDigest)) {
    return `${path}.contentDigest must be a sha256 digest`;
  }
  const originError = checkSourceOrigin(candidate.sourceOrigin);
  if (originError !== null) return `${path}.sourceOrigin: ${originError}`;
  if (candidate.displayName !== undefined && typeof candidate.displayName !== 'string') {
    return `${path}.displayName must be a string when present`;
  }
  return null;
}

/**
 * Predict what Blender 4.5's glTF importer can represent of a declared sampler.
 *
 * The importer collapses `magFilter`/`minFilter` into one `interpolation` enum
 * (`Closest` or `Linear`) and folds mipmap filters onto their base filter, and
 * it maps a *pair* of wrap modes onto one `extension` enum, splitting unequal
 * pairs into extra math nodes. That is a documented loss of the declared
 * sampler, so this function states the loss instead of letting the readback
 * compare two incommensurable things and call the difference a pass.
 */
export function deriveBlenderSamplerView(sampler) {
  const minFilter = sampler.minFilter ?? null;
  const magFilter = sampler.magFilter ?? null;
  let baseMin = minFilter;
  if (MIPMAP_FILTERS.includes(minFilter)) baseMin = minFilter === 9984 || minFilter === 9986 ? 9728 : 9729;
  const nearest = (baseMin === 9728 && magFilter === 9728) || (baseMin === 9728 && magFilter === null) || (baseMin === null && magFilter === 9728);
  const interpolationType = nearest ? 'Closest' : 'Linear';

  const wrapS = sampler.wrapS ?? 10497;
  const wrapT = sampler.wrapT ?? 10497;
  let extensionType;
  let wrapAxisType;
  if (wrapS === wrapT) {
    wrapAxisType = 'Uniform';
    extensionType = wrapS === 10497 ? 'REPEAT' : wrapS === 33071 ? 'EXTEND' : 'MIRROR';
  } else {
    wrapAxisType = 'PerAxis';
    // Unequal wrap modes are re-expressed as WRAP/PINGPONG math nodes and the
    // texture node itself falls back to EXTEND.
    extensionType = 'EXTEND';
  }

  const lossCodes = [];
  if (MIPMAP_FILTERS.includes(minFilter)) lossCodes.push('SamplerMipmapCollapsed');
  if (wrapAxisType === 'PerAxis') lossCodes.push('SamplerWrapSplitIntoTexNodes');

  return {
    interpolationType,
    extensionType,
    wrapAxisType,
    filterCollapseType: lossCodes.length === 0 ? 'Lossless' : 'Collapsed',
    lossCodes,
    declared: { minFilter, magFilter, wrapS, wrapT },
  };
}

function normalizeTextureChannel(channelType, entry, path, diagnostics, unresolvedCandidates) {
  const colorSpaceType = CHANNEL_COLOR_SPACES[channelType];
  const hasCandidates = Array.isArray(entry.candidates);
  const hasExplicitSource = entry.contentDigest !== undefined || entry.sourceOrigin !== undefined || entry.assetId !== undefined;

  if (hasCandidates) {
    if (hasExplicitSource) {
      diagnostics.push({
        code: 'ChannelDeclarationAmbiguous',
        severityType: 'Error',
        path,
        message: 'a channel may declare an explicit source or a candidate list, never both',
      });
      return null;
    }
    if (entry.candidates.length === 0) {
      diagnostics.push({
        code: 'IncompleteChannelDeclaration',
        severityType: 'Error',
        path,
        message: 'the candidate list is empty, so the channel has no mapping at all',
      });
      return null;
    }
    const candidates = [];
    let malformed = false;
    for (const [index, candidate] of entry.candidates.entries()) {
      const error = checkCandidate(candidate, `${path}.candidates[${index}]`);
      if (error !== null) {
        diagnostics.push({ code: 'CandidateInvalid', severityType: 'Error', path: `${path}.candidates[${index}]`, message: error });
        malformed = true;
        continue;
      }
      candidates.push({
        channelType,
        assetId: candidate.assetId,
        contentDigest: candidate.contentDigest,
        sourceOrigin: { endpointId: candidate.sourceOrigin.endpointId, relativePath: candidate.sourceOrigin.relativePath },
        displayName: candidate.displayName ?? null,
      });
    }
    if (malformed) return null;

    // Exact name equality, never similarity. Two candidates that literally carry
    // the same declared name are the ambiguity the work order calls out; a single
    // candidate is still not a decision.
    const nameCounts = new Map();
    for (const candidate of candidates) {
      if (candidate.displayName === null) continue;
      nameCounts.set(candidate.displayName, (nameCounts.get(candidate.displayName) ?? 0) + 1);
    }
    const sharedNames = [...nameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name);
    const code = sharedNames.length > 0 ? 'AmbiguousNameMapping' : 'UnresolvedSlotMapping';
    const objectiveBasis = [
      `candidateCount=${candidates.length}`,
      ...(sharedNames.length > 0 ? [`declaredNameShared=${sharedNames.map((name) => JSON.stringify(name)).join(',')}`] : []),
      ...candidates.map(
        (candidate) => `candidate ${candidate.assetId} digest=${candidate.contentDigest} origin=${candidate.sourceOrigin.endpointId}:${candidate.sourceOrigin.relativePath}`,
      ),
    ];
    diagnostics.push({
      code,
      severityType: 'Error',
      path,
      message:
        sharedNames.length > 0
          ? `the ${channelType} channel has ${candidates.length} candidates of which ${sharedNames.length} declared name(s) are shared; no binding is chosen from a name`
          : `the ${channelType} channel has ${candidates.length} unconfirmed candidate(s); an explicit source is required`,
      detail: { channelType, candidateCount: candidates.length, sharedNames, objectiveBasis },
    });
    for (const candidate of candidates) {
      unresolvedCandidates.push({
        ...candidate,
        slotPath: path,
        objectiveBasisType: sharedNames.includes(candidate.displayName) ? 'SharedDeclaredName' : 'DistinctCandidate',
        sameNameAs: candidates
          .filter((other) => other !== candidate && candidate.displayName !== null && other.displayName === candidate.displayName)
          .map((other) => other.assetId),
        objectiveBasis,
      });
    }
    return null;
  }

  // Explicit resolution.
  if (typeof entry.assetId !== 'string' || entry.assetId.length === 0) {
    diagnostics.push({ code: 'IncompleteChannelDeclaration', severityType: 'Error', path, message: 'assetId is required' });
    return null;
  }
  if (typeof entry.contentDigest !== 'string' || !DIGEST_REGEX.test(entry.contentDigest)) {
    diagnostics.push({
      code: 'IncompleteChannelDeclaration',
      severityType: 'Error',
      path,
      message: 'contentDigest must be a sha256 digest of the confirmed texture bytes',
    });
    return null;
  }
  const originError = checkSourceOrigin(entry.sourceOrigin);
  if (originError !== null) {
    diagnostics.push({ code: 'IncompleteChannelDeclaration', severityType: 'Error', path, message: `sourceOrigin: ${originError}` });
    return null;
  }
  if (entry.colorSpaceType === undefined) {
    diagnostics.push({
      code: 'IncompleteChannelDeclaration',
      severityType: 'Error',
      path,
      message: 'colorSpaceType must be declared; it is not inferred from the channel',
    });
    return null;
  }
  if (!COLOR_SPACE_TYPES.includes(entry.colorSpaceType)) {
    diagnostics.push({
      code: 'ColorSpaceDeclarationInvalid',
      severityType: 'Error',
      path,
      message: `colorSpaceType ${JSON.stringify(entry.colorSpaceType)} must be one of ${COLOR_SPACE_TYPES.join(', ')}`,
    });
    return null;
  }
  if (entry.colorSpaceType !== colorSpaceType) {
    diagnostics.push({
      code: 'ColorSpaceDeclarationMismatch',
      severityType: 'Error',
      path,
      message: `the ${channelType} channel implies ${colorSpaceType}, the table declares ${entry.colorSpaceType}`,
      detail: { channelType, impliedColorSpaceType: colorSpaceType, declaredColorSpaceType: entry.colorSpaceType },
    });
    return null;
  }
  if (!Number.isSafeInteger(entry.uvChannel) || entry.uvChannel < 0) {
    diagnostics.push({
      code: 'IncompleteChannelDeclaration',
      severityType: 'Error',
      path,
      message: 'uvChannel must be a non-negative integer; it is not defaulted to 0',
    });
    return null;
  }
  const sampler = checkSampler(entry.sampler);
  if (sampler.error !== undefined) {
    diagnostics.push({ code: 'IncompleteChannelDeclaration', severityType: 'Error', path, message: sampler.error });
    return null;
  }
  const normalized = {
    channelType,
    assetId: entry.assetId,
    contentDigest: entry.contentDigest,
    sourceOrigin: { endpointId: entry.sourceOrigin.endpointId, relativePath: entry.sourceOrigin.relativePath },
    displayName: typeof entry.displayName === 'string' ? entry.displayName : null,
    colorSpaceType,
    declaredColorSpaceType: entry.colorSpaceType,
    uvChannel: entry.uvChannel,
    sampler: sampler.value,
    blenderSamplerView: deriveBlenderSamplerView(sampler.value),
  };
  if (channelType === 'Normal') {
    const scale = entry.scale ?? 1;
    if (typeof scale !== 'number' || !Number.isFinite(scale)) {
      diagnostics.push({ code: 'IncompleteChannelDeclaration', severityType: 'Error', path, message: 'Normal.scale must be a finite number' });
      return null;
    }
    normalized.scale = scale;
  }
  if (channelType === 'Occlusion') {
    const strength = entry.strength ?? 1;
    if (!isUnitNumber(strength)) {
      diagnostics.push({ code: 'IncompleteChannelDeclaration', severityType: 'Error', path, message: 'Occlusion.strength must be within [0, 1]' });
      return null;
    }
    normalized.strength = strength;
  }
  return normalized;
}

/**
 * Validate a binding table.
 *
 * Answers `Ok` only when every slot is fully decided. `Unresolved` means the
 * table is structurally sound but at least one channel still needs a human
 * decision; the caller receives `unresolvedCandidates` with the objective basis
 * for each candidate. `Rejected` means the table cannot be interpreted.
 */
export function validateBindingTable(table) {
  const diagnostics = [];
  const unresolvedCandidates = [];
  const reject = (code, message, path = '$') => ({ code, severityType: 'Error', message, path });

  if (!isPlainObject(table)) {
    return {
      statusType: 'Rejected',
      value: null,
      diagnostics: [reject('InvalidBindingTable', 'the binding table must be a plain object')],
      unresolvedCandidates: [],
      digest: null,
    };
  }
  if (table.tableVersion !== BINDING_TABLE_VERSION) {
    diagnostics.push(reject('InvalidBindingTable', `tableVersion must be ${BINDING_TABLE_VERSION}`, 'tableVersion'));
  }
  if (!Array.isArray(table.slots)) {
    return {
      statusType: 'Rejected',
      value: null,
      diagnostics: [...diagnostics, reject('InvalidBindingTable', 'slots must be an array', 'slots')],
      unresolvedCandidates: [],
      digest: null,
    };
  }
  if (table.assetId !== undefined && (typeof table.assetId !== 'string' || table.assetId.length === 0)) {
    diagnostics.push(reject('InvalidBindingTable', 'assetId must be a non-empty string when present', 'assetId'));
  }
  if (table.sourceAsset !== undefined) {
    if (!isPlainObject(table.sourceAsset)) {
      diagnostics.push(reject('InvalidBindingTable', 'sourceAsset must be an object when present', 'sourceAsset'));
    } else if (table.sourceAsset.contentDigest !== undefined && !DIGEST_REGEX.test(table.sourceAsset.contentDigest)) {
      diagnostics.push(reject('InvalidBindingTable', 'sourceAsset.contentDigest must be a sha256 digest', 'sourceAsset.contentDigest'));
    }
  }

  const slots = [];
  const indexSeen = new Map();
  const nameSeen = new Map();
  for (const [position, rawSlot] of table.slots.entries()) {
    const path = `slots[${position}]`;
    if (!isPlainObject(rawSlot)) {
      diagnostics.push(reject('InvalidBindingTable', 'a slot must be an object', path));
      continue;
    }
    if (!Number.isSafeInteger(rawSlot.slotIndex) || rawSlot.slotIndex < 0) {
      diagnostics.push(reject('SlotIndexInvalid', 'slotIndex must be a non-negative integer', `${path}.slotIndex`));
      continue;
    }
    if (indexSeen.has(rawSlot.slotIndex)) {
      diagnostics.push(
        reject('AmbiguousSlotMapping', `slotIndex ${rawSlot.slotIndex} is declared twice`, `${path}.slotIndex`),
      );
      continue;
    }
    indexSeen.set(rawSlot.slotIndex, position);
    if (typeof rawSlot.materialName !== 'string' || rawSlot.materialName.length === 0) {
      diagnostics.push(reject('MaterialNameMissing', 'materialName is required', `${path}.materialName`));
      continue;
    }
    const previousName = nameSeen.get(rawSlot.materialName);
    if (previousName !== undefined) {
      diagnostics.push(
        reject(
          'AmbiguousSlotMapping',
          `materialName ${JSON.stringify(rawSlot.materialName)} is declared by slotIndex ${previousName} and ${rawSlot.slotIndex}`,
          `${path}.materialName`,
        ),
      );
      continue;
    }
    nameSeen.set(rawSlot.materialName, rawSlot.slotIndex);
    if (!MODE_TYPES.includes(rawSlot.modeType)) {
      diagnostics.push(
        reject('ModeTypeInvalid', `modeType must be one of ${MODE_TYPES.join(', ')}`, `${path}.modeType`),
      );
      continue;
    }

    const alphaModeType = rawSlot.alphaModeType;
    if (!ALPHA_MODE_TYPES.includes(alphaModeType)) {
      diagnostics.push(
        reject(
          'AlphaSemanticsIncomplete',
          `alphaModeType must be one of ${ALPHA_MODE_TYPES.join(', ')}; a silent default is not accepted`,
          `${path}.alphaModeType`,
        ),
      );
      continue;
    }
    const alphaCutoff = rawSlot.alphaCutoff ?? null;
    if (alphaModeType === 'Mask') {
      if (typeof alphaCutoff !== 'number' || !Number.isFinite(alphaCutoff) || alphaCutoff <= 0 || alphaCutoff > 1) {
        diagnostics.push(
          reject('AlphaSemanticsIncomplete', 'a Mask slot needs an explicit alphaCutoff within (0, 1]', `${path}.alphaCutoff`),
        );
        continue;
      }
    } else if (alphaCutoff !== null) {
      diagnostics.push(
        reject(
          'AlphaSemanticsIncomplete',
          `alphaCutoff is only meaningful for Mask; the slot is ${alphaModeType}`,
          `${path}.alphaCutoff`,
        ),
      );
      continue;
    }

    const baseColorFactor = rawSlot.baseColorFactor ?? [1, 1, 1, 1];
    if (!isUnitQuad(baseColorFactor)) {
      diagnostics.push(reject('BaseColorFactorInvalid', 'baseColorFactor must be four numbers within [0, 1]', `${path}.baseColorFactor`));
      continue;
    }
    const emissiveFactor = rawSlot.emissiveFactor ?? [0, 0, 0];
    if (!isUnitTriple(emissiveFactor)) {
      diagnostics.push(reject('EmissiveFactorInvalid', 'emissiveFactor must be three numbers within [0, 1]', `${path}.emissiveFactor`));
      continue;
    }

    const slot = {
      slotIndex: rawSlot.slotIndex,
      materialName: rawSlot.materialName,
      modeType: rawSlot.modeType,
      alphaModeType,
      alphaCutoff,
      doubleSided: rawSlot.doubleSided === true,
      baseColorFactor: [...baseColorFactor],
      emissiveFactor: [...emissiveFactor],
      textures: {},
    };

    if (rawSlot.modeType === 'SolidColor') {
      // "SolidColor but here is a texture" is the sharper contradiction, so it is
      // reported before the missing factor: it says the caller mixed the two
      // modes, not that a field was forgotten.
      if (rawSlot.textures !== undefined && !isPlainObject(rawSlot.textures)) {
        diagnostics.push(reject('InvalidBindingTable', 'textures must be an object when present', `${path}.textures`));
        continue;
      }
      if (isPlainObject(rawSlot.textures) && Object.keys(rawSlot.textures).length > 0) {
        diagnostics.push(
          reject(
            'SolidColorHasTexture',
            'a SolidColor slot may not declare a texture channel; declare Textured instead of mixing the two',
            `${path}.textures`,
          ),
        );
        continue;
      }
      if (!isUnitQuad(rawSlot.solidColorFactor)) {
        diagnostics.push(
          reject(
            'SolidColorNotExplicit',
            'a SolidColor slot must declare solidColorFactor; a colour is never defaulted',
            `${path}.solidColorFactor`,
          ),
        );
        continue;
      }
      if (!isUnitNumber(rawSlot.roughness)) {
        diagnostics.push(reject('SolidColorNotExplicit', 'a SolidColor slot must declare roughness', `${path}.roughness`));
        continue;
      }
      if (!isUnitNumber(rawSlot.metallic)) {
        diagnostics.push(reject('SolidColorNotExplicit', 'a SolidColor slot must declare metallic', `${path}.metallic`));
        continue;
      }
      slot.solidColorFactor = [...rawSlot.solidColorFactor];
      slot.roughness = rawSlot.roughness;
      slot.metallic = rawSlot.metallic;
      slots.push(slot);
      continue;
    }

    // Textured
    if (!isPlainObject(rawSlot.textures)) {
      diagnostics.push(reject('IncompleteChannelDeclaration', 'a Textured slot must declare textures', `${path}.textures`));
      continue;
    }
    if (rawSlot.solidColorFactor !== undefined) {
      diagnostics.push(
        reject(
          'TexturedHasSolidColor',
          'a Textured slot may not declare solidColorFactor; a missing texture may not be replaced by a colour',
          `${path}.solidColorFactor`,
        ),
      );
      continue;
    }
    const declaredChannels = Object.keys(rawSlot.textures);
    for (const channelType of declaredChannels) {
      if (!TEXTURE_CHANNEL_TYPES.includes(channelType)) {
        diagnostics.push(
          reject('ChannelTypeUnknown', `texture channel ${JSON.stringify(channelType)} is not one of ${TEXTURE_CHANNEL_TYPES.join(', ')}`, `${path}.textures.${channelType}`),
        );
      }
    }
    if (!declaredChannels.includes('BaseColor')) {
      diagnostics.push(
        reject(
          'IncompleteChannelDeclaration',
          'a Textured slot must declare the BaseColor channel; its absence is not filled with white',
          `${path}.textures`,
        ),
      );
      continue;
    }
    let channelFailure = false;
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const entry = rawSlot.textures[channelType];
      if (entry === undefined) continue;
      if (!isPlainObject(entry)) {
        diagnostics.push(reject('IncompleteChannelDeclaration', 'a channel must be an object', `${path}.textures.${channelType}`));
        channelFailure = true;
        continue;
      }
      const normalized = normalizeTextureChannel(channelType, entry, `${path}.textures.${channelType}`, diagnostics, unresolvedCandidates);
      if (normalized === null) channelFailure = true;
      else slot.textures[channelType] = normalized;
    }
    if (channelFailure) continue;
    if (rawSlot.metallicFactor !== undefined && !isUnitNumber(rawSlot.metallicFactor)) {
      diagnostics.push(reject('MetallicFactorInvalid', 'metallicFactor must be within [0, 1]', `${path}.metallicFactor`));
      continue;
    }
    if (rawSlot.roughnessFactor !== undefined && !isUnitNumber(rawSlot.roughnessFactor)) {
      diagnostics.push(reject('RoughnessFactorInvalid', 'roughnessFactor must be within [0, 1]', `${path}.roughnessFactor`));
      continue;
    }
    if (rawSlot.metallicFactor !== undefined) slot.metallicFactor = rawSlot.metallicFactor;
    if (rawSlot.roughnessFactor !== undefined) slot.roughnessFactor = rawSlot.roughnessFactor;
    slots.push(slot);
  }

  slots.sort((left, right) => left.slotIndex - right.slotIndex);
  if (diagnostics.length === 0) {
    for (let index = 0; index < slots.length; index += 1) {
      if (slots[index].slotIndex !== index) {
        diagnostics.push(
          reject(
            'SlotIndexGap',
            `slot indices must be contiguous from 0 because a glTF material index is positional; slot ${index} is missing`,
            'slots',
          ),
        );
        break;
      }
    }
  }

  if (diagnostics.length > 0) {
    const unresolvedOnly = diagnostics.every((diagnostic) => diagnostic.code === 'AmbiguousNameMapping' || diagnostic.code === 'UnresolvedSlotMapping');
    return {
      statusType: unresolvedOnly ? 'Unresolved' : 'Rejected',
      value: null,
      diagnostics,
      unresolvedCandidates,
      digest: null,
    };
  }

  const value = {
    tableVersion: BINDING_TABLE_VERSION,
    schemaType: BINDING_TABLE_SCHEMA,
    assetId: table.assetId ?? null,
    sourceAsset: table.sourceAsset ?? null,
    slots,
  };
  return {
    statusType: 'Ok',
    value,
    diagnostics: [],
    unresolvedCandidates: [],
    digest: canonicalDigest(value),
  };
}

/** The digest that identifies one validated table, for evidence and receipts. */
export function bindingTableDigest(table) {
  return canonicalDigest(table);
}

export class BindingTableRejected extends Error {
  constructor(result) {
    super(result.diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`).join('; '));
    this.name = 'BindingTableRejected';
    this.code = 'BindingTableRejected';
    this.result = result;
  }
}

/** Convenience wrapper for callers that prefer an exception to a result. */
export function requireValidBindingTable(table) {
  const result = validateBindingTable(table);
  if (result.statusType !== 'Ok') throw new BindingTableRejected(result);
  return result;
}
