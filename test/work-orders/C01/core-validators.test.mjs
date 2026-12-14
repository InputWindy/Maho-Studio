import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CanonicalizationError,
  canonicalize,
  canonicalDigest,
  sha256Bytes,
  sha256Utf8,
} from '../../../src/core/canonical.mjs';
import {
  checkContractSet,
  checkGraph,
  checkOutputs,
  checkPort,
  checkShape,
  checkTypeDef,
  computeComputeKey,
  computeDecisionSubject,
  computeGrantSubject,
  computePublishRequestDigest,
  computeRef,
  isSafeUInt,
  isValidDigest,
  isValidId,
  isValidSet,
  isValidUtcTime,
  isValidVersion,
  validate,
  verifyProtocolLock,
} from '../../../src/core/validators.mjs';
import { referenceFixture } from './frozen-fixture.mjs';
import { PROTOCOL_REFERENCE_COPIES } from '../../../sdk/index.mjs';
import { createCore } from '../../../src/core/index.mjs';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');
const readFile = (absolute) => readFileSync(absolute);
const clone = (value) => structuredClone(value);
const hex = (letter) => `sha256:${letter.repeat(64)}`;

const makeType = (id, shape, storageType = 'Inline') => {
  const definition = {
    id,
    version: '1.0.0',
    semantics: sha256Utf8(`semantics:${id}`),
    storageType,
  };
  if (storageType === 'Inline') definition.shape = shape;
  return definition;
};
const makeOperator = (id, effectType, inputs, outputs) => ({
  id,
  version: '1.0.0',
  semantics: sha256Utf8(`semantics:${id}`),
  inputs,
  outputs,
  effectType,
});
const port = (definition, optional = false) => ({ type: computeRef(definition), optional });
const inline = (definition, value) => ({ type: computeRef(definition), storageType: 'Inline', value });
const artifactRef = (content = hex('a'), dependencies = []) => ({ content, bytes: 12, dependencies });

const textType = makeType('test.text', { shapeType: 'Text' });
const integerType = makeType('test.integer', { shapeType: 'Integer' });
const numberType = makeType('test.number', { shapeType: 'Number' });
const enumType = makeType('test.enum', { shapeType: 'Enum', values: ['Alpha', 'Beta'] });
const listType = makeType('test.list', { shapeType: 'List', item: { shapeType: 'Text' } });
const recordType = makeType('test.record', {
  shapeType: 'Record',
  fields: { name: { shapeType: 'Text' }, count: { shapeType: 'Integer' } },
  optional: ['count'],
});
const artifactType = makeType('test.artifact', null, 'Artifact');

const produce = makeOperator('test.produce', 'Compute', {}, { text: port(textType) });
const optionalProduce = makeOperator('test.produce-optional', 'Compute', {}, { text: port(textType, true) });
const consume = makeOperator('test.consume', 'Compute', { text: port(textType) }, { done: port(textType) });
const observe = makeOperator('test.observe', 'Observe', {}, {});
const publish = makeOperator('test.publish', 'Publish', {}, {});
const produceInteger = makeOperator('test.produce-integer', 'Compute', {}, { value: port(integerType) });
const produceNumber = makeOperator('test.produce-number', 'Compute', {}, { value: port(numberType) });

const contracts = {
  types: [textType, integerType, numberType, enumType, listType, recordType, artifactType],
  operators: [produce, optionalProduce, consume, observe, publish, produceInteger, produceNumber],
};

const makeTask = (taskId, operator, inputs = {}, extra = {}) => ({
  taskId,
  need: { operator: computeRef(operator), features: [] },
  inputs,
  after: [],
  reads: [],
  requires: [],
  maxAttempts: 1,
  timeoutMs: 1000,
  ...extra,
});
const outputBinding = (taskId, name) => ({ sourceType: 'Output', taskId, port: name });
const valueBinding = (value) => ({ sourceType: 'Value', value });

const provider = {
  manifest: sha256Utf8('manifest'),
  packageDigest: sha256Utf8('package'),
  offerId: 'offer.one',
  environment: sha256Utf8('environment'),
};

