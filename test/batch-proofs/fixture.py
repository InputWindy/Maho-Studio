"""Two cameras and a compositor with an external write that must be disabled."""

from pathlib import Path
import sys

import bpy

root = Path(sys.argv[-1])
scene = bpy.context.scene
scene.render.engine = "CYCLES"
camera = scene.camera.copy()
scene.collection.objects.link(camera)
camera.name = "近景"
camera.location *= 0.6
scene.use_nodes = True
tree = scene.node_tree
image = next(n for n in tree.nodes if n.type == "R_LAYERS").outputs["Image"]
invert = tree.nodes.new("CompositorNodeInvert")
tree.links.new(image, invert.inputs["Color"])
tree.links.new(invert.outputs[0], next(n for n in tree.nodes if n.type == "COMPOSITE").inputs["Image"])
sink = tree.nodes.new("CompositorNodeOutputFile")
sink.base_path = str(root / "forbidden")
tree.links.new(image, sink.inputs[0])
bpy.ops.wm.save_as_mainfile(filepath=str(root / "scene.blend"))
