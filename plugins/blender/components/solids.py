"""Corresponding planar sections in the caller's local XY frame."""
import numpy as np

from sculpt.deform import _real
from sculpt.forms import _areas, _dot, loft
from sculpt.trace import operator

from .common import _chamfer, _flag, _ordered, _outline


def _caps(caps):
    if isinstance(caps, (bool, np.bool_)):
        return bool(caps), bool(caps)
    bottom, top = _ordered(caps, 'cap flags')
    return _flag(bottom, 'bottom cap'), _flag(top, 'top cap')


def _layer(base, layer, cut, units):
    if (not isinstance(layer, dict) or 'z' not in layer
            or layer.keys() - {'z', 'scale', 'offset', 'slope', 'cut'}):
        raise ValueError('Expected z and optional scale, offset, slope, cut')
    z = _real(layer['z'], 'z', ()).item()
    scale = _real(layer.get('scale', 1.), 'scale')
    if scale.shape not in ((), (2,)) or (scale <= 0).any():
        raise ValueError('Expected positive uniform or XY scale')
    offset = _real(layer.get('offset', (0, 0)), 'offset', (2,))
    slope = _real(layer.get('slope', (0, 0)), 'slope', (2,))
    profile, corners = _chamfer(base * scale, layer.get('cut', cut), units)
    row = _real(np.column_stack((profile + offset, z + profile @ slope)), 'section')
    if (abs(row) > np.finfo(np.float32).max).any():
        raise ValueError('Section exceeds native precision')
    native = row.astype(np.float32).astype(float)
    _outline(native[:, :2])
    if _areas(native)[2] == 0:
        raise ValueError('Section has zero projected area')
    return row, corners, (z, offset, slope), native


def _between(index, previous, current):
    lower, corners, (z0, offset0, slope0), a = previous
    upper, other, (z1, offset1, slope1), b = current
    if not np.array_equal(corners, other):
        raise ValueError('Cut corners must correspond across layers')
    if z1 <= z0:
        raise ValueError('Expected strictly increasing z')
    if 1. + slope0 @ slope1 < 0:
        raise ValueError('Adjacent section normals exceed a quarter turn')
    for level, row in ((index-1, lower), (index, upper)):
        xy = row[:, :2]
        gap = z1 - z0 + (xy - offset1) @ slope1 - (xy - offset0) @ slope0
        crossing = np.flatnonzero(gap <= 0)
        if len(crossing):
            raise ValueError(f'Planes cross at layer {level}, edge {crossing[0]}')

    # A translated upper ring may still have finite side areas after its height
    # has rounded onto the lower plane. Compare against the opposite plane at
    # the actual native XY positions, rounding both heights to the same precision.
    for level, row, z, offset, slope, sign in ((index-1, a, z1, offset1, slope1, 1),
                                               (index, b, z0, offset0, slope0, -1)):
        other_z = z + (row[:, :2] - offset) @ slope
        lost = np.flatnonzero(sign * (other_z.astype(np.float32) - row[:, 2]) <= 0)
        if len(lost):
            raise ValueError(f'Native planes meet at layer {level}, edge {lost[0]}')

    # Check all four corners to cover either native triangulation of each side.
    quads = np.stack((a, np.roll(a, -1, axis=0), np.roll(b, -1, axis=0), b), axis=1)
    edges = np.roll(quads, -1, axis=1) - quads
    turns = np.cross(edges, np.roll(edges, -1, axis=1))
    bad = np.flatnonzero((_dot(turns, _areas(quads)[:, None]) <= 0).any(axis=1))
    if len(bad):
        raise ValueError(f'Folded or collapsed side at edge {bad[0]}')


@operator('l3.section_body')
def section_body(outline, layers, *, cut=0., cut_units='distance', caps=True, return_info=False):
    """Loft scaled, chamfered and tilted copies of a single simple XY outline."""
    report = _flag(return_info, 'return_info')
    bottom, top = _caps(caps)
    base = _outline(outline)
    rows = []
    for i, layer in enumerate(_ordered(layers, 'layers')):
        try:
            current = _layer(base, layer, cut, cut_units)
            if rows:
                _between(i, previous, current)
        except ValueError as error:
            raise ValueError(f'Layer {i}: {error}') from error
        rows.append(current[0])
        previous = current
    if len(rows) < 2:
        raise ValueError('Expected at least two layers')

    # Orient as a closed solid even if the caller will remove one or both caps.
    vertices, faces = loft(rows, caps=True)
    count = len(faces) - 2
    if not top:
        faces.pop()
    if not bottom:
        faces.pop(count)
    if not report:
        return vertices, faces
    n = len(rows[0])
    info = dict(sections=np.arange(len(vertices)).reshape(-1, n).tolist(),
                corners=current[1].tolist(), sides=np.arange(count).reshape(-1, n).tolist(),
                bottom=count if bottom else None, top=count + int(bottom) if top else None)
    return vertices, faces, info
