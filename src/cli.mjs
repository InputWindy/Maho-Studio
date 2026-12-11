#!/usr/bin/env node
/**
 * Maho Studio - zero-dependency CLI.
 *
 * Commands:
 *   operators [--json]                       list the frozen operator catalogue
 *   skills    [--json]                       validate + list the nested skill contracts
 *   backends  [--json]                       list registered engine backends
 *   validate  --schema=<name> --file=<path>  validate one IR document
 *   decompose [--file=<path>|--sample] [--json]
 *   export-world --ingest-source=<Type> --ingest-root=<dir> --out-dir=<dir>
 *                [--style=Realistic|SemiStylized|Stylized|Painterly] [--max-depth=1..3]
 *                [--bake-resolution=256|512] [--json]
 *   desk      --project=<dir> --action=<Type> [...]     advance a pre-production desk
 *   run       [--backend=<id>] [--max-depth=1..3] [--out-dir=<relative path>] [--json]
 *
 * Exit codes: 0 = success, 1 = validation/runtime failure, 2 = usage error.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isPlainObject } from './core/canonical.mjs';
import {
  ASSET_IR_SCHEMA,
  ASSET_LIBRARY_SCHEMA,
  ASSET_SOURCE_PACKAGE_SCHEMA,
  BLOCKOUT_GUIDELINE_SCHEMA,
  GAMEPLAY_CALIBRATION_SCHEMA,
  GROUNDED_3C_SPEC_SCHEMA,
  PIPELINE_RUN_REPORT_SCHEMA,
  SCENE_HIERARCHY_IR_SCHEMA,
  SKILLS_INDEX_SCHEMA,
  STYLE_TYPES,
  getSchemaValidator,
} from './core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from './core/operator_kernel.mjs';
import { loadPluginsFromDirectory } from './core/plugin_contract.mjs';
import { formatRunSummary, runPgpPipeline } from './core/pipeline_runner.mjs';
import { DEFAULT_BAKE_RESOLUTION } from './operators/op_stage4_compile_dcc.mjs';
import {
  createSampleAssetSourcePackage,
  createSampleBlockoutGuideline,
  createStudioRuntime,
  correlateSkillsIndex,
} from './operators/index.mjs';
import { createDeskDocument } from '../plugins/preproduction_desk/desk_document.mjs';
import {
  DESK_RELATIVE_PATH,
  readDeskDocument,
  writeDeskDocument,
} from '../plugins/preproduction_desk/desk_store.mjs';
import { DESK_DECISION_TYPES } from '../plugins/preproduction_desk/desk_vocabulary.mjs';
import { DESK_ACTION_TYPES } from '../plugins/preproduction_desk/plugin.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Plugins are discovered from `<repo>/plugins`, or from `MAHO_STUDIO_PLUGIN_ROOT` when an embedder
 * ships them somewhere else. Discovery is never skipped silently: a plugin directory that fails to
 * load throws, because a pipeline that behaves differently depending on which plugin happened to
 * be importable is exactly the drift this seam exists to prevent.
 */
async function loadStudioPlugins() {
  const rootDirectory = process.env.MAHO_STUDIO_PLUGIN_ROOT ?? path.join(REPO_ROOT, 'plugins');
  return loadPluginsFromDirectory({ rootDirectory });
}

const SCHEMA_ALIASES = Object.freeze({
  asset_ir: ASSET_IR_SCHEMA,
  asset_library: ASSET_LIBRARY_SCHEMA,
  asset_source_package: ASSET_SOURCE_PACKAGE_SCHEMA,
  blockout_guideline: BLOCKOUT_GUIDELINE_SCHEMA,
  scene_hierarchy_ir: SCENE_HIERARCHY_IR_SCHEMA,
  grounded_3c_spec: GROUNDED_3C_SPEC_SCHEMA,
  gameplay_calibration: GAMEPLAY_CALIBRATION_SCHEMA,
  pipeline_run_report: PIPELINE_RUN_REPORT_SCHEMA,
  skills_index: SKILLS_INDEX_SCHEMA,
});

