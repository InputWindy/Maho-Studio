"""Camera fitting for static native components in a common world coordinate system.

Measure evaluated instances, fit the union per orientation and independently
reproject the reopened copies with Blender's camera matrices. Only the latter
measurement certifies coverage. No projection proves appearance or occlusion.
"""
from hashlib import file_digest, sha256
import json
from math import radians
from pathlib import Path
import sys

import bpy
from mathutils import Euler, Vector
import numpy as np


def reject(code, message):
    print("FRAMING_ERROR", json.dumps(dict(code=code, message=message)), flush=True)
    raise ValueError(message)


def digest(path):
    with open(path, 'rb') as stream:
        return 'sha256:' + file_digest(stream, 'sha256').hexdigest()


def open_static(path):
    if bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False) != {'FINISHED'}:
        reject('OpenFailed', 'Cannot open native component')
    sc = bpy.context.scene
    if bpy.data.libraries or bpy.utils.blend_paths(packed=False):
        reject('ExternalDependency', 'Pack all dependencies into a local, unlinked source first')
    # Empty image paths and incomplete tiled images can escape the path walker.
    for image in bpy.data.images:
        if image.source in {'MOVIE', 'SEQUENCE'} or (image.source in {'FILE', 'TILED'} and (
                not image.packed_file or len(image.packed_files) < len(image.tiles) or
                any(not item.packed_file.size for item in image.packed_files))):
            reject('ExternalDependency', 'Expected a complete packed still image: ' + image.name)
    if len(bpy.data.scenes) != 1 or len(sc.view_layers) != 1 or not sc.view_layers[0].use:
        reject('UnsupportedScene', 'A single scene and enabled view layer are required')
    if (sc.use_nodes or (sc.sequence_editor and sc.sequence_editor.strips) or sc.render.use_multiview or
            sc.render.use_simplify or bpy.data.actions or sc.rigidbody_world):
        reject('UnsupportedScene', 'Expected an isolated, static component without post-processing')
    for block in bpy.data.user_map():
        animation = getattr(block, 'animation_data', None)
        if animation and (animation.drivers or animation.nla_tracks):
            reject('UnsupportedScene', 'Animated content or drivers on ' + block.name)
    for coll in bpy.data.collections:
        if coll.hide_viewport != coll.hide_render:
            reject('VisibilityMismatch', 'Collection visibility differs for ' + coll.name)
    for obj in bpy.data.objects:
        if obj.constraints:
            reject('UnsupportedScene', 'Object constraints on ' + obj.name)
        if obj.type in {'LIGHT', 'CAMERA'}:
            continue
        if obj.type not in {'EMPTY', 'MESH', 'CURVE', 'FONT', 'SURFACE'} or obj.particle_systems:
            reject('UnsupportedGeometry', obj.name + ' is not a static polygonal component')
        if obj.hide_viewport != obj.hide_render or (obj.hide_get() and not obj.hide_render):
            reject('VisibilityMismatch', 'Object visibility differs for ' + obj.name)
        if obj.is_instancer and obj.show_instancer_for_render != obj.show_instancer_for_viewport:
            reject('VisibilityMismatch', 'Instancer visibility differs for ' + obj.name)
        for mod in obj.modifiers:
            if (mod.show_render != mod.show_viewport or mod.type in {'NODES', 'MULTIRES'} or
                    (mod.type == 'SUBSURF' and mod.render_levels != mod.levels)):
                reject('UnsupportedModifier', obj.name + ': ' + mod.name)
        if obj.type in {'CURVE', 'FONT', 'SURFACE'}:
            data = obj.data
            if (data.render_resolution_u not in (0, data.resolution_u) or
                    data.render_resolution_v not in (0, data.resolution_v)):
                reject('UnsupportedGeometry', 'Curve render tessellation differs for ' + obj.name)
    return sc


def instance_digest(mesh, world):
    # Bind vertex order to edge connectivity, face boundaries, winding and material slots.
    state = sha256()
    state.update(len(world).to_bytes(8, 'little'))
    state.update(np.ascontiguousarray(world, dtype='<f8').tobytes())
    for elements, key, width in (
            (mesh.edges, 'vertices', 2), (mesh.loops, 'vertex_index', 1),
            (mesh.polygons, 'loop_start', 1), (mesh.polygons, 'material_index', 1)):
        values = np.empty(len(elements) * width, dtype=np.int32)
        elements.foreach_get(key, values)
        state.update(len(values).to_bytes(8, 'little'))
        state.update(values.astype('<i4', copy=False).tobytes())
    return state.digest()


