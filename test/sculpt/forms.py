"""Independent Blender checks for indexed forms, without loading assets."""
from pathlib import Path
import sys
import unittest

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.forms import extrude, loft, revolve, thicken
from sculpt.trace import measure


BASE = np.array([(0., 0, 0), (2, 0, 0), (2, 1, 0), (0, 1, 0)])
QUAD = [(0, 1, 2, 3)]


def bevel_ring(z, w, d, cut):
    a, b = w/2, d/2
    return np.array([(x, y, z) for x, y in (
        (-a+cut, -b), (a-cut, -b), (a, -b+cut), (a, b-cut),
        (a-cut, b), (-a+cut, b), (-a, b-cut), (-a, -b+cut))])


class FormsTests(unittest.TestCase):
    def solid(self, result, volume=None):
        vertices, faces = result
        mesh = bpy.data.meshes.new('Indexed forms')
        bm = bmesh.new()
        try:
            mesh.from_pydata(vertices, [], faces)
            self.assertFalse(mesh.validate())
            mesh.calc_loop_triangles()
            self.assertTrue(all(t.area > 0 for t in mesh.loop_triangles))
            bm.from_mesh(mesh)
            self.assertTrue(all(e.is_manifold and e.is_contiguous for e in bm.edges))
            self.assertTrue(all(v.is_manifold for v in bm.verts))
            signed = bm.calc_volume(signed=True)
            self.assertGreater(signed, 0)
            if volume is not None:
                self.assertAlmostEqual(signed, volume, places=5)
        finally:
            bm.free()
            bpy.data.meshes.remove(mesh)
        return np.array(vertices), faces

    def test_correspondence(self):
        # masonry.needle and craft.loft, normalized height and base.
        rings = [bevel_ring(*r) for r in [(0, 1, .97, .04), (.11, .74, .72, .09),
                 (.27, .68, .61, .1), (.9, .13, .12, .022), (1, .012, .012, .001)]]
        points, faces = self.solid(loft(rings))
        np.testing.assert_array_equal(points.reshape(-1, 8, 3), rings)
        expected = [(a+j, a+(j+1)%8, a+(j+1)%8+8, a+j+8)
                    for a in range(0, 32, 8) for j in range(8)]
        self.assertEqual(faces[:-2], expected)
        self.assertEqual(faces[-2:], [tuple(range(7, -1, -1)), tuple(range(32, 40))])
        # Piece.stone / between with individually damaged upper corners.
        base = bevel_ring(0, 1.06, .82, .04)
        top = base*.66
        top[:, 2] = [.52, .54, .53, .52, .4, .49, .57, .56]
        v, f = self.solid(loft([base, top]))
        np.testing.assert_array_equal(v, np.vstack((base, top)))
        self.assertEqual(f[:8], expected[:8])
        self.assertEqual(loft([base, top], caps=False)[1], expected[:8])
        self.solid(loft([base[::-1], top[::-1]]))

    def test_axis_and_poles(self):
        origin = np.array([2., 1., -3.])
        axis = np.array([3., -4., 0.])
        z = axis/5
        v, f = self.solid(revolve([(0, 2), (1, 1), (0, -1)], 12,
                                  origin=origin, axis=axis), 3)
        self.assertEqual((len(v), len(f)), (14, 24))
        self.assertTrue(all(len(face) == 3 for face in f))
        np.testing.assert_allclose(v[[0, -1]], [origin+2*z, origin-z])
        ring = v[1:-1] - origin
        np.testing.assert_allclose(ring @ z, 1)
        np.testing.assert_allclose(np.linalg.norm(ring-z, axis=1), 1)
        self.solid(revolve([(0, 0), (1, 0), (1, 1)], 4), 2)
        self.solid(revolve([(1, 0), (1, 1), (.5, 1), (.5, 0)], 4, closed=True), 1.5)
        self.assertEqual(len(revolve([(1, 0), (1, 2)], 7, caps=False)[1]), 7)

    def test_plates(self):
        # craft.plate and the south-facing Piece.plate in the XZ plane.
        for base, delta in [(BASE, [0, 0, .75]), (BASE[:, [0, 2, 1]], [0, -.75, 0]),
                            (BASE[::-1], [.5, 1, .75])]:
            points, faces = self.solid(extrude(base, delta), 1.5)
            np.testing.assert_array_equal(points, np.vstack((base, base+delta)))
            self.assertEqual(extrude(base, delta, caps=False)[1], faces[:4])

    def test_shells(self):
        # Heightfield to fixed floor, and a sheet with a triangular tip.
        water = BASE.copy()
        water[:, 2] = [.21, .31, .1, .4]
        v, _ = self.solid(thicken(water, QUAD, water[:, 2]+1, normals=(0, 0, 4), offset=-1))
        np.testing.assert_array_equal(v[:4], water)
        np.testing.assert_allclose(v[4:], BASE-[0, 0, 1])
        blade = np.vstack((water, [1, 2, .5]))
        width = np.linspace(.08, .02, 5)
        faces = QUAD + [(3, 2, 4)]
        v, f = self.solid(thicken(blade, faces, width))
        self.assertEqual(len(f), 9)
        np.testing.assert_allclose((v[:5]+v[5:])*.5, blade)
        np.testing.assert_allclose(np.linalg.norm(v[:5]-v[5:], axis=1), width)
        self.solid(thicken(blade, [face[::-1] for face in faces], width, offset=1))

    def test_per_vertex_normals_and_partial_flip(self):
        # Moving corner 0 past 1 flips one triangle but leaves net area positive.
        direction = np.array([(4, 0, 1), (0, 0, 3), (0, 0, 1), (0, 0, 2)])
        v, f = self.solid(thicken(BASE, np.array(QUAD, dtype=np.uint8), .2,
                                  normals=direction, offset=1))
        np.testing.assert_allclose(v[4:], BASE)
        np.testing.assert_allclose(v[0], direction[0]*.2/np.sqrt(17))
        self.assertTrue(all(type(i) is int for face in f for i in face))
        with self.assertRaisesRegex(ValueError, 'reverses'):
            thicken(BASE, QUAD, 3, normals=direction, offset=1)
        grid = np.asarray([(x, y, 0) for y in range(3) for x in range(3)])
        triangles = [(a, a+1, a+4) for a in (0, 1, 3, 4)]
        triangles.extend((a, a+4, a+3) for a in (0, 1, 3, 4))
        _, faces = self.solid(thicken(grid, triangles, .4), 1.6)
        self.assertEqual(len(faces), 24)

    def test_inner_boundary_and_disjoint_components(self):
        frame = np.vstack((BASE, BASE*.5+[.5, .25, 0], BASE+[0, 3, 0]))
        faces = [(i, (i+1)%4, 4+(i+1)%4, i+4) for i in range(4)]
        faces.append((11, 10, 9, 8))
        _, result = self.solid(thicken(frame, faces, .2), .7)
        self.assertEqual(len(result), 22)

    def test_invalid_and_counts(self):
        with measure() as counts:
            loft([BASE, BASE+1])
            extrude(BASE, (0, 0, -1))
            revolve([(1, 0), (1, 2)])
            thicken(BASE, QUAD, .1)
            for bad in ([BASE], [BASE, BASE], [BASE, BASE[:3]], [BASE, BASE[::-1]+1],
                        [BASE, BASE*np.nan]):
                self.assertRaises(ValueError, loft, bad)
            for bad in ([(1, 1)], [(0, 0), (0, 1)], [(1, 0), (0, 1), (2, 2)],
                        [(1, 2), (1, 2)], [(-1, 0), (1, 1)]):
                self.assertRaises(ValueError, revolve, bad)
            for options in (dict(axis=(0, 0, 0)), dict(segments=2), dict(closed=True)):
                self.assertRaises(ValueError, revolve, [(1, 0), (1, 2)], **options)
            for delta in ([0, 0, 0], [1, 1, 0], [0, 0, np.inf]):
                self.assertRaises(ValueError, extrude, BASE, delta)
            warped = BASE.copy()
            warped[0, 2] = .2
            self.assertRaises(ValueError, extrude, warped, [0, 0, 1])
            collapsed = BASE.copy()
            collapsed[1] = collapsed[0]
            self.assertRaises(ValueError, thicken, collapsed, QUAD, .1)
            for bad in ([(0, 1, -1)], [(0, 1, 4)], [(0, 1, 2)], [(1, 1, 2, 3)],
                        [(0, 1, 2), (0, 3, 2)], QUAD*2, QUAD+[(3, 2, 1, 0)]):
                self.assertRaises(ValueError, thicken, BASE, bad, 1)
            for bad in (0, -1, np.nan, [1, 2], [1, 2, 0, 2]):
                self.assertRaises(ValueError, thicken, BASE, QUAD, bad)
            for normal in ((0, 0, 0), (1, 0, 0), (0, 0, -1), [(0, 0, 1)]*3):
                self.assertRaises(ValueError, thicken, BASE, QUAD, 1, normals=normal)
            self.assertRaises(ValueError, thicken, BASE, QUAD, 1, offset=2)
            self.assertRaises(ValueError, thicken, np.vstack((BASE, [3, 2, 0])),
                              [(0, 1, 2), (2, 3, 4)], .1)
        self.assertEqual(counts, dict(loft=1, extrude=1, revolve=1, thicken=1))


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(FormsTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Forms checks failed')
print('FORMS CHECKS PASSED')
