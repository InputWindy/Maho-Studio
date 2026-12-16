// OW01/02. A declared path checks consecutive directed edges. A detour through
// other anchors does not certify the intended path. No geometry is synthesized.
import { canonicalDigest } from '../../sdk/index.mjs';
import { readSnapshot, WorldPlanError } from './schema.mjs';

export { WorldPlanError };

const edgeKey = (from, to) => `${from}:${to}`;
const distinct = (values) => [...new Set(values)].sort();

function lookup(map, id, path) {
  if (!map.has(id)) throw new WorldPlanError('UnknownReference', path, `引用的标识 ${id} 不存在`);
  return map.get(id);
}

function regionState() {
  return {
    owned: [], references: [], neighbors: new Set(), dependencies: new Set(),
    interfaces: [], endpoints: new Set(), legs: [],
  };
}

const describe = ({ label, id }) => label === id ? id : `${label}（${id}）`;

function distance(from, to, path) {
  if (!from || !to) return null;
  const length = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
  if (!Number.isFinite(length)) throw new WorldPlanError('LengthOverflow', path, '端点距离超出数值范围');
  return length;
}

export function planWorld(rawIntent, rawImage) {
  const { intent, image } = readSnapshot(rawIntent, rawImage);
  const states = new Map(intent.regions.map(({ id }) => [id, regionState()]));
  const anchors = new Map(intent.anchors.map((a) => [a.id, a]));
  const assets = new Map(intent.assets.map((a) => [a.id, a.digest]));
  const edges = new Map();
  const issues = [];
  function issue(code, regionIds, message) {
    issues.push({ code, regionIds: distinct(regionIds), message });
  }

  for (const anchor of intent.anchors) {
    const path = `anchor[${anchor.id}].regionId`;
    lookup(states, anchor.regionId, path).owned.push(anchor.id);
    if (anchor.positionMeters === null) {
      issue('MissingPosition', [anchor.regionId], `锚点 ${describe(anchor)} 尚无世界坐标，请补充测量值或设计位置。`);
    }
  }
  for (const { regionId, anchorId } of intent.sightlines) {
    const path = `sightline[${regionId}:${anchorId}]`;
    const state = lookup(states, regionId, path);
    const target = lookup(anchors, anchorId, path);
    state.references.push(anchorId);
    if (target.regionId !== regionId) state.dependencies.add(target.regionId);
  }

  for (const link of intent.links) {
    const path = `link[${link.id}]`;
    const start = lookup(anchors, link.from, path);
    const end = lookup(anchors, link.to, path);
    if (start === end) throw new WorldPlanError('SelfLink', path, '连接需要两个不同的锚点');
    const owners = distinct([start.regionId, end.regionId]);
    const lengthMeters = distance(start.positionMeters, end.positionMeters, path);
    if (lengthMeters === 0) {
      issue('CoincidentEndpoints', owners, `连接 ${link.id} 的 ${describe(start)} 与 ${describe(end)} 两端位置重合，请核对尺度和坐标。`);
    }
    if (link.widthMeters === null) {
      issue('MissingWidth', owners, `连接 ${link.id}（${describe(start)} → ${describe(end)}）尚未确定净宽。`);
    }

    function register(from, to) {
      const key = edgeKey(from.id, to.id);
      if (edges.has(key)) {
        throw new WorldPlanError('DuplicateEdge', path, `与 ${edges.get(key).linkId} 重复声明有向边 ${key}`);
      }
      edges.set(key, { linkId: link.id, lengthMeters });
    }
    register(start, end);
    if (link.bidirectional) register(end, start);

    // Traversal is directional. The spatial interface is shared by both owners.
    for (const id of owners) {
      const state = states.get(id);
      state.interfaces.push(link);
      if (owners.length === 2) {
        const other = id === start.regionId ? end : start;
        state.neighbors.add(other.regionId);
        state.dependencies.add(other.regionId);
        state.endpoints.add(other.id);
      }
    }
  }

  const routes = intent.routes.map((route) => {
    const { id, anchorIds } = route;
    const path = `route[${id}]`;
    const segments = [];
    let lengthMeters = 0;
    let start = lookup(anchors, anchorIds[0], path);
    for (let index = 1; index < anchorIds.length; index++) {
      const end = lookup(anchors, anchorIds[index], path);
      const owners = distinct([start.regionId, end.regionId]);
      const edge = edges.get(edgeKey(start.id, end.id));
      const segment = {
        from: start.id, to: end.id, linkId: edge?.linkId ?? null, lengthMeters: edge?.lengthMeters ?? null,
      };
      if (!edge) issue('MissingLink', owners, `路线 ${describe(route)} 第 ${index} 段缺少从 ${describe(start)} 到 ${describe(end)} 的连接。`);
      for (const owner of owners) states.get(owner).legs.push({ routeId: id, segment });
      segments.push(segment);
      if (segment.lengthMeters === null) lengthMeters = null;
      else if (lengthMeters !== null) {
        lengthMeters += segment.lengthMeters;
        if (!Number.isFinite(lengthMeters)) throw new WorldPlanError('LengthOverflow', path, '路线总长超出数值范围');
      }
      start = end;
    }
    return { id, lengthMeters, segments };
  });

  // The regional key intentionally excludes unrelated assets, route legs and
  // regions. External anchors are consumed directly, never by recursively
  // hashing both sides of the same border.
  const contextDigest = canonicalDigest({
    image, version: intent.version, usageType: intent.usageType, basis: intent.basis, upAxis: intent.upAxis,
  });
  const regions = intent.regions.map((region) => {
    const { id } = region;
    const state = states.get(id);
    if (state.owned.length === 0) throw new WorldPlanError('EmptyRegion', `region[${id}]`, '区域至少需要一个归属锚点');
    const missingAssetIds = region.requiredAssetIds.filter((key) => !assets.has(key));
    for (const key of missingAssetIds) issue('MissingAsset', [id], `区域 ${describe(region)} 尚未提供所需资产 ${key} 的修订摘要。`);
    const relevantIds = distinct([...state.owned, ...state.references, ...state.endpoints]);
    return {
      id,
      ownedAnchorIds: state.owned,
      referencedAnchorIds: state.references,
      neighborIds: [...state.neighbors].sort(),
      dependencyRegionIds: [...state.dependencies].sort(),
      missingAssetIds,
      revisionDigest: canonicalDigest({
        contextDigest, region, references: state.references, interfaces: state.interfaces, legs: state.legs,
        anchors: relevantIds.map((key) => anchors.get(key)),
        assets: region.requiredAssetIds.map((key) => ({ id: key, digest: assets.get(key) ?? null })),
      }),
    };
  });
  return {
    intent, image, revisionDigest: canonicalDigest({ intent, image }),
    statusType: issues.length ? 'NeedsInput' : 'Candidate', regions, routes, issues,
  };
}
