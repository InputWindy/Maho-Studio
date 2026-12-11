# Pre-production desk (lounge)

The desk is the third entry into the pipeline.

An asset pipeline has two documented ways in: **ingest** (an external export becomes an asset
library) and **publish** (one library becomes another). Both start from files. The desk starts from
people: a producer, a creative director, a narrative director, an art director and a chief architect
talk about what the game is, and the conclusions they commit to become the intent the rest of the
pipeline has to honour.

```
human discussion  ->  desk document  ->  intent_contract/v1  ->  blockout_guideline/v1  ->  Stage 1
                                    (project truth)            (frozen IR, immutable)      pgp.stage1.blockout_synthesize
```

Nothing here is a design methodology. A methodology is a replaceable capability: swapping it means
installing a different `PreProductionDesk` plugin, not changing the pipeline. What this plugin owns is
the narrow, boring part that must never be improvised — the document discipline that turns a
conversation into a frozen document, and the hand-off that turns that document into the one input
Stage 1 accepts.

## Why this is a plugin family and not an operator

An operator is a pure function over IR: given the same input it always produces the same output, and
it never needs a person. The desk is the opposite by construction. Its content is **human decisions**:
whether a proposed pillar is adopted or shelved, and why. That decision cannot be computed, replayed
or inferred, and the pipeline must never make it on someone's behalf.

So the desk is a plugin family with exactly one hook, `runPreProductionDesk`, and a build may contain
**at most one** plugin of that family — two desks would be two answers to the same question. The
registry enforces that: registering a second `PreProductionDesk` fails with
`DUPLICATE_PREPRODUCTION_DESK`, and a build with no desk installed is a supported build that says so
(`NO_PREPRODUCTION_DESK`) instead of pretending to author intent.

## The three layers, and what each one is allowed to be

Each layer is narrower than the one before it, and each narrowing is allowed to refuse. None of them
truncates.

| Layer | Schema | Size | Lives where |
|---|---|---|---|
| Desk document | `maho.pgp.preproduction_desk/v1` | unbounded (per-field budgets below) | the project: `.maho-studio/desk/desk.json` |
| Intent contract | `maho.pgp.intent_contract/v1` | ≤ 6144 UTF-8 bytes | derived, never stored by this plugin |
| Blockout guideline | `maho.pgp.blockout_guideline/v1` | frozen by `src/core/ir_schemas.mjs` | derived, consumed by Stage 1 |

The guideline is the point of the whole exercise: it passes `validateBlockoutGuideline()` and is
consumed by `pgp.stage1.blockout_synthesize` exactly like the hand-authored sample, so a desk's output
is live pipeline input rather than a document nobody reads.

### 1. The desk document

The session truth. It is the only artifact in the pipeline whose author is a room full of humans, so
its shape is exact: an unknown key at any of the seven nesting levels is rejected, not ignored.

