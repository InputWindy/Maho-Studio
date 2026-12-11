# `asset-library` — catalog ingest adapter plugin

Reads a **library directory** (a light catalog index plus one passport per entry plus the shipped
meshes) and turns it into the frozen `maho.pgp.asset_source_package/v1` that `Op.0` already
consumes. This plugin adds an *input*; it never touches the pipeline's IR, stages or operators.

## Why this is a rebuild and not a port

The library this replaces had grown a hard dependency on one specific renderer: to produce a
thumbnail it started a game engine headlessly, drove it over MCP, captured a frame and audited the
pixels. That made ~2,700 lines of the toolchain un-portable, and it made the *data* model depend on
who could photograph it.

Here the responsibility is split at the seam it always should have had:

| Concern | Owner |
|---|---|
| What an entry **is** (size, facing, surfaces, pivot) | this plugin |
| What an entry **costs to draw** (triangle count, vertex streams) | measured from the shipped GLB |
| What an entry **looks like** | the browser, on demand — never stored, never claimed |

So there is no renderer, no engine call, no cached screenshot and no thumbnail field anywhere in
this plugin. `previewSourceType` has exactly two honest values: `BrowserRendered` (the shipped
geometry is drawable) and `Missing` (it is not). Neither claims a picture exists.

## What was kept, and what was cut

Kept, because they were the genuinely good ideas:

- **light index / heavy payload separation** — `Catalog/catalog_index.json` is what a search reads;
  the mesh and slot detail are touched only for entries that were selected;
- **a self-contained passport per entry** — including `bottomCenterOffset`, the field that lets an
  agent drop an asset onto a floor exactly;
- **the six-profile semantic card**, with the light envelope that makes a 30-lumen lamp impossible;
- **deterministic classification** that records the rule that fired and can be overridden.

Cut, with the reason:

| Cut | Why |
|---|---|
| engine booth thumbnail renderer | it is a renderer, not a library concern |
| the library's own copy of the material-surface / front-axis vocabularies | `src/core/ir_schemas.mjs` already owns them; two spellings drift |
| the `Materials` first-class asset category | the pipeline forbids it: a material is a per-slot declaration |
| the library's own `canonical_json` | the studio already has one |
| a specific version-control system as an assumption | storage is deployment. The plugin reads a directory; how it got there is not its business |
| the web UI and the MCP tool surface | a separate, later concern. This plugin is the data/service core it will call |

The legacy documents are still readable: `normalizePassport()` accepts the old shape
(`materials[]`, `albedoTextureRef`, `visual.thumbnailPath`, `assetType`) and records every field it
renamed or dropped, so refining the model did not become "your library no longer loads".

## Layout it reads

```
<root>/Catalog/catalog_index.json          optional; a stale index is reported, not obeyed
<root>/Library/**/asset.mspec.json         one passport per entry
<root>/<geometry.meshPath>                 the shipped mesh
```

A library without an index is read by walking `Library/`; a library with one is cross-checked
against it (`IndexEntriesNotIngested` / `PassportsNotInIndex`).

## Usage

```powershell
node src/cli.mjs plugins --json
node src/cli.mjs decompose --ingest-source=AssetLibraryCatalog --ingest-root=<library-dir> --json
```

Programmatically:

```js
import { loadPluginsFromDirectory } from './src/core/plugin_contract.mjs';
const registry = await loadPluginsFromDirectory({ rootDirectory: './plugins' });
const { assetSourcePackage, diagnostics } = await registry.resolveIngestSource({
  ingestSourceType: 'AssetLibraryCatalog',
  rootDirectory: '<library-dir>',
  assetIds: ['lib_prop_smcrate01'],   // optional selection
});
```

## What it refuses to do

- **No stored count over the real bytes.** The passport's `triangleCount` is compared to the GLB.
  A disagreement is reported under `diagnostics.triangleCountCorrections` and the **measured** value
  wins, because the mesh is what ships.
- **No dangling path.** An entry whose mesh is absent, or whose GLB has no triangle, is dropped with
  a structured diagnostic; an entirely un-ingestible library throws `NO_INGESTIBLE_ASSET`.
- **No fabricated asset.** A bare material (`categoryType: 'Materials'` / `assetType: 'Material'`) is
  refused with `MATERIAL_IS_NOT_AN_ASSET` rather than coerced into an entry that never existed.
- **No guessed pivot.** A passport without `bottomCenterOffset` is refused, because guessing it
  would silently float or sink every placement.
