"""Factory Blender checks for sheet geometry and instance placement."""
from pathlib import Path
import sys
import unittest

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from structure.sheets import radial, sheet


class SheetTests(unittest.TestCase):
    def shell(self, result, volume=None):
        vertices, faces = result
        mesh = bpy.data.meshes.new('Sheet')
        bm = bmesh.new()
        try:
            mesh.from_pydata(vertices, [], faces)
            self.assertFalse(mesh.validate())
            mesh.calc_loop_triangles()
            self.assertTrue(all(t.area > 0 for t in mesh.loop_triangles))
            bm.from_mesh(mesh)
            self.assertTrue(all(v.is_manifold for v in bm.verts))
            self.assertTrue(all(e.is_manifold and e.is_contiguous for e in bm.edges))
            self.assertEqual(len(bm.verts) - len(bm.edges) + len(bm.faces), 2)
            self.assertGreater(bm.calc_volume(signed=True), 0)
            if volume is not None:
                self.assertAlmostEqual(bm.calc_volume(signed=True), volume, places=5)
        finally:
            bm.free()
            bpy.data.meshes.remove(mesh)
        front, back = np.split(np.array(vertices), 2)
        return (front+back)/2, np.linalg.norm(front-back, axis=1)

    def test_plate_and_corrugation(self):
        flat = sheet(3, 1, .1, segments=(1, 1))
        middle, depth = self.shell(flat, volume=.3)
        np.testing.assert_allclose(middle, [[0, -.5, 0], [0, .5, 0], [3, -.5, 0], [3, .5, 0]])
        np.testing.assert_allclose(depth, .1)
        self.assertTrue(all(z > 0 for x, y, z in flat[0][:4]))
        options = dict(segments=(12, 48), relief=lambda t, u: .02*np.cos(4*np.pi*u),
                       outline=lambda t, u: (0, .1*t))
        panel = sheet(3, 1, .01, **options)
        self.assertEqual(panel, sheet(3, 1, .01, **options))
        v, d = self.shell(panel)
        np.testing.assert_allclose(d, .01)
        grid = v.reshape(13, 49, 3)
        np.testing.assert_allclose(grid[-1, [0, 6, 12], 2], [.02, -.02, .02])
        np.testing.assert_allclose(grid[-1, [0, 48], 1], [-.4, .6])

    def test_profile_and_poles(self):
        widths = np.array([0, .6, 1, .8, 0])
        widths.flags.writeable = False
        blade = sheet(2, widths, lambda t, u: .01 + .004*t + .002*u*u, segments=(4, 8),
                      cup=lambda t: t*.05, ridges=[(0, .25, lambda t: .01*t),
                                                   (lambda t: t, .5, -.003)])
        v, d = self.shell(blade)
        self.assertEqual(len(v), 29)
        self.assertEqual(sum(len(f) == 3 for f in blade[1]), 32)
        np.testing.assert_allclose(v[[0, -1], :2], [[0, 0], [2, 0]])
        np.testing.assert_allclose(d[[0, -1]], [.01, .014])
        row = v[10:19]
        np.testing.assert_allclose(row[[0, 8], 1], [-.5, .5])
        np.testing.assert_allclose(row[[4, 6], 2], [.005-.003/np.e, .025/4+.005*np.exp(-4)-.003])
        np.testing.assert_allclose(d[[10, 14, 18]], [.014, .012, .014])

    def test_twisted_arc_and_trace(self):
        with measure() as counts:
            result = sheet(np.pi/2, lambda t: .4*(1-t*t), .008, segments=(32, 16),
                           twist=np.pi/2, bend=np.pi/2)
            zero = radial([dict(count=2), dict(count=3)])
        self.assertEqual(counts, {'l2.sheet': 1, 'l2.radial': 1, 'thicken': 1, 'twist': 1, 'bend': 1})
        np.testing.assert_array_equal(zero[0], np.zeros((5, 3)))
        v, d = self.shell(result)
        np.testing.assert_allclose(v[-1], (1, 0, 1), atol=1e-14)
        # Halfway, both 45 degree rotations act on the right edge.
        s = np.sqrt(.5)
        np.testing.assert_allclose(v[16*17+16], (s-.075, s*.15, 1-s+.075))
        np.testing.assert_allclose(d, .008)

    def test_radial_installation(self):
        layers = [dict(count=4, radius=2), dict(count=2, radius=.5, phase=np.pi/2,
                                               height=-.4, elevation=np.pi/2)]
        p, r = radial(layers)
        np.testing.assert_allclose(p, [[2, 0, 0], [0, 2, 0], [-2, 0, 0], [0, -2, 0],
                                       [0, .5, -.4], [0, -.5, -.4]], atol=1e-14)
        np.testing.assert_allclose(r[0], np.eye(3))
        np.testing.assert_allclose(r[4].T, [[0, 0, 1], [-1, 0, 0], [0, -1, 0]], atol=1e-14)
        axis = np.array([3, 4, 0])
        ref = np.array([3, 4, 7])
        origin = np.array([5, 1, -3])
        basis = np.array([[0, .8, .6], [0, -.6, .8], [1, 0, 0]])
        for _ in range(2):
            pos, frame = radial(layers, axis=axis, reference=ref, origin=origin)
            np.testing.assert_allclose(pos, origin + p @ basis.T, atol=1e-14)
            np.testing.assert_allclose(frame, basis @ r, atol=1e-14)
            np.testing.assert_allclose(np.linalg.det(frame), 1)
        np.testing.assert_array_equal(ref, [3, 4, 7])
        np.testing.assert_array_equal(axis, [3, 4, 0])
        # Plate mounted at the first ring.
        v, f = sheet(1, .4, .03, segments=(4, 2))
        mid, _ = self.shell(((np.asarray(v) @ frame[0].T + pos[0]).tolist(), f), volume=.012)
        np.testing.assert_allclose(mid[[1, -2]], [[5, 1, -1], [5, 1, 0]])

    def test_angular_sampling(self):
        # Large phase and near-parallel, still distinct, reference direction.
        p, r = radial([dict(count=4, radius=1, phase=1e30)], axis=(1, 2, 3),
                      reference=(1, 2+1e-14, 3))
        np.testing.assert_allclose(np.linalg.det(r), 1, atol=1e-14, rtol=0)
        np.testing.assert_allclose(p[0], -p[2], atol=1e-14)
        np.testing.assert_allclose(p[0] @ p[1], 0, atol=1e-14)
        for opts in (dict(bend=2*np.pi), dict(twist=np.pi), dict(relief=2, bend=1)):
            self.assertRaises(ValueError, sheet, 1, 1, .1, segments=(1, 1), **opts)
        self.assertRaises(ValueError, sheet, 1, [1, 0], [.1, .2], segments=(1, 1))

    def test_rejections(self):
        with measure() as counts:
            for args in ((0, 1, 1), (1, 0, 1), (1, 1, -1), (1, 1, True),
                         (1, [1, 0, 1], .1), (1, [1, 2], .1), (1, -1, .1)):
                self.assertRaises(ValueError, sheet, *args, segments=(2, 2))
            for opts in (dict(segments=(True, 2)), dict(segments=(3, 0)), dict(segments=(2., 4)),
                         dict(twist=np.inf), dict(relief=np.nan), dict(ridges=[(0, 0, 1)]),
                         dict(cup=['bad']), dict(outline=lambda t, u: (-t, 0)),
                         dict(outline=lambda t, u: (t*u*2, 0))):
                self.assertRaises(ValueError, sheet, 1, 1, .01, **opts)
            for bad in ([], [{}], [(1, 2)], [dict(count=True)], [dict(count=1.5)], [dict(count=0)],
                        [dict(count=1, radius=-1)], [dict(count=1, height=np.nan)],
                        [dict(count=1, radius=[1])], [dict(count=2, angle=.5)]):
                self.assertRaises(ValueError, radial, bad)
            for opts in (dict(axis=[0]*3), dict(origin=[1, 2]), dict(reference=[0, 0, -2])):
                self.assertRaises(ValueError, radial, [dict(count=2)], **opts)
        self.assertEqual(counts, {})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(SheetTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Sheets checks failed')
print('SHEETS CHECKS PASSED')
