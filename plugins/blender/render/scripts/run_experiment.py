"""Render one controlled comparison experiment inside Blender.

This script is executed by a real Blender process, never imported:

    blender --background --factory-startup --disable-autoexec \\
            --python-exit-code 3 --python run_experiment.py -- <request.json> <report.json>

Two modes, one script
---------------------
`Inventory`  open the isolated copy of the source project, prove that every
             declared camera exists, read its exact world matrix and optics, pin
             the fixed conditions and report what actually took effect. Nothing
             is rendered, nothing is saved.
`Render`     for every requested condition: open the same isolated copy again,
             re-prove the fixed conditions and the camera matrices against the
             locked inventory, apply that condition's variable values, read the
             target back, render one PNG, hash the bytes and record the timings.

Why every condition re-opens the file
-------------------------------------
Re-opening the source copy per condition is what makes the comparison mean
something. Everything that is not a declared variable is then identical across
conditions *by construction*, not by good intentions: denoising, film settings,
texture paths and every other scene setting come from the same bytes. A variable
can only change what it explicitly names, and a value that fails to apply is
detected by reading the target back instead of trusting the assignment.

Failure is explicit and structured
----------------------------------
A missing camera, an unavailable device, a fixed condition that drifted, a target
that does not exist or a value that did not take effect is written to the report
with a named code, and the process exits non zero (`--python-exit-code`). An exit
code of 0 is never the evidence; the report is.

Nothing in this file names a scene, a material, a camera or a project: the whole
experiment comes from the request (R0).
"""

import hashlib
import json
import os
import sys
import tempfile
import time
import traceback
import zlib
from datetime import datetime, timezone

import bpy

REQUEST_VERSION = "1.0.0"
REPORT_VERSION = "1.0.0"
MINIMUM_BLENDER_VERSION = (4, 0, 0)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
REPORT_MARKER = "MAHO_EXPERIMENT_REPORT"
FAILURE_MARKER = "MAHO_EXPERIMENT_FAILURE"

MODE_TYPES = ("Inventory", "Render")
VARIABLE_TYPES = (
    "MaterialInputToggle",
    "MaterialNodeParam",
    "ObjectVisibility",
    "CollectionVisibility",
    "WorldParam",
)
ENGINE_TYPES = ("CYCLES", "BLENDER_EEVEE_NEXT", "WORKBENCH")
DEVICE_TYPES = ("CPU", "CUDA", "OPTIX", "HIP", "METAL", "ONEAPI")
DEFAULT_NODE_NAME = "Principled BSDF"


class ExperimentRefusal(Exception):
    """A refusal that must reach the caller as structured evidence."""

    def __init__(self, error_type, message, stage="Experiment", diagnostics=None):
        super().__init__(message)
        self.error_type = error_type
        self.stage = stage
        self.diagnostics = diagnostics or [failure_entry(error_type, "Experiment", stage, message)]


def failure_entry(code, subject_type, subject, message, detail_type=None, condition_key=None):
    return {
        "code": code,
        "severityType": "Error",
        "subjectType": subject_type,
        "subject": subject,
        "message": message,
        "detailType": detail_type,
        "conditionKey": condition_key,
    }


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


def digest_of(value):
    text = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def text_of(value):
    """Normalise a Blender build string, which some releases expose as bytes."""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    if value is None:
        return None
    return str(value)


# ---------------------------------------------------------------------------------------------
# Request validation
# ---------------------------------------------------------------------------------------------


def require_mapping(value, label):
    if not isinstance(value, dict):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be an object", stage="LoadRequest")
    return value


def require_exact(value, allowed, required, label):
    require_mapping(value, label)
    for key in value:
        if key not in allowed:
            raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.{key} is not a member of {label}", stage="LoadRequest")
    for key in required:
        if key not in value:
            raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.{key} is required", stage="LoadRequest")
    return value


def require_text(value, label, maximum_bytes=4096, allow_absolute=False):
    if not isinstance(value, str) or value == "":
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be a non-empty string", stage="LoadRequest")
    if value != value.strip():
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must not start or end with whitespace", stage="LoadRequest")
    if any(ord(character) < 32 for character in value):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must not contain control characters", stage="LoadRequest")
    if len(value.encode("utf-8")) > maximum_bytes:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} is too long", stage="LoadRequest")
    if not allow_absolute and ("/" in value or "\\" in value):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must not contain a path separator", stage="LoadRequest")
    return value


def require_number(value, label, minimum=None, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be a number", stage="LoadRequest")
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be finite", stage="LoadRequest")
    if minimum is not None and number < minimum:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be at least {minimum}", stage="LoadRequest")
    if maximum is not None and number > maximum:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be at most {maximum}", stage="LoadRequest")
    return number


def require_integer(value, label, minimum=0, maximum=None):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be an integer", stage="LoadRequest")
    if value < minimum:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be at least {minimum}", stage="LoadRequest")
    if maximum is not None and value > maximum:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} must be at most {maximum}", stage="LoadRequest")
    return value


def validate_fixed_conditions(value, label):
    require_exact(
        value,
        ["resolution", "samples", "engineType", "deviceType", "colorManagement", "fileFormat"],
        ["resolution", "engineType", "deviceType", "colorManagement", "fileFormat"],
        label,
    )
    resolution = require_exact(value["resolution"], ["width", "height"], ["width", "height"], f"{label}.resolution")
    color = require_exact(
        value["colorManagement"],
        ["displayDevice", "viewTransform", "look", "exposure", "gamma"],
        ["displayDevice", "viewTransform", "exposure", "gamma"],
        f"{label}.colorManagement",
    )
    if value["engineType"] not in ENGINE_TYPES:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.engineType is not a render engine", stage="LoadRequest")
    if value["deviceType"] not in DEVICE_TYPES:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.deviceType is not a compute device", stage="LoadRequest")
    samples = value.get("samples")
    if samples is not None:
        samples = require_integer(samples, f"{label}.samples", minimum=1, maximum=1000000)
        if value["engineType"] == "WORKBENCH":
            raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.samples has no meaning for WORKBENCH", stage="LoadRequest")
    elif value["engineType"] != "WORKBENCH":
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.samples is required", stage="LoadRequest")
    if value["fileFormat"] != "PNG":
        raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.fileFormat must be PNG", stage="LoadRequest")
    return {
        "resolution": {
            "width": require_integer(resolution["width"], f"{label}.resolution.width", minimum=1, maximum=16384),
            "height": require_integer(resolution["height"], f"{label}.resolution.height", minimum=1, maximum=16384),
        },
        "samples": samples,
        "engineType": value["engineType"],
        "deviceType": value["deviceType"],
        "colorManagement": {
            "displayDevice": require_text(color["displayDevice"], f"{label}.colorManagement.displayDevice", maximum_bytes=120),
            "viewTransform": require_text(color["viewTransform"], f"{label}.colorManagement.viewTransform", maximum_bytes=120),
            "look": require_text(color.get("look", "None"), f"{label}.colorManagement.look", maximum_bytes=120),
            "exposure": require_number(color["exposure"], f"{label}.colorManagement.exposure"),
            "gamma": require_number(color["gamma"], f"{label}.colorManagement.gamma"),
        },
        "fileFormat": "PNG",
    }


