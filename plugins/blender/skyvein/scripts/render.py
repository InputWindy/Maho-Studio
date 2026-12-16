"""Select linked detail by projected envelope for a camera and resolution."""
import bpy
from mathutils import Vector

# Maximum width or height in output pixels. The same envelope serves all levels.
BREAKS = (360, 84)


def levels():
    return {int(m['detail']): m for m in bpy.data.meshes if 'detail' in m}


def choose(scene, name, width):
    camera = scene.objects['face' if name in ('lod0','lod1','lod2') else name]
    scene.camera = camera
    width = int(width)
    height = round(width * 2/3)
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.render.resolution_percentage = 100
    bpy.context.view_layer.update()
    proj = camera.calc_matrix_camera(bpy.context.evaluated_depsgraph_get(), x=width,y=height)
    clip = proj @ camera.matrix_world.inverted()
    meshes = levels()
    corners = [Vector((*p,1)) for p in scene['envelope']]
    selections = {}
    counts, visible = [0]*3, [0]*3
    for obj in scene.objects:
        if 'specimen' not in obj:
            continue
        matrix = clip @ obj.matrix_world
        pts = [matrix @ p for p in corners]
        in_view = not any(all(s*p[i] > p.w for p in pts)
                          for i in range(3) for s in (-1,1))
        points = [p.xy / p.w for p in pts if p.w > camera.data.clip_start]
        size = 0.
        if points:
            size = max((max(v[i] for v in points)-min(v[i] for v in points))*res*.5
                       for i,res in enumerate((width,height)))
        straddles = 0 < len(points) < len(pts)
        level = 0 if straddles else sum(size < limit for limit in BREAKS)
        forced = obj['specimen'] and name in ('lod0','lod1','lod2')
        if forced:
            level = int(name[-1])
        obj.data = meshes[level]
        if not obj['specimen']:
            counts[level] += 1
            visible[level] += int(in_view)
        selections[obj.name] = dict(pixels=size,level=level,comparison=bool(forced),
                                    inFrustum=in_view,nearCrossing=straddles)
    bpy.context.view_layer.update()
    return dict(camera=camera.name, view=name, resolution=[width,height], thresholds=list(BREAKS),
                selections=selections,counts=counts,visible=visible)
