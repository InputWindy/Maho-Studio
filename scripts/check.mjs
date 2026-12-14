// Whole-repository delivery gate. Every check returns diagnostics instead of
// throwing so the same functions can be exercised against negative fixtures.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import {
  listSourceFiles,
  readSource,
  SourceError,
  root as repositoryRoot,
} from './sources.mjs';
import {
  PROTOCOL_LOCK_PATH,
  PROTOCOL_REFERENCE_COPIES,
  resolveProtocolLockPathMap,
  verifyProtocolLock,
} from '../sdk/protocol-lock.mjs';

// Built as a character class so this file never contains the forbidden suffix.
const BANNED_SUFFIX = /k[i]nd\b/i;
const MACHINE_PATH = /(?:\b[A-Za-z]:[\\/])|(?:\/(?:Users|home)\/[\w.$-]+(?![A-Za-z0-9._-]))|(?:\\\\[\w.$-]+\\[\w.$-]+)/;
// Locked reference declarations retain the relative imports of the original location.
const FROZEN_ORIGINS = new Map(Object.entries(PROTOCOL_REFERENCE_COPIES).map(([original, copy]) => [copy, original]));
const LOCAL_BUILTINS = new Set(['node:crypto', 'node:path']);
const SDK_BUILTINS = new Set(['node:crypto', 'node:fs', 'node:path', 'node:url']);
const CORE_INTERNAL = ['src/runtime/', 'src/registry/', 'src/coordination/', 'src/evidence/', 'plugins/', 'environment/', 'tools/'];
const PUBLIC_SDK = /^sdk\/(?:index|v1|[^/]+\/index)\.(?:mjs|d\.ts)$/;
const DOMAIN_NAMES = /\b(?:blender|houdini|maho|unreal|deepseek|gltf|glb|fbx)\b/i;

function toPosix(path) {
  return path.split(sep).join('/');
}

function relativePosix(targetRoot, absolute) {
  return toPosix(relative(targetRoot, absolute));
}

function add(diagnostics, code, file, message) {
  diagnostics.push({ code, file, message });
}

function isModuleFile(file) {
  return /\.[cm]?js$/.test(file);
}

function isDeclarationFile(file) {
  return file.endsWith('.d.ts');
}

function under(file, prefix) {
  return file.startsWith(prefix);
}

function checkEncoding(entry, diagnostics) {
  try {
    return readSource(entry.absolute, entry.file);
  } catch (error) {
    if (error instanceof SourceError) {
      add(diagnostics, error.code, entry.file, error.message);
      return null;
    }
    throw error;
  }
}

function checkText(entry, text, diagnostics) {
  if (entry.file !== 'LICENSE' && BANNED_SUFFIX.test(text)) {
    add(diagnostics, 'text.banned-suffix', entry.file, 'The competing classification suffix is forbidden');
  }
  if ((under(entry.file, 'src/core/') || under(entry.file, 'src/operators/')) && DOMAIN_NAMES.test(text)) {
    add(diagnostics, 'layer.domain-name', entry.file, 'Specialised vocabulary belongs in a plugin');
  }
  if (MACHINE_PATH.test(text)) {
    add(diagnostics, 'text.machine-path', entry.file, 'A machine absolute path is not portable');
  }
}

