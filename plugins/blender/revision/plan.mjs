function requirePlan(condition, message) {
  if (!condition) throw Object.assign(new TypeError(message), { code: 'InvalidPlan' });
}

function fields(value, path, required, optional = []) {
  requirePlan(value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), `${path} must be an object`);
  for (const key of required) requirePlan(Object.hasOwn(value, key), `${path}.${key} is required`);
  for (const key of Reflect.ownKeys(value)) {
    requirePlan(required.includes(key) || optional.includes(key), `Unknown field ${path}.${String(key)}`);
  }
}

export function validateName(value, path) {
  requirePlan(typeof value === 'string' && value.trim() && value.isWellFormed() && !value.includes('\0'),
    `${path} must be a nonempty name without NUL`);
  return value;
}

function integer(value, path, min, max) {
  requirePlan(Number.isSafeInteger(value) && value >= min && value <= max, `${path} must be an integer in [${min}, ${max}]`);
}

function names(values, path) {
  requirePlan(Array.isArray(values), `${path} must be an array`);
  for (const [index, value] of values.entries()) validateName(value, `${path}[${index}]`);
}

export function validatePreview(preview) {
  fields(preview, 'preview', ['cameras', 'width', 'height', 'samples']);
  const { cameras, width, height, samples } = preview;
  names(cameras, 'preview.cameras');
  integer(cameras.length, 'preview.cameras.length', 1, 12);
  requirePlan(new Set(cameras).size === cameras.length, 'preview.cameras must be distinct');
  integer(width, 'preview.width', 64, 4096);
  integer(height, 'preview.height', 64, 4096);
  integer(samples, 'preview.samples', 1, 128);
}

function rgba(value) {
  return Array.isArray(value) && value.length === 4 && [...value].every(Number.isFinite);
}

function validateChange(change, index, targets) {
  const path = `changes[${index}]`;
  fields(change, path, ['groups', 'node', 'before', 'after'], ['input', 'stop']);
  const { groups, node, input, stop, before, after } = change;
  names(groups, `${path}.groups`);
  validateName(node, `${path}.node`);
  const socket = Object.hasOwn(change, 'input');
  requirePlan(socket !== Object.hasOwn(change, 'stop'), `${path} requires exactly one of input and stop`);
  if (socket) validateName(input, `${path}.input`);
  else integer(stop, `${path}.stop`, 0, Number.MAX_SAFE_INTEGER);

  // Names may contain separators. The final component is a string for a socket and a number for a stop.
  const target = JSON.stringify([groups, node, socket ? input : stop]);
  requirePlan(!targets.has(target), `${path} repeats an earlier target`);
  targets.add(target);
  if (socket && Number.isFinite(before) && Number.isFinite(after)) {
    requirePlan(before !== after, `${path} is unchanged`);
  } else {
    requirePlan(rgba(before) && rgba(after), `${path} needs matching finite values (RGBA for a stop)`);
    requirePlan(before.some((value, i) => value !== after[i]), `${path} is unchanged`);
  }
}

export function validateMaterialRevisionPlan(plan) {
  fields(plan, 'plan', ['sourceSha256', 'material', 'changes'], ['preview']);
  requirePlan(typeof plan.sourceSha256 === 'string' && /^sha256:[0-9a-f]{64}$/.test(plan.sourceSha256),
    'sourceSha256 must be sha256: followed by 64 lowercase hexadecimal digits');
  validateName(plan.material, 'material');
  requirePlan(Array.isArray(plan.changes), 'changes must be an array');
  integer(plan.changes.length, 'changes.length', 1, 64);
  const targets = new Set();
  for (const [index, change] of plan.changes.entries()) validateChange(change, index, targets);
  if (Object.hasOwn(plan, 'preview')) validatePreview(plan.preview);
  return plan;
}
