"""Barr space deformations on point arrays. See docs/implementation/SCULPT_DEFORM.md."""
import numpy as np

from .trace import operator


def _real(value, name, shape=None):
    data = np.asarray(value)
    numeric = np.issubdtype(data.dtype, np.integer) or np.issubdtype(data.dtype, np.floating)
    if not numeric and not (name == 'mask' and data.dtype == np.bool_):
        raise ValueError(f'{name} must be real')
    data = data.astype(np.float64, copy=False)
    if shape is not None and data.shape != shape:
        raise ValueError(f'{name} must have shape {shape}')
    if not np.isfinite(data).all():
        raise ValueError(f'{name} must be finite')
    return data


def _unit(value, name):
    vector = _real(value, name, (3,))
    peak = np.max(np.abs(vector))
    if peak == 0:
        raise ValueError(f'{name} must be nonzero')
    scaled = vector / peak
    return scaled / np.linalg.norm(scaled)


def _dot(points, direction):
    return np.sum(points * direction, axis=-1, keepdims=True)


class _Frame:
    """Use singleton last dimensions for all per-point scalar fields."""

    def __init__(self, points, axis, origin, region, mask):
        self.points = _real(points, 'points')
        if self.points.shape[-1:] != (3,):
            raise ValueError('points must have shape (..., 3)')
        self.axis = _unit(axis, 'axis')
        self.local = self.points - _real(origin, 'origin', (3,))
        self.height = _dot(self.local, self.axis)
        start, self.end = _real(region, 'region', (2,))
        length = self.end - start
        if length <= 0 or not np.isfinite(length):
            raise ValueError('region must have positive finite length')
        self.run = np.clip(self.height - start, 0, length)
        weights = _real(mask, 'mask')
        if np.any((weights < 0) | (weights > 1)):
            raise ValueError('mask must lie in [0, 1]')
        self.weight = (self.run / length) * np.broadcast_to(weights, self.points.shape[:-1])[..., None]

    def transverse(self, direction):
        normal = np.cross(self.axis, _unit(direction, 'direction'))
        length = np.linalg.norm(normal)
        if length <= np.finfo(np.float64).eps:
            raise ValueError('direction must have a component perpendicular to axis')
        return np.cross(normal / length, self.axis)

    def radial(self):
        return self.local - self.height * self.axis

    def moved(self, delta):
        result = self.points + delta
        if not np.isfinite(result).all():
            raise ValueError('deformed coordinates exceed the finite range')
        return result


@operator('bend')
def bend(points, angle, *, direction=(1, 0, 0), axis=(0, 0, 1), origin=(0, 0, 0),
         region=(0, 1), mask=1):
    """Turn the axis toward direction by angle radians, continuing along the end tangent."""
    frame = _Frame(points, axis, origin, region, mask)
    side = frame.transverse(direction)
    theta = _real(angle, 'angle', ()) * frame.weight
    sine = np.sin(theta)
    half = np.sin(theta / 2)
    # Integrate the unit tangent over the arc. Use the half-angle identity
    # for 1 - cos(theta) and the continuous limit of sin(theta) / theta at zero.
    sinc = np.divide(sine, theta, out=np.ones_like(theta), where=theta != 0)
    offset = np.divide(2 * half, theta, out=np.ones_like(theta), where=theta != 0) * half
    # Rotate both the transverse section and the straight continuation rigidly.
    radius = _dot(frame.local, side)
    tail = np.maximum(frame.height - frame.end, 0)
    sideways = frame.run * offset - 2 * half**2 * radius + sine * tail
    forward = frame.run * (sinc - 1) - sine * radius - 2 * half**2 * tail
    return frame.moved(sideways * side + forward * frame.axis)


@operator('twist')
def twist(points, angle, *, axis=(0, 0, 1), origin=(0, 0, 0), region=(0, 1), mask=1):
    """Rotate each cross-section about the axis by a right-handed angle in radians."""
    frame = _Frame(points, axis, origin, region, mask)
    theta = _real(angle, 'angle', ()) * frame.weight
    radial = frame.radial()
    return frame.moved(np.sin(theta) * np.cross(frame.axis, radial)
                       - 2 * np.sin(theta / 2)**2 * radial)


@operator('taper')
def taper(points, scale, *, axis=(0, 0, 1), origin=(0, 0, 0), region=(0, 1), mask=1):
    """Vary radial scale linearly from unity to the specified nonnegative scale."""
    frame = _Frame(points, axis, origin, region, mask)
    scale = _real(scale, 'scale', ())
    if scale < 0:
        raise ValueError('scale must be nonnegative')
    return frame.moved((scale - 1) * frame.weight * frame.radial())


@operator('shear')
def shear(points, distance, *, direction=(1, 0, 0), axis=(0, 0, 1), origin=(0, 0, 0),
          region=(0, 1), mask=1):
    """Translate cross-sections transversely up to a signed end displacement."""
    frame = _Frame(points, axis, origin, region, mask)
    side = frame.transverse(direction)
    return frame.moved(_real(distance, 'distance', ()) * frame.weight * side)