```jsonc
{
  "schemaType": "maho.pgp.preproduction_desk/v1",
  "schemaVersion": 1,
  "deskId": "desk_harbor",                 // 'desk_' + a slug of the project name
  "projectName": "Harbor",
  "styleType": "Realistic",                // one of STYLE_TYPES
  "threads": [
    {
      "threadId": "thread_harbor_intent",  // strict identifier [a-z0-9]([a-z0-9_]*[a-z0-9])?, 1..64
      "title": "Harbor intent",
      "topicType": "Creative",             // Creative | Narrative | Art | Technical | Production
      "statusType": "Open",                // Open | Committed | Archived
      "messages": [
        {
          "messageId": "msg_0001",
          "authorType": "Human",           // Human | Agent
          "participantRoleType": null,     // Human => null; Agent => one of the five seats
          "body": "The harbor should read as one silhouette.",  // <= 20000 characters
          "createdAtOrder": 1              // non-negative integer, the conversation order
        }
      ],
      "draftCards": [
        {
          "cardId": "card_0001",
          "cardType": "DesignPillar",      // DesignPillar | StyleBibleEntry | LoreEntity
                                           // | QuestOutline | TechnicalConstraint
          "statusType": "Committed",       // Draft | Committed | PendingReview | Discarded
          "statement": "The harbor reads as one continuous silhouette.",  // <= 160 characters
          "sourceMessageIds": ["msg_0001"],// must cite messages of this thread
          "decisionRationale": "Every director agreed the silhouette is the design spine."
                                           // <= 400 characters; required when Committed
        }
      ],
      "referenceIds": ["ref_0001"]         // must cite $.references entries
    }
  ],
  "references": [
    {
      "referenceId": "ref_0001",
      "referenceType": "DesignOutline",    // DesignOutline | WorldNote | TechnicalDoc
                                           // | StyleReference | ConstraintNote
      "title": "Cut outline v3",
      "body": "..."                        // <= 200000 characters
    }
  ],
  "worldBlueprint": {
    "worldBoundsMeters": [1200, 220, 1200],  // three positive axes, each <= 20000
    "designSpineNotes": ["A northern ridge dominates the skyline."],  // <= 24 notes, each <= 400 chars
    "biomeRegions": [
      {
        "regionName": "West Forest",       // unique inside the blueprint; neighbours are named by it
        "biomeType": "Forest",             // must be a member of BIOME_TYPES
        "centerXZ": [-520, 0],
        "radiusMeters": 300,               // 1..50000
        "blendBufferMeters": 36,           // > 0 and <= 500
        "neighborRegionNames": ["North Mountain"],  // declared in this blueprint, never itself
        "traversalIntentType": "AscendingPath",
        "entryDirections": ["South"],      // members of DIRECTION_TYPES
        "exitDirections": ["NorthEast"],
        "landmarkNames": ["summit beacon"],
        "subZoneCount": 4                  // integer 1..8
      }
    ]
  }
}
```

Global budgets: at most 32 threads, 200 messages and 64 draft cards per thread, 32 biome regions. Every
`deskId`, `threadId`, `messageId`, `cardId` and `referenceId` must be a legal identifier and globally
unique inside the document.

A desk is written as canonical JSON (sorted keys, no insignificant whitespace) with a single trailing
LF, so an unchanged desk re-writes identical bytes and the file's hash is the document's hash.
`deskContentHash()` is that hash.

### 2. The intent contract

Derived from the desk, never cached. Only `Committed` cards are read, and only those whose card type
maps to a contract field:

| Card type | Contract field |
|---|---|
| `DesignPillar` | `experiencePillars` |
| `StyleBibleEntry` | `antiWhiteboxRules` |
| `TechnicalConstraint` | `antiWhiteboxRules` |
| `LoreEntity` | none — reported as `NARRATIVE_OUT_OF_CONTRACT` |
| `QuestOutline` | none — reported as `NARRATIVE_OUT_OF_CONTRACT` |

```jsonc
{
  "schemaType": "maho.pgp.intent_contract/v1",
  "schemaVersion": 1,
  "contractId": "contract_harbor",        // 'contract_' + deskId without its 'desk_' prefix
  "styleType": "Realistic",
  "experiencePillars": [                   // <= 6, ids in commit order: pillar_0001 ...
    { "pillarId": "pillar_0001", "statement": "The harbor reads as one continuous silhouette." }
  ],
  "antiWhiteboxRules": [                   // <= 10, ids in commit order: rule_0001 ...
    { "ruleId": "rule_0001", "statement": "No untextured surface is visible above head height." }
  ]
}
```

Those six keys are the whole document. Over-long input is refused, never shortened: more than six
pillars or ten rules voids the *entire* contract, as does a canonical serialisation above 6144 bytes.
A statement repeated verbatim keeps its first occurrence and the later one is reported.

### 3. The blockout guideline

`deriveBlockoutGuideline({ desk, contract })` emits exactly ten keys — no more, no fewer — and the
emitted document is checked against `validateBlockoutGuideline()` before it is returned:

```jsonc
{
  "schemaType": "maho.pgp.blockout_guideline/v1",
  "schemaVersion": 1,
  "guidelineId": "guideline_harbor",       // 'guideline_' + deskId without its 'desk_' prefix
  "styleType": "Realistic",
  "designSpineNotes": [                    // blueprint notes first, then one 'Pillar: ...' per pillar
    "A northern ridge dominates the skyline.",
    "Pillar: The harbor reads as one continuous silhouette."
  ],
  "worldBoundsMeters": [1200, 220, 1200],
  "biomePlans": [                          // one plan per biome region
    {
      "regionId": "biome_west_forest",     // 'biome_' + slug(regionName)
      "regionName": "West Forest",
      "biomeType": "Forest",
      "centerXZ": [-520, 0],
      "radiusMeters": 300,
      "blendBufferMeters": 36,
      "neighborRegionIds": ["biome_north_mountain"],   // names resolved through the same slug rule
      "subZoneCount": 4,
      "rough3cFlowIntent": {
        "entryDirections": ["South"],
        "exitDirections": ["NorthEast"],
        "traversalIntentType": "AscendingPath",
        "landmarkVisibilityTargets": ["landmark_summit_beacon"]   // 'landmark_' + slug(name)
      }
    }
  ],
  "assetLibraryAssetIds": [],              // the desk names no asset; Stage 2 chooses from the library
  "microAreaFanoutRange": [2, 4],
  "maxDepth": 2                            // world + biome + sub-zones; never the micro-area ring
}
```

## Session verbs

Six verbs advance the document. Each is a pure function: it returns a new desk, never touches the one
it was handed, and hands its result to the document validator before returning it. A refusal is
therefore an exception with a code, and a returned document is always valid.

```js
openThread(desk, { threadId, title, topicType })
postMessage(desk, { threadId, authorType, participantRoleType, body })
proposeDraftCard(desk, { threadId, cardType, statement, sourceMessageIds })
decideDraftCard(desk, { threadId, cardId, decisionType, decisionRationale })
archiveThread(desk, { threadId })
setWorldBlueprint(desk, { worldBoundsMeters, designSpineNotes, biomeRegions })
```

`setWorldBlueprint` is the one verb that writes structure rather than conversation, and it REPLACES the
whole blueprint instead of merging into it: a biome the discussion deleted has to disappear from the
world, and a merge cannot express a deletion. It goes through the same validator as everything else, so
a caller can never hand Stage 1 a blueprint no validator ever saw.

`messageId` and `cardId` are allocated from a scan of the ordinals already present (`msg_0001`,
`card_0001`, ...), never from a counter that could reuse a removed number: a reused id would silently
re-point every `sourceMessageIds` citation at a different message.

## The three decisions

Only a human returns a verdict on a card, and the verdict is the only thing contract derivation reads.

| `decisionType` | Card becomes | Rationale |
|---|---|---|
| `Commit` | `Committed` | **required** — the contract is derived from committed cards, so the desk must record why the conclusion holds |
| `Hold` | `PendingReview` | optional, parked for a later session |
| `Discard` | `Discarded` | optional, retired |

A `Committed` card with a blank rationale is refused at both seams: the session verb raises
`MISSING_DECISION_RATIONALE`, and the document validator reports
`MISSING_DECISION_RATIONALE` too, so a hand-edited file cannot smuggle in an unexplained commitment.

## Refusal codes

Every refusal names the layer that produced it. Nothing is silently dropped.

### Document validation (`validateDeskDocument` → `errors[].code`)