- **No smuggled parameters.** `asset_source_package/v1` has no per-slot parameter channel, so slot
  roughness / metallic / emissive are reported under
  `diagnostics.nonRepresentableSlotParameters` with `NoPerSlotParameterChannelInSchemaV1`.
- **No invented origin.** A clean passport does not record each asset's original origin, so
  `sourceType` is the caller-supplied default (`ExternalDccImported` unless overridden) and the
  diagnostics say so.

## Publishing

The plugin writes as well as reads, through a second hook (`publishAssets`) on the same claimed
target type. Publishing a payload materialises exactly this:

```
Library/<Category>/<assetId>/mesh.glb
Library/<Category>/<assetId>/asset.mspec.json
Library/Shared/Textures/<sha12>_<name>.png      content addressed, deduplicated
Catalog/catalog_index.json                      rebuilt from the passports on disk
```

```powershell
node src/cli.mjs publish --target=AssetLibraryCatalog --library=<dir> --input=<items.json> `
  [--overwrite=Reject|Replace] [--dry-run] [--json]
```

```js
await registry.publishAssets({
  publishTargetType: 'AssetLibraryCatalog',
  rootDirectory: '<library-dir>',
  items: [{
    assetName: 'SM_Crate01',
    mesh: { glbPath: '<crate.glb>' },                 // or { glbBytes }
    slots: [{
      slotName: 'MI_Crate_Wood',
      textures: { albedo: { pngPath: '<a.png>' } },    // or pngBytes, or raw RGBA + width/height
    }],
    license: { licensePoolType: 'CommercialSafe' },
  }],
});
```

### Publishing straight from an ingested package

The publisher accepts either hand-built items **or** a frozen sset_source_package plus the
directory its paths resolve against. That is what makes the two plugins composable with no glue code:

```powershell
node src/cli.mjs publish --target=AssetLibraryCatalog --library=<dir> ` 
  --ingest-source=UeBridgeExport --ingest-root=<export-dir>
```

The ingest plugin resolves the export; the publisher maps each entry's meshPath and per-slot
texture paths into publish items, measures the real bytes, and writes the library. Caller-supplied
paths are resolved against payloadRootDirectory and refused if they resolve outside it - on top of
the frozen schema, which already rejects .. segments.

### The five rules the publisher holds itself to

1. **Geometry facts come from the bytes.** Bounds, size, triangle and vertex count, and the
   bottom-center offset are measured from the GLB that was just written, never taken from the
   caller. A caller that mis-measures its own asset cannot poison the library.
2. **The pivot offset is derived, not asserted.** It satisfies
   `spawnPosition + bottomCenterOffset == bottom centre on the floor`, which is then tested as an
   identity rather than trusted.
3. **The index is rebuilt, not patched.** A patched index drifts the moment one write half-fails;
   rebuilding it from the passports makes it a pure projection of what is on disk, so a partially
   applied publish leaves the library consistent instead of internally contradictory.
4. **The publisher re-reads its own output.** The acceptance gate runs the real reader over the real
   directory and demands every published asset back with the same measured triangle count. A
   publisher that cannot survive its own reader has not published anything.
5. **An explicit declaration is honoured or refused, never replaced.** Asking for
   `categoryType: 'Materials'` is an error, not a request to be silently filed under `Props`.

### Idempotency and overwriting

Republishing identical content reports `Unchanged` and rewrites nothing. Publishing different
content over an existing id is refused by default (`ASSET_EXISTS_WITH_DIFFERENT_CONTENT`), because a
library other tools depend on must not be clobbered by a routine re-run; `--overwrite=Replace` opts
in deliberately. A batch where every item is rejected returns a report with the rejections instead of
an error, and writes no index.

Writes go through a sibling temporary file and a rename, so an interrupted publish cannot leave a
torn asset; `dryRun` measures everything and writes nothing at all.

## Semantic cards

`buildBaselineSemanticCard(passport)` produces a `Heuristic` card: everything measurable comes from
the passport, everything judged is derived by a stated rule. The validator enforces the profile
envelopes — a `LightRig` card must declare `{ unitType, min, default, max }` with `min >= 4000 lm`
for a local fixture (Lux for sun and moon), so a physically impossible card cannot pass validation
at all, whatever wrote it. `annotationSourceType: 'MultimodalVlm'` is reserved for a later pass that
may refine a card; a baseline card never claims it.