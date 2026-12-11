# `asset-library-viewer` — the library's own browser

Serves an `AssetLibraryCatalog` to a web browser. No build step, no bundler, no third-party package:
Node's `http` module serves four static files and three JSON routes, and the browser receives the same
ES modules that live in `web/`.

```powershell
node src/cli.mjs view --library=<lib-dir> [--port=19860]
```

## What it shows, and what it deliberately does not

| | |
|---|---|
| **Tiles** | each tile fetches its own `.glb` when it scrolls into view and releases the GPU buffers when it leaves, so a 500-asset library opens without downloading 500 meshes |
| **The shape, not the look** | the mesh is shaded with a neutral studio light. The stored textures are *constraints for the look-dev stage*, not the asset's appearance, so showing the reference albedo here would claim something the library refuses to claim |
| **No thumbnails** | there are none to show: the library stores no pictures, which is why nothing on the page can go stale |
| **Semantic panel** | usage, placement advice, avoid-mistake rules and source-scene neighbours, read from `Catalog/semantic_cards.json` and `Catalog/scene_cooccurrence.json` |
| **No VCS** | no revision, no sync, no push. A library is a directory |

## Routes

| Route | Answer |
|---|---|
| `GET /` | the page |
| `GET /app.mjs` `/viewer.mjs` `/styles.css` | the browser modules, served as they are |
| `GET /api/info` | counts, category histogram, semantic-card coverage |
| `GET /api/assets` | `q`, `categoryType`, `semanticProfileType`, `limit`, `offset` |
| `GET /api/assets/<id>` | passport, semantic card, neighbours, slot texture URLs |
| `GET /files/<path>` | a file inside the library, path-guarded |

## The refusal that matters

Every file request goes through one resolver. A path that leaves the library root is refused, and the
answer is the same 404 a missing file gets — distinguishing "outside the root" from "does not exist"
would turn a viewer into a filesystem probe. A viewer that can serve `../` is not a viewer.

## Why this is a plugin

`LibraryViewer` is a plugin family with one hook, `serveLibraryView`. The CLI resolves it through the
registry, so presenting a library differently is a plugin swap rather than a CLI change — and a build
with no viewer plugin says so instead of failing at a route.

## Tests

`test/plugin_asset_library_viewer.test.mjs` publishes a real bundle into a library, starts the viewer on
an ephemeral port, and asserts what is served: the four static assets, the three JSON routes, a real
`glTF` container, paging and filtering that agree with the index — plus the refusals (traversal, method,
unknown asset, unknown route) and the seam (one view target, no ingest, no publish).