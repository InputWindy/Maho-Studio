/**
 * Maho Studio - UE bridge ingest plugin: entry.
 *
 * The whole plugin surface is one hook. Everything engine-specific lives behind it, and everything
 * engine-specific is a *reader*: this plugin produces a frozen package and nothing else. It does
 * not know about operators, stages, scenes or materials beyond the vocabulary the frozen schema
 * already defines.
 *
 * The default export is a factory so the loader can hand the plugin its own manifest without the
 * plugin having to read a file twice or trust a global.
 */

import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';
import { readUeBridgeExport } from './bridge_reader.mjs';

/**
 * @param {{ manifest: object }} context
 * @returns {{ manifest: object, hooks: object }}
 */
export default function createUeBridgePlugin({ manifest }) {
  return definePgpPlugin({
    manifest,
    hooks: {
      /**
       * Resolve an export directory into a frozen `asset_source_package`.
       *
       * @param {{ rootDirectory: string }} request
       */
      resolveIngestSource(request) {
        if (typeof request.rootDirectory !== 'string' || request.rootDirectory.length === 0) {
          throw new TypeError('UeBridgeExport requires `rootDirectory`');
        }
        const { assetSourcePackage, diagnostics } = readUeBridgeExport({
          rootDirectory: request.rootDirectory,
          manifestPath: request.manifestPath ?? null,
          packageId: request.packageId ?? null,
          sourceType: request.sourceType ?? null,
          frontAxisTypeOverride: request.frontAxisTypeOverride ?? null,
          pivotTypeOverride: request.pivotTypeOverride ?? null,
          categoryTypeOverrides: request.categoryTypeOverrides ?? null,
          treatColor0AsSemanticMasks: request.treatColor0AsSemanticMasks === true,
        });
        return { assetSourcePackage, diagnostics, payloadRootDirectory: request.rootDirectory };
      },
    },
  });
}