"""Check family variation against mesh positions and native shell connectivity."""
from math import radians, cos, sin

import numpy as np

from components.inspection import check_assembly
from families.instruments import FORMS, emit
from sculpt.trace import measure


def build(form, count, shape, scale):
    parts = {}
    shading = {}

    def put(name, vertices, faces, smooth=True):
        assert name and name not in parts
        assert np.isfinite(vertices).all() and len(faces)
        assert type(smooth) is bool
        parts[name] = (vertices, faces)
        shading[name] = smooth

    with measure() as calls:
        emit(put, form, count, shape, scale)
    assert calls['l4.instruments'] == 1
    assert calls['revolve'] and calls['l2.sweep']
    assert calls['l3.section_body']
    assert min(points[:, 2].min() for points, faces in parts.values()) == 0
    return parts, shading


def anchors(form, count, shape, parts):
    def center(name):
        return parts[name][0].mean(axis=0)

    if form == 'armillary':
        angle = radians((48, 64.8, 76)[shape-1])
        bearing = center('Polar bead 1') - center('Meridian | dial')
        np.testing.assert_allclose(bearing, np.array([cos(angle), 0, sin(angle)])*1.59, atol=1e-12)
        ticks = sum(len(v) for key, (v, _) in parts.items() if key.startswith('Degree '))
        assert ticks == 2 * 8 * (120, 180, 240)[count-1]
        return [('Polar spindle 1', 'Meridian | dial'), ('Moon 0', 'Lunar track')]
    if form == 'casket':
        staves = (9, 11, 13)[count-1]
        assert sum(key.startswith('Lid stave ') for key in parts) == staves
        apex = f'Strap stud (1, 0, {(staves-3)//2})'
        np.testing.assert_allclose(center(apex), [1.52, 0, (2.2, 2.4, 2.6)[shape-1]], atol=1e-12)
        return [(apex, 'Arch strap (1, 0)'), ('Lock | top anchor', 'Lock | hasp')]
    pitch = (radians(8), .353, radians(32))[shape-1]
    barrel = center('Barrel lip 11') - center('Altitude axle')
    np.testing.assert_allclose(barrel, np.array([cos(pitch), 0, sin(pitch)])*1.805, atol=1e-12)
    assert len(parts['Azimuth ticks'][0]) == 8 * (48, 72, 96)[count-1]
    return [('Finder retainer 0', 'Finder'), ('Altitude axle', 'Barrel | objective')]


assert FORMS == ('armillary', 'casket', 'telescope')
for form in FORMS:
    for count in (1, 2, 3):
        for shape in (1, 2, 3):
            parts, shading = build(form, count, shape, 1)
            required = anchors(form, count, shape, parts)
            report = check_assembly(parts, required=required)
            assert report['ok'], (form, count, shape, report['findings'][:2])
            assert all(s['closed'] and s['consistent'] for s in report['shells'])
            assert len(report['components']) == 1, (form, count, shape, report['components'][1:3])
            if count == shape == 2:
                for scale in (1, .25, 4):
                    other, flags = build(form, count, shape, scale)
                    assert list(parts) == list(other) and flags == shading
                    for name, (points, faces) in parts.items():
                        np.testing.assert_array_equal(points * scale, other[name][0])
                        assert faces == other[name][1]
