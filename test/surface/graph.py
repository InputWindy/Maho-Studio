"""Native socket checks on construction and after reloading the material."""
from pathlib import Path
import sys
import tempfile
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from surface import Graph


class GraphTests(unittest.TestCase):
    def setUp(self):
        self.mat = bpy.data.materials.new('Surface test')
        self.g = Graph(self.mat)

    def source(self, target, name):
        node = target.node if isinstance(target, bpy.types.NodeSocket) else target
        pin = node.inputs[name]
        self.assertTrue(pin.enabled)
        self.assertEqual(len(pin.links), 1)
        self.assertTrue(pin.links[0].is_valid)
        return pin.links[0].from_socket

    def test_fields(self):
        g = self.g
        self.assertEqual(len(g.tree.nodes), 0)
        with measure() as calls:
            uv = g.uv('Chart')
            img = bpy.data.images.new('Map', 2, 2)
            img.colorspace_settings.name = 'Non-Color'
            texel = g.image(uv, img, extension='CLIP')
            normal = g.normal_map(texel, uv_map='Chart')
            scale = g.value(2.5)
            p = g.transform(g.geometry('Position'), 'WORLD', 'OBJECT', 'POINT')
            mapped = g.mapping(p, scale=(1, 2, 3))
            x, y, z = g.split(mapped)
            v = g.vector('SCALE', g.xyz(z, y, x), scale)
            fac = g.math('MULTIPLY_ADD', g.vector('DOT_PRODUCT', v, (0, 1, 0)), .5, .5, clamp=True)
            field = g.map_range(fac, .2, .8, interpolation='SMOOTHSTEP')
            noise = g.noise(g.coord('Object'), 8, 4, distortion=field)
            cells = g.voronoi(v, feature='DISTANCE_TO_EDGE')
            bands = g.wave(v, phase=cells, direction='Y')
            high = g.bump(bands, .3, .002, normal)
            tint = g.ramp(noise, [(.1, 0), (.3, (1, 0, 0)), (.7, .5), (.9, 1)], 'EASE')
            mask = g.attribute('coverage')
            color = g.mix(mask, g.color((.1, .2, .3)), tint, 'MULTIPLY')
            shader = g.principled(color, normal=high, **{'Coat Weight': mask})
            out = g.output(shader)
        self.assertEqual(calls['mat.l1.vector'], 2)
        self.assertEqual(calls['mat.l1.output'], 1)
        self.assertEqual(sum(calls.values()), len(g.tree.nodes))
        self.assertEqual(uv.node.uv_map, normal.node.uv_map)
        self.assertEqual(texel.node.image, img)
        self.assertEqual(texel.node.extension, 'CLIP')
        self.assertEqual(self.source(normal, 'Color'), texel)
        self.assertEqual(self.source(texel, 'Vector'), uv)
        self.assertEqual(tuple(mapped.node.inputs['Scale'].default_value), (1, 2, 3))
        self.assertEqual(self.source(mapped, 'Vector').node.convert_to, 'OBJECT')
        self.assertEqual(self.source(v, 'Scale'), scale)
        self.assertEqual(self.source(self.source(v, 0), 'X'), z)
        self.assertEqual(self.source(fac, 0).type, 'VALUE')
        self.assertTrue(fac.node.use_clamp)
        self.assertEqual(self.source(noise, 'Distortion'), field)
        self.assertEqual(field.node.interpolation_type, 'SMOOTHSTEP')
        self.assertEqual(self.source(bands, 'Phase Offset'), cells)
        self.assertEqual(self.source(high, 'Normal'), normal)
        self.assertEqual(self.source(high, 'Height'), bands)
        self.assertEqual(self.source(shader, 'Normal'), high)
        self.assertEqual(self.source(shader, 'Coat Weight'), mask)
        self.assertEqual(self.source(shader, 'Base Color'), color)
        self.assertEqual(self.source(color, 'B'), tint)
        self.assertEqual(self.source(color, 'B').links[0].to_socket.identifier, 'B_Color')
        self.assertEqual(color.node.blend_type, 'MULTIPLY')
        ramp = tint.node.color_ramp
        self.assertEqual(ramp.interpolation, 'EASE')
        self.assertEqual([round(e.position, 2) for e in ramp.elements], [.1, .3, .7, .9])
        self.assertEqual(tuple(ramp.elements[1].color), (1, 0, 0, 1))
        self.assertEqual(self.source(out, 'Surface'), shader)
        self.assertEqual(len({tuple(n.location) for n in g.tree.nodes}), len(g.tree.nodes))
        for link in g.tree.links:
            self.assertLess(link.from_node.location.x, link.to_node.location.x)

    def test_closures_roundtrip(self):
        g = self.g
        n = g.geometry()
        bsdf = g.mix_shader(g.fresnel(1.33, n), g.refraction(1, 1.33), g.glossy(1))
        thin = g.mix_shader(.4, g.diffuse(.5), g.translucent(.75, n))
        glass = g.mix_shader(.6, g.transparent(), g.glass(.8))
        base = g.mix_shader(.7, bsdf, g.mix_shader(.5, thin, glass))
        surface = g.add_shader(base, g.emission(.3, 2))
        volume = g.add_shader(g.absorption(.8, 2), g.scatter(.4, 3, -.5))
        g.output(surface, volume)
        name = self.mat.name
        self.mat.use_fake_user = True
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'surface.blend')
            bpy.ops.wm.save_as_mainfile(filepath=path)
            bpy.ops.wm.open_mainfile(filepath=path)
            tree = bpy.data.materials[name].node_tree
            out = tree.get_output_node('CYCLES')
            surface = self.source(out, 'Surface')
            volume = self.source(out, 'Volume')
            self.assertEqual(self.source(volume, 0).node.type, 'VOLUME_ABSORPTION')
            self.assertEqual(self.source(volume, 1).node.type, 'VOLUME_SCATTER')
            self.assertEqual(self.source(volume, 1).node.inputs['Anisotropy'].default_value, -.5)
            self.assertEqual(self.source(surface, 1).node.type, 'EMISSION')
            base = self.source(surface, 0)
            bsdf = self.source(base, 1)
            self.assertEqual(self.source(bsdf, 0).node.type, 'FRESNEL')
            self.assertEqual(self.source(bsdf, 1).node.type, 'BSDF_REFRACTION')
            self.assertEqual(self.source(bsdf, 2).node.bl_idname, 'ShaderNodeBsdfAnisotropic')
            thin = self.source(self.source(base, 2), 1)
            glass = self.source(self.source(base, 2), 2)
            self.assertEqual(self.source(thin, 1).node.type, 'BSDF_DIFFUSE')
            self.assertEqual(self.source(thin, 2).node.type, 'BSDF_TRANSLUCENT')
            self.assertEqual(self.source(glass, 1).node.type, 'BSDF_TRANSPARENT')
            self.assertEqual(self.source(glass, 2).node.type, 'BSDF_GLASS')

    def test_invalid_calls_are_isolated(self):
        g = self.g
        foreign = Graph(bpy.data.materials.new('Other')).value(1)
        signal = g.value(.2)
        noise = g.noise(g.coord())
        surface = g.diffuse(1)
        volume = g.absorption(.5)
        vector = g.vector('NORMALIZE', (1, 0, 0))
        inactive = next(s for s in vector.node.outputs if not s.enabled)
        out = g.output(surface)
        before = list(g.tree.nodes), list(g.tree.links)
        with measure() as counts:
            for fail in (
                lambda: Graph(None), lambda: g.math('ADD', signal, foreign),
                lambda: g.math('ADD', signal), lambda: g.vector('UNKNOWN', 1),
                lambda: g.map_range(signal, 1, 1), lambda: g.xyz(False, 0, 1),
                lambda: g.attribute(''), lambda: g.uv('A' * 200),
                lambda: g.noise((1, 2)), lambda: g.value(float('nan')),
                lambda: g.image(signal, None), lambda: g.mix(.2, surface, noise),
                lambda: g.math('SINE', noise.node.inputs['Scale']),
                lambda: g.math('SINE', inactive),
                lambda: g.voronoi((0, 0, 0), feature='DISTANCE_TO_EDGE', output='Color'),
                lambda: g.ramp(noise, [(0, 1), (0, 0)]),
                lambda: g.ramp(noise, [(0, 1), (.5, (1, 2))]),
                lambda: g.ramp(noise, [(.5, 1), (.5000000001, 0)]),
                lambda: g.bump(noise, distance=-1), lambda: g.fresnel(0),
                lambda: g.principled(1, metallic=1.1), lambda: g.principled(1, invalid=0),
                lambda: g.absorption(1, -1), lambda: g.scatter(1, anisotropy=2),
                lambda: g.add_shader(surface, volume), lambda: g.mix_shader(.5, volume, surface),
                lambda: g.check(surface, 'VOLUME'), lambda: g.check(volume, 'SURFACE'),
                lambda: g.output(), lambda: g.output(volume), lambda: g.output(surface, signal),
            ):
                with self.subTest(line=fail.__code__.co_firstlineno):
                    self.assertRaises(ValueError, fail)
                    self.assertEqual(before, (list(g.tree.nodes), list(g.tree.links)))
                    self.assertEqual(g.tree.get_output_node('CYCLES'), out)
        self.assertEqual(counts, {})

    def test_reentry(self):
        g = self.g
        surface = g.diffuse(1)
        g.output(surface)
        v = g.scatter(.5)
        out = g.output(volume=v)
        self.assertFalse(out.inputs['Surface'].is_linked)
        self.assertEqual(self.source(out, 'Volume'), v)
        self.assertEqual(sum(n.type == 'OUTPUT_MATERIAL' for n in g.tree.nodes), 1)
        other = Graph(self.mat)
        active = other.output(surface, v)
        self.assertEqual(g.tree.get_output_node('CYCLES'), active)
        self.assertEqual(self.source(out, 'Volume'), v)
        self.assertFalse(out.is_active_output)


if not unittest.main(argv=[__file__], exit=False).result.wasSuccessful():
    raise RuntimeError('Surface graph tests failed')
print('SURFACE_GRAPH_OK')
