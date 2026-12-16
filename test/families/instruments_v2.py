"""Measure physical effects of individual controls and inspect assembled samples."""
import numpy as np

from components.inspection import check_assembly
from families.instruments_v2 import MENUS, SPACES, emit
from families.space import validate_batch
from sculpt.trace import measure


def build(form, recipe):
    meshes = {}

    def put(name, points, faces, smooth=True):
        assert name and name not in meshes
        assert len(faces) and np.isfinite(points).all() and type(smooth) is bool
        meshes[name] = points, faces

    with measure() as calls:
        emit(put, form, **recipe)
    assert calls['l4.instruments'] == 1
    assert min(p[:,2].min() for p, _ in meshes.values()) == 0
    return meshes


def rejected(form, recipe):
    emitted = []
    with measure() as calls:
        try:
            emit(lambda *a, **k: emitted.append(a), form, **recipe)
        except ValueError:
            assert not calls and not emitted
        else:
            raise AssertionError((form, recipe))


def measurements(form, meshes):
    def center(name):
        return meshes[name][0].mean(axis=0)

    def width(name, axis=0):
        return np.ptp(meshes[name][0][:,axis])

    if form == 'armillary':
        mid = center('Meridian | dial')[2]
        return dict(foot=width('Foot | turned bell'), height=mid,
                    pole=center('Polar bead 1')[2]-mid, rings=width('Colure 0',1),
                    wings=center('East feather 0')[2]-mid, sun=width('Sun | sphere'),
                    sectors=len(meshes['Meridian | bridges'][0]))
    if form == 'casket':
        return dict(span=width('Hold'), rows=width('Hold',2), vault=width('Lid',2),
                    straps=center('Strap (1, 1)')[0], lock=width('Lock | escutcheon'),
                    feet=center('Framing 0')[2],
                    staves=sum(key.startswith('Lid stave ') for key in meshes))
    pivot = center('Altitude axle')
    front = center('Barrel lip 11') - pivot
    return dict(draw=np.linalg.norm(center('Barrel lip 0') - pivot),
                reach=np.linalg.norm(front), aperture=width('Barrel lip 11',1),
                pitch=np.arctan2(front[2], front[0]),
                splay=np.linalg.norm(center('Leg foot 0')[:2]),
                height=pivot[2], sight=-center('Finder')[1])


CONTACTS = {
    'armillary': [('Polar spindle 1', 'Meridian | dial'), ('Moon 0', 'Lunar track'),
                  ('East lower bearing', 'East bow 1')],
    'casket': [('Lock | top anchor', 'Lock | hasp'), ('Pintle 1', 'Hinge (1, 0)'),
               ('Strap stud (1, 1, 0)', 'Arch strap (1, 1)')],
    'telescope': [('Finder retainer 0', 'Finder'), ('Altitude axle', 'Barrel | objective'),
                  ('Leg 0', 'Leg foot 0'), ('Hood rose 0', 'Barrel | objective')],
}

assert SPACES.keys() == MENUS.keys() == CONTACTS.keys()
rejected('unknown', {})
for form, space in SPACES.items():
    axes = space['axes']
    validate_batch(space, space['representatives'])
    mid = {axis: domain[1] for axis, domain in axes.items()}
    rejected(form, dict(mid, extra=1))
    base = measurements(form, build(form, mid))
    assert axes.keys() == base.keys()
    for axis, domain in axes.items():
        rejected(form, {key: value for key, value in mid.items() if key != axis})
        for bad in (True, float(domain[0]), max(domain)+1):
            rejected(form, {**mid, axis: bad})
        lo, hi = (measurements(form, build(form, {**mid, axis: v}))[axis]
                  for v in (domain[0], domain[-1]))
        assert lo < base[axis] < hi, (form, axis, lo, base[axis], hi)

    for recipe in space['representatives']:
        meshes = build(form, recipe)
        report = check_assembly(meshes, required=CONTACTS[form])
        assert report['ok'], (form, recipe, report['findings'][:2])
        assert len(report['components']) == 1, (form, recipe, report['components'][1:3])
        assert all(s['closed'] and s['consistent'] and not s['selfIntersections']
                   for s in report['shells'])
