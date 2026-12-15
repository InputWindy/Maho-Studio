"""Native C13 repro cases. Every written file lives inside the test container."""
from pathlib import Path
import runpy
import sys

import bpy

root, script = map(Path, sys.argv[sys.argv.index("--")+1:])
native = runpy.run_path(str(script))
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 1
scene.render.resolution_x = 80
scene.render.resolution_y = 60
scene.render.resolution_percentage = 100
scene.render.pixel_aspect_x = 1.25
scene.render.film_transparent = True


def save(name):
    result = bpy.ops.wm.save_as_mainfile(filepath=str(root / (name + ".blend")), relative_remap=False)
    if "FINISHED" not in result:
        raise RuntimeError(name)


def camera(name, owner=scene):
    data = bpy.data.cameras.new(name)
    data.type = "ORTHO"
    data.ortho_scale = 6.
    obj = bpy.data.objects.new(name, data)
    owner.collection.objects.link(obj)
    obj.location.z = 5.
    return obj


first = scene.camera = camera("Still")
alias = camera("Other")
alias.data.lens = 93.
alias.data.dof.focus_distance = 29.
camera("Enlarged").data.ortho_scale = 4.
camera("OffAxis").data.shift_x = .15
camera("Unlinked", bpy.data.scenes.new("Different"))
perspective = camera("Perspective")
perspective.data.type = "PERSP"
focus = bpy.data.objects.new("Target", None)
scene.collection.objects.link(focus)
dof = perspective.data.dof
dof.use_dof = True
dof.focus_object = focus
dof.aperture_blades = 6
bpy.ops.mesh.primitive_plane_add(size=2.)
mat = bpy.data.materials.new("Sample")
mat.use_nodes = True
surface = mat.node_tree.nodes.new("ShaderNodeEmission")
albedo = mat.node_tree.nodes.new("ShaderNodeTexImage")
albedo.image = bpy.data.images.load(str(root / "albedo.png"))
albedo.image.filepath = "//albedo.png"
mat.node_tree.links.new(albedo.outputs["Color"],surface.inputs["Color"])
mat.node_tree.links.new(surface.outputs[0],mat.node_tree.nodes.get("Material Output").inputs[0])
bpy.context.object.data.materials.append(mat)
save("linked")
albedo.image.pack()
scene.render.use_stamp = True
scene.render.use_stamp_hostname = True
scene.render.use_stamp_filename = True
scene.render.stamp_note_text = "synthetic-private-note"
scene.render.use_stamp_note = True
save("base")
scene.render.use_stamp = False
# Blender still writes File and Note even when visible stamping is disabled.
scene.render.filepath = str(root / "stamped.png")
bpy.ops.render.render(write_still=True)
scene.camera = alias
save("switched")
scene.render.pixel_aspect_x = 1.
save("square")
scene.render.pixel_aspect_x = 1.25
scene.render.use_border = True
scene.render.border_min_x = .5
save("border")
scene.render.use_border = False
scene.camera = first

# Exercise effective optics directly on Blender's evaluated dependency graph.
def signature(obj):
    bpy.context.view_layer.update()
    return native["camera_inventory"](scene, [obj.name])[0][0]["cameraDigest"]


def changes(obj, owner, field, value):
    previous = getattr(owner, field)
    baseline = signature(obj)
    setattr(owner, field, value)
    if signature(obj) == baseline:
        raise AssertionError("Unobserved camera change: " + field)
    setattr(owner, field, previous)
    if signature(obj) != baseline:
        raise AssertionError("Unstable camera identity: " + field)


changes(first, first.data, "shift_y", -.031)
changes(first, first.data, "clip_start", .9)
changes(first, first.data, "clip_end", 86.)
changes(first, scene.render, "pixel_aspect_y", 1.4)
changes(first, scene.render, "resolution_y", 75)
changes(first, scene.render, "use_border", True)
scene.render.use_border = True
changes(first, scene.render, "border_max_y", .78)
changes(first, scene.render, "use_crop_to_border", True)
scene.render.use_border = False
changes(perspective, perspective.data, "lens", 70.)
changes(perspective, perspective.data, "sensor_fit", "VERTICAL")
changes(perspective, dof, "use_dof", False)
changes(perspective, dof, "aperture_fstop", 1.2)
changes(perspective, dof, "aperture_ratio", 1.1)
changes(perspective, dof, "aperture_blades", 5)
changes(perspective, dof, "aperture_rotation", .25)
start = signature(perspective)
focus.location.x = 1.
if signature(perspective) != start:
    raise AssertionError("A lateral move changed focus depth")
focus.location.z = 1.
if signature(perspective) == start:
    raise AssertionError("A new focus plane was ignored")
dof.focus_object = None
changes(perspective, dof, "focus_distance", 7.)
changes(first, scene, "frame_current", 3)

# The authored property and the evaluated property differ only during the
# render. A preflight and postflight check of the original ID is insufficient.
scene.frame_set(1)
first.data.ortho_scale = 3.
first.data.keyframe_insert("ortho_scale",frame=1)
scene.frame_set(1)
first.data.ortho_scale = 6.
locked = signature(first)
fixed = {"engineType":"CYCLES","deviceType":"CPU"}
before = native["read_fixed_conditions"](scene, fixed)
scene.render.filepath = str(root / "animated.png")
try:
    native["render_checked"](scene, {"cameraName": first.name, "conditionKey":"animated"},
                             locked, fixed, before)
except native["ExperimentRefusal"] as failure:
    if failure.error_type != "FixedConditionDrift" or "RenderEvaluation" not in str(failure):
        raise
else:
    raise AssertionError("The animated lens was treated as static")

scene.use_nodes = True
group = bpy.data.node_groups.new("Inner", "CompositorNodeTree")
output = group.nodes.new("CompositorNodeOutputFile")
output.base_path = str(root / "uncontrolled")
scene.node_tree.nodes.new("CompositorNodeGroup").node_tree = group
save("nested")
scene.node_tree.nodes.new("CompositorNodeOutputFile").base_path = str(root / "uncontrolled")
save("direct")
