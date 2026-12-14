"""Assemble several produced `.blend` parts into one isolated project.

This script is executed by a fresh, isolated Blender process:

    blender --background --factory-startup --disable-autoexec \\
            --python assemble_scene.py -- <request.json> <summary.json>

It never edits a source project. Every part is opened read only, either through
`open_mainfile` (the inspection pass, which is how the real unit system and the real
object inventory are read) or through `bpy.data.libraries.load(..., link=False)` (the
import pass, which copies datablocks into this file without touching the library).

Four facts about every part are established before anything is imported:

1. the bytes on disk hash to the digest the manifest declares, so the file is the
   file that was authorized;
2. the unit system and the scale length in the file are the declared ones — a part
   authored in another unit system is refused with `UnitMismatch`, never rescaled,
   because rescaling silently changes the size of everything inside the part;
3. two objects with the same name may only meet in one assembly when every part
   involved said so (`allowDuplicateNames`);
4. the part is not one of the assemblies's own outputs.

The import itself is deterministic: parts are imported in ascending `partId` order, each
into its own `Assembly/<partId>` collection, with one container empty per part that
carries the declared transform. Every imported object gets the stable identity the layer
tracks it by:

    obj["maho_part_id"]      the part the object came from
    obj["maho_source_object"] the object name inside the source project
    obj["maho_stable_id"]    "<partId>::<sourceObjectName>"

Blender suffixes a display name when two parts contribute the same name (`Pillar` and
`Pillar.001`), which is exactly why the identity is carried as a property and not
inferred from the display name. Every declared interface port becomes an anchor empty
whose local +Z is the port direction, so the port pose can be read back from the file
instead of being recomputed from the manifest.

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

ASSEMBLE_VERSION = "1.0.0"
SCENE_MANIFEST_KEY = "maho_scene_manifest"
PROP_PART_ID = "maho_part_id"
PROP_SOURCE_OBJECT = "maho_source_object"
PROP_STABLE_ID = "maho_stable_id"
PROP_PORT_ID = "maho_port_id"
PROP_PORT_DIRECTION = "maho_port_direction"
PROP_PART_CONTAINER = "maho_part_container"
PROP_SOURCE_MATERIAL = "maho_source_material"
MINIMUM_BLENDER_VERSION = (4, 0)
CONTAINER_NAME_SUFFIX = "::Container"
PORT_NAME_INFIX = "::Port::"


class AssembleFailure(Exception):
    def __init__(self, error_type, message, stage="Assemble"):
        super().__init__(message)
        self.error_type = error_type
        self.stage = stage


def utc_now():
    moment = datetime.now(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def read_json(path, stage):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except OSError as error:
        raise AssembleFailure("RequestUnreadable", f"the request document could not be read: {error}", stage)
    except ValueError as error:
        raise AssembleFailure("RequestUnreadable", f"the request document is not valid JSON: {error}", stage)


def write_json(path, document):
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


def normalized_path(path):
    return os.path.normcase(os.path.normpath(path))


def require_autoexecution_disabled():
    """A project that can run its own scripts is not a read only input."""
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise AssembleFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; every Blender invocation of this layer must pass --disable-autoexec before it opens a project",
            "Open",
        )


def require_supported_version():
    version = tuple(int(part) for part in bpy.app.version[:3])
    if version[:2] < MINIMUM_BLENDER_VERSION:
        raise AssembleFailure(
            "UnsupportedBlenderVersion",
            f"this layer needs Blender {MINIMUM_BLENDER_VERSION[0]}.{MINIMUM_BLENDER_VERSION[1]} or newer; this process is {bpy.app.version_string}",
            "Open",
        )
    return version


def parse_arguments(argv):
    if "--" not in argv:
        raise AssembleFailure("AssembleArguments", "expected <request.json> <summary.json> after a -- separator", "Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        raise AssembleFailure("AssembleArguments", "expected exactly two paths after --: the request and the summary", "Arguments")
    return tail[0], tail[1]


def validate_request(request):
    if not isinstance(request, dict):
        raise AssembleFailure("RequestSchema", "the request document must be an object", "Arguments")
    for field in ("assemblyId", "specDigest", "outputPath", "unitSystem", "scaleLength", "parts"):
        if field not in request:
            raise AssembleFailure("RequestSchema", f"the request document is missing {field}", "Arguments")
    output_path = request["outputPath"]
    if not isinstance(output_path, str) or not os.path.isabs(output_path):
        raise AssembleFailure("RequestSchema", "outputPath must be an absolute path", "Arguments")
    if not output_path.lower().endswith(".blend"):
        raise AssembleFailure("RequestSchema", "outputPath must end with .blend", "Arguments")
    parts = request["parts"]
    if not isinstance(parts, list) or len(parts) == 0:
        raise AssembleFailure("RequestSchema", "parts must be a non-empty array", "Arguments")
    for part in parts:
        for field in ("partId", "blendPath", "expectedSha256", "expectedUnitSystem", "expectedScaleLength", "transform"):
            if field not in part:
                raise AssembleFailure("RequestSchema", f"a part declaration is missing {field}", "Arguments")
    return output_path


def require_readable_parts(parts):
    """Refuse before opening anything when a declared part cannot exist."""
    for part in parts:
        path = part["blendPath"]
        if not isinstance(path, str) or not os.path.isabs(path):
            raise AssembleFailure("PartUnreadable", f"the part {part['partId']} has no absolute project path", "Seal")
        if not os.path.isfile(path):
            raise AssembleFailure("PartUnreadable", f"the part {part['partId']} does not exist", "Seal")
        if not path.lower().endswith(".blend"):
            raise AssembleFailure("PartUnreadable", f"the part {part['partId']} is not a .blend project", "Seal")


def require_matching_digests(parts):
    """The bytes on disk are the bytes the manifest authorized, checked again here.

    The gate in the JavaScript layer hashed the same files a moment ago. This second
    hash is not redundant: it is the only one that describes the bytes this process is
    about to read.
    """
    for part in parts:
        digest = sha256_file(part["blendPath"])
        if digest != part["expectedSha256"]:
            raise AssembleFailure(
                "PartDigestMismatch",
                f"the part {part['partId']} hashes to {digest} and the manifest declares {part['expectedSha256']}",
                "Seal",
            )
        part["sha256Verified"] = True
        part["sha256"] = digest


def inventory_of_open_file(part_id):
    """Describe the project that is currently open, without changing it."""
    scene = bpy.context.scene
    if scene is None:
        raise AssembleFailure("PartUnreadable", f"the part {part_id} opened without a scene", "Units")
    objects = []
    for obj in sorted(bpy.data.objects, key=lambda entry: entry.name):
        materials = []
        for slot in obj.material_slots:
            materials.append(slot.material.name if slot.material is not None else None)
        objects.append(
            {
                "sourceObjectName": obj.name,
                "objectType": obj.type,
                "materialSlotNames": materials,
                "vertexCount": len(obj.data.vertices) if obj.type == "MESH" and obj.data is not None else None,
                "polygonCount": len(obj.data.polygons) if obj.type == "MESH" and obj.data is not None else None,
                "parentName": obj.parent.name if obj.parent is not None else None,
            }
        )
    return {
        "unitSystem": scene.unit_settings.system,
        "scaleLength": float(scene.unit_settings.scale_length),
        "lengthUnit": scene.unit_settings.length_unit,
        "objects": objects,
    }


def inspect_parts(parts):
    """Open every part read only and record its real units and inventory."""
    inventories = {}
    for part in parts:
        part_id = part["partId"]
        try:
            bpy.ops.wm.open_mainfile(filepath=part["blendPath"])
        except RuntimeError as error:
            raise AssembleFailure("PartUnreadable", f"the part {part_id} could not be opened: {error}", "Open")
        opened = bpy.data.filepath
        if not opened or normalized_path(opened) != normalized_path(part["blendPath"]):
            raise AssembleFailure(
                "PartUnreadable",
                f"the part {part_id} opened {opened!r} instead of the declared project",
                "Open",
            )
        inventory = inventory_of_open_file(part_id)
        if inventory["unitSystem"] != part["expectedUnitSystem"]:
            raise AssembleFailure(
                "UnitMismatch",
                f"the part {part_id} was authored in {inventory['unitSystem']} and the manifest declares {part['expectedUnitSystem']}; a unit mismatch is never repaired by scaling",
                "Units",
            )
        declared_scale = float(part["expectedScaleLength"])
        if abs(inventory["scaleLength"] - declared_scale) > 1e-9 * max(1.0, abs(declared_scale)):
            raise AssembleFailure(
                "UnitMismatch",
                f"the part {part_id} has scale length {inventory['scaleLength']} and the manifest declares {declared_scale}",
                "Units",
            )
        inventories[part_id] = inventory
    return inventories


def detect_duplicate_names(parts, inventories):
    """Two parts may only share an object name when both said they may."""
    owners = {}
    for part in parts:
        for obj in inventories[part["partId"]]["objects"]:
            owners.setdefault(obj["sourceObjectName"], []).append(part["partId"])
    groups = []
    for name in sorted(owners):
        part_ids = sorted(set(owners[name]))
        if len(part_ids) < 2:
            continue
        groups.append({"sourceObjectName": name, "partIds": part_ids})
        for part in parts:
            if part["partId"] not in part_ids:
                continue
            if part.get("allowDuplicateNames") is not True:
                raise AssembleFailure(
                    "DuplicateObjectNameNotAllowed",
                    f"the parts {', '.join(part_ids)} all contribute an object named {name}, but the part {part['partId']} does not declare allowDuplicateNames",
                    "Names",
                )
    return groups


def empty_collection_after_opening():
    """Start from an empty file so no factory object can be mistaken for content."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    require_autoexecution_disabled()
    scene = bpy.context.scene
    if scene is None:
        raise AssembleFailure("AssemblyEmpty", "the empty startup file produced no scene", "Import")
    return scene


