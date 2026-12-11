/**
 * Maho Studio - asset library: the view the semantic layer reads.
 *
 * WHY THIS MODULE EXISTS
 *   The semantic card builder and the co-occurrence distiller were written against a catalog document
 *   whose list of assets is called `assets` and whose entries carry fifteen fields. The rebuilt index
 *   calls that list `entries` and derives some of those fields itself. Rather than write a second
 *   catalog document to disk in the old shape - which is what a compatibility projection would have
 *   meant - the two vendors are handed this in-memory view, produced from the one canonical index.
 *
 *   Keeping it in memory matters: the old shape carried fields named after a version-control system
 *   this library does not have, and a file written in that shape would put that vocabulary back into a
 *   repository whose whole point is that a library is a directory.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Read and parse a JSON file, or return null. Shared by the vendored semantic modules. */
export function readJsonIfExists(absolutePath) {
  if (existsSync(absolutePath) === false) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(absolutePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Surface roles that imply an asset emits light, so a card can say so without guessing. */
const EMISSIVE_SURFACE_TYPES = Object.freeze(['Emissive']);

/** Surface roles that imply translucency. */
const TRANSLUCENT_SURFACE_TYPES = Object.freeze(['Glass', 'Water', 'Translucent']);

/**
 * Project the canonical index into the shape the semantic builder consumes.
 *
 * Every field is either carried over or derived from something the passport already recorded; nothing
 * is invented to fill a slot the rebuilt library does not have.
 *
 * @param {object} index a canonical `maho.asset_library.catalog_index/v1`
 * @returns {{ $type: string, $version: number, assets: object[] }}
 */
export function buildSemanticCatalogView(index) {
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  return {
    $type: 'MahoSemanticCatalogView',
    $version: 1,
    assets: entries.map((entry) => ({
      assetId: entry.assetId,
      assetName: entry.assetName,
      // The rebuilt library has exactly one asset form; there is no material-as-asset category left.
      assetType: 'Mesh',
      categoryType: entry.categoryType,
      subCategory: entry.subCategory,
      placementSurfaceType: entry.placementSurfaceType,
      scaleClassType: entry.scaleClassType,
      frontAxisType: entry.frontAxisType,
      sizeMeters: [...entry.sizeMeters],
      keywords: [...(entry.keywords ?? [])],
      styleTags: [],
      // No stored picture exists, so there is nothing to point at.
      boothPreviewPath: null,
      dominantColorsRgb: [],
      hasEmissive: (entry.slotSurfaceTypes ?? []).some((surface) => EMISSIVE_SURFACE_TYPES.includes(surface)),
      hasTransparency: (entry.slotSurfaceTypes ?? []).some((surface) => TRANSLUCENT_SURFACE_TYPES.includes(surface)),
    })),
  };
}

/**
 * Read a library's canonical index and return the semantic view of it.
 *
 * @param {string} rootDirectory
 * @returns {{ $type: string, $version: number, assets: object[] } | null}
 */
export function readCatalogIndexForSemantics(rootDirectory) {
  const document = readJsonIfExists(path.join(rootDirectory, 'Catalog', 'catalog_index.json'));
  return document === null ? null : buildSemanticCatalogView(document);
}