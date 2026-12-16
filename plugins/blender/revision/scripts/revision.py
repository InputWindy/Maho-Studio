"""Blender-side inspection, guarded copy and independent readback."""

import json
import math
import struct
import sys
import tempfile
from pathlib import Path

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from revision_evidence import snapshot
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "render" / "scripts"))
from run_experiment import disable_stamps, write_frame


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def store(path, document):
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        json.dump(document, stream, ensure_ascii=False, allow_nan=False, indent=2)
        stream.write("\n")


def validate_project():
    require(bpy.app.version[:2] == (4, 5), "Blender 4.5 required")
    require(not bpy.context.preferences.filepaths.use_scripts_auto_execute, "disable autoexec")
    require(bpy.data.filepath, "missing project")
    require(not bpy.data.libraries, "linked libraries are not supported")
    for image in bpy.data.images:
        if image.source not in {"GENERATED", "VIEWER"}:
            require(image.source in {"FILE", "TILED"} and image.packed_files,
                    f"unpacked or unsupported image: {image.name}")
    require(not (bpy.data.cache_files or bpy.data.movieclips or bpy.data.volumes),
            "external cache, clip or volume is not supported")
    for item in [*bpy.data.sounds, *bpy.data.fonts]:
        require(item.packed_file or item.filepath == "<builtin>", "unpacked sound or font")


def edit_barrier(owner):
    if not owner or owner.library or owner.override_library or not owner.is_editable:
        return "missing or linked data"
    anim = owner.animation_data
    if anim and (anim.action or anim.nla_tracks or anim.drivers):
        return "animated data"
    if isinstance(owner, bpy.types.NodeTree) and not owner.is_embedded_data:
        if owner.users - int(owner.use_fake_user) != 1:
            return "shared group"
    return None


def editable_inputs(node):
    enabled = [s for s in node.inputs if s.enabled and not s.is_unavailable]
    for socket in enabled:
        if (socket.type in {"VALUE", "RGBA"} and not socket.is_linked
                and not socket.hide_value and hasattr(socket, "default_value")
                and sum(s.name == socket.name for s in enabled) == 1):
            yield socket


def read(target):
    value = target.color if isinstance(target, bpy.types.ColorRampElement) else target.default_value
    return value if isinstance(value, float) else list(value)


def inspect(tree, path, report):
    barrier = edit_barrier(tree)
    if barrier:
        report["excluded"].append({"groups": path, "reason": barrier})
        return
    for node in tree.nodes:
        base = {"groups": path, "node": node.name}
        for socket in editable_inputs(node):
            report["targets"].append({**base, "input": socket.name, "before": read(socket)})
        if node.type == "VALTORGB":
            for index, stop in enumerate(node.color_ramp.elements):
                report["targets"].append({**base, "stop": index, "before": read(stop)})
        if node.type == "GROUP":
            inspect(node.node_tree, [*path, node.name], report)


def resolve(tree, change):
    for name in change["groups"]:
        group = tree.nodes.get(name)
        require(group and group.type == "GROUP", f"missing group: {name}")
        tree = group.node_tree
        barrier = edit_barrier(tree)
        require(not barrier, f"{barrier}: {name}")
    node = tree.nodes.get(change["node"])
    require(node, f"missing node: {change['node']}")
    if "stop" in change:
        index = change["stop"]
        require(node.type == "VALTORGB" and 0 <= index < len(node.color_ramp.elements),
                f"missing ramp stop: {node.name}[{index}]")
        return node.color_ramp.elements[index]
    for socket in editable_inputs(node):
        if socket.name == change["input"]:
            return socket
    raise ValueError(f"missing, duplicate, linked or unavailable input: {node.name}/{change['input']}")


def float32(value):
    # RNA stores these values as single precision. Compare after the same
    # rounding on both sides, without accepting a tolerance around zero.
    result, = struct.unpack("f", struct.pack("f", value))
    require(math.isfinite(result), "value outside float32 range")
    return result


def expected(value, current):
    require(isinstance(value, list) == isinstance(current, list), "wrong value type")
    return [float32(v) for v in value] if isinstance(value, list) else float32(value)


def locate(tree, changes, mode):
    edits = {}
    for index, change in enumerate(changes):
        target = resolve(tree, change)
        current = read(target)
        old = expected(change["before"], current)
        new = expected(change["after"], current)
        require(target.as_pointer() not in edits, "duplicate target")
        require(old != new, f"unchanged value at change {index}")
        if mode == "build":
            require(current == old, f"before mismatch at change {index}")
        else:
            require(current == new, f"after mismatch at change {index}")
        edits[target.as_pointer()] = (target, new)
    return edits


