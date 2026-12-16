"""Independent section and centerline checks in the approved Blender runtime."""
from pathlib import Path
import sys
import unittest

import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.deform import bend, shear, taper, twist
from sculpt.trace import measure


def close(actual, expected):
    np.testing.assert_allclose(actual, expected, atol=2e-14, rtol=2e-14)


class DeformationTests(unittest.TestCase):
    def test_chamfered_column(self):
        # Piece.stone, upper corner shaft. Compare the actual eight corners of both rings.
        x, y, z = 3, -1, 7
        h = 1.45
        ring = [(-.16,-.18), (.16,-.18), (.18,-.16), (.18,.16),
                (.16,.18), (-.16,.18), (-.18,.16), (-.18,-.16)]
        points = np.array([[(x+u, y+v, k) for u,v in ring] for k in (z,z+h)])
        result = taper(points, .05, origin=(x,y,z), region=(0,h))
        np.testing.assert_array_equal(result[0], points[0])
        close(result[1], [(x+.05*u, y+.05*v, z+h) for u,v in ring])
        close(taper([[2,0,z] for z in (-1,0,1,2,3)], 0, region=(0,2)),
              [[2,0,-1], [2,0,0], [1,0,1], [0,0,2], [0,0,3]])

    def test_protected_strata(self):
        # A single transverse slip component of ridge._shear with three mobilities.
        points = np.array([[1,2,z] for z in (-1,0,2.5,5,9)])
        result = shear(points, -2, direction=(6,-8,7), region=(0,5), mask=[1,1,.5,0,1])
        close(result, points + np.outer([0,0,-.5,0,-2], [.6,-.8,0]))

    def test_twist_and_row_phase(self):
        points = [[1,0,z] for z in (-1,0,1,2,3)]
        close(twist(points, np.pi, region=(0,2)),
              [[1,0,-1], [1,0,0], [0,1,1], [-1,0,2], [-1,0,3]])
        # Nonuniform heights but quadratic row phase, as in _corolla.
        rows = np.array([[1,0,h] for h in (0,.15,.8,1)])
        t = np.arange(4) / 3
        result = twist(rows, .83, region=(-1,0), mask=t*t)
        close(np.arctan2(result[:,1], result[:,0]), .83*t*t)
        close(np.linalg.norm(result[:,:2], axis=-1), np.ones(4))

    def test_arc_and_continuation(self):
        a, b = 1, 1+np.pi/2
        points = [[0,0,0], [0,0,a], [0,0,b], [0,0,b+2], [.25,1,b+2]]
        close(bend(points, np.pi/2, region=(a,b)),
              [[0,0,0], [0,0,1], [1,0,2], [3,0,2], [3,1,1.75]])
        close(bend([0,0,1], -np.pi, mask=.5), [-2/np.pi,0,2/np.pi])
        self.assertAlmostEqual(bend([0,0,1], 1e-12)[0], 5e-13, delta=1e-27)
        # Independent arclength from signed angular increments around the circle.
        for angle in (-4.2, 2.5):
            t = np.linspace(0, 1, 81)
            radius = 3/angle
            x, y, z = bend(np.column_stack((t*0,t*0,3*t)), angle, region=(0,3)).T
            close(np.hypot(x-radius, z), np.full_like(t, abs(radius)))
            phase = np.unwrap(np.arctan2(z/radius, 1-x/radius))
            close(np.diff(phase)*radius, 3*np.diff(t))

    def test_grass_sections(self):
        # Compare with blade's independent tangent integration and rotating span
        # in the constant-curvature, fixed-azimuth case. Include both skin layers.
        length, turn, roll = 1.7, 1.2, -.7
        t = np.linspace(0,1,81)
        u = np.linspace(-1,1,7)[None,:]
        width = .04*(1-t[:,None])
        x = u*width
        fold = (1-abs(u))*width*.36*np.sin(np.pi*t[:,None])**.55
        half = .00144*(1-.76*t[:,None])
        tangent = np.column_stack((np.sin(turn*t), t*0, np.cos(turn*t)))
        spine = np.vstack(([0,0,0], np.cumsum((tangent[:-1]+tangent[1:])*length/160, axis=0)))
        across = np.array([0,1,0])
        lateral = np.cross(across, tangent)
        span = lateral*np.cos(roll*t[:,None]) + across*np.sin(roll*t[:,None])
        face = np.cross(span, tangent)
        for y in (fold+half, fold-half):
            flat = np.stack((x,-y,np.broadcast_to(length*t[:,None], x.shape)), axis=-1)
            curved = bend(twist(flat, roll, region=(0,length)), turn, region=(0,length))
            offsets = x[...,None]*span[:,None,:] + y[...,None]*face[:,None,:]
            # The composite trapezoid error bound for each tangent component.
            bound = length * turn**2 / (12*80**2)
            np.testing.assert_allclose(curved, spine[:,None,:]+offsets, atol=bound, rtol=0)
            close(curved-curved[:,3:4], offsets-offsets[:,3:4])

    def test_rotated_frame(self):
        axis = np.array([2.,3.,-1.])
        axis /= np.linalg.norm(axis)
        side = np.array([3.,-2.,0.])
        side /= np.linalg.norm(side)
        basis = np.array([side, np.cross(axis,side), axis])
        origin = np.array([-2.,8.,-9.])
        points = np.array([[-2,1,-1],[1,2,.5],[1,0,2]])
        for op in (bend, twist, taper, shear):
            options = dict(direction=2*side+axis) if op in (bend, shear) else {}
            result = op(points@basis+origin, 1.7, axis=3*axis, origin=origin, **options)
            close(result, op(points, 1.7)@basis+origin)

    def test_identity_measurement_and_errors(self):
        source = np.arange(36).reshape(4,3,3)[:,::-1] / 10
        original = source.copy()
        source.flags.writeable = False
        for op in (bend, twist, taper, shear):
            np.testing.assert_equal(op(source, 1 if op == taper else 0), original)
            options = dict(mask=np.array([0,.5,1,0])[:,None])
            with measure() as counts:
                result = op(source, .5, **options)
                for bad in (dict(region=(1,1)), dict(region=(3,1)), dict(region=(0,np.inf)),
                            dict(mask=-.1), dict(mask=1.1), dict(mask=np.nan), dict(mask=[1,2,0,1]),
                            dict(mask=np.ones(2)), dict(axis=(0,0,0)), dict(origin=(0,0))):
                    self.assertRaises(ValueError, op, source, .5, **bad)
                self.assertRaises(ValueError, op, [1,2], .5)
                self.assertRaises(ValueError, op, [1,2,np.nan], .5)
                self.assertRaises(ValueError, op, source, np.inf)
                self.assertRaises(ValueError, op, source, [.5])
            self.assertEqual(counts, {op.__name__: 1})
            self.assertEqual(result.shape, source.shape)
            self.assertFalse(np.shares_memory(result, source))
            np.testing.assert_equal(result[[0,3]], original[[0,3]])
            np.testing.assert_equal(result, op(source, .5, **options))
            np.testing.assert_equal(source, original)
        for op in (bend, shear):
            for direction in ((0,0,0), (0,0,-1)):
                self.assertRaises(ValueError, op, source, .5, direction=direction)
        self.assertRaises(ValueError, taper, source, -.1)


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(DeformationTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Deformation checks failed')
print('DEFORM CHECKS PASSED')
