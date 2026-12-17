"""Native shader graph operators for Blender 4.5."""
from contextlib import contextmanager
from math import isfinite
from numbers import Real
from struct import pack, unpack

import bpy

from sculpt.trace import operator


def _scalar(x):
    if isinstance(x, Real) and not isinstance(x, bool):
        try:
            value = unpack('f', pack('f', x))[0]
            if isfinite(value):
                return value
        except OverflowError:
            pass
    raise ValueError(f'Expected a finite float, received {x!r}')


def _literal(x, target):
    if target == 'VALUE':
        return _scalar(x)
    if target == 'RGBA' and isinstance(x, Real):
        x = (x, x, x)
    if isinstance(x, (list, tuple)):
        if target == 'VECTOR' and len(x) == 3:
            return tuple(map(_scalar, x))
        if target == 'RGBA' and len(x) in (3, 4):
            rgba = tuple(map(_scalar, x)) + ((1.,) if len(x) == 3 else ())
            if min(rgba) >= 0:
                return rgba
    raise ValueError(f'Expected {target}, received {x!r}')


def _name(value, *, optional=False):
    if not isinstance(value, str) or not (optional or value.strip()) or '\0' in value:
        raise ValueError('Invalid data name')
    return value


def _port(ports, name):
    for socket in ports:
        if socket.enabled and socket.name == name:
            return socket
    raise ValueError(f'Unavailable socket {name!r}')


def _domain(socket):
    """Check native closures, including pre-existing mixtures in the material."""
    pending, seen, domains = [socket], set(), set()
    while pending:
        current = pending.pop()
        node = current.node
        if node in seen:
            continue
        seen.add(node)
        if node.type in {'MIX_SHADER', 'ADD_SHADER'}:
            for pin in node.inputs:
                if pin.type == 'SHADER':
                    if not pin.is_linked:
                        raise ValueError('Incomplete shader')
                    pending.append(pin.links[0].from_socket)
        elif current.name == 'Volume':
            domains.add('Volume')
        elif node.type.startswith('BSDF_') or node.type in {'EMISSION', 'SUBSURFACE_SCATTERING'}:
            domains.add('Surface')
        else:
            raise ValueError(f'Unknown shader domain for {node.name}')
    if len(domains) != 1:
        raise ValueError('Expected either a surface or a volume shader')
    return domains.pop()


