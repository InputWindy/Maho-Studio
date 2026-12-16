"""Read back organ counts, single-control silhouettes and representative attachments."""
from collections import Counter

import numpy as np

from components.inspection import check_assembly
from families.flowers_v2 import MENUS, SPACES, emit
from families.space import validate_batch
from sculpt.trace import measure


# Observe the affected organ, so moving an unrelated accessory cannot pass.
ORGANS = {
    'rosette': dict(height='Flowering stem', sway='Flowering stem', bloom='Receptacle',
                    opening='Whorl 1', petals='Whorl 1', spur='Bud spur'),
    'bells': dict(rise='Scape', span='Scape', tier='Scape', bells='Fluted bell',
                  bloom='Fluted bell', flare='Fluted bell'),
    'raceme': dict(height='Rachis', sway='Rachis', florets='Pedicel',
                   reach='Pedicel', bloom='Receptacle', wings='Wing'),
}


def reject(form, recipe):
    parts = []
    with measure() as calls:
        try:
            emit(lambda *part: parts.append(part), form, **recipe)
        except ValueError:
            assert not parts and not calls
        else:
            raise AssertionError((form, recipe))


def inspect(form, counts, parts):
    required = [(f'Petiole {i}', f'Lamina {i}') for i in range(1, counts['Petiole']+1)]
    if form == 'rosette':
        required += [('Flowering stem 1', 'Receptacle 1'), ('Flowering stem 1', 'Bud spur 1'),
                     ('Bud spur 1', 'Ovary 1')]
    elif form == 'bells':
        for i in range(counts['Pedicel']):
            arc = 2*i // counts['Pedicel']
            required += [(f'Scape {arc+1}', f'Pedicel {i+1}'),
                         (f'Pedicel {i+1}', f'Ovary {i+arc+1}')]
    else:
        for i in range(1, counts['Pedicel']+1):
            head = f'Receptacle {i}' if i <= counts['Standard'] else f'Ovary {i-counts["Standard"]}'
            required += [('Rachis 1', f'Pedicel {i}'), (f'Pedicel {i}', head)]
        required.append(('Rachis 1', f'Ovary {counts["Ovary"]}'))
    report = check_assembly(parts, required=required)
    assert report['ok'] and not report['unknown'], (form, report['findings'][:2], report['unknown'][:2])
    assert len(report['components']) == 1 and len(report['shells']) == len(parts)
    assert all(s['closed'] and s['consistent'] and not s['selfIntersections'] for s in report['shells'])


def build(form, recipe, *, assembly=False):
    counts, parts, bounds = Counter(), {}, {}

    def put(name, points, faces):
        vertices = np.asarray(points)
        assert np.isfinite(vertices).all() and len(faces)
        counts[name] += 1
        parts[f'{name} {counts[name]}'] = vertices, faces
        extent = np.r_[vertices.min(axis=0), vertices.max(axis=0)]
        bounds.setdefault(name, []).append(tuple(extent.round(5)))

    with measure() as calls:
        emit(put, form, **recipe)
    assert calls['l4.flowers'] == 1
    assert all(calls[k] for k in ('l3.curve_member', 'l2.sheet', 'l2.radial', 'revolve'))
    assert counts['Petiole'] == counts['Lamina'] > 0
    if form == 'rosette':
        petals = 4 + 2*recipe['petals']
        assert [counts[f'Whorl {i}'] for i in (1, 2, 3)] == [petals, petals-1, petals-2]
        assert counts['Stigma'] == 5 and counts['Spiral bud'] == 1
    elif form == 'bells':
        assert counts['Scape'] == counts['Spiral bud'] == 2
        assert counts['Fluted bell'] == counts['Pedicel'] == 2*(recipe['bells']+2)
    else:
        assert counts['Pedicel'] == 4 + 2*recipe['florets']
        assert counts['Wing'] == 2*counts['Standard'] == 2*counts['Keel']
        assert counts['Standard'] + counts['Spiral bud'] == counts['Pedicel']+1
    if assembly:
        inspect(form, counts, parts)
    return {k: tuple(v) for k, v in bounds.items()}


assert SPACES.keys() == MENUS.keys() == ORGANS.keys()
reject('unknown', {})
for form, space in SPACES.items():
    validate_batch(space, space['representatives'])
    for sample in space['representatives']:
        build(form, sample, assembly=True)
    targets = dict(ORGANS[form], leafLength='Lamina', leafShape='Lamina')
    assert space['axes'].keys() == targets.keys()
    center = dict.fromkeys(targets, 2)
    reject(form, dict(center, scale=1))
    baseline = build(form, center)
    for key, organ in targets.items():
        reject(form, {k: v for k, v in center.items() if k != key})
        for invalid in (0, 4, True, '1', 2.0):
            reject(form, {**center, key: invalid})
        observed = {baseline[organ]}
        for value in (1, 3):
            observed.add(build(form, {**center, key: value})[organ])
        assert len(observed) == 3, (form, key, organ)
