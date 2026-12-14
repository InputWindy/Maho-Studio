"""Read back a Blender project in a brand new process and report what is really there.

This script is executed by a second, independent Blender process:

    blender --background --factory-startup --disable-autoexec \\
            <target.blend> --python readback_scene.py -- <readback.json>

The whole point is independence: the build process may claim anything, this process
opens the saved bytes with automatic script execution disabled and enumerates the
file it actually found. It is strictly read only: nothing is modified, saved or
packed.

A file that cannot be opened is reported as `CorruptBlendFile` and the process exits
non zero. Enumeration never interprets a partially loaded project as a success: a
project whose path is not the one Blender opened, or whose datablocks are missing,
produces a loss report that the comparator turns into a failed verification.

Nothing in this file names a production scene.
"""

import hashlib
import json
import os
import sys
import time
import traceback
from datetime import datetime, timezone

import bpy
from mathutils import Vector

READBACK_VERSION = "1.0.0"
MANIFEST_KEY = "maho_scene_manifest"
UP_AXIS = "Z"
FORWARD_AXIS = "-Y"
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


def round_floats(values, digits=6):
    return [round(float(value), digits) for value in values]


def as_text(value):
    """Blender exposes some build metadata as bytes; the document is UTF-8 JSON."""
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace").rstrip("\u0000")
    return str(value)


def matrix_rows(matrix):
    return [[round(float(value), 9) for value in row] for row in matrix]


def describe_mesh(mesh):
    return {
        "vertexCount": len(mesh.vertices),
        "edgeCount": len(mesh.edges),
        "polygonCount": len(mesh.polygons),
        "loopCount": len(mesh.loops),
    }


def world_bound_box(obj):
    if obj.type != "MESH" or len(obj.bound_box) == 0:
        return None
    corners = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
    minimum = [min(corner[axis] for corner in corners) for axis in range(3)]
    maximum = [max(corner[axis] for corner in corners) for axis in range(3)]
    return {"min": round_floats(minimum), "max": round_floats(maximum)}


_COLLECTION_PATHS = {}


def index_collection_paths(root):
    """Map every scene-reachable collection name to its full path.

    Walked once from the master collection, because a collection can be linked
    below several parents in Blender's data model even though a project this
    pipeline builds links each one exactly once.
    """
    _COLLECTION_PATHS.clear()

    def visit(collection, parent_path):
        path = collection.name if parent_path is None else f"{parent_path}/{collection.name}"
        _COLLECTION_PATHS.setdefault(collection.name, path)
        for child in collection.children:
            visit(child, path)

    visit(root, None)


def collection_path_of(collection):
    return _COLLECTION_PATHS.get(collection.name, collection.name)


def collection_paths_of(obj):
    return sorted({collection_path_of(collection) for collection in obj.users_collection})


def walk_collections(root):
    entries = []

    def visit(collection, parent_path, relative_parent, depth):
        path = collection.name if parent_path is None else f"{parent_path}/{collection.name}"
        # The master collection is a scene member, not a declared one, so every
        # collection also reports its path relative to the master. A declaration
        # is written against that relative path and is never confused by the
        # master's own name.
        relative_path = "" if relative_parent is None and depth == 0 else (
            collection.name if relative_parent == "" else f"{relative_parent}/{collection.name}"
        )
        entries.append(
            {
                "name": collection.name,
                "path": path,
                "parentPath": parent_path,
                "relativePath": relative_path,
                "relativeParentPath": None if relative_parent is None else (relative_parent or None),
                "depth": depth,
                "childPaths": [],
                "relativeChildPaths": [],
                "objectNames": sorted(obj.name for obj in collection.objects),
                "objectCount": len(collection.objects),
                "hideViewport": bool(collection.hide_viewport),
                "hideRender": bool(collection.hide_render),
                "instanceOffset": round_floats(collection.instance_offset[:]),
            }
        )
        for child in collection.children:
            visit(child, path, relative_path, depth + 1)

    visit(root, None, None, 0)
    by_path = {entry["path"]: entry for entry in entries}
    for entry in entries:
        if entry["parentPath"] is not None:
            by_path[entry["parentPath"]]["childPaths"].append(entry["path"])
    for entry in entries:
        if entry["relativeParentPath"] is not None:
            by_path[entry["parentPath"]]["relativeChildPaths"].append(entry["relativePath"])
    for entry in entries:
        entry["childPaths"].sort()
        entry["relativeChildPaths"].sort()
    return sorted(entries, key=lambda entry: entry["path"])


