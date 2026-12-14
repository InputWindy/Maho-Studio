"""Build a Blender project from a declarative scene recipe.

This script is executed by a real Blender process, never imported:

    blender --background --factory-startup --disable-autoexec \\
            --python-exit-code 3 --python build_scene.py -- <request.json> <summary.json>

Contract
--------
The request document is produced by `plugins/blender/session/session.mjs` after the
recipe passed schema validation. This script validates it again (defence in depth),
builds exactly what it declares, saves one isolated `.blend` file and writes a
structured summary. It never reads user preferences, never executes embedded
scripts and never touches a path outside the request.

Failure is explicit. Every refusal writes a structured failure document and exits
non zero (Blender turns the raised exception into the `--python-exit-code`), so a
missing texture, an unavailable compute device or a datablock name collision can
never be mistaken for a successful build.

Nothing in this file names a production scene: the primitives are generic and the
whole scene comes from the request.
"""

import hashlib
import json
import os
import sys
import time
import traceback
from datetime import datetime, timezone

import bmesh
import bpy

REQUEST_VERSION = "1.0.0"
SUMMARY_VERSION = "1.0.0"
MAX_NAME_BYTES = 63
MANIFEST_KEY = "maho_scene_manifest"
MINIMUM_BLENDER_VERSION = (4, 0, 0)

UNIT_SYSTEMS = ("METRIC", "IMPERIAL", "NONE")
ENGINE_TYPES = ("CYCLES", "BLENDER_EEVEE_NEXT", "WORKBENCH")
DEVICE_TYPES = ("CPU", "CUDA", "OPTIX", "HIP", "METAL", "ONEAPI")
PRIMITIVE_TYPES = ("cube", "cylinder", "plane", "uv_sphere", "empty")
COLOR_SPACE_TYPES = ("sRGB", "Non-Color", "Linear Rec.709")
SENSOR_FIT_TYPES = ("AUTO", "HORIZONTAL", "VERTICAL")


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
    text = json.dumps(document, ensure_ascii=False, indent=2, sort_keys=False) + "\n"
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
        raise BuildFailure("BuildRequestInvalid", f"{label} must be an object", stage="LoadRequest")
    return value


def require_exact(value, allowed, required, label):
    require_mapping(value, label)
    for key in value:
        if key not in allowed:
            raise BuildFailure("BuildRequestInvalid", f"{label}.{key} is not a member of {label}", stage="LoadRequest")
    for key in required:
        if key not in value:
            raise BuildFailure("BuildRequestInvalid", f"{label}.{key} is required", stage="LoadRequest")
    return value


def require_text(value, label, maximum_bytes=MAX_NAME_BYTES, allow_absolute=False):
    if not isinstance(value, str) or value == "":
        raise BuildFailure("BuildRequestInvalid", f"{label} must be a non-empty string", stage="LoadRequest")
    if value != value.strip():
        raise BuildFailure("BuildRequestInvalid", f"{label} must not start or end with whitespace", stage="LoadRequest")
    if any(ord(character) < 32 for character in value):
        raise BuildFailure("BuildRequestInvalid", f"{label} must not contain control characters", stage="LoadRequest")
    if maximum_bytes is not None and len(value.encode("utf-8")) > maximum_bytes:
        raise BuildFailure("DatablockNameTooLong", f"{label} is longer than {maximum_bytes} UTF-8 bytes; Blender would truncate it", stage="LoadRequest")
    if not allow_absolute and ("/" in value or "\\" in value):
        raise BuildFailure("DatablockNameInvalid", f"{label} must not contain a path separator", stage="LoadRequest")
    return value


