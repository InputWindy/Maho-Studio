"""All tracery permutations have one closed skin with the requested apertures."""
import bpy
import bmesh
import numpy as np
from mathutils.bvhtree import BVHTree

from families import tracery
from sculpt.trace import measure


def check(form, count, shape, scale):
    parts = []
    with measure() as calls:
        tracery.emit(lambda *part: parts.append(part), form, count, shape, scale)
    assert calls['l4.tracery'] == 1
    assert all(calls[key] for key in ('loft', 'l2.radial', 'l3.section_body'))
    (name, points, faces), = parts
    assert name == form and np.isfinite(points).all()
    tree = BVHTree.FromPolygons(points, faces)
    assert all(set(faces[a]) & set(faces[b]) for a, b in tree.overlap(tree))
    mesh = bpy.data.meshes.new('tracery')
    bm = bmesh.new()
    try:
        mesh.from_pydata(points, [], faces)
        assert not mesh.validate()
        bm.from_mesh(mesh)
        assert all(e.is_manifold and e.is_contiguous for e in bm.edges)
        assert all(f.calc_area() > 0 for f in bm.faces)
        root = next(iter(bm.verts))
        stack = [root]
        root.tag = True
        while stack:
            current = stack.pop()
            for edge in current.link_edges:
                other = edge.other_vert(current)
                if not other.tag:
                    other.tag = True
                    stack.append(other)
        assert all(v.tag for v in bm.verts) and bm.calc_volume(signed=True) > 0
        holes = dict(dial=8*(count+1), twin=count+11, broken=2*(count+5)-1)[form]
        assert len(bm.verts)-len(bm.edges)+len(bm.faces) == 2-2*holes
    finally:
        bm.free()
        bpy.data.meshes.remove(mesh)
    return np.asarray(points), faces


for form in tracery.FORMS:
    for count in (1, 2, 3):
        slim, _ = check(form, count, 1, 1)
        middle, faces = check(form, count, 2, 1)
        full, _ = check(form, count, 3, 1)
        assert not np.array_equal(slim, middle) and not np.array_equal(middle, full)
        if count == 2:
            copy, repeated = check(form, count, 2, 1)
            assert faces == repeated and np.array_equal(copy, middle)
            scaled, repeated = check(form, count, 2, .25)
            assert faces == repeated and np.array_equal(scaled, middle*.25)
