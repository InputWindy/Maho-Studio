import {
  PROTOCOL_V1, canonicalDigest, canonicalize, checkValue, computeRef,
  isValidDigest, sha256Bytes, sha256Utf8,
} from '../../../sdk/index.mjs';
import { planAssetReuse } from './planner.mjs';

export { approvalSubject, planAssetReuse, reviewAssetSources } from './planner.mjs';

const version = '1.0.0';
const artifactType = (id, description) => ({
  id, version, storageType: 'Artifact', semantics: sha256Utf8(description),
});
export const batchType = artifactType('asset.reuse.batch',
  'v1 normalized requests, scoped inventory, approvals and reviewed catalog snapshot');
export const planType = artifactType('asset.reuse.plan',
  'v1 ordered decisions with mounts, requirements and selected content or blocking reason');
export const operator = {
  id: 'asset.reuse.plan', version,
  semantics: sha256Utf8('v1 group by identity and revision, require exact constraints and verified use'),
  effectType: 'Compute',
  inputs: { batch: { type: computeRef(batchType), optional: false } },
  outputs: { plan: { type: computeRef(planType), optional: false } },
};
export const contracts = { types: [batchType, planType], operators: [operator] };
export const manifest = {
  pluginId: 'asset.reuse', version, protocols: [PROTOCOL_V1],
  offers: [{
    offerId: 'asset.reuse.compute', operator: computeRef(operator), features: [],
    repeatabilityType: 'Deterministic', commitType: 'None',
  }],
};

const [offer] = manifest.offers;
const digest = canonicalDigest(manifest);
function assertArtifact(bytes, ref) {
  if (bytes.length !== ref.bytes || sha256Bytes(bytes) !== ref.content) {
    throw new TypeError('Artifact identity mismatch');
  }
}

export function createReuseExecutor({ environment, store }) {
  if (!isValidDigest(environment) || typeof store?.readArtifact !== 'function'
    || typeof store.sealArtifact !== 'function') throw new TypeError('Invalid executor ports');
  return Object.freeze({
    async hello({ protocols, maxFrameBytes }) {
      if (!protocols.includes(PROTOCOL_V1)) throw new Error('Unsupported protocol');
      return { protocol: PROTOCOL_V1, features: [], maxFrameBytes, manifest: digest };
    },
    async probe(offerId) {
      return {
        offerId, availabilityType: offerId === offer.offerId ? 'Ready' : 'Unavailable',
        environment, diagnostics: [],
      };
    },
    async suspend() { return { received: false }; },
    async cancel() { return { received: false }; },
    async execute({ invocation }) {
      try {
        const { provider, inputs, effectType } = invocation;
        if (effectType !== 'Compute' || provider.offerId !== offer.offerId
          || provider.manifest !== digest || provider.environment !== environment
          || canonicalDigest(invocation.operator) !== canonicalDigest(offer.operator)
          || Object.keys(inputs).length !== 1 || checkValue(contracts, inputs.batch).statusType !== 'Ok'
          || canonicalDigest(inputs.batch.type) !== canonicalDigest(computeRef(batchType))) {
          throw new TypeError('Incompatible invocation');
        }
        const ref = inputs.batch.artifact;
        const { bytes } = await store.readArtifact(ref, { verify: true });
        assertArtifact(bytes, ref);
        const plan = planAssetReuse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        const encoded = new TextEncoder().encode(canonicalize(plan));
        // One plan may arise from distinct permutations of a batch. C05 records
        // input provenance per execution, never as varying same-content dependencies.
        const artifact = await store.sealArtifact(encoded, []);
        assertArtifact(encoded, artifact);
        return {
          statusType: 'Produced', diagnostics: [],
          outputs: { plan: { type: computeRef(planType), storageType: 'Artifact', artifact } },
        };
      } catch (error) {
        return {
          statusType: 'Failed',
          diagnostics: [{ code: 'asset.reuse.failed', severityType: 'Error', message: error.message }],
        };
      }
    },
  });
}
