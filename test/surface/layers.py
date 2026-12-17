"""Run with Blender in background, using factory defaults and --python-exit-code 1."""
from math import pi
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'plugins' / 'blender'))
from sculpt.trace import measure
from surface.graph import Graph
from surface import layers as L

RED, GREEN, BLUE = (1, 0, 0), (0, 1, 0), (0, 0, 1)
STOPS = [(0., BLUE), (.5, GREEN), (.8, RED)]
NAMES = ('multiscale', 'directional', 'palette', 'project', 'broken_mask', 'microfacet',
         'edge', 'growth', 'gooch', 'hatch', 'coating', 'thin')


def graph(name):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    material.node_tree.nodes.clear()
    return material, Graph(material)


def tile(g, name):
    v = g.coord()
    if name == 'multiscale':
        # The other channels sample the same scales independently.
        field = L.multiscale(g, v, [(2, 1), (13, 3)])
        return g.emission(g.xyz(field, g.noise(v, 2), g.noise(v, 13)))
    if name == 'directional':
        grain = L.directional(g, v, (0, -3, 0), scale=5, stretch=4)
        scaled = g.vector('MULTIPLY', v, (1, .25, 1))
        return g.emission(g.xyz(grain, g.noise(scaled), g.noise(v)))
    if name == 'palette':
        return g.emission(L.palette(g, .25, STOPS, base=RED, coverage=.6))
    if name == 'project':
        point = (.125, .25, .75)
        def color(p):
            return g.mix(0, p, p)

        def scalar(p):
            return g.split(p)[1]

        blend = L.project(g, point, color, plane='TRIPLANAR', normal=(1, 2, -3), sharpness=2)
        pole = L.project(g, point, color, plane='TRIPLANAR', normal=(0, 0, -1))
        weights = L.project(g, point, scalar, plane='TRIPLANAR', normal=(1, -1, 2))
        channels = g.xyz(weights, L.project(g, point, scalar, plane='XZ'),
                         L.project(g, point, scalar))
        u = g.split(v)[0]
        result = g.mix(g.math('LESS_THAN', u, .3), blend, pole)
        return g.emission(g.mix(g.math('GREATER_THAN', u, .7), result, channels))
    if name == 'broken_mask':
        channels = [L.broken_mask(g, .5, n, amount=.5, softness=.2, gate=.8)
                    for n in (0, .5, 1)]
        return g.emission(g.xyz(*channels))
    if name == 'microfacet':
        roughness, normal = L.microfacet(g, g.split(v)[0], roughness=(.9, .1),
                                         strength=1, distance=.5)
        nx, _, nz = g.split(normal)
        return g.emission(g.xyz(roughness, g.math('ABSOLUTE', nx), nz))
    if name == 'edge':
        return g.emission(g.xyz(*(L.edge(g, d, inner=-1, outer=3) for d in (-2, 0, 4))))
    if name == 'growth':
        _, mid, side, lateral = L.growth(g, .625, -.25, spacing=.25, slope=.5, width=.03)
        return g.emission(g.xyz(mid, side, lateral))
    if name == 'gooch':
        return g.emission(L.gooch(g, (0, 0, 3), (2, 0, 1), STOPS))
    if name == 'hatch':
        def stroke(x, dryness):
            return L.hatch(g, (x, 1, 0), (3, 0, 0), .2, frequency=2,
                           width=.3, dryness=dryness)
        return g.emission(g.xyz(stroke(-.5, 0), stroke(.25, 0), stroke(.5, 1)))
    if name == 'coating':
        return L.coating(g, g.emission(RED), [(.5, g.emission(GREEN)), (.25, g.emission(BLUE))])
    if name == 'thin':
        return L.thin(g, g.principled(RED), BLUE, weight=1)
    raise AssertionError(name)


