"""Read a scattered project back in a brand new Blender process.

    blender --background --factory-startup --disable-autoexec <project.blend> \\
            --python readback_scatter_scene.py -- <readback.json>

This process is what makes the scatter claim falsifiable: the scatter process may
report any placement it likes, and this process opens the saved bytes and
enumerates the instances, their stable properties, their real world transforms,
their support relation and how many objects share each mesh datablock.

It is strictly read only: nothing is modified, saved or purged. A project that
cannot be opened, a missing `Scatter` collection, a missing stable property, an
instance outside `Scatter/<regionId>` or two instances claiming one identity is a
loss entry the host turns into a failed verification.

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
SCATTER_ROOT_COLLECTION = "Scatter"
PROP_REGION = "maho_region_id"
PROP_INSTANCE = "maho_instance_id"
PROP_ASSET = "maho_asset_id"
PROP_SUPPORT_OBJECT = "maho_support_object"
PROP_SUPPORT_Z = "maho_support_z"
REQUIRED_PROPERTIES = (
    PROP_REGION,
    PROP_INSTANCE,
    PROP_ASSET,
    PROP_SUPPORT_OBJECT,
    PROP_SUPPORT_Z,
)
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


def matrix_rows(matrix):
    return [[round(float(value), 9) for value in row] for row in matrix]


def as_text(value):
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace").rstrip("\u0000")
    return str(value)


def parse_arguments(argv):
    if "--" not in argv:
        raise ReadbackFailure("ReadbackArguments", "expected <readback.json> after a -- separator", stage="Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 1:
        raise ReadbackFailure("ReadbackArguments", "expected exactly one path after --: the readback document", stage="Arguments")
    return tail[0]


def verify_autoexecution_disabled():
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise ReadbackFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; the invocation must pass --disable-autoexec before the project is opened",
            stage="Environment",
        )


def collection_paths():
    """Paths relative to the scene's master collection.

    The master collection is a scene member, not a declared one, so `Scatter`
    starts a path instead of being nested under the scene's own name.
    """
    paths = {}

    def visit(collection, parent_path):
        path = collection.name if parent_path is None else f"{parent_path}/{collection.name}"
        paths[collection.name] = path
        for child in collection.children:
            visit(child, path)

    for child in bpy.context.scene.collection.children:
        visit(child, None)
    return paths


def describe_instance(obj, paths):
    matrix = obj.matrix_world
    translation = matrix.translation
    rotation = matrix.to_euler("XYZ")
    scale = matrix.to_scale()
    collection_paths_of_object = sorted({paths.get(collection.name, collection.name) for collection in obj.users_collection})
    mesh = obj.data if obj.type == "MESH" else None
    return {
        "objectName": obj.name,
        "objectType": obj.type,
        "regionId": as_text(obj.get(PROP_REGION)),
        "instanceId": as_text(obj.get(PROP_INSTANCE)),
        "assetId": as_text(obj.get(PROP_ASSET)),
        "supportObject": as_text(obj.get(PROP_SUPPORT_OBJECT)),
        "supportZ": None if obj.get(PROP_SUPPORT_Z) is None else round(float(obj.get(PROP_SUPPORT_Z)), 6),
        "collectionPaths": collection_paths_of_object,
        "meshDataName": None if mesh is None else mesh.name,
        "meshUsers": None if mesh is None else int(mesh.users),
        "vertexCount": None if mesh is None else len(mesh.vertices),
        "matrixWorld": matrix_rows(matrix),
        "translation": round_floats(translation),
        "rotationDeg": [
            round(float(rotation.x) * 180.0 / 3.141592653589793, 6),
            round(float(rotation.y) * 180.0 / 3.141592653589793, 6),
            round(float(rotation.z) * 180.0 / 3.141592653589793, 6),
        ],
        "scale": round_floats(scale),
    }


def run(output_path):
    started_at = time.monotonic()
    started_utc = utc_now()
    verify_autoexecution_disabled()

    file_path = bpy.data.filepath
    if not isinstance(file_path, str) or not os.path.isfile(file_path):
        raise ReadbackFailure("CorruptBlendFile", "this process did not open a Blender project file", stage="Open")
    file_format = file_format_of(file_path)

    loss = {"entries": []}

    def add_loss(code, subject_type, subject, message):
        loss["entries"].append({
            "code": code,
            "severityType": "Error",
            "subjectType": subject_type,
            "subject": subject,
            "message": message,
        })

    root = bpy.data.collections.get(SCATTER_ROOT_COLLECTION)
    paths = collection_paths()
    collections = []
    instances = []
    if root is None:
        add_loss("MissingScatterCollection", "Collection", SCATTER_ROOT_COLLECTION, "the project carries no Scatter collection")
    else:
        for collection in [root, *root.children_recursive]:
            collections.append({
                "name": collection.name,
                "path": paths.get(collection.name, collection.name),
                "objectCount": len(collection.objects),
            })
        seen = set()
        for collection in root.children_recursive:
            region_id = collection.name
            for obj in collection.objects:
                entry = describe_instance(obj, paths)
                if obj.type != "MESH":
                    add_loss("ScatterInstanceNotMesh", "Object", obj.name, "a scatter instance is not a mesh instance")
                for prop in REQUIRED_PROPERTIES:
                    if obj.get(prop) is None:
                        add_loss("MissingScatterProperty", "Object", obj.name, f"the instance does not carry {prop}")
                if entry["regionId"] != region_id:
                    add_loss(
                        "ScatterRegionMismatch",
                        "Object",
                        obj.name,
                        f"the instance declares region {entry['regionId']!r} but lives in Scatter/{region_id}",
                    )
                expected_path = f"{SCATTER_ROOT_COLLECTION}/{region_id}"
                if expected_path not in entry["collectionPaths"]:
                    add_loss("ScatterCollectionMismatch", "Object", obj.name, f"the instance is not linked under {expected_path}")
                key = f"{entry['regionId']}\u0000{entry['instanceId']}"
                if key in seen:
                    add_loss("DuplicateScatterIdentity", "Object", obj.name, f"region {entry['regionId']} lists instance {entry['instanceId']} twice")
                seen.add(key)
                instances.append(entry)
        for obj in root.objects:
            add_loss(
                "ScatterObjectOutsideRegion",
                "Object",
                obj.name,
                "a scatter object lives directly under the Scatter root instead of a region collection",
            )

    mesh_blocks = {}
    for entry in instances:
        name = entry["meshDataName"]
        if name is None:
            continue
        mesh_blocks.setdefault(name, {"meshDataName": name, "users": entry["meshUsers"], "instanceCount": 0})
        mesh_blocks[name]["instanceCount"] += 1
    shared_meshes = sorted(mesh_blocks.values(), key=lambda item: item["meshDataName"])

    document = {
        "readbackVersion": READBACK_VERSION,
        "statusType": "Read",
        "errorType": None,
        "startedAtUtc": started_utc,
        "completedAtUtc": utc_now(),
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "filePath": file_path,
        "fileBytes": os.path.getsize(file_path),
        "fileSha256": sha256_file(file_path),
        "fileFormat": file_format,
        "coordinateConvention": {"upAxis": UP_AXIS, "forwardAxis": FORWARD_AXIS},
        "collections": collections,
        "instances": instances,
        "sharedMeshData": shared_meshes,
        "counts": {
            "collections": len(collections),
            "instances": len(instances),
            "sharedMeshData": len(shared_meshes),
            "objects": len(bpy.data.objects),
            "meshes": len(bpy.data.meshes),
        },
        "lossReport": loss,
    }
    write_document(output_path, document)
    print("MAHO_SCATTER_READBACK_DONE " + json.dumps({
        "statusType": "Read",
        "instances": len(instances),
        "collections": len(collections),
    }, ensure_ascii=False))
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
            "lossReport": {"entries": []},
            "completedAtUtc": utc_now(),
        }
        if output_path is not None:
            try:
                write_document(output_path, document)
            except OSError:
                pass
        print("MAHO_SCATTER_READBACK_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False))
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        print("MAHO_SCATTER_READBACK_FAILURE " + json.dumps({"errorType": "ReadbackCrashed", "message": str(error)}, ensure_ascii=False))
        print(traceback.format_exc())
        raise


if __name__ == "__main__":
    main()
