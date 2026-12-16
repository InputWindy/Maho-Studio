"""General-purpose procedural stylized 3D prop builder, weathered PBR shader compiler,
and multi-view studio turntable renderer for Blender 4.5+.

Executed strictly by an isolated Blender process:
    blender --background --factory-startup --disable-autoexec \
            --python-exit-code 3 --python build_stylized_prop.py -- <request.json> <summary.json>

Zero hardcoded sample assets: all geometry, hierarchy, materials, weathering layers,
and lighting come strictly from the validated PropRecipe document.
"""

import hashlib
import json
import math
import os
import random
import sys
import tempfile
from pathlib import Path
import time
import traceback
from datetime import datetime, timezone

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "blender" / "render" / "scripts"))
from run_experiment import disable_stamps, write_frame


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


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    return scene


def ensure_collection(name, parent=None):
    col = bpy.data.collections.new(name)
    if parent is None:
        bpy.context.scene.collection.children.link(col)
    else:
        parent.children.link(col)
    return col


def apply_box_uv(bm, scale=1.0):
    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x * scale, co.y * scale
            elif ax >= ay and ax >= az:
                u, v = co.y * scale, co.z * scale
            else:
                u, v = co.x * scale, co.z * scale
            loop[uv_layer].uv = (u, v)


def finalize_bmesh_to_object(bm, name, collection, part_spec, material):
    bm.normal_update()
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    apply_box_uv(bm, scale=1.25)

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    smooth = bool(part_spec.get("smoothShading", True))
    if smooth and len(mesh.polygons) > 0:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))

    obj = bpy.data.objects.new(name, mesh)
    collection.objects.link(obj)

    loc = part_spec.get("location", [0.0, 0.0, 0.0])
    rot = part_spec.get("rotationDeg", [0.0, 0.0, 0.0])
    scl = part_spec.get("scale", [1.0, 1.0, 1.0])
    obj.location = Vector((float(loc[0]), float(loc[1]), float(loc[2])))
    obj.rotation_euler = Euler(
        (math.radians(float(rot[0])), math.radians(float(rot[1])), math.radians(float(rot[2]))),
        "XYZ",
    )
    obj.scale = Vector((float(scl[0]), float(scl[1]), float(scl[2])))

    if material is not None:
        obj.data.materials.append(material)

    # Custom identity metadata for independent editability verification
    obj["maho_part_id"] = str(part_spec["id"])
    obj["maho_role_type"] = str(part_spec.get("roleType", "Secondary"))
    obj["maho_geometry_type"] = str(part_spec["geometryType"])
    obj["maho_material_id"] = str(part_spec["materialId"])

    return obj


def duplicate_mirrored(obj, collection, part_spec, axis_index, suffix):
    mesh_copy = obj.data.copy()
    mesh_copy.name = f"{obj.name}_{suffix}"
    dup = bpy.data.objects.new(f"{obj.name}_{suffix}", mesh_copy)
    collection.objects.link(dup)

    loc = list(obj.location)
    loc[axis_index] = -loc[axis_index]
    dup.location = Vector(loc)

    rot = list(obj.rotation_euler)
    if axis_index == 0:
        rot[1] = -rot[1]
        rot[2] = -rot[2]
    elif axis_index == 1:
        rot[0] = -rot[0]
        rot[2] = -rot[2]
    dup.rotation_euler = Euler(rot, "XYZ")
    dup.scale = obj.scale.copy()

    # Mirror mesh vertices along local axis if object is centered or angled
    bm = bmesh.new()
    bm.from_mesh(dup.data)
    scale_vec = [1.0, 1.0, 1.0]
    scale_vec[axis_index] = -1.0
    bmesh.ops.scale(bm, vec=Vector(scale_vec), verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    apply_box_uv(bm, scale=1.25)
    bm.to_mesh(dup.data)
    bm.free()

    dup["maho_part_id"] = f"{part_spec['id']}_{suffix}"
    dup["maho_role_type"] = str(part_spec.get("roleType", "Secondary"))
    dup["maho_geometry_type"] = str(part_spec["geometryType"])
    dup["maho_material_id"] = str(part_spec["materialId"])
    return dup


# ---------------------------------------------------------------------------
# Parametric Geometry Builders (10 Universal Primitives)
# ---------------------------------------------------------------------------


def build_lathe_bmesh(params):
    bm = bmesh.new()
    profile = params["profile"]
    segments = int(params.get("segments", 24))
    flute_count = int(params.get("fluteCount", 0))
    flute_depth = float(params.get("fluteDepth", 0.0))
    twist_rad = math.radians(float(params.get("twistDegrees", 0.0)))
    cap_top = bool(params.get("capTop", True))
    cap_bottom = bool(params.get("capBottom", True))
    bevel_width = float(params.get("bevelWidth", 0.0))

    z_vals = [float(pt[1]) for pt in profile]
    z_min, z_max = min(z_vals), max(z_vals)
    z_span = max(z_max - z_min, 1e-6)

    rings = []
    for r_raw, z_raw in profile:
        r_base = max(float(r_raw), 0.0008)
        z = float(z_raw)
        t = (z - z_min) / z_span
        ring = []
        for s in range(segments):
            angle = (2.0 * math.pi * s) / segments + twist_rad * t
            r = r_base
            if flute_count > 0 and flute_depth > 0.0:
                r = max(0.0008, r * (1.0 - flute_depth * (0.5 - 0.5 * math.cos(flute_count * angle))))
            ring.append(bm.verts.new((r * math.cos(angle), r * math.sin(angle), z)))
        rings.append(ring)

    bm.verts.ensure_lookup_table()
    for i in range(len(rings) - 1):
        r0 = rings[i]
        r1 = rings[i + 1]
        for s in range(segments):
            s_next = (s + 1) % segments
            try:
                bm.faces.new((r0[s], r0[s_next], r1[s_next], r1[s]))
            except ValueError:
                pass

    if cap_bottom and len(rings) > 0:
        center_b = bm.verts.new((0.0, 0.0, float(profile[0][1])))
        r0 = rings[0]
        for s in range(segments):
            s_next = (s + 1) % segments
            try:
                bm.faces.new((center_b, r0[s_next], r0[s]))
            except ValueError:
                pass

    if cap_top and len(rings) > 0:
        center_t = bm.verts.new((0.0, 0.0, float(profile[-1][1])))
        rt = rings[-1]
        for s in range(segments):
            s_next = (s + 1) % segments
            try:
                bm.faces.new((center_t, rt[s], rt[s_next]))
            except ValueError:
                pass

    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0003)
    if bevel_width > 0.0005:
        sharp_edges = [e for e in bm.edges if e.calc_face_angle(0.0) > math.radians(32.0)]
        if sharp_edges:
            bmesh.ops.bevel(
                bm,
                geom=sharp_edges,
                offset=bevel_width,
                segments=2,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
    return bm


def build_box_bevel_bmesh(params):
    bm = bmesh.new()
    w = float(params["width"])
    d = float(params["depth"])
    h = float(params["height"])
    bevel_w = float(params.get("bevelWidth", min(w, d, h) * 0.08))
    bevel_seg = int(params.get("bevelSegments", 2))
    taper_x = float(params.get("taperX", 1.0))
    taper_y = float(params.get("taperY", 1.0))
    panel_inset = float(params.get("panelInset", 0.0))
    panel_depth = float(params.get("panelDepth", 0.0))
    organic_noise = float(params.get("organicNoise", 0.0))

    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        is_top = v.co.z > 0.0
        tx = taper_x if is_top else 1.0
        ty = taper_y if is_top else 1.0
        v.co.x *= w * tx
        v.co.y *= d * ty
        v.co.z = (v.co.z + 0.5) * h

    if panel_inset > 0.002 and abs(panel_depth) > 0.001:
        side_faces = [f for f in bm.faces if abs(f.normal.z) < 0.5]
        if side_faces:
            res = bmesh.ops.inset_individual(
                bm,
                faces=side_faces,
                thickness=min(panel_inset, min(w, d, h) * 0.32),
                depth=panel_depth,
                use_even_offset=True,
            )
            _ = res

    if bevel_w > 0.0005:
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=min(bevel_w, min(w, d, h) * 0.35),
            segments=bevel_seg,
            profile=0.5,
            affect="EDGES",
            clamp_overlap=True,
        )

    if organic_noise > 0.0005:
        rng = random.Random(int((w * 1000 + d * 700 + h * 500) * 13))
        bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=1, use_grid_fill=True)
        for v in bm.verts:
            if v.co.z > 0.01:
                v.co.x += (rng.random() - 0.5) * 2.0 * organic_noise
                v.co.y += (rng.random() - 0.5) * 2.0 * organic_noise
                v.co.z += (rng.random() - 0.5) * 1.2 * organic_noise

    return bm