def validate_target(variable_type, target, label):
    if variable_type == "MaterialInputToggle":
        require_exact(target, ["materialName", "nodeName", "inputName"], ["materialName", "nodeName", "inputName"], label)
        return {
            "materialName": require_text(target["materialName"], f"{label}.materialName", maximum_bytes=255),
            "nodeName": require_text(target["nodeName"], f"{label}.nodeName", maximum_bytes=255),
            "inputName": require_text(target["inputName"], f"{label}.inputName", maximum_bytes=255),
        }
    if variable_type == "MaterialNodeParam":
        allowed = ["materialName", "nodeName", "inputName", "propertyName"]
        require_mapping(target, label)
        for key in target:
            if key not in allowed:
                raise ExperimentRefusal("ExperimentRequestInvalid", f"{label}.{key} is not a member of {label}", stage="LoadRequest")
        normalized = {
            "materialName": require_text(target["materialName"], f"{label}.materialName", maximum_bytes=255),
            "nodeName": require_text(target["nodeName"], f"{label}.nodeName", maximum_bytes=255),
        }
        if ("inputName" in target) == ("propertyName" in target):
            raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} needs exactly one of inputName or propertyName", stage="LoadRequest")
        if "inputName" in target:
            normalized["inputName"] = require_text(target["inputName"], f"{label}.inputName", maximum_bytes=255)
        if "propertyName" in target:
            normalized["propertyName"] = require_text(target["propertyName"], f"{label}.propertyName", maximum_bytes=255)
        return normalized
    if variable_type == "ObjectVisibility":
        require_exact(target, ["objectName"], ["objectName"], label)
        return {"objectName": require_text(target["objectName"], f"{label}.objectName", maximum_bytes=255)}
    if variable_type == "CollectionVisibility":
        require_exact(target, ["collectionName"], ["collectionName"], label)
        return {"collectionName": require_text(target["collectionName"], f"{label}.collectionName", maximum_bytes=255)}
    if variable_type == "WorldParam":
        require_exact(target, ["nodeName", "inputName"], ["nodeName", "inputName"], label)
        return {
            "nodeName": require_text(target["nodeName"], f"{label}.nodeName", maximum_bytes=255),
            "inputName": require_text(target["inputName"], f"{label}.inputName", maximum_bytes=255),
        }
    raise ExperimentRefusal("ExperimentRequestInvalid", f"{label} has unsupported variableType {variable_type}", stage="LoadRequest")


def validate_request(request):
    require_mapping(request, "request")
    if request.get("requestVersion") != REQUEST_VERSION:
        raise ExperimentRefusal("ExperimentRequestVersion", f"request.requestVersion must be {REQUEST_VERSION}", stage="LoadRequest")
    mode_type = request.get("modeType")
    if mode_type not in MODE_TYPES:
        raise ExperimentRefusal("ExperimentRequestInvalid", f"request.modeType must be one of {', '.join(MODE_TYPES)}", stage="LoadRequest")
    required = ["requestVersion", "experimentId", "modeType", "sourceBlendPath", "outputDirectory", "fixedConditions", "cameras"]
    allowed = required + ["requireSelfContained"]
    if not isinstance(request.get("requireSelfContained", False), bool):
        raise ExperimentRefusal("ExperimentRequestInvalid", "requireSelfContained must be a boolean", stage="LoadRequest")
    if mode_type == "Render":
        allowed = allowed + ["lockedFixedConditionsObserved", "conditions"]
        required = required + ["lockedFixedConditionsObserved", "conditions"]
    require_exact(request, allowed, required, "request")
    source_path = require_text(request["sourceBlendPath"], "request.sourceBlendPath", maximum_bytes=4096, allow_absolute=True)
    if not os.path.isabs(source_path):
        raise ExperimentRefusal("ExperimentRequestInvalid", "request.sourceBlendPath must be absolute", stage="LoadRequest")
    if not source_path.lower().endswith(".blend"):
        raise ExperimentRefusal("ExperimentRequestInvalid", "request.sourceBlendPath must end with .blend", stage="LoadRequest")
    output_directory = require_text(request["outputDirectory"], "request.outputDirectory", maximum_bytes=4096, allow_absolute=True)
    if not os.path.isabs(output_directory):
        raise ExperimentRefusal("ExperimentRequestInvalid", "request.outputDirectory must be absolute", stage="LoadRequest")
    fixed_conditions = validate_fixed_conditions(request["fixedConditions"], "request.fixedConditions")
    cameras = request["cameras"]
    if not isinstance(cameras, list) or not cameras:
        raise ExperimentRefusal("ExperimentRequestInvalid", "request.cameras must be a non-empty array", stage="LoadRequest")
    normalized_cameras = []
    for index, camera in enumerate(cameras):
        where = f"request.cameras[{index}]"
        if mode_type == "Inventory":
            require_exact(camera, ["name"], ["name"], where)
            normalized_cameras.append({"name": require_text(camera["name"], f"{where}.name", maximum_bytes=255)})
        else:
            require_exact(camera, ["name", "cameraDigest"], ["name", "cameraDigest"], where)
            normalized_cameras.append(
                {
                    "name": require_text(camera["name"], f"{where}.name", maximum_bytes=255),
                    "cameraDigest": require_text(camera["cameraDigest"], f"{where}.cameraDigest", maximum_bytes=128),
                }
            )
    conditions = []
    locked_observed = None
    if mode_type == "Render":
        locked_observed = require_mapping(request["lockedFixedConditionsObserved"], "request.lockedFixedConditionsObserved")
        raw_conditions = request["conditions"]
        if not isinstance(raw_conditions, list):
            raise ExperimentRefusal("ExperimentRequestInvalid", "request.conditions must be an array", stage="LoadRequest")
        for index, condition in enumerate(raw_conditions):
            where = f"request.conditions[{index}]"
            require_exact(condition, ["conditionKey", "cameraName", "framePath", "assignments"], ["conditionKey", "cameraName", "framePath", "assignments"], where)
            assignments_raw = condition["assignments"]
            if not isinstance(assignments_raw, list):
                raise ExperimentRefusal("ExperimentRequestInvalid", f"{where}.assignments must be an array", stage="LoadRequest")
            assignments = []
            for assignment_index, assignment in enumerate(assignments_raw):
                assignment_where = f"{where}.assignments[{assignment_index}]"
                require_exact(assignment, ["variableId", "variableType", "target", "level"], ["variableId", "variableType", "target", "level"], assignment_where)
                variable_type = assignment["variableType"]
                if variable_type not in VARIABLE_TYPES:
                    raise ExperimentRefusal("ExperimentRequestInvalid", f"{assignment_where}.variableType is not supported", stage="LoadRequest")
                assignments.append(
                    {
                        "variableId": require_text(assignment["variableId"], f"{assignment_where}.variableId", maximum_bytes=64),
                        "variableType": variable_type,
                        "target": validate_target(variable_type, assignment["target"], f"{assignment_where}.target"),
                        "level": assignment["level"],
                    }
                )
            frame_path = require_text(condition["framePath"], f"{where}.framePath", maximum_bytes=4096, allow_absolute=True)
            if not os.path.isabs(frame_path) or not frame_path.lower().endswith(".png"):
                raise ExperimentRefusal("ExperimentRequestInvalid", f"{where}.framePath must be an absolute .png path", stage="LoadRequest")
            conditions.append(
                {
                    "conditionKey": require_text(condition["conditionKey"], f"{where}.conditionKey", maximum_bytes=4096, allow_absolute=True),
                    "cameraName": require_text(condition["cameraName"], f"{where}.cameraName", maximum_bytes=255),
                    "framePath": frame_path,
                    "assignments": assignments,
                }
            )
    return {
        "experimentId": require_text(request["experimentId"], "request.experimentId", maximum_bytes=128),
        "modeType": mode_type,
        "sourceBlendPath": source_path,
        "requireSelfContained": request.get("requireSelfContained", False),
        "outputDirectory": output_directory,
        "fixedConditions": fixed_conditions,
        "cameras": normalized_cameras,
        "lockedFixedConditionsObserved": locked_observed,
        "conditions": conditions,
    }