| Code | Meaning |
|---|---|
| `INVALID_DESK_SCHEMA` | a key is missing, or a value has the wrong shape (wrong schema version, non-object, non-string, wrong-length vector) |
| `UNKNOWN_DESK_KEY` | a key that is not part of the frozen schema at that nesting level |
| `DUPLICATE_DESK_ID` | two records share an identifier, or two biome regions share a name |
| `INVALID_DESK_ENUM` | a value outside one of the closed vocabularies |
| `MESSAGE_AUTHOR_ROLE_MISMATCH` | a `Human` message carries a seat, or an `Agent` message carries none |
| `DESK_LIMIT_EXCEEDED` | a count or a text length is above its budget (threads, messages, cards, regions, characters) |
| `MISSING_DECISION_RATIONALE` | a `Committed` card has no written reason |
| `DANGLING_DESK_REFERENCE` | `sourceMessageIds` or `referenceIds` cite something the document does not declare |
| `INVALID_BLUEPRINT_VALUE` | a world bound, radius, blend buffer, sub-zone count or centre is outside its range |
| `SELF_NEIGHBOUR` | a biome region lists itself as a neighbour |
| `UNKNOWN_NEIGHBOUR` | a neighbour name is not declared in the blueprint |

### Contract derivation (`deriveIntentContract` → `refusals[].code`)

| Code | Meaning | Fatal |
|---|---|---|
| `CONTRACT_PILLAR_LIMIT` | more than 6 committed pillars; the whole contract is withheld | yes |
| `CONTRACT_RULE_LIMIT` | more than 10 committed rules; the whole contract is withheld | yes |
| `CONTRACT_TOO_LARGE` | the canonical contract exceeds 6144 bytes (`details.byteLength`) | yes |
| `CONTRACT_EMPTY` | nothing committed that belongs in a contract | yes |
| `NARRATIVE_OUT_OF_CONTRACT` | a committed narrative card was recorded for review and stays out | no |
| `DUPLICATE_CONTRACT_STATEMENT` | a statement already in the contract; the first occurrence is kept | no |
| `INVALID_DESK_IDENTITY` | the desk id cannot produce a contract id | yes |
| `INVALID_CONTRACT_STYLE_TYPE` | `styleType` is not a frozen pipeline style | yes |
| `UNKNOWN_CONTRACT_CARD_TYPE` | a committed card's type maps to no contract field | no |
| `INVALID_CONTRACT_STATEMENT` | a committed card's statement is empty | no |

### Blockout derivation (`deriveBlockoutGuideline` → `refusals[].code`)

Hard refusals return `guideline: null`:

| Code | Meaning |
|---|---|
| `CONTRACT_REQUIRED` | no intent contract was supplied, so there is no intent to hand off |
| `DESK_REQUIRED` | no desk document was supplied |
| `NO_BIOME_REGION` | the world blueprint declares no biome region, so there is nothing to partition |
| `REGION_NAME_NOT_IDENTIFIABLE` | a region name cannot be mapped onto an identifier (nothing but punctuation survived) |
| `REGION_ID_COLLISION` | two different region names map onto the same region id |
| `REGION_NAME_INVALID` | a region name carries a machine-specific absolute path |
| `BIOME_REGION_UNUSABLE` | a region's own values are outside the frozen schema and would have to be invented |
| `STYLE_TYPE_INVALID` | the desk style is not a member of `STYLE_TYPES` |
| `WORLD_BOUNDS_UNUSABLE` | the world bounds are not three positive axes within 20000 metres |
| `BIOME_PLAN_LIMIT_EXCEEDED` | more regions than a guideline can carry |
| `NEIGHBOUR_UNRESOLVED` | a declared neighbour does not resolve inside the emitted plans, or is the region itself |
| `NEIGHBOUR_LIMIT_EXCEEDED` | a plan declares more than 32 neighbours |
| `GUIDELINE_SELF_CHECK_FAILED` | the assembled document failed its own key-set or schema check (a build defect, always visible rather than shipped) |

