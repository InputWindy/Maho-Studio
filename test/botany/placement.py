"""Small static surfaces with one crossing visible only in a mixed-level pair."""
from math import pi
from pathlib import Path
import sys
from unittest import TestCase

import bpy
from mathutils import Euler
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from botany.pigment import lattice_noise, mix_pigments
from botany.placement import check_clearance, solve_poses
from botany.trace import measure


check = TestCase()
check.assertEqual(bpy.app.version, (4, 5, 13))
with measure() as calls:
    noise = lattice_noise(14, 5, 3, 1, 1)
    check.assertEqual(noise.shape, (3, 5))
    check.assertEqual(noise.dtype, np.float32)
    np.testing.assert_array_equal(noise, lattice_noise(np.random.default_rng(14), 5, 3, 1, 1))
    check.assertFalse(np.array_equal(noise, lattice_noise(15, 5, 3, 1, 1)))
    np.testing.assert_allclose(noise[0, 1], noise[0, 0]*.84375 + noise[0, -1]*.15625)
    with check.assertRaises(ValueError):
        lattice_noise(14, 5, 0, 1, 1)
    with check.assertRaises(ValueError):
        lattice_noise(None, 5, 3, 1, 1)
    black, red, green, blue = np.zeros(3), *np.eye(3)
    dye = mix_pigments(black, red, [0, .5, 1], overlays=[(green, [[0], [1]])],
                       shade=2, additive=[(blue, .25)])
    np.testing.assert_array_equal(dye, [[[0, 0, .25], [1, 0, .25], [2, 0, .25]],
                                        [[0, 2, .25]] * 3])
    for invalid in [1.1, -.2, np.nan]:
        with check.assertRaises(ValueError):
            mix_pigments(red, green, invalid)
    with check.assertRaises(ValueError):
        mix_pigments(red, green, .5, overlays=[((1, 2), .7)])
    check.assertEqual(calls, {'pigment': 4})


def triangle(vertices):
    mesh = bpy.data.meshes.new('Patch')
    mesh.from_pydata(vertices, [], [(0, 1, 2)])
    return mesh


def instance(mesh):
    obj = bpy.data.objects.new('Sample', mesh)
    bpy.context.collection.objects.link(obj)
    obj.location = (3, 5, -2)
    obj.scale = (2, 1, 1)
    return obj


floor = triangle([(0, 0, 0), (1, 0, 0), (0, 1, 0)])
distant = triangle([(4, 0, 0), (5, 0, 0), (4, 1, 0)])
vertical = triangle([(.25, .1, -1), (.25, .1, 1), (.25, .6, 0)])
a, b = instance(distant), instance(vertical)
parts = {a: [distant, floor], b: [vertical]}
anchors = {o: (o.location[:], o.scale[:]) for o in parts}
original = {o: o.rotation_euler[:] for o in parts}
bpy.context.view_layer.update()
hit = dict(pairsAtAllLevels=2, bvhTests=1, intersections=1, contacts=[[a.name, 1, b.name, 0]])
check.assertEqual(check_clearance(parts), hit)
with check.assertRaisesRegex(ValueError, 'No free orientation'):
    solve_poses(parts, lambda obj: [Euler((0, 0, .02))])
check.assertEqual(original, {o: o.rotation_euler[:] for o in parts})
with check.assertRaises(ValueError):
    check_clearance({a: [], b: [vertical]})
with check.assertRaises(ValueError):
    solve_poses(parts, lambda obj: [Euler((np.nan, 0, 0))])


def candidates(obj):
    yield obj.rotation_euler.copy()
    if obj == a:
        yield Euler((0, 0, pi))


with measure() as calls:
    # Only A can move. B must be promoted ahead of A to free this site.
    solve_poses(parts, candidates)
    check.assertAlmostEqual(a.rotation_euler.z, pi, places=6)
    check.assertEqual(b.rotation_euler[:], original[b])
    check.assertEqual(anchors, {o: (o.location[:], o.scale[:]) for o in parts})
    bpy.context.view_layer.update()
    check.assertEqual(check_clearance(parts), dict(pairsAtAllLevels=2, bvhTests=0,
                                                  intersections=0, contacts=[]))
    # Deliberately invalidate the placement. No cached search result may survive.
    a.rotation_euler = original[a]
    bpy.context.view_layer.update()
    check.assertEqual(check_clearance(parts), hit)
    check.assertEqual(calls, {'pose': 1, 'clearance': 2})

print('PLACEMENT_CHECKS_PASSED')
