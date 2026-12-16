"""Broken saddles with radial fins, wind-cut bedding and wall-anchored outcrops."""
from math import sin, cos, pi
from random import Random
import bpy
import bmesh
import numpy as np
from mathutils.bvhtree import BVHTree
from components.common import part_seed, batch_meshes
from components.solids import section_body
from structure.sheets import radial
from sculpt.fields import displace, falloff, ridge


from sculpt.trace import operator
from .contract import validate

FORMS = ('saddle',)


class Beds:
    """Accumulate tilted polygonal sections in local coordinates."""

    def __init__(self):
        self.parts = []
        self.names = []

    def batch(self):
        return batch_meshes(self.parts, ids=self.names)

    def stone(self, name, foot, width, depth, h, angle, drift, profile, slant):
        rng = Random(part_seed("strata", name))
        a = np.array([0, .17, .31, .49, .63, .83]) * (2*pi)
        a += [rng.uniform(-.18, .18) for _ in a]
        xy = np.stack((np.cos(a), np.sin(a)), axis=1)
        xy *= np.array([rng.uniform(.86, 1.10) for _ in a])[:, None]
        layers = [dict(z=h*t, scale=(w, w*aspect)) for t,w,aspect in profile]
        v,f = section_body(xy, layers, cut=.056,cut_units='fraction')
        v = np.array(v)
        v[:,0] *= width
        v[:,1] *= depth
        v[:,2] += v[:,:2] @ slant
        v[:,:2] = v[:,:2] @ [[cos(angle),sin(angle)],[-sin(angle),cos(angle)]]
        v[:,:2] += (v[:,2:3]/h) * drift
        self.parts.append((v + foot,f))
        self.names.append(name)


def _saddle(count, shape):
    rise = (.68, 1., 1.27)[shape-1]
    # The parent stretches more than the foothills, leaving a broken skyline.
    heights = [h * (1 + (rise-1)*h/12.52) for h in (12.52, 8.70, 5.73, 4.15, 4.07)]
    return _beds(count, heights)


