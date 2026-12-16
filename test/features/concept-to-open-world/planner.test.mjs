import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Utf8 } from '../../../sdk/index.mjs';
import { planWorld, WorldPlanError } from '../../../plugins/concept-to-open-world/planner.mjs';

const image = { sha256: sha256Utf8('concept revision'), width: 601, height: 380 };

function fixture() {
  return {
    version: 1, title: 'Route study', usageType: 'LocalReview', basis: 'Survey in metres', upAxis: 'Z',
    imageSha256: image.sha256,
    regions: [
      { id: 'east', label: 'East', protected: false, requiredAssetIds: ['deck', 'paint'] },
      { id: 'west', label: 'West', protected: false, requiredAssetIds: [] },
      { id: 'remote', label: 'Reserve', protected: true, requiredAssetIds: [] },
    ],
    anchors: [
      { id: 'a', label: 'A', regionId: 'west', uv: [0, 1], positionMeters: [0, 0, 0], evidenceType: 'Visible', note: '' },
      { id: 'b', label: 'B', regionId: 'east', uv: [1, 0], positionMeters: [3, 0, 4], evidenceType: 'Visible', note: '' },
      { id: 'c', label: 'C', regionId: 'east', uv: null, positionMeters: [3, -7, 4], evidenceType: 'Inferred', note: 'Design' },
      { id: 'd', label: 'D', regionId: 'remote', uv: [0.1, 0.2], positionMeters: [9, 2, 1], evidenceType: 'Visible', note: '' },
    ],
    sightlines: [{ regionId: 'west', anchorId: 'd' }, { regionId: 'east', anchorId: 'a' }],
    assets: [{ id: 'paint', digest: sha256Utf8('paint') }, { id: 'deck', digest: sha256Utf8('deck') }],
    links: [
      { id: 'ab', from: 'a', to: 'b', bidirectional: true, widthMeters: 4 },
      { id: 'bc', from: 'b', to: 'c', bidirectional: false, widthMeters: 7 },
    ],
    routes: [
      { id: 'arrival', label: 'Incoming', anchorIds: ['a', 'b', 'c'] },
      { id: 'reverse', label: 'Outgoing', anchorIds: ['b', 'a'] },
    ],
  };
}

const region = (plan, id) => plan.regions.find((r) => r.id === id);
const changed = (old, plan) => plan.regions.filter((r) =>
  region(old, r.id).revisionDigest !== r.revisionDigest).map((r) => r.id);

test('OW02 directional routes, spatial interfaces and shared observation references are distinct', () => {
  const p = planWorld(fixture(), image);
  assert.equal(p.statusType, 'Candidate');
  assert.deepEqual(p.issues, []);
  assert.deepEqual(p.routes.map((r) => r.lengthMeters), [12, 5]);
  assert.deepEqual(p.routes[1].segments, [{ from: 'b', to: 'a', linkId: 'ab', lengthMeters: 5 }]);
  assert.deepEqual(region(p, 'west').neighborIds, ['east']);
  assert.deepEqual(region(p, 'west').dependencyRegionIds, ['east', 'remote']);
  assert.deepEqual(region(p, 'west').ownedAnchorIds, ['a']);
  assert.deepEqual(region(p, 'west').referencedAnchorIds, ['d']);
  assert.deepEqual(region(p, 'remote').dependencyRegionIds, []);
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
});

test('OW02 set ordering is immaterial and planning neither mutates nor borrows the input', () => {
  const a = fixture();
  const b = structuredClone(a);
  const local = { ...image };
  const original = planWorld(a, local);
  assert.deepEqual(a, b);
  b.regions[0].requiredAssetIds.reverse();
  for (const value of Object.values(b)) if (Array.isArray(value)) value.reverse();
  assert.deepEqual(planWorld(b, image), original);
  a.anchors[0].positionMeters[0] = 8;
  local.width++;
  assert.equal(original.intent.anchors[0].positionMeters[0], 0);
  assert.equal(original.image.width, image.width);
  b.routes[0].anchorIds.reverse();
  assert.notEqual(planWorld(b, image).revisionDigest, original.revisionDigest);
});

test('OW02 partial fingerprints follow direct read sets without traversing cycles or unrelated regions', () => {
  const p = planWorld(fixture(), image);
  function impact(edit, ids) {
    const input = fixture();
    edit(input);
    const next = planWorld(input, image);
    assert.notEqual(next.revisionDigest, p.revisionDigest);
    assert.deepEqual(changed(p, next), ids);
  }
  impact((i) => { i.links[0].widthMeters++; }, ['east', 'west']);
  impact((i) => { i.anchors[1].positionMeters[2]++; }, ['east', 'west']);
  impact((i) => { i.anchors[2].positionMeters[2]++; }, ['east']);
  impact((i) => { i.anchors[3].label = 'new'; }, ['remote', 'west']);
  impact((i) => { i.assets[0].digest = sha256Utf8('updated'); }, ['east']);
  impact((i) => { i.assets.push({ id: 'spare', digest: sha256Utf8('other') }); }, []);
  impact((i) => { i.upAxis = 'Y'; }, ['east', 'remote', 'west']);
  const other = { ...image, sha256: sha256Utf8('changed') };
  const revised = planWorld({ ...fixture(), imageSha256: other.sha256 }, other);
  assert.deepEqual(changed(p, revised), ['east', 'remote', 'west']);
});

