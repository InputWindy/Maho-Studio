"""Independent Blender reopen & audit script for stylized 3D prop assets.

Re-opens the saved `.blend` file in a fresh factory-startup Blender process,
verifies part editability, triangle counts, UV maps, bounding boxes, inter-part
floating gaps, shader node-graph weathering layers, and rendered PNG pixel metrics.
"""

import hashlib
import json
import math
import os
import sys
import traceback
from datetime import datetime, timezone

import bpy
from mathutils import Vector

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def utc_now():
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def write_json(path, payload):
    folder = os.path.dirname(path)
    if folder:
        os.makedirs(folder, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


def aabb_of_object(obj):
    bmin = Vector((float("inf"), float("inf"), float("inf")))
    bmax = Vector((float("-inf"), float("-inf"), float("-inf")))
    for corner in obj.bound_box:
        wc = obj.matrix_world @ Vector(corner)
        bmin.x = min(bmin.x, wc.x)
        bmin.y = min(bmin.y, wc.y)
        bmin.z = min(bmin.z, wc.z)
        bmax.x = max(bmax.x, wc.x)
        bmax.y = max(bmax.y, wc.y)
        bmax.z = max(bmax.z, wc.z)
    return bmin, bmax


def aabb_gap(min_a, max_a, min_b, max_b):
    dx = max(0.0, min_a.x - max_b.x, min_b.x - max_a.x)
    dy = max(0.0, min_a.y - max_b.y, min_b.y - max_a.y)
    dz = max(0.0, min_a.z - max_b.z, min_b.z - max_a.z)
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def inspect_png_metrics(path, view_id):
    if not os.path.isfile(path):
        return {"viewId": view_id, "exists": False, "validPng": False}
    with open(path, "rb") as fh:
        header = fh.read(8)
    valid_sig = header == PNG_MAGIC
    if not valid_sig:
        return {"viewId": view_id, "exists": True, "validPng": False}

    img = bpy.data.images.load(path, check_existing=False)
    try:
        w, h = int(img.size[0]), int(img.size[1])
        px = list(img.pixels[:])
        # Sample on a stride for fast deterministic stats
        stride = max(1, (w * h) // 16384)
        lumas = []
        # Corner pixels estimate studio background tone
        bg_r, bg_g, bg_b = px[0], px[1], px[2]
        fg_count = 0
        total_samples = 0
        for idx in range(0, w * h, stride):
            base = idx * 4
            r, g, b = px[base], px[base + 1], px[base + 2]
            luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
            lumas.append(luma)
            diff = abs(r - bg_r) + abs(g - bg_g) + abs(b - bg_b)
            if diff > 0.09:
                fg_count += 1
            total_samples += 1
        mean_luma = sum(lumas) / max(1, len(lumas))
        var_luma = sum((v - mean_luma) ** 2 for v in lumas) / max(1, len(lumas))
        return {
            "viewId": view_id,
            "exists": True,
            "validPng": True,
            "width": w,
            "height": h,
            "sha256": sha256_file(path),
            "meanLuma": round(mean_luma, 5),
            "lumaStdDev": round(math.sqrt(var_luma), 5),
            "foregroundCoverage": round(fg_count / max(1, total_samples), 5),
        }
    finally:
        bpy.data.images.remove(img)


def main():
    argv = sys.argv
    if "--" not in argv:
        raise RuntimeError("Missing '-- <request.json> <report.json>'")
    user_args = argv[argv.index("--") + 1 :]
    request_path, report_path = user_args[0], user_args[1]

    try:
        with open(request_path, "r", encoding="utf-8") as fh:
            req = json.load(fh)
        blend_path = req["blendPath"]
        renders_dir = req["rendersDir"]
        prop_id = req["propId"]

        bpy.ops.wm.open_mainfile(filepath=blend_path, load_ui=False, use_scripts=False)
        bpy.context.view_layer.update()

        prop_col_name = f"Prop_{prop_id}"
        prop_col = bpy.data.collections.get(prop_col_name)
        if prop_col is None:
            raise RuntimeError(f"Expected collection '{prop_col_name}' not found on reopen")

        prop_objs = [o for o in prop_col.objects if o.type == "MESH"]
        bounds_list = [(o, *aabb_of_object(o)) for o in prop_objs]

        global_min = Vector((float("inf"), float("inf"), float("inf")))
        global_max = Vector((float("-inf"), float("-inf"), float("-inf")))
        for _, bmin, bmax in bounds_list:
            global_min.x = min(global_min.x, bmin.x)
            global_min.y = min(global_min.y, bmin.y)
            global_min.z = min(global_min.z, bmin.z)
            global_max.x = max(global_max.x, bmax.x)
            global_max.y = max(global_max.y, bmax.y)
            global_max.z = max(global_max.z, bmax.z)

        parts_report = []
        used_materials = {}
        for idx, (obj, bmin, bmax) in enumerate(bounds_list):
            mesh = obj.data
            mesh.calc_loop_triangles()
            tri_count = len(mesh.loop_triangles)
            has_uv = len(mesh.uv_layers) > 0 and len(mesh.loops) > 0

            nearest_gap = 0.0
            if len(bounds_list) > 1:
                nearest_gap = min(
                    aabb_gap(bmin, bmax, ob_min, ob_max)
                    for j, (_, ob_min, ob_max) in enumerate(bounds_list)
                    if j != idx
                )

            mat_names = []
            for m in mesh.materials:
                if m is not None:
                    mat_names.append(m.name)
                    used_materials[m.name] = m

            parts_report.append(
                {
                    "name": obj.name,
                    "partId": obj.get("maho_part_id"),
                    "roleType": obj.get("maho_role_type"),
                    "geometryType": obj.get("maho_geometry_type"),
                    "materialId": obj.get("maho_material_id"),
                    "vertexCount": len(mesh.vertices),
                    "triangleCount": tri_count,
                    "hasUvMap": has_uv,
                    "materials": mat_names,
                    "nearestPartGapMeters": round(nearest_gap, 5),
                    "worldBounds": {
                        "min": [round(bmin.x, 5), round(bmin.y, 5), round(bmin.z, 5)],
                        "max": [round(bmax.x, 5), round(bmax.y, 5), round(bmax.z, 5)],
                    },
                }
            )

        materials_report = []
        for mat_name in sorted(used_materials.keys()):
            mat = used_materials[mat_name]
            nt = mat.node_tree if mat.use_nodes else None
            node_types = [n.bl_idname for n in nt.nodes] if nt else []
            base_color = None
            raw_bc = mat.get("maho_base_color")
            if isinstance(raw_bc, str):
                try:
                    base_color = json.loads(raw_bc)
                except Exception:
                    base_color = None
            materials_report.append(
                {
                    "id": mat.name,
                    "surfaceType": mat.get("maho_surface_type"),
                    "weatheringType": mat.get("maho_weathering_type"),
                    "baseColor": base_color,
                    "nodeCount": len(node_types),
                    "hasAoNode": "ShaderNodeAmbientOcclusion" in node_types,
                    "hasEdgeWearNode": "ShaderNodeNewGeometry" in node_types,
                    "hasBumpNode": "ShaderNodeBump" in node_types,
                    "hasNoiseNode": "ShaderNodeTexNoise" in node_types,
                }
            )

        renders_report = []
        for view_id in ("hero", "front", "side", "back", "contact_sheet"):
            renders_report.append(inspect_png_metrics(os.path.join(renders_dir, f"{view_id}.png"), view_id))

        manifest_raw = bpy.context.scene.get("maho_prop_manifest")
        manifest = json.loads(manifest_raw) if isinstance(manifest_raw, str) else None

        report = {
            "statusType": "Ok",
            "timestampUtc": utc_now(),
            "blenderVersion": ".".join(str(v) for v in bpy.app.version),
            "blendSha256": sha256_file(blend_path),
            "manifest": manifest,
            "worldBounds": {
                "min": [round(global_min.x, 5), round(global_min.y, 5), round(global_min.z, 5)],
                "max": [round(global_max.x, 5), round(global_max.y, 5), round(global_max.z, 5)],
            }
            if bounds_list
            else None,
            "parts": parts_report,
            "materials": materials_report,
            "renders": renders_report,
        }
        write_json(report_path, report)
    except Exception as exc:
        write_json(
            report_path,
            {
                "statusType": "Error",
                "timestampUtc": utc_now(),
                "error": str(exc),
                "traceback": traceback.format_exc(),
            },
        )
        raise


if __name__ == "__main__":
    main()
