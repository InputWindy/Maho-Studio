// C16 — asset-library catalog: public surface of the plugin.
//
// The host assembles this plugin from these four entry points only:
//   createLocalFileRepository  build one read-only endpoint port over a directory
//   buildAssetCatalog          scan configured ports into a deterministic catalog
//   queryAssetCatalog          filter that catalog by explicitly recorded fields
//   verifyAssetEntry           re-read an entry's origins and prove it still holds
//
// `verifyAssetEntry` returns a protocol `ArtifactRef` style record
// (`{ content, bytes, dependencies }`), so a host can hand the verified entry to
// the evidence layer (`createEvidenceService().recordReceipt` / `sealArtifact`)
// without the catalog importing anything from `src/evidence/`. That boundary is
// deliberate: a plugin may only reach the host through the public SDK and the
// ports the host injects, which `scripts/check.mjs` enforces statically.

export {
  PORT_FAILURE_CODES,
  REPOSITORY_PORT_VERSION,
  ENDPOINT_ID_PATTERN,
  CatalogError,
  assertLogicalPath,
  createLocalFileRepository,
  resolveDeclaredReference,
} from './repository_port.mjs';

export {
  ASSET_ID_PATTERN,
  CATALOG_SCHEMA,
  CATALOG_VERSION,
  DESCRIPTOR_SUFFIX,
  IDENTITY_SCHEMA,
  buildAssetCatalog,
  computeAssetId,
  verifyAssetEntry,
} from './scanner.mjs';

export { queryCatalog as queryAssetCatalog } from './query.mjs';
