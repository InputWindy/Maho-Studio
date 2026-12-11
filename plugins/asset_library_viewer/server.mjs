/**
 * Maho Studio - asset library viewer: HTTP server.
 *
 * Zero dependencies on purpose. Node's own `http` module serves three JSON routes, four static files
 * and the library's binary content; the browser receives the ES modules that live in `web/` without a
 * build step, a transpiler or a bundler. That is the whole reason this file exists rather than a
 * framework: a viewer that needs `npm install` before it can show a directory of `.glb` files would be
 * the heaviest part of a repository whose contract is "clone and run".
 *
 * ROUTES
 *   GET /                      the page
 *   GET /app.mjs /viewer.mjs /styles.css   the browser modules, served as they are on disk
 *   GET /api/info              counts and provenance
 *   GET /api/assets            list, filtered and paged
 *   GET /api/assets/<id>       one asset: passport, semantic card, neighbours
 *   GET /files/<path>          a file inside the library (mesh, texture), path-guarded
 *
 * Anything else is a 404 with a JSON body, so a typo in the browser surfaces as a message rather than
 * as an empty page.
 */

import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LibraryViewError,
  describeLibrary,
  listAssets,
  loadLibrary,
  readAssetDetail,
  resolveLibraryFile,
} from './view_model.mjs';

const WEB_DIRECTORY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');

/** The only static files the page asks for, with their content types. */
const STATIC_FILES = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/viewer.mjs': ['viewer.mjs', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
});

/** Content types for library files, by extension. */
const BINARY_CONTENT_TYPES = Object.freeze({
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
});

function sendJson(response, statusCode, payload) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function sendText(response, statusCode, body, contentType) {
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  });
  response.end(buffer);
}

/**
 * Serve one library file, streaming it so a 100 MB texture does not have to be held in memory.
 *
 * @param {string} rootDirectory
 * @param {http.IncomingMessage} request
 * @param {http.ServerResponse} response
 * @param {string} requestPath
 */
function serveLibraryFile(rootDirectory, request, response, requestPath) {
  const relative = requestPath.slice('/files/'.length);
  const absolute = resolveLibraryFile(rootDirectory, relative);
  if (absolute === null) {
    // Deliberately one answer for "outside the root", "not a file" and "does not exist": distinguishing
    // them would let a caller probe the filesystem through a viewer.
    sendJson(response, 404, { ok: false, error: { code: 'FILE_NOT_FOUND' } });
    return;
  }
  const contentType = BINARY_CONTENT_TYPES[path.extname(absolute).toLowerCase()] ?? 'application/octet-stream';
  const stats = statSync(absolute);
  response.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stats.size,
    // The library is content-addressed and immutable between publishes, so a mesh may be cached.
    'Cache-Control': 'public, max-age=300',
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  const stream = createReadStream(absolute);
  stream.on('error', () => {
    response.destroy();
  });
  stream.pipe(response);
}

/**
 * Start the viewer.
 *
 * @param {{ rootDirectory: string, port?: number, host?: string }} options
 * @returns {Promise<{ url: string, port: number, host: string, close: () => Promise<void> }>}
 */
export async function startLibraryViewer(options) {
  const rootDirectory = path.resolve(options.rootDirectory);
  if (existsSync(rootDirectory) === false || statSync(rootDirectory).isDirectory() === false) {
    throw new LibraryViewError('the library root is not a directory', { code: 'LIBRARY_ROOT_MISSING' });
  }
  // Read the catalog once before binding: a server that starts and then refuses every request would
  // look to a browser exactly like an empty library, which is the one failure a viewer must not fake.
  loadLibrary(rootDirectory);

  const server = http.createServer((request, response) => {
    let url;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      sendJson(response, 400, { ok: false, error: { code: 'BAD_REQUEST' } });
      return;
    }
    const requestPath = decodeURIComponent(url.pathname);

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED' } });
      return;
    }

    try {
      if (requestPath.startsWith('/files/')) {
        serveLibraryFile(rootDirectory, request, response, requestPath);
        return;
      }

      const staticEntry = STATIC_FILES[requestPath];
      if (staticEntry !== undefined) {
        const [fileName, contentType] = staticEntry;
        sendText(response, 200, readWebFile(fileName), contentType);
        return;
      }

      // The library documents are re-read per request: publishing while the page is open should show
      // the new catalog on the next refresh, not after a restart.
      if (requestPath === '/api/info') {
        sendJson(response, 200, { ok: true, ...describeLibrary(loadLibrary(rootDirectory)) });
        return;
      }
      if (requestPath === '/api/assets') {
        const library = loadLibrary(rootDirectory);
        sendJson(response, 200, {
          ok: true,
          ...listAssets(library, {
            q: url.searchParams.get('q') ?? '',
            categoryType: url.searchParams.get('categoryType') ?? '',
            semanticProfileType: url.searchParams.get('semanticProfileType') ?? '',
            limit: Number.parseInt(url.searchParams.get('limit') ?? '60', 10),
            offset: Number.parseInt(url.searchParams.get('offset') ?? '0', 10),
          }),
        });
        return;
      }
      if (requestPath.startsWith('/api/assets/')) {
        const assetId = requestPath.slice('/api/assets/'.length);
        const library = loadLibrary(rootDirectory);
        sendJson(response, 200, { ok: true, ...readAssetDetail(library, assetId) });
        return;
      }

      sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', path: requestPath } });
    } catch (error) {
      const code = error instanceof LibraryViewError ? error.code : 'INTERNAL_ERROR';
      const statusCode = code === 'ASSET_NOT_FOUND' ? 404 : code === 'INTERNAL_ERROR' ? 500 : 409;
      sendJson(response, statusCode, {
        ok: false,
        error: { code, message: error?.message ?? String(error) },
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const host = options.host ?? '127.0.0.1';
  return {
    url: `http://${host}:${address.port}/`,
    host,
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Keep-alive sockets from `fetch` would otherwise hold the event loop open for seconds after
        // the caller asked the viewer to stop.
        server.closeAllConnections?.();
      }),
  };
}

/** Read one file from `web/`; the name comes from a closed table, never from the request. */
function readWebFile(fileName) {
  const absolute = path.join(WEB_DIRECTORY, fileName);
  if (existsSync(absolute) === false) {
    throw new LibraryViewError(`viewer asset "${fileName}" is missing from the plugin`, {
      code: 'VIEWER_ASSET_MISSING',
    });
  }
  return readFileSync(absolute, 'utf8');
}