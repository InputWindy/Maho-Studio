/**
 * Maho Studio - asset library viewer plugin: entry.
 *
 * One hook. It serves a library and returns a handle that stops it; nothing is mutated, and the plugin
 * never starts a server on its own - a caller decides where and when.
 */

import { definePgpPlugin } from '../../src/core/plugin_contract.mjs';
import { startLibraryViewer } from './server.mjs';

/**
 * @param {{ manifest: object }} context
 * @returns {{ manifest: object, hooks: object }}
 */
export default function createAssetLibraryViewerPlugin({ manifest }) {
  return definePgpPlugin({
    manifest,
    hooks: {
      /**
       * Present a library over HTTP.
       *
       * @param {{ rootDirectory: string, port?: number, host?: string }} request
       */
      serveLibraryView(request) {
        if (typeof request?.rootDirectory !== 'string' || request.rootDirectory.length === 0) {
          throw new TypeError('AssetLibraryCatalog viewing requires `rootDirectory`');
        }
        return startLibraryViewer({
          rootDirectory: request.rootDirectory,
          port: request.port ?? 0,
          host: request.host ?? '127.0.0.1',
        });
      },
    },
  });
}