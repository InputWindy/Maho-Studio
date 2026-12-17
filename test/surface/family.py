"""Native checks for surface planning, dispatch, charts and material controls."""
from pathlib import Path
import sys
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from families import instruments_v2
from families.space import count_recipes, validate_batch
from sculpt.trace import measure
from surface.family import plan, shade
from surface.family_spaces import MENUS, PALETTES, SPACES


AXES = {
    'casket': ['wood', 'glaze', 'star', 'metal', 'grain', 'jewel'],
    'rosette': ['throat', 'rim', 'leaf', 'silk', 'vein', 'pollen'],
}


class Contracts(unittest.TestCase):
    def test_spaces_and_history(self):
        self.assertEqual(SPACES.keys(), AXES.keys())
        self.assertEqual(MENUS.keys(), AXES.keys())
        self.assertEqual(PALETTES, {'casket': ('Azure', 'Jade', 'Claret', 'Pearl'),
                                    'rosette': ('iris', 'frost', 'peach', 'pearl')})
        for form, axes in AXES.items():
            space = SPACES[form]
            self.assertEqual(list(space['axes']), axes)
            self.assertEqual(space['distinctBy'], axes[:4])
            for axis in axes:
                self.assertIn(axis, MENUS[form])
                self.assertEqual(space['axes'][axis], [0, 1, 2])
            self.assertEqual(count_recipes(space), 729)
            validate_batch(space, space['representatives'])
            key = 'metal' if form == 'casket' else 'vein'
            order = dict(focus=axes[:3], allowed={key: [1, 2]})
            with measure() as calls:
                report = plan(form, 10, **order)
            self.assertEqual(calls, {'mat.l4.plan': 1})
            self.assertEqual(report, plan(form, 10, **order))
            self.assertEqual(report['focus'], axes[:3])
            self.assertEqual(report['capacity'], 54 if form == 'casket' else 81)
            self.assertEqual(report['candidateCount'], 486)
            self.assertEqual(len(report['recipes']), 10)
            self.assertTrue(all(r[key] != 0 for r in report['recipes']))
            again = plan(form, 2, history=report['recipes'], **order)
            self.assertEqual(again['capacity'], report['capacity']-10)
            validate_batch(space, report['recipes'] + again['recipes'])

    def test_fail_before_build(self):
        with measure() as calls:
            for form, axes in AXES.items():
                recipe = dict.fromkeys(axes, 1)
                palette = PALETTES[form][0]
                other = 'rosette' if form == 'casket' else 'casket'
                for bad in [{}, dict(recipe, extra=0), dict.fromkeys(axes[1:], 1),
                            *({**recipe, axes[-1]: v} for v in (True, 1., -1, 3, '1'))]:
                    with self.assertRaises(ValueError):
                        shade(form, None, palette, bad)
                    with self.assertRaises(ValueError):
                        plan(form, 1, history=[bad])
                with self.assertRaises(ValueError):
                    shade(form, None, PALETTES[other][0], recipe)
                with self.assertRaises(ValueError):
                    shade('unknown', None, palette, recipe)
                with self.assertRaises(ValueError):
                    plan(other, 2, history=[recipe])
                # Exhaust all detail variants by excluding one primary combination.
                fixed = {k: [1] for k in axes[:4]}
                for kwargs in [dict(focus=['bogus']), dict(allowed={axes[0]: [False]}),
                               dict(history=[recipe], allowed=fixed)]:
                    with self.assertRaises(ValueError):
                        plan(form, 1, **kwargs)
            with self.assertRaises(ValueError):
                plan('unknown', 1)
        self.assertFalse(calls)
        self.assertNotIn('surface.rosette', sys.modules)


def assembly(index=0):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    objects = {}

    def put(name, points, faces, smooth=True):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(points.tolist(), [], faces)
        objects[name] = bpy.data.objects.new(name, mesh)

    recipe = instruments_v2.SPACES['casket']['representatives'][index]
    instruments_v2.emit(put, 'casket', **recipe)
    return objects


def field(obj, name):
    attr = obj.data.attributes[name]
    return [v.value for v in attr.data]


def controls(bindings):
    def nodes(name, node_type):
        return [n for n in bindings[name].node_tree.nodes if n.type == node_type]

    def pigment(name):
        ramp, = [n.color_ramp for n in nodes(name, 'VALTORGB') if len(n.color_ramp.elements) == 3]
        return tuple(ramp.elements[1].color[:3])

    bright, = nodes('Framing 1', 'BSDF_PRINCIPLED')
    powers = {n.inputs[1].default_value for n in nodes('Arch strap (-1, 0)', 'MATH')
              if n.operation == 'POWER'}
    exponent, = powers
    noise, = nodes('Lid', 'TEX_NOISE')
    return dict(wood=pigment('Lid'), glaze=pigment('Framing 0'), star=exponent,
                metal=bright.inputs['Coat Roughness'].default_value,
                grain=noise.inputs['Scale'].default_value, jewel=pigment('Lock pin 1 cabochon'))