def link_part_collection(scene, requested_name, part_id):
    root = bpy.data.collections.get(requested_name)
    if root is None:
        root = bpy.data.collections.new(requested_name)
        scene.collection.children.link(root)
    child = bpy.data.collections.new(part_id)
    if bpy.data.collections.get(part_id) is not child:
        # `bpy.data.collections` is one flat namespace; the child was just created, so
        # a collision here would mean a name the manifest reserved was already taken.
        raise AssembleFailure(
            "CollectionNameConflict",
            f"the part collection name {part_id} is already used inside the assembly",
            "Import",
        )
    root.children.link(child)
    return child


def create_container(collection, part_id, transform):
    container = bpy.data.objects.new(f"{part_id}{CONTAINER_NAME_SUFFIX}", None)
    container.empty_display_type = "PLAIN_AXES"
    container.empty_display_size = 0.25
    collection.objects.link(container)
    container.location = tuple(float(value) for value in transform.get("location", [0.0, 0.0, 0.0]))
    container.rotation_mode = "XYZ"
    container.rotation_euler = tuple(float(value) for value in transform.get("rotationEuler", [0.0, 0.0, 0.0]))
    container.scale = tuple(float(value) for value in transform.get("scale", [1.0, 1.0, 1.0]))
    container[PROP_PART_ID] = part_id
    container[PROP_PART_CONTAINER] = True
    return container


