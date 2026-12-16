"""Semantic readback evidence, excluding only explicitly edited RNA values."""

import hashlib
import json
from array import array

import bpy


def digest(value):
    raw = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()


def name(item):
    return item.name if item else None


def plain(value):
    if isinstance(value, (bool, int, float, str)) or value is None:
        return value
    if isinstance(value, bpy.types.ID):
        return value.name_full
    if isinstance(value, set):
        return sorted(value)
    return [plain(v) for v in value]


def settings(item):
    """Stored scalar and array settings plus direct data-block references."""
    result = {}
    for prop in item.bl_rna.properties:
        key = prop.identifier
        if prop.is_readonly or key.startswith("bl_") or key in {"tag", "select", "location_absolute"}:
            continue
        # Blender 4.5 retains deprecated aliases for compositor inputs.
        # Their getters can address obsolete sockets. The live inputs are
        # measured directly by socket_data.
        if prop.type == "COLLECTION" or "(Deprecated:" in prop.description:
            continue
        value = getattr(item, key)
        if prop.type != "POINTER" or isinstance(value, bpy.types.ID):
            result[key] = plain(value)
    return result


def socket_data(socket, edits):
    value = None if socket.as_pointer() in edits else plain(getattr(socket, "default_value", None))
    return [socket.name, socket.identifier, socket.bl_idname, socket.enabled, value]


def node_data(node, edits):
    result = {
        "type": node.bl_idname, "settings": settings(node), "parent": name(node.parent),
        "inputs": [socket_data(s, edits) for s in node.inputs],
        "outputs": [socket_data(s, edits) for s in node.outputs],
    }
    if hasattr(node, "color_ramp"):
        ramp = node.color_ramp
        result["ramp"] = [settings(ramp), [
            [e.position, None if e.as_pointer() in edits else list(e.color)]
            for e in ramp.elements
        ]]
    return result


def tree_data(tree, edits):
    if tree is None:
        return None
    links = [(link.from_node.name, link.from_socket.identifier,
              link.to_node.name, link.to_socket.identifier, link.is_muted)
             for link in tree.links]
    anim = tree.animation_data
    drivers = [(f.data_path, f.array_index, f.driver.type, f.driver.expression)
               for f in anim.drivers] if anim else []
    return digest([tree.name, {n.name: node_data(n, edits) for n in tree.nodes},
                   sorted(links), sorted(drivers)])


def column(collection, key, code, width=1):
    # Bulk RNA read avoids one Python object per vertex in large scenes.
    values = array(code, [0]) * (len(collection) * width)
    collection.foreach_get(key, values)
    return hashlib.sha256(values).hexdigest()


def attribute_data(attr):
    if not attr.data:
        return None
    prop = next(p for p in attr.data[0].bl_rna.properties if p.identifier != "rna_type")
    if prop.type == "STRING":
        return digest([a.value.hex() for a in attr.data])
    code = {"BOOLEAN": "b", "INT": "i", "FLOAT": "f"}[prop.type]
    return column(attr.data, prop.identifier, code, prop.array_length or 1)


def mesh_data(mesh):
    # Positions, edge endpoints and corner indices are native attributes.
    # Polygon offsets additionally define where each face starts.
    attrs = {a.name: [a.domain, a.data_type, attribute_data(a)] for a in mesh.attributes}
    return digest([attrs, column(mesh.polygons, "loop_start", "i"),
                   [name(m) for m in mesh.materials], mesh.uv_layers.active_index])


def object_data(obj):
    return [obj.type, name(obj.data), name(obj.parent), plain(obj.matrix_world),
            obj.hide_render, name(obj.instance_collection),
            sorted(c.name for c in obj.users_collection),
            [(s.link, name(s.material)) for s in obj.material_slots]]


def image_data(image):
    return [image.source, image.alpha_mode, image.colorspace_settings.name,
            list(image.size), list(image.generated_color), image.generated_type,
            [hashlib.sha256(p.packed_file.data).hexdigest() for p in image.packed_files]]


def snapshot(edits):
    data = bpy.data
    return {
        "materials": digest({m.name: [settings(m), tree_data(m.node_tree, edits)]
                             for m in data.materials}),
        "groups": digest({t.name: tree_data(t, edits) for t in data.node_groups}),
        "worlds": digest({w.name: [settings(w), tree_data(w.node_tree, edits)]
                          for w in data.worlds}),
        "scenes": digest({s.name: [s.frame_current, name(s.camera), name(s.world),
                                   s.use_nodes, tree_data(s.node_tree, edits)]
                          for s in data.scenes}),
        "objects": digest({o.name: object_data(o) for o in data.objects}),
        "meshes": digest({m.name: mesh_data(m) for m in data.meshes}),
        "cameras": digest({c.name: [settings(c), settings(c.dof)] for c in data.cameras}),
        "images": digest({i.name: image_data(i) for i in data.images}),
    }
