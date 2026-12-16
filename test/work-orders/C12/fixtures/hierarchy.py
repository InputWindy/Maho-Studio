"""A static three-level graph. Both files use identical names and parent poses."""
import json
import sys
from pathlib import Path

import bpy
from mathutils import Matrix

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.name = json.loads(Path(sys.argv[-2]).read_text(encoding="utf-8"))["label"]
root = bpy.data.objects.new("Frame", None)
scene.collection.objects.link(root)
root.location = (1.7, -0.2, 0.4)
root.scale = (0.7, 0.2, 1.1)
root.rotation_euler = (0.7, -0.11, 0.51)
joint = bpy.data.objects.new("Joint", None)
scene.collection.objects.link(joint)
joint.parent = root
joint.location = (-0.3, 0.6, 0.5)
joint.scale = (1.6, 0.32, 0.48)
joint.rotation_euler = (-0.17, 0.68, 0.35)
joint.matrix_parent_inverse = Matrix.Rotation(0.26, 4, "X")
bpy.ops.mesh.primitive_cube_add(size=0.4)
payload = bpy.context.object
payload.name = "Payload"
payload.parent = joint
payload.location = (0.25, 0.75, -0.125)
payload.matrix_parent_inverse = Matrix.Translation((0.5, -0.25, 1.25))
bpy.ops.wm.save_as_mainfile(filepath=sys.argv[-1])
