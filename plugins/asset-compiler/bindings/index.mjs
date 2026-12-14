// C17 — asset-compiler material bindings: the public surface of the plugin.
//
// A host assembles this plugin from four entry points:
//
//   validateBindingTable     decide whether an explicit mapping is complete, or
//                            hand back the unresolved candidates for a human
//   rebuildMaterialBindings  rebuild a packed asset from that mapping, then prove
//                            it with independent processes
//   verifyPackedAsset        run the same proof against files that already exist
//   createLocalTexturePort   the default read-only adapter for a texture bank
//
// Everything else exported here is vocabulary a caller needs in order to read a
// result: the diagnostic codes, the enumeration values, the codec primitives and
// the sampler-collapse prediction. Nothing in this plugin imports another plugin
// — the texture port and the process runner are injected by the host, and
// `plugins/asset-compiler/bindings/` reaches only `sdk/`, `src/core/` and itself.

export {
  ALPHA_MODE_TYPES,
  BINDING_TABLE_SCHEMA,
  BINDING_TABLE_VERSION,
  BindingSchemaError,
  BindingTableRejected,
  CHANNEL_COLOR_SPACES,
  CHANNEL_GLTF_FIELDS,
  COLOR_SPACE_TYPES,
  MODE_TYPES,
  SAMPLER_FIELDS,
  TEXTURE_CHANNEL_TYPES,
  bindingTableDigest,
  checkLogicalRelativePath,
  deriveBlenderSamplerView,
  requireValidBindingTable,
  validateBindingTable,
} from './binding_schema.mjs';

export {
  ACCESSOR_TYPE_COMPONENTS,
  ALPHA_MODES,
  CHUNK_TYPE_BIN,
  CHUNK_TYPE_JSON,
  COMPONENT_TYPE_CODES,
  COMPONENT_TYPE_INFO,
  DEFAULT_GEOMETRY_EPSILON,
  GLB_MAGIC,
  GLB_MAGIC_TEXT,
  GLB_VERSION,
  GlbCodecError,
  INDEX_COMPONENT_TYPES,
  INDEX_WIDTH_BYTES,
  PRIMITIVE_MODES,
  PRIMITIVE_MODE_NAMES,
  SAMPLER_FILTERS,
  SAMPLER_FILTER_CODES,
  SAMPLER_WRAPS,
  SAMPLER_WRAP_CODES,
  TEXTURE_CHANNEL_ATTRIBUTE,
  compareDecodedGeometry,
  decodeAccessor,
  decodeDocumentGeometry,
  decodeGlbGeometry,
  decodeIndices,
  encodeGlb,
  glbDigest,
  packGlb,
  parseGlb,
  resolveBuffer,
  uvChannelsByMaterial,
} from './glb_codec.mjs';

export {
  PROCESS_ROLE_TYPES,
  PYTHON_EXIT_CODE,
  ProcessPortError,
  REQUIRED_ISOLATION_FLAGS,
  buildBlenderCommand,
  buildNodeReadbackCommand,
  createNodeProcessRunner,
  findMarker,
  normalizeProcessResult,
  requiredArgumentPrefix,
} from './process_port.mjs';

export {
  REBUILD_CODES,
  RebuildError,
  rebuildMaterialBindings,
  verifyPackedAsset,
} from './rebuilder.mjs';

export {
  TEXTURE_PORT_FAILURE_CODES,
  TEXTURE_PORT_VERSION,
  TexturePortError,
  createLocalTexturePort,
  detectImageMimeType,
  resolveTexture,
  textureDigestOfBytes,
} from './texture_port.mjs';
