// Task graph views over the frozen Plan declaration.
//
// src/core already validates the graph itself: identifiers, ports, types,
// effects, targets and cycles over the data and control edges. This module adds
// the two things the scheduler needs on top of that:
//
//   * dependency views: which tasks a node waits for (after edges plus Output
//     bindings), and which nodes consume a given node;
//   * review edges: a host-declared gate source is an independent task whose
//     successful completion is a precondition for the gate, so its edge joins
//     the same cycle detection. A gate that could only be decided after the
//     node it gates has produced its result is therefore refused at admission
//     instead of deadlocking at dispatch time.

import { canonicalDigest } from '../core/canonical.mjs';

export function operatorKeyOf(reference) {
  return `${reference.id}@${reference.version}`;
}

export function indexOperators(contracts) {
  const byKey = new Map();
  for (const definition of contracts.operators) {
    byKey.set(operatorKeyOf(definition), definition);
  }
  return byKey;
}

export function indexPlan(plan) {
  const tasks = new Map();
  const order = [];
  for (const task of plan.tasks) {
    tasks.set(task.taskId, task);
    order.push(task.taskId);
  }
  const dependents = new Map();
  for (const taskId of order) dependents.set(taskId, []);
  for (const taskId of order) {
    for (const dependency of dependencyIds(tasks.get(taskId))) {
      const list = dependents.get(dependency);
      if (list !== undefined && !list.includes(taskId)) list.push(taskId);
    }
  }
  return { tasks, order, dependents };
}

export function dependencyIds(task) {
  const ids = new Set(task.after);
  for (const binding of Object.values(task.inputs)) {
    if (binding.sourceType === 'Output') ids.add(binding.taskId);
  }
  return [...ids].sort();
}

export function effectiveGates(task, operator, policy) {
  const gates = new Set(task.requires);
  if (operator !== null && operator !== undefined && operator.effectType === 'Publish') {
    for (const gate of policy.mandatoryGates) gates.add(gate);
  }
  return [...gates].sort();
}

// Edges the scheduler must honour, including review dependencies. The map is
// keyed by the waiting task and lists the tasks it cannot proceed without.
export function waitingEdges(plan, operators, policy) {
  const edges = new Map();
  for (const task of plan.tasks) {
    const operator = operators.get(operatorKeyOf(task.need.operator)) ?? null;
    const deps = new Set(dependencyIds(task));
    for (const gate of effectiveGates(task, operator, policy)) {
      const source = policy.gateSources[gate];
      if (source !== undefined) deps.add(source);
    }
    edges.set(task.taskId, [...deps].sort());
  }
  return edges;
}

// Iterative three-colour depth-first search. Returns the cycle as an ordered
// list of task identifiers, or null. Deterministic in the plan order.
export function findCycle(edges, order) {
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map();
  for (const taskId of order) colour.set(taskId, WHITE);
  const stack = [];
  for (const start of order) {
    if (colour.get(start) !== WHITE) continue;
    const frames = [{ taskId: start, index: 0 }];
    colour.set(start, GREY);
    stack.push(start);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const children = edges.get(frame.taskId) ?? [];
      if (frame.index >= children.length) {
        colour.set(frame.taskId, BLACK);
        stack.pop();
        frames.pop();
        continue;
      }
      const child = children[frame.index];
      frame.index += 1;
      if (!colour.has(child)) continue;
      const state = colour.get(child);
      if (state === GREY) {
        const at = stack.indexOf(child);
        return [...stack.slice(at), child];
      }
      if (state === WHITE) {
        colour.set(child, GREY);
        stack.push(child);
        frames.push({ taskId: child, index: 0 });
      }
    }
  }
  return null;
}

// checkReviewGraph(plan, operators, policy) -> { statusType: 'Ok' } | { statusType: 'Rejected', code, message }
export function checkReviewGraph(plan, operators, policy) {
  const known = new Set(plan.tasks.map((task) => task.taskId));
  for (const task of plan.tasks) {
    const operator = operators.get(operatorKeyOf(task.need.operator)) ?? null;
    for (const gate of effectiveGates(task, operator, policy)) {
      const source = policy.gateSources[gate];
      if (source === undefined) continue;
      if (!known.has(source)) {
        return {
          statusType: 'Rejected',
          code: 'runtime.gate-source-unknown',
          message: `gate ${gate} of task ${task.taskId} names the review source ${source}, which is not in this graph revision`,
        };
      }
    }
  }
  const edges = waitingEdges(plan, operators, policy);
  const cycle = findCycle(edges, plan.tasks.map((task) => task.taskId));
  if (cycle !== null) {
    return {
      statusType: 'Rejected',
      code: 'runtime.gate-cycle',
      message: `The data, control and review edges contain a cycle: ${cycle.join(' -> ')}`,
    };
  }
  return { statusType: 'Ok' };
}

export function inputsDigestOf(inputs) {
  return canonicalDigest(inputs);
}

export function sortedPortNames(task) {
  return Object.keys(task.inputs).sort();
}

// resolveInputs(task, nodeOf, operator) -> { statusType: 'Ok', inputs } |
// { statusType: 'Unavailable', reasonType, taskId?, port? }
//
// A missing optional source port is omitted, exactly as the core treats an
// optional output; a missing required one is an unavailable input, never a
// substitute value.
export function resolveInputs(task, nodeOf, operator = null) {
  const inputs = {};
  for (const port of sortedPortNames(task)) {
    const binding = task.inputs[port];
    if (binding.sourceType === 'Value') {
      inputs[port] = binding.value;
      continue;
    }
    const source = nodeOf(binding.taskId);
    if (source === undefined) {
      return { statusType: 'Unavailable', reasonType: 'SourceMissing', taskId: binding.taskId, port };
    }
    if (source.state !== 'Succeeded') {
      return { statusType: 'Unavailable', reasonType: 'SourceNotSucceeded', taskId: binding.taskId, port };
    }
    const outputs = source.outputs ?? {};
    if (outputs[binding.port] === undefined) {
      if (operator !== null && operator !== undefined && operator.inputs[port]?.optional === true) continue;
      return { statusType: 'Unavailable', reasonType: 'OutputMissing', taskId: binding.taskId, port };
    }
    inputs[port] = outputs[binding.port];
  }
  return { statusType: 'Ok', inputs };
}

// The artifact references carried by the resolved inputs, ascending by content.
// They are the evidence a reviewer is asked to look at.
export function artifactRefsOf(inputs) {
  const collected = new Map();
  for (const value of Object.values(inputs)) {
    if (value !== null && typeof value === 'object' && value.storageType === 'Artifact') {
      collected.set(value.artifact.content, value.artifact);
    }
  }
  return [...collected.values()].sort((left, right) => (left.content < right.content ? -1 : left.content > right.content ? 1 : 0));
}

export function subjectValuesOf(inputs) {
  return sortedKeys(inputs).map((port) => inputs[port]);
}

export function sortedKeys(value) {
  return Object.keys(value).sort();
}