test('JCS sorts keys by UTF-16 code units and normalises numbers', () => {
  assert.equal(canonicalize({ b: 1, a: -0 }), '{"a":0,"b":1}');
  assert.equal(canonicalize({ z: 3, a: 2, '\u00e9': 1 }), '{"a":2,"z":3,"\u00e9":1}');
  assert.equal(canonicalize([1e21, 1e-7, 1.5, 0]), '[1e+21,1e-7,1.5,0]');
  assert.equal(canonicalize(-0), '0');
  assert.equal(canonicalize(9007199254740991), '9007199254740991');
  assert.equal(canonicalize('\u0000\n"\u005c'), JSON.stringify('\u0000\n"\u005c'));
  assert.equal(canonicalize(null), 'null');
  assert.equal(canonicalize(true), 'true');
  assert.equal(canonicalize('A\u5c71\ud83c\udf19'), '"A\u5c71\ud83c\udf19"');
});

test('JCS rejects values outside the canonical JSON domain', () => {
  for (const bad of [NaN, Infinity, -Infinity, undefined, () => 1, Symbol('s'), 1n]) {
    assert.throws(() => canonicalize({ bad }), CanonicalizationError);
  }
  assert.throws(() => canonicalize({ bad: undefined }), /undefined/);
  assert.throws(() => canonicalize(new Date()), /plain object/);
  assert.throws(() => canonicalize(new Map()), /plain object/);
  assert.throws(() => canonicalize('\ud800'), /surrogate/);
  assert.throws(() => canonicalize('\udc00'), /surrogate/);
  assert.throws(() => canonicalize({ '\ud800': 1 }), /surrogate/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), /cyclic/);
  assert.throws(() => canonicalize({ get value() { return 1; } }), /accessor/);
});

test('digest helpers follow the published SHA-256 values', () => {
  assert.equal(sha256Utf8('abc'), 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Bytes(new TextEncoder().encode('abc')), sha256Utf8('abc'));
  assert.equal(canonicalDigest({ a: 1 }), 'sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862');
  assert.equal(canonicalDigest({ b: 1, a: 2 }), 'sha256:d3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772');
  assert.throws(() => sha256Utf8('\ud800'), /surrogate/);
});

test('identifier, version, digest, time and set predicates are strict', () => {
  assert.equal(isValidId('a'), true);
  assert.equal(isValidId('A0.b-c_1'), true);
  assert.equal(isValidId(''), false);
  assert.equal(isValidId('-a'), false);
  assert.equal(isValidId('a b'), false);
  assert.equal(isValidId('a/b'), false);
  assert.equal(isValidId('\u00e9'), false);

  assert.equal(isValidVersion('0.0.0'), true);
  assert.equal(isValidVersion('12.3.4'), true);
  assert.equal(isValidVersion('01.2.3'), false);
  assert.equal(isValidVersion('1.2'), false);

  assert.equal(isValidDigest(hex('a')), true);
  assert.equal(isValidDigest(hex('A')), false);
  assert.equal(isValidDigest('sha256:abc'), false);

  assert.equal(isValidUtcTime('2026-01-01T00:00:00.000Z'), true);
  assert.equal(isValidUtcTime('2026-02-30T00:00:00.000Z'), false);
  assert.equal(isValidUtcTime('2026-01-01T00:00:00Z'), false);
  assert.equal(isValidUtcTime('2026-01-01T00:00:00.000+00:00'), false);

  assert.equal(isSafeUInt(0), true);
  assert.equal(isSafeUInt(Number.MAX_SAFE_INTEGER), true);
  assert.equal(isSafeUInt(-1), false);
  assert.equal(isSafeUInt(1.5), false);
  assert.equal(isSafeUInt(Number.MAX_SAFE_INTEGER + 1), false);

  assert.equal(isValidSet([]), true);
  assert.equal(isValidSet(['B', 'a']), true);
  assert.equal(isValidSet(['a', 'B']), false);
  assert.equal(isValidSet(['a', 'a']), false);
  assert.equal(isValidSet(['\u00e9']), false);
  assert.equal(isValidSet([1]), false);
  assert.equal(isValidSet('a'), false);
});

