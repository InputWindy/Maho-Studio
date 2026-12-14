"""Build a curve sweep in Blender from a plan computed outside Blender.

This script is executed by a real Blender process, never imported:

    blender --background --factory-startup --disable-autoexec \\
            --python-exit-code 3 --python build_sweep.py -- <request.json> <summary.json>

The request carries the whole geometry decision: the sample positions, the rotation
minimising frames, the profile in its local 2D plane, the repeated member placement
table and the seam expectations. This script turns exactly that into Blender data:

  * the loft mesh, built from the sample frames with `bmesh`;
  * the original control curve as an editable `CURVE` object, so the author keeps
    the curve and not only the result;
  * one shared member mesh linked by every placement object, each carrying the
    stable custom properties `maho_placement_id`, `maho_arc_length` and
    `maho_curve_id`.

It never re-derives a frame and never reads user preferences. Failure is explicit:
every refusal writes a structured summary and raises, so Blender exits non zero and a
missing profile, a topology mismatch or a save failure can never look like a success.

Nothing in this file names a production scene.
"""

import hashlib
import json
import math
import os
import sys
import time
import traceback
from datetime import datetime, timezone

import bmesh
import bpy
from mathutils import Matrix, Vector

REQUEST_VERSION = "1.0.0"
SUMMARY_VERSION = "1.0.0"
PLAN_VERSION = "1.0.0"
READBACK_VERSION = "1.0.0"
MINIMUM_BLENDER_VERSION = (4, 0, 0)
MANIFEST_KEY = "maho_sweep_manifest"
DEGENERATE_LENGTH = 1e-12
MAX_OBJECT_NAME_BYTES = 63


class BuildFailure(Exception):
    """A refusal that must reach the caller as structured evidence."""

    def __init__(self, error_type, message, stage="Build", diagnostics=None):
        super().__init__(message)
        self.error_type = error_type
        self.stage = stage
        self.diagnostics = diagnostics or [{"code": error_type, "severityType": "Error", "message": message}]


