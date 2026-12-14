"""Independent Blender side of the merged-geometry inspection (work order C15).

This script is started by ``inspectBlenderAssembly`` in a separate process:

    blender --background --factory-startup --disable-autoexec --python-exit-code 3 \
            <project.blend> --python extract_and_inspect.py -- \
            --inspection <document.json> --output <result.json>

It opens the assembled project read only, expands every mesh through the evaluated
depsgraph (so modifiers and linked collection instances are included) into world space
triangles, and then runs the same inspection the Node kernel runs: the same classification
semantics, the same centreline rays, the same full width swept volume test, the same support
grid and the same seam probes.

Where the predicates come from:

  * ray queries use Blender's own ``mathutils.bvhtree.BVHTree`` (``ray_cast``), which is the
    tree the editor and the exporter use, so the answer is not a reimplementation of Blender's
    broad phase;
  * the swept volume test uses the published separating axis test for an oriented box and a
    triangle (Tomas Akenine-Moller, "Fast 3D Triangle-Box Overlap Testing", 2001) with the
    box expressed in its own frame, and the bounding volume hierarchy as the candidate
    source (``find_nearest_range``);
  * the penetration depth is read from the exact clipped part of the triangle inside the box.

The result document carries the extracted triangles as well, so the Node side can re-derive
the same answer from the very same input and compare the two. A disagreement is reported,
never hidden.
"""

import json
import math
import os
import sys
import traceback

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

INSPECTION_CORE_VERSION = "1.0.0"

OVERLAP_EPSILON = 1e-9
RAY_START_EPSILON = 1e-7
DEGENERATE_AXIS_SQUARED = 1e-24
BARYCENTRIC_EPSILON = 1e-9
SPACING_EPSILON = 1e-9
MAX_REFINEMENT_PASSES = 64

METERS_PER_LENGTH_UNIT = {
    "meter": 1.0,
    "centimeter": 0.01,
    "millimeter": 0.001,
    "foot": 0.3048,
    "inch": 0.0254,
}

UNIT_SYSTEM_OF_LENGTH_UNIT = {
    "meter": "METRIC",
    "centimeter": "METRIC",
    "millimeter": "METRIC",
    "foot": "IMPERIAL",
    "inch": "IMPERIAL",
}

COLLISION_CLASS_TYPES = ("WalkableSupport", "SolidObstacle", "VisualOnlyVolume", "PassThroughTrigger")

DENSIFICATION_REASON_TYPES = ("Curvature", "Slope", "Interface")


class InspectionFailure(Exception):
    def __init__(self, failure_type, message, path=None):
        super().__init__(message)
        self.failure_type = failure_type
        self.message = message
        self.path = path


def fail(failure_type, message, path=None):
    raise InspectionFailure(failure_type, message, path)


# ---------------------------------------------------------------------------------------------
# Vector helpers. Plain tuples and plain arithmetic, exactly like the Node kernel: no
# ``math.hypot`` (its rounding is implementation defined) and no mathutils in the maths, so the
# two answers can be compared number by number.
# ---------------------------------------------------------------------------------------------


def vec_add(left, right):
    return (left[0] + right[0], left[1] + right[1], left[2] + right[2])


def vec_sub(left, right):
    return (left[0] - right[0], left[1] - right[1], left[2] - right[2])


def vec_scale(vector, factor):
    return (vector[0] * factor, vector[1] * factor, vector[2] * factor)


def dot(left, right):
    return left[0] * right[0] + left[1] * right[1] + left[2] * right[2]


def cross(left, right):
    return (
        left[1] * right[2] - left[2] * right[1],
        left[2] * right[0] - left[0] * right[2],
        left[0] * right[1] - left[1] * right[0],
    )


def vec_length(vector):
    return math.sqrt(vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2])


def normalize(vector):
    magnitude = vec_length(vector)
    if not magnitude > 0.0:
        return (0.0, 0.0, 0.0)
    return (vector[0] / magnitude, vector[1] / magnitude, vector[2] / magnitude)


def negate(vector):
    return (-vector[0], -vector[1], -vector[2])


def lerp(start, end, factor):
    return (
        start[0] + (end[0] - start[0]) * factor,
        start[1] + (end[1] - start[1]) * factor,
        start[2] + (end[2] - start[2]) * factor,
    )


def distance_between(left, right):
    return vec_length(vec_sub(left, right))


def clamp_unit(value):
    if value > 1.0:
        return 1.0
    if value < -1.0:
        return -1.0
    return value


def angle_between(left, right):
    return math.acos(clamp_unit(dot(left, right)))


def sorted_unique(values, epsilon):
    ordered = sorted(values)
    unique = []
    for value in ordered:
        if len(unique) == 0 or abs(value - unique[-1]) > epsilon:
            unique.append(value)
    return unique


# ---------------------------------------------------------------------------------------------
# Blender side BVH wrapper
# ---------------------------------------------------------------------------------------------


class TriangleIndex:
    """A triangle soup with a Blender BVH over it and a per triangle owner name."""

    def __init__(self, entries):
        self.triangles = []
        self.owners = []
        for owner, triangle in entries:
            self.triangles.append(triangle)
            self.owners.append(owner)
        if len(self.triangles) == 0:
            self.bvh = None
            return
        vertices = []
        polygons = []
        for triangle in self.triangles:
            base = len(vertices)
            vertices.extend([tuple(vertex) for vertex in triangle])
            polygons.append((base, base + 1, base + 2))
        self.bvh = BVHTree.FromPolygons(vertices, polygons, all_triangles=True)

    def ray_cast(self, origin, direction, maximum_distance):
        if self.bvh is None:
            return None
        unit = normalize(direction)
        location, normal, index, distance = self.bvh.ray_cast(Vector(origin), Vector(unit), maximum_distance)
        if index is None or index < 0:
            return None
        if distance is None or distance <= RAY_START_EPSILON:
            return None
        point = (float(location[0]), float(location[1]), float(location[2]))
        return {"distance": float(distance), "triangleIndex": int(index), "point": point}

    def candidates_near(self, center, radius):
        if self.bvh is None:
            return []
        found = []
        # `find_nearest_range` yields (location, normal, polygon_index, distance).
        for entry in self.bvh.find_nearest_range(Vector(center), radius):
            index = entry[2]
            if index is None or index < 0:
                continue
            found.append(int(index))
        found.sort()
        return found


# ---------------------------------------------------------------------------------------------
# Oriented box / triangle exact test and penetration depth
# ---------------------------------------------------------------------------------------------


def box_corners(box):
    corners = []
    center, axes, half = box
    for sign_x in (-1.0, 1.0):
        for sign_y in (-1.0, 1.0):
            for sign_z in (-1.0, 1.0):
                corner = list(center)
                signs = (sign_x, sign_y, sign_z)
                for axis in range(3):
                    offset = signs[axis] * half[axis]
                    corner[0] += axes[axis][0] * offset
                    corner[1] += axes[axis][1] * offset
                    corner[2] += axes[axis][2] * offset
                corners.append(tuple(corner))
    return corners


def box_aabb(box):
    corners = box_corners(box)
    low = [float("inf")] * 3
    high = [float("-inf")] * 3
    for corner in corners:
        for axis in range(3):
            if corner[axis] < low[axis]:
                low[axis] = corner[axis]
            if corner[axis] > high[axis]:
                high[axis] = corner[axis]
    return (tuple(low), tuple(high))


def box_diagonal(box):
    half = box[2]
    return math.sqrt(2.0 * half[0] * half[0] + 2.0 * half[1] * half[1] + 2.0 * half[2] * half[2])


def to_box_local(box, point):
    center, axes, _half = box
    offset = vec_sub(point, center)
    return (dot(offset, axes[0]), dot(offset, axes[1]), dot(offset, axes[2]))


