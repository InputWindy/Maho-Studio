import { canonicalDigest } from '../../../sdk/index.mjs';
import { record } from './trace.mjs';

// Latin hypercube sampling (McKay, Beckman & Conover, 1979). Use a separate
// digest-addressed permutation and jitter for every axis, independent of launch order.
function sampleAxis(namespace, seed, count, axis) {
  const hashes = Array.from({ length: count }, (_, i) =>
    canonicalDigest([namespace, seed, axis, i]).slice(7));
  const ranks = hashes.map((_, i) => i).sort((a, b) =>
    hashes[a] < hashes[b] ? -1 : hashes[a] > hashes[b] ? 1 : a - b);
  const values = [];
  for (const [rank, i] of ranks.entries()) {
    values[i] = (rank + Number.parseInt(hashes[i].slice(-8), 16) / 2 ** 32) / count;
  }
  return values;
}

export function strata({ seed, count, axes, namespace }) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('seed must be an unsigned 32-bit integer');
  }
  // Reserve 32 fractional bits for jitter and one guard bit for division.
  if (!Number.isSafeInteger(count) || count < 1 || count > 2 ** 20) {
    throw new RangeError('count must be in 1..1048576');
  }
  const named = x => typeof x === 'string' && x.isWellFormed() && x.trim().length > 0;
  if (!named(namespace)) throw new TypeError('Expected a namespace');
  if (!Array.isArray(axes) || !axes.length || ![...axes].every(named) || new Set(axes).size !== axes.length) {
    throw new TypeError('Expected nonempty, distinct axes');
  }
  const samples = Object.fromEntries(axes.map(axis => [axis, sampleAxis(namespace, seed, count, axis)]));
  record('strata');
  return samples;
}
