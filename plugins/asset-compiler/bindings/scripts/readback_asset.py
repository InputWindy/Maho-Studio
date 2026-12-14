# C17 - independent Blender readback of a packed material asset.
#
# This script runs inside a *separate* Blender process
# (`--background --factory-startup --disable-autoexec --python-exit-code 3`).
# It never sees the compiler's in-memory state: it receives a file on disk and
# reports what Blender itself can observe about every material slot.
#
# Two modes:
#
#   package  <asset.glb> <project.blend>
#            import the rebuilt GLB into an empty factory scene and save a packed
#            `.blend`. This is the only process that reads the GLB.
#
#   readback <asset.glb|project.blend> <report.json>
#            open the asset and report per material slot: the image bytes Blender
#            holds (sha256 of the packed payload), the colour space it assigned,
#            the transparency semantics it can express, the normal map connection,
#            the UV channel each texture reads and the sampler settings it could
#            keep. When the argument is a `.blend`, the readback inspects the
#            *saved project*, not the live import.
#
# What Blender 4.5 can and cannot express matters here and is reported as such:
#
#   * `Material.blend_method` still exists as a legacy field but the glTF
#     importer no longer writes it, so it keeps its default. The authoritative
#     transparency state is `surface_render_method` plus the "Alpha Clip" math
#     chain the importer builds for `alphaMode: MASK`; the cutoff is recoverable
#     as the threshold input of the `LESS_THAN` node in that chain.
#   * the importer collapses `magFilter`/`minFilter` into one `interpolation`
#     enum and a *pair* of wrap modes into one `extension` enum, so a sampler is
#     only fully recoverable when the declaration sits inside that collapse. The
#     declaration side computes the prediction; this side reports the truth.
#   * a colour space is not a glTF field at all. The importer marks data textures
#     (`is_data`) and leaves colour textures at `sRGB`; this side reports the
#     name and the flag so the caller can compare against the implied space.
#
# Nothing is written except the report path the caller passes in.

import hashlib
import json
import os
import sys

import bpy

MARKER = "C17_ASSET_READBACK"
READBACK_VERSION = 1

CHANNEL_TEXTURE_NODES = (
    "BaseColor",
    "Normal",
    "MetallicRoughness",
    "Occlusion",
    "Emissive",
)


