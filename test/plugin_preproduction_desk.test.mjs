/**
 * Pre-production desk plugin - document discipline, narrowing and the Stage 1 hand-off.
 *
 * The desk is the third entry into the pipeline (after ingest and publish): a human discussion that
 * becomes pipeline input. What makes it trustworthy is not that it produces a document but that it
 * refuses honestly at every seam, so these tests are organised around the seams rather than around
 * the files:
 *
 *   1. the document: eleven validation codes, an exact shape at every nesting level, and a validator
 *      that reports every defect instead of the first;
 *   2. the hash: a desk is comparable across runs and a one-field edit is visible;
 *   3. the session verbs: pure functions that never mutate the document they were handed;
 *   4. the contract: budgets, emptiness, narrative exclusion and duplicate collapse - all refusals,
 *      never silent truncation;
 *   5. the guideline: a frozen schema document whose neighbours resolve, and the four hard refusals;
 *   6. the real kernel: the derived guideline is consumed by Stage 1, Stage 2 and Stage 3B with no
 *      hand-edited fixture in between;
 *   7. the registry: one desk per build, and a build with no desk says so;
 *   8. the CLI: the `desk` subcommand drives all of the above against a project directory.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalStringify, contentHash } from '../src/core/canonical.mjs';
import { validateBlockoutGuideline } from '../src/core/ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import {
  PluginRegistry,
  loadPluginsFromDirectory,
} from '../src/core/plugin_contract.mjs';
import { createStudioRuntime } from '../src/operators/index.mjs';

import {
  DESK_CARD_CONTRACT_FIELD_BY_TYPE,
  DESK_CARD_STATUS_TYPES,
  DESK_DECISION_TYPES,
  DESK_DRAFT_CARD_TYPES,
  DESK_LIMITS,
  isDeskIdentifier,
} from '../plugins/preproduction_desk/desk_vocabulary.mjs';
import {
  DESK_DOCUMENT_SCHEMA,
  createDeskDocument,
  deskContentHash,
  validateDeskDocument,
} from '../plugins/preproduction_desk/desk_document.mjs';
import { deriveIntentContract } from '../plugins/preproduction_desk/contract_derivation.mjs';
import {
  BLOCKOUT_GUIDELINE_KEY_LIST,
  deriveBlockoutGuideline,
} from '../plugins/preproduction_desk/blockout_derivation.mjs';
import {
  archiveThread,
  decideDraftCard,
  openThread,
  postMessage,
  proposeDraftCard,
  setWorldBlueprint,
} from '../plugins/preproduction_desk/desk_session.mjs';
import {
  DESK_RELATIVE_PATH,
  deskFilePath,
  readDeskDocument,
  writeDeskDocument,
} from '../plugins/preproduction_desk/desk_store.mjs';
import createPreProductionDeskPlugin, {
  DESK_ACTION_TYPES,
  runPreProductionDesk,
} from '../plugins/preproduction_desk/plugin.mjs';
import { generateMockBundle } from './fixtures/mock_ue_bundle.mjs';
import { ingestUeBundle } from '../plugins/ue_bundle/bundle_ingest.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoDeskTest');
const PLUGIN_DIRECTORY = join(REPOSITORY_ROOT, 'plugins', 'preproduction_desk');
const CLI_PATH = join(REPOSITORY_ROOT, 'src', 'cli.mjs');

const THREAD_ID = 'thread_harbor_intent';

let registry = null;

before(async () => {
  mkdirSync(TEMP_PARENT, { recursive: true });
  registry = await loadPluginsFromDirectory({ rootDirectory: join(REPOSITORY_ROOT, 'plugins') });
});

after(() => {
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * The two biome regions of the reference world.
 *
 * They are the smallest world that exercises the interesting cases: a neighbour pair (so ids have to
 * resolve), a landmark shared by both regions (so the landmark namespace is visible) and two
 * different biome types.
 */
const HARBOR_REGIONS = Object.freeze([
  {
    regionName: 'West Forest',
    biomeType: 'Forest',
    centerXZ: [-520, 0],
    radiusMeters: 300,
    blendBufferMeters: 36,
    neighborRegionNames: ['North Mountain'],
    traversalIntentType: 'AscendingPath',
    entryDirections: ['South'],
    exitDirections: ['NorthEast'],
    landmarkNames: ['summit beacon'],
    subZoneCount: 4,
  },
  {
    regionName: 'North Mountain',
    biomeType: 'Mountain',
    centerXZ: [0, -420],
    radiusMeters: 320,
    blendBufferMeters: 42,
    neighborRegionNames: ['West Forest'],
    traversalIntentType: 'VerticalAscent',
    entryDirections: ['South'],
    exitDirections: ['East'],
    landmarkNames: ['summit beacon'],
    subZoneCount: 3,
  },
]);

function harborRegion(index) {
  const region = HARBOR_REGIONS[index];
  return {
    ...structuredClone(region),
    centerXZ: [...region.centerXZ],
    neighborRegionNames: [...region.neighborRegionNames],
    entryDirections: [...region.entryDirections],
    exitDirections: [...region.exitDirections],
    landmarkNames: [...region.landmarkNames],
  };
}

/** A valid desk: one thread with a human message, an agent message and three decided cards. */
function buildHarborDesk() {
  let desk = createDeskDocument({ projectName: 'Harbor', styleType: 'Realistic' });
  desk = openThread(desk, { threadId: THREAD_ID, title: 'Harbor intent', topicType: 'Creative' });
  desk = postMessage(desk, {
    threadId: THREAD_ID,
    authorType: 'Human',
    body: 'The harbor should read as one silhouette from the eastern approach.',
  });
  desk = postMessage(desk, {
    threadId: THREAD_ID,
    authorType: 'Agent',
    participantRoleType: 'CreativeDirector',
    body: 'Then the ridge has to stay unbroken all the way north.',
  });
  desk = proposeDraftCard(desk, {
    threadId: THREAD_ID,
    cardType: 'DesignPillar',
    statement: 'The harbor reads as one continuous silhouette from the eastern approach.',
    sourceMessageIds: ['msg_0001', 'msg_0002'],
  });
  desk = proposeDraftCard(desk, {
    threadId: THREAD_ID,
    cardType: 'StyleBibleEntry',
    statement: 'No untextured surface is visible above head height.',
    sourceMessageIds: ['msg_0002'],
  });
  desk = proposeDraftCard(desk, {
    threadId: THREAD_ID,
    cardType: 'LoreEntity',
    statement: 'The drowned bell of Saint Anselm rings before a storm.',
    sourceMessageIds: ['msg_0001'],
  });
  desk = decideDraftCard(desk, {
    threadId: THREAD_ID,
    cardId: 'card_0001',
    decisionType: 'Commit',
    decisionRationale: 'Every director agreed the silhouette is the design spine.',
  });
  desk = decideDraftCard(desk, {
    threadId: THREAD_ID,
    cardId: 'card_0002',
    decisionType: 'Commit',
    decisionRationale: 'The art director insisted on it in the second session.',
  });
  desk = decideDraftCard(desk, {
    threadId: THREAD_ID,
    cardId: 'card_0003',
    decisionType: 'Commit',
    decisionRationale: 'Lore is recorded for review; it is not a contract statement.',
  });

  // References and the world blueprint have no session verb: they are document data a tool writes
  // directly. The document validator is what proves the result is still a legal desk.
  const document = structuredClone(desk);
  document.references = [
    {
      referenceId: 'ref_0001',
      referenceType: 'DesignOutline',
      title: 'Cut outline v3',
      body: 'The eastern approach is the authored first sight of the harbor.',
    },
  ];
  document.threads[0].referenceIds = ['ref_0001'];
  document.worldBlueprint = {
    worldBoundsMeters: [1200, 220, 1200],
    designSpineNotes: [
      'A northern ridge dominates the skyline and hides a lake valley to the east.',
    ],
    biomeRegions: [harborRegion(0), harborRegion(1)],
  };
  assert.equal(validateDeskDocument(document).ok, true, 'the fixture desk must be valid');
  return document;
}

