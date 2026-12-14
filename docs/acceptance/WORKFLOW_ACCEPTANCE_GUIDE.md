# Cross module workflow acceptance guide (C24)

This guide describes how to re-run the whole programmable pipeline on a real machine and how to
read what comes back. It is written for the reviewer who will independently accept the result: the
workflow produces measurements, byte level evidence and a list of blocked counterexamples, and it
never approves its own work.

The report always carries `approvalStatusType: "RequiresIndependentReview"`. There is no artistic
score, no pass mark and no automatic conclusion anywhere in the report or in the evidence package.

## 1. What the workflow exercises

| Prerequisite | What the workflow asks it to do |
| --- | --- |
| C02 environment discovery | read only device and tool probe, including a real Blender smoke query |
| C08 setup planner | a non applied `Authoring3D` plan; the managed prefix must stay untouched |
| C05 content addressed store | originals, part projects, assemblies, frames and evidence packages sealed as bytes |
| C06 isolation authority | one isolated write set per layout, sealed candidate, original digests locked |
| C10 dispatcher + quota pool + cost ledger | quota admission, provider selection and the cost record for every part build |
| C11 Blender session | native part projects built and read back by an independent process |
| C12 assembly | isolated multi part assembly with protected parts, gates and independent verification |
| C13 render experiment | real renders at pinned resolutions and pinned colour management |
| C14 review report | local comparison page and offline single file package, every image byte verified |
| C15 geometry inspection | full width clearance inspection of the merged assembly |
| C16 asset catalog | read only catalog over the texture and GLB asset tree |
| C17 material bindings | explicit mapping, rebuilt GLB, independent Node and Blender readbacks |
| C18 coverage | first hit occlusion measurement plus a proposed unoccluded viewpoint |
| C19 random streams | stable identity scatter regions, unrelated regions proven unchanged |
| C20 revisions | dependency driven local rebuild plan, reuse basis and protected region verification |
| C07 runtime | a scheduler run that is closed, restarted and recovered without re-execution |

## 2. Entry points

### 2.1 Command line

```powershell
node test/acceptance/cli.mjs --out-dir <output directory> [--blender-dir <Blender installation directory>] [--json]
```

Exit codes are part of the contract:

| Exit code | Meaning |
| --- | --- |
| `0` | every positive step completed and every counterexample was blocked |
| `2` | no real Blender was reachable; the report is `BlockedToolUnavailable` and nothing was written |
| `1` | the workflow ran but an acceptance check failed |

`--json` prints the complete report. Without it the CLI prints a short human summary.

### 2.2 Programmatic

```js
import { runAcceptanceWorkflow } from './test/acceptance/workflow_runner.mjs';

const report = await runAcceptanceWorkflow({
  outDir: './Saved/review',      // optional; a temporary directory is used otherwise
  blenderDir: process.env.MAHO_BLENDER_DIR,        // optional; MAHO_BLENDER_DIR / MAHO_BLENDER_BIN / PATH also work
  layoutIds: ['LayoutAlpha', 'LayoutBeta'], // optional subset, for a quick focused run
  timeoutMs: 900000,
});
```

Tool discovery order is the one the prerequisites already define: explicit path, `MAHO_BLENDER_BIN`,
`MAHO_BLENDER_DIR`, `MAHO_PROBE_EXTRA_PATHS`, then `PATH`.

## 3. Input contract

The two layouts are declarations in `test/acceptance/project_layouts.mjs`. Nothing in them is a
recorded answer; every expected value in the report is derived from what the real tools report.

Each layout declares:

| Field | Meaning |
| --- | --- |
| `parts[]` | one `Protected` part and one `Mutable` part; each holds a full native recipe |
| `parts[].baselineRecipe` / `repairedRecipe` | the mutable part before and after the local repair |
| `cameras[]` | at least two observation directions with an explicit look at point |
| `routePoints`, `routeWidth`, `clearanceHeight` | the declared walkable route used by C15 |
| `focusObjectName`, `focusBounds` | the target C18 measures visibility for |
| `textureAssets[]` | real PNG files, with a base colour and a normal channel, used by C16 and C17 |
| `scatterRegions[]` | stable region identities for C19, one of which is left untouched |

