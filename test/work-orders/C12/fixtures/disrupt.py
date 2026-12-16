"""Make independent broken copies of a saved assembly. Leave stable IDs intact."""
import sys
from pathlib import Path

import bpy

project = Path(sys.argv[-1])
for fault in ("detach", "cross", "drift", "inverse", "omit"):
    bpy.ops.wm.open_mainfile(filepath=str(project))
    objects = {obj.get("maho_stable_id"): obj for obj in bpy.data.objects}
    leaf = objects["East::Payload"]
    if fault == "detach":
        leaf.parent = None
    elif fault == "cross":
        # Wrong parent in a different part, identical world transform.
        inverse = leaf.matrix_parent_inverse.copy()
        leaf.parent = objects["West::Joint"]
        leaf.matrix_parent_inverse = inverse
    elif fault == "drift":
        leaf.location.z += 0.25
    elif fault == "inverse":
        # Preserve the world pose, but destroy the saved parent inverse.
        leaf.matrix_basis = leaf.matrix_parent_inverse @ leaf.matrix_basis
        leaf.matrix_parent_inverse.identity()
    else:
        bpy.data.objects.remove(leaf, do_unlink=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(project.with_name(fault + ".blend")))
