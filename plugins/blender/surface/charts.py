"""Local point coordinates for Blender meshes. See docs/implementation/SURFACE_CHARTS.md."""
from array import array
from bisect import bisect_right
from collections.abc import Mapping
from math import atan2, cos, hypot, isfinite, pi, sin, tau
from numbers import Real

import bpy

from sculpt.trace import operator


def _finite(x):
    if not isinstance(x, bool) and isinstance(x, Real):
        try:
            if isfinite(x):
                return float(x)
        except OverflowError:
            pass
    raise ValueError(f'Expected a finite number, got {x!r}')


def _values(xs):
    values = list(map(_finite, xs))
    if not values:
        raise ValueError('Empty coordinate field')
    return values


def _size(mesh):
    if not isinstance(mesh, bpy.types.Mesh) or mesh.is_editmode or not mesh.vertices:
        raise ValueError('Expected a nonempty Mesh outside Edit Mode')
    coords = array('f', [0.]) * (3*len(mesh.vertices))
    mesh.vertices.foreach_get('co', coords)
    if not all(map(isfinite, coords)):
        raise ValueError(f'{mesh.name}: nonfinite geometry')
    return len(mesh.vertices)


def _vector(value):
    xyz = tuple(map(_finite, value))
    if len(xyz) != 3:
        raise ValueError('Expected a 3D vector')
    return xyz


def _axis(value):
    xyz = _vector(value)
    length = _finite(hypot(*xyz))
    if not length:
        raise ValueError('Zero axis')
    return tuple(x / length for x in xyz), length


def _dot(a, b):
    return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]


def _delta(p, origin):
    return p[0]-origin[0], p[1]-origin[1], p[2]-origin[2]


@operator('mat.l3.project')
def project(mesh, axis, *, origin=(0, 0, 0)):
    _size(mesh)
    direction, _ = _axis(axis)
    origin = _vector(origin)
    return [_finite(_dot(_delta(p.co, origin), direction)) for p in mesh.vertices]


@operator('mat.l3.angle')
def angle(mesh, u, v, *, origin, center=0):
    """Ellipse parameter in [center-pi, center+pi). Axes include radii."""
    _size(mesh)
    x, width = _axis(u)
    y, height = _axis(v)
    if abs(_dot(x, y)) > 2**-23:  # One single-precision unit at 1 for native directions.
        raise ValueError('Expected perpendicular semi-axes')
    origin, center = _vector(origin), _finite(center)
    angles = []
    for p in mesh.vertices:
        d = _delta(p.co, origin)
        a, b = _finite(_dot(d, x)/width), _finite(_dot(d, y)/height)
        if a == b == 0:
            raise ValueError('Undefined angle on cylinder axis')
        angles.append(center + ((atan2(b, a) - center + pi) % tau - pi))
    return angles


@operator('mat.l3.unit')
def unit(values):
    data = _values(values)
    low = min(data)
    span = _finite(max(data) - low)
    if not span:
        raise ValueError('Cannot normalize a constant field')
    return [(x-low)/span for x in data]


@operator('mat.l3.segments')
def segments(values, knots):
    """Assign integer stations and extrapolate using the adjacent end interval."""
    knots = _values(knots)
    spans = [_finite(b-a) for a, b in zip(knots, knots[1:])]
    if not spans or min(spans) <= 0:
        raise ValueError('Expected at least two strictly increasing knots')
    result = []
    for x in _values(values):
        i = min(len(spans)-1, max(0, bisect_right(knots, x)-1))
        result.append(_finite(i + (x-knots[i])/spans[i]))
    return result


def _grid(mesh, rows, cols, minimum, *, layers, extra):
    if type(rows) is not int or type(cols) is not int or rows < minimum[0] or cols < minimum[1]:
        raise ValueError('Invalid grid dimensions')
    size = layers*rows*cols + extra
    if _size(mesh) != size:
        raise ValueError(f'{mesh.name}: expected {size} vertices')


def _cycle(face):
    """Ignore winding and starting corner while preserving cyclic adjacency."""
    i = face.index(min(face))
    f = face[i:] + face[:i]
    return f if f[1] < f[-1] else (f[0],) + f[:0:-1]