test('closed shape and definition objects reject unknown fields', () => {
  assert.equal(checkShape({ shapeType: 'Text' }).statusType, 'Ok');
  assert.equal(checkShape({ shapeType: 'Text', extra: 1 }).statusType, 'Rejected');
  assert.equal(checkShape({ shapeType: 'Enum', values: ['A', 'A'] }).statusType, 'Rejected');
  assert.equal(checkShape({ shapeType: 'Enum', values: [] }).statusType, 'Rejected');
  assert.equal(checkShape({ shapeType: 'Record', fields: { a: { shapeType: 'Text' } }, optional: ['b'] }).statusType, 'Rejected');
  assert.equal(checkShape({ shapeType: 'Record', fields: { a: { shapeType: 'Text' }, b: { shapeType: 'Text' } }, optional: ['b', 'a'] }).statusType, 'Rejected');
  assert.equal(checkShape({ shapeType: 'Record', fields: { a: { shapeType: 'Text' }, b: { shapeType: 'Text' } }, optional: ['a', 'b'] }).statusType, 'Ok');

  assert.equal(checkTypeDef(textType).statusType, 'Ok');
  assert.equal(checkTypeDef({ ...textType, extra: 1 }).statusType, 'Rejected');
  assert.equal(checkTypeDef({ ...textType, storageType: 'Artifact' }).statusType, 'Rejected');
  assert.equal(checkPort(port(textType)).statusType, 'Ok');
  assert.equal(checkPort({ ...port(textType), extra: 1 }).statusType, 'Rejected');
});

test('contract sets reject conflicting duplicates and unknown type references', () => {
  assert.equal(checkContractSet(contracts).statusType, 'Ok');

  const duplicate = clone(contracts);
  duplicate.types.push(clone(textType));
  assert.equal(checkContractSet(duplicate).statusType, 'Ok');

  const conflicting = clone(contracts);
  const changed = clone(textType);
  changed.semantics = sha256Utf8('different semantics');
  conflicting.types.push(changed);
  const conflictingResult = checkContractSet(conflicting);
  assert.equal(conflictingResult.statusType, 'Rejected');
  assert.equal(conflictingResult.diagnostics[0].code, 'contracts.conflicting-definition');

  const missingType = clone(contracts);
  delete missingType.types;
  const missingResult = checkContractSet(missingType);
  assert.equal(missingResult.statusType, 'Rejected');

  const unknownPortType = clone(contracts);
  unknownPortType.operators[0].outputs.text.type.version = '2.0.0';
  const unknownResult = checkContractSet(unknownPortType);
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'contracts.unknown-type');

  const wrongDigest = clone(contracts);
  wrongDigest.operators[0].outputs.text.type.digest = hex('b');
  const digestResult = checkContractSet(wrongDigest);
  assert.equal(digestResult.statusType, 'Rejected');
  assert.equal(digestResult.diagnostics[0].code, 'contracts.type-digest');
});

test('validate accepts every inline shape and rejects substitutions', () => {
  assert.equal(validate(contracts, inline(textType, 'hello')).statusType, 'Ok');
  assert.equal(validate(contracts, inline(integerType, 8)).statusType, 'Ok');
  assert.equal(validate(contracts, inline(integerType, '8')).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(integerType, 1.5)).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(numberType, 1.5)).statusType, 'Ok');
  assert.equal(validate(contracts, inline(numberType, 8)).statusType, 'Ok');
  assert.equal(validate(contracts, inline(numberType, Number.NaN)).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(enumType, 'Alpha')).statusType, 'Ok');
  assert.equal(validate(contracts, inline(enumType, 'Gamma')).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(listType, ['a', 'b'])).statusType, 'Ok');
  assert.equal(validate(contracts, inline(listType, ['a', 2])).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(recordType, { name: 'x' })).statusType, 'Ok');
  assert.equal(validate(contracts, inline(recordType, { name: 'x', count: 2 })).statusType, 'Ok');
  assert.equal(validate(contracts, inline(recordType, { name: 'x', count: '2' })).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(recordType, {})).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(recordType, { name: 'x', extra: 1 })).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(textType, null)).statusType, 'Rejected');
  assert.equal(validate(contracts, inline(textType, '\ud800')).diagnostics[0].code, 'core.unicode');

  const sparse = inline(listType, []);
  sparse.value.length = 1;
  assert.equal(validate(contracts, sparse).diagnostics[0].code, 'value.array-hole');

  const accessorRecord = inline(recordType, {});
  Object.defineProperty(accessorRecord.value, 'name', {
    enumerable: true,
    configurable: true,
    get: () => 'x',
  });
  assert.equal(validate(contracts, accessorRecord).diagnostics[0].code, 'core.accessor');

  const accessorDefinition = { ...textType };
  Object.defineProperty(accessorDefinition, 'semantics', {
    enumerable: true,
    configurable: true,
    get: () => textType.semantics,
  });
  assert.equal(checkTypeDef(accessorDefinition).diagnostics[0].code, 'core.accessor');

  const symbolic = inline(textType, 'x');
  Object.defineProperty(symbolic, Symbol('hidden'), { value: 1, enumerable: true });
  assert.equal(validate(contracts, symbolic).diagnostics[0].code, 'core.symbol-field');
});

