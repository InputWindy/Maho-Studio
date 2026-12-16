"""Smooth lattice fields and linear RGB pigment layers for procedural surfaces."""
from numbers import Integral

import numpy as np

from .trace import operator


@operator('pigment')
def lattice_noise(seed, width, height, count_x, count_y):
    """Sample a Gaussian value lattice at both endpoints of each axis."""
    if any(isinstance(n, bool) or not isinstance(n, Integral) or n < 1
           for n in (width, height, count_x, count_y)):
        raise ValueError('Dimensions and cell counts must be positive integers')
    if not isinstance(seed, np.random.Generator) and (
            isinstance(seed, bool) or not isinstance(seed, Integral) or seed < 0):
        raise ValueError('Expected a nonnegative integer seed or a Generator')
    rng = np.random.default_rng(seed)

    def indices(length, count):
        t = np.linspace(0., count, length, dtype=np.float32)
        i = np.floor(t).astype(np.int32)
        a = (t-i).astype(np.float32)
        return i, a*a*(3.-2.*a)

    x, t = indices(width, count_x)
    y, f = indices(height, count_y)
    grid = rng.standard_normal((count_y+2, count_x+2), dtype=np.float32)
    lanes = grid[:, x]*(1.-t)+grid[:, x+1]*t
    return lanes[y]*(1.-f[:, None])+lanes[y+1]*f[:, None]


def _rgb(color):
    values = np.asarray(color, dtype=float)
    if values.shape != (3,) or not np.isfinite(values).all():
        raise ValueError('Expected a finite RGB triple')
    return values.tolist()


def _field(value, mask=False):
    data = np.asarray(value, dtype=np.float32)
    if not np.isfinite(data).all() or (mask and ((data < 0).any() or (data > 1).any())):
        raise ValueError('Expected a finite field and masks in [0, 1]')
    return data


@operator('pigment')
def mix_pigments(base, tip, tone, *, overlays=(), shade=1., additive=()):
    """Interpolate, overlay, shade and add linear light, without display clipping."""
    base, tip = _rgb(base), _rgb(tip)
    tone, shade = _field(tone, mask=True), _field(shade)
    layers = [(_rgb(rgb), _field(mask, mask=True)) for rgb, mask in overlays]
    lights = [(_rgb(rgb), _field(weight)) for rgb, weight in additive]
    channels = []
    for i in range(3):
        value = base[i] + (tip[i]-base[i])*tone
        for color, mask in layers:
            value = value + (color[i]-value)*mask
        value = value*shade
        for color, weight in lights:
            value = value + color[i]*weight
        if not np.isfinite(value).all():
            raise ValueError('Nonfinite pigment result')
        channels.append(value)
    return np.stack(channels, axis=-1)