def require_number(value, label, minimum=None, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BuildFailure("BuildRequestInvalid", f"{label} must be a number", stage="LoadRequest")
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        raise BuildFailure("BuildRequestInvalid", f"{label} must be finite", stage="LoadRequest")
    if minimum is not None and number < minimum:
        raise BuildFailure("BuildRequestInvalid", f"{label} must be at least {minimum}", stage="LoadRequest")
    if maximum is not None and number > maximum:
        raise BuildFailure("BuildRequestInvalid", f"{label} must be at most {maximum}", stage="LoadRequest")
    return number


def require_integer(value, label, minimum=0):
    if isinstance(value, bool) or not isinstance(value, int):
        raise BuildFailure("BuildRequestInvalid", f"{label} must be an integer", stage="LoadRequest")
    if value < minimum:
        raise BuildFailure("BuildRequestInvalid", f"{label} must be at least {minimum}", stage="LoadRequest")
    return value


def require_vector(value, label, fallback):
    if value is None:
        return list(fallback)
    if not isinstance(value, list) or len(value) != 3:
        raise BuildFailure("BuildRequestInvalid", f"{label} must be an array of three numbers", stage="LoadRequest")
    return [require_number(entry, f"{label}[{index}]") for index, entry in enumerate(value)]


def validate_request(request):
    require_exact(request, ["requestVersion", "recipeDigest", "buildId", "targetPath", "recipe"], ["requestVersion", "recipeDigest", "buildId", "targetPath", "recipe"], "request")
    if request["requestVersion"] != REQUEST_VERSION:
        raise BuildFailure("BuildRequestVersion", f"request.requestVersion must be {REQUEST_VERSION}", stage="LoadRequest")
    target_path = require_text(request["targetPath"], "request.targetPath", maximum_bytes=1024, allow_absolute=True)
    if not os.path.isabs(target_path):
        raise BuildFailure("BuildTargetPath", "request.targetPath must be absolute", stage="LoadRequest")
    if not target_path.lower().endswith(".blend"):
        raise BuildFailure("BuildTargetPath", "request.targetPath must end with .blend", stage="LoadRequest")
    if bpy.app.version < MINIMUM_BLENDER_VERSION:
        raise BuildFailure(
            "UnsupportedBlenderVersion",
            f"this builder requires Blender {'.'.join(str(part) for part in MINIMUM_BLENDER_VERSION)} or newer, found {bpy.app.version_string}",
            stage="LoadRequest",
        )
    recipe = validate_recipe(request["recipe"])
    return target_path, recipe


def validate_recipe(recipe):
    require_exact(
        recipe,
        ["recipeVersion", "sceneName", "unit", "baseline", "render", "collections", "primitives", "collectionInstances", "cameras", "materials"],
        ["recipeVersion", "unit", "render", "collections", "materials"],
        "recipe",
    )
    unit = require_exact(recipe["unit"], ["unitSystem", "scaleLength", "upAxis", "forwardAxis"], ["unitSystem", "scaleLength"], "recipe.unit")
    if unit["unitSystem"] not in UNIT_SYSTEMS:
        raise BuildFailure("BuildRequestInvalid", "recipe.unit.unitSystem is not a Blender unit system", stage="LoadRequest")
    if unit["upAxis"] != "Z" or unit["forwardAxis"] != "-Y":
        raise BuildFailure("RecipeCoordinateConvention", "recipe.unit must declare the Blender native Z up / -Y forward convention", stage="LoadRequest")

    baseline = require_exact(recipe["baseline"], ["baselineType", "filePath", "absolutePath", "copyPath"], ["baselineType"], "recipe.baseline")
    if baseline["baselineType"] not in ("Empty", "File"):
        raise BuildFailure("BuildRequestInvalid", "recipe.baseline.baselineType must be Empty or File", stage="LoadRequest")

    render = require_exact(recipe["render"], ["engineType", "deviceType", "samples"], ["engineType", "deviceType"], "recipe.render")
    if render["engineType"] not in ENGINE_TYPES:
        raise BuildFailure("BuildRequestInvalid", "recipe.render.engineType is not a Blender render engine", stage="LoadRequest")
    if render["deviceType"] not in DEVICE_TYPES:
        raise BuildFailure("BuildRequestInvalid", "recipe.render.deviceType is not a compute device type", stage="LoadRequest")

    collection_tree = recipe["collections"]
    if not isinstance(collection_tree, list) or not collection_tree:
        raise BuildFailure("BuildRequestInvalid", "recipe.collections must declare at least one collection", stage="LoadRequest")
    collections = []
    known_collections = set()
    seen_names = set()

    def walk_collections(nodes, parent_path, depth, label):
        if not isinstance(nodes, list):
            raise BuildFailure("BuildRequestInvalid", f"{label} must be an array", stage="LoadRequest")
        for index, entry in enumerate(nodes):
            where = f"{label}[{index}]"
            require_exact(entry, ["name", "children", "path", "parentPath", "depth"], ["name"], where)
            name = require_text(entry["name"], f"{where}.name")
            expected_path = name if parent_path is None else f"{parent_path}/{name}"
            path = entry.get("path")
            if path is None:
                path = expected_path
            else:
                require_text(path, f"{where}.path", maximum_bytes=1024, allow_absolute=True)
                if path != expected_path:
                    raise BuildFailure("RecipeCollectionHierarchy", f"{where}.path must be {expected_path} for its tree position", stage="LoadRequest")
            if entry.get("parentPath") not in (None, parent_path):
                raise BuildFailure("RecipeCollectionHierarchy", f"{where}.parentPath does not match its tree position", stage="LoadRequest")
            entry_depth = entry.get("depth")
            if entry_depth is not None and entry_depth != depth:
                raise BuildFailure("RecipeCollectionHierarchy", f"{where}.depth does not match its tree position", stage="LoadRequest")
            if name in seen_names:
                raise BuildFailure("RecipeNameDuplicate", f"the collection name {name} is declared twice", stage="LoadRequest")
            seen_names.add(name)
            known_collections.add(path)
            collections.append({"name": name, "path": path, "parentPath": parent_path, "depth": depth})
            walk_collections(entry.get("children") or [], path, depth + 1, f"{where}.children")

    walk_collections(collection_tree, None, 0, "recipe.collections")

    materials = recipe["materials"]
    if not isinstance(materials, list):
        raise BuildFailure("BuildRequestInvalid", "recipe.materials must be an array", stage="LoadRequest")
    material_names = set()
    seen_images = set()
    for index, material in enumerate(materials):
        where = f"recipe.materials[{index}]"
        require_exact(
            material,
            ["name", "baseColor", "metallic", "roughness", "emissionColor", "emissionStrength", "textures"],
            ["name", "textures"],
            where,
        )
        name = require_text(material["name"], f"{where}.name")
        if name in material_names:
            raise BuildFailure("RecipeNameDuplicate", f"the material name {name} is declared twice", stage="LoadRequest")
        material_names.add(name)
        if not isinstance(material["textures"], list):
            raise BuildFailure("BuildRequestInvalid", f"{where}.textures must be an array", stage="LoadRequest")
        for texture_index, texture in enumerate(material["textures"]):
            texture_where = f"{where}.textures[{texture_index}]"
            require_exact(texture, ["imageName", "filePath", "packImages", "colorSpaceType", "absolutePath"], ["imageName", "filePath", "packImages"], texture_where)
            require_text(texture["imageName"], f"{texture_where}.imageName")
            if not isinstance(texture["packImages"], bool):
                raise BuildFailure("BuildRequestInvalid", f"{texture_where}.packImages must be a boolean", stage="LoadRequest")
            if texture["colorSpaceType"] not in COLOR_SPACE_TYPES:
                raise BuildFailure("BuildRequestInvalid", f"{texture_where}.colorSpaceType is not a supported colour space", stage="LoadRequest")
            absolute = require_text(texture["absolutePath"], f"{texture_where}.absolutePath", maximum_bytes=4096, allow_absolute=True)
            if not os.path.isabs(absolute):
                raise BuildFailure("RecipeTexturePath", f"{texture_where}.absolutePath must be absolute", stage="LoadRequest")
            if texture["imageName"] in seen_images:
                raise BuildFailure("RecipeNameDuplicate", f"the image name {texture['imageName']} is declared twice", stage="LoadRequest")
            seen_images.add(texture["imageName"])

    primitives = recipe["primitives"]
    object_names = set()
    primitive_names = set()
    for index, primitive in enumerate(primitives):
        where = f"recipe.primitives[{index}]"
        require_exact(
            primitive,
            ["name", "primitiveType", "collection", "parameters", "location", "rotationEuler", "scale", "dataName", "sharedDataFrom", "materialNames"],
            ["name", "primitiveType", "collection", "parameters"],
            where,
        )
        name = require_text(primitive["name"], f"{where}.name")
        if name in object_names:
            raise BuildFailure("RecipeNameDuplicate", f"the object name {name} is declared twice", stage="LoadRequest")
        object_names.add(name)
        primitive_names.add(name)
        if primitive["primitiveType"] not in PRIMITIVE_TYPES:
            raise BuildFailure("BuildRequestInvalid", f"{where}.primitiveType is not a supported primitive", stage="LoadRequest")
        if primitive["collection"] not in known_collections:
            raise BuildFailure("RecipeCollectionReference", f"{where}.collection names an undeclared collection", stage="LoadRequest")
        if not isinstance(primitive["materialNames"], list):
            raise BuildFailure("BuildRequestInvalid", f"{where}.materialNames must be an array", stage="LoadRequest")
        for material_name in primitive["materialNames"]:
            if material_name not in material_names:
                raise BuildFailure("RecipeMaterialReference", f"{where}.materialNames names the undeclared material {material_name}", stage="LoadRequest")

    for index, primitive in enumerate(primitives):
        where = f"recipe.primitives[{index}]"
        if primitive["sharedDataFrom"] is not None and primitive["sharedDataFrom"] not in primitive_names:
            raise BuildFailure("RecipeDataReference", f"{where}.sharedDataFrom names an undeclared primitive", stage="LoadRequest")

    instances = recipe["collectionInstances"]
    for index, instance in enumerate(instances):
        where = f"recipe.collectionInstances[{index}]"
        require_exact(
            instance,
            ["name", "instanceType", "collection", "sourceCollection", "location", "rotationEuler", "scale"],
            ["name", "instanceType", "collection", "sourceCollection"],
            where,
        )
        name = require_text(instance["name"], f"{where}.name")
        if name in object_names:
            raise BuildFailure("RecipeNameDuplicate", f"the object name {name} is declared twice", stage="LoadRequest")
        object_names.add(name)
        if instance["instanceType"] != "COLLECTION":
            raise BuildFailure("BuildRequestInvalid", f"{where}.instanceType must be COLLECTION", stage="LoadRequest")
        if instance["collection"] not in known_collections or instance["sourceCollection"] not in known_collections:
            raise BuildFailure("RecipeCollectionReference", f"{where} names an undeclared collection", stage="LoadRequest")

    cameras = recipe["cameras"]
    for index, camera in enumerate(cameras):
        where = f"recipe.cameras[{index}]"
        require_exact(
            camera,
            ["name", "collection", "location", "rotationEuler", "lensMm", "sensorWidthMm", "sensorFitType", "clipStart", "clipEnd"],
            ["name", "collection", "location", "rotationEuler", "lensMm", "sensorWidthMm", "sensorFitType", "clipStart", "clipEnd"],
            where,
        )
        name = require_text(camera["name"], f"{where}.name")
        if name in object_names:
            raise BuildFailure("RecipeNameDuplicate", f"the object name {name} is declared twice", stage="LoadRequest")
        object_names.add(name)
        if camera["collection"] not in known_collections:
            raise BuildFailure("RecipeCollectionReference", f"{where}.collection names an undeclared collection", stage="LoadRequest")
        if camera["sensorFitType"] not in SENSOR_FIT_TYPES:
            raise BuildFailure("BuildRequestInvalid", f"{where}.sensorFitType is not a Blender sensor fit", stage="LoadRequest")
        if require_number(camera["clipEnd"], f"{where}.clipEnd") <= require_number(camera["clipStart"], f"{where}.clipStart"):
            raise BuildFailure("BuildRequestInvalid", f"{where}.clipEnd must be greater than clipStart", stage="LoadRequest")

    return {
        "sceneName": recipe["sceneName"],
        "unit": unit,
        "baseline": baseline,
        "render": render,
        "collections": collections,
        "primitives": primitives,
        "collectionInstances": instances,
        "cameras": cameras,
        "materials": materials,
    }


def parse_arguments(argv):
    if "--" not in argv:
        raise BuildFailure("BuildArguments", "expected <request.json> <summary.json> after a -- separator", stage="Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        raise BuildFailure("BuildArguments", "expected exactly two paths after --: the request and the summary", stage="Arguments")
    return tail[0], tail[1]


# ---------------------------------------------------------------------------------------------
# Naming
# ---------------------------------------------------------------------------------------------


def assert_name_free(id_collection, name, subject, existing=None):
    """Refuse a name Blender would have to rename behind the declaration's back."""
    if existing is not None and name in existing:
        raise BuildFailure("DatablockNameConflict", f"the {subject} name {name} is declared twice in this recipe")
    if name in id_collection:
        raise BuildFailure(
            "DatablockNameConflict",
            f"the {subject} name {name} already exists in the project; the build will not let Blender rename it",
        )


# ---------------------------------------------------------------------------------------------
# Device gate
# ---------------------------------------------------------------------------------------------


def cycles_preferences():
    addon = bpy.context.preferences.addons.get("cycles")
    if addon is None:
        raise BuildFailure("CyclesAddonUnavailable", "the Cycles add-on is not available, so the compute device cannot be verified", stage="Device")
    return addon.preferences


def verify_autoexecution_disabled(stage):
    """Refuse to build when embedded script execution is enabled.

    The isolation guarantee comes from the command line (`--disable-autoexec`
    before any project is opened), but a claim is only worth what it is checked
    against: if a caller ever assembles the invocation differently, this turns the
    silent loss of the guarantee into a named failure.
    """
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise BuildFailure(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; the invocation must pass --disable-autoexec before the project is opened",
            stage=stage,
        )


def scene_cycles_device(scene):
    cycles = getattr(scene, "cycles", None)
    return cycles.device if cycles is not None else None


def apply_device_requirement(scene, render):
    """Prove the requested device exists, or refuse.

    A requested device is a requirement, not a wish: silently rendering on the CPU
    when CUDA was asked for is the failure mode this gate exists to prevent.
    """
    required = render["deviceType"]
    preferences = cycles_preferences()
    preferences.refresh_devices()
    devices = [{"name": device.name, "deviceType": device.type, "enabled": bool(device.use)} for device in preferences.devices]
    available_types = sorted({device["deviceType"] for device in devices})
    engine_type = render["engineType"]

    if required == "CPU":
        required_devices = [device for device in devices if device["deviceType"] == "CPU"]
        binding_type = "RequirementOnly"
        if engine_type == "CYCLES":
            scene.cycles.device = "CPU"
            binding_type = "CyclesDevice"
        if not required_devices:
            # Blender always enumerates its own CPU; an empty answer means the
            # device database itself is unusable and must not be reported as ready.
            raise BuildFailure("UnavailableRenderDevice", "the CPU compute device is not enumerated by Cycles", stage="Device")
        return {
            "requiredDeviceType": required,
            "requiredDeviceVerified": True,
            "availableDeviceTypes": available_types,
            "availableDevices": devices,
            "deviceBindingType": binding_type,
            "boundDeviceNames": [device["name"] for device in required_devices],
        }

    matching = [device for device in devices if device["deviceType"] == required]
    if not matching:
        raise BuildFailure(
            "UnavailableRenderDevice",
            f"the request requires the {required} compute device, but this Blender enumerates only {', '.join(available_types) or 'no device'}; refusing to fall back to CPU",
            stage="Device",
        )
    try:
        preferences.compute_device_type = required
    except (TypeError, ValueError) as error:
        raise BuildFailure(
            "UnavailableRenderDevice",
            f"the request requires the {required} compute device, but this Blender build does not offer that compute device type ({error})",
            stage="Device",
        )
    preferences.refresh_devices()
    for device in preferences.devices:
        device.use = device.type == required
    if engine_type == "CYCLES":
        scene.cycles.device = "GPU"
        binding_type = "CyclesDevice"
    else:
        binding_type = "RequirementOnly"
    enabled = [device.name for device in preferences.devices if device.use]
    if not enabled:
        raise BuildFailure("UnavailableRenderDevice", f"no {required} device could be enabled", stage="Device")
    return {
        "requiredDeviceType": required,
        "requiredDeviceVerified": True,
        "availableDeviceTypes": available_types,
        "availableDevices": devices,
        "deviceBindingType": binding_type,
        "boundDeviceNames": enabled,
    }


# ---------------------------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------------------------


def create_mesh(primitive):
    primitive_type = primitive["primitiveType"]
    parameters = primitive["parameters"]
    if primitive_type == "empty":
        return None
    mesh = bmesh.new()
    try:
        if primitive_type == "cube":
            bmesh.ops.create_cube(mesh, size=require_number(parameters.get("size"), "parameters.size", minimum=1e-6))
        elif primitive_type == "cylinder":
            radius = require_number(parameters.get("radius"), "parameters.radius", minimum=1e-6)
            bmesh.ops.create_cone(
                mesh,
                cap_ends=True,
                cap_tris=False,
                segments=require_integer(parameters.get("vertices"), "parameters.vertices", minimum=3),
                radius1=radius,
                radius2=radius,
                depth=require_number(parameters.get("depth"), "parameters.depth", minimum=1e-6),
            )
        elif primitive_type == "plane":
            bmesh.ops.create_grid(mesh, x_segments=1, y_segments=1, size=require_number(parameters.get("size"), "parameters.size", minimum=1e-6))
        elif primitive_type == "uv_sphere":
            bmesh.ops.create_uvsphere(
                mesh,
                u_segments=require_integer(parameters.get("segments"), "parameters.segments", minimum=3),
                v_segments=require_integer(parameters.get("rings"), "parameters.rings", minimum=2),
                radius=require_number(parameters.get("radius"), "parameters.radius", minimum=1e-6),
            )
        else:
            raise BuildFailure("BuildRequestInvalid", f"unsupported primitive type {primitive_type}")
        datablock = bpy.data.meshes.new(primitive["dataName"] or (primitive["name"] + "Mesh"))
        mesh.to_mesh(datablock)
    finally:
        mesh.free()
    datablock.validate(verbose=False)
    datablock.update()
    return datablock


def build_collections(scene, specification):
    created = {}
    for entry in specification:
        assert_name_free(bpy.data.collections, entry["name"], "collection")
        collection = bpy.data.collections.new(entry["name"])
        parent = scene.collection if entry["parentPath"] is None else created[entry["parentPath"]]
        parent.children.link(collection)
        created[entry["path"]] = collection
    return created


def build_materials(material_specs, target_directory):
    materials = {}
    packed = []
    image_cache = {}
    for specification in material_specs:
        name = specification["name"]
        assert_name_free(bpy.data.materials, name, "material")
        material = bpy.data.materials.new(name)
        material.use_nodes = True
        tree = material.node_tree
        principled = next((node for node in tree.nodes if node.type == "BSDF_PRINCIPLED"), None)
        if principled is None:
            raise BuildFailure("MaterialNodeMissing", f"the material {name} has no Principled BSDF node", stage="Materials")
        base_color = specification["baseColor"]
        principled.inputs["Base Color"].default_value = (base_color[0], base_color[1], base_color[2], 1.0)
        principled.inputs["Metallic"].default_value = require_number(specification["metallic"], "materials.metallic", minimum=0.0, maximum=1.0)
        principled.inputs["Roughness"].default_value = require_number(specification["roughness"], "materials.roughness", minimum=0.0, maximum=1.0)
        emission = specification["emissionColor"]
        principled.inputs["Emission Color"].default_value = (emission[0], emission[1], emission[2], 1.0)
        principled.inputs["Emission Strength"].default_value = require_number(specification["emissionStrength"], "materials.emissionStrength", minimum=0.0)
        for texture_index, texture in enumerate(specification["textures"]):
            image_name = texture["imageName"]
            if image_name in image_cache:
                # Two materials may share one image datablock. The declaration is
                # required to agree with itself, which the schema already proved.
                image, texture_packed = image_cache[image_name]
            else:
                image, texture_packed = load_image(texture, target_directory)
                image_cache[image_name] = (image, texture_packed)
                if texture_packed is not None:
                    packed.append(texture_packed)
            node = tree.nodes.new("ShaderNodeTexImage")
            node.name = f"Image {image_name}"
            node.label = image_name
            node.image = image
            node.location = (-420.0, -160.0 * texture_index)
            tree.links.new(node.outputs["Color"], principled.inputs["Base Color"])
        materials[name] = material
    return materials, packed


def load_image(texture, target_directory):
    absolute = texture["absolutePath"]
    if not os.path.isfile(absolute):
        raise BuildFailure(
            "MissingTextureDependency",
            f"the declared texture {texture['imageName']} has no readable file at its declared location",
            stage="Textures",
        )
    image_name = texture["imageName"]
    assert_name_free(bpy.data.images, image_name, "image")
    image = bpy.data.images.load(absolute, check_existing=False)
    try:
        image.name = image_name
        image.colorspace_settings.name = texture["colorSpaceType"]
        width, height = image.size
        if width <= 0 or height <= 0:
            raise BuildFailure("MissingTextureDependency", f"the declared texture {image_name} could not be decoded", stage="Textures")
        packed_summary = None
        if texture["packImages"]:
            image.pack()
            if image.packed_file is None:
                raise BuildFailure("TexturePackFailed", f"the texture {image_name} could not be packed into the project", stage="Textures")
            data = image.packed_file.data
            raw = bytes(data) if isinstance(data, (bytes, bytearray)) else str(data).encode("latin-1")
            packed_summary = {
                "imageName": image_name,
                "bytes": len(raw),
                "sha256": "sha256:" + hashlib.sha256(raw).hexdigest(),
            }
        # The reference is made relative after the bytes are read and packed: a
        # relative path only resolves once the project itself has a location, so
        # reading it earlier would measure the unresolvable path, not the texture.
        # Forward slashes keep the reference portable across hosts.
        image.filepath = bpy.path.relpath(absolute, start=target_directory).replace("\\", "/")
        return image, packed_summary
    except BuildFailure:
        raise
    except RuntimeError as error:
        raise BuildFailure("MissingTextureDependency", f"the declared texture {image_name} could not be loaded ({error})", stage="Textures")


def build_object(scene, specification, collection, data, material_lookup):
    name = specification["name"]
    assert_name_free(bpy.data.objects, name, "object")
    obj = bpy.data.objects.new(name, data)
    obj.rotation_mode = "XYZ"
    obj.location = tuple(require_vector(specification["location"], f"{name}.location", (0.0, 0.0, 0.0)))
    obj.rotation_euler = tuple(require_vector(specification["rotationEuler"], f"{name}.rotationEuler", (0.0, 0.0, 0.0)))
    obj.scale = tuple(require_vector(specification["scale"], f"{name}.scale", (1.0, 1.0, 1.0)))
    collection.objects.link(obj)
    for material_name in specification["materialNames"]:
        obj.data.materials.append(material_lookup[material_name])
    return obj


def build_collection_instance(specification, collection, source_collection):
    name = specification["name"]
    assert_name_free(bpy.data.objects, name, "object")
    obj = bpy.data.objects.new(name, None)
    obj.rotation_mode = "XYZ"
    obj.instance_type = "COLLECTION"
    obj.instance_collection = source_collection
    obj.empty_display_type = "PLAIN_AXES"
    obj.location = tuple(require_vector(specification["location"], f"{name}.location", (0.0, 0.0, 0.0)))
    obj.rotation_euler = tuple(require_vector(specification["rotationEuler"], f"{name}.rotationEuler", (0.0, 0.0, 0.0)))
    obj.scale = tuple(require_vector(specification["scale"], f"{name}.scale", (1.0, 1.0, 1.0)))
    collection.objects.link(obj)
    return obj


def build_camera(specification, collection):
    name = specification["name"]
    data_name = name + "Camera"
    assert_name_free(bpy.data.cameras, data_name, "camera")
    camera = bpy.data.cameras.new(data_name)
    camera.lens = require_number(specification["lensMm"], f"{name}.lensMm", minimum=1.0)
    camera.sensor_width = require_number(specification["sensorWidthMm"], f"{name}.sensorWidthMm", minimum=1.0)
    camera.sensor_fit = specification["sensorFitType"]
    camera.clip_start = require_number(specification["clipStart"], f"{name}.clipStart", minimum=1e-5)
    camera.clip_end = require_number(specification["clipEnd"], f"{name}.clipEnd", minimum=1e-4)
    assert_name_free(bpy.data.objects, name, "object")
    obj = bpy.data.objects.new(name, camera)
    obj.rotation_mode = "XYZ"
    obj.location = tuple(require_vector(specification["location"], f"{name}.location", (0.0, 0.0, 0.0)))
    obj.rotation_euler = tuple(require_vector(specification["rotationEuler"], f"{name}.rotationEuler", (0.0, 0.0, 0.0)))
    collection.objects.link(obj)
    return obj


# ---------------------------------------------------------------------------------------------
# Main build
# ---------------------------------------------------------------------------------------------


def remap_references(original_directory, target_directory):
    """Rebase every relative asset reference of a copied baseline.

    A `.blend` stores relative references against *its own* directory. When the
    baseline is copied into an isolated output directory, `//textures/a.png` would
    start pointing at the copy's directory and silently lose the asset. The copy is
    therefore opened and each relative reference is re-expressed against the new
    location, so the isolated project keeps finding its dependencies while the
    baseline keeps its bytes.

    Absolute references are left untouched: they are already host absolute and
    remapping them would change a deliberate decision made by the project author.
    """

    def rebase(id_block):
        raw = getattr(id_block, "filepath", "")
        if not isinstance(raw, str) or not raw.startswith("//"):
            return
        relative = raw[2:].replace("\\", "/")
        absolute = os.path.normpath(os.path.join(original_directory, relative))
        id_block.filepath = bpy.path.relpath(absolute, start=target_directory).replace("\\", "/")

    for image in bpy.data.images:
        rebase(image)
    for library in bpy.data.libraries:
        rebase(library)
    for sound in bpy.data.sounds:
        rebase(sound)
    for clip in bpy.data.movieclips:
        rebase(clip)
    for font in bpy.data.fonts:
        rebase(font)
    for cache in bpy.data.cache_files:
        rebase(cache)
    for volume in bpy.data.volumes:
        rebase(volume)


def run(request_path, summary_path):
    started_at = time.monotonic()
    started_utc = utc_now()
    with open(request_path, "r", encoding="utf-8") as handle:
        request = json.load(handle)
    target_path, recipe = validate_request(request)
    target_directory = os.path.dirname(target_path)
    if not os.path.isdir(target_directory):
        os.makedirs(target_directory, exist_ok=True)

    baseline = recipe["baseline"]
    verify_autoexecution_disabled("Baseline")
    if baseline["baselineType"] == "File":
        source_path = require_text(baseline.get("absolutePath"), "recipe.baseline.absolutePath", maximum_bytes=4096, allow_absolute=True)
        opened_from = require_text(baseline.get("copyPath"), "recipe.baseline.copyPath", maximum_bytes=4096, allow_absolute=True)
        if not os.path.isfile(opened_from):
            raise BuildFailure("BaselineMissing", "the isolated copy of the baseline project is not readable", stage="Baseline")
        if not os.path.isfile(source_path):
            raise BuildFailure("BaselineMissing", "the declared baseline project is not readable", stage="Baseline")
        if os.path.normcase(os.path.realpath(source_path)) == os.path.normcase(os.path.realpath(opened_from)):
            raise BuildFailure("BaselineOverwriteRefused", "the baseline is the build target; a read only baseline must never be overwritten", stage="Baseline")
        bpy.ops.wm.open_mainfile(filepath=opened_from, load_ui=False, use_scripts=False)
        remap_references(os.path.dirname(source_path), os.path.dirname(opened_from))
    else:
        opened_from = None
        bpy.ops.wm.read_factory_settings(use_empty=True)
        verify_autoexecution_disabled("Baseline")

    scene = bpy.context.scene
    if recipe["sceneName"]:
        if recipe["sceneName"] != scene.name and recipe["sceneName"] in bpy.data.scenes:
            raise BuildFailure("DatablockNameConflict", f"the scene name {recipe['sceneName']} already exists in the project", stage="Build")
        scene.name = recipe["sceneName"]

    unit = recipe["unit"]
    scene.unit_settings.system = unit["unitSystem"]
    scene.unit_settings.scale_length = require_number(unit["scaleLength"], "recipe.unit.scaleLength", minimum=1e-6)

    render = recipe["render"]
    try:
        scene.render.engine = render["engineType"]
    except (TypeError, ValueError) as error:
        raise BuildFailure("UnsupportedRenderEngine", f"this Blender build does not offer the render engine {render['engineType']} ({error})", stage="Device")
    if scene.render.engine != render["engineType"]:
        raise BuildFailure(
            "UnsupportedRenderEngine",
            f"the render engine was refused: asked for {render['engineType']} and the scene reports {scene.render.engine}",
            stage="Device",
        )
    if render.get("samples") is not None:
        if render["engineType"] == "CYCLES":
            scene.cycles.samples = require_integer(render["samples"], "recipe.render.samples", minimum=1)
        elif render["engineType"] == "BLENDER_EEVEE_NEXT":
            scene.eevee.taa_render_samples = require_integer(render["samples"], "recipe.render.samples", minimum=1)
        else:
            raise BuildFailure("UnsupportedParameterForEngine", "recipe.render.samples has no meaning for the WORKBENCH engine", stage="Device")
    device = apply_device_requirement(scene, render)

    collections = build_collections(scene, recipe["collections"])
    materials, packed_images = build_materials(recipe["materials"], target_directory)

    meshes = {}
    objects = []
    for primitive in recipe["primitives"]:
        name = primitive["name"]
        if primitive["primitiveType"] == "empty":
            assert_name_free(bpy.data.objects, name, "object")
            obj = bpy.data.objects.new(name, None)
            obj.empty_display_type = "PLAIN_AXES"
            obj.rotation_mode = "XYZ"
            obj.location = tuple(require_vector(primitive["location"], f"{name}.location", (0.0, 0.0, 0.0)))
            obj.rotation_euler = tuple(require_vector(primitive["rotationEuler"], f"{name}.rotationEuler", (0.0, 0.0, 0.0)))
            obj.scale = tuple(require_vector(primitive["scale"], f"{name}.scale", (1.0, 1.0, 1.0)))
            collections[primitive["collection"]].objects.link(obj)
            if primitive["materialNames"]:
                raise BuildFailure("MaterialSlotOnEmpty", f"the empty object {name} cannot carry a material slot", stage="Build")
            objects.append(obj)
            continue
        if primitive["sharedDataFrom"] is not None:
            data = meshes[primitive["sharedDataFrom"]]
        else:
            data = create_mesh(primitive)
            meshes[name] = data
        objects.append(build_object(scene, primitive, collections[primitive["collection"]], data, materials))

    for instance in recipe["collectionInstances"]:
        build_collection_instance(instance, collections[instance["collection"]], collections[instance["sourceCollection"]])

    for camera_specification in recipe["cameras"]:
        build_camera(camera_specification, collections[camera_specification["collection"]])

    # A project without a camera is legitimate (an asset only scene), so it is not
    # refused here. The readback records it as a warning, and a recipe that *does*
    # declare a camera is proved by the declaration comparison instead.
    has_camera = any(obj.type == "CAMERA" for obj in bpy.data.objects)

    manifest = {
        "manifestVersion": "1.0.0",
        "buildId": request["buildId"],
        "recipeDigest": request["recipeDigest"],
        "recipeVersion": request["recipe"]["recipeVersion"],
        "sceneName": scene.name,
        "unitSystem": unit["unitSystem"],
        "scaleLength": scene.unit_settings.scale_length,
        "upAxis": unit["upAxis"],
        "forwardAxis": unit["forwardAxis"],
        "engineType": scene.render.engine,
        "requiredDeviceType": device["requiredDeviceType"],
        "requiredDeviceVerified": device["requiredDeviceVerified"],
        "deviceBindingType": device["deviceBindingType"],
        "boundDeviceNames": device["boundDeviceNames"],
        "availableDeviceTypes": device["availableDeviceTypes"],
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "builtAtUtc": utc_now(),
    }
    scene[MANIFEST_KEY] = json.dumps(manifest, ensure_ascii=False, sort_keys=True)

    if not os.path.isabs(target_path):
        raise BuildFailure("BuildTargetPath", "the target path stopped being absolute", stage="Save")
    bpy.ops.wm.save_as_mainfile(filepath=target_path, check_existing=False, compress=False, relative_remap=False)
    if not os.path.isfile(target_path):
        raise BuildFailure("SaveFailed", "Blender reported a save but the target file does not exist", stage="Save")
    saved_path = bpy.data.filepath
    if os.path.normcase(os.path.realpath(saved_path)) != os.path.normcase(os.path.realpath(target_path)):
        raise BuildFailure("SaveFailed", "Blender saved to a different location than the request named", stage="Save")

    summary = {
        "summaryVersion": SUMMARY_VERSION,
        "statusType": "Built",
        "startedAtUtc": started_utc,
        "completedAtUtc": utc_now(),
        "durationMs": int(round((time.monotonic() - started_at) * 1000)),
        "targetPath": target_path,
        "targetBytes": os.path.getsize(target_path),
        "targetSha256": sha256_file(target_path),
        "recipeDigest": request["recipeDigest"],
        "recipeVersion": request["recipe"]["recipeVersion"],
        "buildId": request["buildId"],
        "blenderVersion": bpy.app.version_string,
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "baseline": {
            "baselineType": baseline["baselineType"],
            "openedFrom": opened_from,
            "sourcePath": baseline.get("absolutePath") if baseline["baselineType"] == "File" else None,
        },
        "sceneName": scene.name,
        "unit": {
            "unitSystem": scene.unit_settings.system,
            "scaleLength": scene.unit_settings.scale_length,
            "upAxis": unit["upAxis"],
            "forwardAxis": unit["forwardAxis"],
        },
        "render": {
            "engineType": scene.render.engine,
            "cyclesDevice": scene_cycles_device(scene),
            "requiredDeviceType": device["requiredDeviceType"],
            "requiredDeviceVerified": device["requiredDeviceVerified"],
            "deviceBindingType": device["deviceBindingType"],
            "availableDeviceTypes": device["availableDeviceTypes"],
            "availableDevices": device["availableDevices"],
            "boundDeviceNames": device["boundDeviceNames"],
        },
        "counts": {
            "collections": len(bpy.data.collections),
            "objects": len(bpy.data.objects),
            "meshes": len(bpy.data.meshes),
            "cameras": len(bpy.data.cameras),
            "materials": len(bpy.data.materials),
            "images": len(bpy.data.images),
            "packedImages": len([image for image in bpy.data.images if image.packed_file is not None]),
        },
        "packedImages": packed_images,
        "nativeManifest": manifest,
        "hasCamera": has_camera,
        "diagnostics": ([] if has_camera else [{"code": "ProjectWithoutCamera", "severityType": "Warning", "message": "the built project has no camera"}]),
    }
    write_document(summary_path, summary)
    print("MAHO_BUILD_SUMMARY " + json.dumps({"statusType": "Built", "targetBytes": summary["targetBytes"]}, ensure_ascii=False))
    return summary


def main():
    argv = list(sys.argv)
    try:
        request_path, summary_path = parse_arguments(argv)
    except BuildFailure as failure:
        print("MAHO_BUILD_FAILURE " + json.dumps({"errorType": failure.error_type, "message": str(failure)}, ensure_ascii=False))
        raise
    try:
        run(request_path, summary_path)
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
        print("MAHO_BUILD_FAILURE " + json.dumps({"errorType": failure.error_type, "stage": failure.stage}, ensure_ascii=False))
        raise RuntimeError(f"{failure.error_type}: {failure}") from failure
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        document = {
            "summaryVersion": SUMMARY_VERSION,
            "statusType": "Failed",
            "errorType": "BuildCrashed",
            "stage": "Build",
            "diagnostics": [{"code": "BuildCrashed", "severityType": "Error", "message": str(error)}],
            "traceback": traceback.format_exc(),
            "completedAtUtc": utc_now(),
        }
        try:
            write_document(summary_path, document)
        except OSError:
            pass
        print("MAHO_BUILD_FAILURE " + json.dumps({"errorType": "BuildCrashed", "message": str(error)}, ensure_ascii=False))
        raise


if __name__ == "__main__":
    main()
