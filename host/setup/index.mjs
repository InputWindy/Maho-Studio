// Single entry point for the host side of environment setup.
//
// The host owns the two phases that act on the machine: approval (a human decision bound to one
// sealed plan) and apply/verify/rollback (the controlled write, its independent re-check and its
// undo). The planning phase it consumes lives in `environment/setup/`.

export * from "./approval.mjs";
export * from "./applier.mjs";
