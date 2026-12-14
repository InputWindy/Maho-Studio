#!/usr/bin/env python3
# Coverage measurement instrument for a real .blend file.
#
# Started by the visual-review coverage plugin as
#
#   blender --background --factory-startup --disable-autoexec \
#           --python-exit-code 3 --python measure_blend_coverage.py -- \
#           <request.json> <result.json>
#
# Two stages:
#
#   Inventory  open the file once, hash the measurable scene revision (every
#              render-visible mesh's world-space triangles plus every camera's
#              optics), and return the target geometry plus camera poses;
#   Measure    cast one BVHTree.ray_cast per sample point supplied by the caller
#              and report the first hit object, its distance and the sample's
#              distance, per observation.
#
# The scene revision digest is computed here, from the scene, with SHA-256 over an
# exact canonical text encoding (float.hex for every coordinate). It is the only
# authority on "which revision was measured": the caller cannot hand one in.
#
# The script never saves, never edits, never renders and never executes embedded
# scripts (use_scripts=False). It writes exactly one JSON result file.

import hashlib
import json
import os
import sys
import time

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

DIGEST_PREFIX = "sha256:"
FRUSTUM_EPSILON = 1e-9


def fail(code, message):
    sys.stdout.write("MAHO_COVERAGE_ERROR " + json.dumps({"code": code, "message": message}) + "\n")
    sys.stdout.flush()
    sys.exit(3)


def parse_arguments():
    argv = sys.argv
    if "--" not in argv:
        fail("Arguments", "the script needs a request path and a result path after --")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        fail("Arguments", "the script needs exactly a request path and a result path after --")
    return tail[0], tail[1]


