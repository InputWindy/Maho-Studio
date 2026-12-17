"""Independent Blender fixtures for analytic and topology-based point coordinates."""
from math import atan, inf, nan, pi
from pathlib import Path
import sys
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from surface import charts as C


def mesh(points, faces=()):
    data = bpy.data.meshes.new('Chart')
    data.from_pydata(points, [], faces)
    data.update()
    return data


def sheet(tip):
    front = [(0, 1, 0), (1, 1, 0), (0, 2, 0), (1, 2, 0)]
    if tip:
        front.append((.5, 3, 0))
        faces = [(1, 3, 2, 0), (4, 2, 3), (5, 7, 8, 6), (8, 7, 9),
                 (0, 5, 6, 1), (1, 6, 8, 3), (3, 8, 9, 4), (4, 9, 7, 2), (2, 7, 5, 0)]
    else:
        faces = [(0, 1, 3, 2), (4, 6, 7, 5), (1, 0, 4, 5),
                 (2, 3, 7, 6), (3, 1, 5, 7), (0, 2, 6, 4)]
    return mesh(front + [(x, y, -.1) for x, y, z in front], faces)


def shell():
    # Two twisted rows on the X axis with deliberately unequal axial spacing.
    return mesh([(1, 0, 0), (2, 1, 0), (2, 0, 1), (2, -1, 0), (2, 0, -1),
                 (4, 1, 1), (4, -1, 1), (4, -1, -1), (4, 1, -1), (6, 0, 0)],
                [(0, 2, 1), (0, 3, 2), (0, 4, 3), (0, 1, 4),
                 (1, 2, 6, 5), (2, 3, 7, 6), (3, 4, 8, 7), (4, 1, 5, 8),
                 (5, 6, 9), (6, 7, 9), (7, 8, 9), (8, 5, 9)])


def read(mesh, name):
    attr = mesh.attributes[name]
    assert (attr.domain, attr.data_type) == ('POINT', 'FLOAT')
    return [item.value for item in attr.data]


class Charts(unittest.TestCase):
    def test_stations(self):
        panel = mesh([(3, y, -1) for y in (-1, 1, 3, 4, 5, 6)])
        with measure() as calls:
            y = C.project(panel, (0, 5, 0), origin=(1, 1, 1))
            self.assertEqual(y, [-2, 0, 2, 3, 4, 5])
            pitch = C.segments(y, [0, 2, 4.5])
            self.assertEqual(pitch, [-1., 0., 1., 1.4, 1.8, 2.2])
            C.write(panel, {'Distance': C.unit(y), 'Intervals': 2})
            self.assertEqual(read(panel, 'Intervals'), [2.]*6)
            for actual, target in zip(read(panel, 'Distance'), [0., 2/7, 4/7, 5/7, 6/7, 1.]):
                self.assertAlmostEqual(actual, target)
        self.assertEqual(calls, {f'mat.l3.{k}': 1 for k in ('project', 'segments', 'unit', 'write')})

    def test_branch(self):
        arch = mesh([(1, 6, -1e-7), (1, 6, 1), (2, 4, 1), (1, 2, 0), (2, 2, -1e-7)])
        directions = ((0, 2, 0), (0, 0, 1))
        with measure() as calls:
            a = C.angle(arch, *directions, origin=(0, 4, 0), center=pi/2)
            self.assertLess(a[0], 0)
            self.assertGreater(a[-1], pi)
            offset = atan(-arch.vertices[0].co.z)
            for actual, target in zip(a, [-offset, pi/4, pi/2, pi, pi+offset]):
                self.assertAlmostEqual(actual, target, places=14)
            b = C.angle(arch, *directions, origin=(0, 4, 0), center=-pi/2)
            self.assertEqual(b[3], -pi)
            self.assertAlmostEqual(b[-1], -pi+offset, places=14)
        self.assertEqual(calls, {'mat.l3.angle': 2})

    def test_grid(self):
        with measure() as calls:
            for tip in (True, False):
                data = sheet(tip)
                t, u, back = C.sheet(data, 2, 2, tip=tip)
                self.assertEqual(t, ([0., 0., .5, .5, 1.] if tip else [0., 0., 1., 1.])*2)
                self.assertEqual(u, ([-1., 1.]*2 + [0.]*tip)*2)
                self.assertEqual(back, [0.]*(4+tip) + [1.]*(4+tip))
            t, x, y = C.rings(shell(), 2, 4)
            self.assertEqual(t, [0.] + [.2]*4 + [.6]*4 + [1.])
            for a, b in zip(x, [0.] + [1., 0., -1., 0.]*2 + [0.]):
                self.assertAlmostEqual(a, b)
            for a, b in zip(y, [0.] + [0., 1., 0., -1.]*2 + [0.]):
                self.assertAlmostEqual(a, b)
        self.assertEqual(calls, {'mat.l3.sheet': 2, 'mat.l3.rings': 1})

    def test_invalid_chart(self):
        bad = shell()
        bad.vertices[-1].co = bad.vertices[0].co
        rewired = sheet(True)
        rewired.edges[0].vertices = (0, 4)
        wrong_face = shell()
        wrong_face.polygons[0].vertices = (0, 3, 2)
        dirty = sheet(False)
        dirty.vertices[1].co.x = nan
        axis = mesh([(2, 0, 0)])
        with measure() as calls:
            for op in (
                lambda: C.sheet(sheet(True), 2, 2),
                lambda: C.sheet(sheet(False), 2, 2, tip=0),
                lambda: C.sheet(rewired, 2, 2, tip=True),
                lambda: C.sheet(dirty, 2, 2),
                lambda: C.rings(shell(), 1, 8),
                lambda: C.rings(shell(), True, 8),
                lambda: C.rings(bad, 2, 4),
                lambda: C.rings(wrong_face, 2, 4),
                lambda: C.project(axis, (0, 0, 0)),
                lambda: C.project(axis, (1, 0, 0), origin=(0, inf, 0)),
                lambda: C.angle(axis, (0, 1, 0), (0, 0, 1), origin=(0, 0, 0)),
                lambda: C.angle(axis, (1, 0, 0), (1, 1, 0), origin=(0, 0, 0)),
                lambda: C.unit([1, 1]), lambda: C.unit([0, nan]),
                lambda: C.segments([0], [0, 1, 1]), lambda: C.segments([0], [2, 1]),
                lambda: C.segments([inf], [1, 2]), lambda: C.segments([0], [0]),
            ):
                with self.assertRaises(ValueError):
                    op()
        self.assertEqual(calls, {})

    def test_atomic_write(self):
        a = shell()
        C.write(a, [('Existing', range(10))])
        names = list(a.attributes.keys())
        with measure() as calls:
            for name, value in [('Existing', 1), ('New', 1), ('.private', 0), ('a\0b', 0),
                                ('局'*22, 0), (' ', 0), ('Wrong', [1, 2]), ('Huge', 1e60),
                                ('NaN', nan), ('Infinite', [inf]*10), ('Bool', True)]:
                with self.assertRaises(ValueError):
                    C.write(a, [('New', 3), (name, value)])
                self.assertEqual(list(a.attributes.keys()), names)
                self.assertEqual(read(a, 'Existing'), list(range(10)))
        self.assertEqual(calls, {})


result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(Charts))
if not result.wasSuccessful():
    raise AssertionError('Surface charts failed')
print('SURFACE_CHARTS_OK')