def create_port(collection, container, part, port):
    part_id = part["partId"]
    port_name = f"{part_id}{PORT_NAME_INFIX}{port['portId']}"
    anchor = bpy.data.objects.new(port_name, None)
    anchor.empty_display_type = "SINGLE_ARROW"
    anchor.empty_display_size = 0.5
    collection.objects.link(anchor)
    anchor.parent = container
    anchor.matrix_parent_inverse.identity()
    anchor.location = tuple(float(value) for value in port["position"])
    direction = Vector(tuple(float(value) for value in port["direction"])).normalized()
    anchor.rotation_mode = "QUATERNION"
    anchor.rotation_quaternion = Vector((0.0, 0.0, 1.0)).rotation_difference(direction)
    anchor[PROP_PART_ID] = part_id
    anchor[PROP_PORT_ID] = port["portId"]
    anchor[PROP_PORT_DIRECTION] = [float(direction.x), float(direction.y), float(direction.z)]
    return anchor


def mark_materials(part_id, obj, slot_material_names, warnings):
    """Give every appended material the identity of the source material it came from.

    The slot order is preserved by an append, which is why the source name can be
    recovered from the part inventory instead of guessed by stripping a `.001` suffix:
    a display name is not an identity.
    """
    for index, slot in enumerate(obj.material_slots):
        material = slot.material
        if material is None:
            continue
        if material.get(PROP_STABLE_ID) is not None:
            continue
        source_name = slot_material_names[index] if index < len(slot_material_names) else None
        if source_name is None:
            warnings.append(
                {
                    "code": "MaterialSlotWithoutSource",
                    "severityType": "Warning",
                    "subjectType": "Object",
                    "subject": obj.name,
                    "message": f"the material slot {index} of {obj.name} has no source material name and was left unidentified",
                }
            )
            continue
        material[PROP_PART_ID] = part_id
        material[PROP_SOURCE_MATERIAL] = source_name
        material[PROP_STABLE_ID] = f"{part_id}::{source_name}"


