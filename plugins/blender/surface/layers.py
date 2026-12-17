"""Editable fields and surface closures. See docs/implementation/SURFACE_LAYERS.md."""
from math import isfinite

from sculpt.trace import operator


def _number(value, name, *, positive=False):
    if (type(value) not in (float, int) or not isfinite(value)
            or positive and value <= 0):
        raise ValueError(f'Invalid {name}')


def _unit(g, value):
    g.check(value)
    if isinstance(value, (float, int)) and not 0 <= value <= 1:
        raise ValueError('Expected a weight or mask in [0, 1]')


def _direction(g, value):
    g.check(value, 'VECTOR')
    if getattr(value, 'type', None) != 'VECTOR' and (
            not isinstance(value, (tuple, list)) or not any(value)):
        raise ValueError('Expected a nonzero 3D direction')


def _smooth(g, x, a, b):
    return g.map_range(x, a, b, interpolation='SMOOTHSTEP')


def _lerp(g, t, low, high):
    return g.math('MULTIPLY_ADD', t, g.math('SUBTRACT', high, low), low)


def _periodic_distance(g, phase):
    # Distance to the nearest integer, continuous across the phase wrap.
    centered = g.math('SUBTRACT', g.math('FRACT', g.math('ADD', phase, .5)), .5)
    return g.math('ABSOLUTE', centered)


@operator('mat.l2.multiscale')
def multiscale(g, v, bands, *, detail=2, roughness=.5):
    """Blend normalized noise fields, independently weighting spatial frequencies."""
    bands = tuple(bands)
    for scale, weight in bands:
        _number(scale, 'frequency', positive=True)
        _number(weight, 'weight', positive=True)
    if len({scale for scale, _ in bands}) < 2:
        raise ValueError('Expected at least two distinct scales')
    total = sum(weight for _, weight in bands)
    _number(total, 'total weight')
    _unit(g, roughness)
    field = None
    for scale, weight in bands:
        band = g.noise(v, scale, detail, roughness)
        term = g.math('MULTIPLY', band, weight / total)
        field = term if field is None else g.math('ADD', field, term)
    return field


@operator('mat.l2.palette')
def palette(g, field, stops, *, interpolation='LINEAR', base=None, coverage=None):
    """Map pigment to color and optionally overlay it on an existing layer."""
    if (base is None) != (coverage is None):
        raise ValueError('Supply both base and coverage for an overlay')
    if base is not None:
        g.check(base, 'RGBA')
        _unit(g, coverage)
    color = g.ramp(field, stops, interpolation)
    return color if base is None else g.mix(coverage, base, color)


@operator('mat.l2.directional')
def directional(g, v, direction, *, scale, stretch, detail=2, roughness=.5, distortion=0):
    """Inverse-scale the component of the sample position parallel to the grain."""
    _direction(g, direction)
    _number(scale, 'scale', positive=True)
    _number(stretch, 'stretch', positive=True)
    _unit(g, roughness)
    axis = g.vector('NORMALIZE', direction)
    offset = g.math('MULTIPLY', g.vector('DOT_PRODUCT', v, axis), 1 / stretch - 1)
    sample = g.vector('ADD', v, g.vector('SCALE', axis, offset))
    return g.noise(sample, scale, detail, roughness, distortion)


@operator('mat.l2.project')
def project(g, v, sample, *, plane='XY', normal=None, sharpness=1):
    """Sample a projected scalar or RGB field. Normals must share its coordinate frame."""
    tri = plane == 'TRIPLANAR'
    if not callable(sample) or plane not in ('XY', 'XZ', 'YZ', 'TRIPLANAR'):
        raise ValueError('Expected a sampler and XY, XZ, YZ or TRIPLANAR')
    _number(sharpness, 'sharpness', positive=True)
    if tri:
        _direction(g, normal)
    elif normal is not None or sharpness != 1:
        raise ValueError('Normal and sharpness require TRIPLANAR')

    x, y, z = g.split(v)
    planes = {'YZ': (y, z), 'XZ': (x, z), 'XY': (x, y)}
    fields = []
    for key in planes if tri else [plane]:
        field = sample(g.xyz(*planes[key], 0))
        g.check(field)
        if getattr(field, 'type', None) not in ('VALUE', 'RGBA'):
            raise ValueError('Sampler must return a scalar or color output socket')
        fields.append(field)
    if not tri:
        return fields[0]
    if len({field.type for field in fields}) != 1:
        raise ValueError('Inconsistent projection channels')

    # Scale by the largest component before exponentiation to preserve the
    # dominant weight even for large exponents. Cycles defines division by 0
    # as 0. A zero pair therefore vanishes in the final mix at a Z pole.
    axes = [g.math('ABSOLUTE', a) for a in g.split(normal)]
    largest = g.math('MAXIMUM', g.math('MAXIMUM', axes[0], axes[1]), axes[2])
    a, b, c = [g.math('POWER', g.math('DIVIDE', t, largest), sharpness) for t in axes]
    pair = g.math('ADD', a, b)
    total = g.math('ADD', pair, c)
    if fields[0].type == 'VALUE':
        weighted = g.vector('DOT_PRODUCT', g.xyz(*fields), g.xyz(a, b, c))
        return g.math('DIVIDE', weighted, total)
    first = g.mix(g.math('DIVIDE', b, pair), fields[0], fields[1])
    return g.mix(g.math('DIVIDE', c, total), first, fields[2])


