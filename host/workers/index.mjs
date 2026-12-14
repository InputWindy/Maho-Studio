// Host worker surface.
//
// A project host assembles a worker host from three already accepted pieces:
//
//   binding       environment/discovery  - the private local tool binding whose
//                                          executable digests are rechecked before
//                                          every launch;
//   isolation     host/authority         - one isolated write set per attempt and
//                                          a candidate seal that refuses writes
//                                          outside the declared set;
//   content store host/storage           - immutable, content addressed artifact
//                                          storage that re-verifies bytes on read.
//
// Nothing in this layer runs an unbound executable, accepts a raw command line or
// trusts a declared artifact digest without re-reading the bytes.

export {
  DEFAULT_ARGV_TEMPLATES,
  DEFAULT_ENV_ALLOW_LIST,
  WorkerError,
  WORKER_DIAGNOSTIC_CODES,
  assertBindingUnchanged,
  authorizeExecution,
  buildEnvironment,
  findBoundTool,
  runManagedProcess,
  startManagedProcess,
  validateArgvTemplate,
} from './process_runner.mjs';

export {
  RECEIPT_SCHEMA,
  WORKER_STATUS_TYPES,
  createWorkerHost,
  createWorkerHostServices,
} from './worker_host.mjs';

export {
  SAMPLE_SOURCE_TYPES,
  SAMPLE_VALUE_TYPES,
  sampleProcess,
  summarizeSamples,
} from './resource_sampler.mjs';