class Casket(unittest.TestCase):
    def test_axes(self):
        recipe = dict.fromkeys(AXES['casket'], 1)

        def read(row):
            objects = assembly()
            bindings = shade('casket', reversed(objects.values()), 'Azure', row)
            for material in set(bindings.values()):
                tree = material.node_tree
                output, = [n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output]
                self.assertTrue(all(link.is_valid for link in tree.links))
                seen, pending = set(), [output]
                while pending:
                    node = pending.pop()
                    if node not in seen:
                        seen.add(node)
                        pending.extend(link.from_node for pin in node.inputs if pin.enabled
                                       for link in pin.links)
                self.assertEqual(seen, set(tree.nodes))
            return controls(bindings)

        base = read(recipe)
        self.assertAlmostEqual(base['wood'][0], .274)
        self.assertAlmostEqual(base['glaze'][2], .267)
        self.assertAlmostEqual(base['star'], .66)
        self.assertAlmostEqual(base['metal'], .18)
        self.assertAlmostEqual(base['grain'], 27)
        self.assertAlmostEqual(base['jewel'][1], .333)
        for axis in recipe:
            values = []
            for level in (0, 2):
                sample = read({**recipe, axis: level})
                self.assertEqual({k for k in base if base[k] != sample[k]}, {axis})
                values.append(sample[axis])
            self.assertNotEqual(*values)
            if axis == 'metal':
                self.assertGreater(values[0], base[axis])
                self.assertLess(values[1], base[axis])

    def test_bindings_and_attributes(self):
        for index, palette in enumerate(('Pearl', 'Claret', 'Jade')):
            objects = assembly(index)
            recipe = SPACES['casket']['representatives'][index]
            original = bpy.data.materials.new('Original')
            objects['Lid'].data.materials.append(original)
            with measure() as calls:
                bindings = shade('casket', objects.values(), palette, recipe)
            self.assertEqual(bindings.keys(), objects.keys())
            self.assertEqual(len(set(bindings.values())), 12)
            self.assertEqual(calls['mat.l4.shade'], 1)
            self.assertEqual(calls['mat.l3.bind'], 1)
            self.assertEqual(calls['mat.l1.output'], 12)
            self.assertEqual(calls['mat.l2.coating'], 3)
            self.assertEqual(list(objects['Lid'].data.materials), [original])
            self.assertEqual(bindings['Hull stave 0'], bindings['Lid stave 0'])
            self.assertNotEqual(bindings['Hold'], bindings['Lid'])
            self.assertEqual(set(field(objects['Lock | escutcheon'], 'Section')), set(range(11)))
            self.assertEqual(set(field(objects['Lock plume 1 feather 3'], 'Tier')), {1.})
            self.assertEqual(field(objects['Lock plume -1 feather 0'], 'Quill'),
                             [i/32 for i in range(33) for _ in range(7)])
            staves = sum(k.startswith('Lid stave ') for k in objects)
            for name, intervals in [('Arch strap (1, 1)', staves-3), ('Strap (1, 0)', 2)]:
                self.assertEqual(set(field(objects[name], 'Intervals')), {intervals})
                pitch = field(objects[name], 'Pitch')
                if name.startswith('Arch'):
                    # Bound the projection error of float32 endpoint centers.
                    self.assertAlmostEqual(min(pitch), 0, places=5)
                    self.assertAlmostEqual(max(pitch), intervals, places=5)
                else:
                    self.assertLess(min(pitch), 0)
                    self.assertGreater(max(pitch), intervals)
            for name in ('Hull stave 0', 'Lid stave 0'):
                course = field(objects[name], 'Course')
                self.assertEqual((min(course), max(course)), (0., 1.))

    def test_reject_and_rollback(self):
        objects = assembly()

        def rejected(items):
            before = {o: set(o.data.attributes.keys()) for o in objects.values()}
            with measure() as calls, self.assertRaises(ValueError):
                shade('casket', items, 'Azure', dict.fromkeys(AXES['casket'], 1))
            self.assertNotIn('mat.l4.shade', calls)
            self.assertFalse(bpy.data.materials)
            self.assertEqual(before, {o: set(o.data.attributes.keys()) for o in objects.values()})

        rejected([])
        rejected([*objects.values(), objects['Lid']])
        for missing in ('Lock | escutcheon', 'Arch strap (-1, 0)', 'Strap stud (-1, 0, 0)'):
            rejected([o for k, o in objects.items() if k != missing])
        objects['Hold'].name = 'Unrecognized'
        rejected(objects.values())
        objects['Hold'].name = 'Hold'
        feather = objects['Lock plume 1 feather 3'].data
        feather.attributes.new('Tier', 'FLOAT', 'POINT')
        rejected(objects.values())
        feather.attributes.remove(feather.attributes['Tier'])
        # Same vertex count, different ordered sections.
        points = [tuple(v.co) for v in feather.vertices]
        faces = [tuple(f.vertices) for f in feather.polygons]
        feather.clear_geometry()
        feather.from_pydata(points, [], faces[:-1])
        rejected(objects.values())


if __name__ == '__main__':
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__]))
    if not result.wasSuccessful():
        raise RuntimeError('Family tests failed')
    print('SURFACE_FAMILY_OK')
