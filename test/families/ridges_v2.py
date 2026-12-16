"""Measure the source reliefs independently, then inspect a native voxel union."""
import numpy as np

from components.inspection import check_assembly
from families import ridges, ridges_v2
from families.space import count_recipes, iter_recipes, validate_batch
from sculpt.trace import measure


def reject(form, recipe):
    parts = []
    with measure() as calls:
        try:
            ridges_v2.emit(lambda *args, **kw: parts.append(args), form, **recipe)
        except ValueError:
            assert not parts and not calls
        else:
            raise AssertionError((form, recipe))


def relief(**recipe):
    bedding = ridges_v2._bedding(recipe.pop('lean'), recipe.pop('weather'))
    (vertices, faces), _ = ridges_v2._strata(**recipe)
    points = np.array(vertices)
    x, y, z = points.T
    deformed = ridges._weather(points.copy(), **bedding)
    # The two shoulder peaks and both outer spurs occupy distinct sectors.
    left, right = z[x < -3.8].max(), z[x > 3.5].max()
    front, back = z[y < -2.4].max(), z[y > 2.8].max()
    # Measure the summit profile in isolation from overlapping fins.
    report = check_assembly({'beds': (vertices, faces)})
    assert report['ok'] and len(report['components']) == 1, report['findings'][:2]
    highest = int(z.argmax())
    face = next(i for i, row in enumerate(faces) if highest in row)
    shell = next(s for s in report['shells'] if s['firstFace'] <= face < s['firstFace']+s['faceCount'])
    start = shell['firstFace']
    summit = points[list({j for row in faces[start:start+shell['faceCount']] for j in row})]
    width = np.ptp(summit[summit[:, 2] > .79*z.max(), 0])
    return dict(rise=z.max(), lean=deformed[highest, 0], balance=right-left, edge=-width,
                spur=back-front, fins=np.ptp(x[z > .45*z.max()]),
                weather=np.ptp((deformed[:, 0]-x)[z > 3]))


def inspect(recipe):
    parts = {}

    def put(name, points, faces, smooth=True):
        assert name not in parts and smooth == (name == 'saddle')
        assert np.isfinite(points).all() and len(faces)
        parts[name] = points, faces

    with measure() as calls:
        ridges_v2.emit(put, 'saddle', **recipe)
    assert calls['l4.ridges'] == 1 and calls['l2.radial'] == 5
    assert calls['l3.section_body'] == calls['loft'] > 0 and calls['displace'] and calls['ridge']
    report = check_assembly(parts, required=[('saddle', 'outcrops')], supports=['saddle'])
    assert report['ok'] and not report['unknown'], report['findings'][:2]
    assert len(report['components']) == 1
    assert all(s['closed'] and s['consistent'] and not s['selfIntersections'] for s in report['shells'])
    assert sum(s['part'] == 'saddle' for s in report['shells']) == 1
    attached = {key for c in report['contacts'] if any(k[0] == 'saddle' for k in c['shells'])
                for key in c['shells'] if key[0] == 'outcrops'}
    assert len(attached) == len(report['shells'])-1 > 0


assert ridges_v2.SPACES.keys() == ridges_v2.MENUS.keys() == {'saddle'}
space = ridges_v2.SPACES['saddle']
validate_batch(space, space['representatives'])
assert count_recipes(space) == 3**7
assert len({tuple(r[k] for k in space['distinctBy']) for r in iter_recipes(space)}) == 3**4
center = dict.fromkeys(space['axes'], 2)
reject('unknown', center)
reject('saddle', dict(center, scale=1))
baseline = relief(**center)
assert baseline.keys() == center.keys()
for axis in center:
    reject('saddle', {k: v for k, v in center.items() if k != axis})
    for invalid in (0, 4, True, 2., '2'):
        reject('saddle', {**center, axis: invalid})
    low, high = (relief(**{**center, axis: v})[axis] for v in (1, 3))
    assert low < baseline[axis] < high, (axis, low, baseline[axis], high)
    if axis in ('balance', 'spur'):
        assert low < 0 < high

# Shortest trunk and most projecting fins exercise both overlap and attachment.
inspect(max(space['representatives'], key=lambda r: r['fins']))