def read_request(request_path):
    try:
        with open(request_path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except OSError as error:
        fail("RequestUnreadable", f"the request file could not be read: {error}")
    except json.JSONDecodeError as error:
        fail("RequestInvalid", f"the request file is not valid JSON: {error}")


def write_result(result_path, payload):
    directory = os.path.dirname(result_path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    with open(result_path, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=1)
        handle.write("\n")
    sys.stdout.write("MAHO_COVERAGE_RESULT " + result_path + "\n")
    sys.stdout.flush()


def normalise(vector):
    length = vector.length
    if length <= 0:
        raise ValueError("cannot normalise the zero vector")
    return vector / length


def dot(left, right):
    return left[0] * right[0] + left[1] * right[1] + left[2] * right[2]


def cross(left, right):
    return Vector(
        (
            left[1] * right[2] - left[2] * right[1],
            left[2] * right[0] - left[0] * right[2],
            left[0] * right[1] - left[1] * right[0],
        )
    )


def camera_pose_from_matrix(matrix_world, lens_mm, sensor_width_mm, sensor_height_mm, sensor_fit, clip_start, clip_end):
    location = matrix_world.translation.copy()
    rotation = matrix_world.to_3x3()
    forward = normalise(-(rotation @ Vector((0.0, 0.0, 1.0))))
    up = normalise(rotation @ Vector((0.0, 1.0, 0.0)))
    look_at = location + forward
    return {
        "location": [location.x, location.y, location.z],
        "lookAtPoint": [look_at.x, look_at.y, look_at.z],
        "upVector": [up.x, up.y, up.z],
        "focalLengthMm": lens_mm,
        "sensorWidthMm": sensor_width_mm,
        "sensorHeightMm": sensor_height_mm,
        "sensorFitType": sensor_fit,
        "clipStart": clip_start,
        "clipEnd": clip_end,
    }


def pose_basis(pose):
    location = Vector(pose["location"])
    look_at = Vector(pose["lookAtPoint"])
    up_vector = Vector(pose["upVector"])
    forward = normalise(look_at - location)
    right = normalise(cross(forward, up_vector))
    up = normalise(cross(right, forward))
    return {
        "position": location,
        "forward": forward,
        "right": right,
        "up": up,
        "focalLengthMm": pose["focalLengthMm"],
        "sensorWidthMm": pose["sensorWidthMm"],
        "sensorHeightMm": pose.get("sensorHeightMm", 24.0),
        "sensorFitType": pose["sensorFitType"],
        "clipStart": pose["clipStart"],
        "clipEnd": pose["clipEnd"],
    }


def sensor_half_angles(basis, resolution):
    width = float(resolution["width"])
    height = float(resolution["height"])
    aspect = width / height
    if basis["sensorFitType"] == "HORIZONTAL":
        tan_x = basis["sensorWidthMm"] / 2.0 / basis["focalLengthMm"]
        tan_y = tan_x / aspect
    elif basis["sensorFitType"] == "VERTICAL":
        tan_y = basis["sensorHeightMm"] / 2.0 / basis["focalLengthMm"]
        tan_x = tan_y * aspect
    else:
        fitted = basis["sensorWidthMm"] / 2.0 / basis["focalLengthMm"]
        if width >= height:
            tan_x = fitted
            tan_y = fitted / aspect
        else:
            tan_y = fitted
            tan_x = fitted * aspect
    return tan_x, tan_y


def point_in_frustum(basis, resolution, point):
    relative = point - basis["position"]
    depth = dot(relative, basis["forward"])
    # The kernel's rule is authoritative and is mirrored here: a point exactly on
    # the near or far plane is inside, and the relative epsilon only absorbs
    # round-off in the dot product, never a real distance. Without this the pure
    # path and the Blender path would disagree on a sample that sits on a clip
    # plane, which is precisely the silent divergence this port exists to rule out.
    if depth < basis["clipStart"] - FRUSTUM_EPSILON * max(1.0, basis["clipStart"]):
        return False
    if depth > basis["clipEnd"] + FRUSTUM_EPSILON * max(1.0, basis["clipEnd"]):
        return False
    tan_x, tan_y = sensor_half_angles(basis, resolution)
    horizontal = abs(dot(relative, basis["right"]))
    vertical = abs(dot(relative, basis["up"]))
    return horizontal <= depth * tan_x + FRUSTUM_EPSILON and vertical <= depth * tan_y + FRUSTUM_EPSILON


def evaluated_world_triangles():
    """World-space triangles of every render-visible mesh, grouped per object."""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    objects = sorted(
        [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and not obj.hide_render],
        key=lambda entry: entry.name,
    )
    vertices = []
    polygons = []
    object_names = []
    per_object = {}
    for obj in objects:
        evaluated = obj.evaluated_get(depsgraph)
        try:
            mesh = evaluated.to_mesh()
        except RuntimeError:
            mesh = None
        if mesh is None:
            continue
        try:
            mesh.calc_loop_triangles()
            matrix = obj.matrix_world
            base = len(vertices)
            object_vertices = []
            for vertex in mesh.vertices:
                world = matrix @ vertex.co
                object_vertices.append((world.x, world.y, world.z))
                vertices.append((world.x, world.y, world.z))
            triangle_coordinates = []
            for triangle in mesh.loop_triangles:
                indices = tuple(triangle.vertices)
                polygons.append((base + indices[0], base + indices[1], base + indices[2]))
                object_names.append(obj.name)
                coordinates = []
                for vertex_index in indices:
                    coordinates.extend(object_vertices[vertex_index])
                triangle_coordinates.append(coordinates)
            per_object[obj.name] = {
                "objectName": obj.name,
                "triangleCount": len(triangle_coordinates),
                "triangles": triangle_coordinates,
            }
        finally:
            evaluated.to_mesh_clear()
    return vertices, polygons, object_names, per_object


def object_bounds(triangle_coordinates):
    minimum = [float("inf"), float("inf"), float("inf")]
    maximum = [float("-inf"), float("-inf"), float("-inf")]
    for coordinates in triangle_coordinates:
        for offset in range(3):
            for axis in range(3):
                value = coordinates[offset * 3 + axis]
                minimum[axis] = min(minimum[axis], value)
                maximum[axis] = max(maximum[axis], value)
    return {"min": minimum, "max": maximum}


def scene_revision_digest(per_object, cameras):
    digest = hashlib.sha256()
    digest.update(b"maho-visual-review coverage scene revision 1.0.0\n")
    for name in sorted(per_object.keys()):
        entry = per_object[name]
        digest.update(("object\t" + name + "\t" + str(entry["triangleCount"]) + "\n").encode("utf-8"))
        for coordinates in entry["triangles"]:
            digest.update(("triangle\t" + "\t".join(float(value).hex() for value in coordinates) + "\n").encode("utf-8"))
    for camera_name in sorted(cameras.keys()):
        camera = cameras[camera_name]
        digest.update(("camera\t" + camera_name + "\n").encode("utf-8"))
        for value in camera["matrixWorld"]:
            digest.update((float(value).hex() + "\n").encode("utf-8"))
        for key in ("lensMm", "sensorWidthMm", "sensorHeightMm"):
            digest.update((key + "\t" + float(camera[key]).hex() + "\n").encode("utf-8"))
        digest.update(("fit\t" + camera["sensorFitType"] + "\n").encode("utf-8"))
        digest.update(("clip\t" + float(camera["clipStart"]).hex() + "\t" + float(camera["clipEnd"]).hex() + "\n").encode("utf-8"))
    return DIGEST_PREFIX + digest.hexdigest()


def collect_cameras():
    cameras = {}
    for obj in sorted([entry for entry in bpy.data.objects if entry.type == "CAMERA"], key=lambda entry: entry.name):
        camera = obj.data
        matrix = obj.matrix_world
        matrix_values = []
        for row in matrix:
            matrix_values.extend(float(value) for value in row)
        cameras[obj.name] = {
            "cameraName": obj.name,
            "matrixWorld": matrix_values,
            "lensMm": float(camera.lens),
            "sensorWidthMm": float(camera.sensor_width),
            "sensorHeightMm": float(camera.sensor_height),
            "sensorFitType": str(camera.sensor_fit),
            "clipStart": float(camera.clip_start),
            "clipEnd": float(camera.clip_end),
            "cameraPose": camera_pose_from_matrix(
                matrix,
                float(camera.lens),
                float(camera.sensor_width),
                float(camera.sensor_height),
                str(camera.sensor_fit),
                float(camera.clip_start),
                float(camera.clip_end),
            ),
        }
    return cameras


def open_scene(blend_path):
    if not isinstance(blend_path, str) or not blend_path.lower().endswith(".blend"):
        fail("SourcePath", "the request does not carry a .blend path")
    if not os.path.isfile(blend_path):
        fail("SourceMissing", "the requested .blend file does not exist")
    bpy.ops.wm.open_mainfile(filepath=blend_path, load_ui=False, use_scripts=False)
    opened = os.path.normcase(os.path.realpath(bpy.data.filepath))
    expected = os.path.normcase(os.path.realpath(blend_path))
    if opened != expected:
        fail("SourceOpenFailed", "the opened file is not the requested file")
    if bpy.context.scene is None:
        fail("SourceOpenFailed", "the file has no active scene")


def run_inventory(request):
    open_scene(request["blendPath"])
    started_at = time.monotonic()
    vertices, polygons, object_names, per_object = evaluated_world_triangles()
    cameras = collect_cameras()
    digest = scene_revision_digest(per_object, cameras)
    targets = []
    requested = request.get("targets") or []
    include_triangles = request.get("includeTargetTriangles", True)
    for target in requested:
        target_id = target.get("targetId")
        object_name = target.get("objectName")
        entry = per_object.get(object_name)
        if entry is None:
            targets.append({"targetId": target_id, "objectName": object_name, "found": False, "triangleCount": 0, "bounds": None, "triangles": []})
            continue
        targets.append(
            {
                "targetId": target_id,
                "objectName": object_name,
                "found": True,
                "triangleCount": entry["triangleCount"],
                "bounds": object_bounds(entry["triangles"]),
                "triangles": entry["triangles"] if include_triangles else [],
            }
        )
    return {
        "stageType": "Inventory",
        "statusType": "Completed",
        "sceneRevisionDigest": digest,
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "sceneName": bpy.context.scene.name,
        "meshCount": len(per_object),
        "triangleCount": len(polygons),
        "cameras": list(cameras.values()),
        "targets": targets,
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
    }


def resolve_camera_observations(request, cameras):
    resolved = []
    for observation in request.get("observations") or []:
        observation_id = observation.get("observationId")
        camera_name = observation.get("cameraName")
        declared_pose = observation.get("cameraPose")
        resolution = observation.get("resolution") or {"width": 1, "height": 1}
        if camera_name is not None:
            camera = cameras.get(camera_name)
            if camera is None:
                resolved.append({"observationId": observation_id, "cameraMissing": True})
                continue
            resolved.append(
                {
                    "observationId": observation_id,
                    "cameraMissing": False,
                    "poseSourceType": "Measured",
                    "cameraPose": camera["cameraPose"],
                    "resolution": resolution,
                }
            )
        elif declared_pose is not None:
            resolved.append(
                {
                    "observationId": observation_id,
                    "cameraMissing": False,
                    "poseSourceType": "Declared",
                    "cameraPose": declared_pose,
                    "resolution": resolution,
                }
            )
        else:
            fail("ObservationSource", f"observation {observation_id} has neither a camera name nor a camera pose")
    return resolved


def run_measure(request):
    open_scene(request["blendPath"])
    started_at = time.monotonic()
    vertices, polygons, object_names, per_object = evaluated_world_triangles()
    if not polygons:
        fail("SceneEmpty", "the measured scene contains no render-visible mesh triangles")
    bvh = BVHTree.FromPolygons(vertices, polygons, all_triangles=True, epsilon=0.0)
    cameras = collect_cameras()
    digest = scene_revision_digest(per_object, cameras)
    expected_digest = request.get("sceneRevisionDigest")
    if expected_digest is not None and expected_digest != digest:
        fail("SceneRevisionMismatch", "the scene changed between inventory and measurement")
    tolerance_scale = float(request.get("hitDistanceTolerance", 1e-3))
    targets = request.get("targets") or []
    resolved = resolve_camera_observations(request, cameras)
    observation_results = []
    total_rays = 0
    for observation in resolved:
        if observation.get("cameraMissing") is True:
            observation_results.append(
                {
                    "observationId": observation["observationId"],
                    "cameraMissing": True,
                    "poseSourceType": "Measured",
                    "cameraPose": None,
                    "outcomes": [],
                    "rayCount": 0,
                }
            )
            continue
        basis = pose_basis(observation["cameraPose"])
        resolution = observation["resolution"]
        outcomes = []
        ray_count = 0
        for target in targets:
            target_id = target.get("targetId")
            object_name = target.get("objectName")
            points = target.get("samples") or []
            status_types = []
            first_hit_objects = []
            first_hit_distances = []
            target_distances = []
            for point in points:
                sample = Vector((point[0], point[1], point[2]))
                if not point_in_frustum(basis, resolution, sample):
                    status_types.append("OutsideFrustum")
                    first_hit_objects.append(None)
                    first_hit_distances.append(None)
                    target_distances.append(None)
                    continue
                relative = sample - basis["position"]
                target_distance = relative.length
                if target_distance <= 0:
                    status_types.append("TargetNotHit")
                    first_hit_objects.append(None)
                    first_hit_distances.append(None)
                    target_distances.append(target_distance)
                    continue
                direction = relative / target_distance
                tolerance = tolerance_scale * max(1.0, target_distance)
                location, _normal, triangle_index, distance = bvh.ray_cast(basis["position"], direction, target_distance + tolerance)
                ray_count += 1
                total_rays += 1
                if location is None or triangle_index is None:
                    status_types.append("TargetNotHit")
                    first_hit_objects.append(None)
                    first_hit_distances.append(None)
                    target_distances.append(target_distance)
                    continue
                first_hit_object = object_names[triangle_index]
                if first_hit_object != object_name:
                    status_types.append("Occluded")
                elif distance >= target_distance - tolerance:
                    status_types.append("Visible")
                else:
                    status_types.append("SelfOccluded")
                first_hit_objects.append(first_hit_object)
                first_hit_distances.append(float(distance))
                target_distances.append(float(target_distance))
            outcomes.append(
                {
                    "targetId": target_id,
                    "statusTypes": status_types,
                    "firstHitObjects": first_hit_objects,
                    "firstHitDistances": first_hit_distances,
                    "targetDistances": target_distances,
                }
            )
        observation_results.append(
            {
                "observationId": observation["observationId"],
                "cameraMissing": False,
                "poseSourceType": observation["poseSourceType"],
                "cameraPose": observation["cameraPose"],
                "outcomes": outcomes,
                "rayCount": ray_count,
            }
        )
    return {
        "stageType": "Measure",
        "statusType": "Completed",
        "sceneRevisionDigest": digest,
        "blenderVersion": bpy.app.version_string,
        "hitDistanceTolerance": tolerance_scale,
        "observations": observation_results,
        "rayCount": total_rays,
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
    }


def main():
    request_path, result_path = parse_arguments()
    request = read_request(request_path)
    stage_type = request.get("stageType")
    bpy.context.preferences.filepaths.use_scripts_auto_execute = False
    if stage_type == "Inventory":
        result = run_inventory(request)
    elif stage_type == "Measure":
        result = run_measure(request)
    else:
        fail("RequestInvalid", f"unknown stageType {stage_type!r}")
    write_result(result_path, result)


if __name__ == "__main__":
    main()