def parse_arguments(argv):
    if "--" not in argv:
        raise ExperimentRefusal("ExperimentArguments", "expected <request.json> <report.json> after a -- separator", stage="Arguments")
    tail = argv[argv.index("--") + 1 :]
    if len(tail) != 2:
        raise ExperimentRefusal("ExperimentArguments", "expected exactly two paths after --: the request and the report", stage="Arguments")
    return tail[0], tail[1]


# ---------------------------------------------------------------------------------------------
# Scene inspection
# ---------------------------------------------------------------------------------------------


def verify_autoexecution_disabled(stage):
    if bpy.context.preferences.filepaths.use_scripts_auto_execute:
        raise ExperimentRefusal(
            "AutoExecutionEnabled",
            "automatic Python execution is enabled; the invocation must pass --disable-autoexec before the project is opened",
            stage=stage,
        )


def verify_isolation(require_self_contained, stage):
    # Compositor groups are ID blocks in their own right, at every nesting depth.
    # Reject rather than muting nodes, since mute and links can be animated.
    trees = [getattr(scene, "compositing_node_group", None) or getattr(scene, "node_tree", None)
             for scene in bpy.data.scenes]
    trees.extend(group for group in bpy.data.node_groups if group.type == "COMPOSITING")
    for tree in trees:
        if tree and any(node.bl_idname == "CompositorNodeOutputFile" for node in tree.nodes):
            raise ExperimentRefusal("UncontrolledOutput", "a compositor File Output can write outside the controlled frame", stage=stage)
    if not require_self_contained:
        return
    # Blender's ID path walker skips packed data, unlike a scan of raw
    # filepath strings. The latter also includes assets in the startup UI.
    if bpy.data.libraries:
        raise ExperimentRefusal("ExternalDependency", "linked libraries are not isolated inside the source copy", stage=stage)
    for image in bpy.data.images:
        if image.source in {"FILE", "TILED", "SEQUENCE", "MOVIE"} and (
            image.source in {"SEQUENCE", "MOVIE"} or not image.packed_file or
            len(image.packed_files) < len(image.tiles) or any(not packed.packed_file.size for packed in image.packed_files)
        ):
            raise ExperimentRefusal("ExternalDependency", f"image {image.name!r} is not a self-contained still image", stage=stage)
    if not hasattr(bpy.data, "file_path_map"):
        raise ExperimentRefusal("ExternalDependency", "this Blender cannot verify external ID dependencies", stage=stage)
    for block, paths in bpy.data.file_path_map(include_libraries=True).items():
        if paths:
            raise ExperimentRefusal("ExternalDependency", f"{block.bl_rna.identifier} {block.name!r} references an external resource", stage=stage)


def open_source(source_path, stage, require_self_contained):
    if not os.path.isfile(source_path):
        raise ExperimentRefusal("SourceMissing", "the isolated source copy is not a readable file", stage=stage)
    bpy.ops.wm.open_mainfile(filepath=source_path, load_ui=False, use_scripts=False)
    verify_autoexecution_disabled(stage)
    opened_path = bpy.data.filepath
    if not isinstance(opened_path, str) or os.path.normcase(os.path.realpath(opened_path)) != os.path.normcase(os.path.realpath(source_path)):
        raise ExperimentRefusal("SourceOpenFailed", "Blender opened a different project than the requested source", stage=stage)
    if len(bpy.data.scenes) == 0:
        raise ExperimentRefusal("SourceOpenFailed", "the project opened without a scene", stage=stage)
    verify_isolation(require_self_contained, stage)
    return bpy.context.scene


def optical_distance(camera, dof):
    target = dof.focus_object
    if target is None:
        return float(dof.focus_distance)
    transform = target.matrix_world
    if dof.focus_subtarget:
        pose = getattr(target, "pose", None)
        bone = pose.bones.get(dof.focus_subtarget) if pose else None
        if bone is None:
            raise ExperimentRefusal("UnsupportedCamera", "cannot resolve the camera's focus bone", stage="Camera")
        transform = transform @ bone.matrix
    # Blender DOF uses distance along the optical axis, not range to the
    # centre of the target. A lateral move on the same focus plane is neutral.
    axis = camera.matrix_world.col[2].to_3d().normalized()
    return abs((transform.translation - camera.matrix_world.translation).dot(axis))


def depth_of_field(camera):
    dof = camera.data.dof
    if not dof.use_dof:
        return None
    return {
        "focusDistance": optical_distance(camera, dof),
        "apertureFstop": dof.aperture_fstop,
        "apertureBlades": dof.aperture_blades,
        "apertureRotation": dof.aperture_rotation if dof.aperture_blades else None,
        "apertureRatio": dof.aperture_ratio,
    }


def panorama_settings(data):
    parameters = {
        "EQUIRECTANGULAR": ["latitude_min", "latitude_max", "longitude_min", "longitude_max"],
        "EQUIANGULAR_CUBEMAP_FACE": [],
        "MIRRORBALL": [],
        "FISHEYE_EQUIDISTANT": ["fisheye_fov"],
        "FISHEYE_EQUISOLID": ["fisheye_fov", "fisheye_lens", "sensor_width", "sensor_height", "sensor_fit"],
        "FISHEYE_LENS_POLYNOMIAL": ["fisheye_fov", "sensor_width", "sensor_height", "sensor_fit"] +
                                  [f"fisheye_polynomial_k{i}" for i in range(5)],
        "CENTRAL_CYLINDRICAL": ["central_cylindrical_range_u_min", "central_cylindrical_range_u_max",
                                "central_cylindrical_range_v_min", "central_cylindrical_range_v_max",
                                "central_cylindrical_radius"],
    }
    mode = getattr(data, "panorama_type", None)
    if mode not in parameters:
        raise ExperimentRefusal("UnsupportedCamera", "cannot verify the panoramic projection", stage="Camera")
    return {"panoramaType": mode, **{key: getattr(data, key) for key in parameters[mode]}}


