"""Check actual orthographic projection independently of the packing algorithm."""
from itertools import combinations
from pathlib import Path
import sys

import bpy
from mathutils import Quaternion, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/blender"))
from botany.layout import layout
from botany.trace import measure


def verify(width, height):
    aspect = width / height
    displays = layout(groups, angles, aspect)
    assert len(displays) == len(groups)
    row_orders = []
    for key, rotation, center, span, depth, _ in displays:
        data = bpy.data.cameras.new(key)
        camera = bpy.data.objects.new(key, data)
        bpy.context.scene.collection.objects.link(camera)
        data.type = 'ORTHO'
        data.ortho_scale = span / min(aspect, 1)
        camera.rotation_euler = rotation.to_euler()
        camera.location = center + rotation @ Vector((0, 0, span + depth))
        graph = bpy.context.evaluated_depsgraph_get()
        projection = camera.calc_matrix_camera(graph, x=width, y=height) @ camera.matrix_world.inverted()
        boxes = []
        for name, *_, moves in displays:
            for objects, move in zip(groups[name], moves, strict=True):
                points = [projection @ (obj.matrix_world @ Vector(c) + move)
                          for obj in objects for c in obj.bound_box]
                left, top = min(p.x for p in points), min(-p.y for p in points)
                right, bottom = max(p.x for p in points), max(-p.y for p in points)
                if name != key:
                    assert left > 1 or right < -1 or top > 1 or bottom < -1
                    continue
                assert -1 < left < right < 1 and -1 < top < bottom < 1
                assert all(-1 < p.z < 1 for p in points)
                boxes.append((left, top, right, bottom))
        for a, b in combinations(boxes, 2):
            assert a[2] < b[0] or b[2] < a[0] or a[3] < b[1] or b[3] < a[1]
        rows = []
        for i, (left, top, right, bottom) in enumerate(boxes):
            y = round((top + bottom) / 2, 4)
            if i and y == previous_y:
                assert left > previous_right
            else:
                assert not i or y > previous_y
                rows.append(i)
            previous_y, previous_right = y, right
        row_orders.append(rows)
    assert all(order == row_orders[0] for order in row_orders)


cube = bpy.data.objects["Cube"]
second = cube.copy()
bpy.context.scene.collection.objects.link(second)
second.rotation_euler = (.4, .2, .7)
second.location = (2, 1, 3)
bpy.context.view_layer.update()
angles = {"axial": (1, 0, 0), "top": Quaternion(), "oblique": (.2, -2, 1)}
groups = {name: [[cube, second] if i % 2 else [second] for i in range(7)] for name in angles}
with measure() as counts:
    verify(1600, 900)
    verify(720, 1280)
    for bad in [({}, {}, 1), (groups, angles, 0), (groups, angles, float("nan")),
                (groups, {**angles, "top": (0, 0, 0)}, 1), (groups, {}, 1),
                ({**groups, "axial": [[cube]]}, angles, 1), ({"a": [[]]}, {"a": (1, 1, 0)}, 1)]:
        try:
            layout(*bad)
        except ValueError:
            continue
        raise AssertionError("Accepted invalid layout")
    assert counts == {"layout": 2}
print("Album projections verified")