`RENDER_RESOLUTIONS` pins the two observation resolutions (`160x120` preview and `320x240` review)
and their sample counts.

| Layout | Structure | Protected part | Mutable part | Cameras | Scatter regions |
| --- | --- | --- | --- | --- | --- |
| `LayoutAlpha` | two platform decks joined by one straight span | `AlphaShell` | `AlphaSpan` | `AlphaCamEntry`, `AlphaCamSide` | `alpha-ridge`, `alpha-span-seats` |
| `LayoutBeta` | bent entrance hall with a ramp wing | `BetaShell` | `BetaRampInsert` | `BetaCamGate`, `BetaCamRamp` | `beta-court`, `beta-ramp-edges` |

The mutable part carries the injected faults on purpose: a brace inside the declared walkable
volume and a screen across the entrance sight line. The repaired recipe moves both clear. That is
what makes the counterexample and repair stages measurable rather than narrated.

## 4. Output contract

The report (`reportType: "C24WorkflowAcceptance"`) contains:

| Group | Fields |
| --- | --- |
| identity | `schemaVersion`, `statusType`, `approvalStatusType`, `generatedAt`, `tool` |
| environment | `environment.discoveryDigest`, `availabilityType`, `planStatusType`, `planDigest`, `managedPrefixUntouched`, `networkTransferAllowed` |
| layouts | `layoutId`, `partIds`, `cameras`, `resolutions`, baseline and repaired assembly digests, `inspectionVerdictBefore/After`, `coverageBefore` |
| renders | `renders.before[]`, `renders.after[]` (revision, level, camera, SHA-256, bytes) and `distinctFrameCount` |
| counterexamples | `caseId`, `layoutId`, `statusType`, `code`, `detectedBy`, `detail` |
| repair | `invalidatedNodes`, `rebuildOrder`, `reusableNodes`, `protectedVerification`, `tamperedProtectedVerification`, `originalDigestsBeforeAfter[]`, `randomStreams[]` |
| material recovery | `assetId`, `catalogDigest`, `packedSha256`, `processRoles`, `blenderReadback` |
| dispatch | `executorCalls`, `costRecords`, `quotaSummary` |
| isolation | `workspaceCount`, `sealedCandidates`, `originalCount` |
| evidence | `evidenceEvents`, `embeddedImages`, local and portable verification, `traceability[]`, summary and portable digests |
| timings | `timingsMs` per stage plus `total` |
| outputs | relative paths of the portable packages and the evidence summary |

Statuses:

| `statusType` | Meaning |
| --- | --- |
| `Completed` | every stage completed and every counterexample was blocked |
| `BlockedToolUnavailable` | no real Blender was reachable before any directory, frame or receipt was created |
| `Failed` | the workflow ran and an acceptance check failed; `code` and `message` locate it |

## 5. Evidence package

The run writes, under `<output directory>/evidence/`:

| Path | Content |
| --- | --- |
| `before-after/index.html`, `before-after/manifest.json`, `before-after/frames/` | local comparison page over both revisions |
| `before-after.html` | offline single file package; every image is a data URI |
| `evidenceSummary.json` | sanitised machine readable summary of the whole run |
| `baseline-review/` and `baseline-review.html` | the same treatment for the baseline frames alone |

The runner verifies the portable package itself before it reports success:

1. it extracts every embedded image and compares the decoded bytes with the rendered file;
2. it re-checks the declared SHA-256 and byte length of every image;
3. it re-runs `verifyComparisonReport` on the local directory and on the single file;
4. it scans the summary and the portable HTML for machine paths and remote references.

## 6. Positive and negative matrix

### 6.1 Positive coverage