def digest_of(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def blender_version():
    return {
        "versionString": bpy.app.version_string,
        "versionTuple": [int(part) for part in bpy.app.version],
    }


def ensure_gltf_addon():
    """The importer ships as a core addon; enabling it is a no-op when active."""
    try:
        import addon_utils

        addon_utils.enable("io_scene_gltf2", default_set=True, persistent=True)
    except Exception:
        # A build without the addon fails at the operator call with a clear
        # message of its own; swallowing here keeps the report path reachable.
        pass


def upstream_nodes(start_socket, max_depth=32):
    """Every node feeding `start_socket`, breadth first, visited once."""
    found = []
    seen = set()
    queue = [(start_socket, 0)]
    while queue:
        socket, depth = queue.pop(0)
        if socket is None or depth > max_depth:
            continue
        for link in getattr(socket, "links", []):
            node = link.from_node
            key = node.as_pointer()
            if key in seen:
                continue
            seen.add(key)
            found.append(node)
            for node_input in node.inputs:
                if getattr(node_input, "is_linked", False):
                    queue.append((node_input, depth + 1))
    return found


def parse_uv_channel(uv_map_name):
    if not uv_map_name:
        return None
    if uv_map_name == "UVMap":
        return 0
    if uv_map_name.startswith("UVMap."):
        suffix = uv_map_name[len("UVMap."):]
        try:
            return int(suffix)
        except ValueError:
            return None
    return None


def socket_value(socket):
    if socket is None or socket.is_linked:
        return None
    value = socket.default_value
    if hasattr(value, "__len__"):
        return [float(component) for component in value]
    return float(value)


def image_bytes(image):
    """The exact image payload Blender holds, plus how it got it."""
    if image is None:
        return {"sourceType": "Missing", "sha256": None, "byteLength": 0, "packed": False}
    packed = getattr(image, "packed_file", None)
    if packed is not None:
        try:
            data = bytes(packed.data)
        except Exception:
            data = b""
        return {
            "sourceType": "Packed",
            "sha256": digest_of(data),
            "byteLength": len(data),
            "packed": True,
        }
    path = bpy.path.abspath(image.filepath) if image.filepath else ""
    if path and os.path.isfile(path):
        try:
            with open(path, "rb") as handle:
                data = handle.read()
        except OSError:
            data = b""
        return {
            "sourceType": "File",
            "sha256": digest_of(data) if data else None,
            "byteLength": len(data),
            "packed": False,
        }
    return {"sourceType": "Unresolved", "sha256": None, "byteLength": 0, "packed": False}


def describe_texture_node(node, vector_upstream, channel_type):
    image = getattr(node, "image", None)
    uv_nodes = [entry for entry in vector_upstream if entry.bl_idname == "ShaderNodeUVMap"]
    if uv_nodes:
        uv_channel = parse_uv_channel(getattr(uv_nodes[0], "uv_map", ""))
        uv_basis = "UvMapNode"
    else:
        uv_channel = 0
        uv_basis = "DefaultActiveUv"
    colorspace_name = None
    colorspace_is_data = None
    if image is not None:
        try:
            colorspace_name = image.colorspace_settings.name
            colorspace_is_data = bool(image.colorspace_settings.is_data)
        except Exception:
            colorspace_name = None
            colorspace_is_data = None
    payload = image_bytes(image)
    return {
        "channelType": channel_type,
        "nodeLabel": getattr(node, "label", "") or "",
        "imageName": getattr(image, "name", None) if image is not None else None,
        "imageSource": payload["sourceType"],
        "packed": payload["packed"],
        "contentSha256": payload["sha256"],
        "byteLength": payload["byteLength"],
        "colorspaceName": colorspace_name,
        "colorspaceIsData": colorspace_is_data,
        "interpolation": getattr(node, "interpolation", None),
        "extension": getattr(node, "extension", None),
        "uvChannel": uv_channel,
        "uvChannelBasis": uv_basis,
    }


def analyze_alpha(material, principled):
    """Recover the glTF transparency semantics from the node graph.

    `surface_render_method` carries BLEND; the MASK case is the "Alpha Clip"
    chain the importer builds (SUBTRACT 1 - x, then LESS_THAN x < cutoff), whose
    threshold input is the `alphaCutoff`.
    """
    cutoff = None
    alpha_factor = None
    has_clip = False
    chain_operations = []
    alpha_socket = principled.inputs.get("Alpha") if principled is not None else None
    alpha_linked = bool(alpha_socket.is_linked) if alpha_socket is not None else False
    if alpha_socket is not None:
        for node in upstream_nodes(alpha_socket):
            if node.bl_idname != "ShaderNodeMath":
                continue
            chain_operations.append({"operation": node.operation, "label": getattr(node, "label", "") or ""})
            if node.operation == "LESS_THAN" and not node.inputs[1].is_linked:
                cutoff = float(node.inputs[1].default_value)
                has_clip = True
            elif node.operation == "MULTIPLY" and not node.inputs[1].is_linked:
                alpha_factor = float(node.inputs[1].default_value)

    surface = getattr(material, "surface_render_method", None)
    legacy_blend = getattr(material, "blend_method", None)
    basis = []
    if surface == "BLENDED":
        mode = "Blend"
        basis.append("surfaceRenderMethod=BLENDED")
    elif has_clip:
        mode = "Mask"
        basis.append("surfaceRenderMethod=%s" % surface)
        basis.append("AlphaClipLessThanThreshold")
    else:
        mode = "Opaque"
        basis.append("surfaceRenderMethod=%s" % surface)
        basis.append("NoAlphaClipChain")
    diagnostics = []
    if alpha_linked and not has_clip and surface != "BLENDED":
        diagnostics.append(
            {
                "code": "UnclippedAlphaChain",
                "severityType": "Warning",
                "message": "the alpha socket is driven but no clip chain and no blended surface exists",
            }
        )
    return {
        "alphaModeType": mode,
        "alphaCutoff": cutoff,
        "alphaFactor": alpha_factor,
        "alphaLinked": alpha_linked,
        "alphaSocketDefault": socket_value(alpha_socket),
        "surfaceRenderMethod": surface,
        "legacyBlendMethod": legacy_blend,
        "legacyBlendMethodAuthoritative": False,
        "alphaDerivationBasis": basis,
        "alphaChainOperations": chain_operations,
        "diagnostics": diagnostics,
    }


def find_principled(material):
    if material is None or material.node_tree is None:
        return None
    for node in material.node_tree.nodes:
        if node.bl_idname == "ShaderNodeBsdfPrincipled":
            return node
    return None


def channel_roots(material, principled):
    roots = {}
    if principled is None:
        return roots
    mapping = [
        ("Normal", "Normal"),
        ("MetallicRoughness", "Metallic"),
        ("MetallicRoughness", "Roughness"),
        ("Emissive", "Emission Color"),
        ("BaseColor", "Base Color"),
    ]
    for channel_type, socket_name in mapping:
        socket = principled.inputs.get(socket_name)
        if socket is not None and socket.is_linked:
            roots.setdefault(channel_type, []).append(socket)
    # The occlusion map lands on the glTF settings group node, not on Principled.
    for node in material.node_tree.nodes:
        if node.bl_idname != "ShaderNodeGroup":
            continue
        for socket in node.inputs:
            if socket.name == "Occlusion" and socket.is_linked:
                roots.setdefault("Occlusion", []).append(socket)
    return roots


def describe_material(material):
    if material is None:
        return None
    principled = find_principled(material)
    roots = channel_roots(material, principled)
    assigned = set()
    textures = []
    for channel_type in CHANNEL_TEXTURE_NODES:
        for root in roots.get(channel_type, []):
            for node in upstream_nodes(root):
                if node.bl_idname != "ShaderNodeTexImage":
                    continue
                key = node.as_pointer()
                if key in assigned:
                    continue
                assigned.add(key)
                textures.append(describe_texture_node(node, upstream_nodes(node.inputs.get("Vector")), channel_type))
    textures.sort(key=lambda entry: (CHANNEL_TEXTURE_NODES.index(entry["channelType"]), entry["nodeLabel"]))

    normal_map = None
    normal_socket = principled.inputs.get("Normal") if principled is not None else None
    if normal_socket is not None:
        for node in upstream_nodes(normal_socket):
            if node.bl_idname != "ShaderNodeNormalMap":
                continue
            color_input = node.inputs.get("Color")
            normal_map = {
                "present": True,
                "strength": socket_value(node.inputs.get("Strength")),
                "uvMapName": getattr(node, "uv_map", None),
                "uvChannel": parse_uv_channel(getattr(node, "uv_map", "")),
                "colorInputLinked": bool(color_input is not None and color_input.is_linked),
                "space": getattr(node, "space", None),
            }
            break

    alpha = analyze_alpha(material, principled)
    base_color = {"linked": False, "factor": None, "factorBasis": None}
    if principled is not None:
        socket = principled.inputs.get("Base Color")
        if socket is not None:
            base_color["linked"] = bool(socket.is_linked)
            if socket.is_linked:
                for node in upstream_nodes(socket):
                    if node.bl_idname == "ShaderNodeMix" and getattr(node, "label", "") == "Color Factor":
                        base_color["factor"] = [float(component) for component in node.inputs[7].default_value]
                        base_color["factorBasis"] = "ColorFactorMixNode"
                        break
                if base_color["factor"] is None:
                    base_color["factorBasis"] = "NotApplicableWhite"
            else:
                base_color["factor"] = [float(component) for component in socket.default_value]
                base_color["factorBasis"] = "SocketDefault"
    factors = {
        "metallic": socket_value(principled.inputs.get("Metallic")) if principled is not None else None,
        "roughness": socket_value(principled.inputs.get("Roughness")) if principled is not None else None,
        "emissionStrength": socket_value(principled.inputs.get("Emission Strength")) if principled is not None else None,
    }
    return {
        "materialName": material.name,
        "useNodes": bool(material.use_nodes),
        "doubleSided": not bool(getattr(material, "use_backface_culling", False)),
        "backfaceCulling": bool(getattr(material, "use_backface_culling", False)),
        "alphaModeType": alpha["alphaModeType"],
        "alphaCutoff": alpha["alphaCutoff"],
        "alpha": alpha,
        "baseColor": base_color,
        "principledFactors": factors,
        "textures": textures,
        "normalMap": normal_map,
    }


def describe_objects():
    objects = []
    for obj in bpy.data.objects:
        entry = {
            "name": obj.name,
            "objectType": obj.type,
            "materialNames": [slot.material.name if slot.material is not None else None for slot in obj.material_slots],
        }
        if obj.type == "MESH" and obj.data is not None:
            mesh = obj.data
            mesh.calc_loop_triangles()
            entry["polygonCount"] = len(mesh.polygons)
            entry["triangleCount"] = len(mesh.loop_triangles)
            entry["loopCount"] = len(mesh.loops)
            entry["uvLayerNames"] = [layer.name for layer in mesh.uv_layers]
            entry["materialSlotCount"] = len(mesh.materials)
        objects.append(entry)
    objects.sort(key=lambda item: item["name"])
    return objects


def summarize_asset():
    materials = [describe_material(material) for material in bpy.data.materials]
    materials = [entry for entry in materials if entry is not None]
    materials.sort(key=lambda entry: entry["materialName"])
    return {
        "blender": blender_version(),
        "objects": describe_objects(),
        "materials": materials,
        "imageNames": sorted(image.name for image in bpy.data.images),
    }


def emit(payload):
    sys.stdout.write("%s %s\n" % (MARKER, json.dumps(payload, ensure_ascii=False)))
    sys.stdout.flush()


def mode_package(argv):
    if len(argv) < 2:
        raise SystemExit("usage: -- package <asset.glb> <project.blend>")
    asset_path, project_path = argv[0], argv[1]
    ensure_gltf_addon()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=asset_path)
    directory = os.path.dirname(project_path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=project_path, compress=False)
    emit(
        {
            "statusType": "Packaged",
            "modeType": "Package",
            "blender": blender_version(),
            "objectCount": len(bpy.data.objects),
            "materialCount": len(bpy.data.materials),
            "projectByteLength": os.path.getsize(project_path) if os.path.isfile(project_path) else 0,
        }
    )
    return 0