function checkSyntax(targetRoot, entry, diagnostics) {
  try {
    execFileSync(process.execPath, ['--check', entry.absolute], {
      cwd: targetRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (error) {
    const stderr = error.stderr ? error.stderr.toString('utf8').trim().split('\n')[0] : error.message;
    add(diagnostics, 'syntax.invalid', entry.file, `node --check rejected the file: ${stderr}`);
  }
}

function stripDeclarations(text) {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return stripTypeScriptTypes(text);
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

function checkDeclaration(entry, text, diagnostics) {
  let stripped;
  try {
    stripped = stripDeclarations(text);
  } catch (error) {
    add(diagnostics, 'declaration.syntax', entry.file, `Type declarations do not parse: ${error.message}`);
    return;
  }
  const residual = stripped.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  if (/[^\s;]/.test(residual)) {
    add(diagnostics, 'declaration.executable', entry.file, 'A declaration file must contain no executable statement');
  }
}

function tokenize(source) {
  const tokens = [];
  let index = 0;
  const isWordStart = (code) =>
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
  const isWordPart = (code) => isWordStart(code) || (code >= 48 && code <= 57);
  const regexPreceders = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>']);
  const regexKeywords = new Set([
    'return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await',
  ]);
  while (index < source.length) {
    const character = source[index];
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
      index += 1;
      continue;
    }
    if (character === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    if (character === '/') {
      const last = tokens[tokens.length - 1];
      const startsRegex =
        !last ||
        (last.type === 'punct' && regexPreceders.has(last.value)) ||
        (last.type === 'word' && regexKeywords.has(last.value));
      if (startsRegex) {
        index += 1;
        let insideClass = false;
        while (index < source.length) {
          const current = source[index];
          if (current === '\\') {
            index += 2;
            continue;
          }
          if (current === '[') insideClass = true;
          else if (current === ']') insideClass = false;
          else if (current === '/' && !insideClass) {
            index += 1;
            break;
          } else if (current === '\n') {
            break;
          }
          index += 1;
        }
        while (index < source.length && /[A-Za-z]/.test(source[index])) index += 1;
        tokens.push({ type: 'regex', value: '' });
        continue;
      }
    }
    if (character === '"' || character === "'") {
      const quote = character;
      index += 1;
      let value = '';
      while (index < source.length && source[index] !== quote) {
        if (source[index] === '\\') {
          value += source.slice(index, index + 2);
          index += 2;
        } else {
          value += source[index];
          index += 1;
        }
      }
      index += 1;
      tokens.push({ type: 'string', value });
      continue;
    }
    if (character === '`') {
      index += 1;
      while (index < source.length && source[index] !== '`') {
        index += source[index] === '\\' ? 2 : 1;
      }
      index += 1;
      tokens.push({ type: 'template', value: '' });
      continue;
    }
    if (isWordStart(character.charCodeAt(0))) {
      let value = character;
      index += 1;
      while (index < source.length && isWordPart(source[index].charCodeAt(0))) {
        value += source[index];
        index += 1;
      }
      tokens.push({ type: 'word', value });
      continue;
    }
    tokens.push({ type: 'punct', value: character });
    index += 1;
  }
  return tokens;
}

function collectSpecifiers(text) {
  const tokens = tokenize(text);
  const specifiers = new Set();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'word') continue;
    if (tokens[index - 1]?.value === '.') continue;
    const next = tokens[index + 1];
    if (!['import', 'export', 'require'].includes(token.value) || next?.value === '.') continue;
    if (next?.value === '(' && token.value !== 'export') {
      const argument = tokens[index + 2];
      const literal = argument?.type === 'string' && [')', ','].includes(tokens[index + 3]?.value);
      specifiers.add(literal ? argument.value : null);
      continue;
    }
    if (token.value === 'require') continue;
    if (next?.type === 'string') {
      specifiers.add(next.value);
      continue;
    }
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const inner = tokens[cursor];
      if (inner.type === 'word' && inner.value === 'from') {
        if (tokens[cursor + 1]?.type === 'string') specifiers.add(tokens[cursor + 1].value);
        break;
      }
      if (inner.type === 'punct' && inner.value === ';') break;
      if (inner.type === 'word' && (inner.value === 'import' || inner.value === 'export')) break;
    }
  }
  return specifiers;
}

function checkSpecifier(targetRoot, entry, specifier, diagnostics, delivered) {
  const file = entry.file;
  if (specifier === null) {
    if (!under(file, 'test/')) {
      add(diagnostics, 'imports.dynamic', file, 'Production imports require a literal module path');
    }
    return;
  }
  if (/[\\%?#]/.test(specifier)) {
    add(diagnostics, 'imports.noncanonical', file, 'Use plain module paths without escapes, queries or fragments');
    return;
  }
  if (specifier.startsWith('node:')) {
    if (!isBuiltin(specifier)) add(diagnostics, 'imports.unknown-builtin', file, 'Unknown Node built-in module');
    if (under(file, 'src/') && !LOCAL_BUILTINS.has(specifier)) {
      add(diagnostics, 'layer.core-builtin', file, `Neutral code may not use ${specifier}`);
    }
    if (under(file, 'sdk/') && !SDK_BUILTINS.has(specifier)) {
      add(diagnostics, 'layer.sdk-builtin', file, `The plugin SDK may not use ${specifier}`);
    }
    return;
  }
  if (specifier.startsWith('/') || /^[A-Za-z]:[\\/]/.test(specifier)) {
    add(diagnostics, 'imports.absolute', file, `Import "${specifier}" must be repository relative`);
    return;
  }
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    add(diagnostics, 'imports.third-party', file, `Third-party import "${specifier}" is forbidden; Node built-ins only`);
    return;
  }

  const resolved = resolve(dirname(entry.absolute), specifier);
  const target = relativePosix(targetRoot, resolved);
  if (target === '..' || target.startsWith('../') || isAbsolute(target)) {
    add(diagnostics, 'imports.escape', file, `Import "${specifier}" escapes the repository`);
    return;
  }

  if (/^engine(?:\/|$)/i.test(target)) {
    add(diagnostics, 'layer.engine', file, 'The engine submodule is outside the delivery boundary');
  }
  if (!delivered.has(target)) {
    add(diagnostics, 'imports.undelivered', file, `Module ${target} is not in the delivery inventory`);
  }
  if (under(file, 'src/') && !under(target, 'src/')) {
    add(diagnostics, 'layer.src-outside', file, 'Neutral modules may only depend on src modules');
  }
  if (under(file, 'src/core/')) {
    if (!under(target, 'src/core/')) {
      add(diagnostics, 'layer.core-outside', file, `src/core may not import ${target}`);
    }
    for (const prefix of CORE_INTERNAL) {
      if (under(target, prefix) || target.includes(`/${prefix}`)) {
        add(diagnostics, 'layer.core-forbidden', file, `src/core may not import ${prefix}`);
      }
    }
  }
  if (under(file, 'sdk/') && !under(target, 'sdk/') && !under(target, 'src/core/')) {
    add(diagnostics, 'layer.sdk-forbidden', file, `The SDK may not import ${target}`);
  }
  if (under(file, 'plugins/')) {
    const owner = file.split('/')[1];
    if (!under(target, 'plugins/') && !PUBLIC_SDK.test(target)) {
      add(diagnostics, 'layer.plugin-forbidden', file, `A plugin may not import ${target}`);
    }
    if (under(target, 'plugins/') && target.split('/')[1] !== owner) {
      add(diagnostics, 'layer.cross-plugin', file, `A plugin may not import another plugin: ${target}`);
    }
  }
}

function checkImports(targetRoot, entry, text, diagnostics, delivered) {
  const original = FROZEN_ORIGINS.get(entry.file);
  const origin = original ? { file: original, absolute: join(targetRoot, original) } : entry;
  for (const specifier of collectSpecifiers(text)) {
    checkSpecifier(targetRoot, origin, specifier, diagnostics, delivered);
  }
}

function checkPackage(targetRoot, diagnostics) {
  const manifestPath = join(targetRoot, 'package.json');
  if (!existsSync(manifestPath)) {
    add(diagnostics, 'package.missing', 'package.json', 'package.json is required');
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    add(diagnostics, 'package.json', 'package.json', `package.json is not valid JSON: ${error.message}`);
    return;
  }
  if (manifest.type !== 'module') {
    add(diagnostics, 'package.type', 'package.json', 'package.json must set "type": "module"');
  }
  if (manifest.engines?.node !== '>=24.0.0') {
    add(diagnostics, 'package.engines', 'package.json', 'package.json must require Node >=24.0.0');
  }
  const scripts = manifest.scripts ?? {};
  if (scripts.check !== 'node scripts/check.mjs') {
    add(diagnostics, 'package.script', 'package.json', 'The check script must be "node scripts/check.mjs"');
  }
  if (scripts.test !== 'node scripts/test.mjs') {
    add(diagnostics, 'package.script', 'package.json', 'The test script must be "node scripts/test.mjs"');
  }
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const value = manifest[key];
    const size = Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0;
    if (size > 0) add(diagnostics, 'package.dependency', 'package.json', `Third-party ${key} are forbidden`);
  }
  if (Array.isArray(manifest.bundledDependencies) && manifest.bundledDependencies.length > 0) {
    add(diagnostics, 'package.dependency', 'package.json', 'Third-party bundledDependencies are forbidden');
  }
  const exports = manifest.exports;
  if (!exports || typeof exports !== 'object' || Array.isArray(exports)) {
    add(diagnostics, 'package.exports', 'package.json', 'package.json must declare an exports map');
    return;
  }
  for (const key of ['.', './sdk', './sdk/v1', './core']) {
    const target = exports[key];
    if (typeof target !== 'string') {
      add(diagnostics, 'package.exports', 'package.json', `The exports map is missing "${key}"`);
      continue;
    }
    const absolute = resolve(targetRoot, target);
    if (!existsSync(absolute)) {
      add(diagnostics, 'package.exports-target', 'package.json', `The export "${key}" points at a missing file`);
    }
  }
}