def describe_object(obj):
    data = obj.data
    mesh = None
    shared_with = []
    if obj.type == "MESH" and data is not None:
        mesh = describe_mesh(data)
        shared_with = sorted(candidate.name for candidate in bpy.data.objects if candidate is not obj and candidate.data is data)
        mesh["materialNames"] = [slot.material.name for slot in obj.material_slots if slot.material is not None]
        mesh["sharedWithObjectNames"] = shared_with
    instance_collection = None
    if obj.instance_type == "COLLECTION" and obj.instance_collection is not None:
        instance_collection = collection_path_of(obj.instance_collection)
    return {
        "name": obj.name,
        "objectType": obj.type,
        "collectionPaths": collection_paths_of(obj),
        "dataName": data.name if data is not None else None,
        "dataBlockType": data.bl_rna.identifier if data is not None else None,
        "dataUsers": data.users if data is not None else 0,
        "location": round_floats(obj.location),
        "rotationEuler": round_floats(obj.rotation_euler),
        "rotationMode": obj.rotation_mode,
        "scale": round_floats(obj.scale),
        "worldMatrix": matrix_rows(obj.matrix_world),
        "boundBox": world_bound_box(obj),
        "instanceType": obj.instance_type or "NONE",
        "instanceCollectionPath": instance_collection,
        "hideViewport": bool(obj.hide_viewport),
        "hideRender": bool(obj.hide_render),
        "mesh": mesh,
    }


def describe_camera(obj):
    camera = obj.data
    return {
        "name": obj.name,
        "objectName": obj.name,
        "dataName": camera.name,
        "collectionPaths": collection_paths_of(obj),
        "lensMm": round(float(camera.lens), 6),
        "sensorWidthMm": round(float(camera.sensor_width), 6),
        "sensorHeightMm": round(float(camera.sensor_height), 6),
        "sensorFitType": camera.sensor_fit,
        "clipStart": round(float(camera.clip_start), 6),
        "clipEnd": round(float(camera.clip_end), 6),
        "location": round_floats(obj.location),
        "rotationEuler": round_floats(obj.rotation_euler),
        "worldMatrix": matrix_rows(obj.matrix_world),
        "isActiveSceneCamera": obj.name == (bpy.context.scene.camera.name if bpy.context.scene.camera is not None else None),
    }


def packed_summary(image):
    packed = image.packed_file
    if packed is None:
        return None
    data = packed.data
    raw = bytes(data) if isinstance(data, (bytes, bytearray)) else str(data).encode("latin-1")
    return {"bytes": len(raw), "sha256": "sha256:" + hashlib.sha256(raw).hexdigest()}


def image_missing(image):
    if image.packed_file is not None:
        return False
    if image.source != "FILE":
        return False
    absolute = bpy.path.abspath(image.filepath)
    if not absolute:
        return True
    return not os.path.isfile(absolute)


def describe_image(image):
    absolute = bpy.path.abspath(image.filepath) if image.filepath else None
    packed = packed_summary(image)
    missing = image_missing(image)
    return {
        "name": image.name,
        "sourceType": image.source,
        "filePath": image.filepath,
        "absolutePath": absolute,
        "packed": packed is not None,
        "packedBytes": packed["bytes"] if packed else 0,
        "packedSha256": packed["sha256"] if packed else None,
        "missing": bool(missing),
        "width": int(image.size[0]),
        "height": int(image.size[1]),
        "channels": int(image.channels),
        "colorSpaceType": image.colorspace_settings.name,
        "hasData": bool(image.has_data),
    }


