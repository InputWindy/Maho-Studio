"""Read back the saved assets and their evaluated instances in both camera frusta."""
import hashlib
from itertools import combinations
import json
from pathlib import Path
import sys

import bpy
from mathutils import Vector


def inspect_vine(scene, key, problems):
    vine = bpy.data.collections.get("Vine - " + key)
    display = scene.objects.get("Display - " + key)
    blade = scene.objects.get("Blade - " + key)
    if not blade or not blade.get("specimen") or blade.type != "MESH" or blade.hide_render:
        problems.append(key + " missing leaf specimen")
    if (not vine or not vine.asset_data or vine.library or vine.children or vine.hide_render
            or not display or display.hide_render or display.instance_type != "COLLECTION"
            or display.instance_collection != vine):
        problems.append(key + " missing local vine asset or display")
        return {}
    stems = [obj for obj in vine.objects if obj.type == "CURVE"]
    leaves = [obj for obj in vine.objects if obj.type == "MESH" and obj.get("specimen") == 0]
    if (len(stems) != 1 or len(leaves) != 100 or len(vine.objects) != 101
            or any(obj.hide_render or obj.library for obj in vine.objects)):
        problems.append(key + " invalid vine contents")
        return {}
    stem, = stems
    splines = stem.data.splines
    support = splines[0].points
    offset = stem.matrix_world @ support[len(support) // 2].co.xyz
    if (vine.instance_offset - offset).length > 1e-6:
        problems.append(key + " incorrect asset origin")
    anchors = set()
    gaps = []
    for leaf in leaves:
        i, j = leaf.get("branch"), leaf.get("anchor")
        if (not isinstance(i, int) or not 0 <= i < len(splines)
                or not isinstance(j, int) or not 0 <= j < len(splines[i].points)):
            problems.append(key + " invalid petiole index on " + leaf.name)
            continue
        point = splines[i].points[j]
        gap = (leaf.matrix_world.translation - stem.matrix_world @ point.co.xyz).length
        if gap > 1e-6 or point.radius <= 0 or leaf.matrix_world.determinant() <= 0:
            problems.append(key + " detached leaf " + leaf.name)
        anchors.add((i, j))
        gaps.append(gap)
    if len(anchors) != 100:
        problems.append(key + " expected 100 distinct petiole anchors")
    return dict(leaves=len(leaves), anchors=len(anchors), maxRootGapM=max(gaps, default=None))


def inspect_frame(scene, graph, name, ids, problems):
    camera = scene.objects.get(name)
    if not camera or camera.type != "CAMERA" or camera.data.type != "ORTHO":
        problems.append(name + " missing orthographic camera")
        return {}
    projection = camera.calc_matrix_camera(graph, x=2400, y=768) @ camera.matrix_world.inverted()
    prefix = "Blade - " if name == "Portrait" else "Display - "
    groups = {prefix + key: set() for key in ids}
    boxes = {}
    for instance in graph.object_instances:
        obj = instance.object
        # The graph exposes both a control curve (including its radius envelope)
        # and the actual bevel mesh. Count and project the rendered mesh only.
        if obj.type in ("CAMERA", "EMPTY", "LIGHT", "CURVE"):
            continue
        label = instance.parent.name if instance.parent else obj.name
        transform = projection @ instance.matrix_world
        corners = [transform @ Vector(c) for c in obj.bound_box]
        low = [min(c[i] for c in corners) for i in range(3)]
        high = [max(c[i] for c in corners) for i in range(3)]
        if label not in groups:
            if all(lo <= 1 and hi >= -1 for lo, hi in zip(low, high)):
                problems.append(name + " unexpected subject " + label)
            continue
        groups[label].add(obj.original.name)
        if not all(-1 <= lo <= hi <= 1 for lo, hi in zip(low, high)):
            problems.append(name + " clipped " + obj.name)
        left, top, right, bottom = boxes.get(label, (1, 1, -1, -1))
        boxes[label] = (min(left, low[0]), min(top, -high[1]), max(right, high[0]), max(bottom, -low[1]))

    for label, members in groups.items():
        if len(members) != (1 if name == "Portrait" else 101):
            problems.append(name + " incomplete display " + label)
    for (a, p), (b, q) in combinations(boxes.items(), 2):
        if max(p[0], q[0]) < min(p[2], q[2]) and max(p[1], q[1]) < min(p[3], q[3]):
            problems.append(name + " overlap between " + a + " and " + b)
    # Recover reading order by shared vertical spans, independently of the layout algorithm.
    rows = []
    remaining = sorted(boxes, key=lambda label: boxes[label][1])
    while remaining:
        baseline = boxes[remaining[0]][3]
        row = [label for label in remaining if boxes[label][1] < baseline]
        if not row:
            problems.append(name + " degenerate bounds")
            break
        rows.append([label.removeprefix(prefix) for label in sorted(row, key=lambda label: boxes[label][0])])
        remaining = [label for label in remaining if label not in row]
    if [key for row in rows for key in row] != ids:
        problems.append(name + " incorrect reading order")
    return dict(rows=rows, boundsNdc=boxes)


def inspect(root):
    source = Path(bpy.data.filepath)
    if not source.samefile(root / "Plants" / "Family.blend"):
        raise ValueError("Open the batch Family.blend before inspection")
    with source.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    plan = json.loads((root / "plan.json").read_text(encoding="utf-8"))
    ids = ["A4"] + [recipe["id"] for recipe in plan["recipes"]]
    scene = bpy.context.scene
    graph = bpy.context.evaluated_depsgraph_get()
    problems = []
    assets = [c.name for c in bpy.data.collections if c.name.startswith("Vine - ")]
    if sorted(assets) != sorted("Vine - " + key for key in ids):
        problems.append("Collection inventory differs from plan")
    if bpy.data.libraries or len(bpy.data.images) != 2 * len(ids) or any(
            not image.packed_file for image in bpy.data.images):
        problems.append("Missing packed images or external dependencies")
    settings = scene.render
    if (settings.resolution_x, settings.resolution_y, settings.resolution_percentage,
            scene.cycles.samples) != (2400, 768, 100, 40):
        problems.append("Unexpected render settings")
    vines = {key: inspect_vine(scene, key, problems) for key in ids}
    views = {name: inspect_frame(scene, graph, name, ids, problems) for name in ("Portrait", "Garden")}
    if views["Portrait"].get("rows") != views["Garden"].get("rows"):
        problems.append("Different layouts across cameras")
    report = dict(source=digest, count=len(assets), vines=vines, views=views, problems=problems)
    path = root / "Checks" / "Family.json"
    path.parent.mkdir(exist_ok=True)
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(report, stream, indent=2, allow_nan=False)
        stream.write("\n")
    if problems:
        raise ValueError(problems[0])


if __name__ == "__main__":
    inspect(Path(sys.argv[sys.argv.index("--") + 1]).resolve())
