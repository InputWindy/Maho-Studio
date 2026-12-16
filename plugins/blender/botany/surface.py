"""Parametric sections, shared UV charts and closed two-sided tapered surfaces."""
import bpy
import numpy as np

from .trace import operator


def _integer(value):
    return isinstance(value, (int, np.integer)) and not isinstance(value, bool)


def _indices(indices, size):
    indices = list(indices)
    if any(not _integer(i) or not 0 <= i < size for i in indices):
        raise ValueError('Index outside the sampled domain')
    return indices


@operator('section')
def section(stations, values, v, *, flat=(), linear=()):
    """Shape-preserving cubic Hermite interpolation with optional linear spans."""
    x = np.asarray(stations, dtype=np.float64)
    r = np.asarray(values, dtype=np.float64)
    v = np.asarray(v)
    if (x.ndim != 1 or len(x) < 2 or r.shape != x.shape or not np.isfinite(x).all()
            or not np.isfinite(r).all() or np.any(np.diff(x) <= 0)):
        raise ValueError('Expected increasing stations with one finite value each')
    if not np.isfinite(v).all() or np.any((v < x[0]) | (v > x[-1])):
        raise ValueError('Query outside section')
    d = np.diff(r)/np.diff(x)
    harmonic = np.divide(2*d[:-1]*d[1:], d[:-1]+d[1:], out=np.zeros_like(d[1:]),
                         where=d[1:]*d[:-1]>0)
    slope = np.r_[d[0], harmonic, d[-1]]
    slope[_indices(flat, len(x))] = 0
    i = np.minimum(len(d)-1, x.searchsorted(v, side='right')-1)
    h = x[i+1]-x[i]
    t = (v-x[i])/h
    smooth = (r[i]*(1+2*t)+slope[i]*h*t)*(1-t)**2 + (r[i+1]*(3-2*t)-slope[i+1]*h*(1-t))*t*t
    spans = _indices(linear, len(d))
    if spans:
        smooth = np.where(np.isin(i, spans), r[i]+t*(r[i+1]-r[i]), smooth)
    # A constant span is exact, including non-dyadic query positions.
    return np.where(d[i] == 0, r[i], smooth)


@operator('chart')
def chart(u, v, project, *, with_uv=False):
    """Project sparse texture axes or dense samples, optionally pairing each point with its UV."""
    u, v = np.asarray(u), np.asarray(v)
    for axis in (u, v):
        if not axis.size or not np.isfinite(axis).all() or np.any((axis < 0) | (axis > 1)):
            raise ValueError('Expected UV coordinates in the unit square')
    shape = np.broadcast_shapes(u.shape, v.shape)
    x, y = (np.broadcast_to(value, shape) for value in project(u, v))
    if not np.isfinite(x).all() or not np.isfinite(y).all():
        raise ValueError('Non-finite surface projection')
    if with_uv:
        return x, y, np.stack(np.broadcast_arrays(u, v), axis=-1)
    return x, y


@operator('lod')
def lod(rails, budget, *, anchors=()):
    """Greedy constrained Douglas-Peucker over aligned paths. Return sorted row indices."""
    rails = np.asarray(rails, dtype=np.float64)
    if rails.ndim != 3 or len(rails) < 2 or not rails.size or not np.isfinite(rails).all():
        raise ValueError('Expected finite rows by paths by dimensions')
    keep = np.zeros(len(rails), dtype=bool)
    keep[[0, -1, *_indices(anchors, len(rails))]] = True
    if not _integer(budget) or budget < keep.sum():
        raise ValueError('Row budget cannot retain mandatory samples')
    errors = np.zeros(len(rails))

    def score(i, j):
        delta = rails[i+1:j]-rails[i]
        span = rails[j]-rails[i]
        length2 = (span*span).sum(1)
        # A closed or stationary rail has point distance on this interval.
        dot = (delta*span).sum(2)
        t = np.clip(np.divide(dot, length2, out=np.zeros_like(dot), where=length2>0), 0., 1.)
        residual = delta - t[:, :, None]*span
        errors[i+1:j] = (residual*residual).sum(2).max(1)

    fixed = np.flatnonzero(keep)
    for a, b in zip(fixed, fixed[1:]):
        score(a, b)
    while keep.sum() < min(len(rails), budget):
        k = np.argmax(np.where(keep, -1., errors))
        keep[k] = True
        fixed = np.flatnonzero(keep)
        j = fixed.searchsorted(k)
        score(fixed[j-1], k)
        score(k, fixed[j+1])
    return np.flatnonzero(keep)


def _array(data, shape, *, uv=False):
    a = np.asarray(data, dtype=np.float64)
    if a.shape != shape or not np.isfinite(a).all():
        raise ValueError(f'Expected finite array of shape {shape}')
    if uv and np.any((a < 0) | (a > 1)):
        raise ValueError('UV outside the unit square')
    return a


