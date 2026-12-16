"""Local geometric fields and projected-area backtracking. See SCULPT_FIELDS.md."""
import numpy as np

from .trace import operator


def _finite(value):
    if not np.isfinite(value).all():
        raise ValueError('Non-finite field or geometry')
    return value


def _field(value):
    a = np.asarray(value)
    if not a.size or not (np.issubdtype(a.dtype, np.integer)
                          or np.issubdtype(a.dtype, np.floating)
                          or np.issubdtype(a.dtype, np.bool_)):
        raise ValueError('Expected non-empty real samples')
    return _finite(a.astype(np.float64, copy=False))


def _vectors(value, dimensions=(3,)):
    a = _field(value)
    if not a.ndim or a.shape[-1] not in dimensions:
        raise ValueError(f'Expected vectors of dimension {dimensions}')
    return a


@operator('falloff')
def falloff(distance, start, end):
    """Silver _mobility. Combine support masks with a pointwise minimum."""
    distance, start, end = map(_field, (distance, start, end))
    if np.any(end <= start):
        raise ValueError('Falloff requires start < end')
    t = np.clip((distance - start) / (end - start), 0., 1.)
    return _finite(t*t*(3 - 2*t))


@operator('wave')
def wave(phase=0., amplitude=1., *, points=None, direction=None, wavelength=None, envelope=1.):
    """Azurite _wavefield and Ivy _blade. Phase is in radians in both modes."""
    phase = _field(phase)
    if points is not None or direction is not None or wavelength is not None:
        if points is None or direction is None or wavelength is None:
            raise ValueError('Supply points, direction and wavelength together')
        p = _vectors(points, (2, 3))
        d = _vectors(direction, (p.shape[-1],))
        length = _field(wavelength)
        scale = np.max(np.abs(d), axis=-1, keepdims=True)
        if np.any(scale == 0) or np.any(length <= 0):
            raise ValueError('Expected nonzero directions and positive wavelengths')
        scaled = d / scale
        unit = scaled / np.linalg.norm(scaled, axis=-1, keepdims=True)
        along = np.sum(p * unit, axis=-1)
        phase = _finite(phase + 2*np.pi*along / length)
    return _finite(_field(amplitude) * _field(envelope) * np.sin(phase))


@operator('ridge')
def ridge(offset, width, height=1.):
    """Ivy tissue._bell profile. Width is the 1/e radius, negative height cuts."""
    width = _field(width)
    if np.any(width <= 0):
        raise ValueError('Expected positive ridge widths')
    x = _field(offset) / width
    return _finite(_field(height) * np.exp(-x*x))


@operator('displace')
def displace(points, direction, distance, mask=1.):
    """Silver _etch preserves attenuation encoded in the smoothed normals."""
    p, d = _vectors(points), _vectors(direction)
    mask = _field(mask)
    if np.any((mask < 0) | (mask > 1)):
        raise ValueError('Expected mask in [0, 1]')
    return _finite(p + d * (_field(distance) * mask)[..., None])


def _normals(points, triangles):
    a, b, c = triangles.T
    return _finite(np.cross(points[b] - points[a], points[c] - points[a]))


@operator('guard')
def guard(points, candidate, triangles, *, min_ratio=.28, max_steps=15):
    """Silver _etch local line search. Checks projected area, not self-intersection."""
    p, out = _vectors(points), _vectors(candidate).copy()
    if p.ndim != 2 or out.shape != p.shape:
        raise ValueError('Expected matching N by 3 point arrays')
    tris = np.asarray(triangles)
    if (tris.ndim != 2 or tris.shape[1] != 3 or not len(tris)
            or not np.issubdtype(tris.dtype, np.integer)
            or np.any(tris < 0) or np.any(tris >= len(p))):
        raise ValueError('Expected non-empty triangles with valid integer indices')
    ratio = _field(min_ratio)
    if ratio.ndim or not 0 < ratio <= 1:
        raise ValueError('Expected projected area ratio in (0, 1]')
    if (isinstance(max_steps, bool) or not isinstance(max_steps, (int, np.integer))
            or max_steps < 0):
        raise ValueError('Expected a non-negative integer step budget')

    before = _normals(p, tris)
    floor = _finite(ratio * np.einsum('ij,ij->i', before, before))
    if np.any(floor <= 0):
        raise ValueError('Degenerate reference triangle or area below numeric range')
    for step in range(int(max_steps) + 1):
        after = _normals(out, tris)
        bad = _finite(np.einsum('ij,ij->i', after, before)) < floor
        if not bad.any():
            return out
        if step == max_steps:
            raise ValueError('Projected area bound unmet after local backtracking')
        # An incident vertex moves once per step. Recheck all neighbors next round.
        ids = np.unique(tris[bad])
        out[ids] = .5*out[ids] + .5*p[ids]