| Requirement | How it is measured |
| --- | --- |
| 2 layouts | `layoutId` values `LayoutAlpha` and `LayoutBeta` |
| 2 observation directions per layout | two cameras, both rendered |
| 2 resolutions | preview `160x120` and review `320x240`, four frames per revision per layout |
| real Blender | every part, assembly, render, readback and inspection is a real process |
| material recovery | C16 catalog hit, explicit binding table, rebuilt GLB, Node and Blender readbacks |
| protected originals | layout manifest and external texture digests unchanged before and after |
| local repair | rebuilt mutable part, new assembly, C15 `Pass`, C18 entrance unoccluded |
| traceability | every frame traces back to an attempt, a provider and its input contents |

### 6.2 Counterexamples

Each case runs in an isolated copy and must be blocked. A passing run reports thirteen cases: six
per layout plus the recovery case.

| Case | Injection | Required outcome |
| --- | --- | --- |
| `MissingRequiredObject` | declare `BoomGirder` which the build never produces | the assembling process exits `0`; C12 verification fails with `MissingRequiredComponent` |
| `TruncatedCandidateWithZeroExit` | one byte truncated, copied by a wrapper that exits `0` | C11 readback digest differs from the authorised digest; C12 refuses with `PartDigestMismatch` and starts zero processes; C05 refuses the stored object; C06 refuses the changed candidate |
| `AssemblyInterfaceConflict` | move one interface port by 0.4 m | C12 gate `InterfaceConflict`, zero processes, zero output |
| `UnauthorizedProtectedRewrite` | declare a protected part whose baseline digest is not the delivered one | C12 gate `UnauthorizedProtectedRewrite` |
| `GeometricIntrusion` | brace inside the declared walkable width | C15 `Fail`, `ClearanceIntrusion` with measured penetration depth; the centreline can stay clean |
| `EntranceOcclusion` | screen across the entrance sight line | C18 `Occluded`, the first hit object is named, a supplementary viewpoint is proposed and re-measured unoccluded |
| `InterruptedRunRecovery` | close the C05 store mid life, restart the runtime | C07 replays the run, finished tasks stay `Succeeded`, the executor is not called twice, C20 rebuilds only dependants |

### 6.3 Honest blocked branch

When no Blender is reachable the runner returns `BlockedToolUnavailable` with
`blocker.reasonType = "BlenderUnavailable"` and an empty `stages` list. It creates no output
directory, no frame, no assembly and no receipt. This is a reported result, never a skipped step:
the repository suite still reports zero skipped cases.

## 7. Reviewer checklist

- [ ] `statusType` is `Completed` (or `BlockedToolUnavailable` on a machine without Blender).
- [ ] `approvalStatusType` is `RequiresIndependentReview`; there is no score field.
- [ ] two layouts, two cameras each, two resolutions each, sixteen frames per revision pair.
- [ ] `renders.distinctFrameCount` equals the total number of frames.
- [ ] every counterexample is `Blocked` and names the module that detected it.
- [ ] the truncated case records `wrapperExitCode: 0` and still blocks.
- [ ] every `originalDigestsBeforeAfter[]` row has `unchanged: true`.
- [ ] unrelated scatter regions are in `unchangedRegionIds`; only the edited region gains instances.
- [ ] `repair.protectedVerification` is `Verified` and `repair.tamperedProtectedVerification` is `Rejected`.
- [ ] `evidence.embeddedImages` equals the frame count and the portable package has no remote reference.
- [ ] the evidence summary and the portable HTML contain no machine path.
- [ ] `timingsMs.total` is a real measured value and every stage reports its own duration.

## 8. Re-running

```powershell
# focused run with a real Blender from the environment
$env:MAHO_BLENDER_DIR = '<Blender installation directory>'
node --test "test/work-orders/C24/*.test.mjs"

# command line run with an explicit output directory
node test/acceptance/cli.mjs --out-dir <output directory> --blender-dir '<Blender installation directory>'

# the honest blocked branch
Remove-Item Env:MAHO_BLENDER_DIR
node test/acceptance/cli.mjs --out-dir <output directory>
```

A missing tool is exit code `2`, not a pass and not a skip.