@operator('mat.l2.broken_mask')
def broken_mask(g, mask, noise, *, amount, threshold=.5, softness=.1, gate=1):
    """Perturb the transition in mask space, preserving an independent protection gate."""
    for value in (mask, noise, gate):
        _unit(g, value)
    _number(amount, 'amount')
    _number(threshold, 'threshold')
    _number(softness, 'softness', positive=True)
    perturbed = g.math('MULTIPLY_ADD', g.math('SUBTRACT', noise, .5), amount, mask)
    return g.math('MULTIPLY', gate, _smooth(g, perturbed, threshold-softness/2, threshold+softness/2))


@operator('mat.l2.microfacet')
def microfacet(g, height, *, roughness, strength, distance, normal=None):
    """Drive roughness and a bump normal from the same height sample."""
    valley, crest = roughness
    for value in (height, valley, crest, strength):
        _unit(g, value)
    _number(distance, 'bump distance', positive=True)
    if normal is not None:
        _direction(g, normal)
    return _lerp(g, height, valley, crest), g.bump(height, strength, distance, normal)


@operator('mat.l2.edge')
def edge(g, distance, *, inner, outer):
    """Contact or edge falloff in the units of a supplied distance field."""
    _number(inner, 'inner distance')
    _number(outer, 'outer distance')
    if inner >= outer:
        raise ValueError('Expected inner < outer')
    return g.math('SUBTRACT', 1, _smooth(g, distance, inner, outer))


@operator('mat.l2.growth')
def growth(g, along, across, *, spacing, slope, width):
    """Map a root-tip chart and signed width to coordinates and tissue masks."""
    _unit(g, along)
    g.check(across)
    if isinstance(across, (float, int)) and not -1 <= across <= 1:
        raise ValueError('Expected lateral coordinate in [-1, 1]')
    _number(spacing, 'spacing', positive=True)
    _number(slope, 'slope')
    _number(width, 'width', positive=True)
    if width > min(1, spacing / 2):
        raise ValueError('Ridge radius exceeds half spacing or half chart width')
    lateral = g.math('ABSOLUTE', across)
    phase = g.math('DIVIDE', g.math('MULTIPLY_ADD', lateral, -slope, along), spacing)
    midrib = g.math('SUBTRACT', 1, _smooth(g, lateral, 0, width))
    ribs = g.math('SUBTRACT', 1, _smooth(g, _periodic_distance(g, phase), 0, width / spacing))
    return g.xyz(across, along, 0), midrib, ribs, lateral


@operator('mat.l2.gooch')
def gooch(g, normal, light, stops, *, interpolation='CONSTANT'):
    """Map N dot L from [-1, 1] onto explicitly authored cool-to-warm bands."""
    for value in (normal, light):
        _direction(g, value)
    cosine = g.vector('DOT_PRODUCT', g.vector('NORMALIZE', normal), g.vector('NORMALIZE', light))
    return g.ramp(g.math('MULTIPLY_ADD', cosine, .5, .5), stops, interpolation)


@operator('mat.l2.hatch')
def hatch(g, v, across, pigment, *, frequency, width, dryness, softness=.05, phase=0):
    """Band coverage along an explicit cross-stroke direction with pigment dropout."""
    _direction(g, across)
    _unit(g, pigment)
    _unit(g, dryness)
    _number(frequency, 'frequency', positive=True)
    _number(width, 'width', positive=True)
    _number(softness, 'softness', positive=True)
    if softness > min(width, 1-width):
        raise ValueError('Transition must fit inside both stroke and gap')
    offset = g.vector('DOT_PRODUCT', v, g.vector('NORMALIZE', across))
    distance = _periodic_distance(g, g.math('MULTIPLY_ADD', offset, frequency, phase))
    coverage = g.math('SUBTRACT', 1, _smooth(g, distance, (width-softness)/2, (width+softness)/2))
    return g.math('MULTIPLY', coverage, _lerp(g, dryness, 1, pigment))


@operator('mat.l2.coating')
def coating(g, base, layers):
    """Apply complete surface closures in bottom-to-top coverage order."""
    g.check(base, 'SURFACE')
    layers = tuple(layers)
    if not layers:
        raise ValueError('Expected at least one coating')
    for mask, shader in layers:
        _unit(g, mask)
        g.check(shader, 'SURFACE')
    for mask, shader in layers:
        base = g.mix_shader(mask, base, shader)
    return base


@operator('mat.l2.thin')
def thin(g, base, color, *, weight, normal=None):
    """Allocate part of a surface response to diffuse transmission."""
    g.check(base, 'SURFACE')
    _unit(g, weight)
    if normal is not None:
        _direction(g, normal)
    return g.mix_shader(weight, base, g.translucent(color, normal))