def save_copy(out, edits):
    path = out / "candidate.blend"
    require(not path.exists() and not path.is_symlink(), "candidate already exists")
    for target, new in edits.values():
        if isinstance(target, bpy.types.ColorRampElement):
            target.color = new
        else:
            target.default_value = new
        require(read(target) == new, "requested value was clamped or rejected")
    status = bpy.ops.wm.save_as_mainfile(filepath=str(path), copy=True, relative_remap=False)
    require("FINISHED" in status and path.is_file(), "candidate save failed")


def configure_sampling(scene, samples):
    if scene.render.engine == "BLENDER_EEVEE_NEXT":
        scene.eevee.taa_render_samples = samples
        return "EEVEE"
    require(scene.render.engine == "CYCLES", "unsupported preview engine")
    scene.cycles.samples = samples
    preferences = bpy.context.preferences.addons["cycles"].preferences
    devices = preferences.get_devices_for_type("OPTIX")
    if any(d.type == "OPTIX" for d in devices):
        preferences.compute_device_type = "OPTIX"
        for device in devices:
            device.use = device.type == "OPTIX"
        scene.cycles.device = "GPU"
        return "OPTIX"
    scene.cycles.device = "CPU"
    return "CPU"


def render(out, preview, cameras):
    # Only mutate the freshly reopened process. Remove every file sink,
    # including nested ones, while keeping the scene's composite output.
    trees = [s.node_tree for s in bpy.data.scenes if s.node_tree]
    for tree in [*trees, *bpy.data.node_groups]:
        for node in list(tree.nodes):
            if node.type == "OUTPUT_FILE":
                tree.nodes.remove(node)
    scene = bpy.context.scene
    disable_stamps()
    settings = scene.render
    settings.use_multiview = False
    settings.use_sequencer = False
    settings.use_border = False
    settings.resolution_percentage = 100
    settings.resolution_x = preview["width"]
    settings.resolution_y = preview["height"]
    settings.image_settings.file_format = "PNG"
    settings.image_settings.color_mode = "RGBA"
    settings.image_settings.color_depth = "8"
    device = configure_sampling(scene, preview["samples"])
    frames = []
    for index, camera in enumerate(cameras, 1):
        path = out / f"frame-{index:02d}.png"
        require(not path.exists() and not path.is_symlink(), "frame already exists")
        settings.filepath = str(path)
        scene.camera = camera
        bpy.context.view_layer.update()
        status = bpy.ops.render.render(write_still=False)
        require("FINISHED" in status and scene.camera == camera, "preview render failed")
        with tempfile.TemporaryDirectory(dir=out) as scratch:
            raw = str(Path(scratch) / "render.png")
            bpy.data.images["Render Result"].save_render(raw, scene=scene)
            write_frame(raw, path)
        frames.append(dict(camera=camera.name, file=path.name, width=settings.resolution_x,
                           height=settings.resolution_y, samples=preview["samples"]))
    return {"device": device, "frames": frames}


def run(mode, out):
    validate_project()
    request = json.loads((out / "request.json").read_text(encoding="utf-8"))
    material = bpy.data.materials.get(request["material"])
    require(material and material.use_nodes and material.node_tree, "missing node material")
    tree = material.node_tree
    barrier = edit_barrier(material) or edit_barrier(tree)
    require(not barrier, f"{barrier}: {material.name}")
    metadata = {
        "blenderVersion": bpy.app.version_string,
        "materialObjects": sorted(o.name for o in bpy.data.objects
                                  if any(s.material == material for s in o.material_slots)),
    }
    if mode == "inspect":
        report = {**metadata, "targets": [], "excluded": []}
        inspect(tree, [], report)
        return report
    require(mode in {"build", "verify"}, "unknown mode")
    cameras = []
    for name in request.get("preview", {}).get("cameras", []):
        camera = bpy.context.scene.objects.get(name)
        require(camera and camera.type == "CAMERA", f"missing camera: {name}")
        cameras.append(camera)
    edits = locate(tree, request["changes"], mode)
    evidence = snapshot(edits)
    report = {**metadata, "changed": len(edits), "protected": evidence}
    if mode == "build":
        save_copy(out, edits)
        return report
    baseline = json.loads((out / "build.json").read_text(encoding="utf-8"))
    for section, digest in evidence.items():
        require(digest == baseline["protected"][section], f"protected data changed: {section}")
    preview = render(out, request["preview"], cameras) if cameras else {"device": None, "frames": []}
    return {**report, **preview}


if __name__ == "__main__":
    mode, directory = sys.argv[sys.argv.index("--") + 1:]
    output = Path(directory).resolve(strict=True)
    try:
        store(output / (mode + ".json"), run(mode, output))
    except Exception as exc:
        message = str(exc) or type(exc).__name__
        store(output / "error.json", {"message": message.splitlines()[0][:240]})
        raise