def describe_material(material):
    textures = []
    node_names = []
    principled_summary = None
    if material.use_nodes and material.node_tree is not None:
        for node in material.node_tree.nodes:
            node_names.append(node.name)
            if node.type == "BSDF_PRINCIPLED":
                principled_summary = {
                    "baseColor": round_floats(node.inputs["Base Color"].default_value[:]),
                    "metallic": round(float(node.inputs["Metallic"].default_value), 6),
                    "roughness": round(float(node.inputs["Roughness"].default_value), 6),
                    "emissionColor": round_floats(node.inputs["Emission Color"].default_value[:]),
                    "emissionStrength": round(float(node.inputs["Emission Strength"].default_value), 6),
                    "baseColorLinked": bool(node.inputs["Base Color"].is_linked),
                }
            if node.type == "TEX_IMAGE":
                image = node.image
                textures.append(
                    {
                        "nodeName": node.name,
                        "imageName": image.name if image is not None else None,
                        "imageFilePath": image.filepath if image is not None else None,
                        "packed": bool(image is not None and image.packed_file is not None),
                        "packedBytes": (packed_summary(image) or {}).get("bytes", 0) if image is not None else 0,
                        "packedSha256": (packed_summary(image) or {}).get("sha256") if image is not None else None,
                        "colorSpaceType": image.colorspace_settings.name if image is not None else None,
                        "missing": bool(image is not None and image_missing(image)),
                    }
                )
    return {
        "name": material.name,
        "users": material.users,
        "useNodes": bool(material.use_nodes),
        "nodeNames": node_names,
        "principled": principled_summary,
        "textures": textures,
    }


def describe_libraries():
    libraries = []
    for library in bpy.data.libraries:
        absolute = bpy.path.abspath(library.filepath) if library.filepath else None
        libraries.append(
            {
                "name": library.name,
                "filePath": library.filepath,
                "absolutePath": absolute,
                "missing": bool(absolute is None or not os.path.isfile(absolute)),
            }
        )
    return libraries


def describe_render(scene):
    preferences = None
    addon = bpy.context.preferences.addons.get("cycles")
    devices = []
    available_types = []
    compute_device_type = None
    if addon is not None:
        try:
            preferences = addon.preferences
            compute_device_type = preferences.compute_device_type
            preferences.refresh_devices()
            for device in preferences.devices:
                devices.append({"name": device.name, "deviceType": device.type, "enabled": bool(device.use)})
            available_types = sorted({device["deviceType"] for device in devices})
        except Exception as error:  # noqa: BLE001 - a broken device database is evidence, not a crash
            devices = []
            available_types = []
            compute_device_type = f"Unavailable({error})"
    cycles_device = None
    cycles_samples = None
    if getattr(scene, "cycles", None) is not None:
        try:
            cycles_device = scene.cycles.device
            cycles_samples = int(scene.cycles.samples)
        except Exception:  # noqa: BLE001 - the cycles property may be absent for a foreign engine
            cycles_device = None
    return {
        "engineType": scene.render.engine,
        "cyclesDevice": cycles_device,
        "cyclesSamples": cycles_samples,
        "eeveeSamples": int(scene.eevee.taa_render_samples) if getattr(scene, "eevee", None) is not None else None,
        "computeDeviceType": compute_device_type,
        "availableDeviceTypes": available_types,
        "availableDevices": devices,
        "resolutionX": int(scene.render.resolution_x),
        "resolutionY": int(scene.render.resolution_y),
        "resolutionPercent": int(scene.render.resolution_percentage),
        "filmTransparent": bool(scene.render.film_transparent),
    }


def read_native_manifest(scene):
    raw = scene.get(MANIFEST_KEY)
    if raw is None:
        return "Absent", None
    if not isinstance(raw, str):
        return "Malformed", None
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return "Malformed", None
    if not isinstance(parsed, dict):
        return "Malformed", None
    return "Present", parsed


