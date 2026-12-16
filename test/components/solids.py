"""Independent native checks of sectional solids, transformations and provenance."""
from pathlib import Path
import sys
import unittest

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from components.common import (batch_meshes, bead_profile, chamfer_profile,
                               ellipse_profile, part_seed, ring_profile)
from components.layout import place_parts
from components.solids import section_body
from sculpt.forms import revolve
from sculpt.trace import measure
from structure.placement import attach
from structure.sheets import radial


BASE = [(-2, -1), (2, -1), (2, 1), (-2, 1)]
LEVELS = [dict(z=0), dict(z=1)]
TRI = ([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [(0, 1, 2)])


def read_solid(vertices, faces):
    mesh = bpy.data.meshes.new('Readback')
    bm = bmesh.new()
    try:
        mesh.from_pydata(vertices, [], faces)
        if mesh.validate():
            raise ValueError('Unexpected native repair')
        bm.from_mesh(mesh)
        if not all(e.is_contiguous for e in bm.edges):
            raise ValueError('Expected closed and consistently oriented edges')
        return bm.calc_volume(signed=True), np.array([p.normal[:] for p in mesh.polygons])
    finally:
        bm.free()
        bpy.data.meshes.remove(mesh)


class SolidTests(unittest.TestCase):
    def test_profiles(self):
        with measure() as counts:
            corners = chamfer_profile(BASE, [.25, 0, .5, 0])
            self.assertEqual(corners, [[-2, -.75], [-1.75, -1], [2, -1],
                                       [2, .5], [1.5, 1], [-2, 1]])
            ellipse = ellipse_profile(2, 1, 4)
            np.testing.assert_allclose(ellipse, [[2, 0], [0, 1], [-2, 0], [0, -1]], atol=1e-15)
            bead = bead_profile(2, .5, 8)
            self.assertEqual((bead[0], bead[4], bead[-1]), ([0, -.5], [2, 0], [0, .5]))
            ring = ring_profile(3, .5, .25, 12)
            self.assertEqual(ring[0], [3.5, 0])
            for mesh in (revolve(bead, 32), revolve(ring, 48, closed=True)):
                self.assertGreater(read_solid(*mesh)[0], 0)
        self.assertEqual(counts, {'util.chamfer_profile': 1, 'util.ellipse_profile': 2,
                                  'util.bead_profile': 1, 'util.ring_profile': 1, 'revolve': 2})

    def test_sloped_trim(self):
        layers = [dict(z=0), dict(z=1, scale=(.75, 1), offset=(.5, 0)),
                  dict(z=2, scale=.5, offset=(.5, .4), slope=(.2, -.3), cut=.1)]
        with measure() as counts:
            v, f, info = section_body(BASE, layers, cut=.2, return_info=True)
        self.assertEqual(counts, {'l3.section_body': 1, 'loft': 1})
        self.assertEqual(info['corners'], [0, 0, 1, 1, 2, 2, 3, 3])
        self.assertEqual(info['sections'][2], list(range(16, 24)))
        self.assertEqual(f[info['sides'][1][7]], (15, 8, 16, 23))
        np.testing.assert_allclose(v[16], [-.5, 0, 2 - .2 + .12])
        volume, normals = read_solid(v, f)
        self.assertGreater(volume, 0)
        np.testing.assert_allclose(normals[info['bottom']], [0, 0, -1])
        np.testing.assert_allclose(normals[info['top']], np.array([-.2, .3, 1])/np.sqrt(1.13),
                                   atol=2e-7)
        for bottom, top in ((False, False), (True, False), (False, True), (True, True)):
            _, partial, data = section_body(BASE, layers, cut=.2, caps=(bottom, top),
                                            return_info=True)
            self.assertEqual(partial, f[:-2] + [f[-2]] * bottom + [f[-1]] * top)
            self.assertEqual(data['bottom'], 16 if bottom else None)
            self.assertEqual(data['top'], 16 + bottom if top else None)

    def test_broken_slab(self):
        # Clockwise L-shaped slab. A 2x2 square less a unit square, thickness one.
        outline = [(0, 0), (0, 2), (1, 2), (1, 1), (2, 1), (2, 0)]
        v, f = section_body(outline, LEVELS)
        volume, normals = read_solid(v, f)
        self.assertAlmostEqual(volume, 3.)
        np.testing.assert_allclose(normals[-2:], [[0, 0, -1], [0, 0, 1]])
        v, f = section_body(outline, LEVELS, cut=.125, cut_units='fraction')
        np.testing.assert_allclose(v[:2], [[.25, 0, 0], [0, .25, 0]])
        self.assertGreater(read_solid(v, f)[0], 0)
        self.assertEqual(section_body(outline, LEVELS, caps=False)[1],
                         section_body(outline, LEVELS)[1][:-2])

    def test_identity_and_batch(self):
        with measure() as counts:
            before = {name: part_seed(91, 'area', name, 'width') for name in ('a', 'b')}
            after = {name: part_seed(91, 'area', name, 'width') for name in ('b', 'c', 'a')}
            self.assertEqual(before, {name: after[name] for name in before})
            self.assertNotEqual(before['a'], before['b'])
            v, f, info = batch_meshes([TRI, TRI], ids=['a', 4], smooth=[False, True],
                                       return_info=True)
        self.assertEqual(counts, {'util.part_seed': 5, 'util.batch_meshes': 1})
        self.assertEqual(v, TRI[0]*2)
        self.assertEqual(f, [(0, 1, 2), (3, 4, 5)])
        self.assertEqual(info['parts'][1], dict(id=4, smooth=True, vertices=(3, 6), faces=(1, 2)))
        self.assertEqual(before['a'], 1252059211121301125)
        self.assertNotEqual(part_seed(1, 'a/b'), part_seed(1, 'a', 'b'))
        self.assertNotEqual(part_seed(1, '1'), part_seed(1, 1))

    def test_radial_mirror(self):
        tile = section_body(BASE, LEVELS)
        with measure() as counts:
            sites = radial([dict(count=4, radius=5)])
            v, f, info = place_parts(*sites, tile, ids=['a', 'b', 'c', 'd'],
                                     scale=[(1, 1, 1), (-1, 2, 1), (1, 1, 1), (1, 1, 1)],
                                     offset=(1, 0, 0), angle=np.pi/2,
                                     sockets={'tip': (2, 1, 1)}, return_info=True)
        self.assertEqual(counts, {'l2.radial': 1, 'l3.place_parts': 1, 'util.batch_meshes': 1})
        parts = info['parts']
        self.assertEqual([p['mirrored'] for p in parts], [False, True, False, False])
        self.assertAlmostEqual(read_solid(v, f)[0], 40.)
        np.testing.assert_allclose(parts[1]['sockets']['tip'], [2, 4, 1])
        np.testing.assert_allclose(v[14], [2, 4, 1])
        np.testing.assert_allclose(parts[1]['matrix'] @ np.array([2., 1., 1., 1.]), [2, 4, 1, 1])
        self.assertEqual(parts[1]['faces'], (6, 12))
        self.assertEqual(f[6], (8, 12, 13, 9))

    def test_attachments_and_variants(self):
        anchors = attach(TRI[0], [[[1, 0, 0], [0, 1, 0]]])
        tile = section_body(BASE, LEVELS)
        params = dict(ids=[101, 102], sockets=[{}, {'base': [0, 0, 0]}], return_info=True)
        v, f, info = place_parts(*anchors, variants=[TRI, tile], **params)
        self.assertEqual(info['parts'][1]['sockets']['base'], [1., 0., 0.])
        self.assertEqual(info['parts'][1]['faces'], (1, 7))
        changed, faces, mapping = place_parts(*anchors, variants=[tile, tile], **params)
        self.assertEqual(changed[8:], v[3:])
        self.assertEqual(mapping['parts'][1]['matrix'], info['parts'][1]['matrix'])
        self.assertEqual(faces[6:], [tuple(i + 5 for i in face) for face in f[1:]])
        single = attach(TRI[0], [1, 0, 0])
        points, polygons = place_parts(*single, TRI, ids=['one'], axes=np.eye(3)[[1, 0, 2]])
        self.assertEqual(points, [TRI[0][i] for i in (0, 2, 1)])
        self.assertEqual(polygons, [(0, 2, 1)])

    def test_invalid_layers_and_profiles(self):
        with measure() as counts:
            for ring in ([BASE, BASE], BASE + BASE[:1], BASE[:2], [BASE[i] for i in (0, 2, 1, 3)]):
                self.assertRaises(ValueError, section_body, ring, LEVELS)
            for field in (dict(scale=-1), dict(slope=[1]), dict(inset=.2), dict(cut=.1),
                          dict(offset=[0, np.inf]), dict(z=0), dict(z=-2)):
                self.assertRaisesRegex(ValueError, 'Layer 1', section_body, BASE,
                                       [dict(z=0), {'z': 1, **field}])
            self.assertRaisesRegex(ValueError, 'Layer 1.*edge 1', section_body, BASE,
                                   [dict(z=0), dict(z=2, cut=1)])
            self.assertRaisesRegex(ValueError, 'Layer 1.*edge 0', section_body, BASE,
                                   [dict(z=0), dict(z=1, slope=(.5, 0))])
            self.assertRaisesRegex(ValueError, 'Layer 1.*edge', section_body, BASE,
                                   [dict(z=1e8), dict(z=1e8+1)])
            self.assertRaisesRegex(ValueError, 'Layer 1.*Native planes.*edge', section_body, BASE,
                                   [dict(z=1e8), dict(z=1e8+1, offset=(.1, .1))])
            self.assertRaises(ValueError, section_body, BASE, LEVELS, caps=(True, 1))
            self.assertRaises(ValueError, section_body, BASE, LEVELS[:1])
            self.assertRaises(ValueError, chamfer_profile, BASE, -.1)
            self.assertRaises(ValueError, chamfer_profile, BASE, .1, cut_units='radius')
            self.assertRaises(ValueError, bead_profile, 1, 1, 1)
            self.assertRaises(ValueError, ellipse_profile, 1, 0)
            self.assertRaises(ValueError, ring_profile, 1, 1, 1)
        self.assertEqual(counts, {})

    def test_invalid_assembly(self):
        site = (np.zeros(3), np.eye(3))
        with measure() as counts:
            for params in (dict(angle=np.nan), dict(axes=np.ones((3, 3))), dict(scale=0),
                           dict(variants=[TRI]), dict(offset=1), dict(sockets={'x': [1, 2]})):
                self.assertRaises(ValueError, place_parts, *site, TRI, ids=['a'], **params)
            self.assertRaises(ValueError, place_parts, site[0], np.eye(3)*2, TRI, ids=['a'])
            self.assertRaises(ValueError, place_parts, *site, ids=['a'], variants=[])
            self.assertRaises(ValueError, place_parts, *site, ids=['a'])
            for ids in (['a'], [1, 1], [False, 1], [1, ''], 'ab'):
                self.assertRaises(ValueError, batch_meshes, [TRI, TRI], ids=ids)
            for faces in ([()], [(0, 1, 1)], [(1, 2, 3)], [(0., 1., 2.)]):
                self.assertRaisesRegex(ValueError, 'Part', place_parts, *site, (TRI[0], faces),
                                       ids=[1], scale=(-1, 1, 1))
            self.assertRaises(ValueError, part_seed, 1)
            self.assertRaises(ValueError, part_seed, 1, True)
        self.assertEqual(counts, {})


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(SolidTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Component solid checks failed')
print('COMPONENT SOLIDS CHECKS PASSED')
