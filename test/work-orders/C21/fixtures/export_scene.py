"""C21 — build a small scene in Blender and export it as a real GLB.

This script is a *tool*, not a library: the C21 suite starts it as
``blender --background --factory-startup --disable-autoexec --python-exit-code 3
--python export_scene.py -- <glb> <report.json>``, then hands the exported file to an
independent process to read back.

The scene is deliberately boring: a cube and a plane at the scene root, one shared
material, metric units, default (Y-up) export. Boring is the point — the real Blender
case is there to prove that a *real* exporter's output survives the same audit as a
fixture, not to explore exporter corner cases. The alpha, normal-map and unit corners
are covered by hand written containers, where the exact bytes are known.

The report is what the export step itself says it did (version, units, object names,
triangle counts). It is written next to the GLB and is never used as evidence about the
container: the independent readback re-derives all of that from the bytes.
"""

import json
import sys

import bpy


def build_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = 'METRIC'
    scene.unit_settings.scale_length = 1.0

    bpy.ops.mesh.primitive_cube_add(size=2.0, location=(0.0, 0.0, 0.0))
    cube = bpy.context.active_object
    cube.name = 'Stage'
    cube.data.name = 'StageMesh'

    bpy.ops.mesh.primitive_plane_add(size=2.0, location=(3.0, 0.0, 0.0))
    screen = bpy.context.active_object
    screen.name = 'Screen'
    screen.data.name = 'ScreenMesh'

    material = bpy.data.materials.new('MatStage')
    material.use_nodes = True
    material.use_backface_culling = False
    principled = material.node_tree.nodes.get('Principled BSDF')
    principled.inputs['Base Color'].default_value = (0.6, 0.45, 0.3, 1.0)
    principled.inputs['Metallic'].default_value = 0.0
    principled.inputs['Roughness'].default_value = 0.4
    for obj in (cube, screen):
        obj.data.materials.append(material)
    return scene, cube, screen, material


def triangle_counts(objects):
    counts = {}
    for obj in objects:
        obj.data.calc_loop_triangles()
        counts[obj.name] = len(obj.data.loop_triangles)
    return counts


def main():
    argv = sys.argv
    if '--' not in argv:
        raise SystemExit('usage: export_scene.py -- <glb> <report.json>')
    arguments = argv[argv.index('--') + 1:]
    if len(arguments) < 2:
        raise SystemExit('usage: export_scene.py -- <glb> <report.json>')
    out_path = arguments[0]
    report_path = arguments[1]

    scene, cube, screen, material = build_scene()

    bpy.ops.export_scene.gltf(
        filepath=out_path,
        export_format='GLB',
        export_yup=True,
        export_apply=False,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        use_selection=False,
    )

    counts = triangle_counts((cube, screen))
    report = {
        'statusType': 'Exported',
        'blenderVersion': bpy.app.version_string,
        'blenderVersionTuple': list(bpy.app.version),
        'unitSystem': scene.unit_settings.system,
        'scaleLength': scene.unit_settings.scale_length,
        'objectNames': [cube.name, screen.name],
        'meshNames': [cube.data.name, screen.data.name],
        'triangleCounts': counts,
        'totalTriangleCount': sum(counts.values()),
        'materialNames': [material.name],
        'doubleSided': not material.use_backface_culling,
        'exportAxisConvention': 'YUp',
    }
    with open(report_path, 'w', encoding='utf-8') as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
    process_report = {'statusType': 'Exported', 'outPath': out_path}
    print('C21_BLENDER_EXPORT ' + json.dumps(process_report))


main()
