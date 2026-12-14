// Deterministic vegetation-scatter fixture for the C19 isolation tests.
//
// The scene mirrors the C1 -> C2 observation in the architecture document: the
// far island is an independent region, the bridge deck is a region whose
// placement genuinely depends on the bridge support geometry. Every transform
// is derived only from stable identity, never from traversal order, display
// name, position or the number of local candidates.

import {
  RANDOM_ALGO_VERSION,
  deriveNormal,
  deriveRange,
  deriveUnitFloat,
} from '../../../../sdk/random/index.mjs';

export const SCENARIO_ALGO_VERSION = RANDOM_ALGO_VERSION;
export const SCENARIO_PROJECT_SEED = 'cloud-bridge-world-tree/c1-c2';
export const FAR_ISLAND_REGION_ID = 'far-island';
export const BRIDGE_REGION_ID = 'bridge-deck';
export const FAR_ISLAND_PLANT_COUNT = 245;
export const BRIDGE_BASE_CANDIDATE_COUNT = 48;
export const MIN_LANDING_DECK_HEIGHT = 3.5;
export const LANDING_FAILURE_THRESHOLD = 0.2;

const PI_2 = Math.PI * 2;

function identityOf(projectSeed, regionId, instanceId, attributeId) {
  return {
    algoVersion: SCENARIO_ALGO_VERSION,
    projectSeed,
    regionId,
    instanceId,
    attributeId,
  };
}

function pad4(value) {
  return String(value).padStart(4, '0');
}

export function farIslandPlantId(index) {
  return `island-plant-${pad4(index)}`;
}

export function bridgeCandidateId(index) {
  return `bridge-candidate-${pad4(index)}`;
}

// Deck profile as a function of the pier position. Moving the pier is a real
// change of the support geometry, so every bridge transform that depends on it
// is allowed to move; nothing on the far island may.
export function bridgeDeckHeight(x, supportOffset) {
  const pier = 14 + supportOffset;
  return 4.2 - 0.01 * (x - pier) * (x - pier);
}

function farIslandTerrainHeight(x, z) {
  return 0.6 + 0.15 * Math.sin(x / 7) * Math.cos(z / 5);
}

function orderedIndices(count, traversalOrder) {
  const indices = Array.from({ length: count }, (_, index) => index + 1);
  if (traversalOrder === 'reverse') return indices.reverse();
  if (traversalOrder === 'interleaved') {
    const odds = indices.filter((index) => index % 2 === 1);
    const evens = indices.filter((index) => index % 2 === 0);
    return [...odds, ...evens];
  }
  return indices;
}

// Derive a group of per-attribute draws. `attributeOrder` reverses the sequence
// of derivations, which interleaves the underlying HMAC calls differently
// without changing any individual value.
function deriveAttributes(projectSeed, regionId, instanceId, definitions, attributeOrder) {
  const names = Object.keys(definitions);
  const sequence = attributeOrder === 'reverse' ? [...names].reverse() : names;
  const values = {};
  for (const name of sequence) {
    values[name] = definitions[name](identityOf(projectSeed, regionId, instanceId, name));
  }
  return values;
}

export function computeFarIslandPlant(index, options = {}) {
  const projectSeed = options.projectSeed ?? SCENARIO_PROJECT_SEED;
  const attributeOrder = options.attributeOrder ?? 'forward';
  const displayNameTag = options.displayNameTag ?? 'baseline';
  const instanceId = farIslandPlantId(index);
  const values = deriveAttributes(projectSeed, FAR_ISLAND_REGION_ID, instanceId, {
    'scatter.offset.x': (identity) => deriveRange(identity, -60, -20),
    'scatter.offset.z': (identity) => deriveRange(identity, -15, 15),
    'scatter.yaw': (identity) => deriveRange(identity, 0, PI_2),
    'scatter.scale': (identity) => deriveRange(identity, 0.7, 1.6),
    'scatter.tilt': (identity) => deriveNormal(identity, 0) * 0.05,
  }, attributeOrder);
  const x = values['scatter.offset.x'];
  const z = values['scatter.offset.z'];
  const scale = values['scatter.scale'];
  return {
    regionId: FAR_ISLAND_REGION_ID,
    instanceId,
    displayName: `Far Island Plant ${pad4(index)} - ${displayNameTag}`,
    traversalIndex: index,
    transform: {
      translation: [x, farIslandTerrainHeight(x, z), z],
      rotation: [values['scatter.tilt'], values['scatter.yaw'], 0],
      scale: [scale, scale, scale],
    },
  };
}

