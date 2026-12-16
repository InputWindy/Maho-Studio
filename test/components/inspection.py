"""Blender-native assembly diagnostics, including a separate saved-project readback."""
import json
from pathlib import Path
import sys
import unittest

import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from components.inspection import check_assembly
from sculpt.forms import extrude, revolve
from sculpt.trace import measure
from structure.placement import avoid_sets


BASE = np.array([[0., 0, 0], [2, 0, 0], [0, 2, 0]])
FIN = np.array([[.2, .5, -1], [.8, .5, -1], [.5, .5, 1]])
TRI = [(0, 1, 2)]
PLATE = BASE, TRI
TAB = FIN, TRI


def box(origin=0, size=1):
    corners = np.array([[0., 0, 0], [size, 0, 0], [size, size, 0], [0, size, 0]])
    return extrude(corners + origin, [0, 0, size])


def combined(a, b):
    return (np.vstack([a[0], b[0]]),
            a[1] + [tuple(i + len(a[0]) for i in face) for face in b[1]])


def issues(report):
    return [r['issueType'] for r in report['findings']]


class InspectionTests(unittest.TestCase):
    def test_bundles_and_fixed(self):
        # Both mutually intersecting fixed parts must remain present. The first
        # failed bundle must leave no occupant at the position of the next tab.
        first = {'stem': (BASE+5, TRI), 'blade': PLATE}
        second = {'stem': TAB, 'blade': (BASE+9, TRI)}
        groups = [[first, second], [{'later': (FIN+5, TRI)}], [{'last': (FIN+9, TRI)}]]
        with measure() as calls:
            report = avoid_sets(groups, fixed={'vine': PLATE, 'rib': TAB},
                                allow=[('stem', 'vine'), ('rib', 'stem')])
        self.assertEqual(calls, {'l2.avoid_sets': 1})
        self.assertEqual(report, dict(choices=[1, 0, None], bvhTests=3, rejected=[
            dict(group=0, candidate=0, part='blade', blocker='rib'),
            dict(group=2, candidate=0, part='last', blocker='blade')]))
        self.assertEqual(avoid_sets([[{'stem': TAB, 'blade': PLATE}]])['choices'], [0])
        self.assertEqual(avoid_sets([[second]], fixed={'vine': PLATE})['choices'], [None])

    def test_masked_collision_faces(self):
        blade = combined(TAB, (FIN+5, TRI))
        masked = (*blade, [1])
        groups = [[{'blade': masked}]]
        self.assertEqual(avoid_sets(groups, fixed={'root': PLATE})['choices'], [0])
        self.assertEqual(avoid_sets([[{'root': PLATE}]], fixed={'blade': masked})['choices'], [0])
        self.assertEqual(avoid_sets(groups, fixed={'tip': (BASE+5, TRI)})['choices'], [None])
        # Delivery check uses the full assembly and locates the omitted collision.
        report = check_assembly({'blade': blade, 'root': PLATE}, forbidden=[('root', 'blade')])
        self.assertEqual(issues(report), ['forbiddenContact'])
        self.assertEqual(report['contacts'][0]['faces'], [(0, 0)])

    def test_supports_and_floating(self):
        meshes = {'left': box(), 'right': box([10, 0, 0]), 'tab': box(.5),
                  'cap': box(1.25), 'bead': box(10), 'tile': box([10, 0, 1])}
        options = dict(required=[('left', 'tab'), ('tab', 'cap'), ('right', 'tile')],
                       supports=['left', 'right'], floating=['bead'])
        with measure() as calls:
            report = check_assembly(meshes, **options)
        self.assertEqual(calls, {'l3.check_assembly': 1})
        self.assertTrue(report['ok'], report['findings'])
        self.assertEqual(len(report['components']), 3)
        self.assertEqual(report, check_assembly(dict(reversed(list(meshes.items()))), **options))
        self.assertEqual(issues(check_assembly(meshes, required=[('left', 'cap')])), ['missingContact'])
        report = check_assembly(meshes, supports=['left'], floating=['right'])
        self.assertEqual(report['findings'], [
            dict(issueType='unsupported', shells=[('bead', 0)]),
            dict(issueType='unsupported', shells=[('tile', 0)])])

    def test_shell_identity(self):
        # Interleaved face indices must map back to the original named part.
        vertices, faces = combined(box(), box(5))
        faces = [f for pair in zip(faces[:6], faces[6:]) for f in pair]
        parts = {'duo': (vertices, faces), 'base': box(.5)}
        report = check_assembly(parts, supports=['base'])
        self.assertEqual(report['components'], [[('base', 0), ('duo', 0)], [('duo', 1)]])
        self.assertEqual(report['findings'], [dict(issueType='unsupported', shells=[('duo', 1)])])
        self.assertTrue(all(b % 2 == 0 for a, b in report['contacts'][0]['faces']))
        paired = check_assembly({'duo': combined(box(), box(.5))})
        self.assertEqual(paired['components'], [[('duo', 0), ('duo', 1)]])
        self.assertEqual(paired['findings'], [])
        self.assertTrue(paired['contacts'])

    def test_self_crossing(self):
        strip = np.vstack([BASE, FIN]), [(0, 1, 2), (2, 1, 3), (3, 1, 4), (3, 4, 5)]
        report = check_assembly({'fold': combined((BASE+8, TRI), strip)})
        self.assertEqual(report['findings'], [
            dict(issueType='selfIntersection', shell=('fold', 1), faces=[(1, 4)])])
        self.assertFalse(report['ok'])
        self.assertEqual(report['shells'][1]['selfIntersections'], [(1, 4)])
        self.assertTrue(any('sharing a vertex' in s for s in report['blindSpots']))

    def test_near_is_not_contact(self):
        parts = {'panel': PLATE, 'trim': (BASE+[0, 0, .125], TRI)}
        report = check_assembly(parts, required=[('panel', 'trim')], near=.125)
        self.assertEqual(report['contacts'], [])
        self.assertEqual(issues(report), ['missingContact'])
        self.assertEqual(report['proximity'][0]['distance'], .125)
        self.assertEqual(check_assembly(parts, near=.1)['proximity'], [])
        touch = check_assembly({'panel': PLATE, 'trim': PLATE})
        self.assertEqual(touch['contacts'][0]['contactType'], 'touch')

    def test_containment(self):
        points, faces = box()
        inner = box(.25, .5)
        pair = [('outer', 'inner')]
        for rows in (faces, [row[::-1] for row in faces]):
            parts = {'outer': (points, rows), 'inner': inner}
            report = check_assembly(parts, required=pair, supports=['outer'])
            self.assertEqual(report['contacts'], [])
            self.assertEqual(report['containments'], [dict(inner=('inner', 0), outer=('outer', 0))])
            self.assertEqual(issues(report), ['missingContact', 'unsupported'])
            self.assertEqual(issues(check_assembly(parts, forbidden=pair)), ['forbiddenContainment'])
        for rows in (faces[:-1], faces[:-1]+[faces[-1][::-1]]):
            parts = {'outer': (points, rows), 'inner': inner}
            report = check_assembly(parts, forbidden=pair)
            self.assertEqual(report['unknown'], [dict(inner=('inner', 0), outer=('outer', 0))])
            self.assertEqual(issues(report), ['unresolvedContainment'])
        # A vertex near the diagonal of the outer face gives poorly conditioned
        # solid angles. The farthest inner vertex still resolves the enclosure.
        parts = {'outer': box(), 'inner': box([.5, .5, .001], .25)}
        report = check_assembly(parts, forbidden=pair)
        self.assertEqual(issues(report), ['forbiddenContainment'])
        # The bounding box of this ring encloses the object in its empty bore.
        ring = revolve([(1, -1), (2, -1), (2, 1), (1, 1)], segments=16, closed=True)
        parts = {'outer': ring, 'inner': box(-.25, .5)}
        report = check_assembly(parts, forbidden=pair)
        self.assertTrue(report['ok'])
        self.assertEqual(report['containments'], [])
        self.assertEqual(len(report['components']), 2)

    def test_many_shells(self):
        meshes = {str(i): box([3*(i % 20), 3*(i // 20), 0]) for i in range(400)}
        report = check_assembly(meshes)
        self.assertTrue(report['ok'])
        self.assertEqual(len(report['components']), 400)
        self.assertEqual(sum(s['triangleCount'] for s in report['shells']), 4800)
        json.dumps(report, allow_nan=False)

    def test_invalid(self):
        parts = {'a': PLATE, 'b': TAB}
        with measure() as calls:
            for bad in ({}, {' ': TAB}, {'a': (*TAB, [0])}, {'a': (BASE*0, TRI)},
                        {'a': (BASE+np.inf, TRI)}, {'a': (BASE, [(0, 1, 3)])}):
                self.assertRaises(ValueError, check_assembly, bad)
            for options in (dict(required=[('a', 'b')], forbidden=[('b', 'a')]),
                            dict(required=[('a', 'a')]), dict(forbidden=[('a', 'c')]),
                            dict(supports=['b'], floating=['b']), dict(floating=['x']),
                            dict(near=-1), dict(near=np.nan), dict(near=[0])):
                self.assertRaises(ValueError, check_assembly, parts, **options)
            for bad in ([], [[]], [[{}]], [[parts], [parts]]):
                self.assertRaises(ValueError, avoid_sets, bad)
            for mask in ([], [-1], [True], [1], [0, 0]):
                self.assertRaisesRegex(ValueError, 'candidate 1', avoid_sets,
                                       [[parts, {'a': (*TAB, mask)}]])
            self.assertRaises(ValueError, avoid_sets, [[parts]], fixed={'a': PLATE})
            self.assertRaises(ValueError, avoid_sets, [[parts]], allow=[('a', 'x')])
        self.assertEqual(calls, {})


def save(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for key, offset in [('support', 0), ('panel', .75), ('drop', 4)]:
        mesh = bpy.data.meshes.new(key)
        v, f = box()
        mesh.from_pydata(v, [], f)
        obj = bpy.data.objects.new(key, mesh)
        obj.location = [offset] * 3
        bpy.context.scene.collection.objects.link(obj)
    bpy.ops.wm.save_as_mainfile(filepath=path)


def read_parts():
    parts = {}
    for obj in bpy.context.scene.objects:
        parts[obj.name] = ([tuple(obj.matrix_world @ v.co) for v in obj.data.vertices],
                           [tuple(p.vertices) for p in obj.data.polygons])
    return parts


def reopen():
    # Headless Blender may mark a file dirty at load, before the first check.
    state = bpy.data.is_dirty
    parts = read_parts()
    count = len(bpy.data.meshes)
    report = check_assembly(parts, required=[('support', 'panel')], supports=['support'])
    assert report['findings'] == [dict(issueType='unsupported', shells=[('drop', 0)])], report
    assert report['components'] == [[('drop', 0)], [('panel', 0), ('support', 0)]]
    assert count == len(bpy.data.meshes) == 3
    assert bpy.data.is_dirty == state
    assert read_parts() == parts


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
if bpy.data.filepath:
    reopen()
    print('ASSEMBLY REOPEN PASSED')
else:
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(InspectionTests)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise RuntimeError('Assembly checks failed')
    save(sys.argv[sys.argv.index('--') + 1])
    print('ASSEMBLY CHECKS PASSED')