const USAGE = `Maho Studio CLI - engine-agnostic programmable game pipeline

Usage:
  node src/cli.mjs <command> [options]

Commands:
  operators [--json]                          List the frozen operator catalogue
  skills    [--json]                          Validate and list the nested skill contracts
  backends  [--json]                          List registered engine backends
  plugins   [--json]                          List loaded plugins and the ingest sources they claim
  validate  --schema=<name> --file=<path>     Validate one IR document
  decompose [--file=<path>|--sample] [--json] Decompose a source package into AssetIR
  decompose --ingest-source=<Type> --ingest-root=<dir> [--json]
                                              Resolve an external export through a plugin, then decompose
  publish   --target=<Type> --library=<dir> --input=<json> [--overwrite=Reject|Replace] [--dry-run] [--json]
  publish   --target=<Type> --library=<dir> --ingest-source=<Type> --ingest-root=<dir> [同左]
                                              Publish assets into a library through a plugin; the second
                                              form publishes an ingested package with no hand-made items
  view      --library=<dir> [--port=19860] [--host=127.0.0.1] [--json]
                                              Serve a library to the browser; the viewer is a plugin
  desk      --project=<dir> [--action=OpenThread|PostMessage|ProposeDraftCard|DecideDraftCard|ArchiveThread|SetWorldBlueprint|DeriveOnly]
            [--blueprint=<json-file>]
            [--thread=<id>] [--title=<text>] [--topic=<Creative|Narrative|Art|Technical|Production>]
            [--body=<text>] [--role=<participantRoleType>] [--card=<cardId>]
            [--decision=Commit|Hold|Discard] [--rationale=<text>]
            [--card-type=<Type>] [--statement=<text>] [--style=<StyleType>] [--json]
                                              Advance a project's pre-production desk through a plugin,
                                              persist it, and print the intent contract and the
                                              blockout guideline it implies
  export-world --ingest-source=<Type> --ingest-root=<dir> --out-dir=<dir>
              [--style=Realistic|SemiStylized|Stylized|Painterly] [--max-depth=1..3]
              [--bake-resolution=256|512] [--json]
                                              Export a native Maho Engine world package: ingest ->
                                              Op.0 -> Stage 1 -> Stage 2 -> Stage 3B -> project export
  run       [--backend=<id>] [--max-depth=1..3] [--out-dir=<dir>] [--json]
                                              Run the complete PGP

Ingest source types are whatever the loaded plugins claim; \`plugins\` prints the list.
The pipeline core itself names no vendor format.

Schema names for validate:
  ${Object.keys(SCHEMA_ALIASES).join(', ')}

Exit codes: 0 success, 1 validation/runtime failure, 2 usage error.
`;

class CliUsageError extends Error {}

function parseArguments(argv) {
  const flags = new Map();
  const positionals = [];
  for (const argument of argv) {
    if (argument === '--') {
      continue;
    }
    if (argument.startsWith('--')) {
      const body = argument.slice(2);
      const separator = body.indexOf('=');
      if (separator === -1) {
        flags.set(body, true);
      } else {
        flags.set(body.slice(0, separator), body.slice(separator + 1));
      }
      continue;
    }
    positionals.push(argument);
  }
  return { flags, positionals };
}

function flagValue(flags, name, fallback = null) {
  if (!flags.has(name)) {
    return fallback;
  }
  const value = flags.get(name);
  if (value === true) {
    return true;
  }
  return value;
}

function requireIntegerFlag(flags, name, fallback, min, max) {
  const raw = flagValue(flags, name, null);
  if (raw === null) {
    return fallback;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(`--${name} must be an integer in [${min}, ${max}]`);
  }
  return parsed;
}

function printJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function readJsonFile(filePath, label) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new CliUsageError(`cannot read ${label} file: ${error.code ?? error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CliUsageError(`${label} file is not valid JSON: ${error.message}`);
  }
}

function runtime() {
  return createStudioRuntime();
}

/* ------------------------------------------------------------------------- */
/* Commands                                                                   */
/* ------------------------------------------------------------------------- */

function commandOperators(flags) {
  const studio = runtime();
  const descriptors = studio.operatorRegistry.toDescriptorList();
  const payload = {
    schemaType: 'maho.pgp.operators_report/v1',
    schemaVersion: 1,
    operatorCount: descriptors.length,
    operators: descriptors,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`Maho Studio operators (${descriptors.length})\n`);
  for (const descriptor of descriptors) {
    process.stdout.write(
      `  ${descriptor.stageOrdinal}  ${descriptor.operatorId}  [${descriptor.executorModeType}]\n      skill: ${descriptor.skillId}\n      ${descriptor.inputSchemaType} -> ${descriptor.outputSchemaType}\n`,
    );
  }
  return 0;
}

async function commandSkills(flags) {
  const studio = runtime();
  const indexPath = path.join(REPO_ROOT, 'skills', 'index.json');
  let skillsIndex;
  try {
    skillsIndex = await readJsonFile(indexPath, 'skills/index.json');
  } catch (error) {
    throw new CliUsageError(error.message);
  }
  const correlation = correlateSkillsIndex(skillsIndex, studio.operatorRegistry);
  const errors = [...correlation.errors];
  const fileChecks = [];
  if (Array.isArray(skillsIndex.skills)) {
    for (const entry of skillsIndex.skills) {
      if (!isPlainObject(entry) || typeof entry.skillPath !== 'string') {
        continue;
      }
      const relativePath = `skills/${entry.skillPath}`;
      const check = {
        skillId: entry.skillId,
        skillPath: relativePath,
        exists: false,
        mentionsSkillId: false,
        mentionsOperatorId: false,
      };
      try {
        const content = await readFile(path.join(REPO_ROOT, ...relativePath.split('/')), 'utf8');
        check.exists = true;
        check.mentionsSkillId = content.includes(String(entry.skillId));
        check.mentionsOperatorId = content.includes(String(entry.operatorId));
      } catch {
        check.exists = false;
      }
      if (!check.exists) {
        errors.push({
          path: `$.skills.${entry.skillId}`,
          message: `SKILL.md is missing at ${relativePath}`,
          code: 'SKILL_FILE_MISSING',
        });
      } else {
        if (!check.mentionsSkillId) {
          errors.push({
            path: `$.skills.${entry.skillId}`,
            message: 'SKILL.md must name its own skillId',
            code: 'SKILL_FILE_ID_MISMATCH',
          });
        }
        if (!check.mentionsOperatorId) {
          errors.push({
            path: `$.skills.${entry.skillId}`,
            message: 'SKILL.md must name the operatorId it declares',
            code: 'SKILL_FILE_OPERATOR_MISMATCH',
          });
        }
      }
      fileChecks.push(check);
    }
  }
  const payload = {
    schemaType: 'maho.pgp.skills_report/v1',
    schemaVersion: 1,
    ok: errors.length === 0,
    skillCount: skillsIndex.skillCount,
    skills: skillsIndex.skills,
    fileChecks,
    errors,
  };
  if (flags.has('json')) {
    printJson(payload);
    return errors.length === 0 ? 0 : 1;
  }
  process.stdout.write(`Maho Studio skills (${skillsIndex.skillCount})\n`);
  for (const entry of skillsIndex.skills ?? []) {
    process.stdout.write(`  ${entry.skillId} -> ${entry.operatorId}  ${entry.skillPath}\n`);
  }
  for (const error of errors) {
    process.stdout.write(`  ERROR ${error.path}: ${error.message}\n`);
  }
  return errors.length === 0 ? 0 : 1;
}

function commandBackends(flags) {
  const studio = runtime();
  const backends = studio.backendRegistry.describeAll();
  const payload = {
    schemaType: 'maho.pgp.backends_report/v1',
    schemaVersion: 1,
    backendCount: backends.length,
    backends,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`Maho Studio backends (${backends.length})\n`);
  for (const backend of backends) {
    process.stdout.write(
      `  ${backend.backendId}  (${backend.engineFamilyType})  protocol=${backend.protocolVersion}\n      ${backend.description}\n`,
    );
  }
  return 0;
}

async function commandPlugins(flags) {
  const registry = await loadStudioPlugins();
  const capabilities = registry.describeCapabilities();
  const payload = {
    schemaType: 'maho.pgp.plugins_report/v1',
    schemaVersion: 1,
    ...capabilities,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`Maho Studio plugins (${capabilities.pluginCount})\n`);
  for (const plugin of capabilities.plugins) {
    process.stdout.write(
      `  ${plugin.pluginId}  (${plugin.pluginFamilyType})  ${plugin.displayName}\n      ingest sources: ${plugin.ingestSourceTypes.join(', ') || '<none>'}\n      host application required: ${plugin.requiresHostApplication}\n`,
    );
  }
  if (capabilities.ingestSourceTypes.length === 0) {
    process.stdout.write('  no plugin claims an ingest source type\n');
  }
  return 0;
}

async function commandValidate(flags) {
  const schemaAlias = flagValue(flags, 'schema', null);
  const filePath = flagValue(flags, 'file', null);
  if (typeof schemaAlias !== 'string' || schemaAlias.length === 0) {
    throw new CliUsageError('validate requires --schema=<name>');
  }
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new CliUsageError('validate requires --file=<path>');
  }
  const schemaType = SCHEMA_ALIASES[schemaAlias];
  if (!schemaType) {
    throw new CliUsageError(
      `unknown schema "${schemaAlias}"; expected one of ${Object.keys(SCHEMA_ALIASES).join(', ')}`,
    );
  }
  const document = await readJsonFile(path.resolve(process.cwd(), filePath), 'IR');
  const result = getSchemaValidator(schemaType)(document);
  const payload = {
    schemaType: 'maho.pgp.validation_report/v1',
    schemaVersion: 1,
    ok: result.ok,
    validatedSchemaType: result.schemaType,
    documentName: path.basename(filePath),
    errorCount: result.errorCount,
    errors: result.errors.slice(0, 50),
  };
  if (flags.has('json')) {
    printJson(payload);
  } else {
    process.stdout.write(
      `${result.ok ? 'OK' : 'FAIL'} ${payload.documentName} against ${result.schemaType} (${result.errorCount} error(s))\n`,
    );
    for (const error of payload.errors) {
      process.stdout.write(`  ${error.path}: ${error.message} [${error.code}]\n`);
    }
  }
  return result.ok ? 0 : 1;
}

async function commandDecompose(flags) {
  const studio = runtime();
  const filePath = flagValue(flags, 'file', null);
  const ingestSourceType = flagValue(flags, 'ingest-source', null);
  const ingestRoot = flagValue(flags, 'ingest-root', null);
  let sourcePackage;
  let ingestReport = null;

  if (typeof ingestSourceType === 'string') {
    if (typeof ingestRoot !== 'string' || ingestRoot.length === 0) {
      throw new CliUsageError('--ingest-source requires --ingest-root=<dir>');
    }
    const registry = await loadStudioPlugins();
    const resolved = await registry.resolveIngestSource({
      ingestSourceType,
      rootDirectory: path.resolve(process.cwd(), ingestRoot),
      manifestPath: flagValue(flags, 'ingest-manifest', null),
      sourceType: flagValue(flags, 'source-type', null),
    });
    sourcePackage = resolved.assetSourcePackage;
    ingestReport = {
      pluginId: resolved.pluginId,
      packageHash: resolved.packageHash,
      packageId: sourcePackage.packageId,
      entryCount: sourcePackage.assetEntries.length,
      diagnostics: resolved.diagnostics,
    };
  } else if (flags.has('sample') || filePath === null) {
    sourcePackage = createSampleAssetSourcePackage();
  } else {
    sourcePackage = await readJsonFile(path.resolve(process.cwd(), filePath), 'asset source package');
  }

  const result = await studio.kernel.invoke(PGP_CORE_OPERATOR_IDS.decomposeAsset, sourcePackage, {
    params: {},
  });
  const payload = {
    schemaType: 'maho.pgp.cli_decompose_output/v1',
    schemaVersion: 1,
    backendId: 'dryrun-reference',
    ingest: ingestReport,
    assetLibrary: result.outputIR,
    diagnostics: result.diagnostics,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`Decomposed ${result.outputIR.assets.length} asset(s)\n`);
  for (const asset of result.outputIR.assets) {
    process.stdout.write(
      `  ${asset.assetId}  ${asset.categoryType}  (${asset.initialBindings.constraintStrengthType})\n`,
    );
  }
  return 0;
}

async function commandPublish(flags) {
  const target = flagValue(flags, 'target', null);
  const library = flagValue(flags, 'library', null);
  const inputPath = flagValue(flags, 'input', null);
  const ingestSourceType = flagValue(flags, 'ingest-source', null);
  const ingestRoot = flagValue(flags, 'ingest-root', null);
  if (typeof target !== 'string' || target.length === 0) {
    throw new CliUsageError('publish requires --target=<publishTargetType>');
  }
  if (typeof library !== 'string' || library.length === 0) {
    throw new CliUsageError('publish requires --library=<dir>');
  }
  const viaIngest = typeof ingestSourceType === 'string';
  if (viaIngest && typeof inputPath === 'string') {
    throw new CliUsageError('pass either --ingest-source or --input, not both');
  }
  if (!viaIngest && (typeof inputPath !== 'string' || inputPath.length === 0)) {
    throw new CliUsageError('publish requires --input=<json> or --ingest-source=<Type> --ingest-root=<dir>');
  }
  if (viaIngest && (typeof ingestRoot !== 'string' || ingestRoot.length === 0)) {
    throw new CliUsageError('--ingest-source requires --ingest-root=<dir>');
  }
  const overwrite = flagValue(flags, 'overwrite', 'Reject');
  if (overwrite !== 'Reject' && overwrite !== 'Replace') {
    throw new CliUsageError('--overwrite must be Reject or Replace');
  }

  const registry = await loadStudioPlugins();
  const resolvedPayloadRoot = viaIngest ? path.resolve(process.cwd(), ingestRoot) : null;
  let items = null;
  let assetSourcePackage = null;
  let ingestPackageHash = null;
  let resolvedPayloadRootForPublish = null;
  if (viaIngest) {
    // The ingest seam runs first: a package that its own plugin will not produce, or that the frozen
    // schema rejects, must fail before a single byte reaches the destination library.
    const resolved = await registry.resolveIngestSource({
      ingestSourceType,
      rootDirectory: resolvedPayloadRoot,
      manifestPath: flagValue(flags, 'ingest-manifest', null),
      sourceType: flagValue(flags, 'source-type', null),
    });
    assetSourcePackage = resolved.assetSourcePackage;
    ingestPackageHash = resolved.packageHash;
    // A package's paths are relative, and the plugin that produced them knows what they resolve
    // against: an adapter that converts first reports the tree it wrote, not the input it read.
    resolvedPayloadRootForPublish = resolved.payloadRootDirectory ?? resolvedPayloadRoot;
  } else {
    const document = await readJsonFile(path.resolve(process.cwd(), inputPath), 'publish request');
    items = Array.isArray(document) ? document : document?.items;
    if (!Array.isArray(items) || items.length === 0) {
      throw new CliUsageError('the publish request must carry a non-empty `items` array');
    }
  }

  const result = await registry.publishAssets({
    publishTargetType: target,
    rootDirectory: path.resolve(process.cwd(), library),
    items: items ?? undefined,
    assetSourcePackage: assetSourcePackage ?? undefined,
    payloadRootDirectory: resolvedPayloadRootForPublish ?? undefined,
    overwritePolicyType: overwrite,
    dryRun: flags.has('dry-run'),
    kitId: flagValue(flags, 'kit-id', null),
    kitName: flagValue(flags, 'kit-name', null),
  });

  const payload = {
    schemaType: 'maho.pgp.cli_publish_output/v1',
    schemaVersion: 1,
    publishTargetType: target,
    pluginId: result.pluginId,
    ingest: viaIngest
      ? { ingestSourceType, packageHash: ingestPackageHash, payloadRootDirectory: ingestRoot }
      : null,
    report: result.report,
  };
  if (flags.has('json')) {
    printJson(payload);
    return result.report.rejectedCount === 0 ? 0 : 1;
  }
  process.stdout.write(
    `publish -> ${target} (${result.pluginId})${result.report.dryRun ? ' [dry run]' : ''}\n`,
  );
  if (viaIngest) {
    process.stdout.write(`  from ${ingestSourceType} at ${ingestRoot}\n`);
  }
  process.stdout.write(
    `  published=${result.report.publishedCount} unchanged=${result.report.unchangedCount} rejected=${result.report.rejectedCount}\n`,
  );
  for (const item of result.report.items) {
    if (item.status !== 'Rejected') {
      process.stdout.write(`  ${item.status} ${item.assetId}  ${item.categoryType}  ${item.triangleCount} tris\n`);
    }
  }
  for (const rejection of result.report.rejections) {
    process.stdout.write(`  REJECTED ${rejection.assetId ?? '<no id>'}: ${rejection.diagnosticType} ${rejection.message ?? ''}\n`);
  }
  if (result.report.roundTrip) {
    process.stdout.write(
      `  round trip: ${result.report.roundTrip.verifiedAssetCount} verified, library holds ${result.report.roundTrip.libraryAssetCount}\n`,
    );
  }
  return result.report.rejectedCount === 0 ? 0 : 1;
}

/**
 * Serve a library to the browser.
 *
 * The viewer is resolved through the plugin registry rather than imported here, so a different look at
 * the same library is a plugin swap and not a CLI change. The command stays in the foreground: it owns
 * the process, prints the URL once the socket is bound, and stops on Ctrl+C.
 */
async function commandView(flags) {
  const library = flagValue(flags, 'library', null);
  if (library === null) {
    throw new CliUsageError('view requires --library=<dir>');
  }
  const rootDirectory = path.resolve(process.cwd(), library);
  if (existsSync(rootDirectory) === false || statSync(rootDirectory).isDirectory() === false) {
    throw new CliUsageError(`no library directory at "${library}"`);
  }
  const registry = await loadStudioPlugins();
  const viewTargetTypes = registry.listViewTargetTypes();
  if (viewTargetTypes.length === 0) {
    process.stderr.write('no plugin claims a view target type; install a LibraryViewer plugin\n');
    return 1;
  }
  const viewTargetType = flagValue(flags, 'target', viewTargetTypes[0]);

  const viewer = await registry.serveLibraryView({
    viewTargetType,
    rootDirectory,
    port: Number.parseInt(flagValue(flags, 'port', '19860'), 10),
    host: flagValue(flags, 'host', '127.0.0.1'),
  });

  if (flags.has('json')) {
    printJson({ ok: true, url: viewer.url, host: viewer.host, port: viewer.port, library });
  } else {
    process.stdout.write(`serving ${viewer.url}\n  library ${library}\n  target  ${viewTargetType}\n`);
    process.stdout.write('press Ctrl+C to stop\n');
  }

  await new Promise((resolve) => {
    const stop = async () => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await viewer.close();
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
}

/**
 * Read one flag that an action cannot run without.
 *
 * A missing argument is a usage error rather than a session error: the desk verb would fail with a
 * validator complaint about `undefined`, which describes the document instead of the command line.
 */
function requireDeskFlag(flags, name, actionType) {
  const value = flagValue(flags, name, null);
  if (value === null) {
    throw new CliUsageError(`desk --action=${actionType} requires --${name}=<value>`);
  }
  if (value === true) {
    throw new CliUsageError(`--${name} requires a value, e.g. --${name}=<value>`);
  }
  if (value.length === 0) {
    throw new CliUsageError(`--${name} must not be empty`);
  }
  return value;
}

/** Read one optional text flag; `null` when it was not passed at all. */
function optionalDeskFlag(flags, name) {
  const value = flagValue(flags, name, null);
  if (value === null) {
    return null;
  }
  if (value === true) {
    throw new CliUsageError(`--${name} requires a value, e.g. --${name}=<text>`);
  }
  return value;
}

/**
 * Translate the command line into the one action object the desk hook accepts.
 *
 * The mapping is deliberately thin: flags carry the payload fields the session verb reads by name,
 * and this function only decides which of them an action needs. It does not validate the payload
 * beyond that - the desk document validator is the single authority for what a thread, a card or a
 * decision may look like, and a second opinion here would drift from it.
 *
 * The one rule worth stating is authorship: a message written with `--role` is an agent speaking in
 * that seat, and a message written without it is the human speaking for themselves. That is exactly
 * the pairing (`Human` => role `null`, `Agent` => a declared role) the document enforces, so the CLI
 * can never produce a message the desk would have to reject.
 */
function buildDeskAction(flags, actionType) {
  const action = { actionType };
  if (actionType === 'DeriveOnly') {
    return action;
  }
  if (actionType === 'SetWorldBlueprint') {
    // The blueprint is the one desk field with structure; taking it from a file keeps the flags flat
    // and lets the caller keep the blueprint under version control beside the project.
    const blueprintPath = optionalDeskFlag(flags, 'blueprint');
    if (blueprintPath === null) {
      throw new CliUsageError('--action=SetWorldBlueprint requires --blueprint=<json-file>');
    }
    let blueprint;
    try {
      blueprint = JSON.parse(readFileSync(path.resolve(process.cwd(), blueprintPath), 'utf8'));
    } catch (error) {
      throw new CliUsageError(`--blueprint could not be read as JSON: ${error.message}`);
    }
    if (!isPlainObject(blueprint)) {
      throw new CliUsageError('--blueprint must contain a JSON object');
    }
    action.worldBoundsMeters = blueprint.worldBoundsMeters;
    action.designSpineNotes = blueprint.designSpineNotes;
    action.biomeRegions = blueprint.biomeRegions;
    return action;
  }
  action.threadId = requireDeskFlag(flags, 'thread', actionType);

  if (actionType === 'OpenThread') {
    action.title = requireDeskFlag(flags, 'title', actionType);
    action.topicType = requireDeskFlag(flags, 'topic', actionType);
  } else if (actionType === 'PostMessage') {
    action.body = requireDeskFlag(flags, 'body', actionType);
    const participantRoleType = optionalDeskFlag(flags, 'role');
    action.authorType = participantRoleType === null ? 'Human' : 'Agent';
    action.participantRoleType = participantRoleType;
  } else if (actionType === 'ProposeDraftCard') {
    action.cardType = requireDeskFlag(flags, 'card-type', actionType);
    action.statement = requireDeskFlag(flags, 'statement', actionType);
  } else if (actionType === 'DecideDraftCard') {
    action.cardId = requireDeskFlag(flags, 'card', actionType);
    action.decisionType = requireDeskFlag(flags, 'decision', actionType);
    if (!DESK_DECISION_TYPES.includes(action.decisionType)) {
      throw new CliUsageError(
        `--decision must be one of ${DESK_DECISION_TYPES.join(' / ')}, received "${action.decisionType}"`,
      );
    }
    action.decisionRationale = optionalDeskFlag(flags, 'rationale');
  }
  return action;
}

/**
 * Advance a project's pre-production desk by one action.
 *
 * The desk is the third entry into the pipeline (after ingest and publish): a human discussion that
 * becomes pipeline input. It lives with the project, not with this repository, so the command reads
 * `.maho-studio/desk/desk.json` from `--project`, hands the document and the requested action to the
 * one desk plugin the registry has, writes the advanced document back, and prints the derived pair.
 *
 * Two behaviours are worth spelling out because they are what keeps the command honest:
 *   - `DeriveOnly` is the action that changes nothing, so nothing is written: the pair is recomputed
 *     from the desk on disk and the file's bytes stay identical. A project that has no desk yet has
 *     nothing to derive from, and is told so instead of being handed an invented empty document.
 *   - A desk that has not concluded enough to hand off a contract and a guideline is NOT an error:
 *     `ok` reports that state and `refusals` says why. The exit code reports whether the command ran,
 *     so "open a thread" on a fresh project succeeds and prints `ok: false` with `CONTRACT_EMPTY`
 *     rather than failing the shell.
 */
async function commandDesk(flags) {
  const project = flagValue(flags, 'project', null);
  if (typeof project !== 'string' || project.length === 0) {
    throw new CliUsageError('desk requires --project=<dir>');
  }
  const actionType = flagValue(flags, 'action', null);
  if (typeof actionType !== 'string' || actionType.length === 0) {
    throw new CliUsageError(
      `desk requires --action=<Type>; expected one of ${DESK_ACTION_TYPES.join(', ')}`,
    );
  }
  if (!DESK_ACTION_TYPES.includes(actionType)) {
    throw new CliUsageError(
      `unknown desk action "${actionType}"; expected one of ${DESK_ACTION_TYPES.join(', ')}`,
    );
  }
  const action = buildDeskAction(flags, actionType);
  const projectDirectory = path.resolve(process.cwd(), project);

  // The desk is resolved through the registry, so replacing the methodology is a plugin swap rather
  // than a CLI change. A build with no desk installed says so instead of printing an empty desk.
  const registry = await loadStudioPlugins();
  if (registry.preProductionDeskPluginId === null) {
    process.stderr.write(
      'no plugin provides a pre-production desk; install a PreProductionDesk plugin\n',
    );
    return 1;
  }

  let desk = readDeskDocument(projectDirectory);
  if (desk === null) {
    if (actionType === 'DeriveOnly') {
      throw new CliUsageError(
        `no desk at "${DESK_RELATIVE_PATH}" under "${project}"; run an action that changes the desk first, e.g. --action=OpenThread`,
      );
    }
    // A project that has never opened a lounge starts one here. Its identity is the project
    // directory's own name, so the desk id is stable for a given project and needs no extra flag.
    const styleType = flagValue(flags, 'style', 'Realistic');
    if (typeof styleType !== 'string' || !STYLE_TYPES.includes(styleType)) {
      throw new CliUsageError(`--style must be one of ${STYLE_TYPES.join(' / ')}`);
    }
    desk = createDeskDocument({ projectName: path.basename(projectDirectory), styleType });
  }

  const derived = await registry.runPreProductionDesk({ desk, action });
  if (actionType !== 'DeriveOnly') {
    await writeDeskDocument(projectDirectory, derived.desk);
  }

  const threads = derived.desk.threads;
  const cards = threads.flatMap((thread) => thread.draftCards);
  const payload = {
    ok: derived.contract !== null && derived.guideline !== null,
    deskId: derived.desk.deskId,
    threadCount: threads.length,
    messageCount: threads.reduce((total, thread) => total + thread.messages.length, 0),
    cardCount: cards.length,
    committedCardCount: cards.filter((card) => card.statusType === 'Committed').length,
    contract: derived.contract,
    guideline: derived.guideline,
    refusals: derived.refusals,
    deskPath: DESK_RELATIVE_PATH,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`desk ${payload.deskId}  (${payload.deskPath})\n`);
  process.stdout.write(
    `  threads=${payload.threadCount} messages=${payload.messageCount} cards=${payload.cardCount} committed=${payload.committedCardCount}\n`,
  );
  process.stdout.write(
    `  contract:  ${derived.contract === null ? '<not derivable yet>' : derived.contract.contractId}\n`,
  );
  process.stdout.write(
    `  guideline: ${derived.guideline === null ? '<not derivable yet>' : derived.guideline.guidelineId}\n`,
  );
  process.stdout.write(
    `  desk file: ${actionType === 'DeriveOnly' ? 'unchanged (DeriveOnly writes nothing)' : 'written'}\n`,
  );
  for (const refusal of derived.refusals) {
    process.stdout.write(`  ${refusal.source} ${refusal.code}: ${refusal.message}\n`);
  }
  return 0;
}

/**
 * Export a native Maho Engine world package.
 *
 * The stage chain is deliberately NOT `runPgpPipeline`: a world package needs the declared scene,
 * not a run report, and it does not need Stage 3A (gameplay calibration) or Stage 4 (whose pure-data
 * bookkeeping the exporter itself reconstructs from the same descriptor identity). So the command
 * drives exactly the stages the artifacts depend on: ingest -> Op.0 -> Stage 1 -> Stage 2 ->
 * Stage 3B -> `exportMahoWorldPackage`.
 *
 * The blockout guideline is the built-in reference design spine (the same one `run` uses): an
 * external ingest source supplies assets, not a level design, and inventing one per command would
 * make two exports of one library disagree.
 */
async function commandExportWorld(flags) {
  const ingestSourceType = flagValue(flags, 'ingest-source', null);
  if (typeof ingestSourceType !== 'string' || ingestSourceType.length === 0) {
    throw new CliUsageError('export-world requires --ingest-source=<Type>');
  }
  const ingestRoot = flagValue(flags, 'ingest-root', null);
  if (typeof ingestRoot !== 'string' || ingestRoot.length === 0) {
    throw new CliUsageError('export-world requires --ingest-root=<dir>');
  }
  const outDir = flagValue(flags, 'out-dir', null);
  if (typeof outDir !== 'string' || outDir.length === 0) {
    throw new CliUsageError('export-world requires --out-dir=<dir>');
  }
  const styleType = flagValue(flags, 'style', null);
  if (styleType !== null && (typeof styleType !== 'string' || !STYLE_TYPES.includes(styleType))) {
    throw new CliUsageError(`--style must be one of ${STYLE_TYPES.join(' / ')}`);
  }
  const maxDepth = requireIntegerFlag(flags, 'max-depth', 3, 1, 3);
  const bakeResolution = requireIntegerFlag(flags, 'bake-resolution', DEFAULT_BAKE_RESOLUTION, 256, 1024);
  if (bakeResolution !== 256 && bakeResolution !== 512) {
    throw new CliUsageError('--bake-resolution must be 256 or 512');
  }

  const studio = runtime();
  const backend = studio.backendRegistry.get('maho-engine');
  const registry = await loadStudioPlugins();
  const absoluteIngestRoot = path.resolve(process.cwd(), ingestRoot);
  const resolved = await registry.resolveIngestSource({
    ingestSourceType,
    rootDirectory: absoluteIngestRoot,
    manifestPath: flagValue(flags, 'ingest-manifest', null),
    sourceType: flagValue(flags, 'source-type', null),
  });

  const ingest = await studio.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.decomposeAsset,
    resolved.assetSourcePackage,
    { params: {} },
  );
  const guideline = {
    ...createSampleBlockoutGuideline(),
    ...(typeof styleType === 'string' ? { styleType } : {}),
  };
  const blockout = await studio.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage1Blockout, guideline, {
    parentLineageIds: [ingest.lineageRecord.lineId],
    params: {},
  });
  const sculpt = await studio.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage2Sculpt, blockout.outputIR, {
    parentLineageIds: [blockout.lineageRecord.lineId],
    params: { maxDepth, microAreaFanoutRange: guideline.microAreaFanoutRange },
    context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
  });
  const declared = await studio.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials,
    sculpt.outputIR,
    {
      parentLineageIds: [sculpt.lineageRecord.lineId],
      params: {},
      context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
    },
  );

  const report = await backend.exportMahoWorldPackage({
    declaredScene: declared.outputIR,
    assets: ingest.outputIR.assets,
    // An adapter that converts before ingesting reports the tree it wrote, not the input it read.
    payloadRootDirectory: resolved.payloadRootDirectory ?? absoluteIngestRoot,
    projectOutDir: path.resolve(process.cwd(), outDir),
    bakeResolution,
    styleType: declared.outputIR.styleType,
  });

  const payload = {
    schemaType: 'maho.pgp.cli_export_world_output/v1',
    schemaVersion: 1,
    backendId: backend.backendId,
    ingestSourceType,
    ingestRoot,
    outDir,
    report,
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`export-world -> ${outDir}  (${ingestSourceType})\n`);
  process.stdout.write(`  world:     ${report.worldName}\n`);
  process.stdout.write(`  manifest:  ${report.manifestPath}\n`);
  process.stdout.write(
    `  content:   meshes=${report.meshCount} textures=${report.textureCount} materials=${report.materialCount} (${report.masterMaterialCount} masters / ${report.materialInstanceCount} instances) instances=${report.instanceCount}\n`,
  );
  process.stdout.write(
    `  compile:   compiled=${report.compiledUnitCount} cached=${report.cachedUnitCount}\n`,
  );
  return 0;
}

async function commandRun(flags) {
  const studio = runtime();
  const backendId = flagValue(flags, 'backend', 'dryrun-reference');
  if (typeof backendId !== 'string') {
    throw new CliUsageError('--backend must be a backendId string');
  }
  if (!studio.backendRegistry.has(backendId)) {
    throw new CliUsageError(
      `unknown backend "${backendId}"; registered backends: ${studio.backendRegistry.listIds().join(', ')}`,
    );
  }
  const backend = studio.backendRegistry.get(backendId);
  const maxDepth = requireIntegerFlag(flags, 'max-depth', 3, 1, 3);
  const outDir = flagValue(flags, 'out-dir', null);
  if (outDir !== null && typeof outDir !== 'string') {
    throw new CliUsageError('--out-dir must be a relative POSIX path');
  }

  const result = await runPgpPipeline({
    kernel: studio.kernel,
    backend,
    assetSourcePackage: createSampleAssetSourcePackage(),
    blockoutGuideline: createSampleBlockoutGuideline(),
    maxDepth,
    outDir,
    rootDir: process.cwd(),
  });

  const payload = {
    schemaType: 'maho.pgp.cli_run_output/v1',
    schemaVersion: 1,
    backendId,
    maxDepth,
    report: result.report,
    writtenArtifacts: result.writtenArtifacts ?? [],
    lineageRecordCount: studio.lineageTree.size,
    lineageHash: studio.lineageTree.hash(),
  };
  if (flags.has('json')) {
    printJson(payload);
    return 0;
  }
  process.stdout.write(`${formatRunSummary(result.report)}\n`);
  if ((result.writtenArtifacts ?? []).length > 0) {
    process.stdout.write(`artifacts:\n`);
    for (const artifact of result.writtenArtifacts) {
      process.stdout.write(`  ${artifact}\n`);
    }
  }
  return 0;
}

/* ------------------------------------------------------------------------- */
/* Entry point                                                                */
/* ------------------------------------------------------------------------- */

async function main(argv) {
  if (argv.length === 0) {
    process.stdout.write(USAGE);
    return 2;
  }
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const { flags } = parseArguments(rest);

  switch (command) {
    case 'operators':
      return commandOperators(flags);
    case 'skills':
      return commandSkills(flags);
    case 'backends':
      return commandBackends(flags);
    case 'plugins':
      return commandPlugins(flags);
    case 'validate':
      return commandValidate(flags);
    case 'decompose':
      return commandDecompose(flags);
    case 'publish':
      return commandPublish(flags);
    case 'view':
      return commandView(flags);
    case 'desk':
      return commandDesk(flags);
    case 'export-world':
      return commandExportWorld(flags);
    case 'run':
      return commandRun(flags);
    default:
      process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}

const wantsJson = process.argv.slice(2).includes('--json');

main(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error) => {
    if (error instanceof CliUsageError) {
      process.stderr.write(`usage error: ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    const payload = {
      ok: false,
      error: {
        name: error?.name ?? 'Error',
        code: error?.code ?? 'PGP_CLI_ERROR',
        message: error?.message ?? String(error),
        details: error?.details ?? null,
      },
    };
    if (wantsJson) {
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`${error?.name ?? 'Error'}: ${error?.message ?? error}\n`);
    }
    if (isPlainObject(error?.details) && !wantsJson) {
      process.stderr.write(`${JSON.stringify(error.details, null, 2)}\n`);
    }
    process.exitCode = 1;
  });