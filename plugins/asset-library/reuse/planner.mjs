import { canonicalDigest, canonicalize, isValidDigest, isValidId } from '../../../sdk/index.mjs';
import { CATALOG_SCHEMA, queryAssetCatalog, verifyAssetEntry } from '../catalog/index.mjs';

function expect(condition, message) {
  if (!condition) throw new TypeError(message);
}

function record(value, fields, label) {
  expect(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((field) => fields.includes(field))
    && fields.every((field) => Object.hasOwn(value, field)), 'Invalid ' + label);
}

function entries(catalog) {
  const { catalogDigest, ...body } = catalog;
  expect(body.catalogSchema === CATALOG_SCHEMA && catalogDigest === canonicalDigest(body),
    'Invalid catalog snapshot');
  const result = queryAssetCatalog(catalog);
  expect(result.statusType === 'Ok', 'Invalid catalog query');
  return result.value;
}

// This is the observing boundary. The compute operator below never opens a
// repository. The host repeats the observation before consuming the plan.
export async function reviewAssetSources(catalog, repositories) {
  const reviews = [];
  for (const entry of entries(catalog)) {
    const result = await verifyAssetEntry(entry, repositories);
    reviews.push({
      catalogAssetId: entry.assetId, entryDigest: canonicalDigest(entry),
      statusType: result.statusType,
      codes: (result.diagnostics ?? []).map((item) => item.code).sort(),
    });
  }
  return { catalogDigest: catalog.catalogDigest, reviews };
}

const keyOf = (value) => canonicalize([value.assetId, value.revision]);
const compareKey = (a, b) => keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0;

function validateIdentity(value) {
  expect(isValidId(value.assetId) && isValidId(value.revision), 'Invalid asset identity');
  expect(value.requirements !== null && typeof value.requirements === 'object'
    && !Array.isArray(value.requirements), 'Invalid requirements');
  canonicalize(value.requirements);
}

function groupRequests(requests) {
  expect(Array.isArray(requests) && requests.length > 0, 'No requests');
  const mounts = new Set();
  const groups = new Map();
  for (const request of requests) {
    record(request, ['assetId', 'revision', 'mountId', 'requirements'], 'request');
    validateIdentity(request);
    const { assetId, revision, mountId, requirements } = request;
    expect(isValidId(mountId), 'Invalid mount');
    expect(!mounts.has(mountId), 'Duplicate mount');
    mounts.add(mountId);
    const key = keyOf(request);
    if (!groups.has(key)) groups.set(key, { assetId, revision, mounts: [], variants: new Map() });
    const group = groups.get(key);
    group.mounts.push(mountId);
    group.variants.set(canonicalize(requirements), requirements);
  }
  return [...groups.values()].sort(compareKey);
}

export function approvalSubject({ assetId, revision, requirements }, entry, intendedUse) {
  return canonicalDigest({ assetId, revision, requirements, entry, intendedUse });
}

function candidateProblem(candidate, source, requirements, intendedUse) {
  if (!source?.verified) return 'SourceChanged';
  const { entry } = source;
  if (entry.dependencyStatusType !== 'Complete') return 'DependencyIncomplete';
  if (entry.licenseStatusType !== 'Declared' || entry.usabilityType !== 'Ready'
    || !entry.licenseDeclarations.length
    || !entry.licenseDeclarations.every((license) => license.grantedUses.includes(intendedUse))) {
    return 'UseDenied';
  }
  if (entry.diagnostics.some((item) => item.code === 'DeclaredMetadataConflict')) return 'MetadataConflict';
  if (canonicalize(candidate.requirements) !== canonicalize(requirements)) return 'RequirementsMismatch';
  const approval = candidate.approval;
  if (!approval || !isValidDigest(approval.evidenceDigest)) return 'ApprovalMissing';
  if (approval.subject !== approvalSubject(candidate, entry, intendedUse)) return 'ApprovalChanged';
  if (approval.decisionType === 'Approved') {
    if (!isValidId(approval.producer) || !isValidId(approval.reviewer)
      || approval.producer === approval.reviewer) return 'IndependentReviewRequired';
  } else if (approval.decisionType !== 'PriorUse') {
    return 'ApprovalMissing';
  }
  return null;
}

export function planAssetReuse(batch) {
  record(batch, ['catalog', 'review', 'scope', 'intendedUse', 'requests', 'candidates'], 'batch');
  const { catalog, review, scope, intendedUse, requests, candidates } = batch;
  expect(isValidId(intendedUse), 'Invalid intended use');
  expect(Array.isArray(candidates), 'Invalid candidates');
  const groups = groupRequests(requests);
  const sources = new Map();
  const reviews = new Map(review.reviews.map((item) => [item.catalogAssetId, item]));
  expect(reviews.size === review.reviews.length, 'Duplicate source review');
  for (const entry of entries(catalog)) {
    const check = reviews.get(entry.assetId);
    const verified = review.catalogDigest === catalog.catalogDigest
      && check?.statusType === 'Ok' && check.entryDigest === canonicalDigest(entry);
    sources.set(entry.assetId, { entry, verified });
  }

  const choices = new Map();
  const referenced = new Set();
  for (const candidate of candidates) {
    record(candidate, ['assetId', 'revision', 'requirements', 'catalogAssetId', 'approval'], 'candidate');
    validateIdentity(candidate);
    const key = keyOf(candidate);
    if (!choices.has(key)) choices.set(key, []);
    choices.get(key).push(candidate);
    referenced.add(candidate.catalogAssetId);
  }
  const complete = scope?.statusType === 'Complete' && scope.catalogDigest === catalog.catalogDigest
    && isValidDigest(scope.evidenceDigest) && catalog.endpoints.length > 0 && sources.size > 0
    && !catalog.diagnostics.length && reviews.size === sources.size
    && [...referenced].every((id) => sources.has(id))
    && [...sources].every(([id, source]) => source.verified && referenced.has(id));

  const decisions = groups.map(({ assetId, revision, mounts, variants }) => {
    const identity = { assetId, revision, mounts: mounts.sort() };
    if (variants.size !== 1) {
      return { ...identity, decisionType: 'Blocked', reasonType: 'ConflictingRequirements' };
    }
    const [requirements] = variants.values();
    const request = { ...identity, requirements };
    const blocked = (reasonType) => ({ ...request, decisionType: 'Blocked', reasonType });
    const matches = choices.get(keyOf(identity)) ?? [];
    if (!matches.length) {
      return complete ? { ...request, decisionType: 'Create' } : blocked('IncompleteInventory');
    }
    if (matches.length > 1) return blocked('AmbiguousSource');
    const [candidate] = matches;
    const { catalogAssetId, approval } = candidate;
    const source = sources.get(catalogAssetId);
    const problem = candidateProblem(candidate, source, requirements, intendedUse);
    if (problem) return blocked(problem);
    return {
      ...request, decisionType: 'Reuse', catalogAssetId,
      digest: source.entry.contentDigest, evidenceDigest: approval.evidenceDigest,
    };
  });
  return { schemaVersion: '1.0.0', intendedUse, catalogDigest: catalog.catalogDigest, decisions };
}