def import_part(collection, container, part, inventory, warnings):
    """Append one part's objects and give each one its stable identity."""
    part_id = part["partId"]
    path = part["blendPath"]
    try:
        with bpy.data.libraries.load(path, link=False, relative=False) as (data_from, data_to):
            source_names = list(data_from.objects)
            data_to.objects = list(data_from.objects)
    except (OSError, RuntimeError) as error:
        raise AssembleFailure("PartUnreadable", f"the part {part_id} could not be appended: {error}", "Import")
    appended = [obj for obj in data_to.objects if obj is not None]
    if len(appended) != len(source_names):
        raise AssembleFailure(
            "PartUnreadable",
            f"the part {part_id} declared {len(source_names)} objects and {len(appended)} were appended",
            "Import",
        )
    inventory_by_name = {entry["sourceObjectName"]: entry for entry in inventory["objects"]}
    rows = []
    for source_name, obj in zip(source_names, appended):
        collection.objects.link(obj)
        obj.parent = container
        obj.matrix_parent_inverse.identity()
        obj[PROP_PART_ID] = part_id
        obj[PROP_SOURCE_OBJECT] = source_name
        obj[PROP_STABLE_ID] = f"{part_id}::{source_name}"
        source = inventory_by_name.get(source_name, {})
        if source.get("parentName") is not None:
            warnings.append(
                {
                    "code": "ParentRelationDropped",
                    "severityType": "Warning",
                    "subjectType": "Object",
                    "subject": f"{part_id}::{source_name}",
                    "message": f"the object {source_name} was parented to {source['parentName']} in its own project; the assembly parents it to the part container instead",
                }
            )
        mark_materials(part_id, obj, source.get("materialSlotNames", []), warnings)
        rows.append(
            {
                "sourceObjectName": source_name,
                "displayName": obj.name,
                "stableId": f"{part_id}::{source_name}",
                "objectType": obj.type,
                "vertexCount": len(obj.data.vertices) if obj.type == "MESH" and obj.data is not None else None,
                "polygonCount": len(obj.data.polygons) if obj.type == "MESH" and obj.data is not None else None,
            }
        )
    return rows


