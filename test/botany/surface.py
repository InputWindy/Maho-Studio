"""Synthetic Blender fixtures for the surface operators."""
from collections import Counter
import json
from pathlib import Path
import sys
import unittest

import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from botany.surface import chart, lod, mesh, section
from botany.trace import measure


class SurfaceTests(unittest.TestCase):
    def test_section(self):
        knots = [0, .05, .61, .8, 1]
        heights = [2, 1, 1, 6, 0]
        np.testing.assert_equal(section(knots, heights, knots), heights)
        for i in range(len(knots)-1):
            samples = np.linspace(knots[i], knots[i+1], 71)
            a, b = heights[i:i+2]
            values = section(knots, heights, samples)
            self.assertTrue(np.all((values >= min(a,b)) & (values <= max(a,b))))
        self.assertEqual(section([0,1], [0,1], .5, flat=(0,)), .375)
        self.assertEqual(section([0,1], [0,1], .5, flat=(0,), linear=(0,)), .5)
        for args in (([0,0], [0,1], 0), ([0,1], [0,1], 2), ([0,1], [0,np.nan], 0)):
            self.assertRaises(ValueError, section, *args)
        self.assertRaises(ValueError, section, [0,1], [0,1], .5, linear=(1,))

    def test_chart(self):
        def projection(u, v):
            return u+v**2, v
        x, y, uv = chart([[0.,.3,1.]], [[0.],[.4]], projection, with_uv=True)
        self.assertEqual(uv.shape, (2,3,2))
        np.testing.assert_equal(uv[1,1], [.3,.4])
        np.testing.assert_equal(chart(*uv[1,1], projection), (x[1,1], y[1,1]))
        self.assertRaises(ValueError, chart, -1, 1, projection)
        self.assertRaises(ValueError, chart, .5, .5, lambda u,v: (u,np.nan))
        self.assertRaises(ValueError, chart, [0,1], [0,.5,1], projection)

    def test_paths_and_measurement(self):
        rails = np.zeros((6,2,3))
        rails[:,0,0] = np.arange(6)
        rails[2,0,1] = .1
        rails[4,1,2] = 2.
        with measure() as counts:
            np.testing.assert_equal(lod(rails, 4, anchors=[1]), [0,1,4,5])
            with measure() as nested:
                np.testing.assert_equal(lod(rails, 7), np.arange(6))
            self.assertEqual(nested, {'lod': 1})
            self.assertRaises(ValueError, lod, rails, 2, anchors=[1])
            self.assertRaises(ValueError, lod, rails, 3, anchors=[-1])
            self.assertRaises(ValueError, lod, rails[:,0], 3)
            np.testing.assert_equal(lod(np.zeros_like(rails), 3), [0,1,5])
        lod(rails, 2)
        self.assertEqual(json.loads(json.dumps(counts)), {'lod': 2})

    def test_mesh(self):
        uv = np.array([[0,0],[.5,0],[1,0],[0,.6],[.5,.6],[1,.6],[.5,1.]])
        u, v = uv.T
        top = np.column_stack(((u-.5)*(1-v), 20*v, 3*v*v))
        bottom = top-[0,0,.02]
        ring = np.vstack((top[:3], bottom[2::-1]))-[0,1,0]
        for stem in ((), [ring]):
            obj = mesh('Test', top, bottom, uv, 3, stem=stem)
            self.assertEqual(len(obj.vertices), 15+len(stem)*6)
            self.assertEqual(len(obj.loop_triangles), 2*len(obj.vertices)-4)
            edges = Counter()
            for polygon in obj.polygons:
                row = list(polygon.vertices)
                edges.update(zip(row, row[1:]+row[:1]))
            for (a,b), count in edges.items():
                self.assertEqual(count, 1)
                self.assertEqual(edges[b,a], 1)
            for tri in obj.loop_triangles:
                self.assertGreater(tri.area, 0)
                a,b,c = [obj.uv_layers['LeafUV'].data[i].uv for i in tri.loops]
                self.assertNotEqual((b-a).cross(c-a), 0)
            self.assertEqual(set(x.value for x in obj.attributes['BladeShell'].data), {-1,1})
            bpy.data.meshes.remove(obj)
        before = len(bpy.data.meshes)
        for args in ((top,top,uv,3), (top,bottom,uv,4), (top,bottom,uv*2,3),
                     (top,bottom[:-1],uv,3), (top,bottom,uv*0,3),
                     (top*0,bottom,uv,3)):
            self.assertRaises(ValueError, mesh, 'Invalid', *args)
        self.assertRaises(ValueError, mesh, 'Invalid', top, bottom, uv, 3, stem=[top])
        self.assertEqual(len(bpy.data.meshes), before)


if bpy.app.version != (4, 5, 13):
    raise RuntimeError('Blender 4.5.13 required')
suite = unittest.defaultTestLoader.loadTestsFromTestCase(SurfaceTests)
if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
    raise RuntimeError('Surface checks failed')
print('SURFACE CHECKS PASSED')
