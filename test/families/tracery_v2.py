"""Read back through-light silhouettes, transom depth and single-shell topology."""
from math import cos, pi, sin

import bmesh
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

from families import tracery
from families.space import validate_batch
from families.tracery_v2 import MENUS, SPACES, emit
from sculpt.trace import measure


def reject(form, recipe):
    parts = []
    with measure() as calls:
        try:
            emit(lambda *part: parts.append(part), form, **recipe)
        except ValueError:
            assert not parts and not calls
        else:
            raise AssertionError((form, recipe))


def shell(name, points, faces, holes):
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()
    try:
        mesh.from_pydata(points, [], faces)
        assert not mesh.validate()
        bm.from_mesh(mesh)
        assert all(e.is_manifold and e.is_contiguous for e in bm.edges)
        assert all(f.calc_area() > 0 for f in bm.faces)
        stack = [next(iter(bm.verts))]
        stack[0].tag = True
        while stack:
            v = stack.pop()
            for e in v.link_edges:
                w = e.other_vert(v)
                if not w.tag:
                    stack.append(w)
                    w.tag = True
        assert all(v.tag and v.is_manifold for v in bm.verts)
        assert bm.calc_volume(signed=True) > 0
        assert len(bm.verts)-len(bm.edges)+len(bm.faces) == 2-2*holes
    finally:
        bm.free()
        bpy.data.meshes.remove(mesh)


def inspect(form, recipe, *, legacy=False):
    parts = []
    with measure() as calls:
        emit(lambda *part: parts.append(part), form, **recipe)
    assert calls['l4.tracery'] == 1
    assert all(calls[key] for key in ('loft', 'l2.radial', 'l3.section_body'))
    (name, points, faces), = parts
    assert name == form and np.isfinite(points).all()
    if legacy:
        reference = []
        tracery.emit(lambda *part: reference.append(part), form, 2, 3, 1.)
        assert parts == reference
    tree = BVHTree.FromPolygons(points, faces)
    assert all(set(faces[a]) & set(faces[b]) for a, b in tree.overlap(tree))

    def hit(x, z, side=1):
        return tree.ray_cast((x, -side, z), (0., side, 0.))[0]

    if form == 'twin':
        holes = 9 + recipe['petals'] + 2*recipe['divisions'] + (recipe['spire'] == 3)
        # Check both exposed faces of the horizontal stone, and daylight in each cell.
        head = (1.47, 2.23, 3.27)[recipe['height']-1]
        levels = np.linspace(.263, head, recipe['divisions']+1)
        for x in (-.534, .534):
            for lo, hi in zip(levels, levels[1:]):
                assert hit(x, (lo+hi)/2) is None
            for z in levels[1:-1]:
                for side in (-1, 1):
                    assert -side * hit(x, z, side).y > .16
    else:
        n = recipe['rays']+5
        holes = n if recipe['accent'] == 3 else 2*n-1
        start = 38*pi/180 + (-.20, 0, .41)[recipe['fracture']-1]
        pitch = (pi-start)/(n-1+10/22)
        for i in range(n):
            t = start + i*pitch
            assert hit(1.24*cos(t), 1.24*sin(t)) is None
            if i:
                t -= pitch/2
                assert (hit(2.*cos(t), 2.*sin(t)) is None) == (recipe['accent'] != 3)
    shell(name, points, faces, holes)

    def area(x, xmax, z, zmax):
        return tuple(hit(a,b) is None for a in np.linspace(x,xmax,37)
                     for b in np.linspace(z,zmax,67))

    if form == 'twin':
        rose = area(-.55, .55, 3.23, 4.33)
        return dict(height=max(p[2] for p in points), spire=area(0,1,4.52,5.94),
                    divisions=area(.21,.89,.28,2.22), cusp=area(.534,.975,2.25,3.29),
                    petals=rose, fullness=rose)
    fan = area(-1.67,1.67,.35,1.6)
    return dict(fracture=area(1.07,2.65,-.23,1.64), rays=fan, motif=fan,
                accent=area(-.95,.95,1.74,2.19), fullness=fan)


assert SPACES.keys() == MENUS.keys() == {'twin', 'broken'}
reject('unknown', {})
for form, space in SPACES.items():
    validate_batch(space, space['representatives'])
    for sample in space['representatives']:
        inspect(form, sample)
    center = dict.fromkeys(space['axes'], 2)
    baseline = inspect(form, center)
    reject(form, dict(center, scale=1))
    for key in center:
        reject(form, {k: v for k, v in center.items() if k != key})
        for invalid in (0, 4, True, '1', 2.0):
            reject(form, {**center, key: invalid})
        observed = {baseline[key]}
        for value in (1, 3):
            observed.add(inspect(form, {**center, key: value})[key])
        assert len(observed) == 3, (form, key)

inspect('twin', dict(height=2, spire=2, divisions=1, cusp=2, petals=2, fullness=3), legacy=True)
inspect('broken', dict(fracture=2, rays=2, motif=1, accent=1, fullness=3), legacy=True)
# The smallest angular pitch brings adjacent miters together. At low fullness the
# tips approach the border, at high fullness the shoulders approach the drops.
for fullness in (1, 3):
    inspect('broken', dict(fracture=3, rays=3, motif=3, accent=1, fullness=fullness))
    inspect('twin', dict(height=1, spire=3, divisions=3, cusp=3, petals=3, fullness=fullness))
