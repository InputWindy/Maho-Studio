"""Check native topology, growth anchors and deterministic output across flower forms."""
from collections import Counter
from hashlib import sha256

import numpy as np

from components.inspection import check_assembly
from families.flowers import FORMS, emit
from sculpt.trace import measure


def build(form, count, shape, scale):
    meshes = {}
    parts = Counter()
    digest = sha256()

    def collect(name, vertices, faces, smooth=True):
        points = np.asarray(vertices)
        assert points.shape[1:] == (3,) and np.isfinite(points).all()
        assert smooth is True and len(faces) > 0
        parts[name] += 1
        meshes[f'{name} {parts[name]}'] = (points, faces)
        digest.update(name.encode())
        digest.update((points / scale).tobytes())
        digest.update(str(faces).encode())

    with measure() as calls:
        emit(collect, form, count, shape, scale)
    assert calls['l4.flowers'] == 1
    assert calls['l3.curve_member'] > 0 and calls['l2.sheet'] > 0
    assert calls['l2.radial'] > 0 and calls['revolve'] > 0
    if form == 'rosette':
        assert [parts[f'Whorl {i}'] for i in range(1, 4)] == [6+count, 5+count, 4+count]
        assert parts['Spiral bud'] == 1 and parts['Stigma'] == 5
    elif form == 'bells':
        assert parts['Scape'] == parts['Spiral bud'] == 2
        assert parts['Fluted bell'] == parts['Pedicel'] == 2*(count+2)
    else:
        assert parts['Pedicel'] == 8+2*count
        assert parts['Wing'] == 2*parts['Standard'] == 2*parts['Keel']
        assert parts['Standard'] + parts['Spiral bud'] == parts['Pedicel']+1
    return meshes, digest.digest()


def inspect(form, count, shape, scale):
    meshes, digest = build(form, count, shape, scale)
    required = [(f'Petiole {i}', f'Lamina {i}') for i in range(
        1, 1 + sum(name.startswith('Petiole ') for name in meshes))]
    if form == 'rosette':
        required += [('Flowering stem 1', 'Bud spur 1'), ('Bud spur 1', 'Ovary 1'),
                     ('Flowering stem 1', 'Receptacle 1')]
    elif form == 'bells':
        for i in range(2*(count+2)):
            required += [(f'Scape {1+i//(count+2)}', f'Pedicel {i+1}'),
                         (f'Ovary {1+i+i//(count+2)}', f'Pedicel {i+1}')]
    else:
        required += [('Rachis 1', f'Pedicel {i+1}') for i in range(8+2*count)]
    report = check_assembly(meshes, required=required)
    assert report['ok'], (form, count, shape, report['findings'][:2])
    assert not report['unknown'], report['unknown'][:2]
    assert all(s['closed'] and s['consistent'] for s in report['shells'])
    assert len(report['components']) == 1, list(map(len, report['components']))
    assert len(report['shells']) == len(meshes)
    return digest


if __name__ == '__main__':
    assert FORMS == ('rosette', 'bells', 'raceme')
    for form in FORMS:
        for count in (1, 2, 3):
            variants = [inspect(form, count, shape, 1) for shape in (1, 2, 3)]
            assert len(set(variants)) == 3
            if count == 2:
                for scale in (1, .25, 4):
                    assert variants[1] == build(form, count, 2, scale)[1]
