"""Role assignment, shared materials and composable pigment and finish recipes."""
from collections.abc import Mapping
from numbers import Real
import re

import bpy

from sculpt.trace import operator
from .graph import Graph
from . import layers as L


def _name(value):
    if not isinstance(value, str) or not value.strip() or '\0' in value:
        raise ValueError(f'Invalid name {value!r}')
    return value


@operator('mat.l3.roles')
def roles(objects, rules, *, strip_suffix=True):
    """Resolve each mesh name to exactly one role using full regular expressions."""
    if not isinstance(rules, Mapping) or not rules or type(strip_suffix) is not bool:
        raise ValueError('Expected role patterns and a boolean suffix option')
    compiled = {}
    for role, patterns in rules.items():
        if isinstance(patterns, str):
            patterns = (patterns,)
        if not isinstance(patterns, (list, tuple)) or not patterns:
            raise ValueError(f'Expected patterns for {role!r}')
        try:
            compiled[_name(role)] = tuple(re.compile(_name(p)) for p in patterns)
        except re.error as exc:
            raise ValueError(f'Invalid pattern for {role!r}: {exc}') from exc
    result = {}
    for obj in objects:
        if not isinstance(obj, bpy.types.Object) or obj.type != 'MESH':
            raise ValueError('Expected mesh objects')
        name = _name(obj.name)
        if name in result:
            raise ValueError(f'Duplicate object name {name!r}')
        key = re.sub(r'\.[0-9]{3,}\Z', '', name) if strip_suffix else name
        matches = [role for role, group in compiled.items() if any(p.fullmatch(key) for p in group)]
        if len(matches) != 1:
            raise ValueError(f'Expected one role for {name!r}, matched {matches!r}')
        result[name] = matches[0]
    if not result:
        raise ValueError('Expected at least one mesh')
    return result


@operator('mat.l3.bind')
def bind(mapping, shader, *, prefix=''):
    """Build one material per used role. The caller owns slot assignment."""
    if not isinstance(mapping, Mapping) or not mapping or not callable(shader):
        raise ValueError('Expected a nonempty name-to-role mapping and shader(graph, role)')
    if not isinstance(prefix, str) or '\0' in prefix:
        raise ValueError('Invalid material prefix')
    parts = {_name(name): _name(role) for name, role in mapping.items()}
    materials = {}
    try:
        for role in sorted(set(parts.values())):
            materials[role] = bpy.data.materials.new(prefix + role)
            g = Graph(materials[role])
            g.output(shader(g, role))
    except Exception:
        for mat in materials.values():
            if not mat.users:
                bpy.data.materials.remove(mat)
        raise
    return {name: materials[role] for name, role in parts.items()}


def _weight(g, value, *, positive=False, partial=False):
    checked = g.check(value)
    if isinstance(checked, Real) and (not 0 <= value <= 1 or positive and checked == 0
                                      or partial and checked == 1):
        raise ValueError(f'Invalid weight {value!r}')


def _components(value, count, name):
    if not isinstance(value, (tuple, list)) or len(value) != count:
        raise ValueError(f'Expected {count} components for {name}')
    return value


@operator('mat.l3.pigment')
def pigment(g, field, stops, *, wash=(), overlays=(), interpolation='LINEAR'):
    """Perturb a scalar field, apply a palette and composite masked colors in order."""
    g.check(field)
    for noise, amount in wash:
        _weight(g, noise)
        if g.check(amount) == 0:
            raise ValueError('Expected a nonzero perturbation')
        delta = g.math('SUBTRACT', noise, .5)
        field = g.math('MULTIPLY_ADD', delta, amount, field, clamp=True)
    color = L.palette(g, field, stops, interpolation=interpolation)
    for mask, tint in overlays:
        _weight(g, mask, positive=True, partial=True)
        color = g.mix(mask, color, tint)
    return color


@operator('mat.l3.finish')
def finish(g, color, *, roughness=.5, metallic=0, specular=.5, normal=None,
           relief=None, response=None, coat=None, glow=0, thin=0):
    """Share pigment and surface detail across reflection, emission and transmission."""
    g.check(color, 'RGBA')
    for value in (metallic, specular):
        _weight(g, value)
    _weight(g, thin, partial=True)
    g.check(glow)
    if isinstance(glow, Real) and glow < 0:
        raise ValueError('Expected nonnegative emission strength')
    if normal is not None:
        g.check(normal, 'VECTOR')
        if getattr(normal, 'type', None) != 'VECTOR' and (
                not isinstance(normal, (list, tuple)) or not any(normal)):
            raise ValueError('Expected a nonzero normal')
    if relief is None:
        _weight(g, roughness)
    else:
        height, strength, distance = _components(relief, 3, 'relief')
        _components(roughness, 2, 'valley and crest roughness')
        _weight(g, strength, positive=True)
        roughness, normal = L.microfacet(g, height, roughness=roughness, strength=strength,
                                         distance=distance, normal=normal)
    base = color
    if response is not None:
        light, stops, weight = _components(response, 3, 'response')
        _weight(g, weight, positive=True)
        bands = L.gooch(g, g.geometry(), light, stops)
        base = g.mix(weight, color, bands, blend='MULTIPLY')
    inputs = {'Specular IOR Level': specular}
    if coat is not None:
        weight, coat_roughness = _components(coat, 2, 'coat')
        _weight(g, weight, positive=True)
        _weight(g, coat_roughness)
        inputs.update({'Coat Weight': weight, 'Coat Roughness': coat_roughness})
        if normal is not None:
            inputs['Coat Normal'] = normal
    if glow != 0:
        inputs.update({'Emission Color': color, 'Emission Strength': glow})
    shader = g.principled(base, roughness=roughness, metallic=metallic, normal=normal, **inputs)
    return L.thin(g, shader, color, weight=thin, normal=normal) if thin != 0 else shader