test('validate checks artifact dependencies, digests and storage branches', () => {
  const artifactValue = (artifact) => ({ type: computeRef(artifactType), storageType: 'Artifact', artifact });
  assert.equal(validate(contracts, artifactValue(artifactRef())).statusType, 'Ok');
  assert.equal(
    validate(contracts, artifactValue(artifactRef(hex('a'), [hex('b'), hex('c')]))).statusType,
    'Ok',
  );
  assert.equal(
    validate(contracts, artifactValue(artifactRef(hex('a'), [hex('c'), hex('b')]))).statusType,
    'Rejected',
  );
  assert.equal(validate(contracts, artifactValue({ ...artifactRef(), bytes: -1 })).statusType, 'Rejected');

  const storageMismatch = { type: computeRef(textType), storageType: 'Artifact', artifact: artifactRef() };
  const mismatchResult = validate(contracts, storageMismatch);
  assert.equal(mismatchResult.statusType, 'Rejected');
  assert.equal(mismatchResult.diagnostics[0].code, 'value.storage-mismatch');

  const wrongDigest = inline(textType, 'x');
  wrongDigest.type.digest = hex('f');
  const wrongDigestResult = validate(contracts, wrongDigest);
  assert.equal(wrongDigestResult.statusType, 'Rejected');
  assert.equal(wrongDigestResult.diagnostics[0].code, 'value.type-digest');

  const unknownType = inline(textType, 'x');
  unknownType.type.id = 'test.unknown';
  const unknownTypeResult = validate(contracts, unknownType);
  assert.equal(unknownTypeResult.statusType, 'Rejected');
  assert.equal(unknownTypeResult.diagnostics[0].code, 'value.unknown-type');
});

test('checkGraph accepts a legal data and control DAG', () => {
  const first = makeTask('produce', produce);
  const second = makeTask('consume', consume, { text: outputBinding('produce', 'text') }, { after: ['produce'] });
  const plan = { tasks: [first, second], budget: { compute: 2, storage: 0 } };
  const result = checkGraph(contracts, plan);
  assert.equal(result.statusType, 'Ok');
  assert.deepEqual(result.value, plan);
});

test('checkGraph rejects data and control cycles', () => {
  const left = makeTask('left', consume, { text: outputBinding('right', 'done') });
  const right = makeTask('right', consume, { text: outputBinding('left', 'done') });
  const dataCycle = checkGraph(contracts, { tasks: [left, right], budget: {} });
  assert.equal(dataCycle.statusType, 'Rejected');
  assert.equal(dataCycle.diagnostics[0].code, 'graph.cycle');

  const first = makeTask('first', produce, {}, { after: ['second'] });
  const second = makeTask('second', produce, {}, { after: ['first'] });
  const controlCycle = checkGraph(contracts, { tasks: [first, second], budget: {} });
  assert.equal(controlCycle.statusType, 'Rejected');
  assert.equal(controlCycle.diagnostics[0].code, 'graph.cycle');

  const self = makeTask('self', produce, {}, { after: ['self'] });
  const selfResult = checkGraph(contracts, { tasks: [self], budget: {} });
  assert.equal(selfResult.statusType, 'Rejected');
  assert.equal(selfResult.diagnostics[0].code, 'graph.self-edge');
});

