"""Open curve sampling, variable sections and attachment frames. See COMPONENT_CURVES.md."""
from numbers import Integral

import numpy as np

from sculpt.forms import _finite, loft
from sculpt.trace import operator
from structure.paths import _arc_knots, _path, _section, _sweep_rings
from structure.placement import _Body


def _count(value, minimum, name):
    if isinstance(value, bool) or not isinstance(value, Integral) or value < minimum:
        raise ValueError(f'Expected integer {name} >= {minimum}')
    return int(value)


def _bezier(controls, parameters):
    # sweep/math_kernel.mjs createBezierEvaluator, in segment units.
    spans = (len(controls) - 1) // 3
    index = np.minimum(parameters.astype(int), spans - 1)
    a, b, c, d = (controls[3*index + i] for i in range(4))
    t = (parameters - index)[:, None]
    u = 1-t
    return a*(u*u*u) + b*(3*u*u*t) + c*(3*u*t*t) + d*(t*t*t)


def _sample(path, pathType, steps, samplingType, resolution):
    controls = _finite(path)
    if controls.ndim != 2 or controls.shape[1] not in (2, 3) or len(controls) < 2:
        raise ValueError('Expected an open path of 2D or 3D points')
    if controls.shape[1] == 2:
        controls = np.column_stack((controls, np.zeros(len(controls))))
    if samplingType not in ('parameter', 'arcLength'):
        raise ValueError('Expected parameter or arcLength sampling')
    if resolution is not None and (pathType != 'CubicBezier' or samplingType != 'arcLength'):
        raise ValueError('Resolution applies only to cubic arcLength sampling')

    if pathType == 'Polyline':
        points, directions, lengths = _path(controls)
        if steps is None and samplingType == 'parameter':
            return points.copy(), directions
        spans = len(points)-1
        count = spans if steps is None else _count(steps, 1, 'steps')
        grid = np.linspace(0, 1, count+1)
        knots = _arc_knots(lengths) if samplingType == 'arcLength' else np.linspace(0, 1, spans+1)
        sampled = np.column_stack([np.interp(grid, knots, axis) for axis in points.T])
    elif pathType == 'CubicBezier':
        spans, extra = divmod(len(controls)-1, 3)
        if extra or not spans:
            raise ValueError('Expected 3n+1 cubic Bezier control points')
        stationary = np.all(controls[1:] == controls[:-1], axis=1).reshape(spans, 3).all(axis=1)
        if stationary.any():
            raise ValueError(f'Constant cubic segment {np.flatnonzero(stationary)[0]}')
        count = 32*spans if steps is None else _count(steps, 1, 'steps')
        if samplingType == 'arcLength':
            # buildArcLengthTable with a single continuous parameter across shared endpoints.
            density = 96 if resolution is None else _count(resolution, 2, 'resolution')
            table = np.arange(spans*density+1) / density
            lengths = np.hypot.reduce(np.diff(_bezier(controls, table), axis=0), axis=1)
            parameters = np.interp(np.linspace(0, 1, count+1), _arc_knots(lengths), table)
        else:
            parameters = np.linspace(0, spans, count+1)
        sampled = _bezier(controls, parameters)
    else:
        raise ValueError('Expected CubicBezier or Polyline path')
    points, directions, _ = _path(sampled)
    return points, directions


def sample_curve(path, *, pathType='CubicBezier', steps=None, samplingType='parameter',
                 resolution=None):
    """Return ordered 2D or 3D positions including both endpoints."""
    controls = _finite(path)
    points, _ = _sample(controls, pathType, steps, samplingType, resolution)
    return points[:, :controls.shape[1]]


def _field(value, name, grid):
    data = _finite(value)
    if data.ndim == 2 and data.shape[1] == 2 and len(data) >= 2:
        keys, samples = data.T
        if keys[0] != 0 or keys[-1] != 1 or (np.diff(keys) <= 0).any():
            raise ValueError(f'Expected strictly increasing {name} keys from 0 to 1')
        values = np.interp(grid, keys, samples)
    elif data.shape in ((), grid.shape):
        samples = data
        values = np.broadcast_to(data, grid.shape)
    else:
        raise ValueError(f'Expected scalar, per-ring values or (fraction, value) keys for {name}')
    if name != 'twist' and (samples <= 0).any():
        raise ValueError(f'Expected positive {name}')
    return _finite(values)


def _check_bands(rings, directions, tangents, angle):
    # detectSelfIntersection: every profile point must advance along the chord.
    turn = np.sum(tangents[:-1]*tangents[1:], axis=1)
    bad = np.flatnonzero((turn < 0) | (abs(np.diff(angle)) >= np.pi))
    if len(bad):
        raise ValueError(f'Under-sampled turn or twist at segment {bad[0]}')
    advance = np.sum(np.diff(rings, axis=0)*directions[:, None], axis=2)
    bad = np.argwhere(advance <= 0)
    if len(bad):
        band, vertex = bad[0]
        raise ValueError(f'Local fold at segment {band}, profile vertex {vertex}')


def _check_overlap(vertices, faces, sides, bands):
    def location(index):
        band, edge = divmod(index, sides)
        if band < bands:
            return f'segment {band}, profile edge {edge}'
        return 'start cap' if index == bands*sides else 'end cap'

    tree = _Body(vertices, faces).tree()
    hit = min(((a, b) for a, b in tree.overlap(tree)
               if a < b and set(faces[a]).isdisjoint(faces[b])), default=None)
    if hit:
        raise ValueError(f'Self-intersection at {location(hit[0])} and {location(hit[1])}')


@operator('l3.curve_member')
def curve_member(path, radius=None, *, width=None, height=None, pathType='CubicBezier',
                 steps=None, samplingType='parameter', resolution=None, segments=None,
                 profile=None, twist=0., normal=None, caps=True, return_info=False):
    """Sweep a scaled section, optionally returning the actual ring frames and indices."""
    if not isinstance(return_info, (bool, np.bool_)):
        raise ValueError('Expected boolean return_info')
    controls = _finite(path)
    if controls.ndim != 2 or controls.shape[1] != 3:
        raise ValueError('Expected a 3D member path')
    points, directions = _sample(controls, pathType, steps, samplingType, resolution)
    section = _section(segments, profile)
    grid = np.linspace(0, 1, len(points))
    if radius is not None and width is None and height is None:
        scale = _field(radius, 'radius', grid)[:, None]
    elif radius is None and width is not None and height is not None:
        size = np.column_stack((_field(width, 'width', grid), _field(height, 'height', grid)))
        scale = size / np.ptp(section, axis=0)
    else:
        raise ValueError('Expected radius or both width and height')
    angle = _field(twist, 'twist', grid)
    rings, tangents, x, y = _sweep_rings(points, directions, section, scale, angle, normal)
    _check_bands(rings, directions, tangents, angle)
    vertices, faces = loft(rings, caps=caps)
    _check_overlap(vertices, faces, len(section), len(points)-1)
    if not return_info:
        return vertices, faces
    c, s = np.cos(angle)[:, None], np.sin(angle)[:, None]
    frames = np.stack((c*x + s*y, c*y - s*x, tangents), axis=-1)
    indices = np.arange(len(vertices)).reshape(len(points), len(section))
    return vertices, faces, dict(positions=points, frames=frames, rings=indices)
