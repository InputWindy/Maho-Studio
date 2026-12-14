// Deterministic source inventory and encoding gate for the delivered tree.
// Every delivered text file must be UTF-8 without a BOM and must contain LF only.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const root = join(import.meta.dirname, '..');

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tga',
  '.glb', '.gltf.bin', '.fbx', '.blend', '.zip', '.7z', '.gz', '.tar',
  '.bin', '.exe', '.dll', '.so', '.dylib', '.pdf', '.woff', '.woff2',
  '.ttf', '.otf', '.mp4', '.mov', '.wav', '.mp3', '.pyc',
]);

export class SourceError extends Error {
  constructor(code, file, message) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
    this.file = file;
  }
}

function toPosix(path) {
  return path.split(sep).join('/');
}

// Fixed delivery policy, checked against the repository .gitignore by tests.
// A target's own ignore file cannot grant itself an exemption from checks.
const PRIVATE_ROOTS = new Set(['engine', 'coverage', '.local', 'models', 'checkpoints', '.venv']);
const OUTPUT_DIRS = new Set(['Saved', '.cache', '__pycache__']);

function isExcluded(file, entry) {
  if (entry.name === '.git' || /\.(?:log|tmp|swp|bak|pyc)$/.test(entry.name)) return true;
  if (!entry.isDirectory()) return false;
  return PRIVATE_ROOTS.has(file) || OUTPUT_DIRS.has(entry.name)
    || file === 'datasets/releases'
    || /^datasets\/baselines\/[^/]+\/(?:raw|local)$/.test(file)
    || /^datasets\/(?:curated|splits)\/[^/]+\/records$/.test(file);
}

function isTextPath(file) {
  const lower = file.toLowerCase();
  if (lower.endsWith('.d.ts')) return true;
  const dot = lower.lastIndexOf('.');
  const extension = dot === -1 ? '' : lower.slice(dot);
  if (extension === '') return true;
  return !BINARY_EXTENSIONS.has(extension);
}

function* walk(directory, targetRoot, onDependency) {
  const entries = readdirSync(directory, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    const file = toPosix(relative(targetRoot, absolute));
    if (isExcluded(file, entry)) continue;
    if (entry.name === 'node_modules' && (entry.isDirectory() || entry.isSymbolicLink())) {
      onDependency?.(file);
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      yield* walk(absolute, targetRoot, onDependency);
    } else if (entry.isFile() && isTextPath(entry.name)) {
      yield { file, absolute };
    }
  }
}

export function listSourceFiles(targetRoot = root, onDependency) {
  const files = Array.from(walk(targetRoot, targetRoot, onDependency));
  files.sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
  return files;
}

export function readSource(absolute, displayPath = absolute) {
  const bytes = readFileSync(absolute);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new SourceError('source.bom', displayPath, `${displayPath} starts with a UTF-8 byte-order mark`);
  }
  if (bytes.includes(0x0d)) {
    throw new SourceError('source.crlf', displayPath, `${displayPath} contains a carriage return; only LF is allowed`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SourceError('source.utf8', displayPath, `${displayPath} is not valid UTF-8`);
  }
}

export function* sources(targetRoot = root) {
  for (const entry of listSourceFiles(targetRoot)) {
    yield { ...entry, text: readSource(entry.absolute, entry.file) };
  }
}
