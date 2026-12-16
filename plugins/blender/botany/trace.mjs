import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();

export function record(name) {
  const counts = scope.getStore();
  if (counts) counts.set(name, (counts.get(name) ?? 0) + 1);
}

export async function measure(fn) {
  const counts = new Map();
  const value = await scope.run(counts, fn);
  return { value, counts: Object.fromEntries(counts) };
}