def capture_identity(scene, camera):
    """Describe the effective image, independent of object labels and editor state."""
    data = camera.data
    render = scene.render
    editor = scene.sequence_editor
    if (data.type not in {"ORTHO", "PERSP", "PANO"} or render.use_multiview or
            (getattr(render, "use_motion_blur", False) and render.motion_blur_shutter > 0) or
            (render.use_sequencer and editor and (getattr(editor, "strips", None) or getattr(editor, "sequences", None)))):
        raise ExperimentRefusal("UnsupportedCamera", "cannot establish a single static projection for this capture", stage="Camera")
    border = None
    if render.use_border:
        border = {
            "minX": render.border_min_x, "maxX": render.border_max_x,
            "minY": render.border_min_y, "maxY": render.border_max_y,
            "crop": bool(render.use_crop_to_border),
        }
    # Camera.view_frame uses Blender's native sensor-fit and film-gate rules.
    # Do not hash inactive lens controls, the local parent transform or scale.
    gate = ([list(p) for p in data.view_frame(scene=scene)] if data.type != "PANO" else None)
    return {
        "identityVersion": 2,
        "frame": scene.frame_current,
        "subframe": scene.frame_subframe,
        "frameTime": scene.frame_current_final,
        "cameraType": data.type,
        "pose": [float(a) or 0.0 for row in camera.matrix_world.normalized() for a in row],
        "imageGate": gate,
        "clipStart": data.clip_start,
        "clipEnd": data.clip_end,
        "shiftX": data.shift_x or 0.0,
        "shiftY": data.shift_y or 0.0,
        "orthoScale": data.ortho_scale if data.type == "ORTHO" else None,
        "lensMm": data.lens if data.type == "PERSP" else None,
        "panorama": panorama_settings(data) if data.type == "PANO" else None,
        "depthOfField": depth_of_field(camera),
        "width": render.resolution_x,
        "height": render.resolution_y,
        "percentage": render.resolution_percentage,
        "pixelAspect": render.pixel_aspect_x / render.pixel_aspect_y,
        "border": border,
    }


def camera_summary(scene, camera_object):
    data = camera_object.data
    capture = capture_identity(scene, camera_object)
    summary = {
        "capture": capture,
        "cameraDigest": digest_of(capture),
        "name": camera_object.name,
        "dataName": data.name,
        "cameraType": data.type,
        "lensMm": round(float(data.lens), 9),
        "sensorWidthMm": round(float(data.sensor_width), 9),
        "sensorHeightMm": round(float(data.sensor_height), 9),
        "sensorFitType": data.sensor_fit,
        "clipStart": round(float(data.clip_start), 9),
        "clipEnd": round(float(data.clip_end), 9),
        "location": [round(float(value), 9) for value in camera_object.location],
        "rotationMode": camera_object.rotation_mode,
        "rotationEuler": [round(float(value), 9) for value in camera_object.rotation_euler],
        "scale": [round(float(value), 9) for value in camera_object.scale],
        "worldMatrix": [round(float(value), 9) for row in camera_object.matrix_world for value in row],
        "isActiveSceneCamera": scene.camera is not None and scene.camera.name == camera_object.name,
    }
    return summary


def camera_inventory(scene, names):
    summaries = []
    missing = []
    graph = bpy.context.evaluated_depsgraph_get()
    for name in names:
        camera_object = scene.objects.get(name)
        if camera_object is None or camera_object.type != "CAMERA":
            missing.append(name)
            continue
        summary = camera_summary(graph.scene_eval, camera_object.evaluated_get(graph))
        summaries.append(summary)
    return summaries, missing


def scene_settings_identity(scene):
    identity = {
        "engineType": scene.render.engine,
        "filmTransparent": bool(scene.render.film_transparent),
        "filterSize": round(float(scene.render.filter_size), 9),
        "usePersistentData": bool(scene.render.use_persistent_data),
        "look": scene.view_settings.look,
        "displayDevice": scene.display_settings.display_device,
    }
    cycles = getattr(scene, "cycles", None)
    if cycles is not None:
        identity["cyclesSeed"] = int(cycles.seed)
        identity["cyclesUseDenoising"] = bool(cycles.use_denoising)
        identity["cyclesAdaptiveSampling"] = bool(cycles.use_adaptive_sampling)
    eevee = getattr(scene, "eevee", None)
    if eevee is not None:
        identity["eeveeUseRaytracing"] = bool(getattr(eevee, "use_raytracing", False))
    return identity


# ---------------------------------------------------------------------------------------------
# Device gate
# ---------------------------------------------------------------------------------------------


def cycles_preferences():
    addon = bpy.context.preferences.addons.get("cycles")
    if addon is None:
        raise ExperimentRefusal(
            "CyclesAddonUnavailable",
            "the Cycles add-on is not available, so the compute device cannot be verified",
            stage="Device",
        )
    return addon.preferences


def apply_device_requirement(scene, engine_type, required_device):
    preferences = cycles_preferences()
    preferences.refresh_devices()
    devices = [{"name": device.name, "deviceType": device.type, "enabled": bool(device.use)} for device in preferences.devices]
    available_types = sorted({device["deviceType"] for device in devices})
    if required_device == "CPU":
        matching = [device for device in devices if device["deviceType"] == "CPU"]
        if not matching:
            raise ExperimentRefusal("UnavailableRenderDevice", "the CPU compute device is not enumerated by Cycles", stage="Device")
        if engine_type == "CYCLES":
            scene.cycles.device = "CPU"
        return {
            "requiredDeviceType": required_device,
            "requiredDeviceVerified": True,
            "availableDeviceTypes": available_types,
            "boundDeviceNames": [device["name"] for device in matching],
        }
    matching = [device for device in devices if device["deviceType"] == required_device]
    if not matching:
        raise ExperimentRefusal(
            "UnavailableRenderDevice",
            f"the experiment requires the {required_device} compute device, but this Blender enumerates only {', '.join(available_types) or 'no device'}; refusing to fall back to CPU",
            stage="Device",
        )
    try:
        preferences.compute_device_type = required_device
    except (TypeError, ValueError) as error:
        raise ExperimentRefusal(
            "UnavailableRenderDevice",
            f"this Blender build does not offer the {required_device} compute device type ({error})",
            stage="Device",
        )
    preferences.refresh_devices()
    for device in preferences.devices:
        device.use = device.type == required_device
    if engine_type == "CYCLES":
        scene.cycles.device = "GPU"
    bound = [device.name for device in preferences.devices if device.use]
    if not bound:
        raise ExperimentRefusal("UnavailableRenderDevice", f"no {required_device} device could be enabled", stage="Device")
    return {
        "requiredDeviceType": required_device,
        "requiredDeviceVerified": True,
        "availableDeviceTypes": available_types,
        "boundDeviceNames": bound,
    }


# ---------------------------------------------------------------------------------------------
# Fixed conditions: lock, read back, compare
# ---------------------------------------------------------------------------------------------


def disable_stamps():
    # use_stamp controls visible overlays only. Metadata switches such as
    # use_stamp_filename default to True even when no stamp is drawn.
    for current in bpy.data.scenes:
        current.render.use_stamp = False
        current.render.stamp_note_text = ""
        current.render.metadata_input = "SCENE"
        for key in current.render.bl_rna.properties.keys():
            if key.startswith("use_stamp_"):
                setattr(current.render, key, False)


