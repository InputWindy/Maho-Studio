/**
 * Maho Studio - UE bundle ingest plugin: bundle to export tree, then to package.
 *
 * WHY THIS PLUGIN EXISTS
 *   The editor-side export writes a *bundle*: several documents plus binary payloads, in the engine's
 *   own axes and units. The library consumes an *export tree*: one manifest, metres, engine-agnostic
 *   axes, one `.glb` per mesh. The converter in the middle used to live only in the engine repository,
 *   which meant "import a bundle" required a second checkout and a second toolchain. It lives here now,
 *   behind the same plugin seam as every other ingest path.
 *
 * WHAT IS VENDORED AND WHAT IS NOT
 *   `vendor/converter/` holds the conversion core unchanged: coordinate maths, GLB re-encoding, material
 *   translation, world emission, texture flipping, bundle validation, the licence audit and the
 *   completeness report. It is vendored rather than rewritten because the conversion has a BYTE
 *   contract (canonical number formatting, content hashing, PNG scanline filters) that its own golden
 *   outputs depend on; a fresh implementation would silently drift from every bundle converted before.
 *
 *   Two modules are deliberately NOT vendored: the ones that launch an external application (an editor
 *   or the game host). Driving a host process is not an ingest adapter's job, and pulling them in would
 *   make the plugin depend on somebody's machine having that application installed.
 *
 * WHERE IT WRITES
 *   The conversion is a genuine artefact, not a scratch file, so the tree is written to a caller-chosen
 *   directory (default: a sibling of the bundle) and its path is reported back as the payload root. The
 *   publisher then resolves the package's relative paths against that root, which is what lets one
 *   command go from a bundle to a populated library.
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { PgpError } from '../../src/core/canonical.mjs';
import { readUeExportManifest } from '../../src/support/ue_export_manifest.mjs';
import { convertBundle } from './vendor/converter/bridge_pipeline.mjs';

/** The documents a bundle directory must carry for conversion to be possible. */
export const BUNDLE_REQUIRED_FILE_NAMES = Object.freeze([
  'bundle_manifest.json',
  'world.json',
  'materials.json',
]);

/** Raised when a bundle cannot be converted. */
export class UeBundleIngestError extends PgpError {
  /** @param {string} message @param {{ code?: string, details?: object }} [options] */
  constructor(message, options = {}) {
    super(message, {
      name: 'UeBundleIngestError',
      code: options.code ?? 'UE_BUNDLE_INGEST_ERROR',
      details: options.details ?? {},
    });
    this.name = 'UeBundleIngestError';
  }
}

/**
 * Convert a bundle into an export tree, then read that tree as a frozen package.
 *
 * @param {{
 *   rootDirectory: string,
 *   outputDirectory?: string | null,
 *   sourceType?: string | null,
 *   outputModeType?: string | null,
 *   strictCommercial?: boolean,
 *   skipValidation?: boolean,
 *   categoryTypeOverrides?: object | null,
 *   treatColor0AsSemanticMasks?: boolean,
 * }} input
 * @returns {Promise<{
 *   assetSourcePackage: object,
 *   payloadRootDirectory: string,
 *   diagnostics: object,
 * }>}
 */
export async function ingestUeBundle(input) {
  if (!input || typeof input.rootDirectory !== 'string' || input.rootDirectory.length === 0) {
    throw new UeBundleIngestError('ingestUeBundle requires a rootDirectory (the bundle directory)', {
      code: 'INVALID_ROOT',
    });
  }
  const bundleDirectory = path.resolve(input.rootDirectory);
  if (!existsSync(bundleDirectory) || !statSync(bundleDirectory).isDirectory()) {
    throw new UeBundleIngestError('the bundle root is not a directory', { code: 'INVALID_ROOT' });
  }
  const missing = BUNDLE_REQUIRED_FILE_NAMES.filter(
    (fileName) => !existsSync(path.join(bundleDirectory, fileName)),
  );
  if (missing.length > 0) {
    throw new UeBundleIngestError(
      `the bundle is missing ${missing.join(', ')}; this is not a bridge bundle directory`,
      { code: 'BUNDLE_INCOMPLETE', details: { missing } },
    );
  }

  const outputDirectory =
    typeof input.outputDirectory === 'string' && input.outputDirectory.length > 0
      ? path.resolve(input.outputDirectory)
      : path.join(bundleDirectory, 'maho-export');
  if (outputDirectory === bundleDirectory) {
    throw new UeBundleIngestError('the export tree may not overwrite the bundle it was read from', {
      code: 'OUTPUT_OVERWRITES_INPUT',
    });
  }

  let conversion;
  try {
    conversion = await convertBundle({
      bundleDir: bundleDirectory,
      outDir: outputDirectory,
      outputModeType: input.outputModeType ?? 'LegacyAndWaveA',
      strictCommercial: input.strictCommercial === true,
      skipValidation: input.skipValidation === true,
    });
  } catch (error) {
    throw new UeBundleIngestError(`the bundle could not be converted: ${error?.message ?? String(error)}`, {
      code: error?.code ?? 'CONVERSION_FAILED',
      details: error?.details ?? {},
    });
  }

  const { assetSourcePackage, diagnostics } = readUeExportManifest({
    rootDirectory: outputDirectory,
    sourceType: input.sourceType ?? 'UeImported',
    categoryTypeOverrides: input.categoryTypeOverrides ?? null,
    treatColor0AsSemanticMasks: input.treatColor0AsSemanticMasks === true,
  });

  return {
    assetSourcePackage,
    payloadRootDirectory: outputDirectory,
    diagnostics: {
      ...diagnostics,
      exportTreeDirectory: outputDirectory,
      conversion: {
        artifactCount: Array.isArray(conversion?.artifacts) ? conversion.artifacts.length : null,
        reportType: conversion?.report?.$type ?? null,
        completed: conversion?.report?.completed ?? null,
      },
    },
  };
}