def build_loss_report(collections, objects, cameras, images, materials, libraries):
    entries = []
    missing_texture_names = []
    missing_library_paths = []
    zero_vertex_mesh_names = []
    invalid_camera_names = []

    for image in images:
        if image["missing"]:
            missing_texture_names.append(image["name"])
            entries.append(
                {
                    "code": "MissingTextureDependency",
                    "severityType": "Error",
                    "subjectType": "Image",
                    "subject": image["name"],
                    "message": f"the texture {image['name']} is not packed and its file is missing",
                }
            )
    for library in libraries:
        if library["missing"]:
            missing_library_paths.append(library["filePath"] or library["name"])
            entries.append(
                {
                    "code": "MissingLibraryDependency",
                    "severityType": "Error",
                    "subjectType": "Library",
                    "subject": library["name"],
                    "message": f"the linked library {library['name']} is missing",
                }
            )
    for obj in objects:
        if obj["objectType"] != "MESH" or obj["mesh"] is None:
            continue
        if obj["mesh"]["vertexCount"] == 0:
            zero_vertex_mesh_names.append(obj["name"])
            entries.append(
                {
                    "code": "DegenerateMesh",
                    "severityType": "Error",
                    "subjectType": "Object",
                    "subject": obj["name"],
                    "message": f"the mesh object {obj['name']} has no vertices",
                }
            )
    for camera in cameras:
        invalid = camera["lensMm"] <= 0 or camera["clipEnd"] <= camera["clipStart"] or camera["sensorWidthMm"] <= 0
        if invalid:
            invalid_camera_names.append(camera["name"])
            entries.append(
                {
                    "code": "InvalidCamera",
                    "severityType": "Error",
                    "subjectType": "Camera",
                    "subject": camera["name"],
                    "message": f"the camera {camera['name']} has an invalid lens or clipping range",
                }
            )
    reachable = {collection["name"] for collection in collections}
    for orphan in sorted({collection.name for collection in bpy.data.collections} - reachable):
        entries.append(
            {
                "code": "UnlinkedCollection",
                "severityType": "Warning",
                "subjectType": "Collection",
                "subject": orphan,
                "message": f"the collection {orphan} exists in the project but is not linked into the scene",
            }
        )
    for material in materials:
        if not material["useNodes"]:
            entries.append(
                {
                    "code": "MaterialWithoutNodes",
                    "severityType": "Warning",
                    "subjectType": "Material",
                    "subject": material["name"],
                    "message": f"the material {material['name']} has no node tree",
                }
            )
    if len(cameras) == 0:
        entries.append(
            {
                "code": "ProjectWithoutCamera",
                "severityType": "Warning",
                "subjectType": "Project",
                "subject": "cameras",
                "message": "the project has no camera, so it cannot be rendered as it stands",
            }
        )
    return {
        "entries": entries,
        "missingTextureNames": missing_texture_names,
        "missingLibraryPaths": missing_library_paths,
        "zeroVertexMeshNames": zero_vertex_mesh_names,
        "invalidCameraNames": invalid_camera_names,
    }


