"""Surface-local frames and ordered mesh placement. See STRUCTURE_PLACEMENT.md."""
from collections import defaultdict
from collections.abc import Mapping
from itertools import product
from math import ceil, floor, log2
from numbers import Integral

import numpy as np
from mathutils.bvhtree import BVHTree

from sculpt.forms import _areas, _finite, _unit
from sculpt.trace import operator


@operator('l2.attach')
def attach(triangle, weights, *, offset=0., angle=0.):
    """Bind points to ordered triangles. Frame columns map local XYZ into mesh space."""
    points = _finite(triangle)
    w = _finite(weights)
    if points.shape[-2:] != (3, 3) or w.shape[-1:] != (3,):
        raise ValueError('Expected three triangle corners and three barycentric weights')
    total = w.sum(axis=-1, keepdims=True)
    precision = np.float32 if np.asarray(weights).dtype == np.float32 else float
    if (w < 0).any() or (w > 1).any() or (abs(total - 1) > 3*np.finfo(precision).eps).any():
        raise ValueError('Barycentric weights must lie in [0, 1] and sum to one')
    distance, radians = _finite(offset), _finite(angle)
    shape = np.broadcast_shapes(points.shape[:-2], w.shape[:-1], distance.shape, radians.shape)
    if 0 in shape:
        raise ValueError('Expected a nonempty batch of attachments')

    a, b, c = np.moveaxis(points, -2, 0)
    tangent = _unit(b - a)
    normal = np.cross(tangent, _unit(c - a))
    if (np.linalg.norm(normal, axis=-1) <= np.finfo(float).eps).any():
        raise ValueError('Degenerate attachment triangle')
    z = _unit(normal)
    y = _unit(np.cross(z, tangent))
    x = np.cross(y, z)
    cosine = np.cos(radians)[..., None]
    sine = np.sin(radians)[..., None]
    axes = [cosine*x + sine*y, cosine*y - sine*x, z]
    frame = np.stack([np.broadcast_to(axis, shape + (3,)) for axis in axes], axis=-1)
    anchor = np.sum(points * (w / total)[..., None], axis=-2)
    position = anchor + distance[..., None] * frame[..., 2]
    return _finite(position), frame


def _indices(row, count):
    indices = tuple(row)
    if any(not isinstance(i, Integral) or isinstance(i, bool) or not 0 <= i < count
           for i in indices) or len(set(indices)) != len(indices):
        raise ValueError('Expected distinct in-range integer indices')
    return tuple(map(int, indices))


def _polygons(points, faces):
    # Validate in native coordinate precision, accumulating area in double precision.
    if isinstance(faces, np.ndarray) and faces.ndim == 2 and faces.shape[1] == 3:
        if (not len(faces) or not np.issubdtype(faces.dtype, np.integer)
                or faces.min() < 0 or faces.max() >= len(points)):
            raise ValueError('Expected nonempty in-range triangle indices')
        # Repeated indices also collapse triangle area.
        by_size = {3: faces}
        polygons = faces
    else:
        by_size = defaultdict(list)
        polygons = []
        for face in faces:
            polygon = _indices(face, len(points))
            if len(polygon) < 3:
                raise ValueError('Expected a face with at least three vertices')
            polygons.append(polygon)
            by_size[len(polygon)].append(polygon)
        if not polygons:
            raise ValueError('Expected at least one face')
    for rows in by_size.values():
        if np.any(np.all(_areas(points[rows].astype(float)) == 0, axis=-1)):
            raise ValueError('Zero area face at native precision')
    return polygons, len(by_size) == 1 and 3 in by_size


class _Body:
    def __init__(self, vertices, faces, collision_faces=None):
        points = _finite(vertices)
        if points.ndim != 2 or points.shape[1] != 3 or len(points) < 3:
            raise ValueError('Expected an array of at least three 3D vertices')
        if (abs(points) > np.finfo(np.float32).max).any():
            raise ValueError('Coordinates exceed native precision')
        self.vertices = points.astype(np.float32, copy=False)
        self.faces, self.triangles = _polygons(self.vertices, faces)
        active = self.vertices
        if collision_faces is not None:
            indices = _indices(collision_faces, len(self.faces))
            if not indices:
                raise ValueError('Expected at least one collision face')
            self.faces = [tuple(map(int, self.faces[i])) for i in indices]
            active = self.vertices[list({v for f in self.faces for v in f})]
        self.low = active.min(0).tolist()
        self.high = active.max(0).tolist()
        extent = max(b-a for a, b in zip(self.low, self.high))
        self.width = 2.**ceil(log2(extent))
        self._tree = None

    def tree(self):
        if self._tree is None:
            rows = self.faces.tolist() if isinstance(self.faces, np.ndarray) else self.faces
            self._tree = BVHTree.FromPolygons(self.vertices.tolist(), rows, all_triangles=self.triangles)
        return self._tree

    def overlaps(self, other):
        return all(a <= d and b >= c for a, b, c, d in
                   zip(self.low, self.high, other.low, other.high))

    def cells(self, width):
        return product(*(range(floor(a / width), floor(b / width) + 1)
                         for a, b in zip(self.low, self.high)))


