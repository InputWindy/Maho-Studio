"""Test fixture: give an already built project a world to parameterise.

The C11 builder authors geometry, cameras and materials, but no world. The C13
`WorldParam` variable needs a scene world with a Background node to toggle, so
this fixture opens a project, installs one, and saves the result to a *different*
path. It is test support only: the plugin never writes to a source project.

    blender --background --factory-startup --disable-autoexec \
            --python-exit-code 3 --python add_world.py -- <source.blend> <target.blend>
"""

import sys

import bpy


def main():
    argv = list(sys.argv)
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        raise SystemExit("expected <source.blend> <target.blend> after --")
    source, target = tail
    bpy.ops.wm.open_mainfile(filepath=source, load_ui=False, use_scripts=False)
    scene = bpy.context.scene
    world = scene.world
    if world is None:
        world = bpy.data.worlds.new("ExperimentWorld")
        scene.world = world
    world.use_nodes = True
    tree = world.node_tree
    background = tree.nodes.get("Background")
    if background is None:
        background = tree.nodes.new("ShaderNodeBackground")
        output = tree.nodes.get("World Output")
        if output is None:
            output = tree.nodes.new("ShaderNodeOutputWorld")
        tree.links.new(background.outputs["Background"], output.inputs["Surface"])
    background.inputs["Strength"].default_value = 0.0
    background.inputs["Color"].default_value = (0.25, 0.3, 0.35, 1.0)
    bpy.ops.wm.save_as_mainfile(filepath=target, check_existing=False, compress=False)


main()
