"""Ordered placement of local meshes in supplied column frames."""
import numpy as np

from sculpt.deform import _real
from sculpt.trace import operator

from .common import _flag, _ordered, _points, batch_meshes


_IDENTITY = ((1, 0, 0), (0, 1, 0), (0, 0, 1))


def _frames(value, name):
    data = _real(value, name)
    if data.shape[-2:] != (3, 3):
        raise ValueError(f'Expected 3x3 {name}')
    gram = data.swapaxes(-1, -2) @ data
    # Unit column dot products are dimensionless. Allow roundoff from frame construction.
    precision = np.float32 if np.asarray(value).dtype == np.float32 else float
    if (abs(gram - np.eye(3)) > 16*np.finfo(precision).eps).any():
        raise ValueError(f'Expected orthonormal {name}')
    return data


def _transforms(positions, frames, axes, scale, angle, offset):
    points = _real(positions, 'positions')
    frames = _frames(frames, 'frames')
    if points.shape[-1:] != (3,) or not points.size or frames.shape != points.shape + (3,):
        raise ValueError('Expected nonempty corresponding positions and frames')
    points = points.reshape(-1, 3)
    frames = frames.reshape(-1, 3, 3)
    count = len(points)
    local = _frames(axes, 'axes')
    offsets = _real(offset, 'offset')
    scales = _real(scale, 'scale')
    angles = _real(angle, 'angle')
    if local.shape not in ((3, 3), frames.shape) or offsets.shape not in ((3,), points.shape):
        raise ValueError('Expected shared or per-part axes and offsets')
    if scales.shape not in ((), (3,), (count, 1), points.shape) or (scales == 0).any():
        raise ValueError('Expected nonzero shared or per-part scale')
    if angles.shape not in ((), (count,)):
        raise ValueError('Expected shared or per-part angle')
    co, si = np.cos(angles)[..., None], np.sin(angles)[..., None]
    x, y, z = frames.transpose(2, 0, 1)
    rotated = np.stack((co*x + si*y, co*y - si*x, z), axis=-1)
    basis = rotated @ local
    linear = basis * np.broadcast_to(scales, points.shape)[:, None, :]
    origin = points + (frames @ offsets[..., None])[..., 0]
    # Compare signs separately to avoid overflow in the product of three scales.
    mirrored = (np.linalg.det(basis) < 0) ^ np.logical_xor.reduce(
        np.broadcast_to(scales, points.shape) < 0, axis=1)
    return _real(origin, 'origins'), _real(linear, 'linear maps'), mirrored


def _sockets(sockets, linear, origin):
    if not isinstance(sockets, dict):
        raise ValueError('Expected a dictionary of named sockets')
    mapped = {}
    for key, point in sockets.items():
        if not isinstance(key, str) or not key:
            raise ValueError('Expected nonempty socket names')
        position = linear @ _real(point, key, (3,)) + origin
        mapped[key] = _real(position, 'mapped socket').tolist()
    return mapped


def _placed(meshes, anchors, origins, matrices, flips, records):
    for i, (mesh, sockets, origin, linear, flip) in enumerate(
            zip(meshes, anchors, origins, matrices, flips, strict=True)):
        try:
            vertices, faces = mesh
            points = _points(vertices) @ linear.T + origin
            sockets = _sockets(sockets, linear, origin)
            if flip:
                faces = [face[:1] + face[:0:-1] for face in map(tuple, faces)]
            if records is not None:
                matrix = np.eye(4)
                matrix[:3, :3] = linear
                matrix[:3, 3] = origin
                records.append(dict(matrix=matrix.tolist(), mirrored=bool(flip), sockets=sockets))
        except (TypeError, ValueError) as error:
            raise ValueError(f'Placement {i}: {error}') from error
        yield points, faces


@operator('l3.place_parts')
def place_parts(positions, frames, mesh=None, *, ids, variants=None, axes=_IDENTITY,
                scale=1., angle=0., offset=(0, 0, 0), sockets=None, smooth=None,
                return_info=False):
    """Place a shared mesh or per-position variants, with optional transformed sockets."""
    report = _flag(return_info, 'return_info')
    if (mesh is None) == (variants is None):
        raise ValueError('Specify either one mesh or per-position variants')
    origins, matrices, flips = _transforms(positions, frames, axes, scale, angle, offset)
    count = len(origins)
    meshes = [mesh] * count if variants is None else _ordered(variants, 'variants')
    if sockets is None:
        sockets = {}
    anchors = [sockets] * count if isinstance(sockets, dict) else _ordered(sockets, 'sockets')
    records = [] if report else None
    placed = _placed(meshes, anchors, origins, matrices, flips, records)
    result = batch_meshes(placed, ids=ids, smooth=smooth, return_info=report)
    if report:
        for part, record in zip(result[2]['parts'], records, strict=True):
            part.update(record)
    return result