export function computeBridgeCandidate(index, options = {}) {
  const projectSeed = options.projectSeed ?? SCENARIO_PROJECT_SEED;
  const attributeOrder = options.attributeOrder ?? 'forward';
  const displayNameTag = options.displayNameTag ?? 'baseline';
  const supportOffset = options.bridgeSupportOffset ?? 0;
  const instanceId = bridgeCandidateId(index);
  const values = deriveAttributes(projectSeed, BRIDGE_REGION_ID, instanceId, {
    'scatter.offset.x': (identity) => deriveRange(identity, 6, 22),
    'scatter.offset.z': (identity) => deriveRange(identity, -1.6, 1.6),
    'scatter.yaw': (identity) => deriveRange(identity, 0, PI_2),
    'scatter.scale': (identity) => deriveRange(identity, 0.8, 1.5),
    'scatter.landing': (identity) => deriveUnitFloat(identity, 0),
  }, attributeOrder);
  if (values['scatter.landing'] < LANDING_FAILURE_THRESHOLD) return null;
  const x = values['scatter.offset.x'];
  const deck = bridgeDeckHeight(x, supportOffset);
  if (deck < MIN_LANDING_DECK_HEIGHT) return null;
  const z = values['scatter.offset.z'];
  const scale = values['scatter.scale'];
  return {
    regionId: BRIDGE_REGION_ID,
    instanceId,
    displayName: `Bridge Candidate ${pad4(index)} - ${displayNameTag}`,
    traversalIndex: index,
    transform: {
      translation: [x, deck + 0.05, z],
      rotation: [0, values['scatter.yaw'], 0],
      scale: [scale, scale, scale],
    },
  };
}

export function buildVegetationScene(options = {}) {
  const settings = {
    projectSeed: options.projectSeed ?? SCENARIO_PROJECT_SEED,
    farIslandCount: options.farIslandCount ?? FAR_ISLAND_PLANT_COUNT,
    bridgeCandidateCount: options.bridgeCandidateCount ?? BRIDGE_BASE_CANDIDATE_COUNT,
    bridgeSupportOffset: options.bridgeSupportOffset ?? 0,
    traversalOrder: options.traversalOrder ?? 'sorted',
    attributeOrder: options.attributeOrder ?? 'forward',
    displayNameTag: options.displayNameTag ?? 'baseline',
  };

  const instances = [];
  let rejectedCandidates = 0;
  for (const index of orderedIndices(settings.farIslandCount, settings.traversalOrder)) {
    instances.push(computeFarIslandPlant(index, settings));
  }
  for (const index of orderedIndices(settings.bridgeCandidateCount, settings.traversalOrder)) {
    const candidate = computeBridgeCandidate(index, settings);
    if (candidate === null) {
      rejectedCandidates += 1;
      continue;
    }
    instances.push(candidate);
  }

  return Object.freeze({
    settings: Object.freeze({ ...settings }),
    instances: Object.freeze(instances),
    farIslandCount: instances.filter((instance) => instance.regionId === FAR_ISLAND_REGION_ID).length,
    bridgeCount: instances.filter((instance) => instance.regionId === BRIDGE_REGION_ID).length,
    rejectedCandidates,
  });
}

export function regionInstances(scene, regionId) {
  return scene.instances.filter((instance) => instance.regionId === regionId);
}
