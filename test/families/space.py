"""Recipe validation is independent of geometry and of any project selection."""
import json
from unittest import TestCase

from families.dial_space import DIAL_SPACE
from families.space import count_recipes, iter_recipes, validate_batch, validate_recipe, validate_space


def check_dial():
    design = json.loads(json.dumps(DIAL_SPACE, allow_nan=False))
    assert design == DIAL_SPACE
    assert design['version'] == 1
    assert design['axes'] == {
        'petals': [6, 8, 10, 12, 16],
        'motif': ['lancet', 'lotus', 'ogee', 'kite'],
        'heart': ['star', 'eye', 'sun'],
        'accent': ['drop', 'pearl', 'none'],
        'fullness': [1, 2, 3],
    }
    assert design['distinctBy'] == ['petals', 'motif']
    assert design['forbidden'] == []
    samples = design['representatives']
    assert len(samples) == 5
    validate_batch(design, samples)
    for name, domain in design['axes'].items():
        assert {r[name] for r in samples} == set(domain)
    rows = list(iter_recipes(design))
    assert rows == list(iter_recipes(design))
    assert len(rows) == len({tuple(r.items()) for r in rows}) == count_recipes(design) == 540
    assert len({(r['petals'], r['motif']) for r in rows}) == 20
    for row in rows:
        validate_recipe(design, row)

    first = samples[0]
    reject = TestCase().assertRaises
    for bad in (None, [], {}, {'petals': 6}, dict(first, scale=1), dict(first, petals=14),
                dict(first, petals=6.), dict(first, motif='LANCET'), dict(first, heart=''),
                dict(first, accent=None), dict(first, fullness='1'), dict(first, fullness=True),
                dict(first, fullness=1.), dict(first, fullness=[1])):
        reject(ValueError, validate_recipe, design, bad)
        reject(ValueError, validate_batch, design, [first, bad])
    for bad in (None, [], first, [first, first], [first, dict(first, heart='sun', fullness=1)]):
        reject(ValueError, validate_batch, design, bad)
    validate_batch(design, [first, dict(first, petals=8), dict(first, motif='kite')])
    assert design == DIAL_SPACE


def check_constraints():
    # Two exclusions overlap on one combination, so count their union once.
    design = dict(
        version=2, preserve=['fixed span'], couplings=['fit the rim to the span'],
        axes=dict(rows=[1, 2, 3], rim=['thin', 'wide'], finish=['A', 'B']),
        distinctBy=['rows'],
        forbidden=[dict(rows=3, rim='thin'), dict(rows=3, finish='A')],
        representatives=[dict(rows=1, rim='thin', finish='A'), dict(rows=2, rim='thin', finish='B'),
                         dict(rows=3, rim='wide', finish='B')],
    )
    rows = list(iter_recipes(design))
    assert len(rows) == count_recipes(design) == 9
    assert rows[:2] == [dict(rows=1, rim='thin', finish=x) for x in ('A', 'B')]
    assert rows[-1] == design['representatives'][-1]
    reject = TestCase().assertRaises
    for rim, finish in [('thin', 'A'), ('wide', 'A'), ('thin', 'B')]:
        bad = dict(rows=3, rim=rim, finish=finish)
        reject(ValueError, validate_recipe, design, bad)
        reject(ValueError, validate_batch, design, [bad])
        reject(ValueError, validate_space, dict(design, representatives=[*design['representatives'], bad]))

    for field, invalid in {
        'version': [True, 0, 1.0, '1'],
        'axes': [{}, [], {'': [1]}, {'rows': []}, {'rows': [1, 1]}, {'rows': [True]},
                 {'rows': ['']}, {'rows': [1, 'two']}, {'rows': [[1]]}],
        'preserve': [[], 'x', [' ']],
        'couplings': [[], [2]],
        'distinctBy': [[], ['edge'], ['rows', 'rows']],
        'forbidden': [{}, [{}], [dict(edge='flat')], [dict(rows=True)], [dict(rows=4)]],
        'representatives': [[], rows[:2], design['representatives'][1:]],
    }.items():
        for value in invalid:
            reject(ValueError, validate_space, {**design, field: value})
    for field in design:
        reject(ValueError, validate_space, {k: v for k, v in design.items() if k != field})
    reject(ValueError, validate_space, dict(design, default={}))


if __name__ == '__main__':
    check_dial()
    check_constraints()
