// Finite scene spaces. The host retains recipes, materialization and evidence.
function check(ok, message) {
  if (!ok) throw new TypeError(message);
}
function record(value, label) {
  check(value && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && typeof value === 'object', 'expected record: ' + label);
}
function list(values, label, empty = false) {
  check(Array.isArray(values) && (empty || values.length > 0), 'expected list: ' + label);
  for (let i = 0; i < values.length; i++) check(Object.hasOwn(values, i), 'missing item: ' + label);
}
function text(value) {
  check(typeof value === 'string' && value.trim().length > 0, 'expected non-empty name or value');
}
function scalar(value) {
  if (!Number.isSafeInteger(value)) text(value);
}
function unique(values, validate, label, empty = false) {
  list(values, label, empty);
  values.forEach(validate);
  check(new Set(values).size === values.length, 'duplicate ' + label);
}
function conditions(filter, domains) {
  record(filter, 'conditions');
  for (const [name, allowed] of Object.entries(filter)) {
    check(domains.has(name), 'unknown axis: ' + name);
    unique(allowed, scalar, name);
    check(allowed.every(v => domains.get(name).has(v)), 'unknown value: ' + name);
  }
  return Object.entries(filter);
}
function matches(axes, entries) {
  return entries.every(([name, allowed]) => Object.hasOwn(axes, name) && allowed.includes(axes[name]));
}

export function expandAxes(space) {
  list(space, 'space');
  const domains = new Map();
  let rows = [{}];
  for (const axis of space) {
    record(axis, 'axis');
    check(Object.keys(axis).every(k => ['name', 'values', 'when'].includes(k)), 'unknown axis field');
    const { name, values, when = {} } = axis;
    text(name);
    check(!domains.has(name), 'duplicate axis: ' + name);
    unique(values, scalar, name);
    const active = conditions(when, domains);
    domains.set(name, new Set(values));
    rows = rows.flatMap(row => matches(row, active) ? values.map(v => ({ ...row, [name]: v })) : [row]);
  }
  return rows;
}

function signature(axes) {
  record(axes, 'axes');
  const names = Object.keys(axes).sort();
  check(names.length > 0, 'empty axes');
  return JSON.stringify(names.map(name => {
    text(name);
    scalar(axes[name]);
    return [name, axes[name]];
  }));
}

function overlap([x, y, r], [u, v, s]) {
  const distance = Math.hypot(x - u, y - v);
  if (Number.isFinite(r + s)) return distance < r + s;
  // Keep the comparison meaningful even when the unscaled radii overflow.
  return Math.hypot(x / 4 - u / 4, y / 4 - v / 4) < r / 4 + s / 4;
}

export function inspectScene(candidate) {
  record(candidate, 'candidate');
  signature(candidate.axes);
  check(Object.hasOwn(candidate, 'payload') && candidate.payload !== undefined, 'missing payload');
  const { parts } = candidate;
  list(parts, 'parts');
  const nodes = new Map();
  for (const part of parts) {
    record(part, 'part');
    const { id, family, needs, zone } = part;
    text(id);
    text(family);
    check(!nodes.has(id), 'duplicate part: ' + id);
    unique(needs, text, 'dependency', true);
    if (zone !== null) {
      list(zone, 'zone');
      check(zone.length === 3 && zone.every(Number.isFinite) && zone[2] > 0, 'invalid zone: ' + id);
    }
    nodes.set(id, { zone, remaining: needs.length, children: [] });
  }
  for (const { id, needs } of parts) {
    for (const parent of needs) {
      check(nodes.has(parent), 'missing dependency: ' + parent);
      nodes.get(parent).children.push(id);
    }
  }
  let ready = [...nodes.keys()].filter(id => nodes.get(id).remaining === 0);
  const order = [];
  while (ready.length) {
    const next = [];
    for (const id of ready.sort()) {
      order.push(id);
      for (const child of nodes.get(id).children) {
        if (--nodes.get(child).remaining === 0) next.push(child);
      }
    }
    ready = next;
  }
  check(order.length === parts.length, 'dependency cycle');
  const conflicts = [];
  const occupied = order.filter(id => nodes.get(id).zone !== null);
  for (const [i, id] of occupied.entries()) {
    for (let j = i + 1; j < occupied.length; j++) {
      const other = occupied[j];
      if (overlap(nodes.get(id).zone, nodes.get(other).zone)) conflicts.push([id, other]);
    }
  }
  return { order, conflicts };
}