def mode_readback(argv):
    if len(argv) < 2:
        raise SystemExit("usage: -- readback <asset.glb|project.blend> <report.json>")
    asset_path, report_path = argv[0], argv[1]
    if asset_path.lower().endswith(".blend"):
        source_type = "Blend"
        bpy.ops.wm.open_mainfile(filepath=asset_path)
    else:
        source_type = "Gltf"
        ensure_gltf_addon()
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=asset_path)

    summary = summarize_asset()
    report = {
        "readbackVersion": READBACK_VERSION,
        "statusType": "Read",
        "modeType": "Readback",
        "sourceType": source_type,
        "fileByteLength": os.path.getsize(asset_path) if os.path.isfile(asset_path) else 0,
        "blender": summary["blender"],
        "objects": summary["objects"],
        "materials": summary["materials"],
        "imageNames": summary["imageNames"],
        "diagnostics": [],
    }
    for material in report["materials"]:
        report["diagnostics"].extend(material["alpha"].get("diagnostics", []))
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    emit(
        {
            "statusType": "Read",
            "modeType": "Readback",
            "sourceType": source_type,
            "blender": summary["blender"],
            "materialCount": len(report["materials"]),
            "objectCount": len(report["objects"]),
            "diagnosticCodes": [diagnostic["code"] for diagnostic in report["diagnostics"]],
        }
    )
    return 0


def main():
    argv = sys.argv
    if "--" in argv:
        script_arguments = argv[argv.index("--") + 1:]
    else:
        script_arguments = []
    if not script_arguments:
        raise SystemExit("usage: -- <package|readback> ...")
    mode = script_arguments[0]
    rest = script_arguments[1:]
    if mode == "package":
        return mode_package(rest)
    if mode == "readback":
        return mode_readback(rest)
    raise SystemExit("unknown mode %r" % mode)


if __name__ == "__main__":
    sys.exit(main())
