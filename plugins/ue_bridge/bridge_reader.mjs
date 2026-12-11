/**
 * Maho Studio - UE bridge ingest plugin: export reader.
 *
 * The mapping from an export tree to a frozen `asset_source_package` is shared (`src/support`), because
 * two different ingest paths produce the same tree: this plugin reads one that already exists, and the
 * bundle plugin writes one first. Keeping one mapper here means a fix to the mapping cannot fix only
 * one of the two paths.
 *
 * This module therefore stays deliberately thin: it is the plugin's public name for that shared reader,
 * plus a re-export of the error type so a caller can catch plugin failures without importing support
 * internals.
 */

export {
  EXPORT_MANIFEST_FILE_NAME as BRIDGE_MANIFEST_FILE_NAME,
  UeExportManifestError as UeBridgeIngestError,
  locateExportManifest as locateBridgeManifest,
  readUeExportManifest as readUeBridgeExport,
} from '../../src/support/ue_export_manifest.mjs';