test('OW02 no implicit connection, detour or reversal fills a missing directed edge', () => {
  const i = fixture();
  i.routes[0].anchorIds = ['a', 'c', 'b', 'a'];
  const p = planWorld(i, image);
  assert.equal(p.statusType, 'NeedsInput');
  assert.deepEqual(p.issues.map(({ code }) => code), ['MissingLink', 'MissingLink']);
  assert.deepEqual(p.routes[0].segments.map((s) => s.lengthMeters), [null, null, 5]);
  assert.equal(p.routes[0].lengthMeters, null);
  assert.equal(p.routes[1].lengthMeters, 5);
  assert.match(p.issues[0].message, /arrival/);
});

test('OW01 unknown depth, width and catalog gaps stay unresolved without suppressing other measurements', () => {
  const i = fixture();
  i.anchors[2].evidenceType = 'Unknown';
  i.anchors[2].positionMeters = null;
  i.links[0].widthMeters = null;
  i.assets = [];
  const p = planWorld(i, image);
  assert.equal(p.statusType, 'NeedsInput');
  assert.deepEqual(region(p, 'east').missingAssetIds, ['deck', 'paint']);
  assert.deepEqual(p.issues.map((x) => x.code).sort(), ['MissingAsset', 'MissingAsset', 'MissingPosition', 'MissingWidth']);
  assert.deepEqual(p.issues.find((x) => x.code === 'MissingWidth').regionIds, ['east', 'west']);
  assert.deepEqual(p.routes[0].segments.map((s) => s.lengthMeters), [5, null]);
  assert.deepEqual(p.routes.map((r) => r.lengthMeters), [null, 5]);
});

test('OW02 coincident coordinates are flagged and retain their measurable zero length', () => {
  const i = fixture();
  i.anchors[1].positionMeters = [0, 0, 0];
  const p = planWorld(i, image);
  assert.equal(p.statusType, 'NeedsInput');
  assert.equal(p.routes[1].lengthMeters, 0);
  assert.equal(p.issues[0].code, 'CoincidentEndpoints');
});

test('OW01/02 structural faults fail before returning a candidate', () => {
  const cases = [
    ['ImageDigestMismatch', (i) => { i.imageSha256 = sha256Utf8('stale'); }],
    ['InvalidDimension', (_, img) => { img.height = -1; }],
    ['UnknownField', (i) => { i.regions[0].approved = true; }],
    ['MissingField', (i) => { delete i.usageType; }],
    ['InvalidOption', (i) => { i.usageType = 'Publication'; }],
    ['InvalidCoordinate', (i) => { i.anchors[1].positionMeters[2] = NaN; }],
    ['InvalidUV', (i) => { i.anchors[0].uv[0] = 1.1; }],
    ['InvalidDigest', (i) => { i.assets[0].digest = 'unversioned'; }],
    ['InvalidId', (i) => { i.regions[0].id = 'a:b'; }],
    ['InvalidLength', (i) => { i.links[0].widthMeters = 0; }],
    ['InvalidList', (i) => { i.routes[0].anchorIds = ['a']; }],
    ['InvalidList', (i) => { i.regions = []; }],
    ['DuplicateId', (i) => { i.anchors.push({ ...i.anchors[1], regionId: 'west' }); }],
    ['DuplicateId', (i) => { i.sightlines.push({ ...i.sightlines[1] }); }],
    ['DuplicateEdge', (i) => { i.links.push({ ...i.links[0], id: 'ba', from: 'b', to: 'a' }); }],
    ['SelfLink', (i) => { i.links[0].to = 'a'; }],
    ['UnknownReference', (i) => { i.anchors[0].regionId = 'missing'; }],
    ['UnknownReference', (i) => { i.sightlines[0].anchorId = 'missing'; }],
    ['UnknownReference', (i) => { i.routes[0].anchorIds[1] = 'missing'; }],
    ['UnknownReference', (i) => { i.links[0].to = 'missing'; }],
    ['EmptyRegion', (i) => { i.anchors[3].regionId = 'west'; }],
    ['VisiblePointMissing', (i) => { i.anchors[0].uv = null; }],
    ['UnknownPositionConflict', (i) => { i.anchors[0].evidenceType = 'Unknown'; }],
    ['LengthOverflow', (i) => {
      i.anchors[0].positionMeters[0] = -Number.MAX_VALUE;
      i.anchors[1].positionMeters[0] = Number.MAX_VALUE;
    }],
  ];
  for (const [code, edit] of cases) {
    const i = fixture();
    const img = { ...image };
    edit(i, img);
    assert.throws(() => planWorld(i, img), (e) => e instanceof WorldPlanError && e.code === code && Boolean(e.path), code);
  }
});