class _Grid:
    """At each occupied scale index native occupants separately from smaller ones."""
    def __init__(self, groups):
        widths = {body.width for group in groups for body in group}
        self.levels = {width: defaultdict(list) for width in sorted(widths)}

    def insert(self, index, body):
        for width, cells in self.levels.items():
            if width >= body.width:
                for cell in body.cells(width):
                    cells[cell, width == body.width].append(index)

    def query(self, body):
        hits = set()
        for width, cells in self.levels.items():
            if width >= body.width:
                for cell in body.cells(width):
                    hits.update(cells.get((cell, True), ()))
                    if width == body.width:
                        hits.update(cells.get((cell, False), ()))
        return sorted(hits)


def _named(meshes):
    if (not isinstance(meshes, Mapping) or not meshes
            or any(not isinstance(key, str) or not key.strip() for key in meshes)):
        raise ValueError('Expected a nonempty mapping of named meshes')
    return meshes.items()


def _pairs(pairs, names):
    result = set()
    for pair in pairs:
        if isinstance(pair, str):
            raise ValueError('Expected a pair of names')
        a, b = pair
        if a == b or a not in names or b not in names:
            raise ValueError(f'Expected distinct known parts: {a}, {b}')
        result.add(tuple(sorted((a, b))))
    return result


def _choose(groups, fixed, allowed):
    """Only publish occupants to the grid once every member is clear."""
    if not groups:
        raise ValueError('Expected at least one candidate group')
    bundles = (bundle for group in [*groups, [fixed]] for bundle in group)
    grid = _Grid(bundle.values() for bundle in bundles)
    placed = []
    choices = [None] * len(groups)
    rejected = []
    tests = 0

    def occupy(bundle):
        for name, body in bundle.items():
            grid.insert(len(placed), body)
            placed.append((name, body))

    def blocker(bundle):
        nonlocal tests
        for name, body in bundle.items():
            for index in grid.query(body):
                other_name, other = placed[index]
                if tuple(sorted((name, other_name))) in allowed or not body.overlaps(other):
                    continue
                tests += 1
                if body.tree().overlap(other.tree()):
                    return name, other_name
        return None

    occupy(fixed)
    for i, group in enumerate(groups):
        if not group:
            raise ValueError(f'Group {i} has no candidates')
        for j, bundle in enumerate(group):
            hit = blocker(bundle)
            if hit is None:
                occupy(bundle)
                choices[i] = j
                break
            rejected.append(dict(group=i, candidate=j, part=hit[0], blocker=hit[1]))
    return dict(choices=choices, rejected=rejected, bvhTests=tests)


@operator('l2.avoid')
def avoid(groups, *, allow=()):
    """Select the first viable mesh per group, reporting each blocked attempt."""
    inventory = []
    for i, group in enumerate(groups):
        bodies = []
        for j, candidate in enumerate(group):
            try:
                vertices, faces = candidate
                bodies.append({i: _Body(vertices, faces)})
            except (TypeError, ValueError) as error:
                raise ValueError(f'Group {i}, candidate {j}: {error}') from error
        inventory.append(bodies)
    allowed = set()
    for pair in allow:
        a, b = _indices(pair, len(inventory))
        allowed.add((min(a, b), max(a, b)))
    result = _choose(inventory, {}, allowed)
    result['rejected'] = [(r['group'], r['candidate'], r['blocker']) for r in result['rejected']]
    return result


@operator('l2.avoid_sets')
def avoid_sets(groups, *, fixed=None, allow=()):
    """Select whole candidates against fixed and previously placed collision surfaces."""
    owner = {}

    def bundle(meshes, index):
        result = {}
        for name, mesh in _named(meshes):
            if owner.setdefault(name, index) != index:
                raise ValueError(f'Part {name!r} belongs to multiple groups')
            try:
                result[name] = _Body(*mesh)
            except (TypeError, ValueError) as error:
                raise ValueError(f'Part {name!r}: {error}') from error
        return result

    obstacles = {} if fixed is None or (isinstance(fixed, Mapping) and not fixed) else bundle(fixed, None)
    inventory = []
    for i, group in enumerate(groups):
        options = []
        for j, candidate in enumerate(group):
            try:
                options.append(bundle(candidate, i))
            except ValueError as error:
                raise ValueError(f'Group {i}, candidate {j}: {error}') from error
        inventory.append(options)
    allowed = _pairs(allow, owner)
    for a, b in allowed:
        if owner[a] == owner[b]:
            raise ValueError(f'Parts {a!r}, {b!r} are never tested against each other')
    return _choose(inventory, obstacles, allowed)