def assemble(request, output_path):
    parts = sorted(request["parts"], key=lambda entry: entry["partId"])
    assembly_collection_name = request.get("assemblyCollectionName", "Assembly")
    warnings = []

    require_readable_parts(parts)
    for part in parts:
        if normalized_path(part["blendPath"]) == normalized_path(output_path):
            raise AssembleFailure(
                "PartOverwriteRefused",
                f"the assembly target is the source part {part['partId']}; a source project is read only",
                "Seal",
            )
    require_matching_digests(parts)
    inventories = inspect_parts(parts)
    duplicate_name_groups = detect_duplicate_names(parts, inventories)

    scene = empty_collection_after_opening()
    scene.unit_settings.system = request["unitSystem"]
    scene.unit_settings.scale_length = float(request["scaleLength"])

    parts_summary = []
    correspondence_table = []
    for part in parts:
        part_id = part["partId"]
        collection = link_part_collection(scene, assembly_collection_name, part_id)
        container = create_container(collection, part_id, part.get("transform", {}))
        rows = import_part(collection, container, part, inventories[part_id], warnings)
        port_rows = []
        for port in part.get("interfacePorts", []):
            anchor = create_port(collection, container, part, port)
            port_rows.append(
                {
                    "portId": port["portId"],
                    "displayName": anchor.name,
                    "position": [float(value) for value in port["position"]],
                    "direction": [float(value) for value in port["direction"]],
                }
            )
        for row in rows:
            correspondence_table.append(
                {
                    "partId": part_id,
                    "sourceObjectName": row["sourceObjectName"],
                    "stableId": row["stableId"],
                    "displayName": row["displayName"],
                    "objectType": row["objectType"],
                }
            )
        parts_summary.append(
            {
                "partId": part_id,
                "blendPath": part["blendPath"],
                "sha256": part["sha256"],
                "sha256Verified": True,
                "unitSystem": inventories[part_id]["unitSystem"],
                "scaleLength": inventories[part_id]["scaleLength"],
                "collectionPath": f"{assembly_collection_name}/{part_id}",
                "containerName": container.name,
                "objectCount": len(rows),
                "objects": rows,
                "ports": port_rows,
            }
        )

    correspondence_table.sort(key=lambda entry: (entry["partId"], entry["sourceObjectName"]))
    if len(correspondence_table) == 0:
        raise AssembleFailure("AssemblyEmpty", "the assembly contains no imported object", "Import")

    scene[SCENE_MANIFEST_KEY] = json.dumps(
        {
            "manifestVersion": ASSEMBLE_VERSION,
            "assemblyId": request["assemblyId"],
            "specDigest": request["specDigest"],
            "unitSystem": request["unitSystem"],
            "scaleLength": float(request["scaleLength"]),
            "assemblyCollectionName": assembly_collection_name,
            "partDigests": [{"partId": part["partId"], "sha256": part["sha256"]} for part in parts],
            "blenderVersion": bpy.app.version_string,
        },
        ensure_ascii=False,
        sort_keys=True,
    )

    bpy.ops.wm.save_as_mainfile(filepath=output_path, check_existing=False, compress=False)
    if not bpy.data.filepath or normalized_path(bpy.data.filepath) != normalized_path(output_path):
        raise AssembleFailure("SaveFailed", "the project was not saved to the requested path", "Save")
    if not os.path.isfile(output_path):
        raise AssembleFailure("SaveFailed", "the saved project does not exist on disk", "Save")

    return {
        "assembleVersion": ASSEMBLE_VERSION,
        "statusType": "Assembled",
        "errorType": None,
        "stage": None,
        "assemblyId": request["assemblyId"],
        "specDigest": request["specDigest"],
        "outputPath": output_path,
        "outputSha256": sha256_file(output_path),
        "outputBytes": os.path.getsize(output_path),
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "unitSystem": scene.unit_settings.system,
        "scaleLength": float(scene.unit_settings.scale_length),
        "assemblyCollectionName": assembly_collection_name,
        "partCount": len(parts),
        "parts": parts_summary,
        "correspondenceTable": correspondence_table,
        "duplicateNameGroups": duplicate_name_groups,
        "objectCount": len(correspondence_table),
        "warnings": warnings,
        "completedAtUtc": utc_now(),
    }


def failure_document(error):
    return {
        "assembleVersion": ASSEMBLE_VERSION,
        "statusType": "Failed",
        "errorType": error.error_type,
        "stage": error.stage,
        "diagnostics": [{"code": error.error_type, "severityType": "Error", "message": str(error)}],
        "correspondenceTable": [],
        "parts": [],
        "duplicateNameGroups": [],
        "warnings": [],
        "completedAtUtc": utc_now(),
    }


def main():
    argv = list(sys.argv)
    summary_path = None
    started_at = time.monotonic()
    try:
        request_path, summary_path = parse_arguments(argv)
        request = read_json(request_path, "Arguments")
        output_path = validate_request(request)
        require_autoexecution_disabled()
        require_supported_version()
        directory = os.path.dirname(output_path)
        if directory and not os.path.isdir(directory):
            os.makedirs(directory, exist_ok=True)
        document = assemble(request, output_path)
        document["durationMs"] = int(round((time.monotonic() - started_at) * 1000))
        write_json(summary_path, document)
        print(
            "MAHO_ASSEMBLE_DONE "
            + json.dumps(
                {
                    "statusType": "Assembled",
                    "parts": len(document["parts"]),
                    "objects": len(document["correspondenceTable"]),
                },
                ensure_ascii=False,
            )
        )
    except AssembleFailure as failure:
        if summary_path is not None:
            try:
                write_json(summary_path, failure_document(failure))
            except OSError:
                pass
        print(
            "MAHO_ASSEMBLE_FAILURE "
            + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False)
        )
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        if summary_path is not None:
            try:
                write_json(summary_path, failure_document(AssembleFailure("AssembleCrashed", str(error), "Assemble")))
            except OSError:
                pass
        print("MAHO_ASSEMBLE_FAILURE " + json.dumps({"errorType": "AssembleCrashed", "message": str(error)}, ensure_ascii=False))
        print(traceback.format_exc())
        raise


if __name__ == "__main__":
    main()
