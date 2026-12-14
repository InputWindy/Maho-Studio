// Public surface of the visual-review coverage layer.
//
// Two measurement entry points and one proposal entry point:
//
//   measureObservationCoverage  pure geometry: the caller supplies world-space
//                               triangles and declared camera poses;
//   measureBlenderCoverage      the same judgment over a real `.blend`, measured
//                               by an independent Blender process with BVH ray
//                               casts; `ToolMissing` is a reported outcome, not
//                               a silent fallback;
//   proposeCoverageCandidates   deterministic, explainable supplementary poses.
//
// Everything else is exported so a host can re-run a single step: the schema
// validators and digests, the camera / frustum / BVH / sampling primitives, the
// shared coverage evaluator, and the process port.

export {
  AUTHORIZATION_STATUS_TYPES,
  COVERAGE_SCHEMA_VERSION,
  COVERAGE_STATUS_TYPES,
  CoverageSchemaError,
  DIRECTION_TYPES,
  FAILURE_CODES,
  FRAME_EVIDENCE_STATUS_TYPES,
  LIMITS,
  MEASUREMENT_MODE_TYPES,
  MEASUREMENT_STATUS_TYPES,
  OBSERVATION_STATUS_TYPES,
  PROPOSAL_REASON_TYPES,
  ROUTE_CONTROL_POINT_TYPES,
  SAMPLE_STATUS_TYPES,
  SENSOR_FIT_TYPES,
  UNCOVERED_REGION_TYPES,
  USABLE_VIEW_TYPES,
  computeCameraPoseDigest,
  computeCoveragePolicyDigest,
  computeCoverageRequestDigest,
  computeObservationDigest,
  computeSamplesDigest,
  effectiveRequiredVisibleRatio,
  normalizeCoverageRequest,
} from './schema.mjs';

export {
  CoverageGeometryError,
  HIT_DISTANCE_TOLERANCE,
  MAXIMUM_UNCOVERED_POINTS,
  add,
  boundsOfTriangles,
  buildBvh,
  buildMeasurementDocument,
  classifySurfaceDirection,
  classifyViewpointDirection,
  createCameraBasis,
  cross,
  distance,
  dot,
  evaluateCoverage,
  frustumCorners,
  intersectTriangle,
  length,
  measureObservationCoverage,
  measureSamplesAgainstScene,
  multiply,
  normalize as normalizeVector,
  normalizeTriangles,
  pointInFrustum,
  projectPointsToImage,
  raycastBruteForce,
  raycastBvh,
  sampleSurfacePoints,
  sensorHalfAngles,
  subtract,
  triangleArea,
  triangleNormal,
} from './visibility_kernel.mjs';

export {
  CoverageProposalError,
  PROBE_AZIMUTH_COUNT,
  PROBE_ELEVATIONS_DEGREES,
  PROPOSAL_SCHEMA_VERSION,
  proposeCoverageCandidates,
} from './candidate_proposer.mjs';

export {
  BLENDER_LOGICAL_ID,
  BLENDER_PYTHON_EXIT_CODE,
  COVERAGE_ROLE_TYPES,
  CoverageProcessError,
  MEASUREMENT_SCRIPT_FILE_NAME,
  REQUIRED_BLENDER_FLAGS,
  buildCoverageCommand,
  createNodeProcessRunner,
  detectBlenderBinary,
  measureBlenderCoverage,
  sha256File,
} from './blender_port.mjs';