def from_box_local(box, local):
    center, axes, _half = box
    world = tuple(center)
    for axis in range(3):
        world = vec_add(world, vec_scale(axes[axis], local[axis]))
    return world


def local_triangle_intersects_box(local_triangle, half_extents):
    v0, v1, v2 = local_triangle
    hx, hy, hz = half_extents
    edges = (vec_sub(v1, v0), vec_sub(v2, v1), vec_sub(v0, v2))
    unit_axes = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))
    for edge in edges:
        for unit in unit_axes:
            raw = cross(edge, unit)
            if dot(raw, raw) < DEGENERATE_AXIS_SQUARED:
                continue
            axis = normalize(raw)
            projections = (dot(v0, axis), dot(v1, axis), dot(v2, axis))
            radius = hx * abs(axis[0]) + hy * abs(axis[1]) + hz * abs(axis[2])
            lowest = min(projections)
            highest = max(projections)
            if lowest > radius - OVERLAP_EPSILON:
                return False
            if highest < -radius + OVERLAP_EPSILON:
                return False
    for axis in range(3):
        half = half_extents[axis]
        lowest = min(v0[axis], v1[axis], v2[axis])
        highest = max(v0[axis], v1[axis], v2[axis])
        if lowest > half - OVERLAP_EPSILON:
            return False
        if highest < -half + OVERLAP_EPSILON:
            return False
    raw_normal = cross(edges[0], vec_sub(v2, v0))
    if dot(raw_normal, raw_normal) >= DEGENERATE_AXIS_SQUARED:
        normal = normalize(raw_normal)
        plane_distance = dot(v0, normal)
        radius = hx * abs(normal[0]) + hy * abs(normal[1]) + hz * abs(normal[2])
        if plane_distance > radius - OVERLAP_EPSILON:
            return False
        if plane_distance < -radius + OVERLAP_EPSILON:
            return False
    return True


def box_intersects_triangle(box, triangle):
    local = [to_box_local(box, vertex) for vertex in triangle]
    return local_triangle_intersects_box(local, box[2])


def clip_polygon_by_plane(polygon, axis, limit, orientation):
    bound = orientation * limit
    result = []
    count = len(polygon)
    for index in range(count):
        current = polygon[index]
        following = polygon[(index + 1) % count]
        current_value = orientation * current[axis]
        next_value = orientation * following[axis]
        current_inside = current_value <= bound
        next_inside = next_value <= bound
        if current_inside:
            result.append(current)
        if current_inside != next_inside:
            denominator = next_value - current_value
            if abs(denominator) > 1e-18:
                factor = (bound - current_value) / denominator
                result.append(lerp(current, following, factor))
    return result


def triangle_box_clip(box, triangle):
    local_vertices = [to_box_local(box, vertex) for vertex in triangle]
    polygon = local_vertices
    half = box[2]
    for axis in range(3):
        polygon = clip_polygon_by_plane(polygon, axis, half[axis], 1)
        if len(polygon) == 0:
            return None
        polygon = clip_polygon_by_plane(polygon, axis, -half[axis], -1)
        if len(polygon) == 0:
            return None
    return {"polygon": polygon, "localVertices": local_vertices}


PHYSICAL_FACES = (0, 1, 2, 3)


def inward_distance(local, face, half):
    if face == 0:
        return local[1] + half[1]
    if face == 1:
        return half[1] - local[1]
    if face == 2:
        return local[2] + half[2]
    return half[2] - local[2]


def create_penetration_accumulator(box):
    return {
        "box": box,
        "any": False,
        "extended": [False, False, False, False],
        "faceDepth": [{"maximum": 0.0, "local": None} for _ in range(4)],
        "interiorDepth": 0.0,
        "interiorLocal": None,
        "lateralReach": 0.0,
        "verticalReach": 0.0,
    }


def update_best(holder, distance, local, maximum_key="maximum", local_key="local"):
    previous = holder[maximum_key]
    previous_local = holder[local_key]
    if previous_local is None:
        holder[maximum_key] = distance
        holder[local_key] = local
        return
    if distance > previous + 1e-9:
        holder[maximum_key] = distance
        holder[local_key] = local
        return
    if distance < previous - 1e-9:
        return
    holder[maximum_key] = max(previous, distance)
    if local[2] > previous_local[2] + 1e-12:
        holder[local_key] = local
        return
    if local[2] < previous_local[2] - 1e-12:
        return
    if local[1] < previous_local[1] - 1e-12:
        holder[local_key] = local


def accumulate_triangle_penetration(accumulator, triangle):
    clip = triangle_box_clip(accumulator["box"], triangle)
    if clip is None:
        return False
    half = accumulator["box"][2]
    for local in clip["localVertices"]:
        if local[1] < -half[1] - OVERLAP_EPSILON:
            accumulator["extended"][0] = True
        if local[1] > half[1] + OVERLAP_EPSILON:
            accumulator["extended"][1] = True
        if local[2] < -half[2] - OVERLAP_EPSILON:
            accumulator["extended"][2] = True
        if local[2] > half[2] + OVERLAP_EPSILON:
            accumulator["extended"][3] = True
    for local in clip["polygon"]:
        for face in PHYSICAL_FACES:
            distance = inward_distance(local, face, half)
            update_best(accumulator["faceDepth"][face], distance, local)
        lateral = half[1] - abs(local[1])
        vertical = half[2] - abs(local[2])
        update_best(accumulator, min(lateral, vertical), local, "interiorDepth", "interiorLocal")
        if lateral > accumulator["lateralReach"]:
            accumulator["lateralReach"] = lateral
        if vertical > accumulator["verticalReach"]:
            accumulator["verticalReach"] = vertical
    accumulator["any"] = True
    return True


def summarize_penetration(accumulator):
    if not accumulator["any"]:
        return None
    crossed = [face for face in PHYSICAL_FACES if accumulator["extended"][face]]
    if len(crossed) > 0:
        depth = float("inf")
        local = None
        for face in crossed:
            candidate = accumulator["faceDepth"][face]
            if candidate["maximum"] < depth:
                depth = candidate["maximum"]
                local = candidate["local"]
        if local is None:
            local = accumulator["interiorLocal"]
            if local is None:
                local = (0.0, 0.0, 0.0)
            depth = 0.0
    else:
        depth = accumulator["interiorDepth"]
        local = accumulator["interiorLocal"]
        if local is None:
            local = (0.0, 0.0, 0.0)
    return {
        "depth": max(0.0, depth),
        "point": from_box_local(accumulator["box"], local),
        "lateralReach": max(0.0, accumulator["lateralReach"]),
        "verticalReach": max(0.0, accumulator["verticalReach"]),
        "boundaryCrossed": len(crossed) > 0,
    }


# ---------------------------------------------------------------------------------------------
# Route densification
# ---------------------------------------------------------------------------------------------