def evaluated_points():
    # The graph owns the current instance, so copy all data before advancing.
    buffers, fingerprints = [], []
    for inst in bpy.context.evaluated_depsgraph_get().object_instances:
        obj = inst.object
        if not inst.show_self or obj.hide_render or obj.type in {'LIGHT', 'EMPTY', 'CAMERA'}:
            continue
        if obj.type not in {'MESH', 'CURVE', 'FONT', 'SURFACE'}:
            reject('UnsupportedGeometry', 'Unsupported evaluated geometry ' + obj.name)
        mesh = obj.to_mesh()
        try:
            if mesh is None or not mesh.polygons:
                reject('EmptyGeometry', 'No evaluated surface on ' + obj.name)
            xyz = np.empty((len(mesh.vertices), 3), dtype=np.float32)
            mesh.vertices.foreach_get('co', xyz.ravel())
            transform = np.asarray(inst.matrix_world)
            world = xyz @ transform[:3, :3].T + transform[:3, 3]
            fingerprints.append(instance_digest(mesh, world))
            buffers.append(world)
        finally:
            obj.to_mesh_clear()
    if not buffers:
        reject('EmptyGeometry', 'Component contains no visible surfaces')
    points = np.concatenate(buffers)
    if not np.isfinite(points).all():
        reject('InvalidGeometry', 'Non-finite world coordinates')
    # Multiset comparison preserves duplicate instances without assuming graph order.
    signature = 'sha256:' + sha256(b''.join(sorted(fingerprints))).hexdigest()
    return points, signature


def orientation(view):
    # Explicit Euler convention keeps azimuth meaningful at both poles.
    return Euler((radians(90 - view['elevationDeg']), 0, radians(view['azimuthDeg'] % 360)))


def measure(request):
    limits = []
    signatures = []
    for rev in request['revisions']:
        source = rev['sourceBlendPath']
        if digest(source) != rev['expectedSourceSha256']:
            reject('SourceDigestMismatch', rev['revisionId'])
        open_static(source)
        points, signature = evaluated_points()
        signatures.append(signature)
        bounds = []
        for view in request['views']:
            if view['cameraName'] in bpy.data.objects:
                reject('NameCollision', view['cameraName'])
            coords = points @ np.asarray(orientation(view).to_matrix())
            bounds.append((coords.min(0), coords.max(0)))
        limits.append(bounds)
    limits = np.asarray(limits)
    return signatures, limits[:, :, 0].min(0), limits[:, :, 1].max(0)


def add_camera(sc, view, low, high, margin):
    # Blender AUTO uses the longer image dimension for ortho_scale.
    w, h = sc.render.resolution_x, sc.render.resolution_y
    dx, dy, dz = high - low
    span = max(dx / w, dy / h) * max(w, h)
    if not span > 0:
        reject('InvalidGeometry', 'Zero projected extent at ' + view['viewId'])
    data = bpy.data.cameras.new(view['cameraName'])
    data.type = 'ORTHO'
    data.sensor_fit = 'AUTO'
    # Allow for single-precision transform storage. Recheck the exact margin after reload.
    data.ortho_scale = span * (1 + 32 * np.finfo(np.float32).eps) / (1 - 2 * margin)
    clearance = max(float(span), float(dz), 4 * data.bl_rna.properties['clip_start'].hard_min)
    data.clip_start = clearance / 4
    data.clip_end = 2 * clearance + dz
    camera = bpy.data.objects.new(view['cameraName'], data)
    sc.collection.objects.link(camera)
    camera.rotation_euler = orientation(view)
    origin = (high + low) / 2
    origin[2] = high[2] + clearance
    camera.location = camera.rotation_euler.to_matrix() @ Vector(origin)
    return camera


