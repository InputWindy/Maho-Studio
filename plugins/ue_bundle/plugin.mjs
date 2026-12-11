/**
 * Maho Studio - UE bundle ingest plugin: entry.
 *
 * One hook. The conversion is synchronous in shape but genuinely asynchronous in work, so the hook
 * returns a promise and the registry awaits it. Everything engine-specific - axes, units, material
 * graphs, texture flipping - is behind this door; what comes out is the same frozen package every
 * other ingest path produces.
 */

import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';
import { ingestUeBundle } from './bundle_ingest.mjs';

/**
 * @param {{ manifest: object }} context
 * @returns {{ manifest: object, hooks: object }}
 */
export default function createUeBundlePlugin({ manifest }) {
  return definePgpPlugin({
    manifest,
    hooks: {
      /**
       * Resolve a bundle directory into a frozen `asset_source_package`.
       *
       * @param {{ rootDirectory: string }} request
       */
      resolveIngestSource(request) {
        if (typeof request.rootDirectory !== 'string' || request.rootDirectory.length === 0) {
          throw new TypeError('UeBundleExport requires `rootDirectory`');
        }
        return ingestUeBundle({
          rootDirectory: request.rootDirectory,
          outputDirectory: request.outputDirectory ?? null,
          sourceType: request.sourceType ?? null,
          outputModeType: request.outputModeType ?? null,
          strictCommercial: request.strictCommercial === true,
          skipValidation: request.skipValidation === true,
          categoryTypeOverrides: request.categoryTypeOverrides ?? null,
          treatColor0AsSemanticMasks: request.treatColor0AsSemanticMasks === true,
        });
      },
    },
  });
}