test('checkGraph enforces output direction, optionality and exact port types', () => {
  const optionalSource = makeTask('source', optionalProduce);
  const sink = makeTask('sink', consume, { text: outputBinding('source', 'text') });
  const optionalResult = checkGraph(contracts, { tasks: [optionalSource, sink], budget: {} });
  assert.equal(optionalResult.statusType, 'Rejected');
  assert.equal(optionalResult.diagnostics[0].code, 'graph.optional-output');
  assert.equal(optionalResult.diagnostics[0].port, 'text');

  const source = makeTask('source', produce);
  const unknownPort = makeTask('sink', consume, { text: outputBinding('source', 'done') });
  const unknownResult = checkGraph(contracts, { tasks: [source, unknownPort], budget: {} });
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'graph.unknown-output');

  const numberSource = makeTask('number', produceNumber);
  const numberSink = makeTask('sink', consume, { text: outputBinding('number', 'value') });
  const typeResult = checkGraph(contracts, { tasks: [numberSource, numberSink], budget: {} });
  assert.equal(typeResult.statusType, 'Rejected');
  assert.equal(typeResult.diagnostics[0].code, 'graph.type-mismatch');

  const integerSource = makeTask('integer', produceInteger);
  const valueSink = makeTask('sink', consume, { text: valueBinding(inline(integerType, 8)) });
  const valueResult = checkGraph(contracts, { tasks: [integerSource, valueSink], budget: {} });
  assert.equal(valueResult.statusType, 'Rejected');
  assert.equal(valueResult.diagnostics[0].code, 'value.type-mismatch');
  assert.equal(valueResult.diagnostics[0].port, 'text');
});

test('checkGraph enforces effect-specific reads and targets', () => {
  const computeReads = makeTask('compute', produce, {}, { reads: ['resource.one'] });
  assert.equal(checkGraph(contracts, { tasks: [computeReads], budget: {} }).diagnostics[0].code, 'graph.compute-reads');

  const target = { resourceId: 'resource.one', expectedRevision: null };
  const computeTarget = makeTask('compute', produce, {}, { target });
  assert.equal(checkGraph(contracts, { tasks: [computeTarget], budget: {} }).diagnostics[0].code, 'graph.compute-target');

  const observeTarget = makeTask('observe', observe, {}, { target, reads: ['resource.one'] });
  assert.equal(checkGraph(contracts, { tasks: [observeTarget], budget: {} }).diagnostics[0].code, 'graph.observe-target');

  const publishMissing = makeTask('publish', publish, {}, { reads: ['resource.one'] });
  assert.equal(checkGraph(contracts, { tasks: [publishMissing], budget: {} }).diagnostics[0].code, 'graph.publish-target');

  const publishTask = makeTask('publish', publish, {}, { target, reads: ['resource.one'] });
  assert.equal(checkGraph(contracts, { tasks: [publishTask], budget: {} }).statusType, 'Ok');
});

test('checkGraph distinguishes unknown operators from known definitions', () => {
  const unknown = makeTask('unknown', produce);
  unknown.need.operator = { ...computeRef(produce), id: 'test.missing' };
  const unknownResult = checkGraph(contracts, { tasks: [unknown], budget: {} });
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'graph.unknown-operator');

  const stale = makeTask('stale', produce);
  stale.need.operator.digest = hex('e');
  const staleResult = checkGraph(contracts, { tasks: [stale], budget: {} });
  assert.equal(staleResult.statusType, 'Rejected');
  assert.equal(staleResult.diagnostics[0].code, 'graph.operator-digest');
});

test('checkGraph rejects duplicate ids, missing inputs, unknown inputs and edge references', () => {
  const duplicate = checkGraph(contracts, {
    tasks: [makeTask('same', produce), makeTask('same', produce)],
    budget: {},
  });
  assert.equal(duplicate.statusType, 'Rejected');
  assert.equal(duplicate.diagnostics[0].code, 'graph.duplicate-task');

  const missing = checkGraph(contracts, { tasks: [makeTask('consume', consume)], budget: {} });
  assert.equal(missing.statusType, 'Rejected');
  assert.equal(missing.diagnostics[0].code, 'graph.missing-input');

  const unknownInput = makeTask('produce', produce, { extra: valueBinding(inline(textType, 'x')) });
  const unknownResult = checkGraph(contracts, { tasks: [unknownInput], budget: {} });
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'graph.unknown-input');

  const unknownTask = makeTask('consumer', produce, {}, { after: ['missing'] });
  const unknownTaskResult = checkGraph(contracts, { tasks: [unknownTask], budget: {} });
  assert.equal(unknownTaskResult.statusType, 'Rejected');
  assert.equal(unknownTaskResult.diagnostics[0].code, 'graph.unknown-task');
});