def studio(sc):
    # Distant sources give the same neutral exposure to subjects at any physical scale.
    for obj in bpy.data.objects:
        if obj.type == 'LIGHT':
            obj.hide_render = True
    sc.world = bpy.data.worlds.new('Framing World')
    sc.world.use_nodes = True
    sc.world.node_tree.nodes.get('Background').inputs['Color'].default_value = (.18, .18, .18, 1)
    sc.render.film_transparent = False
    for name, position, energy, angle in (
            ('Key', (-3, -4, 5), 3., 20.), ('Fill', (4, -2, 2), 1., 35.),
            ('Rim', (1, 3, 4), 2., 15.)):
        lamp = bpy.data.lights.new('Framing ' + name, 'SUN')
        lamp.energy = energy
        lamp.angle = radians(angle)
        obj = bpy.data.objects.new(lamp.name, lamp)
        sc.collection.objects.link(obj)
        obj.location = position
        obj.rotation_euler = Vector(position).to_track_quat('Z', 'Y').to_euler()


def reproject(sc, view, points, margin):
    camera = sc.objects[view['cameraName']]
    width, height = sc.render.resolution_x, sc.render.resolution_y
    data = camera.data
    matrix = camera.matrix_world
    projection = camera.calc_matrix_camera(bpy.context.evaluated_depsgraph_get(), x=width, y=height)
    inverse = np.asarray(matrix.inverted())
    eye = points @ inverse[:3, :3].T + inverse[:3, 3]
    distance = -eye[:, 2]
    clip = eye @ np.asarray(projection)[:, :3].T + np.asarray(projection)[:, 3]
    ndc = clip[:, :3] / clip[:, 3:4]
    lo, hi = ndc.min(0), ndc.max(0)
    left, bottom = (1 + lo[:2]) / 2
    right, top = (1 - hi[:2]) / 2
    if (data.type != 'ORTHO' or not np.isfinite(ndc).all() or
            min(left, bottom, right, top) < margin or lo[2] <= -1 or hi[2] >= 1 or
            distance.min() <= data.clip_start or distance.max() >= data.clip_end):
        reject('ProjectionFailed', 'Clipping, insufficient precision or margin at ' + camera.name)
    return dict(cameraName=camera.name, matrix=np.asarray(matrix).tolist(),
                orthoScale=data.ortho_scale, clipStart=data.clip_start, clipEnd=data.clip_end,
                nearest=distance.min(), farthest=distance.max(),
                left=left, right=right, bottom=bottom, top=top)


def main(path):
    request = json.loads(path.read_text(encoding='utf-8'))
    signatures, low, high = measure(request)
    report = dict(blenderVersion=bpy.app.version_string, pixelAspect=[1, 1], revisions=[])
    for rev, original in zip(request['revisions'], signatures, strict=True):
        sc = open_static(rev['sourceBlendPath'])
        target = path.parent / rev['file']
        if target.exists():
            reject('OutputExists', rev['file'])
        sc.render.use_border = sc.render.use_crop_to_border = False
        sc.render.resolution_percentage = 100
        sc.render.resolution_x = request['resolution']['width']
        sc.render.resolution_y = request['resolution']['height']
        sc.render.pixel_aspect_x = sc.render.pixel_aspect_y = 1
        if request['lightingType'] == 'Studio':
            studio(sc)
        cameras = [add_camera(sc, view, a, b, request['margin'])
                   for view, a, b in zip(request['views'], low, high, strict=True)]
        sc.camera = cameras[0]
        bpy.context.view_layer.update()
        status = bpy.ops.wm.save_as_mainfile(filepath=str(target), relative_remap=False, copy=True)
        if status != {'FINISHED'}:
            reject('SaveFailed', rev['file'])
        sc = open_static(target)
        render = sc.render
        if (render.pixel_aspect_x != 1 or render.pixel_aspect_y != 1 or render.use_border or
                render.resolution_percentage != 100 or render.resolution_x != request['resolution']['width']
                or render.resolution_y != request['resolution']['height']):
            reject('ProjectionFailed', 'Output image geometry changed at readback')
        points, signature = evaluated_points()
        if signature != original:
            reject('GeometryDrift', rev['revisionId'])
        views = [reproject(sc, view, points, request['margin']) for view in request['views']]
        report['revisions'].append(dict(revisionId=rev['revisionId'], sourceSha256=rev['expectedSourceSha256'],
                                        file=rev['file'], copySha256=digest(target), vertices=len(points),
                                        originalGeometrySha256=original, copyGeometrySha256=signature,
                                        views=views))
    with (path.parent / 'readback.json').open('x', encoding='utf-8', newline='\n') as output:
        json.dump(report, output, allow_nan=False, indent=2)


if __name__ == '__main__':
    main(Path(sys.argv[sys.argv.index('--') + 1]))
