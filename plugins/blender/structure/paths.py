"""Open path constructions. See docs/implementation/STRUCTURE_PATHS.md."""
from math import cos, hypot, sin
from numbers import Integral

import numpy as np

from sculpt.forms import _finite, loft
from sculpt.trace import operator


def _path(value):
    points = _finite(value)
    if points.ndim != 2 or points.shape[1] != 3 or len(points) < 2:
        raise ValueError('Expected at least two 3D points')
    if np.array_equal(points[0], points[-1]):
        raise ValueError('Expected an open path')
    chords = np.diff(points, axis=0)
    lengths = np.hypot.reduce(chords, axis=1)
    bad = np.flatnonzero(~np.isfinite(lengths) | (lengths <= 0))
    if len(bad):
        raise ValueError(f'Expected finite nonzero length at segment {bad[0]}')
    directions = chords / lengths[:, None]
    # A retraced segment can have a nonzero central difference at the cusp.
    reversal = np.flatnonzero(np.max(abs(directions[1:] + directions[:-1]), axis=1) <= np.finfo(float).eps)
    if len(reversal):
        raise ValueError(f'Undefined path frame at reversal between segments {reversal[0]}, {reversal[0]+1}')
    return points, directions, lengths


def _unit(vector):
    size = hypot(*vector)
    if not np.isfinite(size) or size == 0:
        raise ValueError('Undefined path direction')
    return vector / size


def _project(vector, tangent):
    projected = vector - (vector @ tangent) * tangent
    if hypot(*projected) <= np.finfo(float).eps * len(tangent):
        raise ValueError('Normal must be transverse to path')
    return _unit(projected)


def _transport(normal, tangent, chord, target):
    # sweep/math_kernel.mjs doubleReflectionStep (Wang et al., 2008).
    # The first reflection plane uses the already normalized chord.
    reflected = normal - (2 * (chord @ normal)) * chord
    second = target - (tangent - (2 * (chord @ tangent)) * chord)
    squared = second @ second
    if squared > 1e-24:
        reflected -= (2 * (second @ reflected) / squared) * second
    return _project(reflected, target)


def _frames(points, directions, normal):
    tangents = np.empty_like(points)
    tangents[0], tangents[-1] = directions[0], directions[-1]
    if len(points) > 2:
        middle = points[2:] - points[:-2]
        tangents[1:-1] = middle / np.hypot.reduce(middle, axis=1)[:, None]
    if normal is None:
        # Same deterministic seed as initialNormal in the Studio sweep kernel.
        seed = np.array((0., 1., 0.) if abs(tangents[0, 2]) > .99 else (0., 0., 1.))
    else:
        seed = _finite(normal)
        if seed.shape != (3,):
            raise ValueError('Expected a 3D initial normal')
        seed = _unit(seed)
    normals = np.empty_like(points)
    normals[0] = _project(seed, tangents[0])
    for i, direction in enumerate(directions):
        normals[i+1] = _transport(normals[i], tangents[i], direction, tangents[i+1])
    return tangents, normals


def _orientation(a, b, c):
    return (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0])


def _straddles(a, b, c, d):
    u, v = _orientation(a, b, c), _orientation(a, b, d)
    return u <= 0 <= v or v <= 0 <= u


def _check_outline(section):
    points = list(map(tuple, section.tolist()))
    seen = {}
    for i, point in enumerate(points):
        if point in seen:
            raise ValueError(f'Repeated profile point at edges {seen[point]}, {i}')
        seen[point] = i
    edges = []
    for i, end in enumerate(points):
        prev, start = points[i-2], points[i-1]
        index = (i - 1) % len(points)
        if _orientation(prev, start, end) == 0 and not (min(prev, end) < start < max(prev, end)):
            raise ValueError(f'Profile doubles back at edge {index}')
        a, b = sorted((start, end))
        edges.append((a, b, min(a[1], b[1]), max(a[1], b[1]), index))
    # Sort by left endpoint. After box overlap, the two orientation tests
    # from sweep/math_kernel.mjs also detect touching and collinear edges.
    active = []
    for a, b, low, high, index in sorted(edges):
        active = [edge for edge in active if edge[1][0] >= a[0]]
        for c, d, bottom, top, other in active:
            if high < bottom or top < low or a in (c, d) or b in (c, d):
                continue
            if _straddles(a, b, c, d) and _straddles(c, d, a, b):
                first, last = sorted((index, other))
                raise ValueError(f'Self-intersecting profile at edges {first}, {last}')
        active.append((a, b, low, high, index))