function checkProtocolLock(targetRoot, diagnostics) {
  const lockPath = join(targetRoot, ...PROTOCOL_LOCK_PATH.split('/'));
  if (!existsSync(lockPath)) {
    add(diagnostics, 'protocol-lock.missing', PROTOCOL_LOCK_PATH, `${PROTOCOL_LOCK_PATH} is required`);
    return { relocated: [] };
  }
  const { pathMap } = resolveProtocolLockPathMap(targetRoot);
  // Reference copies explain a legacy layout but cannot satisfy the delivery gate.
  const result = verifyProtocolLock(targetRoot);
  for (const [original, copy] of Object.entries(PROTOCOL_REFERENCE_COPIES)) {
    if (existsSync(join(targetRoot, original)) && existsSync(join(targetRoot, copy))) {
      add(diagnostics, 'protocol-lock.duplicate', copy, `The authoritative protocol file is ${original}`);
    }
  }
  if (result.statusType === 'Rejected') {
    for (const diagnostic of result.diagnostics) {
      add(diagnostics, diagnostic.code, PROTOCOL_LOCK_PATH, diagnostic.message);
    }
  }
  return {
    relocated: Object.entries(pathMap).map(([path, resolved]) => ({ path, resolved })),
  };
}

export function checkRepo(targetRoot = repositoryRoot) {
  const diagnostics = [];
  const absoluteRoot = resolve(targetRoot);
  if (!existsSync(absoluteRoot)) {
    add(diagnostics, 'source.root', undefined, 'The target directory does not exist');
    return { ok: false, targetRoot: absoluteRoot, files: 0, modules: 0, declarations: 0, diagnostics, relocated: [] };
  }

  const entries = listSourceFiles(absoluteRoot, (path) => {
    add(diagnostics, 'package.node-modules', path, 'node_modules is forbidden');
  });
  const delivered = new Set(entries.map(({ file }) => file));
  let modules = 0;
  let declarations = 0;
  for (const entry of entries) {
    const text = checkEncoding(entry, diagnostics);
    if (text === null) continue;
    checkText(entry, text, diagnostics);
    if (isModuleFile(entry.file)) {
      modules += 1;
      checkSyntax(absoluteRoot, entry, diagnostics);
      checkImports(absoluteRoot, entry, text, diagnostics, delivered);
    }
    if (isDeclarationFile(entry.file)) {
      declarations += 1;
      checkDeclaration(entry, text, diagnostics);
      checkImports(absoluteRoot, entry, text, diagnostics, delivered);
    }
  }
  if (entries.length === 0) {
    add(diagnostics, 'source.no-files', undefined, 'No delivered text files were found');
  }

  checkPackage(absoluteRoot, diagnostics);
  const { relocated } = checkProtocolLock(absoluteRoot, diagnostics);

  diagnostics.sort((left, right) => {
    const leftFile = left.file ?? '';
    const rightFile = right.file ?? '';
    if (leftFile !== rightFile) return leftFile < rightFile ? -1 : 1;
    return left.code < right.code ? -1 : left.code > right.code ? 1 : 0;
  });

  return {
    ok: diagnostics.length === 0,
    targetRoot: absoluteRoot,
    files: entries.length,
    modules,
    declarations,
    diagnostics,
    relocated,
  };
}

function isMain() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(import.meta.filename);
}

if (isMain()) {
  const target = process.argv[2] ? resolve(process.argv[2]) : repositoryRoot;
  const result = checkRepo(target);
  for (const diagnostic of result.diagnostics) {
    const where = diagnostic.file ? `${diagnostic.file}: ` : '';
    console.error(`${diagnostic.code}: ${where}${diagnostic.message}`);
  }
  for (const relocation of result.relocated) {
    console.log(`protocol lock reference: ${relocation.path} -> ${relocation.resolved}`);
  }
  console.log(
    `Checked ${result.files} text files, including ${result.modules} modules and ${result.declarations} declarations.`,
  );
  if (!result.ok) process.exitCode = 1;
}