def build_route_samples(route, up_axis, interface_positions):
    points = route["points"]
    sampling = route["sampling"]
    width = route["width"]
    nodes = []
    total_length = 0.0
    for segment in range(len(points) - 1):
        start = points[segment]
        end = points[segment + 1]
        segment_length = distance_between(start, end)
        total_length += segment_length
        if not segment_length > 1e-12:
            continue
        pieces = max(1, int(math.ceil(segment_length / sampling["maxSpacing"] - SPACING_EPSILON)))
        for piece in range(pieces):
            if piece == 0:
                nodes.append(start)
            else:
                nodes.append(lerp(start, end, piece / pieces))
    nodes.append(points[-1])
    if not total_length > 0.0:
        fail("RouteDegenerate", "route %s has no length" % route["routeId"])

    gap_reasons = [set(["BaseSpacing"]) for _ in range(len(nodes) - 1)]
    refinement_passes = 0
    refinement_limit_reached = False

    for pass_index in range(MAX_REFINEMENT_PASSES):
        refinement_passes = pass_index + 1
        gaps = []
        for index in range(len(nodes) - 1):
            vector = vec_sub(nodes[index + 1], nodes[index])
            gap_length = vec_length(vector)
            gaps.append(
                {
                    "length": gap_length,
                    "direction": vec_scale(vector, 1.0 / gap_length) if gap_length > 0.0 else None,
                }
            )
        marks = [set() for _ in range(len(gaps))]
        for index in range(1, len(nodes) - 1):
            before = gaps[index - 1]["direction"]
            after = gaps[index]["direction"]
            if before is None or after is None:
                continue
            turn = angle_between(before, after)
            slope_change = abs(
                math.asin(clamp_unit(dot(after, up_axis))) - math.asin(clamp_unit(dot(before, up_axis)))
            )
            reasons = []
            if turn > sampling["maxTurnAngle"]:
                reasons.append("Curvature")
            if slope_change > sampling["maxSlopeChange"]:
                reasons.append("Slope")
            if len(reasons) == 0:
                continue
            for gap_index in (index - 1, index):
                if gaps[gap_index]["length"] > sampling["minimumSpacing"]:
                    for reason in reasons:
                        marks[gap_index].add(reason)
        if len(interface_positions) > 0:
            for index in range(len(nodes)):
                near_interface = False
                for position in interface_positions:
                    if distance_between(nodes[index], position) <= width:
                        near_interface = True
                        break
                if not near_interface:
                    continue
                for gap_index in (index - 1, index):
                    if gap_index < 0 or gap_index >= len(gaps):
                        continue
                    if gaps[gap_index]["length"] > sampling["minimumSpacing"]:
                        marks[gap_index].add("Interface")
        if all(len(mark) == 0 for mark in marks):
            break
        if pass_index == MAX_REFINEMENT_PASSES - 1:
            refinement_limit_reached = True
        refined_nodes = [nodes[0]]
        refined_reasons = []
        for index in range(len(gaps)):
            parent = gap_reasons[index]
            if len(marks[index]) > 0 and gaps[index]["length"] > sampling["minimumSpacing"]:
                merged = set(parent)
                merged.update(marks[index])
                refined_nodes.append(lerp(nodes[index], nodes[index + 1], 0.5))
                refined_reasons.append(set(merged))
                refined_nodes.append(nodes[index + 1])
                refined_reasons.append(set(merged))
            else:
                refined_nodes.append(nodes[index + 1])
                refined_reasons.append(set(parent))
        nodes = refined_nodes
        gap_reasons = refined_reasons

    samples = []
    arc_length = 0.0
    for index in range(len(nodes)):
        incoming_vector = vec_sub(nodes[index], nodes[index - 1]) if index > 0 else None
        outgoing_vector = vec_sub(nodes[index + 1], nodes[index]) if index < len(nodes) - 1 else None
        incoming_direction = normalize(incoming_vector) if incoming_vector is not None else None
        outgoing_direction = normalize(outgoing_vector) if outgoing_vector is not None else None
        if incoming_direction is None:
            direction = normalize(outgoing_direction)
        elif outgoing_direction is None:
            direction = normalize(incoming_direction)
        else:
            direction = normalize(vec_add(incoming_direction, outgoing_direction))
        lateral_raw = cross(up_axis, direction)
        if not vec_length(lateral_raw) > 1e-9:
            fail(
                "RouteLateralUndefined",
                "route %s turns parallel to the declared up axis at sample %d" % (route["routeId"], index),
            )
        lateral = normalize(lateral_raw)
        up = normalize(cross(direction, lateral))
        turn_angle = 0.0 if incoming_direction is None or outgoing_direction is None else angle_between(incoming_direction, outgoing_direction)
        slope_change = (
            0.0
            if incoming_direction is None or outgoing_direction is None
            else abs(
                math.asin(clamp_unit(dot(outgoing_direction, up_axis)))
                - math.asin(clamp_unit(dot(incoming_direction, up_axis)))
            )
        )
        reasons = set()
        for gap_index in (index - 1, index):
            if gap_index < 0 or gap_index >= len(gap_reasons):
                continue
            reasons.update(gap_reasons[gap_index])
        samples.append(
            {
                "index": index,
                "center": nodes[index],
                "arcLength": arc_length,
                "direction": direction,
                "lateral": lateral,
                "up": up,
                "turnAngle": turn_angle,
                "slopeChange": slope_change,
                "densificationReasonTypes": sorted(reasons),
            }
        )
        if index < len(nodes) - 1:
            arc_length += distance_between(nodes[index], nodes[index + 1])

    densified_regions = []
    for reason in DENSIFICATION_REASON_TYPES:
        region_start = None
        region_samples = 0
        for index in range(len(samples)):
            has_reason = reason in samples[index]["densificationReasonTypes"]
            if has_reason:
                if region_start is None:
                    region_start = samples[index]["arcLength"]
                region_samples += 1
            elif region_start is not None:
                densified_regions.append(
                    {
                        "reasonType": reason,
                        "arcStart": region_start,
                        "arcEnd": samples[index - 1]["arcLength"],
                        "sampleCount": region_samples,
                    }
                )
                region_start = None
                region_samples = 0
        if region_start is not None:
            densified_regions.append(
                {
                    "reasonType": reason,
                    "arcStart": region_start,
                    "arcEnd": samples[-1]["arcLength"],
                    "sampleCount": region_samples,
                }
            )

    return {
        "samples": samples,
        "totalLength": total_length,
        "coveredLength": samples[-1]["arcLength"] if samples else 0.0,
        "densifiedRegions": densified_regions,
        "refinementPasses": refinement_passes,
        "refinementLimitReached": refinement_limit_reached,
    }


# ---------------------------------------------------------------------------------------------
# Inspection
# ---------------------------------------------------------------------------------------------


def flatten(objects):
    entries = []
    for object_entry in objects:
        for triangle in object_entry["triangles"]:
            entries.append((object_entry["objectId"], triangle))
    return entries


def object_aabb(object_entry):
    low = [float("inf")] * 3
    high = [float("-inf")] * 3
    for triangle in object_entry["triangles"]:
        for vertex in triangle:
            for axis in range(3):
                if vertex[axis] < low[axis]:
                    low[axis] = vertex[axis]
                if vertex[axis] > high[axis]:
                    high[axis] = vertex[axis]
    return (tuple(low), tuple(high))


def aabb_overlaps_box(low, high, box):
    box_low, box_high = box_aabb(box)
    return (
        low[0] <= box_high[0]
        and high[0] >= box_low[0]
        and low[1] <= box_high[1]
        and high[1] >= box_low[1]
        and low[2] <= box_high[2]
        and high[2] >= box_low[2]
    )


def lateral_column_offsets(half_width, max_lateral_spacing):
    offsets = []
    count = max(2, int(math.ceil((2.0 * half_width) / max_lateral_spacing - SPACING_EPSILON)) + 1)
    for index in range(count):
        offsets.append(-half_width + (2.0 * half_width * index) / (count - 1))
    offsets.append(0.0)
    unique = sorted_unique(offsets, 1e-9)
    return [offset for offset in unique if abs(offset) <= half_width + 1e-9]


def aggregate_by(items, key_of):
    groups = {}
    order = []
    for item in items:
        key = key_of(item)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(item)
    return [(key, groups[key]) for key in order]


def merge_ranges(entries, key_of, start_of, end_of):
    ordered = sorted(entries, key=lambda entry: start_of(entry))
    merged = []
    for entry in ordered:
        key = key_of(entry)
        if merged and merged[-1]["key"] == key and start_of(entry) <= merged[-1]["end"] + 1e-9:
            merged[-1]["end"] = max(merged[-1]["end"], end_of(entry))
            merged[-1]["count"] += 1
            continue
        merged.append({"key": key, "start": start_of(entry), "end": end_of(entry), "count": 1})
    return merged


