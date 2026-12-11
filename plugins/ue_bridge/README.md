# `ue-bridge` — ingest adapter plugin

Reads an export directory written by the upstream bridge step and turns it into the frozen
`maho.pgp.asset_source_package/v1` contract that `Op.0` already consumes. This plugin **adds an
input format**; it does not extend the pipeline's IR, its stages or its operators.

## Why this is a plugin and not core code

The core protocol (`src/core/plugin_contract.mjs`) is vendor- and project-agnostic on purpose: it
names no engine, no file format and no vendor. Everything that knows how to read one specific export
shape lives here, behind a single hook. Adding a second source (another engine, a DCC scene, a scan
pipeline) means adding another directory under `plugins/` — the core, the operators and every stage
stay untouched.

A test enforces this: the core file may not contain the string of any vendor this plugin serves.

## What it reads

```
<root>/Content/Worlds/<World>/world_scene_manifest.json   the index
<root>/<glbPath>                                          one .glb per mesh
<root>/<pngPath>                                          one .png per texture
```

The manifest fields consumed are the ones the bridge already writes: `textures[]`, `materials[]`,
`meshes[]`, `instances[]`. Nothing is required that the bridge does not emit.

## Usage

```powershell
node src/cli.mjs plugins --json
node src/cli.mjs decompose --ingest-source=UeBridgeExport --ingest-root=<export-dir> --json
```

Programmatically:

```js
import { loadPluginsFromDirectory } from './src/core/plugin_contract.mjs';
const registry = await loadPluginsFromDirectory({ rootDirectory: './plugins' });
const { assetSourcePackage, diagnostics } = await registry.resolveIngestSource({
  ingestSourceType: 'UeBridgeExport',
  rootDirectory: '<export-dir>',
});
```

Options accepted by the hook: `manifestPath`, `packageId`, `sourceType`, `frontAxisTypeOverride`,
`pivotTypeOverride`, `categoryTypeOverrides`, `treatColor0AsSemanticMasks`.

## What it will not do

- **No invented geometry.** A mesh whose `.glb` cannot be decoded, whose bounds are not finite, or
  whose triangle count is zero is **dropped with a structured diagnostic**. Writing a plausible
  zero would let a later stage believe the asset is valid.
- **No silent restyle.** A slot that carries authored textures is declared `UniqueBaked`, which
  resolves to the `LockDetail` constraint: the pipeline must preserve what the artist authored.
  Only a texture-less slot is declared `Tileable`, where synthesising the surface loses nothing.
- **No smuggled material parameters.** `asset_source_package/v1` has no per-slot parameter channel,
  so per-slot roughness / metallic / emissive values are reported under
  `diagnostics.nonRepresentableMaterialParameters` with reason
  `NoPerSlotParameterChannelInSchemaV1`, instead of being folded into an undocumented field.
- **No engine process.** This plugin is pure Node and never launches or links the engine editor.
  The editor is needed only by the upstream export step, which runs once, outside the pipeline.

## Declared assumptions

Two values cannot be read off the export and are therefore declared, documented and overridable:

| Field | Default | Why |
|---|---|---|
| `frontAxisType` | `NegZ` | The bridge converter already applies the source-to-Maho axis conversion; override if an export skips it. |
| `pivotType` | `BottomCenter` | Assumes the export baked the pivot to the bottom centre; override for centre-pivot sources. |

`presentStreamTypes` and `triangleCount` are **measured** from the GLB container, never assumed.
`COLOR_0` is reported separately as authored vertex colour: it is not reported as a semantic mask
stream unless the caller passes `treatColor0AsSemanticMasks`.

## Diagnostics

`resolveIngestSource` returns a diagnostics object with:

| Field | Meaning |
|---|---|
| `manifestRelativePath`, `worldName` | what was read |
| `examinedMeshCount`, `acceptedEntryCount` | the honest intake ratio |
| `droppedEntries[]` | one record per mesh that could not be ingested, with `diagnosticType` |
| `textureDiagnostics[]` | dangling or missing texture references |
| `classificationDecisions[]` | every heuristic decision with the rule that produced it |
| `nonRepresentableMaterialParameters[]` | per-slot values the v1 schema cannot carry |
| `schemaHash` | content hash of the produced package |

Dropped is never silent: an export that yields nothing throws `NO_INGESTIBLE_ASSET` rather than
shipping an empty package downstream.

## Extending it

A second ingest source is a new directory under `plugins/` with a `plugin.json` (one
`ingestSourceTypes` claim), an entry module exporting a factory that returns
`definePgpPlugin({ manifest, hooks: { resolveIngestSource } })`, and its own tests. No core change.