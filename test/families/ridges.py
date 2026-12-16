"""Rebuild relief variants and verify actual intersections with the mountain."""
from hashlib import sha256

import bmesh
import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

from families import ridges
from sculpt.trace import measure


def context():
    return (set(bpy.data.objects), set(bpy.data.meshes),
            bpy.context.active_object, set(bpy.context.selected_objects))


def components(points, faces):
    mesh = bpy.data.meshes.new('surface')
    bm = bmesh.new()
    try:
        mesh.from_pydata(points, [], faces)
        assert not mesh.validate()
        bm.from_mesh(mesh)
        assert all(e.is_manifold and e.is_contiguous for e in bm.edges)
        assert all(f.calc_area() > 0 for f in bm.faces)
        assert bm.calc_volume(signed=True) > 0
        groups = []
        for root in bm.verts:
            if root.tag:
                continue
            group = set()
            stack = [root]
            root.tag = True
            while stack:
                current = stack.pop()
                group.add(current.index)
                for edge in current.link_edges:
                    other = edge.other_vert(current)
                    if not other.tag:
                        other.tag = True
                        stack.append(other)
            groups.append(group)
        return groups
    finally:
        bm.free()
        bpy.data.meshes.remove(mesh)


def inspect(count, shape, scale=1):
    initial = context()
    meshes = {}

    def collect(name, points, faces, smooth=True):
        assert name not in meshes and np.isfinite(points).all()
        assert smooth == (name == 'saddle')
        meshes[name] = points, faces

    with measure() as calls:
        ridges.emit(collect, 'saddle', count, shape, scale)
    assert context() == initial
    assert calls['l4.ridges'] == 1 and calls['l2.radial'] > 0
    assert calls['l3.section_body'] == calls['loft'] > 0
    assert calls['displace'] and calls['ridge']
    points, faces = meshes['saddle']
    chips, polygons = meshes['outcrops']
    assert len(components(points, faces)) == 1
    groups = components(chips, polygons)
    wall = BVHTree.FromPolygons(points, faces)
    fragments = BVHTree.FromPolygons(chips, polygons)
    contacts = {polygons[i][0] for i, _ in fragments.overlap(wall)}
    assert groups and all(group & contacts for group in groups)
    digest = sha256()
    for vertices, surface in meshes.values():
        digest.update((np.asarray(vertices)/scale).tobytes())
        digest.update(np.fromiter((i for f in surface for i in f), dtype=np.int32).tobytes())
    return digest.digest(), np.ptp(np.asarray(points)[:, 2])/scale, len(groups)


results = {(n, s): inspect(n, s) for n in (1, 2, 3) for s in (1, 2, 3)}
assert inspect(2, 2) == results[2, 2] == inspect(2, 2, 2)
for i in (1, 2, 3):
    assert results[i, 1][1] < results[i, 2][1] < results[i, 3][1]
    assert results[1, i][2] < results[2, i][2] < results[3, i][2]