class Graph:
    """Add native nodes to a material. No scene, object, file or render context."""

    def __init__(self, mat):
        if not isinstance(mat, bpy.types.Material) or not mat.is_editable:
            raise ValueError('Expected an editable material')
        fresh = mat.node_tree is None
        mat.use_nodes = True
        self.tree = mat.node_tree
        if fresh:
            self.tree.nodes.clear()
        self._output = None
        self._rows = {}
        self._origin = max((n.location.x + n.width + 80 for n in self.tree.nodes), default=0)

    def check(self, value, expected='VALUE'):
        """Validate a literal or an available native output from this material."""
        if expected in ('SURFACE', 'VOLUME'):
            if self._shader(value).upper() != expected:
                raise ValueError(f'Expected a {expected} shader')
            return value
        if not isinstance(value, bpy.types.NodeSocket):
            return _literal(value, expected)
        compatible = {
            'VALUE': ('VALUE', 'RGBA'),
            'VECTOR': ('VALUE', 'VECTOR', 'RGBA'),
            'RGBA': ('VALUE', 'VECTOR', 'RGBA'),
            'SHADER': ('SHADER',),
        }
        if (value.id_data != self.tree or not value.is_output or not value.enabled
                or value.type not in compatible.get(expected, ())):
            raise ValueError(f'Expected an available {expected} source in this material')
        return value

    def _connect(self, pin, value):
        x = self.check(value, pin.type)
        if isinstance(x, bpy.types.NodeSocket):
            self.tree.links.new(x, pin)
        else:
            if pin.type == 'VALUE':
                if pin.name in {'Metallic', 'Roughness', 'Alpha', 'Coat Roughness',
                                 'Coat Weight', 'Transmission Weight', 'Subsurface Weight',
                                 'Sheen Weight'} and not 0 <= x <= 1:
                    raise ValueError(f'{pin.name} must be in [0, 1]')
                if pin.name in {'IOR', 'Coat IOR', 'Thin Film IOR'} and x <= 0:
                    raise ValueError('IOR must be positive')
                if pin.name in {'Density', 'Strength', 'Distance', 'Emission Strength'} and x < 0:
                    raise ValueError(f'{pin.name} must be nonnegative')
            pin.default_value = x

    @contextmanager
    def _node(self, node_type, args=(), **settings):
        node = self.tree.nodes.new('ShaderNode' + node_type)
        try:
            for key, value in settings.items():
                setattr(node, key, value)
                if isinstance(value, str) and getattr(node, key) != value:
                    raise ValueError(f'Invalid or truncated {key}')
            active = [s for s in node.inputs if s.enabled]
            if isinstance(args, dict):
                pairs = [(_port(active, name), value) for name, value in args.items()]
            else:
                pairs = list(zip(active, args, strict=True))
            for pin, value in pairs:
                self._connect(pin, value)
            yield node
            # Background execution has no measured UI dimensions. Budget for the
            # widest built-in (the ramp) and expanded native socket controls.
            parents = [v.node.location.x for _, v in pairs if isinstance(v, bpy.types.NodeSocket)]
            x = max([self._origin] + [p + 340 for p in parents])
            y = self._rows.get(x, 0)
            node.location = (x, y)
            self._rows[x] = y - 260 - 36 * (len(active) + len(node.outputs))
        except Exception as exc:
            self.tree.nodes.remove(node)
            if isinstance(exc, (TypeError, RuntimeError, OverflowError)):
                raise ValueError(f'Invalid {node_type} parameters: {exc}') from exc
            raise

    def _emit(self, node_type, args=(), *, output=None, **settings):
        with self._node(node_type, args, **settings) as node:
            if output is not None:
                return _port(node.outputs, output)
            return next(s for s in node.outputs if s.enabled)

    @operator('mat.l1.value')
    def value(self, x):
        with self._node('Value') as node:
            node.outputs[0].default_value = _scalar(x)
            return node.outputs[0]

    @operator('mat.l1.math')
    def math(self, op, *args, clamp=False):
        return self._emit('Math', args, operation=op, use_clamp=clamp)

    @operator('mat.l1.map_range')
    def map_range(self, x, a, b, low=0, high=1, *, interpolation='LINEAR', clamp=True):
        if a == b or interpolation not in ('LINEAR', 'SMOOTHSTEP', 'SMOOTHERSTEP'):
            raise ValueError('Expected distinct endpoints and a continuous interpolation')
        return self._emit('MapRange', (x, a, b, low, high), interpolation_type=interpolation, clamp=clamp)

    @operator('mat.l1.vector')
    def vector(self, op, *args):
        return self._emit('VectorMath', args, operation=op)

    @operator('mat.l1.xyz')
    def xyz(self, x, y, z):
        return self._emit('CombineXYZ', (x, y, z))

    @operator('mat.l1.split')
    def split(self, v):
        with self._node('SeparateXYZ', (v,)) as node:
            return tuple(node.outputs)

    @operator('mat.l1.coord')
    def coord(self, name='Generated'):
        return self._emit('TexCoord', output=_name(name))

    @operator('mat.l1.geometry')
    def geometry(self, name='Normal'):
        return self._emit('NewGeometry', output=_name(name))

    @operator('mat.l1.uv')
    def uv(self, name=''):
        return self._emit('UVMap', uv_map=_name(name, optional=True))

    @operator('mat.l1.attribute')
    def attribute(self, name, output='Fac'):
        return self._emit('Attribute', output=_name(output), attribute_name=_name(name))

    @operator('mat.l1.transform')
    def transform(self, v, source, target, vector_type='VECTOR'):
        return self._emit('VectorTransform', (v,), convert_from=source, convert_to=target,
                          vector_type=vector_type)

    @operator('mat.l1.mapping')
    def mapping(self, v, location=(0, 0, 0), rotation=(0, 0, 0), scale=(1, 1, 1)):
        return self._emit('Mapping', (v, location, rotation, scale), vector_type='POINT')

    @operator('mat.l1.image')
    def image(self, v, image, output='Color', extension='REPEAT', interpolation='Linear'):
        if not isinstance(image, bpy.types.Image):
            raise ValueError('Expected an existing image')
        return self._emit('TexImage', (v,), output=_name(output), image=image,
                          extension=extension, interpolation=interpolation)

    @operator('mat.l1.noise')
    def noise(self, v, scale=5, detail=2, roughness=.5, distortion=0, *, output='Fac'):
        return self._emit('TexNoise', {'Vector': v, 'Scale': scale, 'Detail': detail,
                          'Roughness': roughness, 'Distortion': distortion},
                          output=_name(output), noise_dimensions='3D')

    @operator('mat.l1.voronoi')
    def voronoi(self, v, scale=5, *, feature='F1', output='Distance', randomness=1):
        return self._emit('TexVoronoi', {'Vector': v, 'Scale': scale, 'Randomness': randomness},
                          output=_name(output), feature=feature, voronoi_dimensions='3D')

    @operator('mat.l1.wave')
    def wave(self, v, scale=5, *, direction='X', distortion=0, phase=0):
        return self._emit('TexWave', {'Vector': v, 'Scale': scale, 'Distortion': distortion,
                          'Phase Offset': phase}, output='Fac', wave_type='BANDS', bands_direction=direction)

    @operator('mat.l1.color')
    def color(self, rgb):
        with self._node('RGB') as node:
            node.outputs[0].default_value = _literal(rgb, 'RGBA')
            return node.outputs[0]

    @operator('mat.l1.ramp')
    def ramp(self, fac, stops, interpolation='LINEAR'):
        with self._node('ValToRGB', (fac,)) as node:
            points = [(_scalar(pos), _literal(color, 'RGBA')) for pos, color in stops]
            if (not 2 <= len(points) <= 32 or points[0][0] < 0 or points[-1][0] > 1
                    or any(a[0] >= b[0] for a, b in zip(points, points[1:]))):
                raise ValueError('Expected 2 to 32 strictly increasing stops in [0, 1]')
            node.color_ramp.interpolation = interpolation
            elements = node.color_ramp.elements
            elements[0].position, elements[0].color = points[0]
            elements[1].position, elements[1].color = points[-1]
            for pos, rgba in points[1:-1]:
                elements.new(pos).color = rgba
            return node.outputs['Color']

    @operator('mat.l1.mix')
    def mix(self, fac, a, b, blend='MIX'):
        return self._emit('Mix', (fac, a, b), data_type='RGBA', blend_type=blend)

    @operator('mat.l1.normal_map')
    def normal_map(self, color, strength=1, space='TANGENT', uv_map=''):
        return self._emit('NormalMap', (strength, color), space=space,
                          uv_map=_name(uv_map, optional=True))

    @operator('mat.l1.bump')
    def bump(self, height, strength=1, distance=1, normal=None):
        return self._oriented('Bump', normal, Height=height, Strength=strength, Distance=distance)

    def _oriented(self, node_type, normal, **inputs):
        if normal is not None:
            inputs['Normal'] = normal
        return self._emit(node_type, inputs)

    @operator('mat.l1.fresnel')
    def fresnel(self, ior=1.45, normal=None):
        return self._oriented('Fresnel', normal, IOR=ior)

    @operator('mat.l1.principled')
    def principled(self, color, *, roughness=.5, metallic=0, normal=None, **inputs):
        if {'Base Color', 'Roughness', 'Metallic', 'Normal'}.intersection(inputs):
            raise ValueError('Use color, roughness, metallic and normal directly')
        inputs.update({'Base Color': color, 'Roughness': roughness, 'Metallic': metallic})
        return self._oriented('BsdfPrincipled', normal, **inputs)

    @operator('mat.l1.diffuse')
    def diffuse(self, color, roughness=0, normal=None):
        return self._oriented('BsdfDiffuse', normal, Color=color, Roughness=roughness)

    @operator('mat.l1.glossy')
    def glossy(self, color, roughness=.2, normal=None):
        return self._oriented('BsdfAnisotropic', normal, Color=color, Roughness=roughness)

    @operator('mat.l1.refraction')
    def refraction(self, color, ior=1.45, roughness=0, normal=None):
        return self._oriented('BsdfRefraction', normal, Color=color, IOR=ior, Roughness=roughness)

    @operator('mat.l1.glass')
    def glass(self, color, ior=1.45, roughness=0, normal=None):
        return self._oriented('BsdfGlass', normal, Color=color, IOR=ior, Roughness=roughness)

    @operator('mat.l1.translucent')
    def translucent(self, color, normal=None):
        return self._oriented('BsdfTranslucent', normal, Color=color)

    @operator('mat.l1.transparent')
    def transparent(self, color=(1, 1, 1)):
        return self._emit('BsdfTransparent', (color,))

    @operator('mat.l1.emission')
    def emission(self, color, strength=1):
        return self._emit('Emission', (color, strength))

    @operator('mat.l1.absorption')
    def absorption(self, color, density=1):
        return self._emit('VolumeAbsorption', (color, density))

    @operator('mat.l1.scatter')
    def scatter(self, color, density=1, anisotropy=0):
        if isinstance(anisotropy, Real) and not -1 <= anisotropy <= 1:
            raise ValueError('Expected anisotropy in [-1, 1]')
        return self._emit('VolumeScatter', (color, density, anisotropy))

    def _shader(self, socket):
        return _domain(self.check(socket, 'SHADER'))

    @operator('mat.l1.mix_shader')
    def mix_shader(self, fac, a, b):
        if self._shader(a) != self._shader(b):
            raise ValueError('Cannot mix surface and volume')
        return self._emit('MixShader', (fac, a, b))

    @operator('mat.l1.add_shader')
    def add_shader(self, a, b):
        if self._shader(a) != self._shader(b):
            raise ValueError('Cannot add surface and volume')
        return self._emit('AddShader', (a, b))

    @operator('mat.l1.output')
    def output(self, surface=None, volume=None):
        pins = {}
        for name, source in [('Surface', surface), ('Volume', volume)]:
            if source is not None:
                if self._shader(source) != name:
                    raise ValueError(f'Expected a {name} shader')
                pins[name] = source
        if not pins:
            raise ValueError('Expected at least one shader')
        with self._node('OutputMaterial', pins) as node:
            node.is_active_output = True
            if self._output is not None:
                self.tree.nodes.remove(self._output)
            self._output = node
            return node
