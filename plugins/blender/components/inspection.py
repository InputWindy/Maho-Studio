"""Independent, shell-level inspection of assembled geometry. See COMPONENT_INSPECTION.md."""
from collections import defaultdict
from math import pi

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

from sculpt.forms import _dot, _finite
from sculpt.trace import operator
from structure.placement import _Body, _named, _pairs


def _triangles(body):
    """Keep Blender's original polygon indices through native tessellation."""
    if body.triangles:
        return np.asarray(body.faces, dtype=np.int32), np.arange(len(body.faces))
    with bpy.data.temp_data() as data:
        mesh = data.meshes.new('Inspection')
        mesh.from_pydata(body.vertices.tolist(), [], body.faces)
        mesh.calc_loop_triangles()
        loops = mesh.loop_triangles
        triangles = np.empty((len(loops), 3), np.int32)
        source = np.empty(len(loops), np.int32)
        loops.foreach_get('vertices', triangles.ravel())
        loops.foreach_get('polygon_index', source)
        return triangles, source


class _Sets:
    """Union by size with path compression. Enumerate components in source order."""
    def __init__(self, count):
        self.parent = list(range(count))
        self.size = [1] * count

    def root(self, i):
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def join(self, i, j):
        i, j = self.root(i), self.root(j)
        if i != j:
            if self.size[i] < self.size[j]:
                i, j = j, i
            self.parent[j] = i
            self.size[i] += self.size[j]

    def groups(self):
        result = defaultdict(list)
        for i in range(len(self.parent)):
            result[self.root(i)].append(i)
        return result.values()


def _regions(faces):
    """Use indexed edges of the original polygons, before adding diagonals."""
    sets = _Sets(len(faces))
    edges = {}
    for i, face in enumerate(faces):
        a = face[-1]
        for b in face:
            key = (a, b) if a < b else (b, a)
            if key in edges:
                entry = edges[key]
                sets.join(i, entry[0])
                entry[1] += 1
                entry[2] += 1 if a < b else -1
            else:
                edges[key] = [i, 1, 1 if a < b else -1]
            a = b
    open_roots = {sets.root(i) for i, count, _ in edges.values() if count != 2}
    mixed = {sets.root(i) for i, count, balance in edges.values() if count == 2 and balance}
    for indices in sets.groups():
        root = sets.root(indices[0])
        yield indices, root not in open_roots, root not in mixed