def apply_fixed_conditions(scene, fixed):
    resolution = fixed["resolution"]
    disable_stamps()
    try:
        scene.render.resolution_x = resolution["width"]
        scene.render.resolution_y = resolution["height"]
        scene.render.resolution_percentage = 100
        scene.render.engine = fixed["engineType"]
    except (TypeError, ValueError) as error:
        raise ExperimentRefusal("UnsupportedRenderEngine", f"this Blender build refused the render configuration ({error})", stage="FixedConditions")
    if scene.render.engine != fixed["engineType"]:
        raise ExperimentRefusal(
            "UnsupportedRenderEngine",
            f"the engine was refused: asked for {fixed['engineType']} and the scene reports {scene.render.engine}",
            stage="FixedConditions",
        )
    samples = fixed.get("samples")
    if samples is not None:
        if fixed["engineType"] == "CYCLES":
            scene.cycles.samples = int(samples)
        elif fixed["engineType"] == "BLENDER_EEVEE_NEXT":
            scene.eevee.taa_render_samples = int(samples)
    device = apply_device_requirement(scene, fixed["engineType"], fixed["deviceType"])
    color = fixed["colorManagement"]
    try:
        scene.display_settings.display_device = color["displayDevice"]
        scene.view_settings.view_transform = color["viewTransform"]
        # The available looks depend on the selected OCIO view transform.
        scene.view_settings.look = color["look"]
        scene.view_settings.exposure = float(color["exposure"])
        scene.view_settings.gamma = float(color["gamma"])
    except (TypeError, ValueError) as error:
        raise ExperimentRefusal("FixedConditionLockFailed", f"the colour management could not be pinned ({error})", stage="FixedConditions")
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.color_depth = "8"
    scene.render.image_settings.compression = 15
    return device


def current_samples(scene, engine_type):
    if engine_type == "CYCLES":
        return int(scene.cycles.samples)
    if engine_type == "BLENDER_EEVEE_NEXT":
        return int(scene.eevee.taa_render_samples)
    return None


def read_fixed_conditions(scene, fixed):
    image_settings = scene.render.image_settings
    return {
        "resolution": {
            "width": int(scene.render.resolution_x),
            "height": int(scene.render.resolution_y),
            "percentage": int(scene.render.resolution_percentage),
        },
        "samples": current_samples(scene, fixed["engineType"]),
        "engineType": scene.render.engine,
        "deviceType": fixed["deviceType"],
        "cyclesDevice": scene.cycles.device if fixed["engineType"] == "CYCLES" else None,
        "colorManagement": {
            "displayDevice": scene.display_settings.display_device,
            "viewTransform": scene.view_settings.view_transform,
            "look": scene.view_settings.look,
            "exposure": round(float(scene.view_settings.exposure), 9),
            "gamma": round(float(scene.view_settings.gamma), 9),
        },
        "fileFormat": image_settings.file_format,
        "colorMode": image_settings.color_mode,
        "colorDepth": image_settings.color_depth,
        "compression": int(image_settings.compression),
    }


def diff_conditions(declared, observed):
    """Structural difference, where `declared` may be a subset of `observed`."""
    drifts = []

    def walk(path, left):
        if isinstance(left, dict):
            for key in left:
                walk(f"{path}.{key}" if path else key, left[key])
            return
        right = observed
        if path:
            for key in path.split("."):
                right = right.get(key) if isinstance(right, dict) else None
        if isinstance(left, bool) or isinstance(right, bool):
            if bool(left) != bool(right):
                drifts.append({"path": path, "declared": left, "observed": right})
            return
        if isinstance(left, (int, float)) and isinstance(right, (int, float)):
            scale = max(1.0, abs(float(left)), abs(float(right)))
            if abs(float(left) - float(right)) > 1e-9 * scale:
                drifts.append({"path": path, "declared": left, "observed": right})
            return
        if left != right:
            drifts.append({"path": path, "declared": left, "observed": right})

    if not isinstance(declared, dict):
        return drifts
    for key in declared:
        walk(key, declared[key])
    return drifts


# ---------------------------------------------------------------------------------------------
# Variables: apply and read back
# ---------------------------------------------------------------------------------------------


def values_equal(left, right):
    if isinstance(left, bool) or isinstance(right, bool):
        return bool(left) == bool(right)
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        scale = max(1.0, abs(float(left)), abs(float(right)))
        return abs(float(left) - float(right)) <= 1e-6 * scale
    return left == right


def scalar_socket_value(socket):
    """Return the socket's scalar value, or None when it is not a scalar socket."""
    value = socket.default_value
    try:
        length = len(value)
    except TypeError:
        return float(value)
    if length != 1:
        return None
    return float(value[0])


def applied(assignment, previous_value, expected_value, observed_value):
    return {
        "variableId": assignment["variableId"],
        "variableType": assignment["variableType"],
        "target": assignment["target"],
        "level": assignment["level"],
        "statusType": "Applied",
        "previousValue": previous_value,
        "expectedValue": expected_value,
        "observedValue": observed_value,
        "message": None,
    }


def not_applied(assignment, message, previous_value=None, expected_value=None, observed_value=None):
    return {
        "variableId": assignment["variableId"],
        "variableType": assignment["variableType"],
        "target": assignment["target"],
        "level": assignment["level"],
        "statusType": "Failed",
        "previousValue": previous_value,
        "expectedValue": expected_value,
        "observedValue": observed_value,
        "message": message,
    }