def _topology(mesh, faces):
    expected = {_cycle(f) for f in faces}
    edges = {tuple(sorted((a, b))) for f in expected for a, b in zip(f, f[1:]+f[:1])}
    if len(mesh.edges) != len(edges) or len(mesh.polygons) != len(expected):
        raise ValueError(f'{mesh.name}: edge or face count mismatch')
    for edge in mesh.edges:
        key = tuple(sorted(edge.vertices))
        if key not in edges:
            raise ValueError(f'{mesh.name}: unexpected edge {key}')
        edges.remove(key)
    for poly in mesh.polygons:
        face = _cycle(tuple(poly.vertices))
        if face not in expected:
            raise ValueError(f'{mesh.name}: unexpected face {face}')
        expected.remove(face)


def _sheet_faces(rows, cols, tip):
    end = rows * cols
    count = end + tip
    for offset in (0, count):
        for r in range(rows-1):
            for c in range(cols-1):
                i = offset + r*cols + c
                yield i, i+1, i+1+cols, i+cols
        if tip:
            for i in range(offset+end-cols, offset+end-1):
                yield i, i+1, offset+end
    rim = list(range(cols)) + list(range(2*cols-1, end, cols))
    rim.extend([end] if tip else range(end-2, end-cols, -1))
    rim.extend(range(end-cols, 0, -cols))
    for a, b in zip(rim, rim[1:]+rim[:1]):
        yield a, b, b+count, a+count


@operator('mat.l3.sheet')
def sheet(mesh, rows, cols, *, tip=False):
    """Paired row-major grids joined around their complete perimeter."""
    if type(tip) is not bool:
        raise ValueError('Expected a boolean tip')
    _grid(mesh, rows, cols, (2, 2), layers=2, extra=2*tip)
    _topology(mesh, _sheet_faces(rows, cols, tip))
    count = rows*cols + tip
    along = [r/(rows-1+tip) for r in range(rows) for _ in range(cols)]
    across = [2*c/(cols-1)-1 for c in range(cols)] * rows
    if tip:
        along.append(1.)
        across.append(0.)
    return along*2, across*2, [0.]*count + [1.]*count


def _ring_faces(rows, cols):
    last = (rows-1)*cols
    for c in range(cols):
        a, b = c+1, (c+1)%cols+1
        yield 0, a, b
        for i in range(0, last, cols):
            yield i+a, i+b, i+b+cols, i+a+cols
        yield last+a, last+b, rows*cols+1


@operator('mat.l3.rings')
def rings(mesh, rows, cols):
    """Closed rings between two poles. Preserve a twisted seam by column index."""
    _grid(mesh, rows, cols, (1, 3), layers=1, extra=2)
    _topology(mesh, _ring_faces(rows, cols))
    points = mesh.vertices
    start, end = points[0].co, points[-1].co
    axis = _delta(end, start)
    norm2 = _dot(axis, axis)
    if not norm2:
        raise ValueError('Coincident poles')
    along = [_dot(_delta(p.co, start), axis)/norm2 for p in points]
    angles = [tau*c/cols for c in range(cols)]
    return (along, [0.] + list(map(cos, angles))*rows + [0.],
            [0.] + list(map(sin, angles))*rows + [0.])


@operator('mat.l3.write')
def write(mesh, fields):
    """Preflight all fields, then add public FLOAT/POINT attributes as one batch."""
    n = _size(mesh)
    attrs = mesh.attributes
    batch = {}
    for name, values in fields.items() if isinstance(fields, Mapping) else fields:
        if (not isinstance(name, str) or not name.strip() or name.startswith('.')
                or '\0' in name or len(name.encode('utf-8')) > 63):
            raise ValueError(f'Invalid public attribute name {name!r}')
        if name in batch or attrs.get(name) is not None:
            raise ValueError(f'{mesh.name}: duplicate attribute {name}')
        if isinstance(values, Real):
            data = array('f', [_finite(values)]) * n
        else:
            data = array('f', map(_finite, values))
        if len(data) != n or not all(map(isfinite, data)):
            raise ValueError(f'{name}: expected {n} finite float32 values')
        batch[name] = data
    if not batch:
        raise ValueError('Empty attribute batch')
    created = []
    try:
        for name, data in batch.items():
            attr = attrs.new(name, 'FLOAT', 'POINT')
            created.append(attr.name)
            if attr.name != name:
                raise ValueError(f'Blender renamed {name!r} to {attr.name!r}')
            attr.data.foreach_set('value', data)
    except Exception:
        for name in reversed(created):
            attrs.remove(attrs[name])
        raise
