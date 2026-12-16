"""Exercise constrained sampling without project data or geometry."""
import json
from itertools import combinations
from unittest import TestCase

from families.coverage import plan_batch
from families.space import validate_batch


def check_coverage():
    axes = {k: [1, 3, 7] for k in 'abcdef'}
    design = dict(version=1, axes=axes, distinctBy=list('abcd'), forbidden=[],
                  preserve=['outline'], couplings=['align profiles'],
                  representatives=[dict.fromkeys(axes, x) for x in [1, 3, 7]])
    request = dict(focus=list('abf'), history=design['representatives'])
    original = json.dumps([design, request])
    result = plan_batch(design, 10, **request)
    assert original == json.dumps([design, request])
    assert result == json.loads(json.dumps(plan_batch(design, 10, **request)))
    assert result['capacity'] == 78 and result['candidateCount'] == 78 * 9
    rows = result['recipes']
    assert len(rows) == 10
    validate_batch(design, request['history'] + rows)
    for k in axes:
        counts = [sum(row[k] == x for row in rows) for x in axes[k]]
        assert sorted(counts) == [3, 3, 4]
        assert result['axes'][k] == [dict(value=x, count=n) for x, n in zip(axes[k], counts)]
    assert result['pairs'] == [
        dict(axes=[a, b], reachable=9, covered=len({(r[a], r[b]) for r in rows}))
        for a, b in combinations(axes, 2)
    ]
    for pair in result['pairs']:
        assert pair['covered'] >= 6
        if set(pair['axes']) <= set(request['focus']):
            assert pair['covered'] == 9
    for metric, names in [('minDistance', axes), ('minDistinctDistance', design['distinctBy'])]:
        assert result[metric] == min(sum(a[k] != b[k] for k in names)
                                     for a, b in combinations(rows, 2))


def check_limits():
    first = dict(size=1, rim='wide', trim='a')
    design = dict(
        version=1, preserve=['shape'], couplings=['fit rim'], distinctBy=['size', 'rim'],
        axes=dict(size=[1, 2, 3], rim=['wide', 'thin'], trim=['a', 'b']),
        forbidden=[dict(size=3, rim='thin'), dict(size=2, trim='a')],
        representatives=[first, dict(size=2, rim='thin', trim='b'), dict(size=3, rim='wide', trim='b')],
    )
    request = dict(history=[first], allowed=dict(trim=['b'], size=[3, 1, 2]))
    result = plan_batch(design, 4, **request)
    assert result['capacity'] == result['candidateCount'] == 4
    assert result['axes']['trim'] == [dict(value='b', count=4)]
    assert result['pairs'][0] == dict(axes=['size', 'rim'], reachable=4, covered=4)
    validate_batch(design, [first] + result['recipes'])
    assert all(r['trim'] == 'b' for r in result['recipes'])
    single = plan_batch(design, 1, allowed={'trim': ['a']})
    assert single['recipes'] == [first]
    assert single['minDistance'] is single['minDistinctDistance'] is None
    assert single['axes']['size'] == [dict(value=1, count=1), dict(value=3, count=0)]

    reject = TestCase().assertRaises
    reject(ValueError, plan_batch, design, 5, **request)
    reject(ValueError, plan_batch, design, 6)
    reject(ValueError, plan_batch, design, 1, allowed=dict(size=[3], rim=['thin']))
    for count in [0, -1, True, 1., '1']:
        reject(ValueError, plan_batch, design, count)
    for focus in ['size', ['unknown'], ['rim', 'rim'], [[]]]:
        reject(ValueError, plan_batch, design, 1, focus=focus)
    for allowed in [[], {'other': [1]}, {'rim': 'wide'}, {'rim': []}, {'size': [True]},
                    {'size': [1.]}, {'size': [4]}, {'size': [1, 1]}, {'size': [[]]}]:
        reject(ValueError, plan_batch, design, 1, allowed=allowed)
    for history in [first, [dict(size=1)], [dict(first, size=2)], [dict(first, rim='missing')]]:
        reject(ValueError, plan_batch, design, 1, history=history)


if __name__ == '__main__':
    check_coverage()
    check_limits()
