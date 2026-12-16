"""Profiles and indexed part assembly. See COMPONENT_SOLIDS.md."""
from hashlib import blake2b
import json
from numbers import Integral

import numpy as np

from sculpt.deform import _real
from sculpt.trace import operator
from structure.paths import _check_outline
from structure.placement import _polygons


def _identity(value):
    if isinstance(value, Integral) and not isinstance(value, bool):
        return int(value)
    if isinstance(value, str) and value:
        return value
    raise ValueError('Expected an integer or nonempty string identity')


@operator('util.part_seed')
def part_seed(seed, *identity):
    """Derive an isolated stream seed from a typed sequence of project identifiers."""
    if not identity:
        raise ValueError('Missing part identity')
    path = [_identity(item) for item in (seed, *identity)]
    data = json.dumps(path, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return int.from_bytes(blake2b(data, digest_size=8, person=b'studio.part.v1').digest(), 'big')


def _outline(value):
    points = _real(value, 'outline')
    if points.ndim != 2 or points.shape[1] != 2 or len(points) < 3:
        raise ValueError('Expected a single XY ring of at least three points')
    _check_outline(points)
    return points


def _chamfer(points, cut, units):
    cuts = _real(cut, 'cut')
    n = len(points)
    if cuts.shape not in ((), (n,)) or (cuts < 0).any():
        raise ValueError('Expected nonnegative cut per corner or scalar')
    cuts = np.broadcast_to(cuts, (n,))
    edges = np.roll(points, -1, axis=0) - points
    if units == 'distance':
        lengths = np.hypot(edges[:, 0], edges[:, 1])
    elif units == 'fraction':
        lengths = np.ones(n)
    else:
        raise ValueError('Expected distance or fraction as cut units')
    through = np.flatnonzero(cuts + np.roll(cuts, -1) >= lengths)
    if len(through):
        raise ValueError(f'Cuts consume edge {through[0]}')
    if not cuts.any():
        return points, np.arange(n)
    directions = edges / lengths[:, None]
    incoming = points - cuts[:, None] * np.roll(directions, 1, axis=0)
    outgoing = points + cuts[:, None] * directions
    # Only split corners that were cut. One surviving vertex represents a sharp corner.
    split = cuts > 0
    corners = np.repeat(np.arange(n), 1 + split)
    keep = np.column_stack((np.ones(n, dtype=bool), split))
    profile = np.stack((incoming, outgoing), axis=1)[keep]
    return _outline(profile), corners


@operator('util.chamfer_profile')
def chamfer_profile(outline, cut, *, cut_units='distance'):
    """Cut ordered corners along adjacent edges in XY."""
    return _chamfer(_outline(outline), cut, cut_units)[0].tolist()


def _positive(value, name):
    number = _real(value, name, ()).item()
    if number <= 0:
        raise ValueError(f'Expected positive {name}')
    return number


def _segments(count, minimum):
    if not isinstance(count, Integral) or count < minimum:
        raise ValueError(f'Expected at least {minimum} segments')
    return int(count)


@operator('util.ellipse_profile')
def ellipse_profile(rx, ry, segments=32):
    """Return a counterclockwise ellipse without repeating the seam."""
    count = _segments(segments, 3)
    angle = np.arange(count) * (2*np.pi/count)
    return np.column_stack((_positive(rx, 'rx') * np.cos(angle),
                            _positive(ry, 'ry') * np.sin(angle))).tolist()


@operator('util.bead_profile')
def bead_profile(radius, half_height, segments=16):
    """Meridian for revolve, including exact poles."""
    radius = _positive(radius, 'radius')
    height = _positive(half_height, 'half_height')
    angle = np.linspace(-np.pi/2, np.pi/2, _segments(segments, 2) + 1)
    profile = np.column_stack((radius * np.cos(angle), height * np.sin(angle)))
    profile[[0, -1], 0] = 0.
    return profile.tolist()


@operator('util.ring_profile')
def ring_profile(radius, rx, ry, segments=12):
    """Meridian for revolve(closed=True), strictly outside the rotation axis."""
    radius = _positive(radius, 'radius')
    if radius <= _positive(rx, 'rx'):
        raise ValueError('Ring section reaches the rotation axis')
    profile = np.asarray(ellipse_profile(rx, ry, segments))
    profile[:, 0] += radius
    return _real(profile, 'ring profile').tolist()


def _ordered(values, name):
    if isinstance(values, (str, bytes, dict, set, frozenset)):
        raise ValueError(f'Expected an ordered sequence of {name}')
    try:
        return list(values)
    except TypeError as error:
        raise ValueError(f'Expected an ordered sequence of {name}') from error


def _points(vertices):
    points = _real(vertices, 'vertices')
    if points.ndim != 2 or points.shape[1] != 3 or len(points) < 3:
        raise ValueError('Expected at least three XYZ vertices')
    return points


def _flag(flag, name):
    if not isinstance(flag, (bool, np.bool_)):
        raise ValueError(f'Expected boolean {name}')
    return bool(flag)


@operator('util.batch_meshes')
def batch_meshes(meshes, *, ids, smooth=None, return_info=False):
    """Concatenate meshes in order without welding, retaining source ranges on request."""
    report = _flag(return_info, 'return_info')
    names = [_identity(item) for item in _ordered(ids, 'ids')]
    if not names or len(set(names)) != len(names):
        raise ValueError('Expected at least one part and unique ids')
    if smooth is None or isinstance(smooth, (bool, np.bool_)):
        smooth = [smooth] * len(names)
    else:
        smooth = _ordered(smooth, 'smooth flags')
    vertices, faces, parts = [], [], []
    for name, flag, mesh in zip(names, smooth, meshes, strict=True):
        base, start = len(vertices), len(faces)
        try:
            if flag is not None:
                flag = _flag(flag, 'smooth')
            points, polygons = mesh
            points = _points(points)
            if (abs(points) > np.finfo(np.float32).max).any():
                raise ValueError('Coordinates exceed native precision')
            rows, _ = _polygons(points.astype(np.float32), polygons)
        except (ValueError, TypeError) as error:
            raise ValueError(f'Part {name!r}: {error}') from error
        vertices.extend(points.tolist())
        faces.extend(tuple(base + int(i) for i in row) for row in rows)
        if report:
            parts.append(dict(id=name, smooth=flag, vertices=(base, len(vertices)),
                              faces=(start, len(faces))))
    if report:
        return vertices, faces, dict(parts=parts)
    return vertices, faces
