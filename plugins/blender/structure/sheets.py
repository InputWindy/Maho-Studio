"""Parametric mid-surfaces and radial instance frames. See STRUCTURE_SHEETS.md."""
import numpy as np

from sculpt import deform, fields, forms
from sculpt.trace import operator


def _count(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or value < 1:
        raise ValueError(f'{name} must be a positive integer')
    return int(value)


def _samples(value, name, *coordinates):
    data = value(*coordinates) if callable(value) else value
    return np.broadcast_to(deform._real(data, name), coordinates[0].shape)


def _grid_faces(width, points, depth, length, angle):
    # A zero-width end row contributes one vertex shared by a fan.
    poles = width == 0
    if any((field[poles] != field[poles, :1]).any() for field in (points, depth)):
        raise ValueError('A zero-width pole needs a single position and thickness')
    keep = np.ones(depth.shape, dtype=bool)
    keep[poles, 1:] = False
    ids = keep.cumsum().reshape(keep.shape) - 1
    cells = np.stack((ids[:-1, :-1], ids[1:, :-1],
                      ids[1:, 1:], ids[:-1, 1:]), axis=-1).reshape(-1, 4)
    corners = points[keep][cells]
    run = np.clip(corners[:, :, 0], 0, length)
    if (np.ptp(run, axis=1) / length * angle >= np.pi).any():
        raise ValueError('A cell spans at least half a turn; increase sampling')
    # Positive projected turns check both diagonals, omitting zero edges at poles.
    edges = np.roll(corners, -1, axis=1) - corners
    turns = np.cross(edges, np.roll(edges, -1, axis=1))[:, :, 2]
    real = cells != np.roll(cells, -1, axis=1)
    if not (turns[real & np.roll(real, -1, axis=1)] > 0).all():
        raise ValueError('Outline collapses or folds a cell in the XY plane')
    return keep, ids, [tuple(dict.fromkeys(cell)) for cell in cells.tolist()]


@operator('l2.sheet')
def sheet(length, width, thickness, *, segments=(32, 16), cup=0, ridges=(),
          relief=0, outline=None, bend=0, twist=0, return_info=False):
    """Build a closed sheet along X with full width along Y and relief along Z."""
    if not isinstance(return_info, (bool, np.bool_)):
        raise ValueError('Expected boolean return_info')
    length = deform._real(length, 'length', ()).item()
    if length <= 0:
        raise ValueError('Expected positive sheet length')
    bend = deform._real(bend, 'bend', ()).item()
    twist = deform._real(twist, 'twist', ()).item()
    nx, ny = (_count(n, 'segments') for n in segments)
    rows = np.linspace(0, 1, nx+1)
    rows.flags.writeable = False
    w = _samples(width, 'width', rows)
    if (w < 0).any() or (w[1:-1] == 0).any() or not w.any():
        raise ValueError('Width must be positive except at either end')
    t, u = np.meshgrid(rows, np.linspace(-1, 1, ny+1), indexing='ij')
    u[w == 0] = 0
    t.flags.writeable = u.flags.writeable = False
    x, y = length*t, w[:, None]*u/2
    if outline is not None:
        dx, dy = outline(t, u)
        x += deform._real(dx, 'dx')
        y += deform._real(dy, 'dy')
    height = _samples(cup, 'cup', rows)[:, None] * u*u
    for center, radius, amount in ridges:
        height += fields.ridge(u - _samples(center, 'center', rows)[:, None],
                               _samples(radius, 'radius', rows)[:, None],
                               _samples(amount, 'amount', rows)[:, None])
    height += _samples(relief, 'relief', t, u)
    depth = _samples(thickness, 'thickness', t, u)
    if (depth <= 0).any():
        raise ValueError('Thickness must be positive')
    surface = np.stack((x, y, height), axis=-1)
    keep, ids, faces = _grid_faces(w, surface, depth, length, max(abs(bend), abs(twist)))
    points = surface[keep]
    region = (0, length)
    if twist:
        points = deform.twist(points, twist, axis=(1, 0, 0), region=region)
    if bend:
        # Inside the bend region the longitudinal scale is 1 - z * angle / length.
        active = (points[:, 0] >= 0) & (points[:, 0] <= length)
        if (points[active, 2] * bend >= length).any():
            raise ValueError('Surface reaches or crosses the bend axis')
        points = deform.bend(points, bend, axis=(1, 0, 0), direction=(0, 0, 1), region=region)
    vertices, polygons = forms.thicken(points, faces, depth[keep])
    if not return_info:
        return vertices, polygons

    # thicken appends one wall (a, a+n, b+n, b) for every oriented rim edge.
    walls = np.asarray(polygons[2*len(faces):])
    n = len(points)
    row, column = np.nonzero(keep)
    info = dict(front=ids, back=ids+n, boundary=walls[:, [0, 3]],
                row=np.tile(row, 2), column=np.tile(column, 2),
                t=np.tile(t[keep], 2), u=np.tile(u[keep], 2),
                opposite=np.r_[n:2*n, :n])
    return vertices, polygons, info


@operator('l2.radial')
def radial(layers, *, origin=(0, 0, 0), axis=(0, 0, 1), reference=None):
    """Return ordered positions and right-handed column frames, one row per instance."""
    origin = deform._real(origin, 'origin', (3,))
    z = deform._unit(axis, 'axis')
    if reference is None:
        reference = np.eye(3)[np.argmin(abs(z))]
    side = np.cross(z, deform._unit(reference, 'reference'))
    norm = np.linalg.norm(side)
    if norm <= np.finfo(float).eps:
        raise ValueError('Reference must not be parallel to axis')
    x = deform._unit(np.cross(side, z), 'radial direction')
    y = np.cross(z, x)

    positions, frames = [], []
    for layer in layers:
        if (not isinstance(layer, dict) or 'count' not in layer or
                layer.keys() - {'count', 'radius', 'height', 'phase', 'elevation'}):
            raise ValueError('Expected a layer with count and optional radius, height, phase, elevation')
        count = _count(layer['count'], 'count')
        radius, height, phase, elevation = (
            deform._real(layer.get(key, 0), key, ()).item()
            for key in ('radius', 'height', 'phase', 'elevation'))
        if radius < 0:
            raise ValueError('Expected nonnegative radius')
        # Rotate the basis first so a large phase cannot swallow the angular pitch.
        start = np.cos(phase)*x + np.sin(phase)*y
        angle = np.arange(count)[:, None] * (2*np.pi/count)
        outward = np.cos(angle)*start + np.sin(angle)*np.cross(z, start)
        tangent = np.cross(z, outward)
        forward = np.cos(elevation)*outward + np.sin(elevation)*z
        positions.append(origin + height*z + radius*outward)
        frames.append(np.stack((forward, tangent, np.cross(forward, tangent)), axis=-1))
    if not positions:
        raise ValueError('Expected at least one layer')
    return deform._real(np.concatenate(positions), 'positions'), np.concatenate(frames)
