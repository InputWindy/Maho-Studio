"""Native integration fixtures and an independent readback via world_to_camera_view."""
from pathlib import Path
import sys

import bpy
from bpy_extras.object_utils import world_to_camera_view


def save(folder, name):
    path = folder / (name + '.blend')
    assert bpy.ops.wm.save_as_mainfile(filepath=str(path), copy=True, relative_remap=False) == {'FINISHED'}


def build(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.pixel_aspect_y = 1.5
    sc.render.use_border = True
    sc.world = bpy.data.worlds.new('Original World')
    sc.world.use_nodes = True
    bpy.ops.object.light_add(type='POINT')
    bpy.context.object.name = 'Original Lamp'
    save(folder, 'empty')

    bpy.ops.mesh.primitive_cube_add(location=(-1., -2., -1.))
    block = bpy.context.object
    block.rotation_euler = (.71, .2, .31)
    block.scale = (.5, 2., .35)
    bevel = block.modifiers.new('Corners', 'BEVEL')
    bevel.width = .2
    bevel.segments = 4

    # Only a collection instance carries the detached mesh into the scene.
    group = bpy.data.collections.new('Satellite')
    group.objects.link(block.copy())
    bpy.ops.object.collection_instance_add(collection=group.name, location=(7., 1., 1.))
    instance = bpy.context.object
    instance.rotation_euler = (.31, 1.2, .41)

    curve = bpy.data.curves.new('Arch', 'CURVE')
    curve.dimensions = '3D'
    curve.bevel_depth = .2
    spline = curve.splines.new('POLY')
    spline.points.add(2)
    for pt, xyz in zip(spline.points, [(-5., 0., 0.), (-4., -.8, 6.), (0., 1., -3.)]):
        pt.co = (*xyz, 1.)
    arch = bpy.data.objects.new('Arch', curve)
    sc.collection.objects.link(arch)
    save(folder, 'narrow')
    instance.location.x = 11.
    arch.scale = (2., 1., 3.)
    bpy.ops.object.camera_add()
    sc.camera = bpy.context.object
    sc.camera.name = 'Original Camera'
    save(folder, 'broad')
    sc.camera.name = 'Framed_1'
    save(folder, 'collision')
    sc.camera.name = 'Original Camera'
    bevel.show_render = False
    save(folder, 'visibility')
    bevel.show_render = True
    block.constraints.new('COPY_LOCATION').target = sc.camera
    save(folder, 'constraint')
    block.constraints.clear()
    image = bpy.data.images.new('External', width=4, height=4)
    image.filepath_raw = '//missing.png'
    image.source = 'FILE'
    material = bpy.data.materials.new('Paint')
    material.use_nodes = True
    texture = material.node_tree.nodes.new('ShaderNodeTexImage')
    texture.image = image
    shader = material.node_tree.nodes['Principled BSDF']
    material.node_tree.links.new(texture.outputs['Color'], shader.inputs['Base Color'])
    block.data.materials.append(material)
    save(folder, 'external')
    image.filepath_raw = ''
    save(folder, 'unresolved')


def inspect(folder, lighting, margin):
    for number in (1, 2):
        path = folder / ('revision-' + str(number) + '.blend')
        bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)
        sc = bpy.context.scene
        assert sc.objects['Original Lamp'].hide_render == (lighting == 'Studio')
        assert (sc.world.name == 'Original World') == (lighting == 'Preserve')
        assert len([o for o in sc.objects if o.type == 'LIGHT' and not o.hide_render]) == (
            3 if lighting == 'Studio' else 1)
        assert ('Original Camera' in sc.objects) == (number == 2)
        assert sc.render.pixel_aspect_x == sc.render.pixel_aspect_y == 1
        assert not sc.render.use_border
        points = []
        for inst in bpy.context.evaluated_depsgraph_get().object_instances:
            if inst.object.type in {'MESH', 'CURVE'}:
                obj = inst.object
                mesh = obj.to_mesh()
                points.extend(inst.matrix_world @ v.co for v in mesh.vertices)
                obj.to_mesh_clear()
        assert max(p.x for p in points) > (8. if number == 2 else 4.)
        assert max(p.z for p in points) > (17. if number == 2 else 5.)
        for name in ('Framed_1', 'Framed_2'):
            camera = sc.objects[name]
            assert camera.data.type == 'ORTHO'
            for p in points:
                x, y, distance = world_to_camera_view(sc, camera, p)
                assert min(x, y, 1-x, 1-y) >= margin
                assert camera.data.clip_start < distance < camera.data.clip_end


args = sys.argv[sys.argv.index('--') + 1:]
if len(args) == 1:
    build(Path(args[0]))
else:
    inspect(Path(args[0]), args[1], float(args[2]))
