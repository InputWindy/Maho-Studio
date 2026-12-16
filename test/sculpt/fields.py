"""Independent samples of the Azurite, Silver and Ivy geometric fields."""
from pathlib import Path
import sys
import unittest

import bpy
import numpy as np
from numpy.testing import assert_allclose, assert_array_equal

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.fields import displace, falloff, guard, ridge, wave
from sculpt.trace import measure
from botany.trace import measure as botanical_measure


class FieldTests(unittest.TestCase):
    def test_azurite(self):
        # Sample original tide._wavefield grid nodes, including the boundary.
        axis = np.linspace(-110., 110., 961, dtype=np.float32)[::40]
        x, y = np.meshgrid(axis, axis)
        points = np.stack((x, y), axis=-1)
        expected = np.zeros_like(x)
        actual = np.zeros_like(x, dtype=float)
        directional = np.zeros_like(actual)
        projected = np.zeros_like(actual)
        rng = np.random.default_rng(639)
        for angle, length, amplitude in ((7,9.31,.038), (31,5.1,.027), (-16,3.88,.024),
                                         (-57,3.26,.012), (22,2.27,.014), (48,1.79,.008),
                                         (-12,1.49,.007), (-73,1.35,.004), (24,1.05,.0035)):
            a = np.deg2rad(angle)
            along = np.sin(a)*x + np.cos(a)*y
            across = np.cos(a)*x - np.sin(a)*y
            phase = np.sin(.12*across+.08*along+rng.uniform(0,6.28))
            group = .83+.29*np.cos(.23*across-.07*along+rng.uniform(0,6.28))
            shift = rng.uniform(0,6.28)
            expected += .56*amplitude*group*np.sin(2*np.pi*along/length+phase+shift)
            # Replay the original single-precision phase including its rounding.
            actual += wave(2*np.pi*along/length+phase+shift, .56*amplitude, envelope=group)
            # Evaluate the projection independently at the operator's precision.
            s = np.sin(a)*x.astype(float) + np.cos(a)*y.astype(float)
            projected += .56*amplitude*group.astype(float)*np.sin(
                2*np.pi*s/length+phase.astype(float)+shift)
            directional += wave(phase.astype(float)+shift, .56*amplitude, envelope=group,
                                points=points, direction=(np.sin(a), np.cos(a)), wavelength=length)
        assert_allclose(directional, projected, rtol=0., atol=1e-14)
        assert_allclose(actual, expected, rtol=0., atol=2e-8)
        assert_allclose(wave(points=[0, 3, 4], direction=[0, 6, 8], wavelength=20), 1.)

    def test_silver(self):
        # Silver _mobility takes the minimum before applying the Hermite curve.
        pos = np.array([[2.,1.,-1.], [2.,1.,-.71], [2.,1.,-.42], [2.,1.,-.2], [5.,1.,1.]])
        anchors = [([2.,1.,-1.], .1), ([2.,1.,-.2], .16)]
        expected = np.ones(len(pos))
        mask = np.ones(len(pos))
        for center, radius in anchors:
            r = np.linalg.norm(pos-center, axis=1)
            expected = np.minimum(expected, np.maximum((r-radius)/.38, 0))
            mask = np.minimum(mask, falloff(r, radius, radius+.38))
        assert_allclose(mask, expected*expected*(3-2*expected))
        assert_allclose(mask[[0,1,3,4]], [0.,.5,0.,1.])
        normals = np.array([[1,0,0], [0,.6,.8], [.1,.2,.3], [0,-1,0], [0,0,-1]])
        amount = np.linspace(-2, 2, len(pos))
        result = displace(pos, normals, amount, mask)
        assert_allclose(result, pos + normals*amount[:,None]*mask[:,None])
        assert_array_equal(result[[0,3]], pos[[0,3]])

    def test_ivy(self):
        u = np.linspace(.47, .53, 7)[None,:]
        v = np.linspace(0, 1, 11)[:,None]
        width = .017-.01*v
        profile = np.exp(-((u-.5)/width)**2)
        assert_allclose(ridge(u-.5, width, -.15), -.15*profile)
        phase = 31*v+.14*u+1.32*np.sin(12*v)
        assert_allclose(wave(phase, 1.04), 1.04*np.sin(phase))
        sheet = displace(np.zeros((11,7,3)), [1,0,0], ridge(u-.5, width), mask=v)
        assert_allclose(sheet[...,0], profile*v)
        assert_array_equal(sheet[...,1:], 0.)

    def test_guard(self):
        p = np.array([[0.,0.,0.], [1.,0.,0.], [0.,1.,0.], [1.,1.,0.], [2.,2.,0.]])
        tris = [[0,1,2], [1,3,2]]
        target = p.copy()
        target[[1,3,4]] = [[-1,0,0], [.2,0,0], [3,4,5]]
        # Initially only the first face fails. Its first halving brings the
        # second face to 20% projected area, requiring a new check of both.
        self.assertRaises(ValueError, guard, p, target, tris, max_steps=1)
        out = guard(p, target, tris, max_steps=2)
        assert_allclose(out, [[0,0,0], [.5,0,0], [0,1,0], [.6,.5,0], [3,4,5]])
        assert_array_equal(target[1], [-1,0,0])
        assert_array_equal(p[1], [1,0,0])
        assert_array_equal(guard(p, out, tris, max_steps=0), out)
        assert_array_equal(guard(p[:,::-1], target[:,::-1], tris), out[:,::-1])
        assert_array_equal(guard(p, p, tris, min_ratio=1.), p)

    def test_composition(self):
        p = np.array([[0.,0.,0.], [1.,0.,0.], [0.,1.,0.]])
        with measure() as counts:
            mask = falloff(np.linalg.norm(p - p[0], axis=-1), .1, .9)
            height = wave(.1, .03, points=p, direction=(1,1,0), wavelength=3.)
            height += ridge(p[:,0], .4, -.01)
            candidate = displace(p, (0,0,1), height, mask)
            result = guard(p, candidate, [[0,1,2]])
        assert_array_equal(result[0], p[0])
        assert_array_equal(result[1:,2], height[1:])
        self.assertEqual(counts, {'falloff': 1, 'wave': 1, 'ridge': 1, 'displace': 1, 'guard': 1})

    def test_failures_and_scope(self):
        p = np.eye(3)
        face = [[0,1,2]]
        with botanical_measure() as unrelated, measure() as counts:
            wave()
            with self.assertRaises(ValueError), measure() as inner:
                ridge(1., .25)
                wave(points=p)
            self.assertEqual(inner, {'ridge': 1})
            self.assertRaises(ValueError, wave, points=p, direction=[0,0,0], wavelength=1)
            self.assertRaises(ValueError, wave, points=p, direction=[0,1,0], wavelength=0)
            self.assertRaises(ValueError, wave, np.inf)
            self.assertRaises(ValueError, ridge, 1, [1,0])
            self.assertRaises(ValueError, falloff, 1, 2, 2)
            self.assertRaises(ValueError, displace, p, p, 1., 1.1)
            self.assertRaises(ValueError, displace, p, [0,1], 1.)
            for invalid in ([], [[0,1]], [[0,1,1]], [[0,1,3]], [[-1,1,2]], [[0,1,2.]]):
                self.assertRaises(ValueError, guard, p, p, invalid)
            for invalid in (np.zeros_like(p), p[:2], np.full_like(p, np.nan)):
                self.assertRaises(ValueError, guard, invalid, invalid, face)
            self.assertRaises(ValueError, guard, p, np.full_like(p, np.inf), face)
            self.assertRaises(ValueError, guard, p, p, face, min_ratio=0)
            self.assertRaises(ValueError, guard, p, p, face, max_steps=-1)
            guard(p, p, face)
            wave()
        wave()
        self.assertEqual(counts, {'wave': 2, 'guard': 1})
        self.assertEqual(unrelated, {})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(FieldTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Sculpt field checks failed')
print('SCULPT FIELD CHECKS PASSED')
