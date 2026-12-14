// Frozen public standard vectors for the programmable random streams (C19).
//
// The inputs below are the contract. The expected values were produced by this
// repository's implementation and are re-derived by an independent Node child
// process and by a standard-library-only Python recomputation. A change to any
// expected value is an algorithm change and requires a new RANDOM_ALGO_VERSION.

export const RANDOM_VECTOR_VERSION = 'studio.random.vectors/1';

const PROJECT_SEED = 'cloud-bridge-world-tree/2026-12-13';

export const RANDOM_VECTOR_INPUTS = Object.freeze([
  Object.freeze({
    id: 'far-island-yaw',
    identity: Object.freeze({
      algoVersion: 'studio.random.hkdf-sha256-counter/1.0',
      projectSeed: PROJECT_SEED,
      regionId: 'far-island',
      instanceId: 'island-plant-0001',
      attributeId: 'scatter.yaw',
    }),
    drawIndex: 0,
    intRange: Object.freeze({ min: -3, max: 3 }),
  }),
  Object.freeze({
    id: 'far-island-scale',
    identity: Object.freeze({
      algoVersion: 'studio.random.hkdf-sha256-counter/1.0',
      projectSeed: PROJECT_SEED,
      regionId: 'far-island',
      instanceId: 'island-plant-0001',
      attributeId: 'scatter.scale',
    }),
    drawIndex: 0,
    intRange: Object.freeze({ min: 0, max: 1000 }),
  }),
  Object.freeze({
    id: 'bridge-yaw-draw-1',
    identity: Object.freeze({
      algoVersion: 'studio.random.hkdf-sha256-counter/1.0',
      projectSeed: PROJECT_SEED,
      regionId: 'bridge-deck',
      instanceId: 'bridge-plant-0001',
      attributeId: 'scatter.yaw',
    }),
    drawIndex: 1,
    intRange: Object.freeze({ min: 0, max: 9 }),
  }),
  Object.freeze({
    id: 'far-island-offset-x',
    identity: Object.freeze({
      algoVersion: 'studio.random.hkdf-sha256-counter/1.0',
      projectSeed: PROJECT_SEED,
      regionId: 'far-island',
      instanceId: 'island-plant-0002',
      attributeId: 'scatter.offset.x',
    }),
    drawIndex: 0,
    intRange: Object.freeze({ min: -100, max: 100 }),
  }),
]);

const EXPECTED = Object.freeze({
  'far-island-yaw': Object.freeze({
    seedHex: '0e2e5e729cbbf8524efa156a087343ba0f87a4b5a5b0841c57241e80fbf50afc',
    seedDigest: 'sha256:6bdd605527cabe0125f0c201990bbcae5fc0865a57f548256e9bef39c217dfec',
    uint32: 1595848047,
    uint64: '3640940586038851382',
    unitFloatBits: '3fc9439c161392f8',
    unitFloat: 0.19737578466369832,
    intRangeValue: 0,
    normal: -0.14386841247605361,
    normalTolerance: 1e-12,
  }),
  'far-island-scale': Object.freeze({
    seedHex: 'f6598e89ed834a454c22f7f071fa88595d7082772cc8e302097d775046e3c591',
    seedDigest: 'sha256:4f0025b99bef889796cee3962f94f8e4714f6bad7c62576ab3525508c9c9a4bd',
    uint32: 3821068631,
    uint64: '1253556088296407393',
    unitFloatBits: '3fb165869ee4ef80',
    unitFloat: 0.06795541171316977,
    intRangeValue: 362,
    normal: 0.5416827987186247,
    normalTolerance: 1e-12,
  }),
  'bridge-yaw-draw-1': Object.freeze({
    seedHex: '422d6d750fbe32fd2a7d36c992b0b83e67573d1749a3318164cc061da43b734d',
    seedDigest: 'sha256:2fd0e2f32954cdae49b4ff45f24a77e574ffd2382bc569e2922f277128a8ee19',
    uint32: 3336084466,
    uint64: '13558577610249216844',
    unitFloatBits: '3fe78537d000cf04',
    unitFloat: 0.735011965042276,
    intRangeValue: 9,
    normal: -0.17261160943094064,
    normalTolerance: 1e-12,
  }),
  'far-island-offset-x': Object.freeze({
    seedHex: '31b98f99b3ec7a564fa7099a6811efc9216a4541727e96a7e169c67ce9b31bfb',
    seedDigest: 'sha256:14dd8d91c26d24ae13144cb1c602aaec5dd0349753546d03be9c09e36e8aff5d',
    uint32: 1225740276,
    uint64: '15631594689141552685',
    unitFloatBits: '3feb1dd29199e546',
    unitFloat: 0.8473904460690072,
    intRangeValue: -23,
    normal: -0.5278263924755975,
    normalTolerance: 1e-12,
  }),
});

