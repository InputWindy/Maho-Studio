// Single entry point for the setup layer.
//
// Planning is the only phase this layer owns: it is read-only, it needs no approval, and it is the
// default action of the CLI. Applying and rolling back write to the filesystem, so their modules
// live in `host/setup/` and are reached through that layer instead of being re-exported here.

export * from "./schema.mjs";
export * from "./profiles.mjs";
export * from "./planner.mjs";
