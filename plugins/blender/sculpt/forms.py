"""Indexed surface construction in the caller's coordinate frame."""
from numbers import Integral

import numpy as np

from .trace import operator


def _finite(value):
    a = np.asarray(value)
    if not (np.issubdtype(a.dtype, np.integer) or np.issubdtype(a.dtype, np.floating)):
        raise ValueError('Expected real numbers')
    a = a.astype(float, copy=False)
    if not np.isfinite(a).all():
        raise ValueError('Expected finite coordinates or parameters')
    return a


def _vector(value):
    a = _finite(value)
    if a.shape != (3,):
        raise ValueError('Expected a three-dimensional vector')
    return a


def _unit(vectors):
    scale = np.max(np.abs(vectors), axis=-1, keepdims=True)
    if not np.isfinite(scale).all() or (scale == 0).any():
        raise ValueError('Undefined direction or zero area')
    scaled = vectors / scale
    return scaled / np.linalg.norm(scaled, axis=-1, keepdims=True)


def _dot(a, b):
    return np.sum(a * b, axis=-1)


def _areas(points):
    # Newell area vectors, translated locally to avoid large world coordinates.
    p = points - points[..., :1, :]
    return np.cross(p[..., 1:-1, :], p[..., 2:, :]).sum(axis=-2)


def _sections(rows, caps, closed=False, reverse=False):
    """Bridge regular rings and single-point end sections, then orient solids."""
    if not all(isinstance(flag, (bool, np.bool_)) for flag in (caps, closed)):
        raise ValueError('Expected boolean cap and closure flags')
    vertices = _finite(np.concatenate(rows))
    rings = []
    start = 0
    for row in rows:
        rings.append(tuple(range(start, start + len(row))))
        start += len(row)
    faces = []
    for a, b in zip(rings, rings[1:] + (rings[:1] if closed else [])):
        n = max(len(a), len(b))
        for i in range(n):
            j = (i + 1) % n
            if len(a) == 1:
                faces.append((a[0], b[j], b[i]))
            elif len(b) == 1:
                faces.append((a[i], a[j], b[0]))
            else:
                faces.append((a[i], a[j], b[j], b[i]))
    side_count = len(faces)
    if caps and not closed:
        if len(rings[0]) > 1:
            faces.append(rings[0][::-1])
        if len(rings[-1]) > 1:
            faces.append(rings[-1])

    # Sum oriented tetrahedra using the same fan for all polygons.
    triangles = [(f[0], f[i], f[i + 1]) for f in faces for i in range(1, len(f)-1)]
    a, b, c = (vertices[triangles] - vertices[0]).transpose(1, 0, 2)
    areas = np.cross(b - a, c - a)
    starts = np.cumsum([0] + [len(f)-2 for f in faces[:-1]])
    _unit(np.add.reduceat(areas, starts))
    side_end = starts[side_count] if side_count < len(starts) else len(areas)
    if np.any(np.all(areas[:side_end] == 0, axis=1)):
        raise ValueError('Collapsed side triangle')
    if closed or caps or len(rings[0]) == len(rings[-1]) == 1:
        signed = _dot(a, areas).sum()
        if not np.isfinite(signed) or signed == 0:
            raise ValueError('Sections enclose no measurable volume')
        reverse = signed < 0
    if reverse:
        faces = [face[::-1] for face in faces]
    return vertices.tolist(), faces


def _rings(value):
    rows = _finite(value)
    if rows.ndim != 3 or rows.shape[1] < 3 or rows.shape[2] != 3:
        raise ValueError('Expected equally sampled 3D rings of at least three points')
    if any(len(set(map(tuple, row))) != len(row) for row in rows):
        raise ValueError('Repeated point in ring')
    return rows, _unit(_areas(rows))


@operator('loft')
def loft(rings, *, caps=True):
    """Connect corresponding points of successive closed rings."""
    rows, normals = _rings(rings)
    if len(rows) < 2:
        raise ValueError('At least two sections required')
    if (_dot(normals[:-1], normals[1:]) < 0).any():
        raise ValueError('Inconsistent winding or under-sampled turn between sections')
    return _sections(rows, caps)


@operator('extrude')
def extrude(polygon, vector, *, caps=True):
    """Translate a planar polygon along a non-tangent vector."""
    (base,), (normal,) = _rings([polygon])
    delta = _vector(vector)
    scale = np.max(np.abs(base))
    tolerance = np.finfo(float).eps * len(base)
    if np.max(np.abs((base - base[0]) @ normal)) > scale * tolerance:
        raise ValueError('Expected a planar polygon')
    alignment = normal @ _unit(delta)
    if abs(alignment) <= tolerance:
        raise ValueError('Extrusion must leave the polygon plane')
    return _sections([base, base + delta], caps, reverse=alignment < 0)