def render():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 2048
    scene.cycles.use_light_tree = False
    scene.cycles.light_sampling_threshold = 0
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 0
    scene.render.resolution_percentage = 100
    scene.render.resolution_x, scene.render.resolution_y = 64, 48
    bpy.ops.object.camera_add(location=(2, 1.5, 5))
    scene.camera = bpy.context.object
    scene.camera.data.type = 'ORTHO'
    scene.camera.data.ortho_scale = 4
    # Backlight only. The last tile transmits blue to a camera above the plane.
    bpy.ops.object.light_add(type='SUN', rotation=(pi, 0, 0))
    bpy.context.object.data.energy = pi
    bpy.context.object.data.angle = 0
    for i, name in enumerate(NAMES):
        bpy.ops.mesh.primitive_plane_add(size=1, location=(i % 4 + .5, i // 4 + .5, 0))
        material, g = graph(name)
        bpy.context.object.data.materials.append(material)
        # Exclude the emission probes from the light sampling distribution.
        material.cycles.emission_sampling_method = 'NONE'
        g.output(tile(g, name))
        assert all(link.is_valid for link in material.node_tree.links)

    with TemporaryDirectory() as folder:
        scene.render.filepath = str(Path(folder) / 'layers.exr')
        scene.render.image_settings.file_format = 'OPEN_EXR'
        scene.render.image_settings.color_depth = '32'
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(scene.render.filepath)
        pixels = image.pixels[:]
        bpy.data.images.remove(image)

    def sample(name, x=8, y=8):
        i = NAMES.index(name)
        pos = 4 * ((i // 4 * 16 + y) * 64 + i % 4 * 16 + x)
        return pixels[pos:pos+3]
    return sample


class SurfaceTests(unittest.TestCase):
    def test_pixels(self):
        with measure() as counts:
            pixel = render()
        repetitions = {'project': 5, 'broken_mask': 3, 'edge': 3, 'hatch': 3}
        expected = {f'mat.l2.{name}': repetitions.get(name, 1) for name in NAMES}
        self.assertEqual({k: v for k, v in counts.items() if k.startswith('mat.l2.')}, expected)
        self.assertIn('mat.l1.noise', counts)

        def check(name, expected, tolerance=.0001, *, x=8):
            actual = pixel(name, x)
            for observed, target in zip(actual, expected, strict=True):
                self.assertAlmostEqual(observed, target, delta=tolerance, msg=f'{name} {actual}')

        differences = []
        for x in range(2, 14):
            value, a, b = pixel('multiscale', x)
            self.assertAlmostEqual(value, (a + 3*b) / 4, delta=.0001)
            grain, scaled, uniform = pixel('directional', x)
            self.assertAlmostEqual(grain, scaled, delta=.0001)
            differences.append(abs(grain - uniform))
        self.assertGreater(max(differences), .01)
        check('palette', (.4, .3, .3))
        check('project', (1.875/14, 6/14, 0))
        check('project', (.125, .25, 0), x=2)
        check('project', (.5, .75, .25), x=13)
        check('broken_mask', (0, .4, .8))
        left = pixel('microfacet', 3)
        right = pixel('microfacet', 12)
        self.assertGreater(left[0] - right[0], .35)
        self.assertGreater(left[1], .3)
        self.assertAlmostEqual(left[1]**2 + left[2]**2, 1, delta=.005)
        check('edge', (1, .84375, 0))
        check('growth', (0, 1, .25))
        check('gooch', GREEN)
        check('hatch', (1, 0, .2))
        check('coating', (.375, .375, .25))
        check('thin', BLUE, .002)

    def test_rejection(self):
        _, g = graph('Rejected')
        v, shader = g.coord(), g.emission(RED)
        volume = g.absorption(BLUE)
        invalid = [
            lambda: L.multiscale(g, v, [(2, 1), (2, 3)]),
            lambda: L.directional(g, v, (0, 0, 0), scale=2, stretch=3),
            lambda: L.palette(g, .1, STOPS, base=BLUE),
            lambda: L.project(g, v, g.noise, plane='TRIPLANAR'),
            lambda: L.broken_mask(g, .4, .3, amount=1, softness=0),
            lambda: L.microfacet(g, 1, roughness=(.1, 2), strength=1, distance=.5),
            lambda: L.edge(g, .5, inner=3, outer=3),
            lambda: L.growth(g, 0, .5, spacing=.1, slope=1, width=.1),
            lambda: L.gooch(g, v, (0, 0, 0), STOPS),
            lambda: L.hatch(g, v, BLUE, 1, frequency=0, width=.5, dryness=.5),
            lambda: L.coating(g, shader, [(1, v)]),
            lambda: L.thin(g, shader, RED, weight=-1),
        ]
        with measure() as counts:
            for name, call in zip(NAMES, invalid, strict=True):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    call()
            with self.assertRaises(ValueError):
                L.coating(g, volume, [(1, volume)])
        self.assertFalse(counts)


if __name__ == '__main__':
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(SurfaceTests))
    if not result.wasSuccessful():
        raise RuntimeError('Layer tests failed')
    print('SURFACE_LAYERS_OK')