def parse_arguments(argv):
    if "--" not in argv:
        raise ReadbackFailure("ReadbackArguments", "expected <readback.json> after a -- separator", stage="Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 1:
        raise ReadbackFailure("ReadbackArguments", "expected exactly one path after --: the readback document", stage="Arguments")
    return tail[0]


def run(output_path):
    started_at = time.monotonic()
    started_utc = utc_now()
    # The project has already been opened by Blender at this point; the flag that
    # made that safe is on the command line before the project argument. Asserting
    # the resulting preference keeps a differently assembled invocation from being
    # accepted as an independent read.
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise ReadbackFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; a readback must be started with --disable-autoexec before the project argument",
            stage="Open",
        )
    file_path = bpy.data.filepath
    if not file_path:
        raise ReadbackFailure(
            "CorruptBlendFile",
            "Blender did not open a project: the requested file could not be read (the file is corrupt, truncated or not a Blender project)",
            stage="Open",
        )
    if not os.path.isfile(file_path):
        raise ReadbackFailure("CorruptBlendFile", "the opened project path no longer exists on disk", stage="Open")
    file_format = file_format_of(file_path)
    if file_format == "Unknown":
        raise ReadbackFailure("CorruptBlendFile", "the opened project does not carry a Blender file header", stage="Open")
    scene = bpy.context.scene
    if scene is None:
        raise ReadbackFailure("CorruptBlendFile", "the opened project has no scene", stage="Open")

    manifest_status, manifest = read_native_manifest(scene)
    index_collection_paths(scene.collection)
    collections = walk_collections(scene.collection)
    objects = sorted((describe_object(obj) for obj in bpy.data.objects), key=lambda entry: entry["name"])
    camera_objects = [obj for obj in bpy.data.objects if obj.type == "CAMERA"]
    cameras = sorted((describe_camera(obj) for obj in camera_objects), key=lambda entry: entry["name"])
    images = sorted((describe_image(image) for image in bpy.data.images), key=lambda entry: entry["name"])
    materials = sorted((describe_material(material) for material in bpy.data.materials), key=lambda entry: entry["name"])
    libraries = describe_libraries()
    mesh_blocks = sorted(
        (
            {
                "name": mesh.name,
                "users": mesh.users,
                "vertexCount": len(mesh.vertices),
                "polygonCount": len(mesh.polygons),
                "objectNames": sorted(obj.name for obj in bpy.data.objects if obj.data is mesh),
            }
            for mesh in bpy.data.meshes
        ),
        key=lambda entry: entry["name"],
    )
    loss = build_loss_report(collections, objects, cameras, images, materials, libraries)
    render = describe_render(scene)
    if manifest is not None:
        required = manifest.get("requiredDeviceType")
        verified = manifest.get("requiredDeviceVerified")
        render["requiredDeviceType"] = required
        render["requiredDeviceVerified"] = bool(verified) if isinstance(verified, bool) else None
        render["deviceBindingType"] = manifest.get("deviceBindingType")
        render["boundDeviceNames"] = manifest.get("boundDeviceNames")
        if isinstance(required, str) and render["availableDeviceTypes"] and required not in render["availableDeviceTypes"]:
            render["requiredDeviceVerified"] = False
            loss["entries"].append(
                {
                    "code": "UnavailableRenderDevice",
                    "severityType": "Error",
                    "subjectType": "RenderDevice",
                    "subject": required,
                    "message": f"the project requires the {required} device, which this Blender process does not enumerate",
                }
            )
    else:
        render["requiredDeviceType"] = None
        render["requiredDeviceVerified"] = None
        render["deviceBindingType"] = None
        render["boundDeviceNames"] = []

    document = {
        "readbackVersion": READBACK_VERSION,
        "statusType": "Read",
        "errorType": None,
        "startedAtUtc": started_utc,
        "completedAtUtc": utc_now(),
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "blenderBuildHash": as_text(getattr(bpy.app, "build_hash", None)),
        "blenderBuildDate": as_text(getattr(bpy.app, "build_date", None)),
        "pythonVersion": sys.version.split()[0],
        "filePath": file_path,
        "fileBytes": os.path.getsize(file_path),
        "fileSha256": sha256_file(file_path),
        "fileFormat": file_format,
        "sceneName": scene.name,
        "sceneCount": len(bpy.data.scenes),
        "unit": {
            "unitSystem": scene.unit_settings.system,
            "scaleLength": round(float(scene.unit_settings.scale_length), 9),
            "lengthUnit": scene.unit_settings.length_unit,
        },
        "coordinateConvention": {"upAxis": UP_AXIS, "forwardAxis": FORWARD_AXIS},
        "render": render,
        "nativeManifestStatusType": manifest_status,
        "nativeManifest": manifest,
        "collections": collections,
        "objects": objects,
        "cameras": cameras,
        "materials": materials,
        "images": images,
        "meshDataBlocks": mesh_blocks,
        "externalDependencies": {
            "images": [
                {
                    "name": image["name"],
                    "filePath": image["filePath"],
                    "absolutePath": image["absolutePath"],
                    "packed": image["packed"],
                    "missing": image["missing"],
                }
                for image in images
            ],
            "libraries": libraries,
            "missingFiles": sorted({image["name"] for image in images if image["missing"]} | {library["name"] for library in libraries if library["missing"]}),
        },
        "lossReport": loss,
        "counts": {
            "collections": len(collections),
            "objects": len(objects),
            "meshes": len(mesh_blocks),
            "cameras": len(cameras),
            "materials": len(materials),
            "images": len(images),
        },
    }
    write_document(output_path, document)
    print("MAHO_READBACK_DONE " + json.dumps({"statusType": "Read", "objects": len(objects), "collections": len(collections)}, ensure_ascii=False))
    return document


def main():
    argv = list(sys.argv)
    output_path = None
    try:
        output_path = parse_arguments(argv)
        run(output_path)
    except ReadbackFailure as failure:
        document = {
            "readbackVersion": READBACK_VERSION,
            "statusType": "Failed",
            "errorType": failure.error_type,
            "stage": failure.stage,
            "diagnostics": [{"code": failure.error_type, "severityType": "Error", "message": str(failure)}],
            "lossReport": {
                "entries": [{"code": failure.error_type, "severityType": "Error", "subjectType": "Project", "subject": "project", "message": str(failure)}],
                "missingTextureNames": [],
                "missingLibraryPaths": [],
                "zeroVertexMeshNames": [],
                "invalidCameraNames": [],
            },
            "completedAtUtc": utc_now(),
        }
        if output_path is not None:
            try:
                write_document(output_path, document)
            except OSError:
                pass
        print("MAHO_READBACK_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False))
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        print("MAHO_READBACK_FAILURE " + json.dumps({"errorType": "ReadbackCrashed", "message": str(error)}, ensure_ascii=False))
        print(traceback.format_exc())
        raise


if __name__ == "__main__":
    main()