test('checkGraph rejects non-positive attempts, timeouts and bad budgets', () => {
  const attempts = makeTask('task', produce, {}, { maxAttempts: 0 });
  assert.equal(checkGraph(contracts, { tasks: [attempts], budget: {} }).diagnostics[0].code, 'core.positive-uint');
  const timeout = makeTask('task', produce, {}, { timeoutMs: 0 });
  assert.equal(checkGraph(contracts, { tasks: [timeout], budget: {} }).diagnostics[0].code, 'core.positive-uint');
  const negative = checkGraph(contracts, { tasks: [makeTask('task', produce)], budget: { compute: -1 } });
  assert.equal(negative.diagnostics[0].code, 'core.uint');
  const fractional = checkGraph(contracts, { tasks: [makeTask('task', produce)], budget: { compute: 1.5 } });
  assert.equal(fractional.diagnostics[0].code, 'core.uint');
});

test('checkGraph rejects unknown task fields and unordered sets', () => {
  const extra = makeTask('task', produce);
  extra.extra = true;
  assert.equal(checkGraph(contracts, { tasks: [extra], budget: {} }).diagnostics[0].code, 'core.unknown-field');

  const features = makeTask('task', produce);
  features.need.features = ['b', 'a'];
  assert.equal(checkGraph(contracts, { tasks: [features], budget: {} }).diagnostics[0].code, 'core.set-order');

  const requires = makeTask('task', produce, {}, { requires: ['b', 'a'] });
  assert.equal(checkGraph(contracts, { tasks: [requires], budget: {} }).diagnostics[0].code, 'core.set-order');
});

test('checkOutputs requires every required port and an exact value type', () => {
  const good = { outputs: { text: inline(textType, 'hello') }, diagnostics: [] };
  assert.equal(checkOutputs(produce, good, contracts).statusType, 'Ok');

  const missing = { outputs: {}, diagnostics: [] };
  const missingResult = checkOutputs(produce, missing, contracts);
  assert.equal(missingResult.statusType, 'Rejected');
  assert.equal(missingResult.diagnostics[0].code, 'outputs.missing-port');
  assert.equal(missingResult.diagnostics[0].port, 'text');

  const unknown = { outputs: { text: inline(textType, 'hello'), extra: inline(textType, 'x') }, diagnostics: [] };
  const unknownResult = checkOutputs(produce, unknown, contracts);
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'outputs.unknown-port');

  const wrongType = { outputs: { text: inline(integerType, 8) }, diagnostics: [] };
  const wrongResult = checkOutputs(produce, wrongType, contracts);
  assert.equal(wrongResult.statusType, 'Rejected');
  assert.equal(wrongResult.diagnostics[0].code, 'value.type-mismatch');
  assert.equal(wrongResult.diagnostics[0].port, 'text');

  const optional = { outputs: {}, diagnostics: [] };
  assert.equal(checkOutputs(optionalProduce, optional, contracts).statusType, 'Ok');
});

test('checkOutputs rejects Error diagnostics and unknown or altered operators', () => {
  const good = { outputs: { text: inline(textType, 'hello') }, diagnostics: [] };
  const withError = clone(good);
  withError.diagnostics.push({ code: 'test.failed', severityType: 'Error', message: 'no', port: 'text' });
  const errorResult = checkOutputs(produce, withError, contracts);
  assert.equal(errorResult.statusType, 'Rejected');
  assert.equal(errorResult.diagnostics[0].code, 'outputs.error-diagnostic');
  assert.equal(errorResult.diagnostics[0].port, 'text');

  const withWarning = clone(good);
  withWarning.diagnostics.push({ code: 'test.note', severityType: 'Warning', message: 'note' });
  assert.equal(checkOutputs(produce, withWarning, contracts).statusType, 'Ok');

  const unknown = { ...clone(produce), id: 'test.unknown-operator' };
  const unknownResult = checkOutputs(unknown, good, contracts);
  assert.equal(unknownResult.statusType, 'Rejected');
  assert.equal(unknownResult.diagnostics[0].code, 'outputs.unknown-operator');

  const altered = clone(produce);
  altered.semantics = sha256Utf8('altered');
  const alteredResult = checkOutputs(altered, good, contracts);
  assert.equal(alteredResult.statusType, 'Rejected');
  assert.equal(alteredResult.diagnostics[0].code, 'outputs.operator-digest');

  const malformed = { outputs: good.outputs, diagnostics: [{ code: 'x', severityType: 'Error' }] };
  assert.equal(checkOutputs(produce, malformed, contracts).statusType, 'Rejected');
});

