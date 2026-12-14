"""Measure a saved sweep project in a brand new process and report what is really there.

This script is executed by a second, independent Blender process:

    blender --background --factory-startup --disable-autoexec \\
            <target.blend> --python readback_sweep.py -- <request.json> <readback.json>

The build process may claim anything; this process opens the saved bytes with
automatic script execution disabled and measures the mesh it actually found. It is
strictly read only: nothing is modified, saved or packed.

The request document is the declaration the build was given, and it is used for one
purpose only: to know which rings and which placements to look for and what the
profile was supposed to be. The numbers below are all measured from the file.

A file that cannot be opened is reported as `CorruptBlendFile` and the process exits
non zero. A structural loss (missing loft, wrong vertex count, a member without its
identity properties) is reported in `lossReport` and the caller's declarative
comparison turns it into a failure.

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

import bpy
from mathutils import Vector

READBACK_VERSION = "1.0.0"
PLAN_VERSION = "1.0.0"
MANIFEST_KEY = "maho_sweep_manifest"
MAGIC_BLEND = b"BLENDER"
MAGIC_ZSTD = b"\x28\xb5\x2f\xfd"
MAGIC_GZIP = b"\x1f\x8b"


class ReadbackFailure(Exception):
    def __init__(self, error_type, message, stage="Readback"):
        super().__init__(message)
        self.error_type = error_type
        self.stage = stage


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


def file_format_of(path):
    with open(path, "rb") as handle:
        header = handle.read(7)
    if header.startswith(MAGIC_BLEND):
        return "Blend"
    if header.startswith(MAGIC_ZSTD):
        return "Zstd"
    if header.startswith(MAGIC_GZIP):
        return "Gzip"
    return "Unknown"


# ---------------------------------------------------------------------------------------------
# Small vector helpers on plain three element tuples
# ---------------------------------------------------------------------------------------------


def add(left, right):
    return (left[0] + right[0], left[1] + right[1], left[2] + right[2])


def subtract(left, right):
    return (left[0] - right[0], left[1] - right[1], left[2] - right[2])


def scale(vector, factor):
    return (vector[0] * factor, vector[1] * factor, vector[2] * factor)


def dot(left, right):
    return left[0] * right[0] + left[1] * right[1] + left[2] * right[2]


def cross(left, right):
    return (
        left[1] * right[2] - left[2] * right[1],
        left[2] * right[0] - left[0] * right[2],
        left[0] * right[1] - left[1] * right[0],
    )


def magnitude(vector):
    return math.sqrt(dot(vector, vector))


def normalize(vector):
    length = magnitude(vector)
    if length <= 1e-12:
        return None
    return (vector[0] / length, vector[1] / length, vector[2] / length)


def distance(left, right):
    return magnitude(subtract(left, right))


def angle_between(left, right):
    cosine = max(-1.0, min(1.0, dot(left, right)))
    return math.atan2(magnitude(cross(left, right)), cosine)


def distance_point_to_segment(point, start, end):
    direction = subtract(end, start)
    length_squared = dot(direction, direction)
    if length_squared <= 1e-24:
        return distance(point, start)
    parameter = max(0.0, min(1.0, dot(subtract(point, start), direction) / length_squared))
    return distance(point, add(start, scale(direction, parameter)))



# ---------------------------------------------------------------------------------------------
# Declaration (what the build was asked for)
# ---------------------------------------------------------------------------------------------


def load_request(path):
    with open(path, "r", encoding="utf-8") as handle:
        document = json.load(handle)
    if not isinstance(document, dict) or "curve" not in document:
        raise ReadbackFailure("SweepRequestInvalid", "the declaration document carries no curve", stage="LoadRequest")
    curve = document["curve"]
    return {
        "planDigest": document.get("planDigest"),
        "curveId": curve.get("curveId"),
        "closed": bool(curve.get("closed", False)),
        "frameModeType": curve.get("frameModeType"),
        "pathType": curve.get("pathType"),
        "controlPoints": [tuple(point) for point in curve.get("controlPoints", [])],
        "profile": {
            "points": [tuple(point) for point in curve.get("profile", {}).get("points", [])],
            "origin": tuple(curve.get("profile", {}).get("origin", (0.0, 0.0))),
            "closed": bool(curve.get("profile", {}).get("closed", True)),
        },
        "samples": curve.get("samples", []),
        "chordProbes": curve.get("chordProbes", []),
        "placements": curve.get("placements", []),
        "seam": curve.get("seam", {}),
        "totals": curve.get("totals", {}),
        "tolerances": curve.get("tolerances", {}),
    }


# ---------------------------------------------------------------------------------------------
# Object discovery
# ---------------------------------------------------------------------------------------------


def objects_with_role(role):
    found = []
    for obj in bpy.data.objects:
        if obj.get("maho_sweep_role") == role:
            found.append(obj)
    found.sort(key=lambda obj: obj.name)
    return found


def matrix_rows(matrix):
    return [[float(matrix[row][column]) for column in range(4)] for row in range(4)]


# ---------------------------------------------------------------------------------------------
# Measurement
# ---------------------------------------------------------------------------------------------


def fit_ring_frame(ring, profile_points, origin):
    """Recover the frame and the centre of one ring from its vertices.

    Every ring is a rigid copy of the 2D profile, so the world position of a profile
    point is `C + du * N + dv * B`. With the profile coordinates known, the least
    squares solution of that system gives the centre and both basis vectors of the
    frame the build actually used, which is what makes the orientation claim
    falsifiable instead of assumed.

    Returns `(centre, normal, binormal)` or `None` when the profile is degenerate.
    """
    origin_u, origin_v = origin
    local = [(point[0] - origin_u, point[1] - origin_v) for point in profile_points]
    count = min(len(local), len(ring))
    if count < 3:
        return None
    local = local[:count]
    world = ring[:count]

    mean_u = sum(entry[0] for entry in local) / count
    mean_v = sum(entry[1] for entry in local) / count
    mean_world = (
        sum(entry[0] for entry in world) / count,
        sum(entry[1] for entry in world) / count,
        sum(entry[2] for entry in world) / count,
    )

    suu = sum((entry[0] - mean_u) ** 2 for entry in local)
    suv = sum((entry[0] - mean_u) * (entry[1] - mean_v) for entry in local)
    svv = sum((entry[1] - mean_v) ** 2 for entry in local)
    determinant = suu * svv - suv * suv
    if abs(determinant) <= 1e-18:
        return None

    cross_u = [0.0, 0.0, 0.0]
    cross_v = [0.0, 0.0, 0.0]
    for index in range(count):
        du = local[index][0] - mean_u
        dv = local[index][1] - mean_v
        for axis in range(3):
            offset = world[index][axis] - mean_world[axis]
            cross_u[axis] += offset * du
            cross_v[axis] += offset * dv

    normal = tuple((svv * cross_u[axis] - suv * cross_v[axis]) / determinant for axis in range(3))
    binormal = tuple((suu * cross_v[axis] - suv * cross_u[axis]) / determinant for axis in range(3))
    centre = (
        mean_world[0] - normal[0] * mean_u - binormal[0] * mean_v,
        mean_world[1] - normal[1] * mean_u - binormal[1] * mean_v,
        mean_world[2] - normal[2] * mean_u - binormal[2] * mean_v,
    )
    return centre, normal, binormal


def measure_sweep(declaration, loss_report):
    loft_objects = objects_with_role("loft")
    if len(loft_objects) == 0:
        loss_report["entries"].append({
            "code": "MissingLoftObject",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": declaration["curveId"],
            "message": "the project carries no object marked as the sweep loft",
        })
        return None
    loft = loft_objects[0]
    mesh = loft.data
    if mesh is None or len(mesh.vertices) == 0:
        loss_report["entries"].append({
            "code": "ZeroVertexMesh",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": loft.name,
            "message": "the loft mesh carries no vertices",
        })
        loss_report["zeroVertexMeshes"].append(loft.name)
        return None

    profile = declaration["profile"]
    profile_points = profile["points"]
    profile_count = len(profile_points)
    origin = profile["origin"]
    origin_u, origin_v = origin
    declared_samples = declaration["samples"]
    ring_count = len(declared_samples)
    closed = declaration["closed"]

    coordinates = [(float(vertex.co[0]), float(vertex.co[1]), float(vertex.co[2])) for vertex in mesh.vertices]
    document = {
        "curveId": loft.get("maho_curve_id"),
        "planDigest": loft.get("maho_plan_digest"),
        "loftObjectName": loft.name,
        "collectionNames": sorted(collection.name for collection in loft.users_collection),
        "closed": bool(loft.get("maho_closed", False)),
        "frameModeType": loft.get("maho_frame_mode_type"),
        "vertexCount": len(mesh.vertices),
        "polygonCount": len(mesh.polygons),
        "edgeCount": len(mesh.edges),
        "ringCount": ring_count,
        "ringVertexCount": profile_count,
        "vertexOrderType": loft.get("maho_vertex_order_type"),
        "declaredArcLength": float(loft.get("maho_arc_length", 0.0)),
        "materialNames": [slot.material.name for slot in loft.material_slots if slot.material is not None],
    }

    if len(mesh.vertices) != ring_count * profile_count:
        loss_report["entries"].append({
            "code": "SweepTopologyMismatch",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": loft.name,
            "message": (
                "the loft carries " + str(len(mesh.vertices)) + " vertices, but " + str(ring_count)
                + " rings x " + str(profile_count) + " profile vertices were declared"
            ),
        })
        return document

    rings = []
    for index in range(ring_count):
        rings.append(coordinates[index * profile_count:(index + 1) * profile_count])

    # Recover the frame of every ring from the mesh itself.
    centres = []
    recovered_frames = []
    for ring in rings:
        fitted = fit_ring_frame(ring, profile_points, origin)
        if fitted is None:
            loss_report["entries"].append({
                "code": "DegenerateRingProfile",
                "severityType": "Error",
                "subjectType": "Sweep",
                "subject": loft.name,
                "message": "a ring does not span the profile plane, so its frame cannot be recovered",
            })
            return document
        centres.append(fitted[0])
        recovered_frames.append((fitted[1], fitted[2]))

    # 1. Arc length of the mesh itself, measured through the recovered ring centres.
    measured_length = 0.0
    for index in range(1, len(centres)):
        measured_length += distance(centres[index], centres[index - 1])
    if closed and len(centres) > 1:
        measured_length += distance(centres[0], centres[-1])
    document["measuredArcLength"] = measured_length

    # 2. Chord deviation: the declared curve points against the chord the mesh made.
    max_chord_deviation = 0.0
    for entry in declaration["chordProbes"]:
        sample_index = int(entry.get("sampleIndex", 0))
        if sample_index >= len(centres):
            continue
        start = centres[sample_index]
        end = centres[sample_index + 1] if sample_index + 1 < len(centres) else centres[0]
        for position in entry.get("positions", []):
            max_chord_deviation = max(max_chord_deviation, distance_point_to_segment(tuple(position), start, end))
    document["maxChordDeviation"] = max_chord_deviation

    # 3. Profile rigidity: every ring keeps the declared radii and edge lengths.
    reference_radii = [math.hypot(point[0] - origin_u, point[1] - origin_v) for point in profile_points]
    edge_count = profile_count if profile["closed"] else profile_count - 1
    reference_edges = []
    for index in range(edge_count):
        following = (index + 1) % profile_count
        reference_edges.append(math.hypot(
            profile_points[following][0] - profile_points[index][0],
            profile_points[following][1] - profile_points[index][1],
        ))
    max_radius_error = 0.0
    max_edge_error = 0.0
    for index, ring in enumerate(rings):
        centre = centres[index]
        for vertex_index, vertex in enumerate(ring):
            max_radius_error = max(max_radius_error, abs(distance(vertex, centre) - reference_radii[vertex_index]))
        for vertex_index in range(edge_count):
            following = (vertex_index + 1) % profile_count
            max_edge_error = max(max_edge_error, abs(distance(ring[vertex_index], ring[following]) - reference_edges[vertex_index]))
    document["maxProfileRadiusError"] = max_radius_error
    document["maxProfileEdgeLengthError"] = max_edge_error
    document["maxProfileDeviation"] = max(max_radius_error, max_edge_error)

    # 4. Ring centres and recovered frames against the declared ones.
    max_center_offset = 0.0
    max_frame_angle = 0.0
    for index, sample in enumerate(declared_samples):
        if index >= len(centres):
            break
        max_center_offset = max(max_center_offset, distance(centres[index], tuple(sample["position"])))
        normal, binormal = recovered_frames[index]
        normal_unit = normalize(normal)
        binormal_unit = normalize(binormal)
        declared_normal = normalize(tuple(sample["normal"]))
        declared_binormal = normalize(tuple(sample["binormal"]))
        if normal_unit is None or binormal_unit is None or declared_normal is None or declared_binormal is None:
            max_frame_angle = math.pi
            continue
        max_frame_angle = max(
            max_frame_angle,
            angle_between(normal_unit, declared_normal),
            angle_between(binormal_unit, declared_binormal),
        )
    document["maxRingCenterOffset"] = max_center_offset
    document["maxFrameAngleError"] = max_frame_angle
    document["ringCenters"] = [[centre[0], centre[1], centre[2]] for centre in centres]

    # 5. The seam the mesh actually has: the closing band and the first band.
    seam = {
        "statusType": "Continuous",
        "closed": closed,
        "closingChordLength": None,
        "closingChordAngleRad": None,
        "startInterface": None,
        "endInterface": None,
    }
    if closed and len(centres) > 2:
        closing = subtract(centres[0], centres[-1])
        first = subtract(centres[1], centres[0])
        closing_direction = normalize(closing)
        first_direction = normalize(first)
        seam["closingChordLength"] = magnitude(closing)
        seam["closingChordAngleRad"] = angle_between(closing_direction, first_direction) if closing_direction is not None and first_direction is not None else None
    seam["startInterface"] = measure_interface(declaration["seam"].get("startInterface"), centres[0], rings[0], declared_samples[0]["tangent"])
    seam["endInterface"] = measure_interface(
        declaration["seam"].get("endInterface"),
        centres[-1],
        rings[-1],
        declared_samples[-1]["tangent"],
    )
    statuses = [entry["statusType"] for entry in (seam["startInterface"], seam["endInterface"]) if entry is not None]
    if any(status == "Discontinuous" for status in statuses):
        seam["statusType"] = "Discontinuous"
    document["seam"] = seam
    return document


def measure_interface(declared, center, ring, tangent):
    """Recompute an interface opening from the mesh, with the declared convention.

    The height axis is the world up projected onto the interface plane; the width axis
    is the remaining in-plane axis. The kernel uses the same convention, so both sides
    measure the same extent.
    """
    if declared is None:
        return None
    point = tuple(declared["point"])
    normal = normalize(tuple(declared["normal"]))
    if normal is None:
        return None
    plane_distance = abs(dot(subtract(center, point), normal))
    tangent_unit = normalize(tuple(tangent))
    tangent_angle = math.acos(max(-1.0, min(1.0, abs(dot(tangent_unit, normal))))) if tangent_unit is not None else math.pi

    height_axis = normalize(subtract((0.0, 0.0, 1.0), scale(normal, dot((0.0, 0.0, 1.0), normal))))
    if height_axis is None:
        height_axis = normalize(subtract((0.0, 1.0, 0.0), scale(normal, dot((0.0, 1.0, 0.0), normal)))) or (0.0, 1.0, 0.0)
    width_axis = normalize(cross(height_axis, normal)) or (1.0, 0.0, 0.0)

    minimum_width = minimum_height = float("inf")
    maximum_width = maximum_height = float("-inf")
    for vertex in ring:
        offset = subtract(vertex, point)
        along_width = dot(offset, width_axis)
        along_height = dot(offset, height_axis)
        minimum_width = min(minimum_width, along_width)
        maximum_width = max(maximum_width, along_width)
        minimum_height = min(minimum_height, along_height)
        maximum_height = max(maximum_height, along_height)
    measured_width = maximum_width - minimum_width
    measured_height = maximum_height - minimum_height
    width_error = abs(measured_width - float(declared["width"]))
    height_error = abs(measured_height - float(declared["height"]))
    position_tolerance = float(declared.get("positionTolerance", 1e-4))
    angle_tolerance = float(declared.get("normalAngleToleranceRad", 1e-4))
    width_tolerance = float(declared.get("widthTolerance", 1e-3))
    height_tolerance = float(declared.get("heightTolerance", 1e-3))
    continuous = (
        plane_distance <= position_tolerance
        and tangent_angle <= angle_tolerance
        and width_error <= width_tolerance
        and height_error <= height_tolerance
    )
    return {
        "statusType": "Continuous" if continuous else "Discontinuous",
        "planeDistance": plane_distance,
        "tangentAngleRad": tangent_angle,
        "measuredWidth": measured_width,
        "measuredHeight": measured_height,
        "widthError": width_error,
        "heightError": height_error,
        "declaredWidth": float(declared["width"]),
        "declaredHeight": float(declared["height"]),
        "positionTolerance": position_tolerance,
        "normalAngleToleranceRad": angle_tolerance,
        "widthTolerance": width_tolerance,
        "heightTolerance": height_tolerance,
    }


def measure_control_curve(declaration, loss_report):
    control_objects = objects_with_role("control")
    if len(control_objects) == 0:
        loss_report["entries"].append({
            "code": "MissingControlCurveObject",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": declaration["curveId"],
            "message": "the project carries no editable control curve object",
        })
        return None
    control = control_objects[0]
    data = control.data
    if data is None or not isinstance(data, bpy.types.Curve):
        loss_report["entries"].append({
            "code": "MissingControlCurveObject",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": control.name,
            "message": "the control object does not carry curve data",
        })
        return None

    cyclic = any(bool(spline.use_cyclic_u) for spline in data.splines)
    points = []
    for spline in data.splines:
        if spline.type == "BEZIER":
            if declaration["pathType"] == "CubicBezier":
                # A cubic Bezier segment is (knot, right handle) to (next left handle,
                # next knot), so the control polygon is rebuilt knot by knot.
                for index, knot in enumerate(spline.bezier_points):
                    knot_co = _vector_of(knot.co)
                    if index == 0:
                        points.append(knot_co)
                        continue
                    previous = spline.bezier_points[index - 1]
                    points.append(_vector_of(previous.handle_right))
                    points.append(_vector_of(knot.handle_left))
                    points.append(knot_co)
            else:
                # An interpolating spline keeps one editable knot per control point.
                for knot in spline.bezier_points:
                    points.append(_vector_of(knot.co))
        else:
            for knot in spline.points:
                points.append(_vector_of(knot.co))
    return {
        "objectName": control.name,
        "splineCount": len(data.splines),
        "splineTypes": [spline.type for spline in data.splines],
        "pointCount": len(points),
        "cyclic": cyclic,
        "points": points,
    }


def _vector_of(coordinate):
    return [float(coordinate[0]), float(coordinate[1]), float(coordinate[2])]


def measure_member_geometry(mesh):
    coordinates = [(float(vertex.co[0]), float(vertex.co[1]), float(vertex.co[2])) for vertex in mesh.vertices]
    if len(coordinates) == 0:
        return [0.0, 0.0, 0.0]
    minimum = [min(vertex[axis] for vertex in coordinates) for axis in range(3)]
    maximum = [max(vertex[axis] for vertex in coordinates) for axis in range(3)]
    return [maximum[axis] - minimum[axis] for axis in range(3)]


def measure_placements(declaration, loss_report):
    objects = objects_with_role("member")
    placements = []
    seen = set()
    for obj in objects:
        placement_id = obj.get("maho_placement_id")
        curve_id = obj.get("maho_curve_id")
        arc_length = obj.get("maho_arc_length")
        if not isinstance(placement_id, str) or placement_id == "":
            loss_report["missingPlacementProperties"].append(obj.name + ":maho_placement_id")
            loss_report["entries"].append({
                "code": "MissingPlacementIdentity",
                "severityType": "Error",
                "subjectType": "Placement",
                "subject": obj.name,
                "message": "the member object carries no maho_placement_id",
            })
            continue
        if placement_id in seen:
            loss_report["entries"].append({
                "code": "DuplicatePlacementIdentity",
                "severityType": "Error",
                "subjectType": "Placement",
                "subject": placement_id,
                "message": "two objects carry the same placement identity",
            })
        seen.add(placement_id)
        if curve_id != declaration["curveId"]:
            loss_report["entries"].append({
                "code": "PlacementCurveIdentityMismatch",
                "severityType": "Error",
                "subjectType": "Placement",
                "subject": obj.name,
                "message": "the member carries maho_curve_id " + str(curve_id) + " instead of " + str(declaration["curveId"]),
            })
        matrix = obj.matrix_world
        placements.append({
            "placementId": placement_id,
            "curveId": curve_id,
            "arcLength": float(arc_length) if isinstance(arc_length, (int, float)) else None,
            "objectName": obj.name,
            "location": [float(matrix.translation[0]), float(matrix.translation[1]), float(matrix.translation[2])],
            "matrixRows": matrix_rows(matrix),
            "meshName": obj.data.name if obj.data is not None else None,
            "meshUsers": int(obj.data.users) if obj.data is not None else 0,
            "memberDimensions": measure_member_geometry(obj.data) if obj.data is not None else None,
        })
    placements.sort(key=lambda entry: entry["placementId"])

    mesh_names = sorted({entry["meshName"] for entry in placements if entry["meshName"] is not None})
    shared_users = 0
    shared_name = None
    if len(mesh_names) == 1:
        shared_name = mesh_names[0]
        shared_users = int(bpy.data.meshes[shared_name].users) if shared_name in bpy.data.meshes else 0
    elif len(mesh_names) > 1:
        loss_report["entries"].append({
            "code": "MemberMeshNotShared",
            "severityType": "Error",
            "subjectType": "Placement",
            "subject": declaration["curveId"],
            "message": "the members use " + str(len(mesh_names)) + " mesh data blocks instead of one shared mesh",
        })
    return placements, {
        "count": len(placements),
        "uniqueIdCount": len(seen),
        "sharedMeshName": shared_name,
        "sharedMeshUsers": shared_users,
        "missingIdentityCount": len(loss_report["missingPlacementProperties"]),
    }


# ---------------------------------------------------------------------------------------------
# Readback
# ---------------------------------------------------------------------------------------------


def read(request_path, readback_path):
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise ReadbackFailure("AutoExecutionEnabled", "automatic script execution is enabled; the readback is not independent", stage="Load")
    blend_path = bpy.data.filepath
    if not isinstance(blend_path, str) or blend_path == "":
        raise ReadbackFailure("CorruptBlendFile", "Blender did not open any project", stage="Load")
    if not os.path.isfile(blend_path):
        raise ReadbackFailure("CorruptBlendFile", "the opened project path does not exist", stage="Load")
    if file_format_of(blend_path) == "Unknown":
        raise ReadbackFailure("CorruptBlendFile", "the file does not carry a Blender, zstd or gzip header", stage="Load")
    if len(bpy.data.scenes) == 0:
        raise ReadbackFailure("CorruptBlendFile", "the project carries no scene", stage="Load")

    declaration = load_request(request_path)
    loss_report = {
        "entries": [],
        "missingDeclaredObjects": [],
        "zeroVertexMeshes": [],
        "missingPlacementProperties": [],
    }

    try:
        sweep = measure_sweep(declaration, loss_report)
    except ReadbackFailure:
        raise
    except Exception as error:  # noqa: BLE001 - a measurement failure is evidence, not a crash
        sweep = None
        loss_report["entries"].append({
            "code": "SweepMeasurementFailed",
            "severityType": "Error",
            "subjectType": "Sweep",
            "subject": declaration["curveId"],
            "message": "the sweep could not be measured: " + str(error),
        })

    control_curve = measure_control_curve(declaration, loss_report)
    placements, placement_summary = measure_placements(declaration, loss_report)

    if len(placements) != len(declaration["placements"]):
        loss_report["entries"].append({
            "code": "PlacementCountMismatch",
            "severityType": "Error",
            "subjectType": "Placement",
            "subject": declaration["curveId"],
            "message": "the project carries " + str(len(placements)) + " members instead of " + str(len(declaration["placements"])),
        })

    scene = bpy.context.scene
    document = {
        "readbackVersion": READBACK_VERSION,
        "statusType": "Read",
        "filePath": blend_path,
        "fileBytes": os.path.getsize(blend_path),
        "fileSha256": sha256_file(blend_path),
        "fileFormat": file_format_of(blend_path),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "sceneName": scene.name if scene is not None else None,
        "sceneCount": len(bpy.data.scenes),
        "autoExecutionDisabled": not bool(bpy.context.preferences.filepaths.use_scripts_auto_execute),
        "unit": {
            "unitSystem": scene.unit_settings.system if scene is not None else None,
            "scaleLength": float(scene.unit_settings.scale_length) if scene is not None else None,
        },
        "planDigest": declaration["planDigest"],
        "curveId": declaration["curveId"],
        "nativeManifestStatusType": "Present" if MANIFEST_KEY in (scene.keys() if scene is not None else []) else "Absent",
        "nativeManifest": _manifest_of(scene),
        "sweep": sweep,
        "seam": (sweep or {}).get("seam"),
        "controlCurve": control_curve,
        "placements": placements,
        "placementSummary": placement_summary,
        "objects": [{"name": obj.name, "objectType": obj.type, "dataUsers": int(obj.data.users) if obj.data is not None else 0} for obj in bpy.data.objects],
        "meshDataBlocks": [{"name": mesh.name, "users": int(mesh.users), "vertexCount": len(mesh.vertices)} for mesh in bpy.data.meshes],
        "collectionPaths": sorted(collection.name for collection in bpy.data.collections),
        "lossReport": loss_report,
        "diagnostics": [],
        "measurementDurationMs": int((time.time() - STARTED_AT) * 1000),
        "readAtUtc": utc_now(),
    }
    write_document(readback_path, document)
    print("MAHO_SWEEP_READBACK " + json.dumps({
        "statusType": "Read",
        "curveId": document["curveId"],
        "ringCount": (sweep or {}).get("ringCount"),
        "placementCount": len(placements),
    }, ensure_ascii=False))
    return document


def _manifest_of(scene):
    if scene is None or MANIFEST_KEY not in scene.keys():
        return None
    raw = scene[MANIFEST_KEY]
    if hasattr(raw, "to_dict"):
        try:
            return {key: raw[key] for key in raw.keys()}
        except (AttributeError, TypeError):
            return None
    return None


# ---------------------------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------------------------

STARTED_AT = time.time()


def parse_arguments(argv):
    try:
        separator = argv.index("--")
    except ValueError:
        raise ReadbackFailure("SweepArguments", "the script needs -- <request.json> <readback.json>", stage="Arguments")
    arguments = argv[separator + 1:]
    if len(arguments) != 2:
        raise ReadbackFailure("SweepArguments", "the script needs exactly two arguments", stage="Arguments")
    request_path, readback_path = arguments
    if not os.path.isabs(request_path) or not os.path.isabs(readback_path):
        raise ReadbackFailure("SweepArguments", "both arguments must be absolute paths", stage="Arguments")
    return request_path, readback_path


def main():
    argv = list(sys.argv)
    readback_path = None
    try:
        request_path, readback_path = parse_arguments(argv)
    except ReadbackFailure as failure:
        print("MAHO_SWEEP_READBACK_FAILURE " + json.dumps({"errorType": failure.error_type, "message": str(failure)}, ensure_ascii=False))
        raise
    try:
        read(request_path, readback_path)
    except ReadbackFailure as failure:
        document = {
            "readbackVersion": READBACK_VERSION,
            "statusType": "Failed",
            "errorType": failure.error_type,
            "stage": failure.stage,
            "filePath": bpy.data.filepath,
            "diagnostics": [{"code": failure.error_type, "severityType": "Error", "message": str(failure)}],
            "readAtUtc": utc_now(),
        }
        try:
            write_document(readback_path, document)
        except OSError:
            pass
        print("MAHO_SWEEP_READBACK_FAILURE " + json.dumps({"errorType": failure.error_type, "message": str(failure)}, ensure_ascii=False))
        raise RuntimeError(failure.error_type + ": " + str(failure)) from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        document = {
            "readbackVersion": READBACK_VERSION,
            "statusType": "Failed",
            "errorType": "SweepReadbackCrashed",
            "stage": "Readback",
            "filePath": bpy.data.filepath,
            "diagnostics": [{"code": "SweepReadbackCrashed", "severityType": "Error", "message": str(error)}],
            "traceback": traceback.format_exc(),
            "readAtUtc": utc_now(),
        }
        try:
            write_document(readback_path, document)
        except OSError:
            pass
        print("MAHO_SWEEP_READBACK_FAILURE " + json.dumps({"errorType": "SweepReadbackCrashed", "message": str(error)}, ensure_ascii=False))
        raise


if __name__ == "__main__":
    main()