def _section(segments, profile):
    if profile is not None:
        if segments is not None:
            raise ValueError('Specify either profile or segments')
        section = _finite(profile)
        if section.ndim != 2 or section.shape[1] != 2 or len(section) < 3:
            raise ValueError('Expected at least three 2D profile points')
        _check_outline(section)
        return section
    if segments is None:
        segments = 12
    if not isinstance(segments, Integral) or segments < 3:
        raise ValueError('Expected at least three angular segments')
    angles = np.arange(segments) * (2 * np.pi / segments)
    return np.column_stack((np.cos(angles), np.sin(angles)))


def _sweep_rings(points, directions, section, scale, angle, normal):
    """Use one scale column for uniform sections, two for independent X and Y."""
    tangents, x = _frames(points, directions, normal)
    y = np.cross(tangents, x)
    cosine, sine = np.cos(angle)[..., None], np.sin(angle)[..., None]
    c, s = scale * cosine, scale * sine
    basis = np.stack((c[..., :1]*x + s[..., :1]*y,
                      c[..., -1:]*y - s[..., -1:]*x), axis=1)
    rings = points[:, None, :] + section @ basis
    return rings, tangents, x, y


@operator('l2.sweep')
def sweep(path, radius, *, segments=None, profile=None, twist=0., normal=None, caps=True):
    """Loft a scaled and rotated 2D section in transported path frames."""
    points, directions, _ = _path(path)
    section = _section(segments, profile)
    scale, angle = _finite(radius), _finite(twist)
    for field in (scale, angle):
        if field.shape not in ((), (len(points),)):
            raise ValueError('Expected scalar or per-point radius and twist')
    if (scale <= 0).any():
        raise ValueError('Radius must be positive')
    rings, *_ = _sweep_rings(points, directions, section, scale[..., None], angle, normal)
    return loft(rings, caps=caps)


def _arc_knots(lengths):
    knots = np.empty(len(lengths) + 1)
    knots[0] = 0.
    np.cumsum(lengths, out=knots[1:])
    if not np.isfinite(knots[-1]) or knots[-1] <= 0:
        raise ValueError('Expected a finite positive path length')
    knots /= knots[-1]
    bad = np.flatnonzero(np.diff(knots) <= 0)
    if len(bad):
        raise ValueError(f'Indistinguishable arc lengths at segment {bad[0]}')
    return knots


def _anchor_table(parent, normal):
    points, directions, lengths = _path(parent)
    tangents, normals = _frames(points, directions, normal)
    return points, directions, tangents, normals, _arc_knots(lengths)


def _anchor(table, at):
    points, directions, tangents, normals, knots = table
    right = np.searchsorted(knots, at)
    if at == knots[right]:
        return points[right], tangents[right], normals[right]
    left = right - 1
    ratio = (at - knots[left]) / (knots[right] - knots[left])
    position = points[left] + ratio * (points[right] - points[left])
    tangent = directions[left]
    return position, tangent, _transport(normals[left], tangents[left], tangent, tangent)


def _placement(table, at, azimuth, inclination, offset):
    origin, tangent, x = _anchor(table, at)
    y = np.cross(tangent, x)
    radial = cos(azimuth)*x + sin(azimuth)*y
    side = cos(azimuth)*y - sin(azimuth)*x
    c, s = cos(inclination), sin(inclination)
    axes = np.column_stack((c*radial - s*tangent, side, c*tangent + s*radial))
    return origin + offset*radial, axes


@operator('l2.path_anchors')
def path_anchors(parent, at, *, azimuth=0., inclination=0., offset=0., normal=None):
    """Query branch positions and column frames in input order on one path."""
    fractions = np.atleast_1d(_finite(at))
    if fractions.ndim != 1 or not len(fractions) or ((fractions < 0) | (fractions > 1)).any():
        raise ValueError('Expected one or more arc-length fractions in [0, 1]')
    values = [np.broadcast_to(_finite(field), fractions.shape)
              for field in (azimuth, inclination, offset)]
    table = _anchor_table(parent, normal)
    positions = np.empty((len(fractions), 3))
    frames = np.empty((len(fractions), 3, 3))
    for i, params in enumerate(zip(fractions, *values)):
        positions[i], frames[i] = _placement(table, *params)
    return _finite(positions), frames


@operator('l2.branch')
def branch(parent, local, *, at, azimuth=0., inclination=0., offset=0., normal=None):
    """Place a local path by first point and +Z at a parent arc-length fraction."""
    for value in (at, azimuth, inclination, offset):
        if _finite(value).ndim:
            raise ValueError('Expected scalar branch parameters')
    if not 0 <= at <= 1:
        raise ValueError('Arc-length fraction must be in [0, 1]')
    origin, axes = _placement(_anchor_table(parent, normal), at, azimuth, inclination, offset)
    points, _, _ = _path(local)
    placed = (points - points[0]) @ axes.T + origin
    _path(placed)
    return placed.tolist()
