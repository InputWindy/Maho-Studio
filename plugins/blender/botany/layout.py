"""Orthographic contact sheets. Return world translations without editing objects."""
import math

from mathutils import Quaternion, Vector

from .trace import operator


def _rotation(angle):
    if not all(math.isfinite(x) for x in angle):
        raise ValueError("Non-finite camera input")
    if isinstance(angle, Quaternion):
        if not angle.magnitude:
            raise ValueError("Empty rotation")
        return angle.normalized()
    direction = Vector(angle)
    if len(direction) != 3 or not direction.length:
        raise ValueError("Expected a nonzero direction to camera")
    return (-direction).to_track_quat("-Z", "Y")


def _envelope(objects, rotation):
    view = rotation.inverted().to_matrix().to_4x4()
    points = []
    for obj in objects:
        transform = view @ obj.matrix_world
        corners = [transform @ Vector(c) for c in obj.bound_box]
        if len(corners) != 8 or not all(math.isfinite(x) for p in corners for x in p):
            raise ValueError("Invalid object bounds")
        if all(p == corners[0] for p in corners):
            raise ValueError("Unavailable object bounds")
        points.extend(corners)
    if not points:
        raise ValueError("Empty subject")
    low = Vector(min(p[i] for p in points) for i in range(3))
    high = Vector(max(p[i] for p in points) for i in range(3))
    size = high - low
    if not size.x or not size.y:
        raise ValueError("Empty projected area")
    return (low + high) / 2, size


def _stands(rotations, widths, cells, aspect, spacing):
    # A sphere encloses each sheet including its depth. The centre separation in
    # either camera plane must exceed both radii combined, independent of clipping.
    radii = {k: math.hypot(w * spacing, w * spacing / aspect, cells[k].z) / 2 for k, w in widths.items()}
    if len(widths) == 1:
        return {next(iter(widths)): Vector()}
    normals = [q @ Vector((0, 0, 1)) for q in rotations.values()]

    def separation(axis):
        return min(axis.cross(n).length for n in normals)

    axis = Vector((1, 0, 0))
    # More candidate lines than cameras guarantees a nonparallel option.
    factor = separation(axis)
    if any(factor * widths[k] <= radii[k] for k in widths):
        step = math.pi / (len(normals) + 1)
        axis = max((Vector((math.cos(i * step), math.sin(i * step), 0))
                    for i in range(len(normals) + 1)), key=separation)
        factor = separation(axis)
    result = {}
    offset = 0.
    previous = 0.
    for k, width in widths.items():
        distance = max(width, spacing * radii[k] / factor)
        if result:
            offset += previous + distance
        result[k] = axis * offset
        previous = distance
    return result


@operator('layout')
def layout(groups, angles, aspect, spacing=1.10):
    """Match row order across views. Each view supplies a sequence of object groups."""
    if not groups or groups.keys() != angles.keys() or any(not isinstance(k, str) or not k for k in groups):
        raise ValueError("Expected matching named views")
    count = len(next(iter(groups.values())))
    if not count or any(len(subjects) != count for subjects in groups.values()):
        raise ValueError("Expected matching subject counts")
    if not math.isfinite(aspect) or aspect <= 0 or not math.isfinite(spacing) or spacing <= 1:
        raise ValueError("Expected positive aspect and spacing greater than one")
    rotations = {name: _rotation(angles[name]) for name in groups}
    bounds = {name: [_envelope(subject, rotations[name]) for subject in subjects]
              for name, subjects in groups.items()}
    cells = {name: Vector(max(size[i] for _, size in boxes) for i in range(3))
             for name, boxes in bounds.items()}

    def frame_width(rows, cell):
        return max(math.ceil(count / rows) * cell.x, rows * cell.y * aspect)

    # Minimise the worst relative magnification loss with one reading order for both views.
    choices = range(1, count + 1)
    optimal = {name: min(frame_width(r, c) for r in choices) for name, c in cells.items()}
    rows = min(choices, key=lambda r: max(frame_width(r, c) / optimal[name] for name, c in cells.items()))
    quotient, remainder = divmod(count, rows)
    columns = [quotient + int(row < remainder) for row in range(rows)]
    widths = {name: frame_width(rows, cell) for name, cell in cells.items()}
    targets = _stands(rotations, widths, cells, aspect, spacing)
    result = []
    for name, cell in cells.items():
        rotation = rotations[name]
        center = targets[name]
        pitch_x = widths[name] / max(columns)
        pitch_y = widths[name] / aspect / rows
        boxes = iter(bounds[name])
        translations = []
        for row, length in enumerate(columns):
            for column in range(length):
                position = Vector(((column - (length - 1) / 2) * pitch_x,
                                   ((rows - 1) / 2 - row) * pitch_y, 0))
                midpoint, _ = next(boxes)
                translations.append(center + rotation @ (position * spacing - midpoint))
        result.append((name, rotation, center, widths[name] * spacing, cell.z, translations))
    return result