def _beds(count, heights, *, summit=None, fin_root=1., fin_reach=1., spur_drift=(-.28,.06)):
    beds = Beds()
    stone = beds.stone
    apron = [(0,.28,1),(.36,.77,1),(.62,1,1),(.82,.87,.95),(1,.43,.86)]
    knife = [(0,1,1),(.38,.69,.77),(.60,.52,.81),(.63,.39,.88),(.86,.25,.76),(1,.022,1)]
    block = [(0,1,1),(.32,.79,.91),(.51,.61,1),(.8,.42,.94),(.85,.36,.9),(1,.069,.71)]
    stone("Saddle", (0,.15,-1.5),5.65,3.33,3.85,.13,(.18,.04),apron,(-.13,.06))
    stone("North", (1.35,1.5,-.72),3.72,2.50,3.2,.18,(-.11,.34),apron,(.09,.06))

    axes = []

    def peak(name, foot, widths, h, rot, drift, crown, branches):
        x, y = foot
        w, d = widths
        axes.append((x, y, h, drift))
        stone(name, (x,y,.26), w,d,h,rot,drift,crown,(-.71,.24))
        n = branches + (count-2)*max(1, branches//3)
        phases = [rot+(j+Random(part_seed(name, j)).uniform(-.29,.29))*2*pi/n
                  for j in range(n)]
        pts, frames = radial([dict(count=1, radius=1, phase=a) for a in phases])
        for j, (p, R, phase) in enumerate(zip(pts, frames, phases)):
            rng = Random(part_seed(name, 'fin', j))
            r = rng.uniform(.48,.94)
            thickness = rng.uniform(.36,.55)
            t = rng.uniform(.67,.89) if j%2 else rng.uniform(.41,.62)
            reach = r * rng.uniform(.77,1.03) * fin_reach
            veer = rng.uniform(-.32,.32)
            origin = np.array((x,y,.12)) + p * [r*w*fin_root,r*d*fin_root,0]
            dest = np.array((x,y)) + p[:2]*[reach*w,reach*d] + t*np.array(drift)
            dest += veer * R[:2,1]
            stone(f"{name}.{j}", origin, thickness*w, thickness*d*rng.uniform(.49,.78),
                  t*h,phase+rng.uniform(-.36,.36),dest-origin[:2],
                  block if j%3 == 1 else knife,(-.57,rng.uniform(-.46,.46)))

    main, right, left, front, back = heights
    peak("Crown", (-.82,.52), (2.53,2.13), main, .28, (-.5,.3), summit or knife, 12)
    peak("Shoulder", (3.93,1.04), (1.82,1.72), right, -.42, (.37,-.21), block, 8)
    peak("Heel", (-4.19,-.28), (1.39,1.64), left, .83, (-.38,.09), knife, 4)
    peak("Fork", (.32,-1.47), (1.12,1.19), front, -.23, (.24,spur_drift[0]), knife, 3)
    peak("Tail", (1.12,2.35), (1.38,1.1), back, .41, (-.51,spur_drift[1]), knife, 3)
    return beds.batch(), axes


def _exterior(bm):
    # Remeshing overlapping spurs can trap internal bubbles. Follow the skin
    # from the summit and discard enclosed surfaces before fairing.
    summit = max(bm.verts,key=lambda v:v.co.z)
    summit.tag = True
    stack = [summit]
    while stack:
        current = stack.pop()
        for edge in current.link_edges:
            neighbor = edge.other_vert(current)
            if not neighbor.tag:
                neighbor.tag = True
                stack.append(neighbor)
    interior = [v for v in bm.verts if not v.tag]
    if interior:
        bmesh.ops.delete(bm,geom=interior,context="VERTS")
    for _ in range(3):
        bmesh.ops.smooth_vert(bm, verts=bm.verts, factor=.56,
                              use_axis_x=True, use_axis_y=True, use_axis_z=True)


def _union(points, faces):
    # Use Blender's OpenVDB implementation on an unlinked object. No selection,
    # scene collection, active layer or dependency graph inputs are required.
    mesh = bpy.data.meshes.new('beds')
    try:
        mesh.from_pydata(points, [], faces)
        mesh.remesh_voxel_size = .033
        mesh.use_remesh_preserve_volume = False
        mesh.use_remesh_fix_poles = False
        obj = bpy.data.objects.new('beds', mesh)
        try:
            with bpy.context.temp_override(object=obj, active_object=obj):
                if 'FINISHED' not in bpy.ops.object.voxel_remesh():
                    raise RuntimeError("Voxel union failed")
        finally:
            bpy.data.objects.remove(obj)
        bm = bmesh.new()
        try:
            bm.from_mesh(mesh)
            _exterior(bm)
            bm.to_mesh(mesh)
        finally:
            bm.free()
        xyz = np.empty((len(mesh.vertices), 3), dtype=np.float32)
        mesh.vertices.foreach_get('co', xyz.ravel())
        return xyz.astype(float), [tuple(p.vertices) for p in mesh.polygons]
    finally:
        bpy.data.meshes.remove(mesh)


def _weather(v, *, shear=-.158, slip=1.):
    x,y,z = v.T
    # Spread the lateral throw across each bed to preserve ordering on steep walls.
    # Broad compression at the foot, aligned slip planes, then narrow talus cuts.
    support = falloff(z,-1.75,.84)
    v[:,0] *= .50+.50*support
    v[:,1] *= .60+.40*support
    cut = z-.19*x-.09*y+.073*abs(x+.31*y)
    offset = np.interp(cut,[-3,-1.36,-.34,.47,1.02,1.23,1.9,2.12,3.84,4.12,
        5.55,5.89,6.07,7.82,8.18,8.46,9.82,10.19,11.47,13.82],
        [.26,.06,-.19,.06,.13,-.07,-.11,.05,-.04,.13,.03,.21,.18,.08,-.09,-.12,.04,-.07,.09,-.35])
    v = displace(v,(.72,.43,0),offset*slip)
    x,y,z = v.T
    u = x+.075*z+np.interp(z,[-2,.4,3.55,5.04,5.2,7.38,10.16,12.8],[.28,.18,-.09,-.02,-.09,.16,-.12,-.15])
    fluting = np.zeros_like(z)
    for c,w,t in [(-4.12,.11,.17),(-2.01,.19,.22),(-1.23,.09,.17),
                  (-.87,.16,.24),(.36,.19,.19),(1.08,.09,.11),(2.74,.1,.17),(3.24,.14,.21)]:
        fluting += ridge(u-c,w,t)
    v = displace(v,(0,1,0),fluting,falloff(z,.35,2.05))
    x,y,z = v.T
    v[:,0] += shear*z+np.interp(y,[-4,-2,-.94,-.32,.28,.71,1.81,3.46],[0,.14,-.13,-.08,.1,-.09,.1,-.16])
    v[:,2] += np.interp(x,[-7,-5,-3.7,-3,-2.8,-1.62,-.4,.6,2,3,4,6],[0,.25,-.23,-.17,-.27,.26,.08,-.17,.22,-.16,.21,-.1])
    return v


def _outcrops(points, faces, axes, density, *, shear=-.158):
    surface = BVHTree.FromPolygons(points.tolist(), faces)
    cast = np.linalg.norm(np.ptp(points, axis=0))
    beds = Beds()
    stone = beds.stone
    plates = [(0,.14,.93),(.31,.63,1),(.53,.93,1),(.85,1,.93),(1,.63,.83)]
    blades = [(0,.42,1),(.26,1,.86),(.69,.92,1),(.97,.51,.91),(1,.30,.98)]
    def vein(name,x,y,z,azimuth,scale,count,reach):
        rng = Random(part_seed("vein",name))
        for k in range(count):
            a = azimuth+rng.uniform(-.16,.16)
            u = np.array([cos(a),sin(a),0])
            across = np.array([-sin(a),cos(a),0])
            r = scale*(1 if k==0 else rng.uniform(.24,.67))
            t = 0 if k==0 else rng.uniform(-1.57,1.57)
            dz = 0 if k==0 else rng.uniform(-.94,.88)*scale*reach
            pt = np.array([x,y,z+dz])+across*(t*scale)
            hit,n,_,_ = surface.ray_cast(pt+u*cast,-u,cast+1)
            if hit is None or abs(n.z)>.83:
                continue
            h = r*rng.uniform(1.65,2.74)*reach
            drift = np.array([(shear-.032)*h,.03*h])+u[:2]*rng.uniform(-.23,.45)*r
            anchor = np.array(hit)-np.r_[.5*drift,.5*h]
            stone(f"{name}.{k}",anchor,r*rng.uniform(.73,1.05),r*rng.uniform(.47,.97),h,
                  a+rng.uniform(-.45,.38),drift,plates if k%3!=1 else blades,(-.46,rng.uniform(-.82,.72)))

    # Sample each axis at its own heights. Following the slip before casting
    # the ray keeps the upper clusters attached as the silhouette changes.
    for i, (x, y, h, drift) in enumerate(axes):
        for j in range(round((3+density*2)*h/6)):
            rng = Random(part_seed('bank', i, j))
            t = rng.uniform(.1,.84)
            z = .26+t*h
            vein(f"Bank.{i}.{j}", x+drift[0]*t+shear*z, y+drift[1]*t, z,
                 rng.uniform(-pi,pi), rng.uniform(.21,.48), rng.randint(3,7), rng.uniform(.77,2.14))
    return beds.batch()


@operator('l4.ridges')
def emit(put, form, count, shape, scale):
    """Build the parent and satellite fins before anchoring a second editable mesh."""
    validate(form, FORMS, count, shape, scale)
    parts, axes = _saddle(count, shape)
    points, faces = _union(*parts)
    points = _weather(points)
    chips, polygons = _outcrops(points, faces, axes, count)
    put(form, (points*scale).tolist(), faces)
    put('outcrops', (np.asarray(chips)*scale).tolist(), polygons, smooth=False)