def apply_assignment(scene, assignment):
    variable_type = assignment["variableType"]
    target = assignment["target"]
    level = assignment["level"]
    if variable_type in ("MaterialInputToggle", "MaterialNodeParam"):
        material = bpy.data.materials.get(target["materialName"])
        if material is None:
            return not_applied(assignment, f"the material {target['materialName']} does not exist")
        tree = material.node_tree
        if tree is None:
            return not_applied(assignment, f"the material {target['materialName']} has no node tree")
        node = tree.nodes.get(target["nodeName"])
        if node is None:
            return not_applied(assignment, f"the node {target['nodeName']} does not exist in material {target['materialName']}")
        if "inputName" in target:
            socket = node.inputs.get(target["inputName"])
            if socket is None:
                return not_applied(assignment, f"the input {target['inputName']} does not exist on node {target['nodeName']}")
            previous = scalar_socket_value(socket)
            if previous is None:
                return not_applied(assignment, f"the input {target['inputName']} is not a scalar socket")
            if variable_type == "MaterialInputToggle":
                expected = 1.0 if level else 0.0
            else:
                expected = float(level)
            socket.default_value = expected
            observed = scalar_socket_value(socket)
            if observed is None or not values_equal(observed, expected):
                return not_applied(
                    assignment,
                    f"the input {target['inputName']} reported {observed!r} after assigning {expected!r}",
                    previous,
                    expected,
                    observed,
                )
            return applied(assignment, previous, expected, observed)
        property_name = target["propertyName"]
        if not hasattr(node, property_name):
            return not_applied(assignment, f"the node {target['nodeName']} has no property {property_name}")
        previous = getattr(node, property_name)
        try:
            setattr(node, property_name, level)
        except (TypeError, ValueError) as error:
            return not_applied(assignment, f"the property {property_name} refused {level!r} ({error})", previous, level, None)
        observed = getattr(node, property_name)
        if not values_equal(observed, level):
            return not_applied(assignment, f"the property {property_name} reported {observed!r} after assigning {level!r}", previous, level, observed)
        return applied(assignment, previous, level, observed)
    if variable_type == "ObjectVisibility":
        obj = bpy.data.objects.get(target["objectName"])
        if obj is None:
            return not_applied(assignment, f"the object {target['objectName']} does not exist")
        # The declared level means "visible in the render", not "the value of the
        # internal hide flag": the readback answers the declared semantic so a
        # report cannot silently invert it.
        previous = not bool(obj.hide_render)
        obj.hide_render = not bool(level)
        observed = not bool(obj.hide_render)
        if observed != bool(level):
            return not_applied(
                assignment,
                f"the object {target['objectName']} reported visible={observed} after assigning visible={bool(level)}",
                previous,
                bool(level),
                observed,
            )
        return applied(assignment, previous, bool(level), observed)
    if variable_type == "CollectionVisibility":
        collection = bpy.data.collections.get(target["collectionName"])
        if collection is None:
            return not_applied(assignment, f"the collection {target['collectionName']} does not exist")
        previous = not bool(collection.hide_render)
        collection.hide_render = not bool(level)
        observed = not bool(collection.hide_render)
        if observed != bool(level):
            return not_applied(
                assignment,
                f"the collection {target['collectionName']} reported visible={observed} after assigning visible={bool(level)}",
                previous,
                bool(level),
                observed,
            )
        return applied(assignment, previous, bool(level), observed)
    if variable_type == "WorldParam":
        world = scene.world
        if world is None:
            return not_applied(assignment, "the scene has no world to parameterise")
        tree = world.node_tree
        if tree is None:
            return not_applied(assignment, "the world has no node tree")
        node = tree.nodes.get(target["nodeName"])
        if node is None:
            return not_applied(assignment, f"the node {target['nodeName']} does not exist in the world")
        socket = node.inputs.get(target["inputName"])
        if socket is None:
            return not_applied(assignment, f"the input {target['inputName']} does not exist on node {target['nodeName']}")
        previous = scalar_socket_value(socket)
        if previous is None:
            return not_applied(assignment, f"the input {target['inputName']} is not a scalar socket")
        expected = float(level)
        socket.default_value = expected
        observed = scalar_socket_value(socket)
        if observed is None or not values_equal(observed, expected):
            return not_applied(assignment, f"the input {target['inputName']} reported {observed!r} after assigning {expected!r}", previous, expected, observed)
        return applied(assignment, previous, expected, observed)
    return not_applied(assignment, f"the variableType {variable_type} is not implemented")


# ---------------------------------------------------------------------------------------------
# Frames
# ---------------------------------------------------------------------------------------------


def write_frame(source, destination):
    """Publish only image data and standard numeric colour/geometry chunks.

    Blender emits Cycles layer names and timings even without any stamp flags.
    Copy verified chunks verbatim including all IDAT bytes and their checksums.
    Never publish the unfiltered render or reinterpret a custom colour profile.
    """
    lengths = {b"IHDR": 13, b"IEND": 0, b"cHRM": 32, b"gAMA": 4, b"sRGB": 1, b"sBIT": 4,
               b"pHYs": 9, b"oFFs": 9, b"cICP": 4, b"mDCV": 24, b"cLLI": 8}
    filtered = source + ".clean"
    with open(source, "rb") as reader, open(filtered, "xb") as writer:
        if reader.read(8) != PNG_SIGNATURE:
            raise ExperimentRefusal("FrameInvalid", "the render is not a PNG", stage="Render")
        writer.write(PNG_SIGNATURE)
        while True:
            header = reader.read(8)
            if len(header) != 8:
                raise ExperimentRefusal("FrameInvalid", "incomplete PNG chunk", stage="Render")
            size, tag = int.from_bytes(header[:4], "big"), header[4:]
            body = reader.read(size)
            checksum = reader.read(4)
            if (len(body) != size or len(checksum) != 4 or
                    zlib.crc32(body, zlib.crc32(tag)) != int.from_bytes(checksum, "big")):
                raise ExperimentRefusal("FrameInvalid", "invalid PNG checksum", stage="Render")
            if tag == b"IDAT" or lengths.get(tag) == size:
                writer.write(header)
                writer.write(body)
                writer.write(checksum)
            elif not tag[0] & 32 or tag in lengths or tag in {b"iCCP", b"tRNS"}:
                raise ExperimentRefusal("FrameInvalid", "unsupported image or colour encoding", stage="Render")
            if tag == b"IEND":
                break
    os.replace(filtered, destination)


def inspect_png(path):
    if not os.path.isfile(path):
        return None
    with open(path, "rb") as handle:
        header = handle.read(33)
    size = os.path.getsize(path)
    digest = sha256_file(path)
    if len(header) < 33 or header[:8] != PNG_SIGNATURE:
        return {"pngSignatureValid": False, "width": None, "height": None, "bytes": size, "sha256": digest}
    return {
        "pngSignatureValid": True,
        "width": int.from_bytes(header[16:20], "big"),
        "height": int.from_bytes(header[20:24], "big"),
        "bitDepth": header[24],
        "colorType": header[25],
        "bytes": size,
        "sha256": digest,
    }


# ---------------------------------------------------------------------------------------------
# Inventory mode
# ---------------------------------------------------------------------------------------------


def run_inventory(request, report):
    source_path = request["sourceBlendPath"]
    source_sha256 = sha256_file(source_path)
    scene = open_source(source_path, "Inventory", request["requireSelfContained"])
    report["sourceBlendPath"] = source_path
    report["sourceSha256"] = source_sha256
    report["sourceBytes"] = os.path.getsize(source_path)
    report["sceneName"] = scene.name
    report["openedPath"] = bpy.data.filepath

    device = apply_fixed_conditions(scene, request["fixedConditions"])
    names = [camera["name"] for camera in request["cameras"]]
    bpy.context.view_layer.update()
    summaries, missing = camera_inventory(scene, names)
    report["cameras"] = summaries
    for name in missing:
        report["failures"].append(
            failure_entry("CameraNotFound", "Camera", name, "the declared camera does not exist in the source project, so the experiment has no observation point")
        )
    if missing:
        report["statusType"] = "Failed"
        return report

    observed = read_fixed_conditions(scene, request["fixedConditions"])
    drifts = diff_conditions(request["fixedConditions"], observed)
    report["fixedConditionsObserved"] = observed
    report["fixedConditionsLockType"] = "Locked" if not drifts else "Failed"
    report["sceneSettingsDigest"] = digest_of(scene_settings_identity(scene))
    report["device"] = device
    if drifts:
        for drift in drifts:
            report["failures"].append(
                failure_entry(
                    "FixedConditionLockFailed",
                    "FixedCondition",
                    drift["path"],
                    f"the declared value {drift['declared']!r} was observed as {drift['observed']!r}",
                    detail_type="FixedConditions",
                )
            )
        report["statusType"] = "Failed"
        return report
    report["statusType"] = "Inspected"
    return report


# ---------------------------------------------------------------------------------------------
# Render mode
# ---------------------------------------------------------------------------------------------


def aborted_condition(condition, code, message, detail_type, condition_key):
    return {
        "conditionKey": condition["conditionKey"],
        "cameraName": condition["cameraName"],
        "cameraDigest": None,
        "statusType": "Failed",
        "framePath": condition["framePath"],
        "frameBytes": None,
        "frameSha256": None,
        "resolution": None,
        "openedSourceSha256": None,
        "fixedConditionsObserved": None,
        "sceneSettingsDigest": None,
        "fixedConditionDrift": [],
        "cameraTransformDrift": [],
        "appliedVariables": [],
        "durationMs": 0,
        "renderDurationMs": 0,
        "failureCode": code,
        "message": message,
    }