def profile_offset(index, origin, profile_direction, probe_depth):
    from_above = index.ray_cast(vec_add(origin, vec_scale(profile_direction, probe_depth)), negate(profile_direction), 2.0 * probe_depth)
    from_below = index.ray_cast(vec_sub(origin, vec_scale(profile_direction, probe_depth)), profile_direction, 2.0 * probe_depth)
    candidates = []
    if from_above is not None:
        candidates.append(probe_depth - from_above["distance"])
    if from_below is not None:
        candidates.append(from_below["distance"] - probe_depth)
    if len(candidates) == 0:
        return None
    best = candidates[0]
    for candidate in candidates:
        if abs(candidate) < abs(best):
            best = candidate
    return best


def inspect(document, extraction_objects):
    unit = document["unit"]
    meters_per_unit = unit["metersPerUnit"]
    length_unit_type = unit["lengthUnitType"]

    def length(meters):
        return {"unitType": length_unit_type, "value": (None if meters is None else meters / meters_per_unit), "meters": meters}

    def point(coordinates):
        return {
            "unitType": length_unit_type,
            "value": [coordinate / meters_per_unit for coordinate in coordinates],
            "meters": list(coordinates),
        }

    def to_meters_point(value):
        return (value[0] * meters_per_unit, value[1] * meters_per_unit, value[2] * meters_per_unit)

    def to_meters(value):
        return value * meters_per_unit

    objects = [
        {
            "objectId": entry["objectId"],
            "stableId": entry.get("stableId"),
            "triangles": [tuple(tuple(vertex) for vertex in triangle) for triangle in entry["triangles"]],
        }
        for entry in extraction_objects
    ]
    classification_by_id = {}
    for entry in document["objectClassifications"]:
        classification_by_id[entry["objectId"]] = entry["collisionClassType"]

    groups = {
        "WalkableSupport": [],
        "SolidObstacle": [],
        "VisualOnlyVolume": [],
        "PassThroughTrigger": [],
    }
    unclassified = []
    for object_entry in objects:
        class_type = classification_by_id.get(object_entry["objectId"])
        if class_type is None:
            unclassified.append(object_entry)
        else:
            groups[class_type].append(object_entry)
    present_ids = set(object_entry["objectId"] for object_entry in objects)
    missing_classification_targets = sorted(
        entry["objectId"] for entry in document["objectClassifications"] if entry["objectId"] not in present_ids
    )

    solid = TriangleIndex(flatten(groups["SolidObstacle"]))
    support = TriangleIndex(flatten(groups["WalkableSupport"]))

    unclassified_bounds = [
        {
            "objectId": object_entry["objectId"],
            "triangleCount": len(object_entry["triangles"]),
            "bounds": object_aabb(object_entry),
        }
        for object_entry in unclassified
    ]

    up_axis = tuple(document["upAxis"])
    interface_positions = [to_meters_point(entry["position"]) for entry in document["interfaces"]]

    route_reports = []
    centerline_samples = []
    centerline_hits = []
    volume_hits = []
    support_gaps = []
    uncovered_regions = []
    ray_count = 0

    for route in document["routes"]:
        width = to_meters(route["width"])
        clearance_height = to_meters(route["clearanceHeight"])
        sampling = {
            "maxSpacing": to_meters(route["sampling"]["maxSpacing"]),
            "minimumSpacing": to_meters(route["sampling"]["minimumSpacing"]),
            "maxLateralSpacing": to_meters(route["sampling"]["maxLateralSpacing"]),
            "maxTurnAngle": route["sampling"]["maxTurnAngle"],
            "maxSlopeChange": route["sampling"]["maxSlopeChange"],
        }
        tolerances = {
            "supportSearchDepth": to_meters(route["tolerances"]["supportSearchDepth"]),
            "supportHeightTolerance": to_meters(route["tolerances"]["supportHeightTolerance"]),
        }
        points = [to_meters_point(value) for value in route["points"]]
        built = build_route_samples(
            {"routeId": route["routeId"], "points": points, "width": width, "sampling": sampling},
            up_axis,
            interface_positions,
        )
        half_width = width / 2.0
        columns = lateral_column_offsets(half_width, sampling["maxLateralSpacing"])
        support_search = tolerances["supportSearchDepth"]

        for sample in built["samples"]:
            support_columns = []
            for offset in columns:
                column_point = vec_add(sample["center"], vec_scale(sample["lateral"], offset))
                downward = support.ray_cast(
                    vec_add(column_point, vec_scale(sample["up"], support_search)),
                    negate(sample["up"]),
                    2.0 * support_search,
                )
                ray_count += 1
                if downward is None:
                    support_columns.append(
                        {
                            "lateralOffset": offset,
                            "statusType": "MissingSupport",
                            "drop": None,
                            "objectId": None,
                            "point": None,
                        }
                    )
                    continue
                drop = downward["distance"] - support_search
                status_type = "LevelJump" if abs(drop) > tolerances["supportHeightTolerance"] else "Supported"
                support_columns.append(
                    {
                        "lateralOffset": offset,
                        "statusType": status_type,
                        "drop": drop,
                        "objectId": support.owners[downward["triangleIndex"]],
                        "point": downward["point"],
                    }
                )
            middle = support_columns[0]
            for column in support_columns:
                if abs(column["lateralOffset"]) <= 1e-9:
                    middle = column
                    break

            clearance_hit = solid.ray_cast(sample["center"], sample["up"], clearance_height)
            ray_count += 1
            centerline_entry = {
                "routeId": route["routeId"],
                "sampleIndex": sample["index"],
                "arcLength": sample["arcLength"],
                "center": sample["center"],
                "support": middle,
                "clearance": None,
            }
            if clearance_hit is not None and clearance_hit["distance"] < clearance_height - OVERLAP_EPSILON:
                entry = {
                    "routeId": route["routeId"],
                    "sampleIndex": sample["index"],
                    "objectId": solid.owners[clearance_hit["triangleIndex"]],
                    "arcLength": sample["arcLength"],
                    "lateralOffset": 0.0,
                    "headroom": clearance_hit["distance"],
                    "deficit": clearance_height - clearance_hit["distance"],
                    "point": clearance_hit["point"],
                }
                centerline_hits.append(entry)
                centerline_entry["clearance"] = entry
            centerline_samples.append(centerline_entry)

            for column in support_columns:
                if column["statusType"] == "Supported":
                    continue
                support_gaps.append(
                    {
                        "routeId": route["routeId"],
                        "arcLength": sample["arcLength"],
                        "lateralOffset": column["lateralOffset"],
                        "detailType": "MissingSupport" if column["statusType"] == "MissingSupport" else "LevelJump",
                        "drop": column["drop"],
                        "objectId": column["objectId"],
                    }
                )

        slabs = []
        for index in range(len(built["samples"]) - 1):
            start = built["samples"][index]
            end = built["samples"][index + 1]
            along_vector = vec_sub(end["center"], start["center"])
            along_length = vec_length(along_vector)
            if not along_length > 1e-12:
                continue
            along = vec_scale(along_vector, 1.0 / along_length)
            lateral = normalize(vec_add(start["lateral"], end["lateral"]))
            lateral = normalize(vec_sub(lateral, vec_scale(along, dot(lateral, along))))
            if not vec_length(lateral) > 0.5:
                fail("RouteLateralUndefined", "route %s lost its lateral axis at span %d" % (route["routeId"], index))
            up = normalize(cross(along, lateral))
            box = (
                vec_add(vec_add(start["center"], vec_scale(along_vector, 0.5)), vec_scale(up, clearance_height / 2.0)),
                (along, lateral, up),
                (along_length / 2.0, half_width, clearance_height / 2.0),
            )
            candidates = solid.candidates_near(box[0], box_diagonal(box) + 1e-6)
            accumulators = {}
            for triangle_index in candidates:
                triangle = solid.triangles[triangle_index]
                if not box_intersects_triangle(box, triangle):
                    continue
                object_id = solid.owners[triangle_index]
                accumulator = accumulators.get(object_id)
                if accumulator is None:
                    accumulator = create_penetration_accumulator(box)
                    accumulators[object_id] = accumulator
                accumulate_triangle_penetration(accumulator, triangle)
            arc_length = (start["arcLength"] + end["arcLength"]) / 2.0
            for object_id, accumulator in accumulators.items():
                penetration = summarize_penetration(accumulator)
                if penetration is None:
                    continue
                volume_hits.append(
                    {
                        "routeId": route["routeId"],
                        "spanIndex": index,
                        "objectId": object_id,
                        "arcLength": arc_length,
                        "lateralOffset": dot(vec_sub(penetration["point"], start["center"]), lateral),
                        "height": dot(vec_sub(penetration["point"], start["center"]), up),
                        "penetrationDepth": penetration["depth"],
                        "lateralReach": penetration["lateralReach"],
                        "verticalReach": penetration["verticalReach"],
                        "boundaryCrossed": penetration["boundaryCrossed"],
                        "point": penetration["point"],
                    }
                )
            slabs.append(
                {
                    "index": index,
                    "arcLength": arc_length,
                    "arcStart": start["arcLength"],
                    "arcEnd": end["arcLength"],
                    "box": box,
                }
            )

        for object_entry in unclassified_bounds:
            overlapping = [
                slab for slab in slabs if aabb_overlaps_box(object_entry["bounds"][0], object_entry["bounds"][1], slab["box"])
            ]
            if len(overlapping) == 0:
                continue
            for region in merge_ranges(
                overlapping,
                lambda slab: object_entry["objectId"],
                lambda slab: slab["arcStart"],
                lambda slab: slab["arcEnd"],
            ):
                uncovered_regions.append(
                    {
                        "routeId": route["routeId"],
                        "objectId": region["key"],
                        "reasonType": "UnclassifiedObjectOverlap",
                        "arcStart": region["start"],
                        "arcEnd": region["end"],
                    }
                )

        route_reports.append(
            {
                "routeId": route["routeId"],
                "description": route.get("description"),
                "width": length(width),
                "clearanceHeight": length(clearance_height),
                "totalLength": length(built["totalLength"]),
                "coveredLength": length(built["coveredLength"]),
                "sampleCount": len(built["samples"]),
                "slabCount": len(slabs),
                "lateralColumnCount": len(columns),
                "refinementPasses": built["refinementPasses"],
                "densifiedRegions": [
                    {
                        "reasonType": region["reasonType"],
                        "arcStart": length(region["arcStart"]),
                        "arcEnd": length(region["arcEnd"]),
                        "sampleCount": region["sampleCount"],
                    }
                    for region in built["densifiedRegions"]
                ],
            }
        )
        if built["refinementLimitReached"]:
            uncovered_regions.append(
                {
                    "routeId": route["routeId"],
                    "reasonType": "RefinementLimitReached",
                    "arcStart": 0.0,
                    "arcEnd": built["totalLength"],
                }
            )

    seam_reports = []
    seam_defects = []
    interface_sample_count = 0
    for entry in document["interfaces"]:
        position = to_meters_point(entry["position"])
        normal = tuple(entry["normal"])
        span_direction = tuple(entry["spanDirection"])
        profile_direction = normalize(cross(normal, span_direction))
        span = to_meters(entry["span"])
        probe_depth = to_meters(entry["probeDepth"])
        tolerances = {
            "gap": to_meters(entry["tolerances"]["gap"]),
            "step": to_meters(entry["tolerances"]["step"]),
            "interpenetration": to_meters(entry["tolerances"]["interpenetration"]),
        }
        sampling = {
            "maxSpacing": to_meters(entry["sampling"]["maxSpacing"]),
            "minimumSpacing": to_meters(entry["sampling"]["minimumSpacing"]),
        }
        count = max(2, int(math.ceil(span / sampling["maxSpacing"] - SPACING_EPSILON)) + 1)
        coordinates = [-span / 2.0 + (span * index) / (count - 1) for index in range(count)]
        if span > 4.0 * sampling["minimumSpacing"]:
            coordinates.append(-span / 2.0 + sampling["minimumSpacing"])
            coordinates.append(span / 2.0 - sampling["minimumSpacing"])
        ordered_coordinates = sorted_unique(coordinates, 1e-9)
        probe_epsilon = max(1e-9, min(tolerances["gap"], tolerances["step"], tolerances["interpenetration"]) / 4.0)

        physical_ids = set()
        for class_type in ("WalkableSupport", "SolidObstacle"):
            for object_entry in groups[class_type]:
                physical_ids.add(object_entry["objectId"])
        objects_by_id = dict((object_entry["objectId"], object_entry) for object_entry in objects)
        missing_side_object_ids = []
        side_index = {"a": None, "b": None}
        for side in ("a", "b"):
            side_objects = []
            for object_id in entry["sideObjectIds"][side]:
                object_entry = objects_by_id.get(object_id)
                if object_entry is None or object_id not in physical_ids:
                    missing_side_object_ids.append(object_id)
                    continue
                side_objects.append(object_entry)
            side_index[side] = TriangleIndex(flatten(side_objects))
        for object_id in missing_side_object_ids:
            uncovered_regions.append(
                {
                    "interfaceId": entry["interfaceId"],
                    "objectId": object_id,
                    "reasonType": "SeamSideObjectMissing",
                }
            )

        sample_reports = []
        for coordinate in ordered_coordinates:
            interface_sample_count += 1
            seam_point = vec_add(position, vec_scale(span_direction, coordinate))
            probe_a = side_index["a"].ray_cast(
                vec_sub(seam_point, vec_scale(normal, probe_depth)), normal, 2.0 * probe_depth
            )
            ray_count += 1
            probe_b = side_index["b"].ray_cast(
                vec_add(seam_point, vec_scale(normal, probe_depth)), negate(normal), 2.0 * probe_depth
            )
            ray_count += 1
            protrusion_a = None if probe_a is None else probe_a["distance"] - probe_depth
            protrusion_b = None if probe_b is None else probe_b["distance"] - probe_depth
            offset_a = profile_offset(
                side_index["a"],
                vec_sub(seam_point, vec_scale(normal, probe_epsilon)),
                profile_direction,
                probe_depth,
            )
            offset_b = profile_offset(
                side_index["b"],
                vec_add(seam_point, vec_scale(normal, probe_epsilon)),
                profile_direction,
                probe_depth,
            )
            ray_count += 0 if offset_a is None else 2
            ray_count += 0 if offset_b is None else 2
            offset = None if offset_a is None or offset_b is None else abs(offset_a - offset_b)
            sample = {
                "coordinate": coordinate,
                "point": seam_point,
                "protrusionA": protrusion_a,
                "protrusionB": protrusion_b,
                "objectIds": [
                    None if probe_a is None else side_index["a"].owners[probe_a["triangleIndex"]],
                    None if probe_b is None else side_index["b"].owners[probe_b["triangleIndex"]],
                ],
                "defectType": None,
                "detailType": None,
                "magnitude": None,
                "stepProbe": {"offsetA": offset_a, "offsetB": offset_b},
            }
            if protrusion_a is not None and protrusion_b is not None:
                overlap = protrusion_a + protrusion_b
                if overlap < -tolerances["gap"]:
                    sample["defectType"] = "SeamGap"
                    sample["detailType"] = "VoidBetweenParts"
                    sample["magnitude"] = -overlap
                elif overlap > tolerances["interpenetration"]:
                    sample["defectType"] = "SeamInterpenetration"
                    sample["detailType"] = "PartsOverlap"
                    sample["magnitude"] = overlap
                elif offset is not None and offset > tolerances["step"]:
                    sample["defectType"] = "SeamStep"
                    sample["detailType"] = "SurfaceOffset"
                    sample["magnitude"] = offset
            elif offset is not None and offset > tolerances["step"]:
                sample["defectType"] = "SeamStep"
                sample["detailType"] = "SurfaceOffset"
                sample["magnitude"] = offset
            else:
                sample["defectType"] = "SeamGap"
                sample["detailType"] = "SurfaceMissing"
                sample["magnitude"] = probe_depth
            sample_reports.append(sample)

        defects = [sample for sample in sample_reports if sample["defectType"] is not None]
        for code_type, samples in aggregate_by(defects, lambda sample: sample["defectType"]):
            worst = samples[0]
            for sample in samples:
                if sample["magnitude"] > worst["magnitude"]:
                    worst = sample
            object_ids = sorted(
                set(object_id for sample in samples for object_id in sample["objectIds"] if object_id is not None)
            )
            seam_defects.append(
                {
                    "interfaceId": entry["interfaceId"],
                    "codeType": code_type,
                    "detailType": worst["detailType"],
                    "sampleCount": len(samples),
                    "maximumMagnitude": worst["magnitude"],
                    "worstPoint": worst["point"],
                    "spanStart": min(sample["coordinate"] for sample in samples),
                    "spanEnd": max(sample["coordinate"] for sample in samples),
                    "objectIds": object_ids,
                }
            )

        unmeasured = [
            sample
            for sample in sample_reports
            if sample["defectType"] is None
            and (
                sample["stepProbe"] is None
                or sample["stepProbe"]["offsetA"] is None
                or sample["stepProbe"]["offsetB"] is None
            )
        ]
        for region in merge_ranges(unmeasured, lambda sample: entry["interfaceId"], lambda sample: sample["coordinate"], lambda sample: sample["coordinate"]):
            uncovered_regions.append(
                {
                    "interfaceId": entry["interfaceId"],
                    "reasonType": "SeamStepUnmeasured",
                    "spanStart": region["start"],
                    "spanEnd": region["end"],
                }
            )

        seam_reports.append(
            {
                "interfaceId": entry["interfaceId"],
                "description": entry.get("description"),
                "sideObjectIds": {
                    "a": list(entry["sideObjectIds"]["a"]),
                    "b": list(entry["sideObjectIds"]["b"]),
                },
                "missingSideObjectIds": sorted(set(missing_side_object_ids)),
                "span": length(span),
                "probeDepth": length(probe_depth),
                "sampleCount": len(sample_reports),
                "defectSampleCount": len(defects),
                "stepUnmeasuredSampleCount": len(unmeasured),
                "samples": [
                    {
                        "coordinate": length(sample["coordinate"]),
                        "point": point(sample["point"]),
                        "protrusionA": None if sample["protrusionA"] is None else length(sample["protrusionA"]),
                        "protrusionB": None if sample["protrusionB"] is None else length(sample["protrusionB"]),
                        "objectIds": sample["objectIds"],
                        "defectType": sample["defectType"],
                        "detailType": sample["detailType"],
                        "magnitude": None if sample["magnitude"] is None else length(sample["magnitude"]),
                        "stepOffsetA": (
                            None
                            if sample["stepProbe"] is None or sample["stepProbe"]["offsetA"] is None
                            else length(sample["stepProbe"]["offsetA"])
                        ),
                        "stepOffsetB": (
                            None
                            if sample["stepProbe"] is None or sample["stepProbe"]["offsetB"] is None
                            else length(sample["stepProbe"]["offsetB"])
                        ),
                    }
                    for sample in sample_reports
                ],
            }
        )

    findings = []
    for _key, hits in aggregate_by(volume_hits, lambda hit: (hit["routeId"], hit["objectId"])):
        worst = hits[0]
        for hit in hits:
            if hit["penetrationDepth"] > worst["penetrationDepth"]:
                worst = hit
        findings.append(
            {
                "codeType": "ClearanceIntrusion",
                "detailType": "Volume",
                "severityType": "Error",
                "routeId": worst["routeId"],
                "objectId": worst["objectId"],
                "hitCount": len(hits),
                "penetrationDepth": length(worst["penetrationDepth"]),
                "lateralReach": length(worst["lateralReach"]),
                "verticalReach": length(worst["verticalReach"]),
                "worstPoint": point(worst["point"]),
                "worstArcLength": length(worst["arcLength"]),
                "worstLateralOffset": length(worst["lateralOffset"]),
                "arcStart": length(min(hit["arcLength"] for hit in hits)),
                "arcEnd": length(max(hit["arcLength"] for hit in hits)),
            }
        )
    for _key, hits in aggregate_by(centerline_hits, lambda hit: (hit["routeId"], hit["objectId"])):
        worst = hits[0]
        for hit in hits:
            if hit["deficit"] > worst["deficit"]:
                worst = hit
        findings.append(
            {
                "codeType": "ClearanceIntrusion",
                "detailType": "Centerline",
                "severityType": "Error",
                "routeId": worst["routeId"],
                "objectId": worst["objectId"],
                "hitCount": len(hits),
                "headroom": length(worst["headroom"]),
                "deficit": length(worst["deficit"]),
                "worstPoint": point(worst["point"]),
                "worstArcLength": length(worst["arcLength"]),
                "worstLateralOffset": length(0.0),
                "arcStart": length(min(hit["arcLength"] for hit in hits)),
                "arcEnd": length(max(hit["arcLength"] for hit in hits)),
            }
        )
    for _key, gaps in aggregate_by(support_gaps, lambda gap: (gap["routeId"], gap["detailType"])):
        worst = gaps[0]
        for gap in gaps:
            current = float("inf") if gap["drop"] is None else gap["drop"]
            if current > (float("inf") if worst["drop"] is None else worst["drop"]):
                worst = gap
        findings.append(
            {
                "codeType": "SupportGap",
                "detailType": worst["detailType"],
                "severityType": "Error",
                "routeId": worst["routeId"],
                "objectId": worst["objectId"],
                "hitCount": len(gaps),
                "maximumDrop": None if worst["drop"] is None else length(worst["drop"]),
                "worstArcLength": length(worst["arcLength"]),
                "worstLateralOffset": length(worst["lateralOffset"]),
                "arcStart": length(min(gap["arcLength"] for gap in gaps)),
                "arcEnd": length(max(gap["arcLength"] for gap in gaps)),
            }
        )
    for defect in seam_defects:
        findings.append(
            {
                "codeType": defect["codeType"],
                "detailType": defect["detailType"],
                "severityType": "Error",
                "interfaceId": defect["interfaceId"],
                "objectId": defect["objectIds"][0] if defect["objectIds"] else None,
                "hitCount": defect["sampleCount"],
                "magnitude": length(defect["maximumMagnitude"]),
                "worstPoint": point(defect["worstPoint"]),
                "spanStart": length(defect["spanStart"]),
                "spanEnd": length(defect["spanEnd"]),
            }
        )
    for object_entry in unclassified:
        findings.append(
            {
                "codeType": "UnclassifiedObject",
                "detailType": "Unclassified",
                "severityType": "Warning",
                "objectId": object_entry["objectId"],
                "hitCount": 1,
            }
        )
    for object_id in missing_classification_targets:
        findings.append(
            {
                "codeType": "ClassificationTargetMissing",
                "detailType": "DeclaredObjectAbsent",
                "severityType": "Warning",
                "objectId": object_id,
                "hitCount": 1,
            }
        )

    def finding_key(finding):
        return (
            finding["codeType"],
            finding["detailType"],
            finding.get("routeId") or "",
            finding.get("interfaceId") or "",
            finding.get("objectId") or "",
        )

    findings.sort(key=finding_key)

    total_sample_count = sum(report["sampleCount"] for report in route_reports)
    slab_count = sum(report["slabCount"] for report in route_reports)
    lateral_column_count = sum(report["lateralColumnCount"] * report["sampleCount"] for report in route_reports)
    total_length = sum(report["totalLength"]["meters"] for report in route_reports)
    covered_length = sum(report["coveredLength"]["meters"] for report in route_reports)
    unclassified_report = [
        {"objectId": object_entry["objectId"], "triangleCount": len(object_entry["triangles"]), "reasonType": "UnclassifiedObject"}
        for object_entry in unclassified
    ]
    visual_only_excluded = [
        {"objectId": object_entry["objectId"], "triangleCount": len(object_entry["triangles"]), "reasonType": "VisualOnlyExcluded"}
        for object_entry in groups["VisualOnlyVolume"]
    ]
    pass_through_excluded = [
        {"objectId": object_entry["objectId"], "triangleCount": len(object_entry["triangles"]), "reasonType": "PassThroughTriggerExcluded"}
        for object_entry in groups["PassThroughTrigger"]
    ]

    error_findings = [finding for finding in findings if finding["severityType"] == "Error"]
    warning_findings = [finding for finding in findings if finding["severityType"] == "Warning"]
    complete_coverage = (
        len(unclassified_report) == 0 and len(uncovered_regions) == 0 and len(missing_classification_targets) == 0
    )
    verdict_type = "Fail" if len(error_findings) > 0 else ("Pass" if complete_coverage else "Indeterminate")

    counts = {
        "routeCount": len(route_reports),
        "interfaceCount": len(seam_reports),
        "objectCount": len(objects),
        "classifiedObjectCount": len(objects) - len(unclassified),
        "sampleCount": total_sample_count,
        "slabCount": slab_count,
        "lateralColumnCount": lateral_column_count,
        "interfaceSampleCount": interface_sample_count,
        "rayCount": ray_count,
        "centerlineSampleCount": len(centerline_samples),
        "centerlineHits": len(centerline_hits),
        "volumeIntrusionHits": len(volume_hits),
        "supportGapHits": len(support_gaps),
        "seamDefectHits": sum(defect["sampleCount"] for defect in seam_defects),
        "unclassifiedObjectCount": len(unclassified_report),
        "visualOnlyExcludedCount": len(visual_only_excluded),
        "passThroughExcludedCount": len(pass_through_excluded),
        "findingCount": len(findings),
        "errorFindingCount": len(error_findings),
        "warningFindingCount": len(warning_findings),
    }

    coverage_report = {
        "unitType": length_unit_type,
        "completeCoverage": complete_coverage,
        "coveredRouteLength": length(covered_length),
        "declaredRouteLength": length(total_length),
        "densifiedRegions": [
            dict({"routeId": report["routeId"]}, **region) for report in route_reports for region in report["densifiedRegions"]
        ],
        "unclassifiedObjects": unclassified_report,
        "visualOnlyExcluded": visual_only_excluded,
        "passThroughExcluded": pass_through_excluded,
        "missingClassificationTargets": missing_classification_targets,
        "uncoveredRegions": [
            {
                "reasonType": region["reasonType"],
                "routeId": region.get("routeId"),
                "interfaceId": region.get("interfaceId"),
                "objectId": region.get("objectId"),
                "arcStart": None if region.get("arcStart") is None else length(region["arcStart"]),
                "arcEnd": None if region.get("arcEnd") is None else length(region["arcEnd"]),
                "spanStart": None if region.get("spanStart") is None else length(region["spanStart"]),
                "spanEnd": None if region.get("spanEnd") is None else length(region["spanEnd"]),
            }
            for region in uncovered_regions
        ],
    }

    return {
        "inspectionVersion": INSPECTION_CORE_VERSION,
        "inspectionId": document["inspectionId"],
        "statusType": "Inspected",
        "verdictType": verdict_type,
        "unit": {
            "unitSystem": unit["unitSystem"],
            "lengthUnitType": length_unit_type,
            "scaleLength": unit["scaleLength"],
            "metersPerUnit": meters_per_unit,
        },
        "upAxis": list(up_axis),
        "counts": counts,
        "routes": route_reports,
        "centerlineSampling": {
            "sampleCount": len(centerline_samples),
            "hitCount": len(centerline_hits),
            "samples": [
                {
                    "routeId": sample["routeId"],
                    "sampleIndex": sample["sampleIndex"],
                    "arcLength": length(sample["arcLength"]),
                    "center": point(sample["center"]),
                    "support": {
                        "statusType": sample["support"]["statusType"],
                        "lateralOffset": length(sample["support"]["lateralOffset"]),
                        "drop": None if sample["support"]["drop"] is None else length(sample["support"]["drop"]),
                        "objectId": sample["support"]["objectId"],
                    },
                    "clearanceHit": None
                    if sample["clearance"] is None
                    else {
                        "objectId": sample["clearance"]["objectId"],
                        "headroom": length(sample["clearance"]["headroom"]),
                        "deficit": length(sample["clearance"]["deficit"]),
                        "point": point(sample["clearance"]["point"]),
                    },
                }
                for sample in centerline_samples
            ],
            "hits": [
                {
                    "routeId": hit["routeId"],
                    "objectId": hit["objectId"],
                    "sampleIndex": hit["sampleIndex"],
                    "arcLength": length(hit["arcLength"]),
                    "lateralOffset": length(hit["lateralOffset"]),
                    "headroom": length(hit["headroom"]),
                    "deficit": length(hit["deficit"]),
                    "point": point(hit["point"]),
                }
                for hit in centerline_hits
            ],
        },
        "fullVolumeIntersection": {
            "slabCount": slab_count,
            "hitCount": len(volume_hits),
            "hits": [
                {
                    "routeId": hit["routeId"],
                    "spanIndex": hit["spanIndex"],
                    "objectId": hit["objectId"],
                    "arcLength": length(hit["arcLength"]),
                    "lateralOffset": length(hit["lateralOffset"]),
                    "height": length(hit["height"]),
                    "penetrationDepth": length(hit["penetrationDepth"]),
                    "lateralReach": length(hit["lateralReach"]),
                    "verticalReach": length(hit["verticalReach"]),
                    "boundaryCrossed": hit["boundaryCrossed"],
                    "point": point(hit["point"]),
                }
                for hit in sorted(
                    volume_hits,
                    key=lambda hit: (hit["routeId"], hit["arcLength"], hit["objectId"]),
                )
            ],
        },
        "supportCoverage": {
            "sampleCount": lateral_column_count,
            "gapCount": len(support_gaps),
            "gaps": [
                {
                    "routeId": gap["routeId"],
                    "arcLength": length(gap["arcLength"]),
                    "lateralOffset": length(gap["lateralOffset"]),
                    "detailType": gap["detailType"],
                    "drop": None if gap["drop"] is None else length(gap["drop"]),
                    "objectId": gap["objectId"],
                }
                for gap in sorted(
                    support_gaps,
                    key=lambda gap: (gap["routeId"], gap["arcLength"], gap["lateralOffset"]),
                )
            ],
        },
        "seams": {
            "interfaceCount": len(seam_reports),
            "sampleCount": interface_sample_count,
            "defectCount": sum(defect["sampleCount"] for defect in seam_defects),
            "interfaces": seam_reports,
        },
        "classifications": {
            "walkableSupport": sorted(entry["objectId"] for entry in groups["WalkableSupport"]),
            "solidObstacle": sorted(entry["objectId"] for entry in groups["SolidObstacle"]),
            "visualOnlyVolume": sorted(entry["objectId"] for entry in groups["VisualOnlyVolume"]),
            "passThroughTrigger": sorted(entry["objectId"] for entry in groups["PassThroughTrigger"]),
            "unclassified": sorted(entry["objectId"] for entry in unclassified),
        },
        "affectedObjects": [
            {
                "objectId": object_id,
                "hitCount": len([hit for hit in volume_hits if hit["objectId"] == object_id]),
                "maximumPenetrationDepth": length(
                    max(hit["penetrationDepth"] for hit in volume_hits if hit["objectId"] == object_id)
                ),
                "maximumLateralReach": length(
                    max(hit["lateralReach"] for hit in volume_hits if hit["objectId"] == object_id)
                ),
                "worstPoint": point(
                    max(
                        [hit for hit in volume_hits if hit["objectId"] == object_id],
                        key=lambda hit: hit["penetrationDepth"],
                    )["point"]
                ),
                "firstArcLength": length(
                    min(hit["arcLength"] for hit in volume_hits if hit["objectId"] == object_id)
                ),
                "lastArcLength": length(
                    max(hit["arcLength"] for hit in volume_hits if hit["objectId"] == object_id)
                ),
            }
            for object_id in sorted(set(hit["objectId"] for hit in volume_hits))
        ],
        "findings": findings,
        "coverageReport": coverage_report,
    }


