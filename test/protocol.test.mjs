import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../scripts/sources.mjs';

const read = file => readFileSync(join(root, file), 'utf8');
const digest = text => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
const core = 'src/core/protocol-v1.d.ts';
const host = 'src/runtime/host-v1.d.ts';
const sdk = 'sdk/v1.d.ts';
const guide = 'sdk/PROTOCOL.md';
const protocol = 'studio.operator/1.0';

test('the protocol lock covers all v1 declarations and specifications', () => {
  const lock = JSON.parse(read('sdk/protocol-lock.json'));
  assert.equal(lock.protocol, protocol);
  const required = [core, host, sdk, guide, 'docs/CORE_PROTOCOL.md', 'docs/RUN_SEMANTICS.md'];
  assert.deepEqual(Object.keys(lock.files).sort(), required.sort());
  for (const file of required) assert.equal(digest(read(file)), lock.files[file], file);
});

test('declarations parse without executable statements and keep host controls private', () => {
  for (const file of [core, host, sdk]) {
    const stripped = stripTypeScriptTypes(read(file));
    assert.doesNotMatch(stripped.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ''), /[^\s;]/, file);
  }
  const names = file => new Set(Array.from(read(file).matchAll(
    /^export\s+(?:interface|type)\s+(\w+)/gm), match => match[1]));
  const api = names(core);
  const control = names(host);
  assert.ok(api.has('Executor'));
  for (const name of ['Core', 'Registry', 'Runtime', 'Coordination', 'Evidence']) {
    assert.ok(control.has(name), name);
  }
  assert.deepEqual([...api.intersection(control)], []);
  assert.doesNotMatch(read(core), /\bimport\b|\bfrom\s*['"]/);
  const entry = read(sdk).replace(/\/\/[^\n]*/g, '').trim();
  assert.match(entry, /^export\s+type\s+\*\s+from\s+['"]\.\.\/src\/core\/protocol-v1\.d\.ts['"];?$/);
  const imported = read(host).match(/import\s+type\s*\{([^}]+)\}\s*from\s*['"]\.\.\/core\/protocol-v1\.d\.ts['"]/);
  assert.ok(imported);
  for (const name of imported[1].split(/[\s,]+/).filter(Boolean)) assert.ok(api.has(name), name);
});

// For these published vectors only, a sorted JSON.stringify property list suffices.
// Reject other key and number domains instead of providing a partial JCS implementation.
function vectorDigest(value) {
  const keys = new Set();
  JSON.stringify(value, (key, item) => {
    if (typeof item === 'number') assert.ok(Number.isSafeInteger(item));
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const field of Object.keys(item)) {
        assert.match(field, /^[A-Za-z][A-Za-z0-9_.-]*$/);
        keys.add(field);
      }
    }
    return item;
  });
  return digest(JSON.stringify(value, [...keys].sort()));
}

function checkVector(doc, [hello, contracts, task, result]) {
  assert.equal(hello.method, 'hello');
  assert.deepEqual(hello.params.protocols, [protocol]);
  const semantics = Array.from(doc.matchAll(/^- `([^`]+)`$/gm), match => digest(match[1]));
  const [input, output] = contracts.types;
  const [op] = contracts.operators;
  assert.deepEqual([...contracts.types, ...contracts.operators].map(def => def.semantics), semantics);
  const ref = def => ({ id: def.id, version: def.version, digest: vectorDigest(def) });
  assert.deepEqual(task.need.operator, ref(op));
  const [source] = Object.keys(op.inputs);
  const [target] = Object.keys(op.outputs);
  const value = task.inputs[source].value;
  const size = result.outputs[target];
  assert.deepEqual(op.inputs[source].type, ref(input));
  assert.deepEqual(value.type, ref(input));
  assert.deepEqual(op.outputs[target].type, ref(output));
  assert.deepEqual(size.type, ref(output));
  assert.ok(doc.includes(vectorDigest(value)), 'input digest');
  assert.equal(result.statusType, 'Produced');
  assert.equal(size.value, Buffer.byteLength(value.value, 'utf8'), 'output byte count');
}

test('the published UTF-8 example binds types, operator, value and output', () => {
  const doc = read(guide);
  const messages = Array.from(doc.matchAll(/^\x60{3}json\n([\s\S]*?)^\x60{3}$/gm),
    match => JSON.parse(match[1]));
  assert.equal(messages.length, 4);
  checkVector(doc, messages);
  const wrongType = structuredClone(messages);
  const size = Object.values(wrongType[3].outputs)[0];
  size.value = String(size.value);
  assert.throws(() => checkVector(doc, wrongType), /output byte count/);
  Object.values(messages[2].inputs)[0].value.value += '!';
  assert.throws(() => checkVector(doc, messages), /input digest/);
});
