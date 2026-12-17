"""Native rosette surface checks using only Studio's flower generator."""
from pathlib import Path
import sys
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from families import flowers
from revision.scripts.revision_evidence import tree_data
from sculpt.trace import measure
from surface.family import shade


REFERENCE = dict(throat=1, rim=1, leaf=1, silk=1, vein=1, pollen=1)
WHORLS = {'Whorl 1', 'Whorl 2', 'Whorl 3'}
GREEN = {'Lamina', 'Sepal'}


def plant(count, *, one_per_organ=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    clay = bpy.data.materials.new('Clay')
    objects = {}

    def put(label, points, polygons):
        if one_per_organ and label in objects:
            return
        mesh = bpy.data.meshes.new(label)
        mesh.from_pydata(points.tolist(), [], polygons)
        mesh.materials.append(clay)
        obj = bpy.data.objects.new(label, mesh)
        bpy.context.scene.collection.objects.link(obj)
        objects[obj.name] = obj

    flowers.emit(put, 'rosette', count, 2, 1)
    return objects


def attributes(objects):
    return {name: set(obj.data.attributes.keys()) for name, obj in objects.items()}


def controls(materials):
    """Read independent controls from Blender nodes, with larger values at level two."""
    def nodes(key, category):
        return [n for n in materials[key].node_tree.nodes if n.type == category]

    def pigment(key):
        ramp, = (n.color_ramp for n in nodes(key, 'VALTORGB') if n.color_ramp.interpolation == 'LINEAR')
        return ramp.elements

    petal = 'Whorl 1'
    # The lip transition ends farther out than the inner hatch fade.
    lip = max(nodes(petal, 'MAP_RANGE'), key=lambda n: n.inputs[2].default_value)
    fiber, = (n for n in nodes(petal, 'TEX_NOISE') if n.inputs['Distortion'].default_value)
    bump, = nodes('Lamina', 'BUMP')
    dust, = nodes('Anther', 'MAP_RANGE')
    return dict(throat=pigment(petal)[1].position,
                rim=1 - (lip.inputs[1].default_value + lip.inputs[2].default_value)/2,
                leaf=pigment('Lamina')[2].color[0],
                silk=fiber.inputs['Scale'].default_value,
                vein=bump.inputs['Strength'].default_value,
                pollen=1 - dust.inputs[1].default_value)


class Rosette(unittest.TestCase):
    def test_bind_whole_plant(self):
        for count, palette in [(1, 'peach'), (3, 'frost')]:
            objects = plant(count)
            before = attributes(objects)
            with measure() as calls:
                result = shade('rosette', reversed(objects.values()), palette, REFERENCE)
            self.assertEqual(set(result), set(objects))
            self.assertEqual(len(set(result.values())), 13)
            self.assertEqual(result['Whorl 1'], result['Whorl 1.001'])
            self.assertEqual(result['Ovary'], result['Receptacle'])
            self.assertEqual(result['Flowering stem'], result['Bud spur'])
            self.assertEqual(calls['mat.l4.shade'], 1)
            self.assertEqual(calls['mat.l3.rings'], 1)
            self.assertEqual(calls['mat.l3.sheet'], 42 + 3*(count-2))
            self.assertEqual(calls['mat.l2.hatch'], 3)
            self.assertEqual(calls['mat.l1.output'], 13)
            for name, obj in objects.items():
                self.assertEqual(list(obj.data.materials), [bpy.data.materials['Clay']])
                mesh = obj.data
                fields = set(mesh.attributes.keys()) - before[name]
                if name.partition('.')[0] in GREEN | WHORLS:
                    self.assertEqual(fields, {'Length', 'Span', 'Reverse'})
                    reverse = mesh.attributes['Reverse'].data
                    self.assertEqual((reverse[0].value, reverse[-1].value), (0, 1))
                elif name == 'Spiral bud':
                    self.assertEqual(fields, {'Length', 'MeridianX', 'MeridianY'})
                    self.assertEqual(mesh.attributes['MeridianX'].data[1].value, 1)
                else:
                    self.assertFalse(fields)
                reads = {n.attribute_name for n in result[name].node_tree.nodes if n.type == 'ATTRIBUTE'}
                self.assertEqual(reads, fields)

    def test_independent_axes(self):
        objects = plant(2, one_per_organ=True)
        before = attributes(objects)

        def signature(recipe, palette='iris'):
            materials = shade('rosette', objects.values(), palette, recipe)
            values = controls(materials)
            graphs = {m: tree_data(m.node_tree, {}) for m in set(materials.values())}
            result = {key: graphs[m] for key, m in materials.items()}
            for m in graphs:
                bpy.data.materials.remove(m)
            for key, obj in objects.items():
                attrs = obj.data.attributes
                for name in set(attrs.keys()) - before[key]:
                    attrs.remove(attrs[name])
            return result, values

        ref, reference = signature(REFERENCE)
        for key, value in dict(throat=.25, rim=.025, leaf=.086, silk=24, vein=.25, pollen=.43).items():
            self.assertAlmostEqual(reference[key], value)
        for axis, expected in dict(throat=WHORLS, rim=WHORLS, silk=WHORLS, leaf=GREEN,
                                   vein=GREEN, pollen={'Anther', 'Stigma'}).items():
            with self.subTest(axis=axis):
                low, first = signature({**REFERENCE, axis: 0})
                high, last = signature({**REFERENCE, axis: 2})
                self.assertLess(first[axis], reference[axis])
                self.assertLess(reference[axis], last[axis])
                for key in REFERENCE.keys() - {axis}:
                    self.assertEqual((first[key], last[key]), (reference[key], reference[key]))
                for key in objects:
                    self.assertEqual(len({low[key], ref[key], high[key]}), 3 if key in expected else 1)
        pearl, _ = signature(REFERENCE, 'pearl')
        self.assertEqual({k for k in objects if ref[k] != pearl[k]}, WHORLS | {'Spiral bud'})

    def test_reject_missing_organ_topology_and_collision(self):
        objects = plant(2, one_per_organ=True)

        def reject(batch):
            before = attributes(objects)
            with measure() as calls, self.assertRaises(ValueError):
                shade('rosette', batch, 'iris', REFERENCE)
            self.assertNotIn('mat.l4.shade', calls)
            self.assertEqual(attributes(objects), before)
            self.assertEqual(list(bpy.data.materials.keys()), ['Clay'])

        reject([obj for k, obj in objects.items() if k != 'Ovary'])
        leaf = objects['Lamina']
        # A late error must also undo charts on earlier petals and the bud.
        leaf.name = 'Unknown'
        reject(objects.values())
        leaf.name = 'Lamina'
        original = leaf.data
        leaf.data = objects['Whorl 1'].data.copy()
        reject(objects.values())
        leaf.data = original
        original.attributes.new('Span', 'FLOAT', 'POINT')
        reject(objects.values())


if __name__ == '__main__':
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(Rosette))
    if not result.wasSuccessful():
        raise RuntimeError('Rosette surface tests failed')
    print('SURFACE_ROSETTE_OK')