# ---------------------------------------------------------------------------------------------
# Project extraction
# ---------------------------------------------------------------------------------------------


def parse_arguments(argv):
    values = {}
    index = 0
    while index < len(argv):
        argument = argv[index]
        if argument in ("--inspection", "--output"):
            if index + 1 >= len(argv):
                fail("InspectionArguments", "%s needs a value" % argument)
            values[argument[2:]] = argv[index + 1]
            index += 2
            continue
        fail("InspectionArguments", "unsupported argument %s" % argument)
    for required in ("inspection", "output"):
        if required not in values:
            fail("InspectionArguments", "--%s is required" % required)
    return values


def read_document(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except OSError as error:
        fail("InspectionDocumentUnreadable", str(error))
    except ValueError as error:
        fail("InspectionDocumentUnreadable", str(error))


def validate_document(document):
    for field in (
        "inspectionVersion",
        "inspectionId",
        "unitSystem",
        "lengthUnitType",
        "scaleLength",
        "upAxis",
        "objectClassifications",
        "routes",
    ):
        if field not in document:
            fail("InspectionSchema", "the inspection document has no %s" % field)
    if document["inspectionVersion"] != INSPECTION_CORE_VERSION:
        fail("InspectionVersion", "inspectionVersion must be %s" % INSPECTION_CORE_VERSION)
    unit_system = document["unitSystem"]
    length_unit_type = document["lengthUnitType"]
    if length_unit_type not in METERS_PER_LENGTH_UNIT:
        fail("InspectionSchema", "lengthUnitType is not a supported length unit")
    if UNIT_SYSTEM_OF_LENGTH_UNIT[length_unit_type] != unit_system:
        fail("UnitContractMismatch", "unitSystem cannot carry the length unit")
    meters_per_unit = METERS_PER_LENGTH_UNIT[length_unit_type]
    scale_length = float(document["scaleLength"])
    if abs(meters_per_unit - scale_length) > 1e-9 * max(meters_per_unit, scale_length):
        fail("UnitContractMismatch", "lengthUnitType and scaleLength disagree")
    document["unit"] = {
        "unitSystem": unit_system,
        "lengthUnitType": length_unit_type,
        "scaleLength": scale_length,
        "metersPerUnit": meters_per_unit,
    }
    if len(document["upAxis"]) != 3:
        fail("InspectionSchema", "upAxis must have three components")
    for entry in document["objectClassifications"]:
        if entry["collisionClassType"] not in COLLISION_CLASS_TYPES:
            fail("InspectionSchema", "collisionClassType is not one of the declared classes")
    if "interfaces" not in document:
        document["interfaces"] = []
    for entry in document["interfaces"]:
        side = entry.get("sideObjectIds")
        if not isinstance(side, dict) or not side.get("a") or not side.get("b"):
            fail(
                "InspectionSchema",
                "every interface must declare the objects of both sides in sideObjectIds.a and sideObjectIds.b",
            )
    return document


def extract_project():
    depsgraph = bpy.context.evaluated_depsgraph_get()
    scene = bpy.context.scene
    merged = {}
    order = []
    non_geometric = []
    instance_count = 0
    stable_ids = {}
    for instance in depsgraph.object_instances:
        instance_count += 1
        source = instance.object
        if source.type != "MESH":
            if source.name not in non_geometric:
                non_geometric.append(source.name)
            continue
        stable_id = source.get("maho_stable_id")
        if isinstance(stable_id, str) and stable_id:
            stable_ids[source.name] = stable_id
        evaluated = source.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        if mesh is None:
            continue
        try:
            mesh.calc_loop_triangles()
            matrix = instance.matrix_world
            triangles = merged.get(source.name)
            if triangles is None:
                triangles = []
                merged[source.name] = triangles
                order.append(source.name)
            for loop_triangle in mesh.loop_triangles:
                corners = []
                for vertex_index in loop_triangle.vertices:
                    coordinate = matrix @ mesh.vertices[vertex_index].co
                    corners.append([float(coordinate[0]), float(coordinate[1]), float(coordinate[2])])
                triangles.append(corners)
        finally:
            evaluated.to_mesh_clear()
    objects = [
        {"objectId": name, "stableId": stable_ids.get(name), "triangles": merged[name]}
        for name in order
        if len(merged[name]) > 0
    ]
    return {
        "objects": objects,
        "nonGeometricObjects": sorted(non_geometric),
        "instanceCount": instance_count,
        "stableIds": stable_ids,
        "unitSystem": scene.unit_settings.system,
        "scaleLength": float(scene.unit_settings.scale_length),
        "blenderVersion": bpy.app.version_string,
        "triangleCount": sum(len(entry["triangles"]) for entry in objects),
        "meshObjectCount": len(objects),
    }


def main():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    arguments = parse_arguments(argv)
    document = validate_document(read_document(arguments["inspection"]))

    project_path = bpy.data.filepath
    if not project_path:
        fail("ProjectNotOpened", "Blender was started without a project to inspect")
    extraction = extract_project()
    if extraction["meshObjectCount"] == 0:
        fail("ProjectWithoutGeometry", "the project contains no mesh triangles to inspect")
    if extraction["unitSystem"] != document["unit"]["unitSystem"]:
        fail(
            "UnitContractMismatch",
            "the project is %s but the document declares %s"
            % (extraction["unitSystem"], document["unit"]["unitSystem"]),
        )
    if abs(extraction["scaleLength"] - document["unit"]["scaleLength"]) > 1e-9 * max(1.0, extraction["scaleLength"]):
        fail(
            "UnitContractMismatch",
            "the project scale length is %s but the document declares %s"
            % (extraction["scaleLength"], document["unit"]["scaleLength"]),
        )

    result = inspect(document, extraction["objects"])
    result["blenderVersion"] = extraction["blenderVersion"]
    result["blendPath"] = project_path
    result["extraction"] = {
        "objects": extraction["objects"],
        "meshObjectCount": extraction["meshObjectCount"],
        "triangleCount": extraction["triangleCount"],
        "instanceCount": extraction["instanceCount"],
        "nonGeometricObjects": extraction["nonGeometricObjects"],
        "stableIds": extraction["stableIds"],
        "unitSystem": extraction["unitSystem"],
        "scaleLength": extraction["scaleLength"],
    }
    with open(arguments["output"], "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False, sort_keys=True)
    print(
        "MAHO_INSPECT_DONE "
        + json.dumps(
            {
                "statusType": "Inspected",
                "verdictType": result["verdictType"],
                "volumeIntrusionHits": result["counts"]["volumeIntrusionHits"],
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    try:
        main()
    except InspectionFailure as failure:
        print(
            "MAHO_INSPECT_FAILURE "
            + json.dumps(
                {"failureType": failure.failure_type, "message": failure.message},
                ensure_ascii=False,
            )
        )
        raise SystemExit(3)
    except Exception as error:  # noqa: BLE001 - every unexpected failure must exit non zero
        print(
            "MAHO_INSPECT_FAILURE "
            + json.dumps(
                {"failureType": "InspectCrashed", "message": str(error)},
                ensure_ascii=False,
            )
        )
        traceback.print_exc()
        raise SystemExit(3)