/** A desk with the given cards proposed and decided; ids come from the plugin's own allocator. */
function buildDeskWithCards(cards) {
  let desk = createDeskDocument({ projectName: 'Harbor', styleType: 'Realistic' });
  desk = openThread(desk, { threadId: 'thread_intent', title: 'Intent', topicType: 'Creative' });
  for (const card of cards) {
    desk = proposeDraftCard(desk, {
      threadId: 'thread_intent',
      cardType: card.cardType,
      statement: card.statement,
    });
  }
  const proposed = desk.threads[0].draftCards;
  assert.equal(proposed.length, cards.length);
  for (let index = 0; index < cards.length; index += 1) {
    const decisionType = cards[index].decisionType ?? 'Commit';
    desk = decideDraftCard(desk, {
      threadId: 'thread_intent',
      cardId: proposed[index].cardId,
      decisionType,
      decisionRationale: decisionType === 'Commit' ? 'agreed in the room' : null,
    });
  }
  return desk;
}

/** A copy of `desk` with one deliberate change applied. */
function mutated(desk, apply) {
  const document = structuredClone(desk);
  apply(document);
  return document;
}

function errorCodes(validation) {
  return validation.errors.map((error) => error.code);
}

function findRefusal(refusals, code) {
  return refusals.find((refusal) => refusal.code === code) ?? null;
}

/* ------------------------------------------------------------------------- */
/* 1. Vocabulary and document validation                                      */
/* ------------------------------------------------------------------------- */

