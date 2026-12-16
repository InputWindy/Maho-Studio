"""Report the stable identity every object and material in a project carries.

This script is executed by a second, independent, read only Blender process:

    blender --background --factory-startup --disable-autoexec \\
            --python read_identity.py -- <project.blend> <identity.json> <sources.json> <digest>

The assembling process writes `maho_part_id`, `maho_source_object`, `maho_stable_id`,
`maho_port_id` and `maho_part_container` onto the datablocks it imports. C11's readback
enumerates the project but does not report custom properties, so this process exists to
let the verification layer join the two independently: C11 says *what geometry is there*,
this process says *which declared identity it belongs to*, and the verification layer
refuses the assembly when the two disagree.

Nothing here modifies the project: no save, no pack, no datablock creation. A file that
cannot be opened, that opens as something other than the requested path, or that carries
two objects claiming the same stable identity is reported as a failure; the caller never
sees a partial identity table presented as complete.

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
from mathutils import Euler, Matrix, Vector

IDENTITY_VERSION = "1.0.0"
PROP_PART_ID = "maho_part_id"
PROP_SOURCE_OBJECT = "maho_source_object"
PROP_STABLE_ID = "maho_stable_id"
PROP_PORT_ID = "maho_port_id"
PROP_PORT_DIRECTION = "maho_port_direction"
PROP_PART_CONTAINER = "maho_part_container"
PROP_SOURCE_MATERIAL = "maho_source_material"
MAGIC_BLEND = b"BLENDER"
MAGIC_ZSTD = b"\x28\xb5\x2f\xfd"
MAGIC_GZIP = b"\x1f\x8b"
MINIMUM_BLENDER_VERSION = (4, 0)


class IdentityFailure(Exception):
    def __init__(self, error_type, message, stage="Identity"):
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


def normalized_path(path):
    return os.path.normcase(os.path.normpath(path))


def as_text(value):
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace").rstrip("\u0000")
    return str(value)


def property_text(obj, name):
    value = obj.get(name)
    if value is None:
        return None
    return as_text(value)


def matrix_rows(matrix):
    return [[round(float(value), 9) for value in row] for row in matrix]


def index_collection_paths(root):
    paths = {}

    def visit(collection, parent_path):
        path = collection.name if parent_path is None else f"{parent_path}/{collection.name}"
        paths.setdefault(collection.name, path)
        for child in collection.children:
            visit(child, path)

    visit(root, None)
    return paths


def collection_relative_path(root, paths, collection):
    """The path of a collection relative to the scene master, which is what we key on."""
    if collection is root:
        return ""
    full = paths.get(collection.name, collection.name)
    prefix = root.name + "/"
    return full[len(prefix) :] if full.startswith(prefix) else full


def parse_arguments(argv):
    tail = argv[argv.index("--") + 1 :] if "--" in argv else []
    if len(tail) != 4:
        raise IdentityFailure("IdentityArguments", "expected project, receipt, source list and digest", "Arguments")
    return tail


def parenting(obj):
    return {
        "parentName": obj.parent.name if obj.parent is not None else None,
        "parentType": obj.parent_type,
        "parentBone": obj.parent_bone,
        "parentInverse": [list(row) for row in obj.matrix_parent_inverse],
    }


def source_evidence(path, expected_digest):
    """Read only host-selected inputs, before the candidate is open."""
    with open(path, "rb") as handle:
        data = handle.read()
    if "sha256:" + hashlib.sha256(data).hexdigest() != expected_digest:
        raise IdentityFailure("SourceRequestMismatch", "the source list changed before verification")
    sources = []
    for part in json.loads(data):
        part_id = part["partId"]
        filename = part["absolutePath"]
        if not os.path.isabs(filename) or not os.path.isfile(filename) or sha256_file(filename) != part["expectedSha256"]:
            raise IdentityFailure("SourcePartModified", f"cannot confirm sealed bytes of {part_id}")
        try:
            bpy.ops.wm.open_mainfile(filepath=filename)
        except RuntimeError as error:
            raise IdentityFailure("PartUnreadable", f"cannot open {part_id}: {error}") from error
        if normalized_path(bpy.data.filepath) != normalized_path(filename):
            raise IdentityFailure("BlendPathMismatch", f"unexpected open path for {part_id}")
        if sha256_file(filename) != part["expectedSha256"]:
            raise IdentityFailure("SourcePartModified", f"part {part_id} changed while opening")
        unit = bpy.context.scene.unit_settings
        scale = part["expectedScaleLength"]
        if unit.system != part["expectedUnitSystem"] or abs(unit.scale_length - scale) > 1e-9 * max(1, abs(scale)):
            raise IdentityFailure("UnitMismatch", f"source units differ for {part_id}")
        transform = part["transform"]
        world = Matrix.LocRotScale(Vector(transform["location"]), Euler(transform["rotationEuler"], "XYZ"), Vector(transform["scale"]))
        objects = []
        for obj in sorted(bpy.data.objects, key=lambda entry: entry.name):
            objects.append({
                "name": obj.name,
                "objectType": obj.type,
                **parenting(obj),
                "expectedWorldMatrix": matrix_rows(world @ obj.matrix_world),
            })
        sources.append({
            "partId": part_id,
            "sha256": part["expectedSha256"],
            "containerWorldMatrix": matrix_rows(world),
            "objects": objects,
        })
    return sources


def run(blend_path, output_path, sources_path, sources_digest):
    started_at = time.monotonic()
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise IdentityFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; a read only identity pass must be started with --disable-autoexec",
            "Open",
        )
    version = tuple(int(part) for part in bpy.app.version[:3])
    if version[:2] < MINIMUM_BLENDER_VERSION:
        raise IdentityFailure(
            "UnsupportedBlenderVersion",
            f"this layer needs Blender {MINIMUM_BLENDER_VERSION[0]}.{MINIMUM_BLENDER_VERSION[1]} or newer; this process is {bpy.app.version_string}",
            "Open",
        )
    sources = source_evidence(sources_path, sources_digest)
    if not os.path.isfile(blend_path):
        raise IdentityFailure("CorruptBlendFile", "the requested project does not exist", "Open")
    try:
        bpy.ops.wm.open_mainfile(filepath=blend_path)
    except RuntimeError as error:
        raise IdentityFailure("CorruptBlendFile", f"the project could not be opened: {error}", "Open")
    opened = bpy.data.filepath
    if not opened:
        raise IdentityFailure("CorruptBlendFile", "Blender did not open the requested project", "Open")
    if normalized_path(opened) != normalized_path(blend_path):
        raise IdentityFailure("BlendPathMismatch", f"Blender opened {opened!r} instead of the requested project", "Open")
    if file_format_of(opened) == "Unknown":
        raise IdentityFailure("CorruptBlendFile", "the opened file does not carry a Blender header", "Open")
    scene = bpy.context.scene
    if scene is None:
        raise IdentityFailure("CorruptBlendFile", "the opened project has no scene", "Open")

    collection_paths = index_collection_paths(scene.collection)
    entries = []
    loss_entries = []
    for obj in sorted(bpy.data.objects, key=lambda entry: entry.name):
        part_id = property_text(obj, PROP_PART_ID)
        source_object_name = property_text(obj, PROP_SOURCE_OBJECT)
        stable_id = property_text(obj, PROP_STABLE_ID)
        port_id = property_text(obj, PROP_PORT_ID)
        part_container = bool(obj.get(PROP_PART_CONTAINER) is True)
        direction = obj.get(PROP_PORT_DIRECTION)
        entry = {
            "name": obj.name,
            "objectType": obj.type,
            "dataName": obj.data.name if obj.data is not None else None,
            "dataBlockType": obj.data.bl_rna.identifier if obj.data is not None else None,
            "partId": part_id,
            "sourceObjectName": source_object_name,
            "stableId": stable_id,
            "portId": port_id,
            "portDirection": [round(float(value), 9) for value in direction] if direction is not None else None,
            "partContainer": part_container,
            **parenting(obj),
            "collectionPaths": sorted({collection_paths.get(collection.name, collection.name) for collection in obj.users_collection}),
            "worldMatrix": matrix_rows(obj.matrix_world),
        }
        if stable_id is not None and (part_id is None or source_object_name is None):
            loss_entries.append(
                {
                    "code": "UnstableIdentity",
                    "severityType": "Error",
                    "subjectType": "Object",
                    "subject": obj.name,
                    "message": f"the object {obj.name} carries a stable id without the part id and source name it is made of",
                }
            )
        if port_id is not None and part_id is None:
            loss_entries.append(
                {
                    "code": "UnstableIdentity",
                    "severityType": "Error",
                    "subjectType": "InterfacePort",
                    "subject": obj.name,
                    "message": f"the port anchor {obj.name} carries a port id without a part id",
                }
            )
        entries.append(entry)

    materials = []
    for material in sorted(bpy.data.materials, key=lambda entry: entry.name):
        materials.append(
            {
                "name": material.name,
                "partId": property_text(material, PROP_PART_ID),
                "sourceMaterialName": property_text(material, PROP_SOURCE_MATERIAL),
                "stableId": property_text(material, PROP_STABLE_ID),
                "objectUsers": int(material.users),
            }
        )

    owners = {}
    for entry in entries:
        if entry["stableId"] is None:
            continue
        owners.setdefault(entry["stableId"], []).append(entry["name"])
    for stable_id in sorted(owners):
        holders = sorted(owners[stable_id])
        if len(holders) < 2:
            continue
        loss_entries.append(
            {
                "code": "DuplicateStableIdentity",
                "severityType": "Error",
                "subjectType": "Object",
                "subject": stable_id,
                "message": f"the stable identity {stable_id} is claimed by {', '.join(holders)}",
            }
        )

    collections = sorted(
        (
            {
                "name": collection.name,
                "relativePath": collection_relative_path(scene.collection, collection_paths, collection),
                "objectNames": sorted(obj.name for obj in collection.objects),
            }
            for collection in bpy.data.collections
        ),
        key=lambda entry: entry["relativePath"],
    )

    document = {
        "identityVersion": IDENTITY_VERSION,
        "statusType": "Read",
        "errorType": None,
        "startedAtUtc": utc_now(),
        "completedAtUtc": utc_now(),
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "filePath": opened,
        "fileBytes": os.path.getsize(opened),
        "fileSha256": sha256_file(opened),
        "fileFormatType": file_format_of(opened),
        "sceneName": scene.name,
        "unit": {
            "unitSystem": scene.unit_settings.system,
            "scaleLength": round(float(scene.unit_settings.scale_length), 9),
            "lengthUnit": scene.unit_settings.length_unit,
        },
        "objects": entries,
        "sources": sources,
        "sourcesDigest": sources_digest,
        "materials": materials,
        "collections": collections,
        "lossReport": {"entries": loss_entries},
        "counts": {
            "objects": len(entries),
            "stableIdentityCount": len(owners),
            "materials": len(materials),
            "collections": len(collections),
        },
    }
    write_document(output_path, document)
    print(
        "MAHO_IDENTITY_DONE "
        + json.dumps({"statusType": "Read", "objects": len(entries), "identified": len(owners)}, ensure_ascii=False)
    )
    return document


def main():
    argv = list(sys.argv)
    output_path = None
    try:
        blend_path, output_path, sources_path, sources_digest = parse_arguments(argv)
        run(blend_path, output_path, sources_path, sources_digest)
    except IdentityFailure as failure:
        document = {
            "identityVersion": IDENTITY_VERSION,
            "statusType": "Failed",
            "errorType": failure.error_type,
            "stage": failure.stage,
            "diagnostics": [{"code": failure.error_type, "severityType": "Error", "message": str(failure)}],
            "objects": [],
            "materials": [],
            "collections": [],
            "lossReport": {"entries": []},
            "completedAtUtc": utc_now(),
        }
        if output_path is not None:
            try:
                write_document(output_path, document)
            except OSError:
                pass
        print("MAHO_IDENTITY_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False))
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        print("MAHO_IDENTITY_FAILURE " + json.dumps({"errorType": "IdentityCrashed", "message": str(error)}, ensure_ascii=False))
        print(traceback.format_exc())
        raise


if __name__ == "__main__":
    main()
