// Independent Node process that re-derives every frozen vector from its inputs.
// The parent test compares this output byte for byte with RANDOM_STANDARD_VECTORS,
// so an accidental in-process cache or shared mutable state cannot hide.

import { createHash } from 'node:crypto';
import {
  RANDOM_SUMMARY_VECTOR,
  RANDOM_STANDARD_VECTORS,
  RANDOM_VECTOR_VERSION,
  deriveIntRange,
  deriveNormal,
  deriveSeedBytes,
  deriveUint32,
  deriveUint64,
  deriveUnitFloat,
  summarizeRegionTransforms,
} from '../../../../sdk/random/index.mjs';

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function floatBits(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(value);
  return buffer.toString('hex');
}

const vectors = RANDOM_STANDARD_VECTORS.map((vector) => {
  const seed = deriveSeedBytes(vector.identity);
  return {
    id: vector.id,
    seedHex: hex(seed),
    seedDigest: `sha256:${createHash('sha256').update(seed).digest('hex')}`,
    uint64: deriveUint64(vector.identity, vector.drawIndex).toString(),
    uint32: deriveUint32(vector.identity, vector.drawIndex),
    unitFloatBits: floatBits(deriveUnitFloat(vector.identity, vector.drawIndex)),
    unitFloat: deriveUnitFloat(vector.identity, vector.drawIndex),
    intRangeValue: deriveIntRange(
      vector.identity,
      vector.intRange.min,
      vector.intRange.max,
      vector.drawIndex,
    ),
    normal: deriveNormal(vector.identity, 0),
  };
});

const summary = summarizeRegionTransforms(RANDOM_SUMMARY_VECTOR.inputs);

process.stdout.write(JSON.stringify({
  vectorVersion: RANDOM_VECTOR_VERSION,
  algoVersion: RANDOM_STANDARD_VECTORS[0].identity.algoVersion,
  vectors,
  summaryDigest: summary.summaryDigest,
  regionIds: summary.regionIds,
  regions: summary.regions.map((region) => ({
    regionId: region.regionId,
    instanceCount: region.instanceCount,
    regionDigest: region.regionDigest,
  })),
}));