def build_cylinder_bevel_bmesh(params):
    bm = bmesh.new()
    top_r = float(params["topRadius"])
    bot_r = float(params["bottomRadius"])
    h = float(params["height"])
    sides = int(params.get("sides", 20))
    bevel_w = float(params.get("bevelWidth", min(top_r, bot_r, h) * 0.1))
    wall = float(params.get("wallThickness", 0.0))
    flute_count = int(params.get("fluteCount", 0))
    flute_depth = float(params.get("fluteDepth", 0.0))

    if wall > 0.001 and wall < min(top_r, bot_r) * 0.9:
        inner_bot = max(0.002, bot_r - wall)
        inner_top = max(0.002, top_r - wall)
        profile = [
            [inner_bot, 0.0],
            [bot_r, 0.0],
            [top_r, h],
            [inner_top, h],
            [inner_bot, 0.0],
        ]
        bm.free()
        return build_lathe_bmesh(
            {
                "profile": profile,
                "segments": sides,
                "fluteCount": flute_count,
                "fluteDepth": flute_depth,
                "capTop": False,
                "capBottom": False,
                "bevelWidth": bevel_w,
            }
        )

    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=sides,
        radius1=bot_r,
        radius2=top_r,
        depth=h,
    )
    for v in bm.verts:
        v.co.z += h * 0.5
        if flute_count > 0 and flute_depth > 0.0:
            ang = math.atan2(v.co.y, v.co.x)
            factor = 1.0 - flute_depth * (0.5 - 0.5 * math.cos(flute_count * ang))
            v.co.x *= factor
            v.co.y *= factor

    if bevel_w > 0.0005:
        cap_edges = [e for e in bm.edges if abs(e.verts[0].co.z - e.verts[1].co.z) < 1e-4]
        if cap_edges:
            bmesh.ops.bevel(
                bm,
                geom=cap_edges,
                offset=min(bevel_w, min(top_r, bot_r, h) * 0.35),
                segments=2,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
    return bm


def sample_arch_curve(half_span, wall_h, arch_h, style_type, segments):
    pts = [(-half_span, 0.0), (-half_span, wall_h)]
    if style_type == "FlatChamfer":
        cham = min(half_span * 0.35, arch_h)
        pts.append((-half_span + cham, wall_h + arch_h))
        pts.append((half_span - cham, wall_h + arch_h))
    elif style_type == "Pointed":
        half_seg = max(2, segments // 2)
        for i in range(1, half_seg + 1):
            t = i / half_seg
            x = -half_span * (1.0 - t)
            z = wall_h + arch_h * math.sin(t * math.pi * 0.5) ** 0.85
            pts.append((x, z))
        for i in range(1, half_seg):
            t = i / half_seg
            x = half_span * t
            z = wall_h + arch_h * math.cos(t * math.pi * 0.5) ** 0.85
            pts.append((x, z))
    elif style_type == "Tudor":
        for i in range(1, segments):
            t = i / segments
            ang = math.pi * (1.0 - t)
            x = half_span * math.cos(ang)
            z = wall_h + arch_h * (math.sin(ang) ** 0.65)
            pts.append((x, z))
    else:
        for i in range(1, segments):
            t = i / segments
            ang = math.pi * (1.0 - t)
            x = half_span * math.cos(ang)
            z = wall_h + arch_h * math.sin(ang)
            pts.append((x, z))
    pts.append((half_span, wall_h))
    pts.append((half_span, 0.0))
    return pts


def build_arch_extrude_bmesh(params):
    bm = bmesh.new()
    span = float(params["span"])
    depth = float(params["depth"])
    wall_h = float(params["wallHeight"])
    arch_h = float(params["archHeight"])
    style_type = str(params.get("archStyleType", "Round"))
    segments = int(params.get("segments", 14))
    hollow = float(params.get("hollowThickness", 0.0))
    bevel_w = float(params.get("bevelWidth", min(span, depth) * 0.05))

    half_s = span * 0.5
    half_d = depth * 0.5
    outer = sample_arch_curve(half_s, wall_h, arch_h, style_type, segments)

    if hollow > 0.002 and hollow < min(half_s * 0.8, wall_h + arch_h - 0.01):
        inner = sample_arch_curve(
            max(0.01, half_s - hollow),
            max(0.0, wall_h),
            max(0.01, arch_h - hollow),
            style_type,
            segments,
        )
        # Build front & back rings between outer and inner
        n = min(len(outer), len(inner))
        front_o = [bm.verts.new((outer[i][0], -half_d, outer[i][1])) for i in range(n)]
        front_i = [bm.verts.new((inner[i][0], -half_d, inner[i][1])) for i in range(n)]
        back_o = [bm.verts.new((outer[i][0], half_d, outer[i][1])) for i in range(n)]
        back_i = [bm.verts.new((inner[i][0], half_d, inner[i][1])) for i in range(n)]

        for i in range(n - 1):
            try:
                bm.faces.new((front_o[i], front_o[i + 1], front_i[i + 1], front_i[i]))
                bm.faces.new((back_i[i], back_i[i + 1], back_o[i + 1], back_o[i]))
                bm.faces.new((front_o[i], back_o[i], back_o[i + 1], front_o[i + 1]))
                bm.faces.new((front_i[i + 1], back_i[i + 1], back_i[i], front_i[i]))
            except ValueError:
                pass
        # Cap bottom feet
        try:
            bm.faces.new((front_o[0], front_i[0], back_i[0], back_o[0]))
            bm.faces.new((front_i[-1], front_o[-1], back_o[-1], back_i[-1]))
        except ValueError:
            pass
    else:
        front = [bm.verts.new((x, -half_d, z)) for x, z in outer]
        back = [bm.verts.new((x, half_d, z)) for x, z in outer]
        try:
            bm.faces.new(front)
            bm.faces.new(list(reversed(back)))
        except ValueError:
            pass
        n = len(outer)
        for i in range(n):
            j = (i + 1) % n
            try:
                bm.faces.new((front[i], back[i], back[j], front[j]))
            except ValueError:
                pass

    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0003)
    if bevel_w > 0.0005:
        sharp = [e for e in bm.edges if e.calc_face_angle(0.0) > math.radians(35.0)]
        if sharp:
            bmesh.ops.bevel(
                bm,
                geom=sharp,
                offset=min(bevel_w, min(span, depth) * 0.25),
                segments=2,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
    return bm


def catmull_rom_resample(points, subdivisions=4, closed=False):
    pts = [Vector((float(p[0]), float(p[1]), float(p[2]))) for p in points]
    if len(pts) <= 2:
        return pts
    out = []
    n = len(pts)
    seg_count = n if closed else n - 1
    for i in range(seg_count):
        if closed:
            p0 = pts[(i - 1) % n]
            p1 = pts[i % n]
            p2 = pts[(i + 1) % n]
            p3 = pts[(i + 2) % n]
        else:
            p0 = pts[max(0, i - 1)]
            p1 = pts[i]
            p2 = pts[min(n - 1, i + 1)]
            p3 = pts[min(n - 1, i + 2)]
        for k in range(subdivisions):
            t = k / subdivisions
            t2 = t * t
            t3 = t2 * t
            pos = 0.5 * (
                (2.0 * p1)
                + (-p0 + p2) * t
                + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
                + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
            )
            out.append(pos)
    if not closed:
        out.append(pts[-1])
    return out


def build_sweep_tube_bmesh(params):
    bm = bmesh.new()
    raw_pts = params["points"]
    r0 = float(params["radius"])
    r1 = float(params.get("endRadius", r0))
    sides = int(params.get("sides", 10))
    closed = bool(params.get("closed", False))

    pts = catmull_rom_resample(raw_pts, subdivisions=4 if len(raw_pts) >= 3 else 1, closed=closed)
    n = len(pts)
    if n < 2:
        return bm

    # Parallel transport frame along polyline
    rings = []
    prev_tangent = None
    normal = None
    for i in range(n):
        if closed:
            tangent = (pts[(i + 1) % n] - pts[(i - 1) % n]).normalized()
        elif i == 0:
            tangent = (pts[1] - pts[0]).normalized()
        elif i == n - 1:
            tangent = (pts[-1] - pts[-2]).normalized()
        else:
            tangent = (pts[i + 1] - pts[i - 1]).normalized()
        if tangent.length < 1e-6:
            tangent = Vector((0.0, 0.0, 1.0))

        if normal is None:
            ref = Vector((0.0, 0.0, 1.0)) if abs(tangent.z) < 0.9 else Vector((1.0, 0.0, 0.0))
            normal = tangent.cross(ref).normalized()
        else:
            rot_q = prev_tangent.rotation_difference(tangent)
            normal = (rot_q @ normal).normalized()
            normal = (normal - tangent * normal.dot(tangent)).normalized()
        binormal = tangent.cross(normal).normalized()
        prev_tangent = tangent

        t = i / max(1, n - 1)
        r = r0 * (1.0 - t) + r1 * t
        ring = []
        for s in range(sides):
            ang = (2.0 * math.pi * s) / sides
            offset = (normal * math.cos(ang) + binormal * math.sin(ang)) * r
            ring.append(bm.verts.new(pts[i] + offset))
        rings.append(ring)

    ring_count = n if closed else n - 1
    for i in range(ring_count):
        a = rings[i]
        b = rings[(i + 1) % n]
        for s in range(sides):
            sn = (s + 1) % sides
            try:
                bm.faces.new((a[s], a[sn], b[sn], b[s]))
            except ValueError:
                pass

    if not closed:
        try:
            bm.faces.new(list(reversed(rings[0])))
            bm.faces.new(rings[-1])
        except ValueError:
            pass
    return bm


def build_torus_band_bmesh(params):
    bm = bmesh.new()
    major_r = float(params["majorRadius"])
    minor_r = float(params["minorRadius"])
    major_seg = int(params.get("majorSegments", 32))
    minor_seg = int(params.get("minorSegments", 10))
    aspect_z = float(params.get("aspectZ", 1.0))
    rivet_count = int(params.get("rivetCount", 0))
    rivet_r = float(params.get("rivetRadius", minor_r * 0.75))

    rings = []
    for i in range(major_seg):
        theta = (2.0 * math.pi * i) / major_seg
        ct, st = math.cos(theta), math.sin(theta)
        ring = []
        for j in range(minor_seg):
            phi = (2.0 * math.pi * j) / minor_seg
            cp, sp = math.cos(phi), math.sin(phi)
            r = major_r + minor_r * cp
            x = r * ct
            y = r * st
            z = minor_r * sp * aspect_z
            ring.append(bm.verts.new((x, y, z)))
        rings.append(ring)

    for i in range(major_seg):
        a = rings[i]
        b = rings[(i + 1) % major_seg]
        for j in range(minor_seg):
            jn = (j + 1) % minor_seg
            try:
                bm.faces.new((a[j], b[j], b[jn], a[jn]))
            except ValueError:
                pass

    if rivet_count > 0:
        for k in range(rivet_count):
            theta = (2.0 * math.pi * k) / rivet_count
            cx = (major_r + minor_r * 0.95) * math.cos(theta)
            cy = (major_r + minor_r * 0.95) * math.sin(theta)
            mat = Matrix.Translation((cx, cy, 0.0))
            bmesh.ops.create_icosphere(bm, subdivisions=1, radius=rivet_r, matrix=mat)
    return bm


def build_single_crystal(bm, radius, height, sides, tip_ratio, asymmetry, rng, matrix):
    body_h = height * (1.0 - tip_ratio)
    base_ring = []
    shoulder_ring = []
    for s in range(sides):
        ang = (2.0 * math.pi * s) / sides + (rng.random() - 0.5) * asymmetry * 0.4
        r_b = radius * (0.82 + (rng.random() - 0.5) * asymmetry)
        r_s = radius * (1.02 + (rng.random() - 0.5) * asymmetry)
        z_s = body_h * (1.0 + (rng.random() - 0.5) * asymmetry * 0.3)
        base_ring.append(bm.verts.new(matrix @ Vector((r_b * math.cos(ang), r_b * math.sin(ang), 0.0))))
        shoulder_ring.append(bm.verts.new(matrix @ Vector((r_s * math.cos(ang), r_s * math.sin(ang), z_s))))

    tip = bm.verts.new(
        matrix
        @ Vector(
            (
                (rng.random() - 0.5) * radius * asymmetry * 0.5,
                (rng.random() - 0.5) * radius * asymmetry * 0.5,
                height,
            )
        )
    )
    bottom_center = bm.verts.new(matrix @ Vector((0.0, 0.0, 0.0)))

    for s in range(sides):
        sn = (s + 1) % sides
        try:
            bm.faces.new((base_ring[s], base_ring[sn], shoulder_ring[sn], shoulder_ring[s]))
            bm.faces.new((shoulder_ring[s], shoulder_ring[sn], tip))
            bm.faces.new((bottom_center, base_ring[sn], base_ring[s]))
        except ValueError:
            pass


def build_faceted_crystal_bmesh(params):
    bm = bmesh.new()
    radius = float(params["radius"])
    height = float(params["height"])
    sides = int(params.get("sides", 6))
    tip_ratio = float(params.get("tipRatio", 0.3))
    asymmetry = float(params.get("asymmetry", 0.14))
    cluster_count = int(params.get("clusterCount", 1))
    seed = int(params.get("seed", 42))
    rng = random.Random(seed)

    build_single_crystal(bm, radius, height, sides, tip_ratio, asymmetry, rng, Matrix.Identity(4))

    for idx in range(1, cluster_count):
        ang = (2.0 * math.pi * (idx - 1)) / max(1, cluster_count - 1) + rng.uniform(-0.25, 0.25)
        tilt = rng.uniform(0.22, 0.48)
        scale_f = rng.uniform(0.45, 0.72)
        off = Vector((math.cos(ang) * radius * 0.75, math.sin(ang) * radius * 0.75, 0.0))
        rot = Euler((math.sin(ang) * tilt, -math.cos(ang) * tilt, ang), "XYZ").to_matrix().to_4x4()
        mat = Matrix.Translation(off) @ rot
        build_single_crystal(
            bm,
            radius * scale_f,
            height * scale_f,
            sides,
            tip_ratio,
            asymmetry,
            rng,
            mat,
        )

    bmesh.ops.bevel(
        bm,
        geom=list(bm.edges),
        offset=min(radius, height) * 0.035,
        segments=1,
        profile=0.5,
        affect="EDGES",
        clamp_overlap=True,
    )
    return bm


def build_plank_array_bmesh(params):
    bm = bmesh.new()
    count = int(params["count"])
    pw = float(params["plankWidth"])
    ph = float(params["plankHeight"])
    pd = float(params["plankDepth"])
    gap = float(params.get("gap", 0.004))
    layout = str(params.get("layoutType", "Linear"))
    radius = float(params.get("radius", 0.25))
    bevel_w = float(params.get("bevelWidth", min(pw, ph, pd) * 0.12))
    jitter = float(params.get("jitter", 0.005))
    seed = int(params.get("seed", 17))
    rng = random.Random(seed)

    for i in range(count):
        sub = bmesh.new()
        bmesh.ops.create_cube(sub, size=1.0)
        for v in sub.verts:
            v.co.x *= pw
            v.co.y *= pd
            v.co.z = (v.co.z + 0.5) * ph
        if bevel_w > 0.0004:
            bmesh.ops.bevel(
                sub,
                geom=list(sub.edges),
                offset=min(bevel_w, min(pw, ph, pd) * 0.35),
                segments=1,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )

        jx = (rng.random() - 0.5) * jitter
        jy = (rng.random() - 0.5) * jitter
        jz = (rng.random() - 0.5) * jitter

        if layout == "Radial":
            ang = (2.0 * math.pi * i) / count
            mat = Matrix.Translation((math.cos(ang) * radius + jx, math.sin(ang) * radius + jy, jz)) @ Euler(
                (0.0, 0.0, ang + math.pi * 0.5), "XYZ"
            ).to_matrix().to_4x4()
        elif layout == "RoofShingle":
            step = ph * 0.72 + gap
            mat = Matrix.Translation((jx, -i * pd * 0.45 + jy, i * step + jz)) @ Euler(
                (math.radians(-10.0), 0.0, 0.0), "XYZ"
            ).to_matrix().to_4x4()
        else:
            total_span = count * pw + (count - 1) * gap
            x = -total_span * 0.5 + pw * 0.5 + i * (pw + gap)
            mat = Matrix.Translation((x + jx, jy, jz))

        for v in sub.verts:
            v.co = mat @ v.co

        # Copy into main bmesh
        vert_map = {}
        for v in sub.verts:
            vert_map[v.index] = bm.verts.new(v.co)
        for f in sub.faces:
            try:
                bm.faces.new([vert_map[v.index] for v in f.verts])
            except ValueError:
                pass
        sub.free()

    return bm


def build_fastener_array_bmesh(params):
    bm = bmesh.new()
    pattern = str(params["patternType"])
    count = int(params["count"])
    size = float(params["size"])
    head_type = str(params.get("headType", "Dome"))
    radius = float(params.get("radius", 0.2))
    span_x = float(params.get("spanX", 0.4))
    span_y = float(params.get("spanY", 0.2))

    positions = []
    if pattern == "Circle":
        for i in range(count):
            ang = (2.0 * math.pi * i) / count
            positions.append(Vector((radius * math.cos(ang), radius * math.sin(ang), 0.0)))
    elif pattern == "Line":
        for i in range(count):
            t = i / max(1, count - 1) - 0.5
            positions.append(Vector((t * span_x, 0.0, 0.0)))
    else:
        # RectPerimeter
        perim_pts = []
        per_side = max(1, count // 4)
        hx, hy = span_x * 0.5, span_y * 0.5
        for i in range(per_side):
            t = i / per_side
            perim_pts.append(Vector((-hx + t * span_x, -hy, 0.0)))
        for i in range(per_side):
            t = i / per_side
            perim_pts.append(Vector((hx, -hy + t * span_y, 0.0)))
        for i in range(per_side):
            t = i / per_side
            perim_pts.append(Vector((hx - t * span_x, hy, 0.0)))
        for i in range(per_side):
            t = i / per_side
            perim_pts.append(Vector((-hx, hy - t * span_y, 0.0)))
        positions = perim_pts[:count] if len(perim_pts) >= count else perim_pts

    for pos in positions:
        mat = Matrix.Translation(pos)
        if head_type == "Hex":
            bmesh.ops.create_cone(
                bm,
                cap_ends=True,
                cap_tris=False,
                segments=6,
                radius1=size,
                radius2=size * 0.85,
                depth=size * 0.7,
                matrix=mat,
            )
        elif head_type == "Pyramid":
            bmesh.ops.create_cone(
                bm,
                cap_ends=True,
                cap_tris=False,
                segments=4,
                radius1=size,
                radius2=size * 0.12,
                depth=size * 0.9,
                matrix=mat,
            )
        else:
            bmesh.ops.create_icosphere(bm, subdivisions=1, radius=size, matrix=mat)
    return bm


def build_scroll_bracket_bmesh(params):
    width = float(params["width"])
    height = float(params["height"])
    thickness = float(params["thickness"])
    curl = float(params.get("curlFactor", 0.55))
    segments = int(params.get("segments", 14))

    pts = []
    for i in range(segments):
        t = i / max(1, segments - 1)
        x = width * t + math.sin(t * math.pi * 2.0) * width * 0.18 * curl
        z = height * (1.0 - t) + math.cos(t * math.pi * 2.0) * height * 0.14 * curl
        pts.append([x, 0.0, z])
    return build_sweep_tube_bmesh(
        {
            "points": pts,
            "radius": thickness,
            "endRadius": thickness * 0.55,
            "sides": 6,
            "closed": False,
        }
    )


GEOMETRY_BUILDERS = {
    "Lathe": build_lathe_bmesh,
    "BoxBevel": build_box_bevel_bmesh,
    "CylinderBevel": build_cylinder_bevel_bmesh,
    "ArchExtrude": build_arch_extrude_bmesh,
    "SweepTube": build_sweep_tube_bmesh,
    "TorusBand": build_torus_band_bmesh,
    "FacetedCrystal": build_faceted_crystal_bmesh,
    "PlankArray": build_plank_array_bmesh,
    "FastenerArray": build_fastener_array_bmesh,
    "ScrollBracket": build_scroll_bracket_bmesh,
}


# ---------------------------------------------------------------------------
# Stylized PBR + Weathering Shader Compiler
# ---------------------------------------------------------------------------


def rgba(rgb):
    return (float(rgb[0]), float(rgb[1]), float(rgb[2]), 1.0)


def build_stylized_material(mat_spec):
    mat = bpy.data.materials.new(name=str(mat_spec["id"]))
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    nodes = nt.nodes
    links = nt.links

    out_node = nodes.new("ShaderNodeOutputMaterial")
    out_node.location = (1100, 0)

    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (780, 0)
    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])

    tex_coord = nodes.new("ShaderNodeTexCoord")
    tex_coord.location = (-1000, 0)

    mapping = nodes.new("ShaderNodeMapping")
    mapping.location = (-780, 0)
    surface_type = str(mat_spec["surfaceType"])
    if surface_type == "PaintedWood":
        mapping.inputs["Scale"].default_value = (1.5, 1.5, 8.0)
    elif surface_type == "CarvedStone":
        mapping.inputs["Scale"].default_value = (2.2, 2.2, 2.8)
    elif surface_type in ("ForgedMetal", "AgedBronze"):
        mapping.inputs["Scale"].default_value = (4.0, 4.0, 4.0)
    elif surface_type == "GlazedCeramic":
        mapping.inputs["Scale"].default_value = (1.0, 1.0, 6.0)
    elif surface_type == "WovenFabric":
        mapping.inputs["Scale"].default_value = (14.0, 14.0, 14.0)
    else:
        mapping.inputs["Scale"].default_value = (2.5, 2.5, 2.5)
    links.new(tex_coord.outputs["Object"], mapping.inputs["Vector"])

    # 1. Surface Relief Pattern (Noise + Voronoi blend)
    noise = nodes.new("ShaderNodeTexNoise")
    noise.name = "MahoSurfaceNoise"
    noise.location = (-520, 220)
    noise.inputs["Scale"].default_value = float(mat_spec.get("reliefScale", 14.0))
    noise.inputs["Detail"].default_value = 6.0
    noise.inputs["Roughness"].default_value = 0.62
    links.new(mapping.outputs["Vector"], noise.inputs["Vector"])

    voronoi = nodes.new("ShaderNodeTexVoronoi")
    voronoi.name = "MahoSurfaceVoronoi"
    voronoi.location = (-520, -40)
    voronoi.feature = "DISTANCE_TO_EDGE" if surface_type == "CarvedStone" else "F1"
    voronoi.inputs["Scale"].default_value = float(mat_spec.get("reliefScale", 14.0)) * 0.65
    links.new(mapping.outputs["Vector"], voronoi.inputs["Vector"])

    relief_mix = nodes.new("ShaderNodeMix")
    relief_mix.data_type = "FLOAT"
    relief_mix.location = (-280, 120)
    relief_mix.inputs["Factor"].default_value = 0.45 if surface_type in ("CarvedStone", "ForgedMetal", "TannedLeather") else 0.2
    links.new(noise.outputs["Fac"], relief_mix.inputs["A"])
    links.new(voronoi.outputs["Distance"], relief_mix.inputs["B"])

    # 2. Stylized Primary/Secondary Albedo + Vertical Gradient
    color_var = nodes.new("ShaderNodeMix")
    color_var.data_type = "RGBA"
    color_var.location = (-40, 320)
    color_var.inputs["A"].default_value = rgba(mat_spec["secondaryColor"])
    color_var.inputs["B"].default_value = rgba(mat_spec["baseColor"])
    links.new(relief_mix.outputs["Result"], color_var.inputs["Factor"])

    sep_gen = nodes.new("ShaderNodeSeparateXYZ")
    sep_gen.location = (-520, 480)
    links.new(tex_coord.outputs["Generated"], sep_gen.inputs["Vector"])

    grad_ramp = nodes.new("ShaderNodeValToRGB")
    grad_ramp.name = "MahoVerticalGradient"
    grad_ramp.location = (-260, 480)
    grad_ramp.color_ramp.elements[0].position = 0.05
    grad_ramp.color_ramp.elements[0].color = (0.62, 0.60, 0.66, 1.0)
    grad_ramp.color_ramp.elements[1].position = 0.92
    grad_ramp.color_ramp.elements[1].color = (1.12, 1.10, 1.06, 1.0)
    links.new(sep_gen.outputs["Z"], grad_ramp.inputs["Fac"])

    grad_mix = nodes.new("ShaderNodeMix")
    grad_mix.data_type = "RGBA"
    grad_mix.blend_type = "MULTIPLY"
    grad_mix.location = (160, 360)
    grad_mix.inputs["Factor"].default_value = float(mat_spec.get("verticalGradientStrength", 0.35))
    links.new(color_var.outputs["Result"], grad_mix.inputs["A"])
    links.new(grad_ramp.outputs["Color"], grad_mix.inputs["B"])

    # 3. Cavity AO Darkening (real Ambient Occlusion node)
    ao_node = nodes.new("ShaderNodeAmbientOcclusion")
    ao_node.name = "MahoCavityAO"
    ao_node.samples = 16
    ao_node.inputs["Distance"].default_value = 0.28
    ao_node.location = (-40, 80)

    ao_ramp = nodes.new("ShaderNodeValToRGB")
    ao_ramp.location = (160, 80)
    ao_ramp.color_ramp.elements[0].position = 0.15
    ao_ramp.color_ramp.elements[0].color = (1.0, 1.0, 1.0, 1.0)
    ao_ramp.color_ramp.elements[1].position = 0.85
    ao_ramp.color_ramp.elements[1].color = (0.0, 0.0, 0.0, 1.0)
    links.new(ao_node.outputs["AO"], ao_ramp.inputs["Fac"])

    ao_strength_math = nodes.new("ShaderNodeMath")
    ao_strength_math.operation = "MULTIPLY"
    ao_strength_math.location = (340, 80)
    ao_strength_math.inputs[1].default_value = float(mat_spec.get("aoStrength", 0.55))
    links.new(ao_ramp.outputs["Color"], ao_strength_math.inputs[0])

    ao_mix = nodes.new("ShaderNodeMix")
    ao_mix.data_type = "RGBA"
    ao_mix.location = (380, 300)
    ao_mix.inputs["B"].default_value = rgba(mat_spec["aoColor"])
    links.new(ao_strength_math.outputs["Value"], ao_mix.inputs["Factor"])
    links.new(grad_mix.outputs["Result"], ao_mix.inputs["A"])

    # 4. Curvature Edge Wear Highlight (Geometry Pointiness + Noise Breakup)
    geom_node = nodes.new("ShaderNodeNewGeometry")
    geom_node.name = "MahoEdgeWearGeom"
    geom_node.location = (-520, -320)

    edge_ramp = nodes.new("ShaderNodeValToRGB")
    edge_ramp.name = "MahoEdgeWearRamp"
    edge_ramp.location = (-240, -300)
    edge_ramp.color_ramp.elements[0].position = 0.51
    edge_ramp.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
    edge_ramp.color_ramp.elements[1].position = 0.63
    edge_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
    links.new(geom_node.outputs["Pointiness"], edge_ramp.inputs["Fac"])

    edge_breakup = nodes.new("ShaderNodeMath")
    edge_breakup.operation = "MULTIPLY"
    edge_breakup.location = (40, -260)
    links.new(edge_ramp.outputs["Color"], edge_breakup.inputs[0])
    links.new(noise.outputs["Fac"], edge_breakup.inputs[1])

    edge_scale = nodes.new("ShaderNodeMath")
    edge_scale.operation = "MULTIPLY"
    edge_scale.location = (220, -260)
    edge_scale.inputs[1].default_value = float(mat_spec.get("edgeWearStrength", 0.42))
    links.new(edge_breakup.outputs["Value"], edge_scale.inputs[0])

    edge_mix = nodes.new("ShaderNodeMix")
    edge_mix.data_type = "RGBA"
    edge_mix.location = (540, 260)
    edge_mix.inputs["B"].default_value = rgba(mat_spec["edgeWearColor"])
    links.new(edge_scale.outputs["Value"], edge_mix.inputs["Factor"])
    links.new(ao_mix.outputs["Result"], edge_mix.inputs["A"])

    # 5. Directional Weathering (Moss / Dust / Rust / Soot / Patina)
    sep_nrm = nodes.new("ShaderNodeSeparateXYZ")
    sep_nrm.location = (-240, -520)
    links.new(geom_node.outputs["Normal"], sep_nrm.inputs["Vector"])

    weather_type = str(mat_spec.get("weatheringType", "None"))
    weather_strength = float(mat_spec.get("weatheringStrength", 0.0))

    weather_mask_ramp = nodes.new("ShaderNodeValToRGB")
    weather_mask_ramp.name = "MahoWeatheringMask"
    weather_mask_ramp.location = (0, -520)
    if weather_type in ("Moss", "Dust"):
        weather_mask_ramp.color_ramp.elements[0].position = 0.45
        weather_mask_ramp.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
        weather_mask_ramp.color_ramp.elements[1].position = 0.85
        weather_mask_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
        links.new(sep_nrm.outputs["Z"], weather_mask_ramp.inputs["Fac"])
    else:
        # Rust, Soot, Patina collect in cavities & lower bands
        weather_mask_ramp.color_ramp.elements[0].position = 0.15
        weather_mask_ramp.color_ramp.elements[0].color = (1.0, 1.0, 1.0, 1.0)
        weather_mask_ramp.color_ramp.elements[1].position = 0.72
        weather_mask_ramp.color_ramp.elements[1].color = (0.0, 0.0, 0.0, 1.0)
        links.new(ao_node.outputs["AO"], weather_mask_ramp.inputs["Fac"])

    weather_noise = nodes.new("ShaderNodeMath")
    weather_noise.operation = "MULTIPLY"
    weather_noise.location = (240, -500)
    links.new(weather_mask_ramp.outputs["Color"], weather_noise.inputs[0])
    links.new(noise.outputs["Fac"], weather_noise.inputs[1])

    weather_gain = nodes.new("ShaderNodeMath")
    weather_gain.operation = "MULTIPLY"
    weather_gain.location = (420, -500)
    weather_gain.inputs[1].default_value = weather_strength if weather_type != "None" else 0.0
    links.new(weather_noise.outputs["Value"], weather_gain.inputs[0])

    final_color = nodes.new("ShaderNodeMix")
    final_color.data_type = "RGBA"
    final_color.location = (620, 160)
    final_color.inputs["B"].default_value = rgba(mat_spec["weatheringColor"])
    links.new(weather_gain.outputs["Value"], final_color.inputs["Factor"])
    links.new(edge_mix.outputs["Result"], final_color.inputs["A"])
    links.new(final_color.outputs["Result"], bsdf.inputs["Base Color"])

    # 6. Roughness Variation
    rough_base = float(mat_spec.get("roughness", 0.55))
    rough_var = float(mat_spec.get("roughnessVariation", 0.18))
    rough_map = nodes.new("ShaderNodeMapRange")
    rough_map.location = (460, -80)
    rough_map.inputs["From Min"].default_value = 0.0
    rough_map.inputs["From Max"].default_value = 1.0
    rough_map.inputs["To Min"].default_value = max(0.04, rough_base - rough_var * 0.5)
    rough_map.inputs["To Max"].default_value = min(0.98, rough_base + rough_var * 0.5)
    links.new(relief_mix.outputs["Result"], rough_map.inputs["Value"])
    links.new(rough_map.outputs["Result"], bsdf.inputs["Roughness"])

    # 7. Bump Relief
    bump = nodes.new("ShaderNodeBump")
    bump.name = "MahoReliefBump"
    bump.location = (520, -280)
    bump.inputs["Strength"].default_value = float(mat_spec.get("reliefStrength", 0.22))
    bump.inputs["Distance"].default_value = 0.015
    links.new(relief_mix.outputs["Result"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    # 8. Metallic, Coat, Transmission, Emission
    bsdf.inputs["Metallic"].default_value = float(mat_spec.get("metallic", 0.0))
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = float(mat_spec.get("coatWeight", 0.0))
        bsdf.inputs["Coat Roughness"].default_value = 0.12
    if "Transmission Weight" in bsdf.inputs:
        bsdf.inputs["Transmission Weight"].default_value = float(mat_spec.get("transmission", 0.0))
    if "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = rgba(mat_spec["emissionColor"])
    if "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = float(mat_spec.get("emissionStrength", 0.0))

    # Persist metadata on material for independent audit
    mat["maho_surface_type"] = surface_type
    mat["maho_weathering_type"] = weather_type
    mat["maho_base_color"] = json.dumps(mat_spec["baseColor"])
    return mat


# ---------------------------------------------------------------------------
# Studio Lighting, Cyclorama & Multi-View Turntable Rendering
# ---------------------------------------------------------------------------


def compute_objects_world_bounds(objects):
    bmin = Vector((float("inf"), float("inf"), float("inf")))
    bmax = Vector((float("-inf"), float("-inf"), float("-inf")))
    for obj in objects:
        if obj.type != "MESH":
            continue
        for corner in obj.bound_box:
            wc = obj.matrix_world @ Vector(corner)
            bmin.x = min(bmin.x, wc.x)
            bmin.y = min(bmin.y, wc.y)
            bmin.z = min(bmin.z, wc.z)
            bmax.x = max(bmax.x, wc.x)
            bmax.y = max(bmax.y, wc.y)
            bmax.z = max(bmax.z, wc.z)
    if not math.isfinite(bmin.x):
        return Vector((0.0, 0.0, 0.0)), Vector((1.0, 1.0, 1.0))
    return bmin, bmax


def configure_render_engine(scene, render_settings):
    engine = str(render_settings.get("engineType", "CYCLES"))
    scene.render.engine = engine
    res = int(render_settings.get("resolution", 768))
    scene.render.resolution_x = res
    scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    # Commercial filmic color management
    try:
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        scene.view_settings.view_transform = "Filmic"
    scene.view_settings.exposure = 0.15

    if engine == "CYCLES":
        scene.cycles.samples = int(render_settings.get("samples", 48))
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.use_denoising = True
        scene.cycles.max_bounces = 8
        scene.cycles.diffuse_bounces = 4
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 6

        # Prefer CUDA first (zero OptiX first-launch shader cache warmup), then OPTIX, then CPU
        device_used = "CPU"
        try:
            prefs = bpy.context.preferences.addons["cycles"].preferences
            for backend in ("CUDA", "OPTIX"):
                try:
                    prefs.compute_device_type = backend
                    prefs.get_devices()
                    gpu_devs = [d for d in prefs.devices if d.type == backend]
                    if gpu_devs:
                        for d in prefs.devices:
                            d.use = d.type == backend
                        scene.cycles.device = "GPU"
                        device_used = backend
                        break
                except Exception:
                    continue
            if device_used == "CPU":
                scene.cycles.device = "CPU"
        except Exception:
            scene.cycles.device = "CPU"
        return device_used
    elif engine == "BLENDER_EEVEE_NEXT":
        scene.eevee.taa_render_samples = int(render_settings.get("samples", 32))
        if hasattr(scene.eevee, "use_gtao"):
            scene.eevee.use_gtao = True
        if hasattr(scene.eevee, "use_raytracing"):
            scene.eevee.use_raytracing = True
    return engine


def setup_studio_environment(scene, studio_col, bmin, bmax, render_settings):
    center = (bmin + bmax) * 0.5
    extent = bmax - bmin
    radius = max(extent.length * 0.5, 0.25)

    # World background
    world = bpy.data.worlds.new("MahoStudioWorld")
    scene.world = world
    world.use_nodes = True
    w_nodes = world.node_tree.nodes
    w_links = world.node_tree.links
    w_nodes.clear()
    w_out = w_nodes.new("ShaderNodeOutputWorld")
    w_bg = w_nodes.new("ShaderNodeBackground")
    bg_tone = render_settings.get("backgroundTone", [0.09, 0.10, 0.13])
    w_bg.inputs["Color"].default_value = (float(bg_tone[0]), float(bg_tone[1]), float(bg_tone[2]), 1.0)
    w_bg.inputs["Strength"].default_value = 0.55
    w_links.new(w_bg.outputs["Background"], w_out.inputs["Surface"])

    # Ground turntable pedestal disc (subtle matte dark slate to catch contact AO & shadow)
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=48,
        radius1=radius * 2.6,
        radius2=radius * 2.55,
        depth=radius * 0.06,
    )
    for v in bm.verts:
        v.co.z -= radius * 0.03
    floor_mesh = bpy.data.meshes.new("StudioTurntableFloor")
    bm.to_mesh(floor_mesh)
    bm.free()
    floor_obj = bpy.data.objects.new("StudioTurntableFloor", floor_mesh)
    studio_col.objects.link(floor_obj)
    floor_obj.location = Vector((center.x, center.y, min(0.0, bmin.z)))

    floor_mat = bpy.data.materials.new("StudioFloorMat")
    floor_mat.use_nodes = True
    f_bsdf = floor_mat.node_tree.nodes.get("Principled BSDF")
    if f_bsdf:
        f_bsdf.inputs["Base Color"].default_value = (0.11, 0.12, 0.145, 1.0)
        f_bsdf.inputs["Roughness"].default_value = 0.72
    floor_obj.data.materials.append(floor_mat)

    def add_area_light(name, az_deg, el_deg, dist_mult, energy, color, size_mult):
        ld = bpy.data.lights.new(name=name, type="AREA")
        ld.energy = energy * (radius * radius) * 18.0
        ld.color = color
        ld.size = radius * size_mult
        lo = bpy.data.objects.new(name=name, object_data=ld)
        studio_col.objects.link(lo)
        az = math.radians(az_deg)
        el = math.radians(el_deg)
        dist = radius * dist_mult
        pos = center + Vector(
            (
                dist * math.cos(el) * math.sin(az),
                -dist * math.cos(el) * math.cos(az),
                dist * math.sin(el),
            )
        )
        lo.location = pos
        direction = (center - pos).normalized()
        lo.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return lo

    key_az = float(render_settings.get("keyLightAzimuthDeg", 38.0))
    key_el = float(render_settings.get("keyLightElevationDeg", 46.0))
    key_energy = float(render_settings.get("keyLightEnergy", 4.2))

    # Warm Key, Cool Fill, Crisp Rim
    add_area_light("StudioKeyLight", key_az, key_el, 3.8, key_energy, (1.0, 0.94, 0.86), 1.4)
    add_area_light("StudioFillLight", key_az - 115.0, 26.0, 4.2, key_energy * 0.42, (0.72, 0.84, 1.0), 2.2)
    add_area_light("StudioRimLight", key_az + 148.0, 34.0, 3.5, key_energy * 0.85, (0.92, 0.96, 1.0), 1.0)

    # Camera
    cam_data = bpy.data.cameras.new("StudioCamera")
    cam_data.lens = 52.0
    cam_obj = bpy.data.objects.new("StudioCamera", cam_data)
    studio_col.objects.link(cam_obj)
    scene.camera = cam_obj
    return cam_obj, center, radius


def point_camera(cam_obj, target, radius, azimuth_deg, elevation_deg, dist_factor=2.95):
    az = math.radians(azimuth_deg)
    el = math.radians(elevation_deg)
    dist = radius * dist_factor
    pos = target + Vector(
        (
            dist * math.cos(el) * math.sin(az),
            -dist * math.cos(el) * math.cos(az),
            dist * math.sin(el),
        )
    )
    cam_obj.location = pos
    direction = (target - pos).normalized()
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def build_contact_sheet(view_paths, out_path):
    """Compose a 2x2 contact sheet using Blender's built-in image API (zero extra deps)."""
    imgs = [bpy.data.images.load(p, check_existing=False) for p in view_paths]
    try:
        w, h = imgs[0].size[0], imgs[0].size[1]
        sheet = bpy.data.images.new("MahoContactSheet", width=w * 2, height=h * 2, alpha=True)
        out_pixels = [0.0] * (w * 2 * h * 2 * 4)
        # Blender image pixels are bottom-up: row 0 is bottom
        # Top-left: hero (idx 0), Top-right: front (idx 1), Bottom-left: side (idx 2), Bottom-right: back (idx 3)
        offsets = [(0, h), (w, h), (0, 0), (w, 0)]
        for idx, img in enumerate(imgs[:4]):
            ox, oy = offsets[idx]
            src = list(img.pixels[:])
            row_stride_src = w * 4
            row_stride_dst = (w * 2) * 4
            for y in range(h):
                s_start = y * row_stride_src
                d_start = (oy + y) * row_stride_dst + ox * 4
                out_pixels[d_start : d_start + row_stride_src] = src[s_start : s_start + row_stride_src]
        sheet.pixels.foreach_set(out_pixels)
        sheet.filepath_raw = out_path
        sheet.file_format = "PNG"
        sheet.save()
        bpy.data.images.remove(sheet)
    finally:
        for img in imgs:
            bpy.data.images.remove(img)


def main():
    started = time.monotonic()
    argv = sys.argv
    if "--" not in argv:
        raise RuntimeError("Missing '-- <request.json> <summary.json>' arguments")
    user_args = argv[argv.index("--") + 1 :]
    if len(user_args) < 2:
        raise RuntimeError("Expected <request.json> and <summary.json>")

    request_path, summary_path = user_args[0], user_args[1]
    try:
        with open(request_path, "r", encoding="utf-8") as fh:
            req = json.load(fh)
        recipe = req["recipe"]
        blend_path = req["blendPath"]
        renders_dir = req["rendersDir"]
        render_views = bool(req.get("renderViews", True))

        scene = reset_scene()
        prop_col = ensure_collection(f"Prop_{recipe['propId']}")
        studio_col = ensure_collection("StudioRig")

        # Build stylized materials
        mat_map = {}
        for m_spec in recipe["materials"]:
            mat_map[m_spec["id"]] = build_stylized_material(m_spec)

        # Build editable parts
        built_objects = {}
        all_prop_objects = []
        for p_spec in recipe["parts"]:
            g_type = p_spec["geometryType"]
            builder = GEOMETRY_BUILDERS.get(g_type)
            if builder is None:
                raise ValueError(f"Unsupported geometryType: {g_type}")
            bm = builder(p_spec["params"])
            mat = mat_map.get(p_spec["materialId"])
            obj = finalize_bmesh_to_object(bm, p_spec["id"], prop_col, p_spec, mat)
            built_objects[p_spec["id"]] = obj
            all_prop_objects.append(obj)

            if p_spec.get("mirrorX", False):
                all_prop_objects.append(duplicate_mirrored(obj, prop_col, p_spec, 0, "mirrorX"))
            if p_spec.get("mirrorY", False):
                all_prop_objects.append(duplicate_mirrored(obj, prop_col, p_spec, 1, "mirrorY"))

        # Apply parent links while keeping world transforms
        for p_spec in recipe["parts"]:
            parent_id = p_spec.get("parentId")
            if parent_id and parent_id in built_objects:
                child = built_objects[p_spec["id"]]
                parent = built_objects[parent_id]
                world_mat = child.matrix_world.copy()
                child.parent = parent
                child.matrix_world = world_mat

        bpy.context.view_layer.update()
        bmin, bmax = compute_objects_world_bounds(all_prop_objects)

        render_settings = recipe.get("renderSettings", {})
        device_used = configure_render_engine(scene, render_settings)
        cam_obj, center, radius = setup_studio_environment(scene, studio_col, bmin, bmax, render_settings)

        # Store manifest on scene for independent reopen verification
        scene["maho_prop_manifest"] = json.dumps(
            {
                "propId": recipe["propId"],
                "title": recipe["title"],
                "styleTag": recipe["styleTag"],
                "targetHeightMeters": recipe["targetHeightMeters"],
                "partCount": len(all_prop_objects),
                "materialCount": len(mat_map),
            },
            ensure_ascii=False,
        )

        # Save native .blend file
        os.makedirs(os.path.dirname(blend_path), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=blend_path)

        rendered_views = []
        if render_views:
            os.makedirs(renders_dir, exist_ok=True)
            view_defs = [
                ("hero", 36.0, 22.0, 2.85),
                ("front", 0.0, 12.0, 2.95),
                ("side", 90.0, 12.0, 2.95),
                ("back", 180.0, 16.0, 2.95),
            ]
            disable_stamps()
            view_paths = []
            for view_id, az, el, dist_f in view_defs:
                point_camera(cam_obj, center, radius, az, el, dist_f)
                out_png = os.path.join(renders_dir, f"{view_id}.png")
                with tempfile.TemporaryDirectory(dir=renders_dir) as scratch:
                    raw = os.path.join(scratch, "view.png")
                    scene.render.filepath = raw
                    bpy.ops.render.render(write_still=True)
                    write_frame(raw, out_png)
                view_paths.append(out_png)
                rendered_views.append(
                    {
                        "viewId": view_id,
                        "azimuthDeg": az,
                        "elevationDeg": el,
                        "file": f"{view_id}.png",
                        "sha256": sha256_file(out_png),
                    }
                )
            sheet_path = os.path.join(renders_dir, "contact_sheet.png")
            with tempfile.TemporaryDirectory(dir=renders_dir) as scratch:
                raw = os.path.join(scratch, "sheet.png")
                build_contact_sheet(view_paths, raw)
                write_frame(raw, sheet_path)
            rendered_views.append(
                {
                    "viewId": "contact_sheet",
                    "file": "contact_sheet.png",
                    "sha256": sha256_file(sheet_path),
                }
            )

        summary = {
            "statusType": "Ok",
            "timestampUtc": utc_now(),
            "blenderVersion": ".".join(str(v) for v in bpy.app.version),
            "deviceUsed": device_used,
            "propId": recipe["propId"],
            "partObjectCount": len(all_prop_objects),
            "materialCount": len(mat_map),
            "worldBounds": {
                "min": [round(bmin.x, 5), round(bmin.y, 5), round(bmin.z, 5)],
                "max": [round(bmax.x, 5), round(bmax.y, 5), round(bmax.z, 5)],
            },
            "blendSha256": sha256_file(blend_path),
            "renders": rendered_views,
            "durationSeconds": round(time.monotonic() - started, 3),
        }
        write_json(summary_path, summary)
    except Exception as exc:
        write_json(
            summary_path,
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