class _Shell:
    def __init__(self, key, body, indices, closed, consistent, triangles, source):
        self.key = key
        self.source = source.tolist()
        used, first, remap = np.unique(triangles.ravel(), return_index=True, return_inverse=True)
        self.points = body.vertices[used]
        self.vertex_faces = source[first // 3].tolist()
        self.low, self.high = self.points.min(0), self.points.max(0)
        self.triangles = remap.reshape(-1, 3)
        a, b, c = self.points.astype(float)[self.triangles].transpose(1, 0, 2)
        degenerate = np.all(np.cross(b-a, c-a) == 0, axis=1)
        if degenerate.any():
            face = self.source[int(degenerate.argmax())]
            raise ValueError(f'Shell {key}, face {face}: collapsed loop triangle')
        rows = self.triangles.tolist()
        self.tree = BVHTree.FromPolygons(self.points.tolist(), rows, all_triangles=True)
        hits = set()
        for i, j in self.tree.overlap(self.tree):
            if i != j and set(rows[i]).isdisjoint(rows[j]):
                hits.add(tuple(sorted((self.source[i], self.source[j]))))
        self.valid_volume = closed and consistent and not hits
        self.report = dict(part=key[0], shell=key[1], firstFace=indices[0],
                           faceCount=len(indices), triangleCount=len(rows),
                           closed=closed, consistent=consistent, selfIntersections=sorted(hits))

    def inside(self, outer, vertex):
        """Winding of the outer surface at one point of this disjoint connected shell."""
        if not outer.valid_volume or vertex is None:
            return 'unknown'
        # Vectorized normalized solid angles, following libigl solid_angle.cpp.
        vectors = outer.points.astype(float) - self.points[vertex]
        a, b, c = vectors[outer.triangles].transpose(1, 0, 2)
        x, y, z = np.linalg.norm(vectors, axis=1)[outer.triangles].T
        det = _dot(a, np.cross(b, c))
        denom = x*y*z + x*_dot(b, c) + y*_dot(c, a) + z*_dot(a, b)
        if np.any((det == 0) & (denom <= 0)):
            return 'unknown'
        winding = abs(np.arctan2(det, denom).sum()) / (2*pi)
        tolerance = len(det) * np.finfo(float).eps
        if winding <= tolerance:
            return 'outside'
        return 'inside' if abs(winding-1) <= tolerance else 'unknown'


def _shells(name, mesh):
    try:
        vertices, faces = mesh
        body = _Body(vertices, faces)
        triangles, source = _triangles(body)
        # Mesh loop triangles are grouped by source polygon.
        offsets = np.searchsorted(source, np.arange(len(body.faces)+1))
        if np.any(np.diff(offsets) == 0):
            raise ValueError('Polygon missing from native tessellation')
        for i, (indices, closed, consistent) in enumerate(_regions(body.faces)):
            if len(indices) == len(body.faces):
                subset = slice(None)
            else:
                subset = [t for j in indices for t in range(offsets[j], offsets[j+1])]
            yield _Shell((name, i), body, indices, closed, consistent, triangles[subset], source[subset])
    except (TypeError, ValueError) as error:
        raise ValueError(f'Part {name!r}: {error}') from error


def _candidates(shells, near):
    """Sweep along the widest axis. Compare the other two dimensions in bulk."""
    low = np.asarray([s.low for s in shells], float)
    high = np.asarray([s.high for s in shells], float)
    axis = int(np.argmax(high.max(0) - low.min(0)))
    order = np.lexsort((np.arange(len(shells)), low[:, axis]))
    stop = np.searchsorted(low[order, axis], high[:, axis] + near, side='right')
    for k, i in enumerate(order):
        others = order[k+1:stop[i]]
        if len(others):
            gap = np.maximum(low[others] - high[i], low[i] - high[others])
            for j in others[(gap <= near).all(axis=1)]:
                yield (i, j) if i < j else (j, i)


def _witness(a, b, near):
    """Find a vertex/face witness in either direction. No edge/edge distance claim."""
    best = None
    probes = {}
    for source, target in ((a, b), (b, a)):
        low = target.low.astype(float) - near
        high = target.high.astype(float) + near
        mask = ((source.points >= low) & (source.points <= high)).all(axis=1)
        farthest = 0.
        for v in np.flatnonzero(mask):
            _, _, t, distance = target.tree.find_nearest(source.points[v])
            if t is None:
                continue
            # Keep the most separated probe for the solid-angle evaluation.
            if distance > farthest:
                probes[source] = v
                farthest = distance
            if distance > near:
                continue
            faces = [source.vertex_faces[v], target.source[t]]
            if source is b:
                faces.reverse()
            sample = (distance, faces)
            if not distance:
                return sample, probes
            if best is None or sample < best:
                best = sample
    return best, probes


def _names(values, meshes):
    if isinstance(values, (str, bytes)):
        raise ValueError('Expected a sequence of part names')
    names = set(values)
    if not names.issubset(meshes):
        raise ValueError('Unknown part name')
    return names


@operator('l3.check_assembly')
def check_assembly(meshes, *, required=(), forbidden=(), supports=(), floating=(), near=0.):
    """Inspect complete named meshes independently of generation and placement order."""
    items = sorted(_named(meshes))
    required, forbidden = _pairs(required, meshes), _pairs(forbidden, meshes)
    supports, floating = _names(supports, meshes), _names(floating, meshes)
    if required & forbidden or supports & floating:
        raise ValueError('Contradictory assembly constraints')
    near = _finite(near)
    if near.ndim or near < 0:
        raise ValueError('Expected a nonnegative observation radius')
    near = float(near)

    shells = [shell for name, mesh in items for shell in _shells(name, mesh)]
    graph = _Sets(len(shells))
    findings, contacts, proximity, containments, unknown = [], [], [], [], []
    for shell in shells:
        hits = shell.report['selfIntersections']
        if hits:
            findings.append(dict(issueType='selfIntersection', shell=shell.key, faces=hits))

    observed = set()
    for i, j in _candidates(shells, near):
        a, b = shells[i], shells[j]
        pair = a.key[0], b.key[0]
        keys = [a.key, b.key]
        hits = a.tree.overlap(b.tree)
        if hits:
            faces = sorted({(a.source[x], b.source[y]) for x, y in hits})
            contact = dict(shells=keys, contactType='intersection', faces=faces)
        else:
            witness, probes = _witness(a, b, near)
            if witness and witness[0] == 0:
                contact = dict(shells=keys, contactType='touch', faces=[witness[1]])
            else:
                if witness:
                    proximity.append(dict(shells=keys, distance=witness[0], faces=witness[1]))
                for inner, outer in ((a, b), (b, a)):
                    if (inner.low < outer.low).any() or (inner.high > outer.high).any():
                        continue
                    result = inner.inside(outer, probes.get(inner))
                    if result == 'outside':
                        continue
                    record = dict(inner=inner.key, outer=outer.key)
                    if result == 'inside':
                        containments.append(record)
                        issue = 'forbiddenContainment'
                    else:
                        unknown.append(record)
                        issue = 'unresolvedContainment'
                    if pair in forbidden:
                        findings.append(dict(issueType=issue, **record))
                continue
        contacts.append(contact)
        observed.add(pair)
        graph.join(i, j)
        if pair in forbidden:
            findings.append(dict(issueType='forbiddenContact', **contact))

    for pair in sorted(required - observed):
        findings.append(dict(issueType='missingContact', parts=pair))
    components = [[shells[i].key for i in group] for group in graph.groups()]
    if supports:
        for component in components:
            if not any(key[0] in supports for key in component):
                loose = [key for key in component if key[0] not in floating]
                if loose:
                    findings.append(dict(issueType='unsupported', shells=loose))

    return dict(ok=not findings, shells=[s.report for s in shells], contacts=contacts,
                components=components, proximity=proximity, containments=containments,
                unknown=unknown, findings=findings, blindSpots=[
                    'Self checks omit triangle pairs sharing a vertex.',
                    'Native precision and coplanar or tangential overlap can hide contacts.',
                    'Proximity samples vertices against surfaces, omitting edge-edge minima.',
                    'Containment assumes disjoint shells and tests one point per inner shell.',
                    'Surface contact does not measure penetration depth, welding or load capacity.',
                ])