function distance(a, b, names) {
  let count = 0;
  for (const name of names) {
    if (Object.hasOwn(a, name) !== Object.hasOwn(b, name) || a[name] !== b[name]) count++;
  }
  return count;
}

function prefer(a, b) {
  return b.primary - a.primary || b.full - a.full || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

// Breadth-first augmenting path. A free shape is preferred to reassigning an earlier row.
function assign(row) {
  const queue = [row];
  const previous = new Map([[row, null]]);
  for (const current of queue) {
    for (const shape of current.options.sort(prefer)) {
      if (!shape.owner) {
        let free = shape;
        for (let step = current; step; step = previous.get(step)) {
          free.owner = step;
          [free, step.choice] = [step.choice, free];
        }
        return shape;
      }
      if (!previous.has(shape.owner)) {
        previous.set(shape.owner, current);
        queue.push(shape.owner);
      }
    }
  }
  throw new RangeError('no distinct scene assignment for request ' + row.index);
}

export function selectScenes({ candidates, requests, history = [], focus = [] }) {
  list(candidates, 'candidates');
  list(requests, 'requests');
  list(history, 'history', true);
  unique(focus, text, 'focus', true);
  const seen = new Set(history.map(signature));
  const domains = new Map();
  const shapes = [];
  for (const candidate of candidates) {
    const { conflicts } = inspectScene(candidate);
    const { axes } = candidate;
    for (const [name, v] of Object.entries(axes)) {
      if (!domains.has(name)) domains.set(name, new Set());
      domains.get(name).add(v);
    }
    const key = signature(axes);
    if (conflicts.length || seen.has(key)) continue;
    seen.add(key);
    shapes.push({ candidate, axes, key, primary: Infinity, full: Infinity });
  }
  for (const name of focus) check(domains.has(name), 'unknown focus: ' + name);
  const rows = requests.map((request, index) => {
    const filter = conditions(request, domains);
    return { index, options: shapes.filter(shape => matches(shape.axes, filter)) };
  });

  const all = [...domains.keys()];
  function include(reference) {
    for (const shape of shapes) {
      shape.primary = Math.min(shape.primary, distance(shape.axes, reference, focus));
      shape.full = Math.min(shape.full, distance(shape.axes, reference, all));
    }
  }
  history.forEach(include);
  for (const row of rows.toSorted((a, b) => a.options.length - b.options.length)) {
    // An augmenting path adds precisely its formerly free end to the occupied set.
    include(assign(row).axes);
  }
  return rows.map(row => row.choice.candidate);
}

export function planInstances(candidate, bindings) {
  const { order, conflicts } = inspectScene(candidate);
  check(!conflicts.length, 'overlapping zones: ' + JSON.stringify(conflicts));
  record(bindings, 'bindings');
  check(Object.keys(bindings).length === order.length, 'wrong binding count');
  const parts = new Map(candidate.parts.map(part => [part.id, part]));
  return order.map(id => {
    check(Object.hasOwn(bindings, id), 'missing binding: ' + id);
    const { family, needs, zone } = parts.get(id);
    const binding = bindings[id];
    record(binding, 'binding: ' + id);
    const { frame, recipe } = binding;
    list(frame, 'frame');
    check(frame.every(Number.isFinite), 'invalid frame: ' + id);
    check(Object.hasOwn(binding, 'recipe') && recipe !== undefined, 'missing recipe: ' + id);
    return { id, family, needs: needs.toSorted(), zone: zone?.slice() ?? null, frame: frame.slice(), recipe };
  });
}
