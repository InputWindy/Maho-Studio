"""Native readback of Skyvein. Run after opening the supplied Blender scene."""
import hashlib
import json
import math
from pathlib import Path
import sys

import bpy
import bmesh
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import numpy as np

sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from botany.placement import check_clearance
from render import BREAKS,choose


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source,'sha256').hexdigest()


def semantic_digest(scene, objects, meshes):
    """Hash reopened plant data in stable order, independent of file packaging."""
    def floats(values):
        # Keep native float precision with explicit byte order.
        array = np.asarray(values, dtype='<f4')
        if not np.isfinite(array).all():
            raise ValueError('Nonfinite plant data')
        return hashlib.sha256(array).hexdigest()

    def mesh_data(mesh):
        return dict(detail=mesh['detail'],
                    positions=floats([v.co[:] for v in mesh.vertices]),
                    edges=[e.vertices[:] for e in mesh.edges],
                    faces=[(p.vertices[:], p.material_index, p.use_smooth) for p in mesh.polygons],
                    triangles=[t.loops[:] for t in mesh.loop_triangles],
                    shell=floats([a.value for a in mesh.attributes['BladeShell'].data]),
                    uv=floats([loop.uv[:] for loop in mesh.uv_layers['LeafUV'].data]))

    def pixels(image):
        data = np.empty(len(image.pixels), dtype=np.float32)
        image.pixels.foreach_get(data)
        return dict(size=image.size[:], space=image.colorspace_settings.name,
                    alpha=image.alpha_mode, pixels=floats(data))

    def pose(obj):
        return dict(matrix=[row[:] for row in obj.matrix_world], color=obj.color[:])

    stem = scene.objects['Cordon']
    curve = stem.data
    splines = [dict(type=s.type, cyclic=s.use_cyclic_u, material=s.material_index,
                    points=[(p.co[:], p.radius, p.tilt, p.weight_softbody) for p in s.points])
               for s in curve.splines]
    shoots = {name: dict(**pose(obj), detail=obj.data['detail'], specimen=obj['specimen'],
                         branch=obj.get('branch'), anchor=obj.get('anchor'))
              for name, obj in objects.items()}
    nodes = meshes[0].materials[0].node_tree.nodes
    dye = next(n for n in nodes if n.label == 'Copper to sea green')
    data = dict(meshes=[mesh_data(m) for m in meshes], leaves=shoots,
                cordon=dict(**pose(stem), depth=curve.bevel_depth, resolution=curve.bevel_resolution,
                            caps=curve.use_fill_caps, splines=splines),
                dye=[dye.blend_type, dye.inputs[1].default_value[:], dye.inputs[2].default_value[:]],
                images={i.name: pixels(i) for i in bpy.data.images if i.packed_file})
    payload = json.dumps(data, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('utf-8')
    return 'sha256:' + hashlib.sha256(payload).hexdigest()


def audit_mesh(mesh,problems):
    bm=bmesh.new()
    try:
        bm.from_mesh(mesh)
        volume=bm.calc_volume(signed=True)
        errors=dict(openEdges=sum(not e.is_manifold for e in bm.edges),
                    winding=sum(not e.is_contiguous for e in bm.edges),
                    degenerate=sum(f.calc_area()<=0 for f in bm.faces))
        parts=0
        left=set(bm.verts)
        while left:
            parts+=1
            pending=[left.pop()]
            while pending:
                v=pending.pop()
                for edge in v.link_edges:
                    q=edge.other_vert(v)
                    if q in left:
                        pending.append(q)
                        left.remove(q)
        errors['componentsOutsideShell']=parts-1
        tree=BVHTree.FromBMesh(bm)
        errors['selfIntersections']=sum(1 for i,j in tree.overlap(tree) if i<j)
    finally:
        bm.free()
    p=np.array([v.co[:] for v in mesh.vertices])
    coords=np.array([l.uv[:] for l in mesh.uv_layers['LeafUV'].data])
    t=np.array([tri.loops[:] for tri in mesh.loop_triangles])
    a,b,c=coords[t.T]
    u,v=b-a,c-a
    errors['zeroAreaUV']=int((u[:,0]*v[:,1]==u[:,1]*v[:,0]).sum())
    errors['outsideUV']=int(((coords<0)|(coords>1)).sum())
    slots={f.material_index for f in mesh.polygons}
    root=float(np.linalg.norm(p,axis=1).min())
    tip=float(np.linalg.norm(p-[0,.216,0],axis=1).min())
    if (any(errors.values()) or not np.isfinite(p).all() or not np.isfinite(coords).all()
            or volume<=0 or slots!={0,1} or max(root,tip)>1.e-6):
        problems.append(dict(prototype=mesh.name,defects=errors))
    return dict(name=mesh.name,vertices=len(p),triangles=len(t),corners=len(coords),
                low=p.min(axis=0).tolist(),high=p.max(axis=0).tolist(),volumeM3=volume,
                rootErrorM=root,tipErrorM=tip,issues=errors,
                materials=[m.name for m in mesh.materials])


def instances(scene,problems):
    stem=scene.objects['Cordon']
    all_leaves={o.name:o for o in scene.objects if 'specimen' in o}
    shoots={n:o for n,o in all_leaves.items() if not o['specimen']}
    seeds={o.color[3] for o in shoots.values()}
    anchors=set()
    gaps=[]
    for name,obj in shoots.items():
        i,j=obj['branch'],obj['anchor']
        anchors.add((i,j))
        point=stem.data.splines[i].points[j]
        gap=(obj.matrix_world.translation-stem.matrix_world@point.co.xyz).length
        gaps.append(gap)
        if gap>1.e-6 or point.radius<=0 or obj.matrix_world.determinant()<=0:
            problems.append(dict(detached=name,errorM=gap))
    # Recursive growth order, including the tendrils at the tips of runners.
    support={tuple(p.co.xyz) for p in stem.data.splines[0].points}
    for stemlet in list(stem.data.splines)[1:]:
        if tuple(stemlet.points[0].co.xyz) not in support:
            problems.append('Disconnected branch')
        support.update(tuple(p.co.xyz) for p in stemlet.points)
    if (len(shoots)!=100 or len(anchors)!=len(shoots) or len(seeds)!=len(shoots)
            or set(all_leaves)-shoots.keys()!={'Solitary'} or not stem.data.bevel_depth):
        problems.append('Unexpected specimen or shoot inventory')
    return all_leaves,dict(instances=len(shoots),anchors=len(anchors),seeds=len(seeds),
                           maxRootGapM=max(gaps),branches=len(stem.data.splines)-1)


def materials(mesh,problems):
    result={}
    for mat in mesh.materials:
        out=mat.node_tree.get_output_node('CYCLES')
        seen=set()
        stack=[out]
        while stack:
            node=stack.pop()
            if node not in seen:
                seen.add(node)
                stack.extend(link.from_node for sock in node.inputs for link in sock.links
                             if link.is_valid and not link.is_muted and not link.from_node.mute)
        result[mat.name]=dict(uv=sorted({n.uv_map for n in seen if n.type=='UVMAP'}),
                              images=sorted({n.image.name for n in seen if n.type=='TEX_IMAGE' and n.image}),
                              nodes=len(seen))
    leaf=result[mesh.materials[0].name]
    if 'LeafUV' not in leaf['uv'] or len(leaf['images']) != 2:
        problems.append('Missing tissue data connection')
    return result


def clearance(objects,meshes,problems):
    """Rebuild world geometry from the saved transforms, including mixed LODs."""
    report = check_clearance({o: meshes for o in objects.values() if not o['specimen']})
    contacts = report.pop('contacts')
    if contacts:
        problems.append(dict(leafIntersections=contacts))
    return report


def crosscheck(scene,objects,report,problems):
    camera=scene.camera
    w,h=report['resolution']
    corners=[Vector(p) for p in scene['envelope']]
    near,far=camera.data.clip_start,camera.data.clip_end
    for key,obj in objects.items():
        pts=[world_to_camera_view(scene,camera,obj.matrix_world @ p) for p in corners]
        visible=not (max(p.z for p in pts)<near or min(p.z for p in pts)>far
                     or any(all((p[axis]-edge)*p.z*sign>0 for p in pts)
                            for axis in range(2) for edge,sign in ((0,-1),(1,1))))
        front=[p for p in pts if p.z>near]
        pixels=max(((max(axis)-min(axis))*dimension
                    for axis,dimension in zip(zip(*front),(w,h))),default=0.)
        cross=0<len(front)<len(pts)
        entry=report['selections'][key]
        forced=(key=='Solitary' and report['view'] in ('lod0','lod1','lod2'))
        level=int(report['view'][-1]) if forced else (0 if cross else sum(pixels<k for k in BREAKS))
        if (level!=obj.data['detail'] or level!=entry['level'] or visible!=entry['inFrustum']
                or not math.isclose(pixels,entry['pixels'],rel_tol=1.e-4,abs_tol=.02)):
            problems.append(dict(incorrectSelection=key,view=report['view'],expected=level,
                                 expectedPixels=pixels,expectedInFrustum=visible))


def main(output,folder=None):
    if output.exists() or output.is_symlink() or output.suffix.lower()!='.json':
        raise ValueError('Choose a fresh report path')
    scene=bpy.context.scene
    problems=[]
    meshes=sorted(bpy.data.meshes,key=lambda m:m['detail'])
    if [m['detail'] for m in meshes]!=[0,1,2]:
        raise ValueError('Expected three shared prototype meshes')
    proto=[audit_mesh(mesh,problems) for mesh in meshes]
    if (not proto[0]['triangles']>proto[1]['triangles']>proto[2]['triangles']
            or len({tuple(m.materials) for m in meshes})!=1):
        problems.append('Mesh hierarchy or material set changed')
    images={im.name:hashlib.sha256(im.packed_file.data).hexdigest()
            for im in bpy.data.images if im.packed_file}
    if (bpy.data.libraries or any(im.source=='FILE' and not im.packed_file for im in bpy.data.images)
            or any(Path(p).is_absolute() and not p.startswith('//') for p in bpy.utils.blend_paths(packed=True))):
        problems.append('External asset or absolute path')
    objects,vine=instances(scene,problems)
    cultivar = scene.get('cultivar')
    collection = bpy.data.collections['Skyvein - ' + cultivar if cultivar else 'Skyvein']
    if any(o.name not in collection.all_objects for o in [*objects.values(), scene.objects['Cordon']]):
        problems.append('Plant objects outside the expected collection')
    if len(images) != 2 or any(o.data not in meshes for o in objects.values()):
        problems.append('Unexpected tissue image count or unlinked leaf')
    original={n:(o.data,o.matrix_world.copy(),o.color[:]) for n,o in objects.items()}
    data=dict(source=digest(Path(bpy.data.filepath)),blender=bpy.app.version_string,
              semanticDigest=semantic_digest(scene, objects, meshes),
              cultivar=cultivar, parentDigest=scene.get('parentDigest'),
              prototypes=proto,vine=vine,clearance=clearance(objects,meshes,problems),
              materials=materials(meshes[0],problems),
              images=images,static={n:x[0]['detail'] for n,x in original.items()},
              problems=problems,plates={},unmeasured=['Occlusion and contact with other branches',
              'Wind and motion', 'Art direction and native viewport quality'])
    # Saved shots use the vine projection at 1800 px plus a full-resolution
    # independent specimen. Verify the saved bindings against the actual camera.
    selection = choose(scene, 'vine', 1800)
    crosscheck(scene, objects, selection, problems)
    for name, level in data['static'].items():
        expected = 0 if name == 'Solitary' else selection['selections'][name]['level']
        if level != expected:
            problems.append(dict(incorrectSavedDetail=name, expected=expected, actual=level))
    if folder is not None:
        for path in sorted(folder.glob('*.png')):
            evidence=path.with_suffix('.json')
            shot=json.loads(evidence.read_text(encoding='utf8'))
            name=shot['view']
            width,height=shot['resolution']
            actual=choose(scene,name,width)
            crosscheck(scene,objects,actual,problems)
            if (any(shot[k]!=value for k,value in actual.items())
                    or path.stem!=name+'-'+str(width) or name in data['plates']):
                problems.append(dict(mismatch=path.name))
            im=bpy.data.images.load(str(path),check_existing=False)
            try:
                if list(im.size)!=[width,height]:
                    problems.append(dict(wrongSize=path.name))
            finally:
                bpy.data.images.remove(im)
            data['plates'][name]=dict(file=path.name,sha256=digest(path),evidence=digest(evidence),
                                     counts=actual['counts'],visible=actual['visible'],
                                     specimenLevel=actual['selections']['Solitary']['level'],
                                     resolution=actual['resolution'],samples=shot['samples'])
        if not data['plates']:
            problems.append('No matching render pairs')
    for n,(old,matrix,colour) in original.items():
        o=objects[n]
        if o.matrix_world!=matrix or o.color[:]!=colour or o.data not in meshes:
            problems.append(dict(changedPlacement=n))
    output.parent.mkdir(parents=True,exist_ok=True)
    with output.open('x',encoding='utf8',newline='\n') as handle:
        json.dump(data,handle,ensure_ascii=False,allow_nan=False,indent=2)
        handle.write('\n')
    print('SKYVEIN',vine,len(data['plates']),problems,flush=True)
    if problems:
        raise ValueError(output.name)


if __name__=='__main__':
    main(*(Path(v) for v in sys.argv[sys.argv.index('--')+1:]))
