"""Build one self-contained Skyvein candidate from the catalogued A4."""
import hashlib
from itertools import product
import json
from pathlib import Path
import sys

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import blade
import build
from render import choose
from tissue import tissues


def tint(leaf, section, recipe):
    textures = sorted((node for node in leaf.node_tree.nodes if node.type == 'TEX_IMAGE'),
                      key=lambda node: node.image.name)
    images = tissues(section, recipe['seed'], recipe['pigment'])
    for node, image in zip(textures, images, strict=True):
        original = node.image
        name = original.name
        node.image = image
        bpy.data.images.remove(original)
        image.name = name
    dye = next(n for n in leaf.node_tree.nodes if n.label == 'Copper to sea green')
    # Retain A4's age-driven variation without overriding the recipe's hue.
    dye.inputs[1].default_value = (.81, .86, 1.16, 1.)
    dye.inputs[2].default_value = (1.2, 1.18, .86, 1.)


def grow(scene, meshes, habit):
    stem = scene.objects['Cordon'].data
    for spline in stem.splines:
        for point in spline.points:
            point.co = (*build.habit(point.co.xyz, habit), point.co.w)
    for obj in scene.objects:
        if 'specimen' not in obj:
            continue
        obj.data = meshes[0] if obj['specimen'] else meshes[1]
        if not obj['specimen']:
            obj.location = stem.splines[obj['branch']].points[obj['anchor']].co.xyz
            obj.scale *= habit['scale']
    bpy.context.view_layer.update()
    build.separate(meshes)
    bpy.context.view_layer.update()


def make(parent, recipe_file, destination):
    if destination.suffix.lower() != '.blend' or destination.exists() or destination.is_symlink():
        raise ValueError('Choose a fresh .blend destination')
    recipe = json.loads(recipe_file.read_text(encoding='utf-8'))
    with parent.open('rb') as source:
        digest = 'sha256:' + hashlib.file_digest(source, 'sha256').hexdigest()
    if digest != recipe['parentDigest']:
        raise ValueError('Skyvein A4 source digest mismatch')
    section = blade.profile(recipe['widths'])
    cultivar = recipe['id']
    if bpy.ops.wm.open_mainfile(filepath=str(parent), load_ui=False, use_scripts=False) != {'FINISHED'}:
        raise ValueError('Could not open Skyvein A4')
    scene = bpy.context.scene
    scene['cultivar'] = cultivar
    scene['parentRevision'] = 'Skyvein A4'
    scene['parentDigest'] = digest
    collection = bpy.data.collections['Skyvein']
    collection.name = 'Skyvein - ' + cultivar
    original = list(bpy.data.meshes)
    materials = list(scene.objects['Solitary'].data.materials)
    tint(materials[0], section, recipe)
    materials[0].name = collection.name
    meshes = []
    for detail in range(3):
        mesh = blade.make(detail, materials, section)
        mesh.name = f'{cultivar} - L{detail}'
        mesh.use_fake_user = True
        mesh['detail'] = detail
        meshes.append(mesh)
    grow(scene, meshes, recipe['habit'])
    for mesh in original:
        bpy.data.meshes.remove(mesh)
    axes = zip(*(v.co[:] for mesh in meshes for v in mesh.vertices))
    scene['envelope'] = [list(p) for p in product(*[(min(a), max(a)) for a in axes])]
    choose(scene, 'vine', 1800)
    scene.objects['Solitary'].data = meshes[0]
    scene.camera = scene.objects['face']
    scene.render.filepath = '//render/'
    bpy.context.view_layer.update()
    for area in bpy.context.screen.areas:
        if area.type == 'VIEW_3D':
            area.spaces.active.camera = scene.camera
            area.spaces.active.region_3d.view_perspective = 'CAMERA'
            area.spaces.active.clip_start = .005
    bpy.context.preferences.filepaths.save_version = 0
    with destination.open('xb'):
        pass
    result = bpy.ops.wm.save_as_mainfile(filepath=str(destination), compress=True, relative_remap=False)
    if result != {'FINISHED'}:
        raise ValueError('Could not save Skyvein candidate')
    print('SAVED', cultivar, flush=True)


if __name__ == '__main__':
    make(*(Path(arg) for arg in sys.argv[sys.argv.index('--') + 1:]))