Informational refusals are reported while a valid guideline is still emitted: `GUIDELINE_ID_DERIVED`,
`REGION_NAME_TRUNCATED`, `DESIGN_SPINE_NOTES_IGNORED`, `DESIGN_SPINE_NOTE_EMPTY`,
`DESIGN_SPINE_NOTE_TRUNCATED`, `DESIGN_SPINE_NOTE_REJECTED`, `DESIGN_SPINE_OVERFLOW`,
`DESIGN_SPINE_SYNTHESIZED`, `CONTRACT_PILLARS_ABSENT`, `PILLAR_STATEMENT_EMPTY`,
`FLOW_DIRECTION_REJECTED`, `FLOW_DIRECTIONS_DEFAULTED`, `TRAVERSAL_INTENT_DEFAULTED`,
`LANDMARK_NAME_NOT_IDENTIFIABLE`, `LANDMARK_TARGET_LIMIT`, `ASSET_ID_REJECTED`, `ASSET_ID_LIMIT`.

### Session and store

| Code | Meaning |
|---|---|
| `UNKNOWN_THREAD` | the target thread does not exist on this desk |
| `UNKNOWN_CARD` | the target draft card does not exist in that thread |
| `INVALID_DECISION_TYPE` | the verdict is not `Commit`, `Hold` or `Discard` |
| `MISSING_DECISION_RATIONALE` | `Commit` without a written reason |
| `INVALID_DECISION_RATIONALE` | the rationale is neither a string nor `null` |
| `DESK_INVARIANT_VIOLATED` | the operation would have produced an invalid document; `details.errors` carries the first eight violations |
| `DESK_STORE_INVALID` | the file on disk does not parse, or does not satisfy the desk schema |
| `INVALID_DESK_DOCUMENT` | the writer was handed a document its own reader would reject |
| `MACHINE_PATH_IN_DESK_DOCUMENT` | the document embeds a machine-specific absolute path; a desk is shared truth and must not carry it |

## Driving it from the CLI

The CLI reads and writes the project's desk file, routes the action through the loaded plugin, and
prints the derived pair. It never bypasses the registry.

```
node src/cli.mjs desk --project=<dir> --action=<Type> [action flags] [--json]
```

| Action | Flags it needs |
|---|---|
| `OpenThread` | `--thread --title --topic` |
| `PostMessage` | `--thread --body [--role]` |
| `ProposeDraftCard` | `--thread --card-type --statement` |
| `DecideDraftCard` | `--thread --card --decision [--rationale]` |
| `ArchiveThread` | `--thread` |
| `SetWorldBlueprint` | `--blueprint=<json-file>` holding `{ worldBoundsMeters, designSpineNotes, biomeRegions }` |
| `DeriveOnly` | none — nothing is written, the pair is recomputed from the desk on disk |

`--role` decides authorship: a message written with a named seat is an `Agent` speaking in that seat,
and a message written without one is the human speaking for themselves. That is exactly the pairing
the document enforces, so the CLI cannot produce a message the desk has to reject.

A project that has no desk yet gets one on its first changing action: its identity is the project
directory's name and its style is `--style` (default `Realistic`). The command writes
`.maho-studio/desk/desk.json` and prints:

```jsonc
{
  "ok": true,                  // is the desk currently a complete pipeline input (contract + guideline)?
  "deskId": "desk_harbor",
  "threadCount": 1,
  "messageCount": 2,
  "cardCount": 3,
  "committedCardCount": 3,
  "contract": { /* contract document, or null */ },
  "guideline": { /* guideline document, or null */ },
  "refusals": [ { "code": "...", "message": "...", "details": {}, "source": "contract" } ],
  "deskPath": ".maho-studio/desk/desk.json"
}
```

`ok` is a statement about the desk, not about the command: opening a thread on a fresh project prints
`ok: false` with `CONTRACT_EMPTY` and still exits 0, because nothing failed — the desk has simply not
concluded anything yet. Exit codes stay what they are everywhere else in this CLI:

