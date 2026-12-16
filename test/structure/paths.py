"""Blender checks for the two structure path operators, using in-memory geometry."""
import json
from math import pi
from pathlib import Path
import sys
import unittest

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from structure.paths import branch, sweep


STEM = [(0, 0, 0), (0, 0, 2), (.3, 0, 3)]
Z = [(0, 0, 0), (0, 0, 1)]
SECTION = [(-1, -.5), (1, -.5), (1, .5), (-1, .5)]


class PathTests(unittest.TestCase):
    def solid(self, mesh_data):
        vertices, faces = mesh_data
        mesh = bpy.data.meshes.new('Section path')
        bm = bmesh.new()
        try:
            mesh.from_pydata(vertices, [], faces)
            self.assertFalse(mesh.validate())
            mesh.calc_loop_triangles()
            self.assertTrue(all(t.area > 0 for t in mesh.loop_triangles))
            bm.from_mesh(mesh)
            self.assertTrue(all(e.is_manifold and e.is_contiguous for e in bm.edges))
            self.assertGreater(bm.calc_volume(signed=True), 0)
        finally:
            bm.free()
            bpy.data.meshes.remove(mesh)
        return np.array(vertices), faces

    def test_reference_frames(self):
        # Includes both a vertical stretch and a non-planar reverse bend.
        path = [(0, 0, 0), (0, 0, 1), (0, 0, 2), (.4, .3, 3), (1, .2, 4),
                (1.2, -.5, 5.5), (.6, -.2, 6.5), (.4, .5, 7)]
        v, _ = self.solid(sweep(path, .1, segments=4))
        axes = (v.reshape(-1, 4, 3)[:, :2] - np.array(path)[:, None]) / .1
        at = .72
        child = branch(path, [(0, 0, 0), (1, 0, 0), (0, 0, 1)], at=at)
        print('PATH FRAMES', json.dumps(dict(path=path, axes=axes.tolist(), at=at, child=child)))

    def test_shoot(self):
        local = np.array([(0, 0, 0), (0, 0, .6), (.1, .2, 1)])
        parent = np.array(STEM)
        parent.flags.writeable = local.flags.writeable = False
        shoot = branch(parent, local, at=.45, inclination=pi/3, offset=.04, normal=(1, 0, 0))
        np.testing.assert_allclose(shoot[0], [.04, 0, .45*(2 + np.hypot(.3, 1))])
        np.testing.assert_allclose(np.subtract(shoot[1], shoot[0]), [.3*np.sqrt(3), 0, .3])
        radii = [.08, .05, .01]
        result = sweep(shoot, radii, segments=8)
        self.assertEqual(result, sweep(shoot, radii, segments=8))
        v, f = self.solid(result)
        self.assertEqual((len(v), len(f)), (24, 18))
        rings = v.reshape(-1, 8, 3)
        np.testing.assert_allclose(rings.mean(axis=1), shoot, atol=1e-14)
        norms = np.linalg.norm(rings - np.array(shoot)[:, None], axis=2)
        np.testing.assert_allclose(norms, np.repeat(radii, 8).reshape(-1, 8))
        twig = branch(shoot, Z, at=1)
        np.testing.assert_array_equal(twig[0], shoot[-1])
        last = np.subtract(shoot[-1], shoot[-2])
        np.testing.assert_allclose(np.subtract(twig[1], twig[0]), last / np.linalg.norm(last))

    def test_azimuth_and_knot(self):
        # Offset local coordinates with an ordered right-handed basis.
        local = np.vstack(([0, 0, 0], np.eye(3))) + [5, 0, 2]
        child = branch(Z, local, at=0, normal=(2, 0, 1), azimuth=pi/2,
                       inclination=pi/2, offset=.5)
        np.testing.assert_allclose(child, [(0, .5, 0), (0, .5, -1), (-1, .5, 0),
                                           (0, 1.5, 0)], atol=1e-14)
        path = [(0, 0, 0), (0, 0, 1), (3, 0, 1)]
        v, _ = sweep(path, .2, segments=4, normal=(1, 0, 0))
        child = branch(path, Z, at=.25, offset=.2, normal=(1, 0, 0))
        np.testing.assert_allclose(child[0], v[4])
        np.testing.assert_allclose(np.subtract(child[1], child[0]), np.array([3, 0, 1])/np.sqrt(10))

    def test_arch_and_twisted_section(self):
        arch = [(-2, 0, 0), (-1.4, 0, 1.4), (0, 0, 2), (1.4, 0, 1.4), (2, 0, 0)]
        options = dict(profile=SECTION, normal=(0, 1, 0))
        v, faces = self.solid(sweep(arch, .14, **options))
        np.testing.assert_allclose(v.reshape(-1, 4, 3)[:, :, 1], np.tile([-.14, .14, .14, -.14], (5, 1)))
        self.assertEqual(sweep(arch, .14, caps=False, **options)[1], faces[:-2])
        path = [(0, 0, h) for h in (0, 1, 2)]
        v, _ = self.solid(sweep(path, 1, twist=[0, pi/4, pi/2], profile=SECTION, normal=(1, 0, 0)))
        np.testing.assert_allclose(v[0], [-1, -.5, 0])
        np.testing.assert_allclose(v[-4], [.5, -1, 2])
        v, _ = sweep(Z, 1, twist=pi/2, normal=(1, 0, 0))
        self.assertEqual(len(v), 24)
        np.testing.assert_allclose(v[0], [0, 1, 0], atol=1e-14)

    def test_outline_and_precision(self):
        # A concave outline and an extra straight segment remain valid.
        self.solid(sweep(Z, 1, profile=[(0, 0), (1, 0), (2, 0), (2, 2), (1, 1), (0, 2)]))
        for bad in ([(0, 0), (1, 1), (0, 1), (2, 0)],
                    [(0, 0), (2, 0), (2, 2), (1, 0), (0, 2)],
                    [(0, 0), (2, 0), (1, 0), (1, 1)]):
            self.assertRaisesRegex(ValueError, 'profile|Profile', sweep, Z, 1, profile=bad)
        self.assertRaises(ValueError, branch, [(0, 0, 1e17), (0, 0, 2e17)], Z, at=.5)

    def test_rejections_and_accounting(self):
        with measure() as counts:
            sweep(branch(STEM, Z, at=.5), 1)
            for bad in ([], Z[:1], [(0, 0), (1, 1)], Z + Z[:1], Z + Z[1:],
                        Z + [(0, 0, .3)], Z + [(0, 1, np.nan)]):
                self.assertRaises(ValueError, sweep, bad, 1)
                self.assertRaises(ValueError, branch, bad, Z, at=0)
                self.assertRaises(ValueError, branch, Z, bad, at=0)
            for bad in (-1, 0, False, [1], [1, 0], [1, np.inf], 'radius'):
                self.assertRaises(ValueError, sweep, Z, bad)
            for options in (dict(segments=2), dict(segments=3.5), dict(profile=SECTION, segments=4),
                            dict(profile=SECTION[:2]), dict(profile=Z), dict(profile=SECTION*2),
                            dict(profile=[(0, 0), (1, 0), (2, 0)]), dict(caps=1),
                            dict(normal=(0, 0, 1)), dict(normal=(0, 0, 0)), dict(normal=(1, 0)),
                            dict(twist=[.1]), dict(twist=np.nan)):
                self.assertRaises(ValueError, sweep, Z, 1, **options)
            for bad in (1.01, -.1, np.inf, [.5], True):
                self.assertRaises(ValueError, branch, Z, Z, at=bad)
            for options in (dict(azimuth=None), dict(offset=np.nan), dict(inclination=[1]),
                            dict(normal=(0, 0, 1))):
                self.assertRaises(ValueError, branch, Z, Z, at=1, **options)
        self.assertEqual(counts, {'l2.sweep': 1, 'l2.branch': 1, 'loft': 1})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(PathTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Path checks failed')
print('PATHS CHECKS PASSED')