def render_checked(scene, condition, expected_digest, fixed, locked_fixed):
    """Read the render dependency graph, not just the state restored afterwards."""
    name = condition["cameraName"]
    observations = []
    drifts = []

    def check(current, phase):
        camera = current.camera
        if current.render.use_stamp:
            drifts.append((phase, "render overlays were re-enabled"))
        elif camera is None or camera.name != name:
            drifts.append((phase, "the requested camera was replaced"))
        elif digest_of(capture_identity(current, camera)) != expected_digest:
            drifts.append((phase, "camera pose, optics, frame or image gate changed"))
        else:
            changed = diff_conditions(locked_fixed, read_fixed_conditions(current, fixed))
            if changed:
                drifts.append((phase, f"fixed setting {changed[0]['path']} changed"))

    def on_evaluation(current, graph):
        if current == scene and graph is not None and graph.mode == "RENDER":
            # Blender does not propagate Python handler exceptions to the
            # caller. Keep errors until render returns and refuse that frame.
            try:
                check(graph.scene_eval, "RenderEvaluation")
                observations.append(True)
            except Exception as error:
                drifts.append(("RenderEvaluation", f"cannot verify evaluated camera ({error})"))

    def enforce():
        if drifts:
            phase, reason = drifts[0]
            message = f"{phase}: {reason}"
            diagnostic = failure_entry("FixedConditionDrift", "Camera", name, message,
                                       detail_type="CameraTransformDrift", condition_key=condition["conditionKey"])
            raise ExperimentRefusal("FixedConditionDrift", message, stage="Render", diagnostics=[diagnostic])

    bpy.context.view_layer.update()
    check(bpy.context.evaluated_depsgraph_get().scene_eval, "AfterAssignments")
    enforce()
    handlers = bpy.app.handlers.frame_change_post
    handlers.append(on_evaluation)
    try:
        result = bpy.ops.render.render(write_still=True)
    finally:
        handlers.remove(on_evaluation)
    if "FINISHED" not in result:
        raise ExperimentRefusal("RenderFailed", "Blender did not finish the requested frame", stage="Render")
    if not observations and not drifts:
        drifts.append(("RenderEvaluation", "no camera observation was available"))
    bpy.context.view_layer.update()
    check(bpy.context.evaluated_depsgraph_get().scene_eval, "AfterRender")
    enforce()


def run_render(request, report):
    source_path = request["sourceBlendPath"]
    source_sha256 = sha256_file(source_path)
    report["sourceBlendPath"] = source_path
    report["sourceSha256"] = source_sha256
    report["sourceBytes"] = os.path.getsize(source_path)

    locked_observed = request["lockedFixedConditionsObserved"]
    locked_cameras = {camera["name"]: camera["cameraDigest"] for camera in request["cameras"]}
    declared_camera_names = list(locked_cameras.keys())

    aborted = None
    for condition in request["conditions"]:
        started = time.monotonic()
        condition_key = condition["conditionKey"]
        if aborted is not None:
            code, message, detail_type = aborted
            report["conditions"].append(aborted_condition(condition, code, f"not rendered: {message}", detail_type, condition_key))
            report["failures"].append(failure_entry(code, "Condition", condition_key, f"not rendered: {message}", detail_type=detail_type, condition_key=condition_key))
            continue
        try:
            scene = open_source(source_path, "Render", request["requireSelfContained"])
            opened_source_sha256 = sha256_file(source_path)
            if report.get("sceneName") is None:
                report["sceneName"] = scene.name
            report["openedPath"] = bpy.data.filepath
            if opened_source_sha256 != source_sha256:
                raise ExperimentRefusal(
                    "SourceMutated",
                    "the isolated source copy changed between conditions; the comparison is not against one baseline",
                    stage="Render",
                )
            apply_fixed_conditions(scene, request["fixedConditions"])
            bpy.context.view_layer.update()
            summaries, missing = camera_inventory(scene, declared_camera_names)
            for name in missing:
                report["failures"].append(
                    failure_entry("CameraNotFound", "Camera", name, "a declared camera disappeared from the source project", condition_key=condition_key)
                )
            summary_by_name = {summary["name"]: summary for summary in summaries}
            camera = summary_by_name.get(condition["cameraName"])
            if camera is None:
                raise ExperimentRefusal("CameraNotFound", f"the camera {condition['cameraName']} does not exist", stage="Render")
            expected_camera_digest = locked_cameras.get(condition["cameraName"])
            if expected_camera_digest is not None and camera["cameraDigest"] != expected_camera_digest:
                report["failures"].append(
                    failure_entry(
                        "FixedConditionDrift",
                        "Camera",
                        condition["cameraName"],
                        "the original observation matrix moved since the inventory pass; a controlled comparison cannot survive a moved camera",
                        detail_type="CameraTransformDrift",
                        condition_key=condition_key,
                    )
                )
                aborted = ("FixedConditionDrift", "the original camera matrices drifted", "CameraTransformDrift")
                report["conditions"].append(
                    aborted_condition(
                        condition,
                        "FixedConditionDrift",
                        "not rendered: the original camera matrices drifted",
                        "CameraTransformDrift",
                        condition_key,
                    )
                )
                continue

            observed = read_fixed_conditions(scene, request["fixedConditions"])
            drifts = diff_conditions(locked_observed, observed)
            if drifts:
                for drift in drifts:
                    report["failures"].append(
                        failure_entry(
                            "FixedConditionDrift",
                            "FixedCondition",
                            drift["path"],
                            f"the locked value {drift['declared']!r} became {drift['observed']!r}",
                            detail_type="FixedConditions",
                            condition_key=condition_key,
                        )
                    )
                aborted = ("FixedConditionDrift", "the fixed conditions drifted", "FixedConditions")
                report["conditions"].append(
                    aborted_condition(condition, "FixedConditionDrift", "not rendered: the fixed conditions drifted", "FixedConditions", condition_key)
                )
                continue
            settings_digest = digest_of(scene_settings_identity(scene))

            applied_variables = []
            variable_failed = False
            for assignment in condition["assignments"]:
                result = apply_assignment(scene, assignment)
                applied_variables.append(result)
                if result["statusType"] != "Applied":
                    variable_failed = True
                    report["failures"].append(
                        failure_entry(
                            "VariableNotApplied",
                            "Variable",
                            result["variableId"],
                            result["message"] or "the variable did not take effect",
                            condition_key=condition_key,
                        )
                    )
            condition_report = {
                "conditionKey": condition_key,
                "cameraName": condition["cameraName"],
                "cameraDigest": camera["cameraDigest"],
                "statusType": "Rendered",
                "framePath": condition["framePath"],
                "frameBytes": None,
                "frameSha256": None,
                "resolution": None,
                "openedSourceSha256": opened_source_sha256,
                "fixedConditionsObserved": observed,
                "sceneSettingsDigest": settings_digest,
                "fixedConditionDrift": [],
                "cameraTransformDrift": [],
                "appliedVariables": applied_variables,
                "durationMs": 0,
                "renderDurationMs": 0,
                "failureCode": None,
                "message": None,
            }
            if variable_failed:
                condition_report["statusType"] = "Failed"
                condition_report["failureCode"] = "VariableNotApplied"
                condition_report["message"] = "one or more variables could not be applied"
                condition_report["durationMs"] = int(round((time.monotonic() - started) * 1000))
                report["conditions"].append(condition_report)
                continue

            frame_directory = os.path.dirname(condition["framePath"])
            if frame_directory and not os.path.isdir(frame_directory):
                os.makedirs(frame_directory, exist_ok=True)
            scene.camera = scene.objects[condition["cameraName"]]
            render_started = time.monotonic()
            with tempfile.TemporaryDirectory(dir=frame_directory) as scratch:
                raw = os.path.join(scratch, "render.png")
                scene.render.filepath = raw
                render_checked(scene, condition, expected_camera_digest, request["fixedConditions"], locked_observed)
                write_frame(raw, condition["framePath"])
            condition_report["renderDurationMs"] = int(round((time.monotonic() - render_started) * 1000))
            frame = inspect_png(condition["framePath"])
            if frame is None:
                condition_report["statusType"] = "Failed"
                condition_report["failureCode"] = "RenderFailed"
                condition_report["message"] = "Blender reported a render but wrote no frame"
                report["failures"].append(
                    failure_entry("RenderFailed", "Condition", condition_key, "Blender reported a render but wrote no frame", condition_key=condition_key)
                )
            elif not frame["pngSignatureValid"]:
                condition_report["statusType"] = "Failed"
                condition_report["failureCode"] = "FrameInvalid"
                condition_report["message"] = "the rendered file does not carry the PNG signature"
                report["failures"].append(
                    failure_entry("FrameInvalid", "Frame", condition_key, "the rendered file does not carry the PNG signature", condition_key=condition_key)
                )
            elif frame["width"] != request["fixedConditions"]["resolution"]["width"] or frame["height"] != request["fixedConditions"]["resolution"]["height"]:
                condition_report["statusType"] = "Failed"
                condition_report["failureCode"] = "FrameInvalid"
                condition_report["message"] = (
                    f"the frame is {frame['width']}x{frame['height']} instead of the fixed "
                    f"{request['fixedConditions']['resolution']['width']}x{request['fixedConditions']['resolution']['height']}"
                )
                report["failures"].append(
                    failure_entry("FrameInvalid", "Frame", condition_key, condition_report["message"], condition_key=condition_key)
                )
            else:
                condition_report["frameBytes"] = frame["bytes"]
                condition_report["frameSha256"] = frame["sha256"]
                condition_report["resolution"] = {"width": frame["width"], "height": frame["height"]}
            condition_report["durationMs"] = int(round((time.monotonic() - started) * 1000))
            report["conditions"].append(condition_report)
        except ExperimentRefusal as refusal:
            report["failures"].extend(refusal.diagnostics)
            report["conditions"].append(
                aborted_condition(condition, refusal.error_type, str(refusal), None, condition_key)
            )
            if refusal.error_type in ("SourceMutated", "SourceOpenFailed"):
                aborted = (refusal.error_type, str(refusal), None)
        except Exception as error:  # noqa: BLE001 - every unexpected failure must be reported
            report["failures"].append(failure_entry("RenderFailed", "Condition", condition_key, f"the condition crashed: {error}", condition_key=condition_key))
            report["conditions"].append(aborted_condition(condition, "RenderFailed", f"the condition crashed: {error}", None, condition_key))
            report["traceback"] = traceback.format_exc()

    failed = any(condition["statusType"] != "Rendered" for condition in report["conditions"]) or any(
        failure["severityType"] == "Error" for failure in report["failures"]
    )
    report["statusType"] = "Failed" if failed else "Rendered"
    return report


