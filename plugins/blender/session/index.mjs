// Public surface of the Blender native session plugin.
//
// Everything below the SDK boundary: this plugin imports `sdk/` and Node built-ins
// only, and it accepts an injected process port so a project host can replace the
// fallback spawn with its own managed runner without the plugin learning anything
// about the host control plane.
//
// The two entry points a host uses are:
//
//   executeBlenderBuild   build a native project from a recipe and verify it with
//                         an independent readback process;
//   readbackBlenderProject enumerate an arbitrary `.blend` without editing it.
//
// `createBlenderSessionExecutor` wraps the first one in the C01/C09 `Executor`
// interface, so `sdk/transport` can serve it over the standard stream binding.

export {
  BASELINE_TYPES,
  COLOR_SPACE_TYPES,
  DECLARATION_SCHEMA_VERSION,
  DEVICE_TYPES,
  ENGINE_TYPES,
  INSTANCE_TYPES,
  MAX_NAME_BYTES,
  OBJECT_TYPES,
  PRIMITIVE_PARAMETERS,
  PRIMITIVE_TYPES,
  RECIPE_SCHEMA_VERSION,
  RecipeValidationError,
  SENSOR_FIT_TYPES,
  UNIT_SYSTEMS,
  deriveExpectedDeclaration,
  flattenCollections,
  recipeDigestOf,
  resolveRecipePaths,
  validateExpectedDeclaration,
  validateRecipe,
} from './recipe_schema.mjs';

export { LOSS_CODES, VERIFICATION_STATUS_TYPES, verifyReadbackAgainstDeclaration } from './comparator.mjs';

export {
  BLENDER_LOGICAL_ID,
  ProcessPortError,
  PYTHON_EXIT_CODE,
  REQUIRED_FLAGS,
  ROLE_TYPES,
  buildBlenderCommand,
  createNodeProcessRunner,
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  requiredArgumentPrefix,
  sha256File,
} from './process_port.mjs';

export {
  OFFER_ID,
  PROTOCOL_NAME,
  REQUEST_VERSION,
  createBlenderSessionExecutor,
  executeBlenderBuild,
  readbackBlenderProject,
} from './session.mjs';