def _check_triangles(result):
    # Inspect the actual float32 upload and Blender's quad tessellation.
    triangles = np.empty((len(result.loop_triangles), 3), np.int32)
    xyz = np.empty((len(result.vertices), 3), np.float32)
    uv = np.empty((len(result.loops), 2), np.float32)
    result.vertices.foreach_get('co', xyz.ravel())
    result.uv_layers['LeafUV'].data.foreach_get('uv', uv.ravel())
    result.loop_triangles.foreach_get('vertices', triangles.ravel())
    a, b, c = xyz.astype(np.float64)[triangles.T]
    if not np.isfinite(xyz).all() or np.any((np.cross(b-a, c-a) == 0).all(1)):
        raise ValueError('Degenerate surface triangle')
    result.loop_triangles.foreach_get('loops', triangles.ravel())
    a, b, c = uv.astype(np.float64)[triangles.T]
    dx, dy = (b-a).T
    ex, ey = (c-a).T
    if np.any(dx*ey == dy*ex):
        raise ValueError('Degenerate UV triangle')


@operator('mesh')
def mesh(name, top, bottom, uv, columns, *, materials=(), units_per_metre=1,
         edge_uv=.005, stem=(), cap_center=None, cap_uv=None, stem_slot=0):
    """Close two row-major grids sharing UV and ending in one tip each."""
    n = columns
    count = len(top)
    if not _integer(n) or n < 2 or count <= n or (count-1) % n:
        raise ValueError('Expected complete rows followed by one tip')
    if not np.isfinite(units_per_metre) or units_per_metre <= 0 or not 0 < edge_uv <= 1:
        raise ValueError('Invalid unit scale or edge UV width')
    if not _integer(stem_slot) or not 0 <= stem_slot < max(1, len(materials)):
        raise ValueError('Invalid material slot')
    top = _array(top, (count, 3))
    bottom = _array(bottom, (count, 3))
    coords = _array(uv, (count, 2), uv=True)
    if np.any((top == bottom).all(axis=1)):
        raise ValueError('Coincident skins')
    m = 2*n
    rings = [_array(row, (m, 3)) for row in stem]
    root = rings[0] if rings else np.vstack((top[:n], bottom[:n][::-1]))
    center = root.mean(0) if cap_center is None else _array(cap_center, (3,))
    if cap_uv is None:
        t = np.linspace(0., 1., n)
        cap_uv = np.column_stack((np.r_[t, t[::-1]], np.repeat([1., 0.], n)))
    cap = _array(cap_uv, (m, 2), uv=True)
    vertices = np.vstack([top, bottom]).tolist()
    faces, loops, signs, slots = [], [], [], []

    def add(indices, mapping, side=1, slot=0):
        faces.append(indices)
        loops.extend(mapping)
        slots.append(slot)
        signs.append(side)

    for i in range(count-1):
        if i%n < n-1:
            q = [i, i+1, i+n+1, i+n] if i+n < count-1 else [i, i+1, count-1]
            for tri in ([q] if len(q)==3 else [q[:3], [q[0], q[2], q[3]]]):
                add(tri, coords[tri])
                add([j+count for j in tri[::-1]], coords[tri[::-1]], -1)
        if i%n in (0, n-1):
            j = min(i+n, count-1)
            a, b = coords[i, 1], coords[j, 1]
            q = [i, j, j+count, i+count]
            c = [(0, a), (0, b), (edge_uv, b), (edge_uv, a)]
            if i%n:
                q.reverse()
                c = [(1-u, v) for u, v in reversed(c)]
            add(q, c)

    # Traverse each ring in the same order: upper row then reversed lower row.
    centre = len(vertices)
    vertices.append(center)
    first = list(range(n))+list(range(count, count+n))[::-1]
    bands = []
    for ring in rings:
        bands.append(list(range(len(vertices), len(vertices)+m)))
        vertices.extend(ring)
    bands.append(first)
    for j, row in enumerate(bands[:max(1, len(rings))]):
        for k in range(m):
            l = (k+1)%m
            if not j:
                add([row[l], row[k], centre], [cap[l], cap[k], (.5, .5)], 1, stem_slot)
            if rings:
                nxt = bands[j+1]
                a, b = k/m, (k+1)/m
                h, g = j/len(rings), (j+1)/len(rings)
                add([row[k], row[l], nxt[l], nxt[k]], [(a,h), (b,h), (b,g), (a,g)], 1, stem_slot)

    result = bpy.data.meshes.new(name)
    try:
        result.from_pydata((np.array(vertices)/units_per_metre).tolist(), [], faces)
        for mat in materials:
            result.materials.append(mat)
        result.polygons.foreach_set('material_index', np.array(slots, np.int32))
        result.polygons.foreach_set('use_smooth', np.ones(len(slots), np.bool_))
        result.uv_layers.new(name='LeafUV').data.foreach_set('uv', np.asarray(loops, np.float32).ravel())
        result.attributes.new('BladeShell', 'FLOAT', 'FACE').data.foreach_set('value', np.array(signs, np.float32))
        result.update()
        if result.validate(verbose=True):
            raise ValueError('Malformed surface')
        _check_triangles(result)
        return result
    except Exception:
        bpy.data.meshes.remove(result)
        raise