| Exit | Meaning |
|---|---|
| 0 | the command ran; the desk was advanced and persisted (or, for `DeriveOnly`, deliberately not written), and `refusals` reports what could not be derived |
| 1 | the command could not run: no desk plugin installed, unreadable or invalid desk file, a refused session verb, a failed write |
| 2 | usage error: missing `--project` or `--action`, an action this build does not implement, a missing per-action argument, `DeriveOnly` on a project that has no desk |

A complete session, on a project directory that already carries a world blueprint in its desk:

```
node src/cli.mjs desk --project=Projects/Harbor --action=OpenThread \
  --thread=thread_harbor_intent --title="Harbor intent" --topic=Creative --json
node src/cli.mjs desk --project=Projects/Harbor --action=PostMessage \
  --thread=thread_harbor_intent --body="The harbor reads as one silhouette." --json
node src/cli.mjs desk --project=Projects/Harbor --action=PostMessage \
  --thread=thread_harbor_intent --role=CreativeDirector --body="Keep the ridge unbroken." --json
node src/cli.mjs desk --project=Projects/Harbor --action=ProposeDraftCard \
  --thread=thread_harbor_intent --card-type=DesignPillar \
  --statement="The harbor reads as one continuous silhouette." --json
node src/cli.mjs desk --project=Projects/Harbor --action=DecideDraftCard \
  --thread=thread_harbor_intent --card=card_0001 --decision=Commit \
  --rationale="Every director agreed the silhouette is the design spine." --json
node src/cli.mjs desk --project=Projects/Harbor --action=DeriveOnly --json
```

The CLI authors threads, messages, cards and verdicts; it does **not** author a world blueprint, so a
desk driven only from the command line reaches a contract and then refuses the guideline with
`NO_BIOME_REGION` until the blueprint is written (by a tool, or by hand, into the same document). That
is a limit of the command-line surface, not of the derivation: the tests drive the full hand-off
through `deriveBlockoutGuideline` and the real kernel.

## Files in this directory

| File | Responsibility |
|---|---|
| `desk_vocabulary.mjs` | every closed vocabulary, budget and the identifier rule — one source for all layers |
| `desk_document.mjs` | construction, exact-shape validation and the content hash |
| `desk_session.mjs` | the five pure session verbs |
| `desk_store.mjs` | `.maho-studio/desk/desk.json` — canonical read/write inside the project directory |
| `contract_derivation.mjs` | desk → `intent_contract/v1` |
| `blockout_derivation.mjs` | desk + contract → `blockout_guideline/v1` |
| `plugin.mjs` | the `runPreProductionDesk` hook and the plugin factory |
| `plugin.json` | the manifest: one family, one hook, two emitted schemas |

## Limits

What this plugin does not do, stated plainly so nothing is inferred from its absence:

- **It authors no geometry, no materials and no assets.** It emits one frozen IR document and stops.
  Every vertex, texture and material instance is produced by Stage 1 to Stage 4 and by the asset
  library; if the desk's intent is not honoured there, the defect is downstream and must be fixed
  downstream.
- **It never names an asset.** `assetLibraryAssetIds` is empty on purpose: the desk states intent, and
  choosing which crate realizes which biome is Stage 2's decision, made against a real library.
- **It never re-freezes an existing contract.** The contract and the guideline are recomputed from the
  desk on every call and never cached, so there is no stale pair to reconcile and no way to hold a
  contract that belongs to an older document. Editing the contract directly has no meaning — change the
  desk and derive again.
- **It does not delete anything.** Archiving a thread retires a discussion without removing the
  evidence behind its conclusions; there is no verb that erases a message or a decided card.
- **The twelve domain skills of the legacy lounge toolchain are not ported.** No premise builder, no
  pillar workshop, no style-bible interviewer: this plugin ports the desk's document discipline and its
  hand-off into the pipeline, and nothing about that toolchain's methodology. A different methodology is
  a different `PreProductionDesk` plugin, which is exactly why the family exists.
- **It is not a review surface.** It has no UI, no notification and no approval route; a caller (a GUI,
  a script, the CLI) owns how a human is asked and how a refusal is shown.
