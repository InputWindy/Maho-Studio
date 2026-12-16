"""Native round-window checks, including the narrowest and widest dense lights."""
from math import cos, pi, sin

import bmesh
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

from families import dial, tracery
from families.dial_space import DIAL_SPACE
from sculpt.trace import measure


def check(recipe):
    parts = []
    with measure() as calls:
        dial.emit(lambda *part: parts.append(part), **recipe)
    assert calls['l4.tracery'] == 1
    assert all(calls[key] for key in ('loft', 'l2.radial', 'l3.section_body'))
    (name, points, faces), = parts
    assert name == 'dial' and np.isfinite(points).all()
    np.testing.assert_allclose(np.ptp(points, axis=0)[[0,2]], 4.414, rtol=0, atol=1e-6)
    tree = BVHTree.FromPolygons(points, faces)
    assert all(set(faces[a]) & set(faces[b]) for a, b in tree.overlap(tree))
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
        holes = recipe['petals'] * (1 if recipe['accent'] == 'none' else 2)
        holes += recipe['heart'] == 'eye'
        assert len(bm.verts)-len(bm.edges)+len(bm.faces) == 2-2*holes
    finally:
        bm.free()
        bpy.data.meshes.remove(mesh)

    def open_at(r, angle):
        start = (r*cos(angle), -1., r*sin(angle))
        return tree.ray_cast(start, (0.,1.,0.))[0] is None

    assert open_at(0,0) == (recipe['heart'] == 'eye')
    assert open_at(1.595,pi/recipe['petals']) == (recipe['accent'] != 'none')
    # Compare real through-light silhouettes in a common half-sector.
    mask = tuple(open_at(r,t) for t in np.linspace(0,pi/recipe['petals'],24)
                 for r in np.linspace(.5,1.7,40))
    assert any(mask) and not all(mask)
    return mask, parts


base = dict(petals=12, motif='lancet', heart='star', accent='drop', fullness=2)
for field, value in [('petals', 6.), ('petals', 14), ('fullness', True), ('fullness', 4),
                     ('heart', []), ('accent', None), ('motif', 'Lotus')]:
    parts = []
    with measure() as calls:
        try:
            dial.emit(lambda *part: parts.append(part), **{**base, field: value})
        except ValueError:
            assert not parts and not calls
        else:
            raise AssertionError((field, value))

for recipe in DIAL_SPACE['representatives']:
    check(recipe)

masks = set()
for motif in DIAL_SPACE['axes']['motif']:
    mask, parts = check(dict(base, motif=motif))
    if motif == 'lancet':
        legacy = []
        tracery.emit(lambda *part: legacy.append(part), 'dial', 2, 2, 1)
        assert legacy == parts
    masks.add(mask)
assert len(masks) == len(DIAL_SPACE['axes']['motif'])

# The tip approaches the frame at low fullness and the heels approach one another at high fullness.
dense = dict(base, petals=16, motif='ogee')
areas = [sum(check(dict(dense, fullness=i))[0]) for i in (1,2,3)]
assert areas[0] < areas[1] < areas[2]
