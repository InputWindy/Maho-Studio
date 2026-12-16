"""Static, per-object prototype placement and independent world-space readback."""
from itertools import combinations, product
from math import isfinite

import bpy
from mathutils import Euler, Matrix
from mathutils.bvhtree import BVHTree
import numpy as np

from .trace import operator


def _inventory(parts):
    levels = {obj: tuple(meshes) for obj, meshes in parts.items()}
    if not levels:
        raise ValueError('Expected a nonempty prototype inventory')
    faces = {}
    for obj, meshes in levels.items():
        if (obj.type != 'MESH' or not meshes or obj.modifiers
                or len(set(meshes)) != len(meshes)):
            raise ValueError('Expected distinct static mesh levels at ' + obj.name)
        for mesh in meshes:
            if mesh in faces:
                continue
            if not isinstance(mesh, bpy.types.Mesh) or mesh.shape_keys or not mesh.loop_triangles:
                raise ValueError('Expected a static triangulable mesh at ' + obj.name)
            faces[mesh] = [tri.vertices[:] for tri in mesh.loop_triangles]
    return levels, faces


class _Body:
    def __init__(self, points, faces):
        if not np.isfinite(points).all():
            raise ValueError('Nonfinite world coordinates')
        self.points = points
        self.faces = faces
        self.low = points.min(0)
        self.high = points.max(0)
        self._tree = None

    def tree(self):
        if self._tree is None:
            self._tree = BVHTree.FromPolygons(self.points.tolist(), self.faces, all_triangles=True)
        return self._tree


def _check_transform(obj):
    if (obj.parent or obj.constraints or obj.animation_data or not obj.is_editable
            or obj.rotation_mode in ('QUATERNION', 'AXIS_ANGLE')
            or any(obj.delta_location) or any(obj.delta_rotation_euler)
            or tuple(obj.delta_scale) != (1., 1., 1.)
            or not all(obj.scale)):
        raise ValueError('Expected independent static Euler transforms at ' + obj.name)


class _Pose:
    def __init__(self, obj, rotation, meshes, points, faces):
        if (not isinstance(rotation, Euler) or rotation.order != obj.rotation_mode
                or not all(map(isfinite, rotation))):
            raise ValueError('Invalid candidate rotation at ' + obj.name)
        self.rotation = rotation.copy()
        transform = np.array(Matrix.LocRotScale(obj.location, rotation, obj.scale), np.float32)
        # Test coarser surfaces first, building BVHs only for overlapping envelopes.
        self.bodies = [_Body(points[m] @ transform[:3, :3].T + transform[:3, 3], faces[m])
                       for m in reversed(meshes)]
        self.low = np.minimum.reduce([body.low for body in self.bodies])
        self.high = np.maximum.reduce([body.high for body in self.bodies])

    def fits(self, placed):
        for other in placed:
            if (self.high < other.low).any() or (self.low > other.high).any():
                continue
            for a, b in product(self.bodies, other.bodies):
                if a.tree().overlap(b.tree()):
                    return False
        return True


@operator('pose')
def solve_poses(parts, candidates):
    """Assign only rotations, in one pass after the full arrangement succeeds."""
    levels, faces = _inventory(parts)
    order = list(levels)
    for obj in order:
        _check_transform(obj)
    points = {}
    for mesh in faces:
        vertices = np.empty((len(mesh.vertices), 3), np.float32)
        mesh.vertices.foreach_get('co', vertices.ravel())
        points[mesh] = vertices

    # A predecessor may block another site. Prioritize each blocked site once.
    priority = set()
    while True:
        placed = {}
        for obj in order:
            for rotation in candidates(obj):
                pose = _Pose(obj, rotation, levels[obj], points, faces)
                if pose.fits(placed.values()):
                    placed[obj] = pose
                    break
            else:
                if obj in priority:
                    raise ValueError('No free orientation at ' + obj.name)
                priority.add(obj)
                order.remove(obj)
                order.insert(0, obj)
                break
        else:
            for obj, pose in placed.items():
                obj.rotation_euler = pose.rotation
            return


@operator('clearance')
def check_clearance(parts):
    """Rebuild every saved world surface and check every cross-object level pair."""
    levels, faces = _inventory(parts)
    bodies = {}
    for obj, meshes in levels.items():
        matrix = obj.matrix_world.copy()
        determinant = matrix.determinant()
        if not isfinite(determinant) or determinant == 0:
            raise ValueError('Singular or nonfinite transform at ' + obj.name)
        # Use the native matrix-vector path, independently of candidate transforms.
        bodies[obj] = [_Body(np.array([matrix @ v.co for v in mesh.vertices], np.float32),
                             faces[mesh]) for mesh in meshes]

    tests = narrow = 0
    contacts = []
    for a, b in combinations(levels, 2):
        for (i, left), (j, right) in product(enumerate(bodies[a]), enumerate(bodies[b])):
            tests += 1
            if (left.high < right.low).any() or (right.high < left.low).any():
                continue
            narrow += 1
            if left.tree().overlap(right.tree()):
                contacts.append([a.name, i, b.name, j])
    return dict(pairsAtAllLevels=tests, bvhTests=narrow, intersections=len(contacts),
                contacts=contacts)
