"""Create two small projects, or audit their saved copies without loading plugin code."""
from pathlib import Path
import sys

import bpy


def surface(name):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    tree = material.node_tree
    tree.nodes.clear()
    output = tree.nodes.new("ShaderNodeOutputMaterial")
    bpy.context.object.data.materials.append(material)
    return tree, output.inputs["Surface"]


def group(parent, name, destination):
    node = parent.nodes.new("ShaderNodeGroup")
    node.name = name
    tree = bpy.data.node_groups.new(name, "ShaderNodeTree")
    tree.interface.new_socket(name="Surface", in_out="OUTPUT", socket_type="NodeSocketShader")
    node.node_tree = tree
    parent.links.new(node.outputs[0], destination)
    return tree, tree.nodes.new("NodeGroupOutput").inputs[0]


def build(root):
    bpy.context.scene.render.engine = "CYCLES"
    bpy.context.scene.render.resolution_x = 320
    bpy.context.object.data.materials.clear()
    tree, output = surface("石材")
    outer, output = group(tree, "外层", output)
    inner, output = group(outer, "涂层", output)
    shader = inner.nodes.new("ShaderNodeBsdfPrincipled")
    shader.name = "Stone"
    shader.inputs["Roughness"].default_value = 0.5
    ramp = inner.nodes.new("ShaderNodeValToRGB")
    ramp.name = "Tones"
    inner.links.new(ramp.outputs["Color"], shader.inputs["Base Color"])
    inner.links.new(shader.outputs[0], output)
    bpy.ops.wm.save_as_mainfile(filepath=str(root / "cube.blend"))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_ico_sphere_add()
    tree, output = surface("Glass")
    glow = tree.nodes.new("ShaderNodeEmission")
    glow.name = "Glow"
    tree.links.new(glow.outputs[0], output)
    shared, output = surface("Shared")
    branch, socket = group(shared, "First", output)
    lamp = branch.nodes.new("ShaderNodeEmission")
    lamp.name = "Lamp"
    branch.links.new(lamp.outputs[0], socket)
    shared.nodes.new("ShaderNodeGroup").node_tree = branch
    animated, output = surface("Animated")
    pulse = animated.nodes.new("ShaderNodeEmission")
    pulse.name = "Pulse"
    pulse.inputs["Strength"].keyframe_insert(data_path="default_value", frame=1)
    animated.links.new(pulse.outputs[0], output)
    bpy.ops.wm.save_as_mainfile(filepath=str(root / "sphere.blend"))


def audit(cube, sphere):
    bpy.ops.wm.open_mainfile(filepath=cube, load_ui=False, use_scripts=False)
    scene = bpy.context.scene
    assert scene.camera.name == "Camera" and scene.render.resolution_x == 320
    assert set(scene.objects.keys()) == {"Camera", "Cube", "Light"}
    tree = scene.objects["Cube"].active_material.node_tree
    nodes = tree.nodes["外层"].node_tree.nodes["涂层"].node_tree.nodes
    assert nodes["Stone"].inputs["Roughness"].default_value == 0.25
    assert nodes["Stone"].inputs["Base Color"].links[0].from_node == nodes["Tones"]
    stops = nodes["Tones"].color_ramp.elements
    assert tuple(stops[0].color) == (0, 0, 0, 1)
    assert tuple(stops[1].color) == (0.5, 0.25, 1, 1)

    bpy.ops.wm.open_mainfile(filepath=sphere, load_ui=False, use_scripts=False)
    glass, shared, animated = bpy.context.scene.objects[0].data.materials
    assert tuple(glass.node_tree.nodes["Glow"].inputs["Color"].default_value) == (1, 0.5, 0.25, 1)
    assert shared.node_tree.nodes["First"].node_tree.users == 2
    assert animated.node_tree.animation_data.action


def tamper(source, target):
    bpy.ops.wm.open_mainfile(filepath=source, load_ui=False, use_scripts=False)
    tree = bpy.data.materials["石材"].node_tree
    nodes = tree.nodes["外层"].node_tree.nodes["涂层"].node_tree.nodes
    nodes["Tones"].color_ramp.elements[0].color = (1, 0, 0, 1)
    bpy.ops.wm.save_as_mainfile(filepath=target, copy=True)


args = sys.argv[sys.argv.index("--") + 1:]
if args[0] == "build":
    build(Path(args[1]))
elif args[0] == "audit":
    audit(*args[1:])
elif args[0] == "tamper":
    tamper(*args[1:])
else:
    raise ValueError(args[0])