export const RANDOM_STANDARD_VECTORS = Object.freeze(
  RANDOM_VECTOR_INPUTS.map((input) => Object.freeze({
    ...input,
    expected: EXPECTED[input.id],
  })),
);

export const RANDOM_SUMMARY_VECTOR_INPUTS = Object.freeze([
  Object.freeze({
    regionId: 'far-island',
    instanceId: 'island-plant-0001',
    displayName: 'Island Plant 1 (renamable)',
    traversalIndex: 0,
    transform: Object.freeze({
      translation: Object.freeze([1.5, 0, -2.25]),
      rotation: Object.freeze([0, 0.75, 0]),
      scale: Object.freeze([1, 1, 1]),
    }),
  }),
  Object.freeze({
    regionId: 'far-island',
    instanceId: 'island-plant-0002',
    displayName: 'Island Plant 2 (renamable)',
    traversalIndex: 1,
    transform: Object.freeze({
      translation: Object.freeze([4.5, 0, 7.75]),
      rotation: Object.freeze([0, 2.5, 0]),
      scale: Object.freeze([0.8, 0.8, 0.8]),
    }),
  }),
  Object.freeze({
    regionId: 'bridge-deck',
    instanceId: 'bridge-plant-0001',
    displayName: 'Bridge Plant 1 (renamable)',
    traversalIndex: 2,
    transform: Object.freeze({
      translation: Object.freeze([12, 3.5, 0]),
      rotation: Object.freeze([0, 1.25, 0]),
      scale: Object.freeze([1.2, 1.2, 1.2]),
    }),
  }),
]);

export const RANDOM_SUMMARY_VECTOR = Object.freeze({
  inputs: RANDOM_SUMMARY_VECTOR_INPUTS,
  expected: Object.freeze({
    regionIds: Object.freeze(['bridge-deck', 'far-island']),
    instanceCount: 3,
    summaryDigest: 'sha256:bf54d3258e3ab23a10efe5a14b569caafa6f1e26f65af01d3f22dd0d6e47a024',
    regions: Object.freeze([
      Object.freeze({
        regionId: 'bridge-deck',
        instanceCount: 1,
        regionDigest: 'sha256:9894a6e8900a0bd6907b7fbbcbe586d60c727f69d0de0bb1476bd547c363c156',
        instances: Object.freeze([
          Object.freeze({
            instanceId: 'bridge-plant-0001',
            transformDigest: 'sha256:9a10b5cc28407cfcd1b607a7870098b24d9a4a3da9160c5dcf7136c36952541b',
          }),
        ]),
      }),
      Object.freeze({
        regionId: 'far-island',
        instanceCount: 2,
        regionDigest: 'sha256:8cb6fc7b43807fec26ae27470cd6bb7d9b581ad9b0890a30147a04e468230b12',
        instances: Object.freeze([
          Object.freeze({
            instanceId: 'island-plant-0001',
            transformDigest: 'sha256:81ce17111727056f1569aede66a8ab011efc726d3609119d0f18a9ad8b4c8369',
          }),
          Object.freeze({
            instanceId: 'island-plant-0002',
            transformDigest: 'sha256:f29096dc3573fc4c96f961d9ca8fc97b6c248dfd34bfbc464c03217ae778def2',
          }),
        ]),
      }),
    ]),
  }),
});
