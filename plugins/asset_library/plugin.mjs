/**
 * Maho Studio - asset library plugin: entry.
 *
 * Two hooks, both about the same format: read a library directory into the frozen package, and write
 * assets back into a library directory. There is deliberately no thumbnail, no renderer and no
 * engine call anywhere in this plugin - previewing an entry is the browser's job, and rendering it
 * is a backend's job.
 */

import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';
import { readAssetLibrary } from './core/reader.mjs';
import { publishAssetsToLibrary } from './core/publisher.mjs';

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

      /**
       * Publish assets into a library directory.
       *
       * @param {{ rootDirectory: string, items?: object[], assetSourcePackage?: object }} request
       */
      publishAssets(request) {
        if (typeof request.rootDirectory !== 'string' || request.rootDirectory.length === 0) {
          throw new TypeError('AssetLibraryCatalog publish requires `rootDirectory`');
        }
        return publishAssetsToLibrary({
          rootDirectory: request.rootDirectory,
          items: request.items,
          assetSourcePackage: request.assetSourcePackage,
          payloadRootDirectory: request.payloadRootDirectory,
          overwritePolicyType: request.overwritePolicyType ?? 'Reject',
          dryRun: request.dryRun === true,
          kitId: request.kitId ?? null,
          kitName: request.kitName ?? null,
        });
      },
    },
  });
}