@operator('revolve')
def revolve(profile, segments=64, *, origin=(0, 0, 0), axis=(0, 0, 1),
            caps=True, closed=False):
    """Sweep (radius, height) pairs once around an oriented line."""
    rz = _finite(profile)
    if not isinstance(segments, Integral) or segments < 3:
        raise ValueError('At least three angular segments required')
    if rz.ndim != 2 or rz.shape[1] != 2 or len(rz) < (3 if closed else 2):
        raise ValueError('Expected a sequence of radius and height pairs')
    radii = rz[:, 0]
    if (radii < 0).any() or not radii.any() or (radii[1:-1] == 0).any():
        raise ValueError('Only end points may lie on the axis, radii must be nonnegative')
    if (closed and (radii == 0).any()) or len(set(map(tuple, rz))) != len(rz):
        raise ValueError('Repeated profile point or pole on cyclic profile')
    origin = _vector(origin)
    z = _unit(_vector(axis))
    seed = np.eye(3)[np.argmin(abs(z))]
    y = _unit(np.cross(z, seed))
    x = np.cross(y, z)
    angles = np.arange(segments)[:, None] * (2 * np.pi / segments)
    circle = x * np.cos(angles) + y * np.sin(angles)
    rows = [origin + h*z + r*(circle if r else circle[:1]) for r, h in rz]
    return _sections(rows, caps, closed)


def _face(face, count):
    f = tuple(face)
    if len(f) not in (3, 4):
        raise ValueError('Expected triangles or quads')
    for i in f:
        if not isinstance(i, Integral) or isinstance(i, bool) or not 0 <= i < count:
            raise ValueError('Invalid surface index')
    if len(set(f)) != len(f):
        raise ValueError('Expected distinct indices')
    return tuple(map(int, f))


def _boundary(faces, count):
    # At each vertex each outgoing edge maps to the preceding neighbour.
    # Walking these links must give exactly one chain (rim) or cycle (interior).
    links = [{} for _ in range(count)]
    for f in faces:
        for k, i in enumerate(f):
            j = f[(k+1) % len(f)]
            if j in links[i]:
                raise ValueError('Duplicate directed edge or inconsistent winding')
            links[i][j] = f[k-1]

    rim = []
    for i, fan in enumerate(links):
        if not fan:
            raise ValueError('Unused surface vertex')
        ends = fan.keys() - set(fan.values())
        if len(ends) > 1:
            raise ValueError('Multiple boundaries at one vertex')
        start = next(iter(ends or fan))
        if ends:
            rim.append((i, start))
        seen = set()
        j = start
        while j in fan and j not in seen:
            seen.add(j)
            j = fan[j]
        if len(seen) != len(fan) or (j in seen and (ends or j != start)):
            raise ValueError('Disconnected or branching vertex fan')

    pending = [a for a, b in rim]
    reached = set(pending)
    while pending:
        for neighbor in links[pending.pop()]:
            if neighbor not in reached:
                reached.add(neighbor)
                pending.append(neighbor)
    if len(reached) != count:
        raise ValueError('Every component must have an open boundary')
    return rim


@operator('thicken')
def thicken(vertices, faces, thickness, *, normals=None, offset=0.0):
    """Offset an oriented open surface and seal all boundary loops."""
    points = _finite(vertices)
    if points.ndim != 2 or points.shape[1] != 3 or len(points) < 3:
        raise ValueError('Expected three-dimensional surface points')
    n = len(points)
    width = _finite(thickness)
    shift = _finite(offset)
    if width.shape not in ((), (n,)) or (width <= 0).any():
        raise ValueError('Thickness must be positive and scalar or per vertex')
    if shift.ndim or abs(shift) > 1:
        raise ValueError('Offset must lie in [-1, 1]')
    faces = [_face(f, n) for f in faces]
    rim = _boundary(faces, n)
    # Repeat the last corner of triangles only for batched area evaluation.
    corners = np.array([f if len(f) == 4 else (*f, f[-1]) for f in faces], dtype=int)
    areas = _areas(points[corners])
    unit = _unit(areas)
    quads = corners[:, 2] != corners[:, 3]
    if normals is None:
        direction = np.zeros_like(points)
        np.add.at(direction, corners[:, :3], areas[:, None, :])
        np.add.at(direction, corners[quads, 3], areas[quads])
    else:
        direction = _finite(normals)
        if direction.shape not in ((3,), points.shape):
            raise ValueError('Expected one direction or a direction per vertex')
        direction = np.broadcast_to(direction, points.shape)
    direction = _unit(direction)
    if (_dot(direction[corners], unit[:, None, :]) <= 0).any():
        raise ValueError('Offset direction must point out of every incident face')
    step = direction * width[..., None] / 2
    top = _finite(points + (shift + 1)*step)
    bottom = _finite(points + (shift - 1)*step)
    # For quads compare every corner, covering both possible triangulations.
    def turns(layer):
        q = layer[corners[quads]]
        edges = np.roll(q, -1, axis=1) - q
        return np.sign(_dot(np.cross(edges, np.roll(edges, -1, axis=1)), unit[quads, None]))

    original = turns(points)
    if (original == 0).any():
        raise ValueError('Degenerate surface corner')
    for layer in (top, bottom):
        if ((_dot(_areas(layer[corners]), unit) <= 0).any()
                or (turns(layer) != original).any()):
            raise ValueError('Thickness collapses or reverses an offset face')
    vertices = np.vstack((top, bottom))
    walls = [(a, a+n, b+n, b) for a, b in rim]
    _unit(_areas(vertices[walls]))
    back = [tuple(n+i for i in reversed(f)) for f in faces]
    return vertices.tolist(), faces + back + walls
