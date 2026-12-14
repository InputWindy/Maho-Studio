// Detect a part that is still being written to disk.
//
// A producer status of `Sealed` is a declaration about intent, and a declaration is
// not evidence: the bytes on disk can still be mid-write, or a second process can
// hold a lock while it rewrites the file. Assembling such a file reads a torn project.
//
// The signals below are the file-system conventions a writer actually leaves behind,
// not invented flags:
//
//   <project>.blend@            Blender's own save temporary. `blender --background`
//                              writes `<path>@` and renames it over `<path>` when the
//                              save completes, so a standing `@` file is a save in
//                              flight or a save that died half way.
//   <project>.blend.lock/.lck   a lock taken by a producer or an editor.
//   <project>.lock              the same lock named after the project stem.
//   .tmp/.temp/.writing/.part   a staging write that has not been renamed yet.
//   ~ / .swp                    an editor's unsaved buffer or swap file.
//
// A stale marker is reported exactly like a live one: this layer cannot prove that
// the writer is gone, and guessing would assemble a file nobody promised was final.
// `.blend1` is deliberately *not* a marker — Blender's backup of the previous save is
// a legitimate artefact of a finished write.

import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const WRITE_MARKER_SOURCE_TYPES = Object.freeze(['BlenderSaveTemp', 'LockFile', 'TemporaryWrite', 'SwapFile']);

const PROJECT_SUFFIXES = Object.freeze([
  { suffix: '@', sourceType: 'BlenderSaveTemp' },
  { suffix: '.lock', sourceType: 'LockFile' },
  { suffix: '.lck', sourceType: 'LockFile' },
  { suffix: '.tmp', sourceType: 'TemporaryWrite' },
  { suffix: '.temp', sourceType: 'TemporaryWrite' },
  { suffix: '.writing', sourceType: 'TemporaryWrite' },
  { suffix: '.part', sourceType: 'TemporaryWrite' },
  { suffix: '~', sourceType: 'SwapFile' },
  { suffix: '.swp', sourceType: 'SwapFile' },
]);

const STEM_SUFFIXES = Object.freeze([
  { suffix: '.lock', sourceType: 'LockFile' },
  { suffix: '.lck', sourceType: 'LockFile' },
  { suffix: '.blend.lock', sourceType: 'LockFile' },
  { suffix: '.blend.tmp', sourceType: 'TemporaryWrite' },
  { suffix: '.blend.writing', sourceType: 'TemporaryWrite' },
]);

function stemOf(blendPath) {
  const name = basename(blendPath);
  return name.toLowerCase().endsWith('.blend') ? name.slice(0, -'.blend'.length) : name;
}

/**
 * Every marker path that would prove a write is in flight for this project.
 *
 * Exported so a test (and a reader) can see the exact convention instead of trusting
 * a hidden list, and so a producer can deliberately remove its own marker.
 */
export function writeMarkerCandidates(blendPath) {
  const directory = dirname(blendPath);
  const project = basename(blendPath);
  const stem = stemOf(blendPath);
  const seen = new Set();
  const candidates = [];
  const push = (name, sourceType) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ markerPath: join(directory, name), markerName: name, sourceType });
  };
  for (const entry of PROJECT_SUFFIXES) push(`${project}${entry.suffix}`, entry.sourceType);
  for (const entry of STEM_SUFFIXES) push(`${stem}${entry.suffix}`, entry.sourceType);
  return candidates;
}

/**
 * Look for a lock or a half-finished write next to a part project.
 *
 * Read only: one directory listing, no probing of the project itself.
 */
export function detectWriteInProgressMarkers(blendPath) {
  const directory = dirname(blendPath);
  let names;
  try {
    names = new Set(readdirSync(directory).map((name) => name.toLowerCase()));
  } catch (error) {
    return {
      statusType: 'Unreadable',
      blendPath,
      markers: [],
      diagnostics: [
        {
          code: 'PartUnreadable',
          severityType: 'Error',
          message: `the directory of ${basename(blendPath)} could not be listed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
  const markers = writeMarkerCandidates(blendPath).filter((candidate) => names.has(candidate.markerName.toLowerCase()));
  return { statusType: markers.length === 0 ? 'Clear' : 'Marked', blendPath, markers, diagnostics: [] };
}
