import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  PROTOCOL_LOCK_PATHS,
  PROTOCOL_REFERENCE_COPIES,
  canonicalDigest,
  checkContractSet,
  checkOutputs,
  computeRef,
  readProtocolLock,
  resolveProtocolLockPathMap,
  sha256Utf8,
  validate,
  verifyProtocolLock,
} from '../../../sdk/index.mjs';
import { copyFrozenTree, referenceFixture } from './frozen-fixture.mjs';
import { checkGraph } from '../../../src/core/validators.mjs';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');
const read = (file) => readFileSync(join(repositoryRoot, file), 'utf8');
const readBytes = (file) => readFileSync(join(repositoryRoot, file));
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const clone = (value) => structuredClone(value);

const document = read('sdk/PROTOCOL.md');
const messages = Array.from(document.matchAll(/^```json\n([\s\S]*?)^```$/gm), (match) => JSON.parse(match[1]));
const [hello, contracts, task, outcome] = messages;
const [inputType, outputType] = contracts.types;
const [operator] = contracts.operators;
const inputValue = task.inputs.source.value;
const outputSize = outcome.outputs.size;

const SEMANTICS_DIGESTS = [
  'sha256:2fc77505aa084b9696b76716411f6fc3df408cab5e5123068b2e2a3cd2d1435a',
  'sha256:27fc66e78ddbb592b20e74af225713dbefe8d940b4184966bcf7646f86159fc8',
  'sha256:002026bba79e8196fdf9a072f4007f899fe249989e01d733cd3ece31a5aeb391',
];
const INPUT_VALUE_DIGEST = 'sha256:6c79cd3a2119cb53828cd0e699d0e254d7f86db5e5effc8668fddaedc6fcfe81';

function buildFixture(run) {
  const directory = mkdtempSync(join(tmpdir(), 'maho-c01-lock-'));
  try {
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the frozen lock pins six files and every restored byte matches its digest', () => {
  const lock = readProtocolLock(repositoryRoot);
  assert.equal(lock.protocol, 'studio.operator/1.0');
  assert.deepEqual(Object.keys(lock.files).sort(), [...PROTOCOL_LOCK_PATHS].sort());
  for (const path of PROTOCOL_LOCK_PATHS) {
    const original = join(repositoryRoot, ...path.split('/'));
    assert.ok(existsSync(original), path);
    assert.equal(digestOf(readFileSync(original)), lock.files[path], path);
  }
  assert.equal(
    digestOf(readBytes('sdk/protocol-lock.json')),
    'sha256:d6fd32090f3949e4325ec238d8f2f31b3bec019dfdc00d741cc166261a8ada20',
    'the lock file itself must stay byte-identical to the restored 0333add copy',
  );
});