def utc_now():
    moment = datetime.now(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def write_document(path, document):
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    text = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return "sha256:" + digest.hexdigest()


# ---------------------------------------------------------------------------------------------
# Request validation
# ---------------------------------------------------------------------------------------------


def require_mapping(value, label):
    if not isinstance(value, dict):
        raise BuildFailure("SweepRequestInvalid", f"{label} must be an object", stage="LoadRequest")
    return value


def require_fields(value, allowed, required, label):
    require_mapping(value, label)
    for key in value:
        if key not in allowed:
            raise BuildFailure("SweepRequestInvalid", f"{label}.{key} is not a member of {label}", stage="LoadRequest")
    for key in required:
        if key not in value:
            raise BuildFailure("SweepRequestInvalid", f"{label}.{key} is required", stage="LoadRequest")
    return value


def require_number(value, label, minimum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BuildFailure("SweepRequestInvalid", f"{label} must be a number", stage="LoadRequest")
    number = float(value)
    if not math.isfinite(number):
        raise BuildFailure("SweepRequestInvalid", f"{label} must be finite", stage="LoadRequest")
    if minimum is not None and number < minimum:
        raise BuildFailure("SweepRequestInvalid", f"{label} must be at least {minimum}", stage="LoadRequest")
    return number


def require_vector(value, label, length=3):
    if not isinstance(value, (list, tuple)) or len(value) != length:
        raise BuildFailure("SweepRequestInvalid", f"{label} must be an array of {length} numbers", stage="LoadRequest")
    return [require_number(entry, f"{label}[{index}]") for index, entry in enumerate(value)]


def require_text(value, label, maximum_bytes=MAX_OBJECT_NAME_BYTES, allow_path=False):
    if not isinstance(value, str) or value == "":
        raise BuildFailure("SweepRequestInvalid", f"{label} must be a non-empty string", stage="LoadRequest")
    if value != value.strip():
        raise BuildFailure("SweepRequestInvalid", f"{label} must not start or end with whitespace", stage="LoadRequest")
    if len(value.encode("utf-8")) > maximum_bytes:
        raise BuildFailure("SweepNameTooLong", f"{label} is longer than {maximum_bytes} UTF-8 bytes", stage="LoadRequest")
    if not allow_path and any(character in value for character in ("/", "\\", "\u0000")):
        raise BuildFailure("SweepNameInvalid", f"{label} must not contain a path separator", stage="LoadRequest")
    return value


def validate_request(document):
    require_fields(
        document,
        ["requestVersion", "planVersion", "readbackVersion", "planDigest", "buildId", "targetPath", "curve"],
        ["requestVersion", "planDigest", "buildId", "targetPath", "curve"],
        "request",
    )
    version = document.get("requestVersion")
    if version != REQUEST_VERSION:
        raise BuildFailure("SweepRequestVersion", f"request.requestVersion must be {REQUEST_VERSION}", stage="LoadRequest")
    for key, expected in (("planVersion", PLAN_VERSION), ("readbackVersion", READBACK_VERSION)):
        if key in document and document[key] != expected:
            raise BuildFailure("SweepRequestVersion", f"request.{key} must be {expected}", stage="LoadRequest")
    target_path = require_text(document["targetPath"], "request.targetPath", maximum_bytes=4096, allow_path=True)
    if not os.path.isabs(target_path):
        raise BuildFailure("SweepTargetPath", "request.targetPath must be absolute", stage="LoadRequest")
    if not target_path.lower().endswith(".blend"):
        raise BuildFailure("SweepTargetPath", "request.targetPath must end with .blend", stage="LoadRequest")
    if bpy.app.version < MINIMUM_BLENDER_VERSION:
        raise BuildFailure(
            "UnsupportedBlenderVersion",
            "this builder requires Blender "
            + ".".join(str(part) for part in MINIMUM_BLENDER_VERSION)
            + " or newer, found "
            + bpy.app.version_string,
            stage="LoadRequest",
        )
    curve = validate_curve(document["curve"])
    return target_path, curve, document


def validate_curve(curve):
    require_fields(
        curve,
        [
            "curveId", "unitSystem", "scaleLength", "pathType", "closed", "frameModeType",
            "controlPoints", "profile", "samples", "chordProbes", "placements", "seam", "totals", "tolerances",
        ],
        ["curveId", "profile", "samples", "placements"],
        "request.curve",
    )
    curve_id = require_text(curve["curveId"], "request.curve.curveId", maximum_bytes=48)
    for character in curve_id:
        if not (character.isalnum() or character in "_.:-"):
            raise BuildFailure("SweepNameInvalid", "request.curve.curveId must use letters, digits, dot, colon, underscore or dash", stage="LoadRequest")

    profile = require_fields(curve["profile"], ["points", "origin", "closed", "pointCount", "edgeCount"], ["points"], "request.curve.profile")
    points = profile["points"]
    if not isinstance(points, list) or len(points) < 3:
        raise BuildFailure("SweepProfileInvalid", "request.curve.profile.points must carry at least three points", stage="Profile")
    profile_points = [require_vector(point, f"request.curve.profile.points[{index}]", length=2) for index, point in enumerate(points)]
    origin = require_vector(profile.get("origin", [0.0, 0.0]), "request.curve.profile.origin", length=2)
    profile_closed = bool(profile.get("closed", True))

    samples_document = curve["samples"]
    if not isinstance(samples_document, list) or len(samples_document) < 2:
        raise BuildFailure("SweepSamplesInvalid", "request.curve.samples must carry at least two frames", stage="Frames")
    samples = []
    previous_arc = None
    for index, entry in enumerate(samples_document):
        require_fields(
            entry,
            ["index", "segment", "u", "arcLength", "position", "tangent", "normal", "binormal"],
            ["arcLength", "position", "tangent", "normal", "binormal"],
            f"request.curve.samples[{index}]",
        )
        arc_length = require_number(entry["arcLength"], f"request.curve.samples[{index}].arcLength")
        if previous_arc is not None and arc_length < previous_arc - 1e-9:
            raise BuildFailure("SweepSamplesInvalid", f"request.curve.samples[{index}].arcLength is not increasing", stage="Frames")
        previous_arc = arc_length
        sample = {
            "index": index,
            "arcLength": arc_length,
            "position": require_vector(entry["position"], f"request.curve.samples[{index}].position"),
            "tangent": require_vector(entry["tangent"], f"request.curve.samples[{index}].tangent"),
            "normal": require_vector(entry["normal"], f"request.curve.samples[{index}].normal"),
            "binormal": require_vector(entry["binormal"], f"request.curve.samples[{index}].binormal"),
        }
        for key in ("tangent", "normal", "binormal"):
            magnitude = math.sqrt(sum(component * component for component in sample[key]))
            if abs(magnitude - 1.0) > 1e-6:
                raise BuildFailure("SweepFramesInvalid", f"request.curve.samples[{index}].{key} is not a unit vector", stage="Frames")
        # The frame has to be right handed: N x B = T. A mirrored frame would build the
        # profile's mirror image and every later measurement would still "pass".
        cross = (
            sample["normal"][1] * sample["binormal"][2] - sample["normal"][2] * sample["binormal"][1],
            sample["normal"][2] * sample["binormal"][0] - sample["normal"][0] * sample["binormal"][2],
            sample["normal"][0] * sample["binormal"][1] - sample["normal"][1] * sample["binormal"][0],
        )
        if any(abs(cross[axis] - sample["tangent"][axis]) > 1e-6 for axis in range(3)):
            raise BuildFailure("SweepFramesInvalid", f"request.curve.samples[{index}] frame is not right handed", stage="Frames")
        samples.append(sample)

    placements_document = curve["placements"]
    if not isinstance(placements_document, list):
        raise BuildFailure("SweepPlacementsInvalid", "request.curve.placements must be an array", stage="Placements")
    placements = []
    seen_ids = set()
    for index, entry in enumerate(placements_document):
        require_fields(
            entry,
            ["placementId", "index", "arcLength", "requestedArcLength", "position", "matrixRows", "memberType", "memberSize"],
            ["placementId", "arcLength", "matrixRows", "memberSize"],
            f"request.curve.placements[{index}]",
        )
        placement_id = require_text(entry["placementId"], f"request.curve.placements[{index}].placementId", maximum_bytes=120, allow_path=True)
        if placement_id in seen_ids:
            raise BuildFailure("SweepPlacementsInvalid", f"placement identity {placement_id} is repeated", stage="Placements")
        seen_ids.add(placement_id)
        rows = entry["matrixRows"]
        if not isinstance(rows, list) or len(rows) != 4:
            raise BuildFailure("SweepPlacementsInvalid", f"request.curve.placements[{index}].matrixRows must be 4 rows", stage="Placements")
        matrix_rows = [require_vector(row, f"request.curve.placements[{index}].matrixRows[{row_index}]", length=4) for row_index, row in enumerate(rows)]
        member_size = require_vector(entry["memberSize"], f"request.curve.placements[{index}].memberSize")
        if any(component <= 0 for component in member_size):
            raise BuildFailure("SweepPlacementsInvalid", f"request.curve.placements[{index}].memberSize must be positive", stage="Placements")
        placements.append({
            "placementId": placement_id,
            "arcLength": require_number(entry["arcLength"], f"request.curve.placements[{index}].arcLength"),
            "position": require_vector(entry["position"], f"request.curve.placements[{index}].position"),
            "matrixRows": matrix_rows,
            "memberType": entry.get("memberType", "Box"),
            "memberSize": member_size,
            "index": index,
        })

    control_points = [require_vector(point, f"request.curve.controlPoints[{index}]") for index, point in enumerate(curve.get("controlPoints", []))]

    probes = []
    for index, entry in enumerate(curve.get("chordProbes", [])):
        positions = entry.get("positions", [])
        probes.append({
            "sampleIndex": int(entry.get("sampleIndex", index)),
            "positions": [require_vector(position, f"request.curve.chordProbes[{index}]") for position in positions],
        })

    return {
        "curveId": curve_id,
        "unitSystem": curve.get("unitSystem", "METRIC"),
        "scaleLength": require_number(curve.get("scaleLength", 1.0), "request.curve.scaleLength", minimum=1e-9),
        "pathType": curve.get("pathType", "Polyline"),
        "closed": bool(curve.get("closed", False)),
        "frameModeType": curve.get("frameModeType", "ParallelTransport"),
        "controlPoints": control_points,
        "profile": {"points": profile_points, "origin": origin, "closed": profile_closed},
        "samples": samples,
        "chordProbes": probes,
        "placements": placements,
        "seam": curve.get("seam", {}),
        "totals": curve.get("totals", {}),
        "tolerances": curve.get("tolerances", {}),
    }


# ---------------------------------------------------------------------------------------------
# Scene preparation
# ---------------------------------------------------------------------------------------------


def reset_scene():
    """Start from an empty scene, keeping nothing the user's session may have left."""
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh)
    for curve in list(bpy.data.curves):
        bpy.data.curves.remove(curve)
    for collection in list(bpy.data.collections):
        bpy.data.collections.remove(collection)
    scene = bpy.data.scenes[0] if len(bpy.data.scenes) > 0 else bpy.data.scenes.new("Sweep")
    for other in list(bpy.data.scenes):
        if other is not scene:
            bpy.data.scenes.remove(other)
    return scene


def apply_units(scene, curve):
    unit_system = curve["unitSystem"]
    if unit_system not in ("METRIC", "IMPERIAL", "NONE"):
        raise BuildFailure("SweepUnitSystem", f"unitSystem {unit_system} is not a Blender unit system", stage="Units")
    scene.unit_settings.system = unit_system
    scene.unit_settings.scale_length = curve["scaleLength"]


def ensure_collection(scene, name, parent=None):
    collection = bpy.data.collections.get(name)
    if collection is None:
        collection = bpy.data.collections.new(name)
        (parent or scene.collection).children.link(collection)
    return collection


# ---------------------------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------------------------


def ring_vertices(sample, profile):
    """Place the 2D profile on one frame: P + (u - u0) * N + (v - v0) * B."""
    origin_u, origin_v = profile["origin"]
    normal = Vector(sample["normal"])
    binormal = Vector(sample["binormal"])
    position = Vector(sample["position"])
    ring = []
    for point in profile["points"]:
        offset_u = point[0] - origin_u
        offset_v = point[1] - origin_v
        world = position + normal * offset_u + binormal * offset_v
        ring.append((world.x, world.y, world.z))
    return ring


def build_loft_mesh(name, curve):
    rings = [ring_vertices(sample, curve["profile"]) for sample in curve["samples"]]
    if len(rings) < 2:
        raise BuildFailure("SweepTopology", "fewer than two rings cannot be lofted", stage="Loft")

    bm = bmesh.new()
    try:
        grid = []
        for ring in rings:
            grid.append([bm.verts.new(coordinate) for coordinate in ring])
        bm.verts.ensure_lookup_table()

        profile_count = len(curve["profile"]["points"])
        edge_count = profile_count if curve["profile"]["closed"] else profile_count - 1
        band_count = len(grid) if curve["closed"] else len(grid) - 1
        for band in range(band_count):
            start = grid[band]
            end = grid[(band + 1) % len(grid)]
            for edge in range(edge_count):
                following = (edge + 1) % profile_count
                try:
                    bm.faces.new((start[edge], start[following], end[following], end[edge]))
                except ValueError as error:
                    raise BuildFailure("SweepTopology", f"the band {band} edge {edge} is degenerate: {error}", stage="Loft")

        if not curve["closed"] and curve["profile"]["closed"]:
            # End caps only for an open sweep with a closed profile: a tube without caps
            # is a valid surface but a deck or a ramp needs its ends closed.
            bm.faces.new(tuple(reversed(grid[0])))
            bm.faces.new(tuple(grid[-1]))

        bm.normal_update()
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        mesh = bpy.data.meshes.new(name)
        bm.to_mesh(mesh)
    finally:
        bm.free()
    mesh.update()
    return mesh, rings


def build_control_curve(name, curve):
    """Keep the author's curve editable next to the generated geometry."""
    spline_data = bpy.data.curves.new(name=name, type="CURVE")
    spline_data.dimensions = "3D"
    points = curve["controlPoints"]
    if len(points) == 0:
        raise BuildFailure("SweepControlCurve", "the request carries no control points", stage="ControlCurve")

    if curve["pathType"] == "CubicBezier":
        if (len(points) - 1) % 3 != 0:
            raise BuildFailure("SweepControlCurve", "a cubic Bezier control polygon needs 3n+1 points", stage="ControlCurve")
        spline = spline_data.splines.new(type="BEZIER")
        spans = (len(points) - 1) // 3
        spline.bezier_points.add(spans)
        for span in range(spans + 1):
            # Knot j sits on control point 3j, its outgoing handle is 3j+1 and its
            # incoming handle is 3j-1: that is exactly the declared control polygon, so
            # the readback can rebuild every one of its points.
            knot = spline.bezier_points[span]
            knot.co = Vector(points[span * 3])
            knot.handle_right = Vector(points[span * 3 + 1]) if span < spans else Vector(points[span * 3])
            knot.handle_left = Vector(points[span * 3 - 1]) if span > 0 else Vector(points[span * 3])
            knot.handle_left_type = "FREE"
            knot.handle_right_type = "FREE"
        spline.use_cyclic_u = False
    elif curve["pathType"] == "CatmullRom":
        spline = spline_data.splines.new(type="BEZIER")
        spline.bezier_points.add(len(points) - 1)
        for index, point in enumerate(points):
            knot = spline.bezier_points[index]
            knot.co = Vector(point)
            # Automatic handles reproduce the interpolating shape; the swept surface
            # itself comes from the computed frames, never from this curve.
            knot.handle_left_type = "AUTO"
            knot.handle_right_type = "AUTO"
        spline.use_cyclic_u = bool(curve["closed"])
    else:
        spline = spline_data.splines.new(type="POLY")
        spline.points.add(len(points) - 1)
        for index, point in enumerate(points):
            spline.points[index].co = (point[0], point[1], point[2], 1.0)
        spline.use_cyclic_u = bool(curve["closed"])
    return spline_data


def build_member_mesh(name, member_size):
    """One box mesh shared by every placement object."""
    half_x, half_y, half_z = (component / 2.0 for component in member_size)
    corners = [
        (-half_x, -half_y, -half_z), (half_x, -half_y, -half_z),
        (half_x, half_y, -half_z), (-half_x, half_y, -half_z),
        (-half_x, -half_y, half_z), (half_x, -half_y, half_z),
        (half_x, half_y, half_z), (-half_x, half_y, half_z),
    ]
    faces = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    bm = bmesh.new()
    try:
        verts = [bm.verts.new(corner) for corner in corners]
        for face in faces:
            bm.faces.new(tuple(verts[index] for index in face))
        bm.normal_update()
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        mesh = bpy.data.meshes.new(name)
        bm.to_mesh(mesh)
    finally:
        bm.free()
    mesh.update()
    return mesh


# ---------------------------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------------------------


def build(request_path, summary_path):
    with open(request_path, "r", encoding="utf-8") as handle:
        document = json.load(handle)
    target_path, curve, request = validate_request(document)

    scene = reset_scene()
    scene.name = "Sweep"
    apply_units(scene, curve)

    root = ensure_collection(scene, "Sweep", None)
    loft_collection = ensure_collection(scene, "Sweep/Loft", root)
    placement_collection = ensure_collection(scene, "Sweep/Placements", root)
    control_collection = ensure_collection(scene, "Sweep/Control", root)

    loft_mesh, rings = build_loft_mesh(f"SweepLoft_{curve['curveId']}"[:MAX_OBJECT_NAME_BYTES], curve)
    loft_object = bpy.data.objects.new("SweepLoft", loft_mesh)
    loft_object["maho_sweep_role"] = "loft"
    loft_object["maho_curve_id"] = curve["curveId"]
    loft_object["maho_plan_digest"] = request["planDigest"]
    loft_object["maho_ring_count"] = len(rings)
    loft_object["maho_ring_vertex_count"] = len(curve["profile"]["points"])
    loft_object["maho_vertex_order_type"] = "RingMajor"
    loft_object["maho_arc_length"] = float(curve["totals"].get("pathLength", 0.0))
    loft_object["maho_frame_mode_type"] = curve["frameModeType"]
    loft_object["maho_closed"] = bool(curve["closed"])
    loft_collection.objects.link(loft_object)

    control_data = build_control_curve(f"SweepControl_{curve['curveId']}"[:MAX_OBJECT_NAME_BYTES], curve)
    control_object = bpy.data.objects.new("SweepControl", control_data)
    control_object["maho_sweep_role"] = "control"
    control_object["maho_curve_id"] = curve["curveId"]
    control_object["maho_path_type"] = curve["pathType"]
    control_collection.objects.link(control_object)

    member_mesh = None
    member_objects = []
    if len(curve["placements"]) > 0:
        member_mesh = build_member_mesh(
            f"SweepMember_{curve['curveId']}"[:MAX_OBJECT_NAME_BYTES],
            curve["placements"][0]["memberSize"],
        )
        for placement in curve["placements"]:
            name = "SweepMember_" + str(placement["index"]).zfill(4)
            if len(name.encode("utf-8")) > MAX_OBJECT_NAME_BYTES:
                raise BuildFailure("SweepNameTooLong", name + " would be truncated by Blender", stage="Placements")
            obj = bpy.data.objects.new(name, member_mesh)
            matrix = Matrix([
                [placement["matrixRows"][0][0], placement["matrixRows"][0][1], placement["matrixRows"][0][2], placement["matrixRows"][0][3]],
                [placement["matrixRows"][1][0], placement["matrixRows"][1][1], placement["matrixRows"][1][2], placement["matrixRows"][1][3]],
                [placement["matrixRows"][2][0], placement["matrixRows"][2][1], placement["matrixRows"][2][2], placement["matrixRows"][2][3]],
                [0.0, 0.0, 0.0, 1.0],
            ])
            obj.matrix_world = matrix
            obj["maho_sweep_role"] = "member"
            obj["maho_placement_id"] = placement["placementId"]
            obj["maho_arc_length"] = float(placement["arcLength"])
            obj["maho_curve_id"] = curve["curveId"]
            placement_collection.objects.link(obj)
            member_objects.append(obj)

    sampled_checks = measure_built_geometry(loft_mesh, curve, rings)

    manifest = {
        "planVersion": request.get("planVersion", PLAN_VERSION),
        "readbackVersion": request.get("readbackVersion", READBACK_VERSION),
        "planDigest": request["planDigest"],
        "buildId": request["buildId"],
        "curveId": curve["curveId"],
        "frameModeType": curve["frameModeType"],
        "pathType": curve["pathType"],
        "closed": bool(curve["closed"]),
        "unitSystem": curve["unitSystem"],
        "scaleLength": curve["scaleLength"],
        "sampleCount": len(curve["samples"]),
        "ringVertexCount": len(curve["profile"]["points"]),
        "placementCount": len(member_objects),
        "pathLength": float(curve["totals"].get("pathLength", 0.0)),
    }
    scene[MANIFEST_KEY] = manifest

    scene.render.engine = "BLENDER_WORKBENCH"

    bpy.ops.wm.save_as_mainfile(filepath=target_path)
    saved_path = bpy.data.filepath
    if not os.path.isabs(saved_path) or os.path.normcase(saved_path) != os.path.normcase(target_path):
        raise BuildFailure("SweepSaveFailed", f"Blender saved {saved_path} instead of the requested target", stage="Save")
    if not os.path.isfile(target_path):
        raise BuildFailure("SweepSaveFailed", "the target file does not exist after saving", stage="Save")

    summary = {
        "summaryVersion": SUMMARY_VERSION,
        "statusType": "Built",
        "planDigest": request["planDigest"],
        "planVersion": request.get("planVersion", PLAN_VERSION),
        "buildId": request["buildId"],
        "curveId": curve["curveId"],
        "targetPath": target_path,
        "targetBytes": os.path.getsize(target_path),
        "targetSha256": sha256_file(target_path),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "sceneName": scene.name,
        "unit": {
            "unitSystem": scene.unit_settings.system,
            "scaleLength": scene.unit_settings.scale_length,
        },
        "curve": {
            "curveId": curve["curveId"],
            "pathType": curve["pathType"],
            "closed": bool(curve["closed"]),
            "frameModeType": curve["frameModeType"],
        },
        "counts": {
            "loftVertexCount": len(loft_mesh.vertices),
            "loftPolygonCount": len(loft_mesh.polygons),
            "ringCount": len(rings),
            "ringVertexCount": len(curve["profile"]["points"]),
            "placementCount": len(member_objects),
            "meshCount": len(bpy.data.meshes),
            "objectCount": len(bpy.data.objects),
            "collectionCount": len(bpy.data.collections),
        },
        "controlCurve": {
            "objectName": control_object.name,
            "splineCount": len(control_data.splines),
            "pointCount": sum(len(spline.bezier_points) if spline.type == "BEZIER" else len(spline.points) for spline in control_data.splines),
        },
        "measurements": sampled_checks,
        "nativeManifest": manifest,
        "diagnostics": [],
        "completedAtUtc": utc_now(),
        "durationMs": int((time.time() - STARTED_AT) * 1000),
    }
    write_document(summary_path, summary)
    print("MAHO_SWEEP_SUMMARY " + json.dumps({"statusType": "Built", "targetBytes": summary["targetBytes"]}, ensure_ascii=False))
    return summary


def measure_built_geometry(mesh, curve, rings):
    """What the builder itself measured on the mesh it just made.

    These numbers are recorded for the record only. They are never the evidence: the
    independent readback process measures the same quantities from the saved bytes.
    """
    centers = []
    profile_count = len(curve["profile"]["points"])
    coordinates = [vertex.co for vertex in mesh.vertices]
    for index in range(len(rings)):
        block = coordinates[index * profile_count:(index + 1) * profile_count]
        center = Vector((0.0, 0.0, 0.0))
        for vertex in block:
            center += vertex
        centers.append(center / max(1, len(block)))

    length = 0.0
    for index in range(1, len(centers)):
        length += (centers[index] - centers[index - 1]).length
    if curve["closed"] and len(centers) > 1:
        length += (centers[0] - centers[-1]).length

    max_center_offset = 0.0
    for index, sample in enumerate(curve["samples"]):
        if index >= len(centers):
            break
        offset = (centers[index] - Vector(sample["position"])).length
        max_center_offset = max(max_center_offset, offset)

    return {
        "builtLength": length,
        "declaredLength": float(curve["totals"].get("pathLength", 0.0)),
        "maxRingCenterOffset": max_center_offset,
        "ringCount": len(centers),
        "profileVertexCount": profile_count,
    }


# ---------------------------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------------------------

STARTED_AT = time.time()


def parse_arguments(argv):
    try:
        separator = argv.index("--")
    except ValueError:
        raise BuildFailure("SweepArguments", "the script needs -- <request.json> <summary.json>", stage="Arguments")
    arguments = argv[separator + 1:]
    if len(arguments) != 2:
        raise BuildFailure("SweepArguments", "the script needs exactly two arguments", stage="Arguments")
    request_path, summary_path = arguments
    if not os.path.isabs(request_path) or not os.path.isabs(summary_path):
        raise BuildFailure("SweepArguments", "both arguments must be absolute paths", stage="Arguments")
    return request_path, summary_path


def main():
    argv = list(sys.argv)
    try:
        request_path, summary_path = parse_arguments(argv)
    except BuildFailure as failure:
        print("MAHO_SWEEP_FAILURE " + json.dumps({"errorType": failure.error_type, "message": str(failure)}, ensure_ascii=False))
        raise
    try:
        build(request_path, summary_path)
    except BuildFailure as failure:
        document = {
            "summaryVersion": SUMMARY_VERSION,
            "statusType": "Failed",
            "errorType": failure.error_type,
            "stage": failure.stage,
            "diagnostics": failure.diagnostics,
            "completedAtUtc": utc_now(),
        }
        try:
            write_document(summary_path, document)
        except OSError:
            pass
        print("MAHO_SWEEP_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage, "message": str(failure)}, ensure_ascii=False))
        raise RuntimeError(failure.error_type + ": " + str(failure)) from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        document = {
            "summaryVersion": SUMMARY_VERSION,
            "statusType": "Failed",
            "errorType": "SweepBuildCrashed",
            "stage": "Build",
            "diagnostics": [{"code": "SweepBuildCrashed", "severityType": "Error", "message": str(error)}],
            "traceback": traceback.format_exc(),
            "completedAtUtc": utc_now(),
        }
        try:
            write_document(summary_path, document)
        except OSError:
            pass
        print("MAHO_SWEEP_FAILURE " + json.dumps({"errorType": "SweepBuildCrashed", "message": str(error)}, ensure_ascii=False))
        raise


if __name__ == "__main__":
    main()