describe('desk vocabulary and document validation', () => {
  test('a freshly created desk is a valid empty document', () => {
    const desk = createDeskDocument({ projectName: 'Harbor', styleType: 'Realistic' });
    const validation = validateDeskDocument(desk);
    assert.deepEqual(validation.errors, []);
    assert.equal(validation.ok, true);
    assert.equal(desk.schemaType, DESK_DOCUMENT_SCHEMA);
    assert.equal(desk.deskId, 'desk_harbor');
    assert.equal(desk.styleType, 'Realistic');
    assert.deepEqual(desk.threads, []);
    assert.deepEqual(desk.references, []);
    assert.deepEqual(desk.worldBlueprint.biomeRegions, []);

    // A name with no ASCII word at all still produces a legal, deterministic identifier.
    const cjkDesk = createDeskDocument({ projectName: '港口', styleType: 'Stylized' });
    assert.equal(isDeskIdentifier(cjkDesk.deskId), true);
    assert.equal(cjkDesk.deskId, createDeskDocument({ projectName: '港口', styleType: 'Stylized' }).deskId);
  });

  test('the card type vocabulary maps onto exactly the contract fields it claims', () => {
    assert.deepEqual(Object.keys(DESK_CARD_CONTRACT_FIELD_BY_TYPE).sort(), [...DESK_DRAFT_CARD_TYPES].sort());
    assert.equal(DESK_CARD_CONTRACT_FIELD_BY_TYPE.DesignPillar, 'experiencePillars');
    assert.equal(DESK_CARD_CONTRACT_FIELD_BY_TYPE.StyleBibleEntry, 'antiWhiteboxRules');
    assert.equal(DESK_CARD_CONTRACT_FIELD_BY_TYPE.TechnicalConstraint, 'antiWhiteboxRules');
    assert.equal(DESK_CARD_CONTRACT_FIELD_BY_TYPE.LoreEntity, null);
    assert.equal(DESK_CARD_CONTRACT_FIELD_BY_TYPE.QuestOutline, null);
    assert.equal(Object.isFrozen(DESK_DECISION_TYPES), true);
    assert.equal(Object.isFrozen(DESK_CARD_STATUS_TYPES), true);
  });

  test('all eleven validation codes are reachable', () => {
    const desk = buildHarborDesk();
    const cases = [
      ['INVALID_DESK_SCHEMA', (document) => {
        document.schemaVersion = 2;
      }],
      ['UNKNOWN_DESK_KEY', (document) => {
        document.smuggledField = 'no derivation layer handles this';
      }],
      ['DUPLICATE_DESK_ID', (document) => {
        document.threads.push(structuredClone(document.threads[0]));
      }],
      ['INVALID_DESK_ENUM', (document) => {
        document.threads[0].topicType = 'Negotiation';
      }],
      ['MESSAGE_AUTHOR_ROLE_MISMATCH', (document) => {
        document.threads[0].messages[0].participantRoleType = 'ArtDirector';
      }],
      ['DESK_LIMIT_EXCEEDED', (document) => {
        document.threads[0].draftCards[0].statement = 'x'.repeat(DESK_LIMITS.maxStatementChars + 1);
      }],
      ['MISSING_DECISION_RATIONALE', (document) => {
        document.threads[0].draftCards[0].decisionRationale = null;
      }],
      ['DANGLING_DESK_REFERENCE', (document) => {
        document.threads[0].draftCards[0].sourceMessageIds = ['msg_9999'];
      }],
      ['INVALID_BLUEPRINT_VALUE', (document) => {
        document.worldBlueprint.worldBoundsMeters = [0, 220, 1200];
      }],
      ['SELF_NEIGHBOUR', (document) => {
        document.worldBlueprint.biomeRegions[0].neighborRegionNames = ['West Forest'];
      }],
      ['UNKNOWN_NEIGHBOUR', (document) => {
        document.worldBlueprint.biomeRegions[0].neighborRegionNames = ['North Ridge'];
      }],
    ];
    assert.equal(cases.length, 11);
    for (const [code, apply] of cases) {
      const validation = validateDeskDocument(mutated(desk, apply));
      assert.equal(validation.ok, false, `${code} must make the document invalid`);
      assert.equal(
        errorCodes(validation).includes(code),
        true,
        `${code} must be reported; got ${JSON.stringify(validation.errors.slice(0, 3))}`,
      );
    }
  });

  test('an unknown key is rejected at every one of the seven nesting levels', () => {
    const desk = buildHarborDesk();
    const cases = [
      ['document', (document) => {
        document.bogus = true;
      }],
      ['thread', (document) => {
        document.threads[0].bogus = true;
      }],
      ['message', (document) => {
        document.threads[0].messages[0].bogus = true;
      }],
      ['draft card', (document) => {
        document.threads[0].draftCards[0].bogus = true;
      }],
      ['reference', (document) => {
        document.references[0].bogus = true;
      }],
      ['world blueprint', (document) => {
        document.worldBlueprint.bogus = true;
      }],
      ['biome region', (document) => {
        document.worldBlueprint.biomeRegions[0].bogus = true;
      }],
    ];
    assert.equal(cases.length, 7);
    for (const [label, apply] of cases) {
      const validation = validateDeskDocument(mutated(desk, apply));
      assert.equal(validation.ok, false, `${label} must reject the unknown key`);
      assert.equal(validation.errors.length, 1, `${label} must report exactly one defect`);
      assert.equal(validation.errors[0].code, 'UNKNOWN_DESK_KEY');
      assert.equal(validation.errors[0].path.endsWith('.bogus'), true);
    }
  });

  test('the validator reports every violation in one pass, not the first one', () => {
    const broken = mutated(buildHarborDesk(), (document) => {
      document.bogusTopLevel = true;
      document.threads[0].topicType = 'Negotiation';
      document.worldBlueprint.biomeRegions[0].radiusMeters = 0;
    });
    const validation = validateDeskDocument(broken);
    assert.equal(validation.ok, false);
    assert.equal(validation.errors.length, 3);
    assert.deepEqual(errorCodes(validation), [
      'UNKNOWN_DESK_KEY',
      'INVALID_DESK_ENUM',
      'INVALID_BLUEPRINT_VALUE',
    ]);
    for (const error of validation.errors) {
      assert.equal(typeof error.path, 'string');
      assert.equal(error.path.startsWith('$'), true);
      assert.equal(typeof error.message, 'string');
      assert.equal(error.message.length > 0, true);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Content hash                                                            */
/* ------------------------------------------------------------------------- */

describe('desk content hash', () => {
  test('the hash is stable and equal to the canonical content hash', () => {
    const desk = buildHarborDesk();
    const first = deskContentHash(desk);
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(deskContentHash(desk), first, 'hashing twice must not drift');
    assert.equal(deskContentHash(structuredClone(desk)), first, 'an equal document hashes identically');
    assert.equal(first, contentHash(desk));
  });

  test('a one-field change produces a different hash', () => {
    const desk = buildHarborDesk();
    const edited = structuredClone(desk);
    edited.threads[0].draftCards[0].decisionRationale = 'A different reason, one word longer.';
    assert.notEqual(deskContentHash(edited), deskContentHash(desk));

    const renamed = structuredClone(desk);
    renamed.projectName = 'Harbor Two';
    assert.notEqual(deskContentHash(renamed), deskContentHash(desk));
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Session purity                                                          */
/* ------------------------------------------------------------------------- */

describe('session verbs are pure functions', () => {
  test('the whole session chain returns new documents and never mutates its input', () => {
    let desk = createDeskDocument({ projectName: 'Harbor', styleType: 'Realistic' });
    const applied = [];

    /** Run one verb, proving it neither reused nor rewrote the document it was handed. */
    const step = (label, run) => {
      const snapshot = structuredClone(desk);
      const previous = desk;
      const next = run(previous);
      assert.notEqual(next, previous, `${label} must return a different object`);
      assert.deepEqual(previous, snapshot, `${label} must leave its input byte-identical`);
      const validation = validateDeskDocument(next);
      assert.equal(validation.ok, true, `${label}: ${JSON.stringify(validation.errors.slice(0, 3))}`);
      desk = next;
      applied.push(label);
      return next;
    };

    step('openThread', () => openThread(desk, {
      threadId: THREAD_ID,
      title: 'Harbor intent',
      topicType: 'Creative',
    }));
    step('postMessage(Human)', () => postMessage(desk, {
      threadId: THREAD_ID,
      authorType: 'Human',
      body: 'The harbor should read as one silhouette.',
    }));
    step('postMessage(Agent)', () => postMessage(desk, {
      threadId: THREAD_ID,
      authorType: 'Agent',
      participantRoleType: 'ProducerOrchestrator',
      body: 'I propose the silhouette as the pillar.',
    }));
    step('proposeDraftCard(DesignPillar)', () => proposeDraftCard(desk, {
      threadId: THREAD_ID,
      cardType: 'DesignPillar',
      statement: 'The harbor reads as one continuous silhouette.',
      sourceMessageIds: ['msg_0002'],
    }));
    step('proposeDraftCard(StyleBibleEntry)', () => proposeDraftCard(desk, {
      threadId: THREAD_ID,
      cardType: 'StyleBibleEntry',
      statement: 'No untextured surface above head height.',
      sourceMessageIds: ['msg_0001'],
    }));
    step('decideDraftCard(Commit)', () => decideDraftCard(desk, {
      threadId: THREAD_ID,
      cardId: 'card_0001',
      decisionType: 'Commit',
      decisionRationale: 'The silhouette is the design spine.',
    }));
    step('decideDraftCard(Hold)', () => decideDraftCard(desk, {
      threadId: THREAD_ID,
      cardId: 'card_0002',
      decisionType: 'Hold',
    }));
    step('decideDraftCard(Discard)', () => decideDraftCard(desk, {
      threadId: THREAD_ID,
      cardId: 'card_0002',
      decisionType: 'Discard',
      decisionRationale: 'The rule duplicates the pillar.',
    }));
    step('archiveThread', () => archiveThread(desk, { threadId: THREAD_ID }));

    assert.equal(applied.length, 9);
    const thread = desk.threads[0];
    assert.equal(thread.statusType, 'Archived');
    assert.equal(thread.messages.length, 2);
    assert.deepEqual(thread.messages.map((message) => message.messageId), ['msg_0001', 'msg_0002']);
    assert.deepEqual(thread.messages.map((message) => message.createdAtOrder), [1, 2]);
    assert.deepEqual(thread.draftCards.map((card) => card.cardId), ['card_0001', 'card_0002']);
    assert.equal(thread.draftCards[0].statusType, 'Committed');
    assert.equal(thread.draftCards[0].decisionRationale, 'The silhouette is the design spine.');
    assert.equal(thread.draftCards[1].statusType, 'Discarded');
  });

  test('a second thread continues the identifier sequence instead of reusing an ordinal', () => {
    let desk = createDeskDocument({ projectName: 'Harbor', styleType: 'Realistic' });
    desk = openThread(desk, { threadId: 'thread_a', title: 'First', topicType: 'Creative' });
    desk = postMessage(desk, { threadId: 'thread_a', authorType: 'Human', body: 'first' });
    desk = openThread(desk, { threadId: 'thread_b', title: 'Second', topicType: 'Art' });
    desk = postMessage(desk, { threadId: 'thread_b', authorType: 'Human', body: 'second' });
    const messageIds = desk.threads.flatMap((thread) => thread.messages.map((message) => message.messageId));
    assert.equal(new Set(messageIds).size, messageIds.length, 'message ids must stay globally unique');
    assert.deepEqual(messageIds, ['msg_0001', 'msg_0002']);
  });

  test('each session error carries its own code', () => {
    const desk = buildHarborDesk();

    assert.throws(
      () => postMessage(desk, { threadId: 'thread_missing', authorType: 'Human', body: 'x' }),
      (error) => error.code === 'UNKNOWN_THREAD',
    );
    assert.throws(
      () => decideDraftCard(desk, {
        threadId: THREAD_ID,
        cardId: 'card_9999',
        decisionType: 'Commit',
        decisionRationale: 'no such card',
      }),
      (error) => error.code === 'UNKNOWN_CARD',
    );
    assert.throws(
      () => decideDraftCard(desk, {
        threadId: THREAD_ID,
        cardId: 'card_0001',
        decisionType: 'Approve',
      }),
      (error) => error.code === 'INVALID_DECISION_TYPE',
    );
    assert.throws(
      () => decideDraftCard(desk, {
        threadId: THREAD_ID,
        cardId: 'card_0001',
        decisionType: 'Commit',
        decisionRationale: '   ',
      }),
      (error) => error.code === 'MISSING_DECISION_RATIONALE',
    );
    assert.throws(
      () => openThread(desk, { threadId: THREAD_ID, title: 'Duplicate', topicType: 'Creative' }),
      (error) => {
        assert.equal(error.code, 'DESK_INVARIANT_VIOLATED');
        assert.equal(error.details.errors.length > 0, true);
        assert.equal(error.details.errorCount >= 1, true);
        return true;
      },
    );

    // A refused call leaves the caller's document untouched, so a UI can retry with a new reason.
    assert.equal(desk.threads[0].draftCards[0].statusType, 'Committed');
    assert.equal(desk.threads.length, 1);
  });
});

/* ------------------------------------------------------------------------- */
/* 4. Intent contract derivation                                              */
/* ------------------------------------------------------------------------- */

describe('intent contract derivation', () => {
  test('six pillars pass and a seventh voids the whole contract', () => {
    const six = buildDeskWithCards(
      Array.from({ length: DESK_LIMITS.maxPillars }, (unused, index) => ({
        cardType: 'DesignPillar',
        statement: `Pillar ${index + 1} keeps the harbor readable from the approach.`,
      })),
    );
    const accepted = deriveIntentContract(six);
    assert.notEqual(accepted.contract, null);
    assert.equal(accepted.contract.experiencePillars.length, 6);
    assert.deepEqual(
      accepted.contract.experiencePillars.map((pillar) => pillar.pillarId),
      ['pillar_0001', 'pillar_0002', 'pillar_0003', 'pillar_0004', 'pillar_0005', 'pillar_0006'],
    );
    assert.equal(findRefusal(accepted.refusals, 'CONTRACT_PILLAR_LIMIT'), null);

    const seven = buildDeskWithCards(
      Array.from({ length: DESK_LIMITS.maxPillars + 1 }, (unused, index) => ({
        cardType: 'DesignPillar',
        statement: `Pillar ${index + 1} keeps the harbor readable from the approach.`,
      })),
    );
    const refused = deriveIntentContract(seven);
    assert.equal(refused.contract, null, 'an over-budget contract is withheld, never truncated');
    const refusal = findRefusal(refused.refusals, 'CONTRACT_PILLAR_LIMIT');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.pillarCount, 7);
    assert.equal(refusal.details.maxPillars, 6);
  });

  test('ten rules pass and an eleventh voids the whole contract', () => {
    const ten = buildDeskWithCards(
      Array.from({ length: DESK_LIMITS.maxRules }, (unused, index) => ({
        cardType: index % 2 === 0 ? 'StyleBibleEntry' : 'TechnicalConstraint',
        statement: `Rule ${index + 1} forbids one specific whitebox shortcut.`,
      })),
    );
    const accepted = deriveIntentContract(ten);
    assert.notEqual(accepted.contract, null);
    assert.equal(accepted.contract.antiWhiteboxRules.length, 10);
    assert.equal(accepted.contract.antiWhiteboxRules[0].ruleId, 'rule_0001');
    assert.equal(accepted.contract.experiencePillars.length, 0);

    const eleven = buildDeskWithCards(
      Array.from({ length: DESK_LIMITS.maxRules + 1 }, (unused, index) => ({
        cardType: 'StyleBibleEntry',
        statement: `Rule ${index + 1} forbids one specific whitebox shortcut.`,
      })),
    );
    const refused = deriveIntentContract(eleven);
    assert.equal(refused.contract, null);
    const refusal = findRefusal(refused.refusals, 'CONTRACT_RULE_LIMIT');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.ruleCount, 11);
    assert.equal(refusal.details.maxRules, 10);
  });

  test('a legal desk whose contract exceeds 6144 bytes is refused, not trimmed', () => {
    // Every statement is exactly 160 characters and every character is three UTF-8 bytes, so the
    // canonically serialised contract crosses the 6 KiB budget while the document stays legal.
    const longStatement = (index) => `${'锚点'.repeat(79)}${String(index).padStart(2, '0')}`;
    const cards = [
      ...Array.from({ length: DESK_LIMITS.maxPillars }, (unused, index) => ({
        cardType: 'DesignPillar',
        statement: longStatement(index),
      })),
      ...Array.from({ length: DESK_LIMITS.maxRules }, (unused, index) => ({
        cardType: 'StyleBibleEntry',
        statement: longStatement(index + 10),
      })),
    ];
    const desk = buildDeskWithCards(cards);
    assert.equal(validateDeskDocument(desk).ok, true, 'the oversized fixture must still be a legal desk');
    for (const card of desk.threads[0].draftCards) {
      assert.equal(Array.from(card.statement).length <= DESK_LIMITS.maxStatementChars, true);
    }

    const result = deriveIntentContract(desk);
    assert.equal(result.contract, null);
    const refusal = findRefusal(result.refusals, 'CONTRACT_TOO_LARGE');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.byteLength > DESK_LIMITS.contractMaxBytes, true);
    assert.equal(refusal.details.maxBytes, DESK_LIMITS.contractMaxBytes);
  });

  test('a desk with nothing committed refuses with CONTRACT_EMPTY', () => {
    const onlyDrafts = buildDeskWithCards([
      { cardType: 'DesignPillar', statement: 'A pillar nobody committed to.', decisionType: 'Hold' },
      { cardType: 'StyleBibleEntry', statement: 'A rule nobody committed to.', decisionType: 'Discard' },
    ]);
    const result = deriveIntentContract(onlyDrafts);
    assert.equal(result.contract, null);
    const refusal = findRefusal(result.refusals, 'CONTRACT_EMPTY');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.committedCardCount, 0);
    assert.equal(refusal.details.pillarCount, 0);
    assert.equal(refusal.details.ruleCount, 0);
  });

  test('a narrative card is reported and never enters the contract', () => {
    const loreStatement = 'The drowned bell of Saint Anselm rings before a storm.';
    const desk = buildDeskWithCards([
      { cardType: 'DesignPillar', statement: 'The harbor reads as one continuous silhouette.' },
      { cardType: 'LoreEntity', statement: loreStatement },
      { cardType: 'QuestOutline', statement: 'The player climbs the ridge to find the bell.' },
      { cardType: 'TechnicalConstraint', statement: 'The ridge stays under four thousand triangles.' },
    ]);
    const result = deriveIntentContract(desk);
    assert.notEqual(result.contract, null);
    assert.equal(result.contract.experiencePillars.length, 1);
    assert.equal(result.contract.antiWhiteboxRules.length, 1);
    const narrativeRefusals = result.refusals.filter((refusal) => refusal.code === 'NARRATIVE_OUT_OF_CONTRACT');
    assert.equal(narrativeRefusals.length, 2, 'both narrative card types must be reported');
    const serialised = canonicalStringify(result.contract);
    assert.equal(serialised.includes(loreStatement), false);
    assert.equal(serialised.includes('climbs the ridge'), false);
  });

  test('a repeated statement collapses onto its first occurrence', () => {
    const statement = 'The harbor reads as one continuous silhouette.';
    const desk = buildDeskWithCards([
      { cardType: 'DesignPillar', statement },
      { cardType: 'DesignPillar', statement },
    ]);
    const result = deriveIntentContract(desk);
    assert.notEqual(result.contract, null);
    assert.equal(result.contract.experiencePillars.length, 1);
    const refusal = findRefusal(result.refusals, 'DUPLICATE_CONTRACT_STATEMENT');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.firstOccurrence.entryId, 'pillar_0001');
    assert.equal(refusal.details.cardId, 'card_0002');
  });

  test('two derivations produce byte-identical canonical JSON', () => {
    const desk = buildHarborDesk();
    const first = deriveIntentContract(desk);
    const second = deriveIntentContract(structuredClone(desk));
    assert.notEqual(first.contract, null);
    assert.notEqual(second.contract, null);
    assert.equal(canonicalStringify(first.contract), canonicalStringify(second.contract));
    assert.equal(contentHash(first.contract), contentHash(second.contract));
  });
});

/* ------------------------------------------------------------------------- */
/* 5. Blockout guideline derivation                                           */
/* ------------------------------------------------------------------------- */

describe('blockout guideline derivation', () => {
  test('the emitted guideline passes its frozen schema and carries exactly the ten keys', () => {
    const desk = buildHarborDesk();
    const result = deriveBlockoutGuideline({ desk, contract: deriveIntentContract(desk).contract });
    assert.notEqual(result.guideline, null, JSON.stringify(result.refusals));
    const guideline = result.guideline;

    const check = validateBlockoutGuideline(guideline);
    assert.equal(check.ok, true, JSON.stringify(check.errors.slice(0, 5)));

    // The ten keys are asserted from the specification, not from the module's own constant.
    const expectedKeys = [
      'schemaType',
      'schemaVersion',
      'guidelineId',
      'styleType',
      'designSpineNotes',
      'worldBoundsMeters',
      'biomePlans',
      'assetLibraryAssetIds',
      'microAreaFanoutRange',
      'maxDepth',
    ];
    assert.equal(expectedKeys.length, 10);
    assert.deepEqual([...Object.keys(guideline)].sort(), [...expectedKeys].sort());
    assert.deepEqual([...BLOCKOUT_GUIDELINE_KEY_LIST].sort(), [...expectedKeys].sort());

    assert.equal(guideline.guidelineId, 'guideline_harbor');
    assert.equal(guideline.styleType, desk.styleType);
    assert.deepEqual(guideline.worldBoundsMeters, desk.worldBlueprint.worldBoundsMeters);
    assert.deepEqual(guideline.assetLibraryAssetIds, [], 'the desk names no asset');
    assert.deepEqual(guideline.microAreaFanoutRange, [2, 4]);
    assert.equal(guideline.maxDepth, 2);
    assert.equal(guideline.biomePlans.length, desk.worldBlueprint.biomeRegions.length);
    assert.equal(
      guideline.designSpineNotes.includes(
        'Pillar: The harbor reads as one continuous silhouette from the eastern approach.',
      ),
      true,
      'every contract pillar becomes one design spine note',
    );
  });

  test('every neighbour resolves inside the emitted biome plans', () => {
    const desk = buildHarborDesk();
    const { guideline } = deriveBlockoutGuideline({ desk, contract: deriveIntentContract(desk).contract });
    const regionIds = new Set(guideline.biomePlans.map((plan) => plan.regionId));
    assert.equal(regionIds.size, guideline.biomePlans.length);
    for (const plan of guideline.biomePlans) {
      assert.equal(plan.neighborRegionIds.includes(plan.regionId), false);
      for (const neighbourId of plan.neighborRegionIds) {
        assert.equal(regionIds.has(neighbourId), true, `${neighbourId} must be a declared plan`);
      }
    }
    const westForest = guideline.biomePlans.find((plan) => plan.regionId === 'biome_west_forest');
    assert.deepEqual(westForest.neighborRegionIds, ['biome_north_mountain']);
    assert.deepEqual(westForest.rough3cFlowIntent.landmarkVisibilityTargets, ['landmark_summit_beacon']);
    assert.equal(westForest.rough3cFlowIntent.traversalIntentType, 'AscendingPath');
  });

  test('a missing contract refuses with CONTRACT_REQUIRED', () => {
    const desk = buildHarborDesk();
    const result = deriveBlockoutGuideline({ desk, contract: null });
    assert.equal(result.guideline, null);
    assert.notEqual(findRefusal(result.refusals, 'CONTRACT_REQUIRED'), null);
  });

  test('a world without a biome region refuses with NO_BIOME_REGION', () => {
    const desk = buildHarborDesk();
    const contract = deriveIntentContract(desk).contract;
    const regionless = mutated(desk, (document) => {
      document.worldBlueprint.biomeRegions = [];
    });
    assert.equal(validateDeskDocument(regionless).ok, true);
    const result = deriveBlockoutGuideline({ desk: regionless, contract });
    assert.equal(result.guideline, null);
    assert.notEqual(findRefusal(result.refusals, 'NO_BIOME_REGION'), null);
  });

  test('a region name that cannot become an identifier refuses instead of inventing one', () => {
    const desk = buildHarborDesk();
    const contract = deriveIntentContract(desk).contract;
    const unnamed = mutated(desk, (document) => {
      document.worldBlueprint.biomeRegions[0].regionName = '***';
      // The other region cites the old name, so the citation is retargeted to keep exactly one
      // defect: the name that cannot become an identifier.
      document.worldBlueprint.biomeRegions[1].neighborRegionNames = [];
    });
    assert.equal(validateDeskDocument(unnamed).ok, true);
    const result = deriveBlockoutGuideline({ desk: unnamed, contract });
    assert.equal(result.guideline, null);
    assert.notEqual(findRefusal(result.refusals, 'REGION_NAME_NOT_IDENTIFIABLE'), null);
  });

  test('two region names that slug to one id refuse with REGION_ID_COLLISION', () => {
    const desk = buildHarborDesk();
    const contract = deriveIntentContract(desk).contract;
    const colliding = mutated(desk, (document) => {
      document.worldBlueprint.biomeRegions[1].regionName = 'West-Forest';
      document.worldBlueprint.biomeRegions[1].neighborRegionNames = [];
      document.worldBlueprint.biomeRegions[0].neighborRegionNames = [];
    });
    assert.equal(validateDeskDocument(colliding).ok, true, 'two spellings are two legal names');
    const result = deriveBlockoutGuideline({ desk: colliding, contract });
    assert.equal(result.guideline, null);
    const refusal = findRefusal(result.refusals, 'REGION_ID_COLLISION');
    assert.notEqual(refusal, null);
    assert.equal(refusal.details.regionId, 'biome_west_forest');
    assert.deepEqual(refusal.details.regionNames, ['West Forest', 'West-Forest']);
  });
});

/* ------------------------------------------------------------------------- */
/* 6. The real pipeline hand-off                                              */
/* ------------------------------------------------------------------------- */

describe('the desk hands its guideline to the real kernel', () => {
  let assets = null;

  before(async () => {
    // A real (small) asset library: a bundle is generated in process, converted by the ingest plugin
    // and decomposed into AssetIR by the real Op.0 executable. Nothing here is a hand-made array.
    const bundleParent = join(TEMP_PARENT, 'generated');
    mkdirSync(bundleParent, { recursive: true });
    generateMockBundle({ outDir: bundleParent });
    const bundleResult = await ingestUeBundle({ rootDirectory: join(bundleParent, 'ue_bundle') });
    assert.equal(bundleResult.assetSourcePackage.assetEntries.length >= 6, true);

    const runtime = createStudioRuntime();
    const ingest = await runtime.kernel.invoke(
      PGP_CORE_OPERATOR_IDS.decomposeAsset,
      bundleResult.assetSourcePackage,
      { params: {} },
    );
    assets = ingest.outputIR.assets;
    assert.equal(assets.length >= 6, true);
    for (const asset of assets) {
      assert.equal(typeof asset.assetId, 'string');
    }
  });

  test('desk -> registry -> guideline -> Stage 1 -> Stage 2 -> Stage 3B', async () => {
    const desk = buildHarborDesk();

    // The guideline comes out of the plugin hook, through the registry, exactly as Stage 1 expects it.
    const derived = await registry.runPreProductionDesk({
      desk,
      action: { actionType: 'DeriveOnly' },
    });
    assert.equal(derived.desk, desk, 'DeriveOnly must not replace the document');
    assert.notEqual(derived.contract, null, JSON.stringify(derived.refusals));
    assert.notEqual(derived.guideline, null, JSON.stringify(derived.refusals));
    assert.deepEqual(derived.refusals.map((refusal) => refusal.source), ['contract']);
    assert.equal(derived.refusals[0].code, 'NARRATIVE_OUT_OF_CONTRACT',
      'the committed lore card is reported and stays out of the contract');

    const runtime = createStudioRuntime();
    const blockout = await runtime.kernel.invoke(
      PGP_CORE_OPERATOR_IDS.stage1Blockout,
      derived.guideline,
      { params: {} },
    );
    const scene = blockout.outputIR;
    assert.equal(scene.stageType, 'BlockoutScene');
    assert.equal(scene.regions.length >= 1, true);
    const biomeRegions = scene.regions.filter((region) => region.biomeType !== null);
    assert.equal(biomeRegions.length >= 1, true, 'Stage 1 must partition the world into biomes');
    const biomeTypes = new Set(biomeRegions.map((region) => region.biomeType));
    assert.deepEqual([...biomeTypes].sort(), ['Forest', 'Mountain']);
    // maxDepth 2 means the biome partition plus its sub-zones, and never the micro-area ring.
    assert.equal(
      biomeRegions.some((region) => region.regionRoleType === 'SubZone'),
      true,
      'a maxDepth of 2 must emit sub-zones',
    );
    const regionIds = new Set(scene.regions.map((region) => region.regionId));
    for (const plan of derived.guideline.biomePlans) {
      assert.equal(regionIds.has(plan.regionId), true, `${plan.regionId} must appear in the scene`);
    }

    const sculpt = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage2Sculpt, scene, {
      parentLineageIds: [blockout.lineageRecord.lineId],
      params: {
        maxDepth: derived.guideline.maxDepth,
        microAreaFanoutRange: derived.guideline.microAreaFanoutRange,
      },
      context: { assets },
    });
    assert.equal(sculpt.outputIR.stageType, 'SculptedGeometryScene');
    const entityCount = sculpt.outputIR.regions.reduce(
      (total, region) => total + region.geometryEntities.length,
      0,
    );
    assert.equal(entityCount > 0, true, 'Stage 2 must place geometry entities from the library');

    const declared = await runtime.kernel.invoke(
      PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials,
      sculpt.outputIR,
      {
        parentLineageIds: [sculpt.lineageRecord.lineId],
        params: {},
        context: { assets },
      },
    );
    assert.equal(declared.outputIR.stageType, 'DeclaredMaterialScene');
    const declarationCount = declared.outputIR.regions.reduce(
      (total, region) => total + region.materialDeclarations.length,
      0,
    );
    assert.equal(declarationCount, entityCount, 'every geometry entity must declare its material');

    // The lineage chain is real: each stage names the previous one as its parent.
    assert.deepEqual(sculpt.lineageRecord.parentLineageIds, [blockout.lineageRecord.lineId]);
    assert.deepEqual(declared.lineageRecord.parentLineageIds, [sculpt.lineageRecord.lineId]);
  });
});

/* ------------------------------------------------------------------------- */
/* 7. Registry seam                                                           */
/* ------------------------------------------------------------------------- */

describe('registry seam', () => {
  function deskManifest() {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_DIRECTORY, 'plugin.json'), 'utf8'));
    return manifest;
  }

  test('the loaded build owns exactly one desk, and it is this plugin', () => {
    assert.equal(registry.preProductionDeskPluginId, 'preproduction-desk');
    const capabilities = registry.describeCapabilities();
    const deskPlugin = capabilities.plugins.find((plugin) => plugin.pluginId === 'preproduction-desk');
    assert.notEqual(deskPlugin, undefined);
    assert.equal(deskPlugin.pluginFamilyType, 'PreProductionDesk');
    assert.deepEqual(deskPlugin.hooks, ['runPreProductionDesk']);
    assert.deepEqual(deskPlugin.emittedSchemaTypes, [
      'maho.pgp.blockout_guideline/v1',
      'maho.pgp.intent_contract/v1',
    ]);
    assert.deepEqual(deskPlugin.ingestSourceTypes, []);
    assert.deepEqual(deskPlugin.publishTargetTypes, []);
    assert.equal(registry.get('preproduction-desk').manifest.displayName.length > 0, true);
  });

  test('a build with no desk installed refuses with NO_PREPRODUCTION_DESK', async () => {
    const empty = new PluginRegistry();
    empty.freeze();
    assert.equal(empty.preProductionDeskPluginId, null);
    await assert.rejects(
      () => empty.runPreProductionDesk({
        desk: buildHarborDesk(),
        action: { actionType: 'DeriveOnly' },
      }),
      (error) => error.code === 'NO_PREPRODUCTION_DESK',
    );
  });

  test('a second PreProductionDesk plugin is refused by family, not by name', () => {
    const manifest = deskManifest();
    const isolated = new PluginRegistry();
    isolated.register(createPreProductionDeskPlugin({ manifest }));
    assert.equal(isolated.preProductionDeskPluginId, 'preproduction-desk');

    const shadowManifest = {
      ...structuredClone(manifest),
      pluginId: 'preproduction-desk-shadow',
      displayName: 'A second desk that must never be registered',
    };
    assert.throws(
      () => isolated.register(createPreProductionDeskPlugin({ manifest: shadowManifest })),
      (error) => {
        assert.equal(error.code, 'DUPLICATE_PREPRODUCTION_DESK');
        assert.equal(error.details.owner, 'preproduction-desk');
        assert.equal(error.details.claimant, 'preproduction-desk-shadow');
        return true;
      },
    );
    assert.equal(isolated.preProductionDeskPluginId, 'preproduction-desk');
  });

  test('the hook refuses an action this build does not implement', async () => {
    await assert.rejects(
      () => registry.runPreProductionDesk({
        desk: buildHarborDesk(),
        action: { actionType: 'ApproveEverything' },
      }),
      (error) => error.code === 'UNKNOWN_DESK_ACTION',
    );
    assert.deepEqual([...DESK_ACTION_TYPES], [
      'OpenThread',
      'PostMessage',
      'ProposeDraftCard',
      'DecideDraftCard',
      'ArchiveThread',
      'SetWorldBlueprint',
      'DeriveOnly',
    ]);
    // A request that carries no document, or no request at all, is refused at the same seam.
    assert.throws(
      () => runPreProductionDesk(null),
      (error) => error.code === 'INVALID_DESK_REQUEST',
    );
    assert.throws(
      () => runPreProductionDesk({ desk: null, action: { actionType: 'DeriveOnly' } }),
      (error) => error.code === 'INVALID_DESK_DOCUMENT',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 8. The desk store                                                          */
/* ------------------------------------------------------------------------- */

describe('project-side desk store', () => {
  test('a desk round-trips through the project file as canonical JSON', async () => {
    const projectDirectory = join(TEMP_PARENT, 'store_roundtrip');
    assert.equal(readDeskDocument(projectDirectory), null, 'a project with no desk is a normal state');

    const desk = buildHarborDesk();
    const written = await writeDeskDocument(projectDirectory, desk);
    assert.equal(written.relativePath, DESK_RELATIVE_PATH);
    assert.equal(written.relativePath, '.maho-studio/desk/desk.json');
    assert.equal(existsSync(deskFilePath(projectDirectory)), true);

    const bytes = readFileSync(deskFilePath(projectDirectory), 'utf8');
    assert.equal(bytes.endsWith('\n'), true, 'the file must end with exactly one LF');
    assert.equal(bytes.includes('\r'), false);
    assert.equal(bytes, canonicalStringify(desk) + '\n');
    assert.equal(written.byteLength, Buffer.byteLength(bytes, 'utf8'));

    const read = readDeskDocument(projectDirectory);
    assert.deepEqual(read, desk);
    assert.equal(deskContentHash(read), deskContentHash(desk));
    assert.equal(basename(deskFilePath(projectDirectory)), 'desk.json');
  });

  test('the writer refuses a document its own reader would reject', async () => {
    const projectDirectory = join(TEMP_PARENT, 'store_refusal');
    const broken = mutated(buildHarborDesk(), (document) => {
      document.threads[0].topicType = 'Negotiation';
    });
    await assert.rejects(
      () => writeDeskDocument(projectDirectory, broken),
      (error) => error.code === 'INVALID_DESK_DOCUMENT',
    );
    assert.equal(existsSync(deskFilePath(projectDirectory)), false);
  });
});

/* ------------------------------------------------------------------------- */
/* 9. The CLI                                                                 */
/* ------------------------------------------------------------------------- */

describe('the desk CLI', () => {
  const CLI_PROJECT_RELATIVE = 'Saved/MahoDeskTest/_desk_cli';
  const CLI_PROJECT_DIRECTORY = join(TEMP_PARENT, '_desk_cli');
  const captureDirectories = [];
  let captureOrdinal = 0;

  /**
   * Run the CLI with file-descriptor stdio.
   *
   * A named pipe is not available to a confined sandbox, and a captured pipe would also hide the
   * difference between the two streams; temporary files keep both readable and separate.
   */
  function runCli(args) {
    captureOrdinal += 1;
    const captureDirectory = join(TEMP_PARENT, `cli-${captureOrdinal}`);
    mkdirSync(captureDirectory, { recursive: true });
    captureDirectories.push(captureDirectory);
    const stdoutPath = join(captureDirectory, 'stdout.txt');
    const stderrPath = join(captureDirectory, 'stderr.txt');
    const stdoutFd = openSync(stdoutPath, 'w');
    const stderrFd = openSync(stderrPath, 'w');
    let spawnResult;
    try {
      spawnResult = spawnSync(process.execPath, [CLI_PATH, ...args], {
        cwd: REPOSITORY_ROOT,
        stdio: ['ignore', stdoutFd, stderrFd],
        timeout: 180000,
      });
    } finally {
      closeSync(stdoutFd);
      closeSync(stderrFd);
    }
    return {
      status: spawnResult.status,
      stdout: readFileSync(stdoutPath, 'utf8'),
      stderr: readFileSync(stderrPath, 'utf8'),
    };
  }

  function jsonPayload(result, label) {
    assert.equal(result.status, 0, `${label} exited ${result.status}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  }

  function deskArguments(actionArgs) {
    return ['desk', `--project=${CLI_PROJECT_RELATIVE}`, ...actionArgs, '--json'];
  }

  test('a project desk is opened, decided and derived from the command line', () => {
    const opened = jsonPayload(
      runCli(deskArguments([
        '--action=OpenThread',
        '--thread=thread_probe',
        '--title=Probe',
        '--topic=Creative',
      ])),
      'desk OpenThread',
    );
    assert.equal(opened.deskId, 'desk_desk_cli');
    assert.equal(opened.threadCount, 1);
    assert.equal(opened.messageCount, 0);
    assert.equal(opened.cardCount, 0);
    assert.equal(opened.deskPath, DESK_RELATIVE_PATH);
    assert.equal(opened.ok, false, 'a fresh desk is not yet a pipeline input');
    assert.equal(
      opened.refusals.some((refusal) => refusal.code === 'CONTRACT_EMPTY' && refusal.source === 'contract'),
      true,
    );
    assert.equal(existsSync(deskFilePath(CLI_PROJECT_DIRECTORY)), true);

    const posted = jsonPayload(
      runCli(deskArguments([
        '--action=PostMessage',
        '--thread=thread_probe',
        '--body=The harbor reads as one silhouette.',
      ])),
      'desk PostMessage',
    );
    assert.equal(posted.messageCount, 1);

    const agentPosted = jsonPayload(
      runCli(deskArguments([
        '--action=PostMessage',
        '--thread=thread_probe',
        '--role=CreativeDirector',
        '--body=A named seat speaks as an agent.',
      ])),
      'desk PostMessage with a role',
    );
    assert.equal(agentPosted.messageCount, 2);
    const storedAfterAgent = readDeskDocument(CLI_PROJECT_DIRECTORY);
    assert.equal(storedAfterAgent.threads[0].messages[1].authorType, 'Agent');
    assert.equal(storedAfterAgent.threads[0].messages[1].participantRoleType, 'CreativeDirector');

    const proposed = jsonPayload(
      runCli(deskArguments([
        '--action=ProposeDraftCard',
        '--thread=thread_probe',
        '--card-type=DesignPillar',
        '--statement=The harbor reads as one continuous silhouette.',
      ])),
      'desk ProposeDraftCard',
    );
    assert.equal(proposed.cardCount, 1);
    assert.equal(proposed.committedCardCount, 0);

    const decided = jsonPayload(
      runCli(deskArguments([
        '--action=DecideDraftCard',
        '--thread=thread_probe',
        '--card=card_0001',
        '--decision=Commit',
        '--rationale=Every director agreed the silhouette is the spine.',
      ])),
      'desk DecideDraftCard',
    );
    assert.equal(decided.committedCardCount, 1);
    assert.equal(decided.contract.contractId, 'contract_desk_cli');
    assert.equal(decided.contract.experiencePillars.length, 1);
    assert.equal(decided.guideline, null, 'the CLI cannot author a world blueprint, so no guideline yet');
    assert.equal(
      decided.refusals.some((refusal) => refusal.code === 'NO_BIOME_REGION' && refusal.source === 'blockout'),
      true,
    );

    const before = readFileSync(deskFilePath(CLI_PROJECT_DIRECTORY), 'utf8');
    const derived = jsonPayload(
      runCli(deskArguments(['--action=DeriveOnly'])),
      'desk DeriveOnly',
    );
    const afterDerive = readFileSync(deskFilePath(CLI_PROJECT_DIRECTORY), 'utf8');
    assert.equal(afterDerive, before, 'DeriveOnly must not write the desk back');
    assert.equal(derived.contract.contractId, decided.contract.contractId);
    assert.equal(derived.threadCount, 1);
    assert.equal(derived.cardCount, 1);
  });

  test('usage errors exit 2 and keep the reason readable', () => {
    const unknownAction = runCli(deskArguments(['--action=ApproveEverything']));
    assert.equal(unknownAction.status, 2);
    assert.match(unknownAction.stderr, /unknown desk action "ApproveEverything"/);

    const missingAction = runCli(['desk', `--project=${CLI_PROJECT_RELATIVE}`, '--json']);
    assert.equal(missingAction.status, 2);
    assert.match(missingAction.stderr, /desk requires --action=<Type>/);

    const missingProject = runCli(['desk', '--action=DeriveOnly', '--json']);
    assert.equal(missingProject.status, 2);
    assert.match(missingProject.stderr, /desk requires --project=<dir>/);

    const missingArgument = runCli(deskArguments(['--action=OpenThread', '--thread=thread_probe']));
    assert.equal(missingArgument.status, 2);

    const badDecision = runCli(deskArguments([
      '--action=DecideDraftCard',
      '--thread=thread_probe',
      '--card=card_0001',
      '--decision=Approve',
    ]));
    assert.equal(badDecision.status, 2);
    assert.match(badDecision.stderr, /--decision must be one of Commit \/ Hold \/ Discard/);

    const noDeskToDerive = runCli([
      'desk',
      '--project=Saved/MahoDeskTest/_no_such_project',
      '--action=DeriveOnly',
      '--json',
    ]);
    assert.equal(noDeskToDerive.status, 2);
    assert.match(noDeskToDerive.stderr, /no desk at "\.maho-studio\/desk\/desk\.json"/);
  });

  test('a refused decision keeps the plugin error code and exits 1', () => {
    const refused = runCli(deskArguments([
      '--action=DecideDraftCard',
      '--thread=thread_probe',
      '--card=card_0001',
      '--decision=Commit',
    ]));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /MISSING_DECISION_RATIONALE/);
    assert.equal(readDeskDocument(CLI_PROJECT_DIRECTORY).threads[0].draftCards[0].statusType, 'Committed');
  });

  after(() => {
    for (const directory of captureDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('world blueprint authoring', () => {
  test('setWorldBlueprint replaces the blueprint and never mutates the input desk', () => {
    const desk = createDeskDocument({ projectName: 'BlueprintProbe', styleType: 'Realistic' });
    const snapshot = structuredClone(desk);
    const regions = [
      {
        regionName: 'West Forest',
        biomeType: 'Forest',
        centerXZ: [-320, 0],
        radiusMeters: 240,
        blendBufferMeters: 30,
        neighborRegionNames: ['North Ridge'],
        traversalIntentType: 'AscendingPath',
        entryDirections: ['South'],
        exitDirections: ['NorthEast'],
        landmarkNames: ['summit_beacon'],
        subZoneCount: 4,
      },
      {
        regionName: 'North Ridge',
        biomeType: 'Mountain',
        centerXZ: [0, -340],
        radiusMeters: 260,
        blendBufferMeters: 32,
        neighborRegionNames: ['West Forest'],
        traversalIntentType: 'VerticalAscent',
        entryDirections: ['SouthWest'],
        exitDirections: ['East'],
        landmarkNames: ['summit_beacon'],
        subZoneCount: 3,
      },
    ];
    const next = setWorldBlueprint(desk, {
      worldBoundsMeters: [900, 180, 900],
      designSpineNotes: ['Fog rolls in from the west every evening.'],
      biomeRegions: regions,
    });
    assert.notEqual(next, desk);
    assert.deepEqual(desk, snapshot, 'the input desk must be untouched');
    assert.deepEqual(next.worldBlueprint.biomeRegions, regions);
    assert.equal(validateDeskDocument(next).ok, true);
  });

  test('an omitted blueprint field keeps its current value', () => {
    const desk = createDeskDocument({ projectName: 'BlueprintPartial', styleType: 'Stylized' });
    const next = setWorldBlueprint(desk, { designSpineNotes: ['Only the notes change.'] });
    assert.deepEqual(next.worldBlueprint.designSpineNotes, ['Only the notes change.']);
    assert.deepEqual(next.worldBlueprint.worldBoundsMeters, desk.worldBlueprint.worldBoundsMeters);
  });

  test('an invalid blueprint is refused instead of being stored', () => {
    const desk = createDeskDocument({ projectName: 'BlueprintInvalid', styleType: 'Realistic' });
    assert.throws(
      () => setWorldBlueprint(desk, { worldBoundsMeters: [0, 0, 0] }),
      (error) => error.code === 'DESK_INVARIANT_VIOLATED',
    );
    assert.throws(
      () => setWorldBlueprint(desk, { biomeRegions: [{ regionName: 'x' }] }),
      (error) => error.code === 'DESK_INVARIANT_VIOLATED',
    );
  });

  test('the plugin accepts SetWorldBlueprint and derives a usable pair', async () => {
    const registry = await loadPluginsFromDirectory({ rootDirectory: join(REPOSITORY_ROOT, 'plugins') });
    const desk = createDeskDocument({ projectName: 'BlueprintViaPlugin', styleType: 'Realistic' });
    const result = await registry.runPreProductionDesk({
      desk,
      action: {
        actionType: 'SetWorldBlueprint',
        worldBoundsMeters: [800, 160, 800],
        designSpineNotes: ['A single ridge closes the horizon.'],
        biomeRegions: [
          {
            regionName: 'Ridge',
            biomeType: 'Mountain',
            centerXZ: [0, 0],
            radiusMeters: 200,
            blendBufferMeters: 24,
            neighborRegionNames: [],
            traversalIntentType: 'VerticalAscent',
            entryDirections: ['South'],
            exitDirections: ['North'],
            landmarkNames: ['ridge_marker'],
            subZoneCount: 2,
          },
        ],
      },
    });
    assert.equal(result.desk.worldBlueprint.biomeRegions.length, 1);
    assert.equal(result.contract, null, 'a desk with no committed card has no contract yet');
    assert.equal(result.guideline, null);
    assert.equal(
      result.refusals.some((refusal) => refusal.code === 'CONTRACT_EMPTY' && refusal.source === 'contract'),
      true,
    );
  });
});