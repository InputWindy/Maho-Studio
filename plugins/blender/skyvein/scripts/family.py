"""Assemble local, reusable vine assets and two disjoint orthographic studies."""
import json
from pathlib import Path
import re
import sys

import bpy
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from botany.layout import layout


WIDTH, HEIGHT = 2400, 768
ASPECT = WIDTH / HEIGHT
# Reuse the study angles from the original Skyvein Family shoot.
ANGLES = {"Portrait": (.08, -1.2, .095), "Garden": (0., -2.45, .07)}


def load_plants(scene, folder, ids):
    cards = bpy.data.collections.new("Specimens")
    scene.collection.children.link(cards)
    plants = []
    for key in ids:
        if key == "A4":
            vine = bpy.data.collections["Skyvein"]
        else:
            name = "Skyvein - " + key
            with bpy.data.libraries.load(str(folder / (key + ".blend")), link=False) as (source, selected):
                if name not in source.collections:
                    raise ValueError("Missing collection " + name)
                selected.collections = [name]
            vine = selected.collections[0]
            scene.collection.children.link(vine)
        vine.name = "Vine - " + key
        blade, = (o for o in vine.objects if o.get("specimen", False))
        cards.objects.link(blade)
        vine.objects.unlink(blade)
        blade.name = "Blade - " + key
        stem, = (o for o in vine.objects if o.type == "CURVE")
        points = stem.data.splines[0].points
        vine.instance_offset = stem.matrix_world @ points[len(points) // 2].co.xyz
        if not vine.asset_data:
            vine.asset_mark()
        vine.asset_data.description = "Skyvein " + key + " / 100 leaves and a cordon"
        plants.append((key, blade, vine))
    bpy.context.view_layer.update()
    return plants


def assemble(root):
    folder = root / "Plants"
    out = folder / "Family.blend"
    if out.exists():
        raise FileExistsError(out.name)
    plan = json.loads((root / "plan.json").read_text(encoding="utf-8"))
    ids = ["A4"] + [recipe["id"] for recipe in plan["recipes"]]
    if (not 2 <= len(ids) <= 33 or any(not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]*", key) for key in ids)
            or len({key.lower() for key in ids + ["Family"]}) != len(ids) + 1):
        raise ValueError("Invalid or duplicate plant identifiers")
    bpy.ops.wm.open_mainfile(filepath=str(folder / "A4.blend"), load_ui=False, use_scripts=False)
    scene = bpy.context.scene
    for obj in list(scene.objects):
        if obj.type == "CAMERA":
            bpy.data.objects.remove(obj, do_unlink=True)
    plants = load_plants(scene, folder, ids)
    groups = {
        "Portrait": [[blade] for _, blade, _ in plants],
        "Garden": [vine.objects for _, _, vine in plants],
    }
    for name, rotation, center, width, depth, translations in layout(groups, ANGLES, ASPECT):
        for (key, blade, vine), delta in zip(plants, translations, strict=True):
            if name == "Portrait":
                blade.location += delta
            else:
                scene.collection.children.unlink(vine)
                display = bpy.data.objects.new("Display - " + key, None)
                display.instance_type = "COLLECTION"
                display.instance_collection = vine
                display.location = delta + vine.instance_offset
                scene.collection.objects.link(display)

        camera = bpy.data.cameras.new(name)
        camera.type = "ORTHO"
        camera.ortho_scale = width
        camera.clip_end = 2 * (width + depth)
        obj = bpy.data.objects.new(name, camera)
        obj.location = center + rotation @ Vector((0, 0, width + depth))
        obj.rotation_euler = rotation.to_euler()
        scene.collection.objects.link(obj)
        if name == "Portrait":
            scene.camera = obj
    scene.render.resolution_x = WIDTH
    scene.render.resolution_y = HEIGHT
    scene.render.resolution_percentage = 100
    scene.render.filepath = "//render/"
    scene.cycles.samples = 40
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            area.spaces.active.camera = scene.camera
            area.spaces.active.region_3d.view_perspective = "CAMERA"
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(out), compress=True, relative_remap=False)


if __name__ == "__main__":
    assemble(Path(sys.argv[sys.argv.index("--") + 1]).resolve())
