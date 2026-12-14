"""Scatter approved instances onto real support geometry inside Blender.

This script runs in its own isolated process:

    blender --background --factory-startup --disable-autoexec \\
            --python scatter_scene.py -- <request.json> <summary.json>

It receives an already planned candidate table from the JavaScript planner, which
owns the random attribute values. The Python side deliberately re-derives no
random number: it consumes the table, so a native run and a CPU run cannot
disagree about an attribute through two implementations of the same derivation.

What this process really does:

  1. build the declared support surfaces and exclusion meshes, or open a baseline
     project and apply the declared surface edits to it;
  2. build a `mathutils.bvhtree.BVHTree` per support object and perform the
     vertical support probe and the footprint multi-sample test with real
     `ray_cast` queries;
  3. reject a candidate for exactly one of four reasons -- no support, slope over
     the limit, an exclusion volume/footprint intersection, or a clearance
     conflict with an already placed instance -- and record the evidence;
  4. create linked-mesh-data instances in `Scatter/<regionId>` with the stable
     properties `maho_region_id`, `maho_instance_id`, `maho_asset_id`,
     `maho_support_object` and `maho_support_z`;
  5. report the density it actually achieved. A shortfall is reported as
     `DensityTargetUnmet`; it is never filled by ignoring an exclusion, allowing
     an overlap or substituting another asset.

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
from mathutils.bvhtree import BVHTree

SCATTER_VERSION = "1.0.0"
SCATTER_ROOT_COLLECTION = "Scatter"
ENVIRONMENT_COLLECTION = "Environment"
EXCLUSION_COLLECTION = "Exclusions"
PROP_REGION = "maho_region_id"
PROP_INSTANCE = "maho_instance_id"
PROP_ASSET = "maho_asset_id"
PROP_SUPPORT_OBJECT = "maho_support_object"
PROP_SUPPORT_Z = "maho_support_z"
UP_AXIS = "Z"
DOWN = Vector((0.0, 0.0, -1.0))
EPSILON = 1e-9
REJECTION_CODES = ("NoSupport", "SlopeExceeded", "ExclusionVolumeHit", "SpacingOrOverlapConflict")


class ScatterFailure(Exception):
    def __init__(self, error_type, message, stage="Scatter"):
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


def round_floats(values, digits=6):
    return [round(float(value), digits) for value in values]


def require(document, key, stage):
    if key not in document:
        raise ScatterFailure("ScatterRequestInvalid", f"the request is missing {key}", stage=stage)
    return document[key]


def verify_autoexecution_disabled():
    """The isolation guarantee comes from the command line; prove it still holds."""
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise ScatterFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; the invocation must pass --disable-autoexec before any project is opened",
            stage="Environment",
        )


# ---------------------------------------------------------------------------------------------
# Scene preparation
# ---------------------------------------------------------------------------------------------


def clear_scene():
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for mesh in list(bpy.data.meshes):
        bpy.data.meshes.remove(mesh)
    for collection in list(bpy.data.collections):
        bpy.data.collections.remove(collection)
    for camera in list(bpy.data.cameras):
        bpy.data.cameras.remove(camera)
    for light in list(bpy.data.lights):
        bpy.data.lights.remove(light)


def collection_of(name):
    collection = bpy.data.collections.get(name)
    if collection is None:
        collection = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(collection)
    return collection


def create_mesh_object(object_name, vertices, faces, collection):
    mesh = bpy.data.meshes.new(object_name)
    mesh.from_pydata([tuple(vertex) for vertex in vertices], [], [list(face) for face in faces])
    mesh.validate(verbose=False)
    mesh.update()
    obj = bpy.data.objects.new(object_name, mesh)
    collection.objects.link(obj)
    return obj


def create_environment(environment):
    surfaces = require(environment, "surfaces", "Environment")
    exclusions = environment.get("exclusionMeshes", [])
    surface_collection = collection_of(ENVIRONMENT_COLLECTION)
    exclusion_collection = collection_of(EXCLUSION_COLLECTION)
    created = []
    for surface in surfaces:
        created.append(create_mesh_object(surface["objectName"], surface["vertices"], surface["faces"], surface_collection))
    for mesh in exclusions:
        created.append(create_mesh_object(mesh["objectName"], mesh["vertices"], mesh["faces"], exclusion_collection))
    bpy.context.view_layer.update()
    return created


def open_baseline(path):
    if not isinstance(path, str) or not os.path.isfile(path):
        raise ScatterFailure("BaselineMissing", "the declared baseline project is not a readable file", stage="Baseline")
    verify_autoexecution_disabled()
    bpy.ops.wm.open_mainfile(filepath=path)
    bpy.context.view_layer.update()


def remove_previous_scatter():
    """A re-scatter replaces the previous placement instead of accumulating it."""
    root = bpy.data.collections.get(SCATTER_ROOT_COLLECTION)
    if root is None:
        return 0
    removed = 0
    for collection in list(root.children_recursive):
        for obj in list(collection.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
            removed += 1
    for obj in list(root.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
        removed += 1
    for collection in list(root.children_recursive):
        bpy.data.collections.remove(collection)
    bpy.data.collections.remove(root)
    return removed


def faces_in_rect(obj, centre_xy, size_xy):
    """Faces whose centre falls inside a world-space XY rectangle."""
    minimum_x = centre_xy[0] - size_xy[0] / 2.0
    maximum_x = centre_xy[0] + size_xy[0] / 2.0
    minimum_y = centre_xy[1] - size_xy[1] / 2.0
    maximum_y = centre_xy[1] + size_xy[1] / 2.0
    selected = []
    for polygon in obj.data.polygons:
        centre = obj.matrix_world @ polygon.center
        if minimum_x <= centre.x <= maximum_x and minimum_y <= centre.y <= maximum_y:
            selected.append(polygon.index)
    return selected


def apply_surface_edits(edits):
    applied = []
    for edit in edits:
        edit_type = edit.get("editType")
        object_name = edit.get("objectName")
        obj = bpy.data.objects.get(object_name) if isinstance(object_name, str) else None
        if obj is None or obj.type != "MESH":
            raise ScatterFailure(
                "SurfaceEditTargetMissing",
                f"the surface edit names {object_name!r}, which is not a mesh object of this project",
                stage="SurfaceEdit",
            )
        if edit_type == "Raise":
            delta = float(edit["deltaZ"])
            obj.location = obj.location + Vector((0.0, 0.0, delta))
            applied.append({"editType": "Raise", "objectName": object_name, "deltaZ": delta})
        elif edit_type == "Hole":
            centre_xy = [float(value) for value in edit["center"]]
            size_xy = [float(value) for value in edit["size"]]
            face_indices = faces_in_rect(obj, centre_xy, size_xy)
            if not face_indices:
                raise ScatterFailure(
                    "SurfaceEditEmpty",
                    f"the hole under {object_name!r} covers no face; an edit that changes nothing must not be reported as applied",
                    stage="SurfaceEdit",
                )
            mesh = obj.data
            bm = bmesh.new()
            bm.from_mesh(mesh)
            bm.faces.ensure_lookup_table()
            doomed = [bm.faces[index] for index in face_indices]
            bmesh.ops.delete(bm, geom=doomed, context="FACES")
            bm.to_mesh(mesh)
            bm.free()
            mesh.update()
            applied.append({
                "editType": "Hole",
                "objectName": object_name,
                "center": centre_xy,
                "size": size_xy,
                "removedFaceCount": len(face_indices),
            })
        else:
            raise ScatterFailure("SurfaceEditType", f"unknown surface edit type {edit_type!r}", stage="SurfaceEdit")
    bpy.context.view_layer.update()
    return applied


# ---------------------------------------------------------------------------------------------
# Prototype meshes
# ---------------------------------------------------------------------------------------------


def unique_mesh_name(base):
    name = base
    counter = 1
    while name in bpy.data.meshes:
        name = f"{base}-{counter}"
        counter += 1
    return name


def prototype_from_parameters(geometry, mesh_name):
    prototype_type = geometry["prototypeType"]
    parameters = geometry["prototypeParameters"]
    mesh = bpy.data.meshes.new(mesh_name)
    bm = bmesh.new()
    if prototype_type == "Cube":
        bmesh.ops.create_cube(bm, size=float(parameters["size"]))
    elif prototype_type == "Cylinder":
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            cap_tris=False,
            segments=int(parameters["vertices"]),
            radius1=float(parameters["radius"]),
            radius2=float(parameters["radius"]),
            depth=float(parameters["depth"]),
        )
    elif prototype_type == "Cone":
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            cap_tris=False,
            segments=int(parameters["vertices"]),
            radius1=float(parameters["radius"]),
            radius2=0.0,
            depth=float(parameters["depth"]),
        )
    elif prototype_type == "Icosphere":
        bmesh.ops.create_icosphere(bm, subdivisions=int(parameters["subdivisions"]), radius=float(parameters["radius"]))
    else:
        raise ScatterFailure("PrototypeType", f"unknown prototype type {prototype_type!r}", stage="Prototype")
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    return mesh


def prototype_from_library(geometry, mesh_name):
    source = geometry["sourceBlendPath"]
    object_name = geometry["objectName"]
    if not isinstance(source, str) or not os.path.isfile(source):
        raise ScatterFailure("PrototypeBlendMissing", "the declared prototype project is not a readable file", stage="Prototype")
    verify_autoexecution_disabled()
    # `bpy.data.libraries.load` is the datablock API rather than a file-browser
    # operator: it needs no window, no context override and no quoting, and it
    # hands back the loaded object so the failure mode is a named refusal instead
    # of a silently empty directory string.
    try:
        with bpy.data.libraries.load(source, link=False) as (available, requested):
            if object_name not in available.objects:
                raise ScatterFailure(
                    "PrototypeAppendFailed",
                    f"the prototype project does not contain an object named {object_name!r}",
                    stage="Prototype",
                )
            requested.objects = [object_name]
        loaded = [entry for entry in requested.objects if entry is not None]
    except ScatterFailure:
        raise
    except Exception as error:  # noqa: BLE001 - a library that cannot be read is a refusal
        raise ScatterFailure(
            "PrototypeAppendFailed",
            f"the prototype project could not be read: {error}",
            stage="Prototype",
        ) from error
    if not loaded:
        raise ScatterFailure(
            "PrototypeAppendFailed",
            f"the prototype object {object_name!r} could not be loaded from the project",
            stage="Prototype",
        )
    appended = loaded[0]
    if appended.type != "MESH":
        bpy.data.objects.remove(appended, do_unlink=True)
        raise ScatterFailure(
            "PrototypeAppendFailed",
            f"the prototype object {object_name!r} is not a mesh object in the library",
            stage="Prototype",
        )
    mesh = appended.data.copy()
    mesh.name = mesh_name
    library_mesh = appended.data
    bpy.data.objects.remove(appended, do_unlink=True)
    if library_mesh.users == 0:
        bpy.data.meshes.remove(library_mesh)
    return mesh


def rebase_prototype(mesh, declared_height):
    """Put the prototype's base at z = 0 and verify the declared height.

    A scatter instance is placed by its base, so the mesh is rebased once here.
    The declared height is checked against the real geometry: an asset whose
    declared height does not match its bytes would make every later exclusion and
    density report wrong, so it is refused instead.
    """
    if len(mesh.vertices) == 0:
        raise ScatterFailure("PrototypeEmpty", "the prototype mesh has no vertex", stage="Prototype")
    minimum = min(vertex.co.z for vertex in mesh.vertices)
    if abs(minimum) > 1e-9:
        mesh.transform(Matrix.Translation(Vector((0.0, 0.0, -minimum))))
    measured = max(vertex.co.z for vertex in mesh.vertices)
    if abs(measured - float(declared_height)) > 1e-3:
        raise ScatterFailure(
            "PrototypeHeightMismatch",
            f"the prototype measures {measured:.6f} m but the approved asset declares {float(declared_height):.6f} m",
            stage="Prototype",
        )
    mesh.update()
    return measured


def build_prototypes(assets):
    meshes = {}
    for asset in assets:
        asset_id = asset["assetId"]
        digest = asset_id.rsplit(":", 1)[-1]
        base_name = "scatter." + digest[:16]
        mesh_name = unique_mesh_name(base_name)
        geometry = asset["geometry"]
        if geometry["geometryType"] == "Prototype":
            mesh = prototype_from_parameters(geometry, mesh_name)
        else:
            mesh = prototype_from_library(geometry, mesh_name)
        rebase_prototype(mesh, asset["prototypeHeight"])
        meshes[asset_id] = mesh
    return meshes


# ---------------------------------------------------------------------------------------------
# Spatial queries
# ---------------------------------------------------------------------------------------------


def build_surface_index(surface_names):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    index = {}
    for name in surface_names:
        obj = bpy.data.objects.get(name)
        if obj is None or obj.type != "MESH":
            raise ScatterFailure(
                "TargetSurfaceMissing",
                f"the support object {name!r} is not a mesh object of this project; a missing support is never substituted",
                stage="Support",
            )
        index[name] = {"object": obj, "bvh": BVHTree.FromObject(obj, depsgraph)}
    return index


def probe_support(target_names, surface_index, x, y, start_z, max_distance):
    origin = Vector((x, y, start_z))
    end = Vector((x, y, start_z - max_distance))
    best = None
    for name in target_names:
        entry = surface_index[name]
        obj = entry["object"]
        inverse = obj.matrix_world.inverted_safe()
        local_origin = inverse @ origin
        local_end = inverse @ end
        direction = local_end - local_origin
        distance = direction.length
        if distance <= EPSILON:
            continue
        position, normal, polygon_index, hit_distance = entry["bvh"].ray_cast(
            local_origin, direction.normalized(), distance
        )
        if position is None:
            continue
        world_position = obj.matrix_world @ position
        normal_matrix = obj.matrix_world.inverted_safe().transposed().to_3x3()
        world_normal = (normal_matrix @ normal).normalized()
        if world_normal.z < 0.0:
            world_normal = -world_normal
        world_distance = (world_position - origin).length
        if best is None or world_distance < best["distance"] - EPSILON:
            best = {
                "objectName": name,
                "position": world_position,
                "normal": world_normal,
                "distance": world_distance,
                "polygonIndex": polygon_index,
            }
    return best


def slope_degrees(normal):
    clamped = max(-1.0, min(1.0, normal.z))
    return math.degrees(math.acos(clamped))


def footprint_offsets(radius, sample_count):
    offsets = [(0.0, 0.0)]
    for index in range(sample_count):
        angle = 2.0 * math.pi * index / sample_count
        offsets.append((math.cos(angle) * radius, math.sin(angle) * radius))
    return offsets


def distance_to_segment_2d(px, py, ax, ay, bx, by):
    dx = bx - ax
    dy = by - ay
    length_squared = dx * dx + dy * dy
    if length_squared <= EPSILON:
        return math.hypot(px - ax, py - ay)
    t = ((px - ax) * dx + (py - ay) * dy) / length_squared
    t = max(0.0, min(1.0, t))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def point_in_triangle_2d(px, py, triangle):
    ax, ay = triangle[0][0], triangle[0][1]
    bx, by = triangle[1][0], triangle[1][1]
    cx, cy = triangle[2][0], triangle[2][1]
    area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if abs(area) <= EPSILON:
        return False
    sign = -1.0 if area < 0.0 else 1.0
    d1 = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) * sign
    d2 = ((cx - bx) * (py - by) - (px - bx) * (cy - by)) * sign
    d3 = ((ax - cx) * (py - cy) - (px - cx) * (ay - cy)) * sign
    return d1 >= -EPSILON and d2 >= -EPSILON and d3 >= -EPSILON


def distance_to_triangle_2d(px, py, triangle):
    if point_in_triangle_2d(px, py, triangle):
        return 0.0
    ax, ay = triangle[0][0], triangle[0][1]
    bx, by = triangle[1][0], triangle[1][1]
    cx, cy = triangle[2][0], triangle[2][1]
    return min(
        distance_to_segment_2d(px, py, ax, ay, bx, by),
        distance_to_segment_2d(px, py, bx, by, cx, cy),
        distance_to_segment_2d(px, py, cx, cy, ax, ay),
    )


def build_exclusion_index(exclusion_meshes):
    index = {}
    for entry in exclusion_meshes:
        name = entry["objectName"]
        obj = bpy.data.objects.get(name)
        if obj is None or obj.type != "MESH":
            raise ScatterFailure(
                "ExclusionMeshMissing",
                f"the exclusion mesh {name!r} is not a mesh object of this project",
                stage="Exclusion",
            )
        mesh = obj.data
        mesh.calc_loop_triangles()
        matrix = obj.matrix_world
        triangles = []
        minimum_z = float("inf")
        maximum_z = float("-inf")
        for vertex in mesh.vertices:
            world = matrix @ vertex.co
            minimum_z = min(minimum_z, world.z)
            maximum_z = max(maximum_z, world.z)
        for loop_triangle in mesh.loop_triangles:
            triangles.append(tuple((matrix @ mesh.vertices[index].co) for index in loop_triangle.vertices))
        index[name] = {"triangles": triangles, "minZ": minimum_z, "maxZ": maximum_z}
    return index


def exclusion_measure(volume, exclusion_index, x, y):
    volume_type = volume["exclusionType"]
    if volume_type == "AxisAlignedBox":
        minimum = volume["min"]
        maximum = volume["max"]
        dx = max(minimum[0] - x, 0.0, x - maximum[0])
        dy = max(minimum[1] - y, 0.0, y - maximum[1])
        distance = math.hypot(dx, dy)
        return distance, (minimum[2], maximum[2]), distance == 0.0
    if volume_type == "Cylinder":
        base = volume["base"]
        distance = max(0.0, math.hypot(x - base[0], y - base[1]) - float(volume["radius"]))
        return distance, (base[2], base[2] + float(volume["height"])), distance == 0.0
    if volume_type == "Sphere":
        centre = volume["center"]
        distance = max(0.0, math.hypot(x - centre[0], y - centre[1]) - float(volume["radius"]))
        return distance, (centre[2] - float(volume["radius"]), centre[2] + float(volume["radius"])), distance == 0.0
    mesh = exclusion_index.get(volume["objectName"])
    if mesh is None:
        raise ScatterFailure(
            "ExclusionMeshMissing",
            f"the scene environment does not provide exclusion mesh {volume['objectName']!r}",
            stage="Exclusion",
        )
    distance = float("inf")
    for triangle in mesh["triangles"]:
        distance = min(distance, distance_to_triangle_2d(x, y, triangle))
        if distance == 0.0:
            break
    # A mesh exclusion is reported as an intersection, not as "inside": a point on
    # a vertical panel's XY projection has distance zero without being enclosed by
    # a solid.
    return distance, (mesh["minZ"], mesh["maxZ"]), False


def spans_overlap(top, bottom, span):
    return bottom <= span[1] + EPSILON and span[0] <= top + EPSILON


def find_exclusion_hit(region, exclusion_index, x, y, base_z, top_z, radius):
    for volume in region["exclusionVolumes"]:
        distance, span, inside = exclusion_measure(volume, exclusion_index, x, y)
        if not spans_overlap(top_z, base_z, span):
            continue
        if inside:
            return volume, "InsideExclusionVolume", 0.0
        if distance <= radius + EPSILON:
            return volume, "FootprintIntersectsExclusion", distance
    return None


# ---------------------------------------------------------------------------------------------
# Region placement
# ---------------------------------------------------------------------------------------------


def effective_clearance(min_spacing, left_radius, right_radius):
    return max(min_spacing, left_radius + right_radius)


def empty_counts():
    counts = {code: 0 for code in REJECTION_CODES}
    counts["total"] = 0
    return counts


def density_report(region, placed_count):
    size = region["area"]["size"]
    area = float(size[0]) * float(size[1])
    density = region["density"]
    minimum_density = density.get("minimumDensity")
    maximum_density = density.get("maximumDensity")
    minimum_from_density = None if minimum_density is None else int(math.ceil(float(minimum_density) * area - 1e-9))
    maximum_from_density = None if maximum_density is None else int(math.floor(float(maximum_density) * area + 1e-9))
    minimum_count = density.get("minimumCount")
    if minimum_count is None:
        minimum_count = minimum_from_density
    maximum_count = density.get("maximumCount")
    if maximum_count is None:
        maximum_count = maximum_from_density
    target_count = density.get("targetCount")
    required = max(minimum_count or 0, target_count or 0)
    shortfall = max(0, required - placed_count)
    exceeded_by = 0 if maximum_count is None else max(0, placed_count - maximum_count)
    if shortfall > 0:
        status_type = "Unmet"
    elif exceeded_by > 0:
        status_type = "Exceeded"
    else:
        status_type = "Met"
    return {
        "regionId": region["regionId"],
        "areaSquareMeters": area,
        "minimumCount": minimum_count,
        "targetCount": target_count,
        "requiredCount": required,
        "minimumDensity": minimum_density,
        "maximumCount": maximum_count,
        "maximumDensity": maximum_density,
        "achievedDensity": (placed_count / area) if area > 0 else 0.0,
        "placedCount": placed_count,
        "shortfall": shortfall,
        "exceededBy": exceeded_by,
        "statusType": status_type,
    }


def create_instance(candidate, asset, support, meshes, region_collection):
    mesh = meshes[asset["assetId"]]
    obj = bpy.data.objects.new(candidate["objectName"], mesh)
    region_collection.objects.link(obj)
    attributes = candidate["attributes"]
    x, y = float(candidate["position"][0]), float(candidate["position"][1])
    base_z = float(support["position"].z)
    scale = float(attributes["scale"])
    obj.location = (x, y, base_z)
    obj.rotation_mode = "XYZ"
    obj.rotation_euler = (
        math.radians(float(attributes["pitchDeg"])),
        math.radians(float(attributes["rollDeg"])),
        math.radians(float(attributes["yawDeg"])),
    )
    obj.scale = (scale, scale, scale)
    obj[PROP_REGION] = candidate["regionId"]
    obj[PROP_INSTANCE] = candidate["instanceId"]
    obj[PROP_ASSET] = asset["assetId"]
    obj[PROP_SUPPORT_OBJECT] = support["objectName"]
    obj[PROP_SUPPORT_Z] = base_z
    return obj


def scatter_region(region, candidates, assets, meshes, surface_index, exclusion_index, region_collection):
    counts = empty_counts()
    detail_counts = {}
    rejections = []
    accepted = []
    placed = []

    def record(candidate, code, detail_type, message, extra):
        counts[code] += 1
        counts["total"] += 1
        detail_counts[detail_type] = detail_counts.get(detail_type, 0) + 1
        entry = {
            "regionId": region["regionId"],
            "instanceId": candidate["instanceId"],
            "code": code,
            "detailType": detail_type,
            "message": message,
        }
        entry.update(extra)
        rejections.append(entry)

    considered = list(candidates)
    if region["candidateRule"]["ruleType"] == "PoissonDisk":
        admitted = []
        kept = []
        for candidate in considered:
            x, y = float(candidate["position"][0]), float(candidate["position"][1])
            conflict = None
            for other in admitted:
                clearance = effective_clearance(
                    float(region["minSpacing"]),
                    float(candidate["footprintRadius"]),
                    float(other["footprintRadius"]),
                )
                distance = math.hypot(x - float(other["position"][0]), y - float(other["position"][1]))
                if distance < clearance - EPSILON:
                    conflict = (other, clearance, distance)
                    break
            if conflict is not None:
                record(
                    candidate,
                    "SpacingOrOverlapConflict",
                    "CandidateThinning",
                    f"the candidate is {conflict[2]:.6f} m from the admitted candidate {conflict[0]['instanceId']}, below the {conflict[1]:.6f} m clearance",
                    {
                        "conflictInstanceId": conflict[0]["instanceId"],
                        "distance": conflict[2],
                        "clearance": conflict[1],
                    },
                )
                continue
            admitted.append(candidate)
            kept.append(candidate)
        considered = kept

    start_z = float(region["supportProbe"]["startZ"])
    max_distance = float(region["supportProbe"]["maxDistance"])
    max_slope = float(region["maxSlopeDeg"])
    tolerance = float(region["supportTolerance"])
    min_spacing = float(region["minSpacing"])
    sample_count = int(region["footprintSampleCount"])
    target_names = list(region["targetSurfaces"])

    for candidate in considered:
        asset = assets[candidate["assetId"]]
        radius = float(asset["footprintRadius"])
        x, y = float(candidate["position"][0]), float(candidate["position"][1])
        offsets = footprint_offsets(radius, sample_count)
        centre = probe_support(target_names, surface_index, x, y, start_z, max_distance)
        if centre is None:
            record(
                candidate,
                "NoSupport",
                "NoSurfaceUnderFootprint",
                f"no support surface was hit under the candidate centre ({x:.6f}, {y:.6f})",
                {"position": [x, y]},
            )
            continue
        sample_hits = []
        missing = None
        for offset_x, offset_y in offsets:
            hit = probe_support(target_names, surface_index, x + offset_x, y + offset_y, start_z, max_distance)
            if hit is None:
                missing = [x + offset_x, y + offset_y]
                break
            sample_hits.append(hit)
        if missing is not None:
            record(
                candidate,
                "NoSupport",
                "FootprintSampleMissed",
                f"the footprint of radius {radius} m has no support at ({missing[0]:.6f}, {missing[1]:.6f}); the instance would overhang",
                {"position": [x, y], "footprintRadius": radius, "missingSample": missing},
            )
            continue
        slope = slope_degrees(centre["normal"])
        if slope > max_slope + 1e-9:
            record(
                candidate,
                "SlopeExceeded",
                "NormalSlopeExceeded",
                f"the support normal is {slope:.3f}° from vertical, above the {max_slope}° limit",
                {"position": [x, y], "slopeDeg": slope, "maxSlopeDeg": max_slope},
            )
            continue
        base_z = float(centre["position"].z)
        spread = max(abs(float(hit["position"].z) - base_z) for hit in sample_hits)
        if spread > tolerance + 1e-9:
            record(
                candidate,
                "NoSupport",
                "SupportSpreadExceeded",
                f"the footprint sample heights span {spread:.6f} m, above the {tolerance} m support tolerance",
                {"position": [x, y], "footprintSpread": spread, "supportTolerance": tolerance},
            )
            continue
        height = float(asset["prototypeHeight"]) * float(candidate["attributes"]["scale"])
        exclusion = find_exclusion_hit(region, exclusion_index, x, y, base_z, base_z + height, radius)
        if exclusion is not None:
            volume, detail_type, distance = exclusion
            label = volume.get("objectName") or volume["exclusionType"]
            record(
                candidate,
                "ExclusionVolumeHit",
                detail_type,
                f"the instance footprint meets exclusion {volume['exclusionType']} {label}",
                {"position": [x, y], "exclusionType": volume["exclusionType"], "exclusionDistance": distance},
            )
            continue
        conflict = None
        for other in placed:
            clearance = effective_clearance(min_spacing, radius, float(other["footprintRadius"]))
            distance = math.hypot(x - float(other["position"][0]), y - float(other["position"][1]))
            if distance < clearance - EPSILON:
                conflict = (other, clearance, distance)
                break
        if conflict is not None:
            record(
                candidate,
                "SpacingOrOverlapConflict",
                "PlacedInstanceConflict",
                f"the instance is {conflict[2]:.6f} m from {conflict[0]['instanceId']}, below the {conflict[1]:.6f} m clearance",
                {
                    "position": [x, y],
                    "conflictInstanceId": conflict[0]["instanceId"],
                    "distance": conflict[2],
                    "clearance": conflict[1],
                },
            )
            continue

        create_instance(candidate, asset, centre, meshes, region_collection)
        placed.append(candidate)
        attributes = candidate["attributes"]
        accepted.append({
            "regionId": region["regionId"],
            "instanceId": candidate["instanceId"],
            "objectName": candidate["objectName"],
            "assetId": asset["assetId"],
            "collectionPath": f"{SCATTER_ROOT_COLLECTION}/{region['regionId']}",
            "translation": [
                round(x, 6),
                round(y, 6),
                round(base_z, 6),
            ],
            "rotationDeg": [
                round(float(attributes["pitchDeg"]), 6),
                round(float(attributes["rollDeg"]), 6),
                round(float(attributes["yawDeg"]), 6),
            ],
            "scale": [round(float(attributes["scale"]), 6)] * 3,
            "supportObject": centre["objectName"],
            "supportZ": round(base_z, 6),
            "supportNormal": round_floats(centre["normal"]),
            "slopeDeg": round(slope, 6),
            "footprintSpread": round(spread, 6),
            "hitPoint": round_floats(centre["position"]),
        })

    return {
        "regionId": region["regionId"],
        "candidateCount": len(candidates),
        "consideredCount": len(considered),
        "placedCount": len(accepted),
        "rejectionCounts": counts,
        "rejectionDetailCounts": detail_counts,
        "rejections": rejections,
        "instances": accepted,
        "densityReport": density_report(region, len(accepted)),
    }


# ---------------------------------------------------------------------------------------------
# Request handling
# ---------------------------------------------------------------------------------------------


def parse_arguments(argv):
    if "--" not in argv:
        raise ScatterFailure("ScatterArguments", "expected <request.json> <summary.json> after a -- separator", stage="Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        raise ScatterFailure("ScatterArguments", "expected exactly two paths after --: the request and the summary", stage="Arguments")
    return tail[0], tail[1]


def region_collections(region_ids):
    """Create `Scatter/<regionId>`; a previous placement was removed already."""
    root = collection_of(SCATTER_ROOT_COLLECTION)
    collections = {}
    for region_id in region_ids:
        collection = bpy.data.collections.new(region_id)
        root.children.link(collection)
        collections[region_id] = collection
    return root, collections


def collect_collections(root):
    entries = []

    def visit(collection, parent_path):
        path = collection.name if parent_path is None else f"{parent_path}/{collection.name}"
        entries.append({"name": collection.name, "path": path, "objectCount": len(collection.objects)})
        for child in collection.children:
            visit(child, path)

    visit(root, None)
    return entries


def run(request_path, summary_path):
    started_at = time.monotonic()
    started_utc = utc_now()
    verify_autoexecution_disabled()
    with open(request_path, "r", encoding="utf-8") as handle:
        request = json.load(handle)

    target_path = require(request, "targetPath", "Request")
    baseline_path = request.get("baselineBlendPath")
    environment = require(request, "environment", "Request")
    regions = require(request, "regions", "Request")
    assets = require(request, "assets", "Request")
    candidates = require(request, "candidates", "Request")
    surface_edits = request.get("surfaceEdits", [])

    clear_scene()
    applied_edits = []
    if isinstance(baseline_path, str) and baseline_path:
        open_baseline(baseline_path)
        remove_previous_scatter()
        if surface_edits:
            applied_edits = apply_surface_edits(surface_edits)
    else:
        create_environment(environment)

    asset_by_id = {asset["assetId"]: asset for asset in assets}
    meshes = build_prototypes(assets)

    surface_names = sorted({name for region in regions for name in region["targetSurfaces"]})
    surface_index = build_surface_index(surface_names)
    exclusion_index = build_exclusion_index(environment.get("exclusionMeshes", []))

    root, collections = region_collections([region["regionId"] for region in regions])

    by_region = {}
    for candidate in candidates:
        by_region.setdefault(candidate["regionId"], []).append(candidate)

    region_results = []
    for region in regions:
        region_candidates = sorted(by_region.get(region["regionId"], []), key=lambda entry: entry["instanceId"])
        region_results.append(
            scatter_region(
                region,
                region_candidates,
                asset_by_id,
                meshes,
                surface_index,
                exclusion_index,
                collections[region["regionId"]],
            )
        )

    bpy.context.view_layer.update()

    target_directory = os.path.dirname(target_path)
    if target_directory and not os.path.isdir(target_directory):
        os.makedirs(target_directory, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=target_path, check_existing=False, compress=False)

    instances = [instance for result in region_results for instance in result["instances"]]
    asset_usage = {}
    for instance in instances:
        asset_usage[instance["assetId"]] = asset_usage.get(instance["assetId"], 0) + 1
    shared_meshes = []
    for asset_id, mesh in meshes.items():
        shared_meshes.append({
            "assetId": asset_id,
            "meshDataName": mesh.name,
            "users": mesh.users,
            "instanceCount": asset_usage.get(asset_id, 0),
        })
    for result in region_results:
        for entry in result["instances"]:
            for shared in shared_meshes:
                if shared["assetId"] == entry["assetId"]:
                    entry["meshDataName"] = shared["meshDataName"]

    summary = {
        "summaryVersion": SCATTER_VERSION,
        "statusType": "Built",
        "errorType": None,
        "stage": None,
        "startedAtUtc": started_utc,
        "completedAtUtc": utc_now(),
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "coordinateConvention": {"upAxis": UP_AXIS, "forwardAxis": "-Y"},
        "specDigest": request.get("specDigest"),
        "planDigest": request.get("planDigest"),
        "targetPath": target_path,
        "targetBytes": os.path.getsize(target_path),
        "targetSha256": sha256_file(target_path),
        "baselineBlendPath": baseline_path if isinstance(baseline_path, str) else None,
        "surfaceEdits": applied_edits,
        "collections": collect_collections(root),
        "sharedMeshData": shared_meshes,
        "regions": region_results,
        "instances": instances,
        "counts": {
            "regions": len(regions),
            "candidates": len(candidates),
            "instances": len(instances),
            "objects": len(bpy.data.objects),
            "meshes": len(bpy.data.meshes),
            "collections": len(bpy.data.collections),
        },
        "diagnostics": [],
    }
    for result in region_results:
        report = result["densityReport"]
        if report["statusType"] == "Unmet":
            summary["diagnostics"].append({
                "code": "DensityTargetUnmet",
                "severityType": "Error",
                "message": (
                    f"region {result['regionId']} placed {report['placedCount']} instance(s), "
                    f"{report['shortfall']} short of the {report['requiredCount']} required; "
                    "the shortfall is reported instead of being filled"
                ),
            })
        elif report["statusType"] == "Exceeded":
            summary["diagnostics"].append({
                "code": "DensityTargetExceeded",
                "severityType": "Error",
                "message": (
                    f"region {result['regionId']} placed {report['placedCount']} instance(s), "
                    f"{report['exceededBy']} above the declared maximum {report['maximumCount']}; "
                    "the over-shoot is reported instead of silently thinning the placement"
                ),
            })
    write_document(summary_path, summary)
    print("MAHO_SCATTER_DONE " + json.dumps({
        "statusType": "Built",
        "instances": len(instances),
        "regions": len(region_results),
        "targetBytes": summary["targetBytes"],
    }, ensure_ascii=False))
    return summary


def main():
    argv = list(sys.argv)
    try:
        request_path, summary_path = parse_arguments(argv)
    except ScatterFailure as failure:
        print("MAHO_SCATTER_FAILURE " + json.dumps({"errorType": failure.error_type, "message": str(failure)}, ensure_ascii=False))
        raise
    try:
        run(request_path, summary_path)
    except ScatterFailure as failure:
        document = {
            "summaryVersion": SCATTER_VERSION,
            "statusType": "Failed",
            "errorType": failure.error_type,
            "stage": failure.stage,
            "diagnostics": [{"code": failure.error_type, "severityType": "Error", "message": str(failure)}],
            "completedAtUtc": utc_now(),
        }
        try:
            write_document(summary_path, document)
        except OSError:
            pass
        print("MAHO_SCATTER_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False))
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        document = {
            "summaryVersion": SCATTER_VERSION,
            "statusType": "Failed",
            "errorType": "ScatterCrashed",
            "stage": "Scatter",
            "diagnostics": [{"code": "ScatterCrashed", "severityType": "Error", "message": str(error)}],
            "traceback": traceback.format_exc(),
            "completedAtUtc": utc_now(),
        }
        try:
            write_document(summary_path, document)
        except OSError:
            pass
        print("MAHO_SCATTER_FAILURE " + json.dumps({"errorType": "ScatterCrashed", "message": str(error)}, ensure_ascii=False))
        raise


if __name__ == "__main__":
    main()