test('the integrated repository verifies all six original paths without reference copies', () => {
  const strict = verifyProtocolLock(repositoryRoot);
  assert.equal(strict.statusType, 'Ok');
  assert.equal(strict.value.files.length, 6);
  for (const { path, resolved } of strict.value.files) assert.equal(resolved, path);
  assert.deepEqual(resolveProtocolLockPathMap(repositoryRoot), { pathMap: {}, missing: [] });
  for (const file of PROTOCOL_LOCK_PATHS.filter((path) => path.endsWith('.md'))) {
    for (const [, target] of read(file).matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (/^https?:\/\//.test(target)) continue;
      assert.ok(existsSync(join(repositoryRoot, dirname(file), target)), file + ' links to missing ' + target);
    }
  }
  for (const copy of Object.values(PROTOCOL_REFERENCE_COPIES)) {
    assert.equal(existsSync(join(repositoryRoot, copy)), false, copy);
  }
});

test('lock verification distinguishes missing frozen paths from mapped reference copies', (t) => {
  const directory = referenceFixture(t);
  assert.deepEqual(resolveProtocolLockPathMap(directory), { pathMap: PROTOCOL_REFERENCE_COPIES, missing: [] });
  const strict = verifyProtocolLock(directory);
  assert.equal(strict.statusType, 'Rejected');
  assert.equal(strict.diagnostics.length, 3);
  assert.deepEqual(strict.diagnostics.map((entry) => entry.code), [
    'protocol-lock.missing',
    'protocol-lock.missing',
    'protocol-lock.missing',
  ]);
  for (const diagnostic of strict.diagnostics) assert.match(diagnostic.message, /docs\/|src\/runtime/);

  const mapped = verifyProtocolLock(directory, { pathMap: PROTOCOL_REFERENCE_COPIES });
  assert.equal(mapped.statusType, 'Ok');
  assert.equal(mapped.value.files.length, 6);
  for (const file of mapped.value.files) {
    assert.equal(file.digest, readProtocolLock(repositoryRoot).files[file.path]);
  }
  assert.deepEqual(
    mapped.value.files.filter((file) => file.path !== file.resolved).map((file) => file.path).sort(),
    ['docs/CORE_PROTOCOL.md', 'docs/RUN_SEMANTICS.md', 'src/runtime/host-v1.d.ts'].sort(),
  );
});

test('the published UTF-8 example reproduces every pinned digest', () => {
  assert.equal(messages.length, 4);
  assert.equal(hello.method, 'hello');
  assert.deepEqual(hello.params.protocols, ['studio.operator/1.0']);
  assert.deepEqual(operator.effectType, 'Compute');

  const semantics = Array.from(document.matchAll(/^- `([^`]+)`$/gm), (match) => sha256Utf8(match[1]));
  assert.deepEqual(semantics, SEMANTICS_DIGESTS);
  assert.deepEqual(
    [...contracts.types, ...contracts.operators].map((definition) => definition.semantics),
    SEMANTICS_DIGESTS,
  );

  assert.equal(computeRef(inputType).digest, 'sha256:7bd4b3663044b68cfa99b710eda666b1ca0de4bcd88595ad26faf4a127473f27');
  assert.equal(computeRef(outputType).digest, 'sha256:a1e439695d702be31bc992cd875cc7128428e362e089669e8d8e52d34d881d18');
  assert.equal(computeRef(operator).digest, 'sha256:ce1ec427116a32dc5d72ceb0c0f21a4b67a821f50f4ea0a84a360034fe2ac12c');
  assert.deepEqual(operator.inputs.source.type, computeRef(inputType));
  assert.deepEqual(operator.outputs.size.type, computeRef(outputType));
  assert.deepEqual(task.need.operator, computeRef(operator));
  assert.deepEqual(inputValue.type, computeRef(inputType));
  assert.deepEqual(outputSize.type, computeRef(outputType));

  assert.equal(canonicalDigest(inputValue), INPUT_VALUE_DIGEST);
  assert.equal(Buffer.byteLength('A山🌙', 'utf8'), 8);
  assert.equal(outputSize.value, 8);
  assert.match(document, new RegExp(INPUT_VALUE_DIGEST));
});

test('the published contract, plan and outcome pass every public validator', () => {
  assert.equal(checkContractSet(contracts).statusType, 'Ok');
  assert.equal(validate(contracts, inputValue).statusType, 'Ok');
  const plan = { tasks: [task], budget: {} };
  const graph = checkGraph(contracts, plan);
  assert.equal(graph.statusType, 'Ok');
  assert.deepEqual(graph.value, plan);
  const output = { outputs: outcome.outputs, diagnostics: outcome.diagnostics };
  const checked = checkOutputs(operator, output, contracts);
  assert.equal(checked.statusType, 'Ok');
  assert.deepEqual(checked.value, output);
});

test('a changed definition version is rejected instead of being matched loosely', () => {
  const changedType = clone(contracts);
  changedType.types[0].version = '1.0.1';
  assert.notEqual(computeRef(changedType.types[0]).digest, computeRef(inputType).digest);
  const typeResult = checkContractSet(changedType);
  assert.equal(typeResult.statusType, 'Rejected');
  assert.equal(typeResult.diagnostics[0].code, 'contracts.unknown-type');

  const changedTask = clone(task);
  changedTask.need.operator.version = '9.9.9';
  const graphResult = checkGraph(contracts, { tasks: [changedTask], budget: {} });
  assert.equal(graphResult.statusType, 'Rejected');
  assert.equal(graphResult.diagnostics[0].code, 'graph.unknown-operator');
});

test('a plan without a required input is rejected and names the port', () => {
  const broken = clone(task);
  delete broken.inputs.source;
  const result = checkGraph(contracts, { tasks: [broken], budget: {} });
  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.diagnostics[0].code, 'graph.missing-input');
  assert.equal(result.diagnostics[0].port, 'source');
});

test('a string output for an Integer port is rejected without conversion', () => {
  const broken = clone({ outputs: outcome.outputs, diagnostics: outcome.diagnostics });
  broken.outputs.size.value = '8';
  const result = checkOutputs(operator, broken, contracts);
  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.diagnostics[0].code, 'value.integer');
  assert.equal(result.diagnostics[0].port, 'size');
  assert.doesNotMatch(result.diagnostics[0].message, /auto|convert/i);
});

test('a changed input value produces a different digest and a wrong shape is rejected', () => {
  const changed = clone(inputValue);
  changed.value += '!';
  assert.notEqual(canonicalDigest(changed), INPUT_VALUE_DIGEST);
  assert.equal(validate(contracts, changed).statusType, 'Ok');

  const wrong = clone(inputValue);
  wrong.value = 8;
  const result = validate(contracts, wrong);
  assert.equal(result.statusType, 'Rejected');
  assert.equal(result.diagnostics[0].code, 'core.string');
});

test('a corrupted lock digest is reported against the pinned path', () => {
  buildFixture((directory) => {
    copyFrozenTree(directory);
    const lock = readProtocolLock(directory);
    lock.files['sdk/v1.d.ts'] = `sha256:${'0'.repeat(64)}`;
    writeFileSync(join(directory, 'sdk', 'protocol-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
    const result = verifyProtocolLock(directory);
    assert.equal(result.statusType, 'Rejected');
    assert.ok(result.diagnostics.some((entry) => entry.code === 'protocol-lock.digest'));
    assert.ok(result.diagnostics.some((entry) => entry.message.includes('sdk/v1.d.ts')));
  });
});

test('a missing reference copy is reported explicitly instead of being skipped', (t) => {
  const directory = referenceFixture(t);
  rmSync(join(directory, PROTOCOL_REFERENCE_COPIES['docs/CORE_PROTOCOL.md']));
  const result = verifyProtocolLock(directory, { pathMap: PROTOCOL_REFERENCE_COPIES });
  assert.equal(result.statusType, 'Rejected');
  const codes = result.diagnostics.map((entry) => entry.code);
  assert.ok(codes.includes('protocol-lock.missing'));
  assert.ok(result.diagnostics.some((entry) => entry.message.includes('docs/CORE_PROTOCOL.md')));
});
