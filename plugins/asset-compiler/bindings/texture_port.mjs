// C17 — the texture source port.
//
// The compiler must never read a texture by guessing at a path, and it must
// never read one *at all* through a dependency on the asset library: a plugin
// may only reach another plugin through a port the host injects. So the port is
// defined here as the smallest useful shape —
//
//   readFile(logicalPath) -> Result<{ bytes, contentDigest, byteLength }>
//
// which happens to be exactly the shape C16's read-only catalog repository
// already implements. A test (and a host) can therefore inject the catalog
// endpoint itself, with no adapter in between; `createLocalTexturePort` is only
// the default adapter for a caller that has a directory and nothing else.
//
// `resolveTexture` is the one place where a declared channel becomes bytes, and
// it verifies the declared digest before the bytes are ever embedded. A texture
// that was swapped after the table was written is refused here, not discovered
// later by a renderer.

import { createHash } from 'node:crypto';
import { realpathSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { checkLogicalRelativePath } from './binding_schema.mjs';

export const TEXTURE_PORT_VERSION = 1;
export const TEXTURE_PORT_FAILURE_CODES = Object.freeze([
  'PathNotFound',
  'NotAFile',
  'NotADirectory',
  'PathUnreadable',
  'UnsafeRelativePath',
  'SymlinkEscape',
  'TextureRootUnavailable',
  'TextureEndpointIdInvalid',
]);

export class TexturePortError extends TypeError {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'TexturePortError';
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, message, detail = null) {
  throw new TexturePortError(code, message, detail);
}

function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function rejection(code, message) {
  return { statusType: 'Rejected', diagnostics: [{ code, severityType: 'Error', message }] };
}

/** Identify the two image formats glTF 2.0 allows, from the bytes alone. */
export function detectImageMimeType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A read-only texture port over one directory.
 *
 * The root is `realpath`-ed once at creation and re-checked on every read, so a
 * symlink that was planted after the port was created cannot lift a read outside
 * the endpoint. Creation answers a `Result` rather than throwing, because an
 * unreadable bank and an empty bank are different facts and a caller must be
 * able to tell them apart.
 */
export function createLocalTexturePort(options = {}) {
  const { endpointId, rootDirectory } = options;
  if (typeof endpointId !== 'string' || endpointId.length === 0) {
    return rejection('TextureEndpointIdInvalid', 'the endpoint id must be a non-empty string');
  }
  if (typeof rootDirectory !== 'string' || !isAbsolute(rootDirectory)) {
    return rejection('TextureRootUnavailable', 'the root directory must be an absolute path');
  }
  const root = realpathOrNull(resolve(rootDirectory));
  if (root === null) return rejection('TextureRootUnavailable', 'the root directory does not exist');
  let rootIsDirectory = false;
  try {
    rootIsDirectory = statSync(root).isDirectory();
  } catch {
    rootIsDirectory = false;
  }
  if (!rootIsDirectory) return rejection('TextureRootUnavailable', 'the root is not a directory');

  const port = {
    endpointId,
    portVersion: TEXTURE_PORT_VERSION,
    readFile(relativePath) {
      const shapeError = checkLogicalRelativePath(relativePath);
      if (shapeError !== null) return rejection('UnsafeRelativePath', `"${relativePath}": ${shapeError}`);
      const target = realpathOrNull(join(root, ...relativePath.split('/')));
      // The prefix test is on the resolved path, so "a/../../b" and a symlink to
      // the parent are both refused for the same reason.
      if (target === null || !(target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) {
        return rejection('PathNotFound', `"${relativePath}" does not resolve inside endpoint "${endpointId}"`);
      }
      if (!isFile(target)) return rejection('NotAFile', `"${relativePath}" is not a file`);
      let bytes;
      try {
        bytes = new Uint8Array(readFileSync(target));
      } catch {
        return rejection('PathUnreadable', `"${relativePath}" is unreadable`);
      }
      return {
        statusType: 'Ok',
        value: { bytes, contentDigest: digestOfBytes(bytes), byteLength: bytes.byteLength },
      };
    },
  };
  return { statusType: 'Ok', value: port };
}

/**
 * Resolve one declared channel to bytes through an injected port.
 *
 * The order is: endpoint reached → bytes read → format understood → digest
 * matches. Every early return names the fact that failed, because "the texture
 * is wrong" is not actionable and "the texture is a different byte sequence than
 * the one this table confirmed" is.
 */
export async function resolveTexture(port, channel) {
  if (port === null || typeof port !== 'object' || typeof port.readFile !== 'function') {
    return rejection('TexturePortMissing', 'no texture port was injected');
  }
  const origin = channel.sourceOrigin;
  if (port.endpointId !== origin.endpointId) {
    return rejection(
      'TextureEndpointNotProvided',
      `the ${channel.channelType} channel resolves through endpoint "${origin.endpointId}", the injected port is "${port.endpointId}"`,
    );
  }
  let answer;
  try {
    answer = await port.readFile(origin.relativePath);
  } catch (error) {
    return rejection('TextureReadFailed', `reading "${origin.relativePath}" threw: ${error && error.message}`);
  }
  if (answer === null || typeof answer !== 'object' || answer.statusType !== 'Ok') {
    const diagnostic = answer && Array.isArray(answer.diagnostics) ? answer.diagnostics[0] : null;
    return {
      statusType: 'Rejected',
      diagnostics: [
        {
          code: diagnostic && diagnostic.code ? diagnostic.code : 'TextureReadFailed',
          severityType: 'Error',
          message:
            diagnostic && diagnostic.message
              ? `the ${channel.channelType} texture could not be read: ${diagnostic.message}`
              : `the ${channel.channelType} texture could not be read`,
        },
      ],
    };
  }
  const value = answer.value ?? {};
  const bytes = value.bytes instanceof Uint8Array ? value.bytes : value.bytes instanceof ArrayBuffer ? new Uint8Array(value.bytes) : null;
  if (bytes === null) return rejection('TextureReadFailed', `the port returned no bytes for "${origin.relativePath}"`);
  const contentDigest = digestOfBytes(bytes);
  if (contentDigest !== channel.contentDigest) {
    return {
      statusType: 'Rejected',
      diagnostics: [
        {
          code: 'TextureDigestMismatch',
          severityType: 'Error',
          message:
            `the ${channel.channelType} texture at "${origin.endpointId}:${origin.relativePath}" is ${contentDigest}, ` +
            `the binding table confirmed ${channel.contentDigest}`,
          detail: {
            channelType: channel.channelType,
            declaredContentDigest: channel.contentDigest,
            actualContentDigest: contentDigest,
          },
        },
      ],
    };
  }
  const mimeType = detectImageMimeType(bytes);
  if (mimeType === null) {
    return rejection(
      'TextureFormatUnsupported',
      `the ${channel.channelType} texture at "${origin.relativePath}" is neither PNG nor JPEG`,
    );
  }
  return {
    statusType: 'Ok',
    value: {
      channelType: channel.channelType,
      bytes,
      byteLength: bytes.byteLength,
      contentDigest,
      mimeType,
      endpointId: origin.endpointId,
      relativePath: origin.relativePath,
      assetId: channel.assetId,
      colorSpaceType: channel.colorSpaceType,
      uvChannel: channel.uvChannel,
      sampler: channel.sampler,
    },
  };
}

export { digestOfBytes as textureDigestOfBytes };

/** Guard for host code that would otherwise pass an unresolved endpoint id. */
export function assertTexturePort(port) {
  if (port === null || typeof port !== 'object' || typeof port.readFile !== 'function' || typeof port.endpointId !== 'string') {
    fail('TexturePortShape', 'a texture port must expose endpointId and readFile(relativePath)');
  }
  return port;
}