test('compute subjects are deterministic and bind every declared field', () => {
  const subject = {
    runId: 'run.one',
    task: 'task.one',
    provider,
    inputs: { text: inline(textType, 'hello') },
    policy: sha256Utf8('policy'),
    decisions: ['gate.one'],
  };
  const first = computeGrantSubject(subject);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  assert.equal(computeGrantSubject(clone(subject)), first);
  assert.notEqual(computeGrantSubject({ ...subject, runId: 'run.two' }), first);

  const decision = {
    runId: 'run.one',
    taskId: 'task.one',
    gateId: 'gate.one',
    policy: sha256Utf8('policy'),
    subjects: [inline(textType, 'hello')],
    evidence: [artifactRef()],
  };
  assert.match(computeDecisionSubject(decision), /^sha256:[0-9a-f]{64}$/);
  assert.equal(computeDecisionSubject(clone(decision)), computeDecisionSubject(decision));

  const computeKey = {
    operator: computeRef(produce),
    provider,
    inputs: { text: inline(textType, 'hello') },
  };
  assert.match(computeComputeKey(computeKey), /^sha256:[0-9a-f]{64}$/);
  assert.equal(computeComputeKey(clone(computeKey)), computeComputeKey(computeKey));

  const publishRequest = {
    operator: computeRef(publish),
    provider,
    inputs: {},
    target: { resourceId: 'resource.one', expectedRevision: null },
    reads: ['resource.one'],
  };
  assert.match(computePublishRequestDigest(publishRequest), /^sha256:[0-9a-f]{64}$/);
  assert.equal(computePublishRequestDigest(clone(publishRequest)), computePublishRequestDigest(publishRequest));
});

test('verifyProtocolLock is pure and requires an explicit reader', (t) => {
  const withoutReader = verifyProtocolLock(repositoryRoot);
  assert.equal(withoutReader.statusType, 'Rejected');
  assert.equal(withoutReader.diagnostics[0].code, 'protocol-lock.reader-required');

  assert.equal(verifyProtocolLock(repositoryRoot, { readFile }).statusType, 'Ok');
  const directory = referenceFixture(t);
  const strict = verifyProtocolLock(directory, { readFile });
  assert.equal(strict.statusType, 'Rejected');
  assert.equal(strict.diagnostics.length, 3);

  const mapped = verifyProtocolLock(directory, {
    readFile,
    pathMap: PROTOCOL_REFERENCE_COPIES,
  });
  assert.equal(mapped.statusType, 'Ok');
  assert.equal(mapped.value.files.length, 6);

  const badMap = verifyProtocolLock(repositoryRoot, {
    readFile,
    pathMap: { 'sdk/v1.d.ts': '../escape' },
  });
  assert.equal(badMap.statusType, 'Rejected');
  assert.equal(badMap.diagnostics[0].code, 'protocol-lock.path-map');
});

test('verifyProtocolLock rejects malformed lock structure before reading targets', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maho-c01-core-lock-'));
  try {
    mkdirSync(join(directory, 'sdk'), { recursive: true });
    writeFileSync(
      join(directory, 'sdk', 'protocol-lock.json'),
      JSON.stringify({ protocol: 'studio.operator/2.0', files: {} }),
    );
    const result = verifyProtocolLock(directory, { readFile });
    assert.equal(result.statusType, 'Rejected');
    assert.equal(result.diagnostics[0].code, 'protocol-lock.protocol');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the core modules stay free of ambient file or process access', () => {
  for (const file of ['canonical.mjs', 'constants.mjs', 'validators.mjs', 'index.mjs']) {
    const text = readFileSync(join(repositoryRoot, 'src', 'core', file), 'utf8');
    assert.doesNotMatch(text, /node:fs|node:child_process|process\.env|readFileSync/);
    assert.ok(existsSync(join(repositoryRoot, 'src', 'core', file)));
  }
});

test('createCore exposes the host Core interface without mutable state', () => {
  const core = createCore();
  assert.equal(Object.isFrozen(core), true);
  for (const name of ['validate', 'checkGraph', 'checkOutputs']) {
    assert.equal(typeof core[name], 'function');
  }
  assert.equal(core.validate(contracts, inline(textType, 'hello')).statusType, 'Ok');
  assert.equal(core.checkGraph(contracts, { tasks: [makeTask('produce', produce)], budget: {} }).statusType, 'Ok');
  assert.equal(
    core.checkOutputs(produce, { outputs: { text: inline(textType, 'hello') }, diagnostics: [] }, contracts).statusType,
    'Ok',
  );
});
