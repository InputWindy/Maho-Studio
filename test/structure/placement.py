"""Blender-native checks of array attachments and cross-mesh intersections."""
from pathlib import Path
import sys
import unittest

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.forms import extrude
from sculpt.trace import measure
from structure.placement import attach, avoid


TRI = [(0, 1, 2)]
BASE = np.array([[0., 0, 0], [2, 0, 0], [0, 2, 0]])
FIN = np.array([[.2, .5, -1], [.8, .5, -1], [.5, .5, 1]])


def exhaustive(groups):
    """Independent full scan. No broad phase, cached candidates or allow list."""
    placed = {}
    result = [None] * len(groups)
    rejected = []
    for i, group in enumerate(groups):
        for j, (vertices, faces) in enumerate(group):
            tree = BVHTree.FromPolygons(vertices.tolist(), faces, all_triangles=True)
            for k, previous in placed.items():
                if tree.overlap(previous):
                    rejected.append((i, j, k))
                    break
            else:
                result[i] = j
                placed[i] = tree
                break
    return result, rejected


class PlacementTests(unittest.TestCase):
    def test_wall_trim(self):
        wall = BASE[:, [0, 2, 1]]
        with measure() as counts:
            p, frames = attach(wall, [.5, .25, .25], offset=[-.1, .1], angle=np.pi/4)
            np.testing.assert_allclose(p, [[.5, .1, .5], [.5, -.1, .5]])
            plate = np.array([[-.1, 0, 0], [.1, 0, 0], [0, 0, .5]])
            options = [(plate @ axes.T + point, TRI) for point, axes in zip(p, frames)]
            groups = [[(wall, TRI)], options]
            self.assertEqual(avoid(groups), dict(choices=[0, 1], rejected=[(1, 0, 0)], bvhTests=1))
            self.assertEqual(avoid(groups, allow=[(1, 0)]),
                             dict(choices=[0, 0], rejected=[], bvhTests=0))
        self.assertEqual(counts, {'l2.attach': 1, 'l2.avoid': 2})

    def test_sloped_anchors(self):
        # Re-evaluate on a deformed support. The triangle's winding controls normal offset.
        slope = np.array([[2., -1, .5], [5, 3, .5], [2, -1, 3]])
        origin, axes = attach(slope, [0, 0, 1], offset=.5, angle=np.pi/2)
        np.testing.assert_allclose(origin, [2.4, -1.3, 3])
        np.testing.assert_allclose(axes.T, [[0, 0, 1], [-.6, -.8, 0], [.8, -.6, 0]], atol=1e-15)
        weights = np.array([[.2, .3, .5], [0., 1., 0.]], np.float32)
        triangles = np.array([slope, slope[[0, 2, 1]]])[:, None]
        points, frames = attach(triangles, weights, angle=[.2, -.7])
        expected = weights.astype(float)
        expected /= expected.sum(axis=1, keepdims=True)
        np.testing.assert_allclose(points, expected @ triangles[:, 0])
        np.testing.assert_allclose(frames[0, :, :, 2], -frames[1, :, :, 2])
        np.testing.assert_allclose(np.linalg.det(frames), 1)
        identity = np.broadcast_to(np.eye(3), frames.shape)
        np.testing.assert_allclose(frames.swapaxes(-1, -2) @ frames, identity, atol=1e-15)
        tip, frame = attach(BASE, [0, .5, .5])
        np.testing.assert_array_equal(tip, [1., 1., 0.])
        np.testing.assert_array_equal(frame, np.eye(3))

    def test_rejection_and_order(self):
        # Same AABB overlap, but only one triangle crosses the support.
        near = FIN + [1., 1., 0.]
        groups = [[(BASE, TRI)], [(FIN, TRI), (near, TRI)], [(FIN, TRI)], [(FIN+4, TRI)]]
        expected = dict(choices=[0, 1, None, 0], rejected=[(1, 0, 0), (2, 0, 0)], bvhTests=3)
        self.assertEqual(avoid(groups), expected)
        self.assertEqual(avoid(groups), expected)
        self.assertEqual(avoid([groups[1], groups[0]])['choices'], [0, None])

    def test_masonry_and_indexed_triangles(self):
        # Compare a capped pentagonal prism with native loop triangle readback.
        prism = extrude([[0, 0, 0], [1, 0, 0], [1, 1, 0], [.5, 1.2, 0], [0, 1, 0]], [0, 0, .25])
        mesh = bpy.data.meshes.new('Support')
        try:
            mesh.from_pydata(prism[0], [], prism[1])
            explicit = np.array([t.vertices[:] for t in mesh.loop_triangles], np.int32)
        finally:
            bpy.data.meshes.remove(mesh)
        for support in (prism, (prism[0], explicit)):
            groups = [[support], [(FIN, TRI), (FIN+[2, 0, 0], TRI)]]
            self.assertEqual(avoid(groups)['choices'], [0, 1])

    def test_grid_against_exhaustive(self):
        rng = np.random.default_rng(97)
        groups = []
        for i in range(100):
            center = rng.uniform(-3, 3, 3)
            size = 2.**rng.integers(-4, 3)
            groups.append([(center + size*rng.normal(size=(3, 3)), TRI) for _ in range(3)])
        expected, rejected = exhaustive(groups)
        self.assertIn(None, expected)
        self.assertIn(1, expected)
        report = avoid(groups)
        self.assertEqual(report['choices'], expected)
        self.assertEqual(report['rejected'], rejected)

    def test_leaf_pairs(self):
        # Each row of pairs offers a crossing and a translated alternative.
        blade = np.array([[-.4, 0, 0], [0, -.8, 0], [.4, 0, 0], [0, .8, 0]])
        faces = np.array([(0, 1, 2), (0, 2, 3)], np.int32)
        groups = []
        for i in range(1024):
            center = [4*(i % 32 - 16), 4*(i // 32 - 16), -2]
            upright = blade[:, [0, 2, 1]] + center
            groups.append([(blade+center, faces)])
            groups.append([(upright, faces), (upright+[1, 0, 0], faces)])
        self.assertEqual(avoid(groups), dict(choices=[0, 1]*1024, bvhTests=1024,
                         rejected=[(i+1, 0, i) for i in range(0, 2048, 2)]))

    def test_invalid(self):
        weights = [1, 0, 0]
        valid = (BASE, TRI)
        with measure() as counts:
            for points in (BASE[:2], BASE*0, BASE+np.inf, [BASE[0], BASE[1], 2*BASE[1]]):
                self.assertRaises(ValueError, attach, points, weights)
            for bad in ([1, 1], [-.1, .6, .5], [0, 0, 0], [1, 0, np.nan]):
                self.assertRaises(ValueError, attach, BASE, bad)
            self.assertRaises(ValueError, attach, BASE, weights, angle=np.nan)
            self.assertRaises(ValueError, attach, BASE, weights, offset=np.inf)
            self.assertRaises(ValueError, attach, BASE, weights, angle=[0, 1], offset=[0, 1, 2])
            for groups in ([], [[]], [[(BASE*0, TRI)]], [[(BASE+np.inf, TRI)]], [[(BASE[:2], TRI)]]):
                self.assertRaises(ValueError, avoid, groups)
            for faces in ([], [[1, 2]], [[0, 1, 3]], [[-1, 1, 2]], [[0, 1, 1]],
                          [[False, 1, 2]], [[0., 1., 2.]], np.array([[0, 1, 1]]),
                          np.array([[0, 1, 3]], np.uint32), np.array(TRI, float)):
                self.assertRaisesRegex(ValueError, 'candidate 1', avoid, [[valid, (BASE, faces)]])
            for pair in ((0, 0), (0, 2), (True, 0), (-1, 1), (1,)):
                self.assertRaises(ValueError, avoid, [[valid], [valid]], allow=[pair])
        self.assertEqual(counts, {})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(PlacementTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Placement checks failed')
print('STRUCTURE PLACEMENT CHECKS PASSED')
