"""A4 growth in metres and mixed-resolution clearance around the petioles."""
from math import sin, cos, tau, radians

from pathlib import Path
import sys

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from botany.placement import solve_poses


# A4 cordon origin, offset from the solitary specimen.
V = Vector((7.1, -4.8, .86))


def habit(p, params):
    x, y, z = p - V
    return V + Vector((params['spread']*x + params['lean']*z + params['wave']*sin(4*z),
                       1.45*y + .07*sin(8*z),
                       params['height']*z + params['slope']*x + .075*sin(7*x)))


def separate(meshes):
    """Seat the leaves in growth order, all LODs sharing one rigid pose."""
    def poses(obj):
        yield obj.rotation_euler.copy()
        base=obj.rotation_euler.to_matrix()
        # Expand an angular neighbourhood about the petiole. Preserve position,
        # size and initial roll preference without prescribing a viewing axis.
        for angle in range(6,73,6):
            for step in range(12):
                a=tau*(step/12+angle/90)
                axis=Vector((cos(a),0.,sin(a)))
                yield (base@Matrix.Rotation(radians(angle),3,axis)).to_euler()

    parts = {o: meshes for o in bpy.context.scene.objects if 'specimen' in o and not o['specimen']}
    solve_poses(parts, poses)