# ---------------------------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------------------------


def empty_report(request, mode_type):
    return {
        "reportVersion": REPORT_VERSION,
        "statusType": "Failed",
        "modeType": mode_type,
        "experimentId": request.get("experimentId") if isinstance(request, dict) else None,
        "startedAtUtc": utc_now(),
        "completedAtUtc": None,
        "durationMs": 0,
        "blenderVersion": text_of(bpy.app.version_string),
        "blenderVersionTuple": [int(part) for part in bpy.app.version],
        "blenderBuildHash": text_of(bpy.app.build_hash),
        "pythonVersion": sys.version.split()[0],
        "sourceBlendPath": None,
        "sourceSha256": None,
        "sourceBytes": None,
        "openedPath": None,
        "sceneName": None,
        "cameras": [],
        "fixedConditionsObserved": None,
        "fixedConditionsLockType": None,
        "sceneSettingsDigest": None,
        "device": None,
        "conditions": [],
        "failures": [],
    }


def main():
    started = time.monotonic()
    request_path, report_path = parse_arguments(list(sys.argv))
    with open(request_path, "r", encoding="utf-8") as handle:
        request = json.load(handle)
    report = empty_report(request, request.get("modeType") if isinstance(request, dict) else None)
    try:
        if bpy.app.version < MINIMUM_BLENDER_VERSION:
            raise ExperimentRefusal(
                "UnsupportedBlenderVersion",
                f"this experiment runner requires Blender {'.'.join(str(part) for part in MINIMUM_BLENDER_VERSION)} or newer, found {bpy.app.version_string}",
            )
        validated = validate_request(request)
        report["modeType"] = validated["modeType"]
        report["experimentId"] = validated["experimentId"]
        if validated["modeType"] == "Inventory":
            report = run_inventory(validated, report)
        else:
            report = run_render(validated, report)
    except ExperimentRefusal as refusal:
        report["statusType"] = "Failed"
        report["failures"].extend(refusal.diagnostics)
        report["completedAtUtc"] = utc_now()
        report["durationMs"] = int(round((time.monotonic() - started) * 1000))
        try:
            write_document(report_path, report)
        except OSError:
            pass
        print(FAILURE_MARKER + " " + json.dumps({"errorType": refusal.error_type, "stage": refusal.stage}, ensure_ascii=False))
        raise RuntimeError(f"{refusal.error_type}: {refusal}") from refusal
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        report["statusType"] = "Failed"
        report["failures"].append(failure_entry("RenderFailed", "Experiment", "experiment", f"the experiment crashed: {error}"))
        report["traceback"] = traceback.format_exc()
        report["completedAtUtc"] = utc_now()
        report["durationMs"] = int(round((time.monotonic() - started) * 1000))
        try:
            write_document(report_path, report)
        except OSError:
            pass
        print(FAILURE_MARKER + " " + json.dumps({"errorType": "RenderFailed", "message": str(error)}, ensure_ascii=False))
        raise

    report["completedAtUtc"] = utc_now()
    report["durationMs"] = int(round((time.monotonic() - started) * 1000))
    write_document(report_path, report)
    print(
        REPORT_MARKER
        + " "
        + json.dumps(
            {
                "statusType": report["statusType"],
                "modeType": report["modeType"],
                "conditions": len(report["conditions"]),
                "failures": len(report["failures"]),
            },
            ensure_ascii=False,
        )
    )
    if report["statusType"] == "Failed":
        raise RuntimeError("the experiment reported failures; see the report")


if __name__ == "__main__":
    main()
