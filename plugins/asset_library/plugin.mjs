/**
 * Maho Studio - asset library plugin: entry.
 *
 * One hook. The library is a data source, not a service: it reads a directory and hands back the
 * frozen package. There is deliberately no thumbnail, no renderer and no engine call in this
 * plugin - previewing an entry is the browser's job, and rendering it is a backend's job.
 */

import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';
import { readAssetLibrary } from './core/reader.mjs';

/**
 * @param {{ manifest: object }} context
 * @returns {{ manifest: object, hooks: object }}
 */
export default function createAssetLibraryPlugin({ manifest }) {
  return definePgpPlugin({
    manifest,
    hooks: {
      /**
       * Resolve a library directory into a frozen `asset_source_package`.
       *
       * @param {{ rootDirectory: string }} request
       */
      resolveIngestSource(request) {
        if (typeof request.rootDirectory !== 'string' || request.rootDirectory.length === 0) {
          throw new TypeError('AssetLibraryCatalog requires `rootDirectory`');
        }
        const { assetSourcePackage, diagnostics } = readAssetLibrary({
          rootDirectory: request.rootDirectory,
          assetIds: request.assetIds ?? null,
          packageId: request.packageId ?? null,
          sourceType: request.sourceType ?? null,
          kitName: request.kitName ?? null,
        });
        return { assetSourcePackage, diagnostics };
      },
    },
  });
}