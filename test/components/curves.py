"""In-memory comparison of curve components, branch anchors and sheet correspondence."""
import json
from pathlib import Path
import sys
import unittest

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from components.curves import curve_member, sample_curve
from sculpt.trace import measure
from structure.paths import branch, path_anchors, sweep
from structure.sheets import sheet


CUBIC = [(0, 0, 0), (.1, 0, 1), (.7, 1, 2), (1, 2, 2)]
LINE = [(0, 0, 0), (0, 0, 2)]
PROFILE = [(-2, -.5), (2, -.5), (2, .5), (-2, .5)]


class CurveTests(unittest.TestCase):
    def test_batch_matches_branch(self):
        parent = [(0, 0, 0), (0, 0, 1), (3, 0, 1)]
        local = np.vstack(([0, 0, 0], np.eye(3))) + [6, 7, 8]
        at = [1, 0, .25, .84, .1, .25]
        azimuth = [.2, -.1, .4, -.7, .2, .4]
        offset = [.1, 0, .8, -.1, -.2, .8]
        opts = dict(inclination=.8, normal=(1, 0, 0))
        with measure() as counts:
            p, r = path_anchors(parent, at, azimuth=azimuth, offset=offset, **opts)
            for i, fraction in enumerate(at):
                child = branch(parent, local, at=fraction, azimuth=azimuth[i],
                               offset=offset[i], **opts)
                np.testing.assert_array_equal((local-local[0]) @ r[i].T + p[i], child)
        self.assertEqual(counts, {'l2.path_anchors': 1, 'l2.branch': len(at)})
        np.testing.assert_array_equal(p[2], p[-1])
        np.testing.assert_allclose(np.linalg.det(r), 1, rtol=1e-14)
        p, r = path_anchors(LINE, .25, normal=(1, 0, 0))
        np.testing.assert_array_equal(p, [[0, 0, .5]])
        np.testing.assert_array_equal(r, [np.eye(3)])

    def test_sampling_against_kernel(self):
        result = {}
        for mode in ('parameter', 'arcLength'):
            path = sample_curve(CUBIC, steps=35, samplingType=mode)
            result[mode] = path.tolist()
            np.testing.assert_array_equal(path[[0, -1]], [CUBIC[0], CUBIC[-1]])
        _, _, info = curve_member(CUBIC, .03, steps=35, return_info=True)
        np.testing.assert_array_equal(info['positions'], result['parameter'])
        print('CURVE FRAMES', json.dumps(dict(controls=CUBIC, frames=info['frames'].tolist(), **result)))

    def test_multispan_and_planar(self):
        controls = [(x, 2) for x in (0, 1, 2, 3, 5, 7, 9)]
        path = sample_curve(controls, steps=4)
        np.testing.assert_allclose(path[:, 0], [0, 1.5, 3, 6, 9])
        self.assertEqual(path.shape, (5, 2))
        # The first interval after the shared endpoint must interpolate from it.
        path = sample_curve(controls, steps=18, samplingType='arcLength', resolution=2)
        np.testing.assert_allclose(path[:, 0], np.linspace(0, 9, 19), atol=1e-13)
        np.testing.assert_allclose(path[:, 1], 2)
        poly = [(0, 0), (1, 0), (1, 3)]
        np.testing.assert_array_equal(sample_curve(poly, pathType='Polyline'), poly)
        resampled = sample_curve(poly, pathType='Polyline', samplingType='arcLength', steps=4)
        np.testing.assert_array_equal(resampled, [(0, 0), (1, 0), (1, 1), (1, 2), (1, 3)])

    def test_taper_and_sweep_compatibility(self):
        controls = np.array(CUBIC)
        controls.flags.writeable = False
        t = np.linspace(0, 1, 21)[:, None]
        a, b, c, d = controls
        old = (1-t)**3*a + 3*(1-t)**2*t*b + 3*(1-t)*t*t*c + t**3*d
        keys = [(0, .06), (.35, .03), (1, .04)]
        radii = np.interp(t.ravel(), *zip(*keys))
        opts = dict(profile=PROFILE, normal=(1, 0, 0), twist=.42*t.ravel(), caps=False)
        expected = sweep(old, radii, **opts)
        self.assertEqual(curve_member(old, radii, pathType='Polyline', **opts), expected)
        with measure() as counts:
            v, f = curve_member(controls, keys, steps=20, **opts)
        self.assertEqual(counts, {'l3.curve_member': 1, 'loft': 1})
        np.testing.assert_allclose(v, expected[0], atol=1e-14)
        self.assertEqual(f, expected[1])

    def test_width_height_and_end_frames(self):
        v, f, data = curve_member(LINE, pathType='Polyline', steps=8, profile=PROFILE,
                                  width=[(0, .6), (.5, .2), (1, .4)], height=.15,
                                  twist=[(0, 0), (1, np.pi/2)], normal=(1, 0, 0),
                                  return_info=True)
        p, frames = data['positions'], data['frames']
        np.testing.assert_array_equal(p[[0, -1]], LINE)
        np.testing.assert_allclose(frames[0], np.eye(3))
        np.testing.assert_allclose(frames[-1], [[0, -1, 0], [1, 0, 0], [0, 0, 1]], atol=1e-14)
        local = (np.asarray(v)[data['rings']] - p[:, None]) @ frames
        np.testing.assert_allclose(np.ptp(local, axis=1)[[0, 4, -1]],
                                   [[.6, .15, 0], [.2, .15, 0], [.4, .15, 0]], atol=1e-14)
        mesh = bpy.data.meshes.new('Curved component')
        bm = bmesh.new()
        try:
            mesh.from_pydata(v, [], f)
            self.assertFalse(mesh.validate())
            mesh.calc_loop_triangles()
            self.assertTrue(all(t.area > 0 for t in mesh.loop_triangles))
            bm.from_mesh(mesh)
            self.assertTrue(all(e.is_manifold and e.is_contiguous for e in bm.edges))
            self.assertGreater(bm.calc_volume(signed=True), 0)
        finally:
            bm.free()
            bpy.data.meshes.remove(mesh)

    def test_intersections(self):
        angle = np.linspace(0, np.pi/2, 20)
        path = np.column_stack((np.cos(angle), np.sin(angle), np.zeros_like(angle)))
        with self.assertRaisesRegex(ValueError, 'Local fold at segment [0-9]+, profile vertex'):
            curve_member(path, 2, pathType='Polyline')
        curve_member(path, .2, pathType='Polyline')
        t = np.linspace(-1.5, 1.5, 61)
        crossing = np.column_stack((t*t-1, t*(t*t-1), np.zeros_like(t)))
        with self.assertRaisesRegex(ValueError, 'Self-intersection at segment .*profile edge .*segment'):
            curve_member(crossing, .02, pathType='Polyline')
        crossing[:, 2] = t*.2
        curve_member(crossing, .02, pathType='Polyline')

    def test_sheet_indices(self):
        for widths in ([1, 1, 1], [0, .8, .3], [0, 1, 0]):
            opts = dict(segments=(2, 3), bend=.2, twist=.15, outline=lambda t, u: (.03*u, 0))
            v, f, grid = sheet(2, widths, .02, return_info=True, **opts)
            self.assertEqual((v, f), sheet(2, widths, .02, **opts))
            front, back, other = grid['front'], grid['back'], grid['opposite']
            np.testing.assert_array_equal(other[front], back)
            np.testing.assert_array_equal(other[other], np.arange(len(v)))
            np.testing.assert_array_equal(grid['row'][front], np.repeat(np.arange(3), 4).reshape(3, 4))
            np.testing.assert_allclose(grid['t'], grid['row']/2)
            for i, width in enumerate(widths):
                np.testing.assert_array_equal(grid['column'][back[i]], np.arange(4) if width else 0)
                np.testing.assert_allclose(grid['u'][front[i]], np.linspace(-1, 1, 4) if width else 0)
            walls = [(a, other[a], other[b], b) for a, b in grid['boundary']]
            self.assertEqual(walls, f[2*2*3:])

    def test_rejections(self):
        with measure() as counts:
            for bad in ([], [[.5]], -.1, 1.1, np.inf, True):
                self.assertRaises(ValueError, path_anchors, LINE, bad)
            self.assertRaises(ValueError, path_anchors, LINE, [0, 1], offset=[0, 1, 2])
            self.assertRaises(ValueError, path_anchors, LINE, [0, 1], inclination=np.nan)
            self.assertRaises(ValueError, path_anchors, LINE, [0, 1], normal=(0, 0, 1))
            self.assertRaises(ValueError, sheet, 1, 1, .1, return_info=1)
            for bad in (LINE, CUBIC[:-1], CUBIC + LINE, CUBIC[:1]*4,
                        CUBIC[:-1] + CUBIC[:1], np.ones((4, 4))):
                self.assertRaises(ValueError, sample_curve, bad)
            for bad in (dict(steps=True), dict(steps=0), dict(steps=1.5), dict(resolution=2),
                        dict(samplingType='arcLength', resolution=1), dict(samplingType='other'),
                        dict(pathType='Other')):
                self.assertRaises(ValueError, sample_curve, CUBIC, **bad)
            for bad in ({}, dict(radius=.1, height=1), dict(width=1), dict(width=1, height=-1),
                        dict(radius=0), dict(radius=[.1, .2]), dict(radius=[(0, 1), (.8, 1)]),
                        dict(radius=[(0, 1), (0, 2), (1, .1)]),
                        dict(radius=[(0, 1), (.01, -.01), (1, 1)]),
                        dict(radius=.1, twist=[(0, 0), (1, np.pi)], steps=1),
                        dict(radius=.1, return_info=1), dict(radius=.1, caps=1),
                        dict(radius=.1, profile=PROFILE, segments=4)):
                self.assertRaises(ValueError, curve_member, CUBIC, **bad)
        self.assertEqual(counts, {})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(CurveTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Curve component checks failed')
print('CURVE CHECKS PASSED')
