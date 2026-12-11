# `ue-bundle` — bundle ingest adapter with the conversion built in

Takes an **export bundle** (the multi-document output of an editor-side export) and turns it into the
same frozen `maho.pgp.asset_source_package/v1` every other ingest path produces — including the
conversion step that used to require a second repository and a second toolchain.

## Why this is a plugin and not a script

An ingest adapter is the only thing the pipeline lets a new input format add. This one claims
`UeBundleExport`, so `decompose` and `publish` accept a bundle directory exactly the way they accept an
already-converted export tree. The core, the operators and the stages are untouched by the fact that a
bundle needs converting.

## What it does, in order

```
<bundle>/bundle_manifest.json ─┐
<bundle>/world.json            ├─► convertBundle ─► <bundle>/maho-export/ ─► readUeExportManifest ─► package
<bundle>/materials.json        │      (axes, units,        Content/Worlds/…     (shared with the
<bundle>/meshes/index.json     │       materials, GLB,      + .glb + .png        export reader)
<bundle>/meshes/*, textures/*  ┘       texture flip)
```

```
<root>/Content/Worlds/<World>/world_scene_manifest.json
<root>/Content/Meshes/*.glb
<root>/Content/Textures/*.png
```

The export tree is a **real artefact**, not scratch space: it lands in `<bundle>/maho-export/` unless
`outputDirectory` says otherwise, and its path is reported back as `payloadRootDirectory` so the
publisher can resolve the package's relative paths against it. That is what lets one command go from a
bundle to a populated library:

```powershell
node src/cli.mjs publish --target=AssetLibraryCatalog --library=<lib> `
  --ingest-source=UeBundleExport --ingest-root=<bundle-dir>
```

## What is vendored, and what is not

`vendor/converter/` holds the conversion core **unchanged**: coordinate maths, GLB re-encoding,
material translation, world emission, texture flipping, bundle validation, the licence audit and the
completeness report.

It is vendored rather than rewritten because the conversion has a **byte contract** — canonical number
formatting, content hashing and PNG scanline filters all decide the bytes that previously converted
bundles already contain. A fresh implementation would silently drift from every bundle converted
before it, and nothing would fail loudly while it did.

Two modules are deliberately **not** vendored:

| Excluded | Why |
|---|---|
| the editor launcher | it starts an external application. Driving a host process is not an ingest adapter's job, and importing it would make this plugin depend on somebody's machine having that application installed. |
| the host runner | same reason, one level further out. |

## What it refuses to do

- **Not a bundle, not an input.** A directory missing `bundle_manifest.json`, `world.json` or
  `materials.json` is rejected (`BUNDLE_INCOMPLETE`) instead of being converted into an empty package.
- **Never over its own input.** Writing the export tree onto the bundle directory is refused
  (`OUTPUT_OVERWRITES_INPUT`); a conversion must not consume what it is reading.
- **Never a silent conversion failure.** A corrupt document surfaces as `CONVERSION_FAILED` carrying the
  converter's own code, not as a package with fewer assets than the bundle had.
- **No engine process.** Pure Node; the editor is needed only by the upstream export, which runs once,
  outside this pipeline.

## Options

| Option | Default | Meaning |
|---|---|---|
| `outputDirectory` | `<bundle>/maho-export` | where the export tree is written |
| `sourceType` | `UeImported` | the package's declared origin, from the frozen enumeration |
| `outputModeType` | `LegacyAndWaveA` | which world documents the converter emits |
| `strictCommercial` | `false` | refuse bundles carrying restricted engine-exclusive assets |
| `skipValidation` | `false` | bypass bundle validation (diagnostics only) |
| `categoryTypeOverrides` | `null` | per-mesh category overrides for the export reader |

## Tests

`test/plugin_ue_bundle.test.mjs` generates a bundle in process, converts it, and then takes it all the
way through publishing into a library that reads back and decomposes — plus the refusals above. The
fixture generator lives in `test/fixtures/mock_ue_bundle.mjs` and is the authoritative bundle shape, so
the fixture cannot drift from what the converter expects.