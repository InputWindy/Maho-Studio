"""Native Blender checks for role bindings and composed surface graphs."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from surface import Graph, layers as L, recipes as R

STOPS = [(0, (0, 0, 1)), (1, (1, 0, 0))]


def mesh(name):
    obj = bpy.data.objects.new(name, bpy.data.meshes.new(name))
    bpy.context.scene.collection.objects.link(obj)
    return obj


def source(node, name):
    return node.inputs[name].links[0].from_node


class Recipes(unittest.TestCase):
    def setUp(self):
        bpy.ops.wm.read_factory_settings(use_empty=True)

    def test_pigment_order(self):
        scene = bpy.context.scene
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = 1
        scene.cycles.use_denoising = False
        scene.render.resolution_percentage = 100
        scene.render.resolution_x = scene.render.resolution_y = 8
        bpy.ops.object.camera_add(location=(0, 0, 1))
        scene.camera = bpy.context.object
        bpy.ops.mesh.primitive_plane_add()
        material = bpy.data.materials.new('Probe')
        bpy.context.object.data.materials.append(material)
        g = Graph(material)
        color = R.pigment(g, .8, STOPS, wash=[(1, .8), (0, .5)],
                          overlays=[(.5, (0, 1, 0)), (.2, (0, 0, 1))])
        g.output(R.finish(g, color, glow=1))
        with TemporaryDirectory() as folder:
            scene.render.filepath = str(Path(folder) / 'pigment.exr')
            scene.render.image_settings.file_format = 'OPEN_EXR'
            scene.render.image_settings.color_depth = '32'
            bpy.ops.render.render(write_still=True)
            probe = bpy.data.images.load(scene.render.filepath)
            pixels = probe.pixels[:]
            bpy.data.images.remove(probe)
        # First wash saturates at 1, second reduces to .75. Green precedes blue.
        for actual, expected in zip(pixels, (.3, .4, .3, 1) * 64, strict=True):
            self.assertAlmostEqual(actual, expected, delta=.0001)

    def test_roles_and_graph_roundtrip(self):
        objects = [mesh(n) for n in ('Body', 'Panel 4.001', 'Panel 4.1000', 'Band.02')]
        rules = {'skin': ['Body', r'Panel \d+'], 'metal': r'Band\.02', 'absent': 'Plate'}
        original = bpy.data.materials.new('Original')
        for obj in objects:
            obj.data.materials.append(original)
        built = []

        def shader(g, role):
            built.append(role)
            if role == 'metal':
                return R.finish(g, .5, metallic=.8, roughness=.23)
            v = g.coord()
            grain = L.directional(g, v, (0, 1, 0), scale=10, stretch=6)
            fleck = L.multiscale(g, v, [(4, 3), (21, 1)])
            mask = g.fresnel()
            color = R.pigment(g, g.attribute('Position'), STOPS, wash=[(grain, .3), (fleck, -.1)],
                              overlays=[(.25, .5), (mask, g.color((1, .6, .2)))])
            base = R.finish(g, color, roughness=(.4, .2), relief=(grain, .3, .002),
                            normal=g.geometry(), response=((0, 0, 1), STOPS, .7),
                            specular=.3, coat=(.4, .2), glow=.15, thin=g.value(.25))
            return L.coating(g, base, [(mask, g.diffuse(.5))])

        with measure() as counts:
            mapping = R.roles(objects, rules)
            result = R.bind(mapping, shader, prefix='Study ')
        self.assertEqual(mapping, {'Body': 'skin', 'Panel 4.001': 'skin', 'Panel 4.1000': 'skin',
                                   'Band.02': 'metal'})
        self.assertEqual(R.roles(reversed(objects), rules), mapping)
        self.assertEqual(R.roles(objects[1:2], {'unit': r'Panel 4\.001'}, strip_suffix=False),
                         {'Panel 4.001': 'unit'})
        self.assertEqual(built, ['metal', 'skin'])
        self.assertEqual({k: v for k, v in counts.items() if k.startswith('mat.l3.')},
                         {'mat.l3.roles': 1, 'mat.l3.bind': 1, 'mat.l3.pigment': 1, 'mat.l3.finish': 2})
        self.assertEqual(counts['mat.l1.output'], 2)
        for action in ('microfacet', 'palette', 'gooch', 'thin', 'coating'):
            self.assertEqual(counts['mat.l2.' + action], 1)
        for obj in objects:
            self.assertEqual(list(obj.data.materials), [original])
            self.assertEqual(result[obj.name].name, 'Study ' + mapping[obj.name])
            obj.data.materials[0] = result[obj.name]

        with TemporaryDirectory() as folder:
            path = str(Path(folder) / 'binding.blend')
            bpy.ops.wm.save_as_mainfile(filepath=path)
            bpy.ops.wm.open_mainfile(filepath=path)
        metal = bpy.data.materials['Study metal'].node_tree
        self.assertEqual(sorted(n.type for n in metal.nodes), ['BSDF_PRINCIPLED', 'OUTPUT_MATERIAL'])
        self.assertAlmostEqual(metal.nodes['Principled BSDF'].inputs['Roughness'].default_value, .23)
        skin = bpy.data.materials['Study skin']
        self.assertEqual(skin.users, 3)
        tree = skin.node_tree
        self.assertTrue(all(link.is_valid for link in tree.links))
        output, = [n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output]
        seen, pending = set(), [output]
        while pending:
            node = pending.pop()
            if node not in seen:
                seen.add(node)
                pending.extend(link.from_node for pin in node.inputs if pin.enabled for link in pin.links)
        self.assertEqual(seen, set(tree.nodes))
        mixed = source(source(output, 'Surface'), 1)
        base, back = source(mixed, 1), source(mixed, 2)
        self.assertEqual(back.type, 'BSDF_TRANSLUCENT')
        self.assertEqual(source(base, 'Normal'), source(back, 'Normal'))
        self.assertEqual(source(base, 'Coat Normal'), source(base, 'Normal'))
        self.assertEqual(source(base, 'Emission Color'), source(back, 'Color'))
        self.assertEqual(source(base, 'Base Color').blend_type, 'MULTIPLY')
        self.assertAlmostEqual(base.inputs['Coat Weight'].default_value, .4)
        self.assertAlmostEqual(base.inputs['Specular IOR Level'].default_value, .3)
        self.assertAlmostEqual(base.inputs['Emission Strength'].default_value, .15)
        self.assertEqual(source(base, 'Roughness').inputs[0].links[0].from_socket,
                         source(base, 'Normal').inputs['Height'].links[0].from_socket)

    def test_reject_mapping_and_callback(self):
        part = mesh('P.001')
        empty = bpy.data.objects.new('Placeholder', None)
        for objects, rules in [([], {'x': 'P'}), ([empty], {'x': '.*'}), ([part, part], {'x': 'P'}),
                               ([part], {'x': 'Q'}), ([part], {'x': 'P', 'y': '.*'}),
                               ([part], {'x': '('}), ([part], {1: 'P'}), ([part], {'x': [1]})]:
            with self.subTest(rules=rules), self.assertRaises(ValueError):
                R.roles(objects, rules)
        with measure() as counts:
            with self.assertRaises(ValueError):
                R.bind({'P': 'A', 'Q': 'B'}, lambda g, r: g.diffuse(.5) if r == 'A' else g.scatter(.5))
            with self.assertRaises(ValueError):
                R.bind({'P': 2}, lambda g, r: g.diffuse(.5))
        self.assertNotIn('mat.l3.bind', counts)
        self.assertEqual(len(bpy.data.materials), 0)

    def test_reject_recipe(self):
        g = Graph(bpy.data.materials.new('Candidate'))
        other = Graph(bpy.data.materials.new('Foreign'))
        with measure() as counts:
            for kwargs in [{'overlays': [(1, .1)]}, {'wash': [(0, 0)]}, {'wash': [(other.value(.3), .4)]}]:
                with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                    R.pigment(g, .5, STOPS, **kwargs)
            for kwargs in [{'coat': (.3, 2)}, {'thin': 1}, {'specular': float('nan')}, {'glow': -1},
                           {'normal': (0, 0, 0)}, {'metallic': other.value(.3)}, {'roughness': (.1, .3)},
                           {'relief': (.5, .2, .1)}, {'response': ((0, 0, 0), STOPS, .5)}]:
                with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                    R.finish(g, .5, **kwargs)
        self.assertFalse(any(k.startswith('mat.l3.') for k in counts))


if __name__ == '__main__':
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(Recipes))
    if not result.wasSuccessful():
        raise RuntimeError('Recipe tests failed')
    print('SURFACE_RECIPES_OK')
