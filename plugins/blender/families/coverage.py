"""Deterministic, fixed-budget pairwise sampling of finite family designs."""
from collections import Counter
from itertools import combinations

from .space import iter_recipes, validate_batch, validate_recipe, validate_space


def _check_request(axes, count, focus, allowed):
    if type(count) is not int or count < 1:
        raise ValueError('Expected a positive integer count')
    if (type(focus) is not list or not all(type(k) is str and k in axes for k in focus)
            or len(set(focus)) != len(focus)):
        raise ValueError('Expected distinct axis names in focus')
    if type(allowed) is not dict or not allowed.keys() <= axes.keys():
        raise ValueError('Expected allowed values by axis name')
    for name, values in allowed.items():
        domain = axes[name]
        if (type(values) is not list or not values
                or not all(type(v) is type(domain[0]) and v in domain for v in values)
                or len(set(values)) != len(values)):
            raise ValueError(f'Expected distinct allowed values for {name} in {domain}')


def _distance(left, right, names):
    return sum(left[k] != right[k] for k in names)


def _choose(pool, count, axes, pairs, focus, keys):
    """Greedy addition followed by single-row replacements and column swaps until locally stable."""
    priority = [p for p in pairs if set(p) <= set(focus)]
    primary = [p for p in pairs if set(p) <= set(keys)]

    def best(others):
        used = {tuple(r[k] for k in keys) for r in others}
        freq = {k: Counter(r[k] for r in others) for k in axes}
        seen = {(a, b): {(r[a], r[b]) for r in others} for a, b in pairs}

        def gain(row, group):
            return sum((row[a], row[b]) not in seen[a, b] for a, b in group)

        winner = None
        score = ()
        for key, row in pool:
            if key in used:
                continue
            # Adding to a cell with frequency n increases its squared count by 2n+1.
            hits = [freq[k][row[k]] for k in axes]
            balance = (hits.count(0), -sum(hits))
            if balance < score[:2]:
                continue
            coverage = (*balance, gain(row, priority), gain(row, primary))
            if coverage < score[:4]:
                continue
            diversity = sorted(len(seen[a, b]) + ((row[a], row[b]) not in seen[a, b])
                               for a, b in pairs)
            # Sorted distances permit comparisons with the other rows held fixed.
            rank = (*coverage, diversity, sorted(_distance(row, r, keys) for r in others),
                    sorted(_distance(row, r, axes) for r in others))
            if rank > score:
                winner, score = row, rank
        return winner

    valid = {tuple(r.values()) for _, r in pool}
    rows = []
    for _ in range(count):
        rows.append(best(rows))

    def improve():
        # Swaps preserve all marginals, so compare pair coverage and distances only.
        def score():
            sizes = {(a, b): len({(r[a], r[b]) for r in rows}) for a, b in pairs}
            return (sum(sizes[p] for p in priority), sum(sizes[p] for p in primary),
                    sorted(sizes.values()),
                    sorted(_distance(a, b, keys) for a, b in combinations(rows, 2)),
                    sorted(_distance(a, b, axes) for a, b in combinations(rows, 2)))

        current = score()
        change = None
        for i, j in combinations(range(count), 2):
            a, b = rows[i], rows[j]
            for k in axes:
                if a[k] == b[k]:
                    continue
                left = {**a, k: b[k]}
                right = {**b, k: a[k]}
                if tuple(left.values()) not in valid or tuple(right.values()) not in valid:
                    continue
                rows[i], rows[j] = left, right
                if len({tuple(r[n] for n in keys) for r in rows}) == count:
                    rank = score()
                    if rank > current:
                        change = i, j, left, right
                        current = rank
                rows[i], rows[j] = a, b
        if change:
            i, j, left, right = change
            rows[i], rows[j] = left, right
        return bool(change)

    # The incumbent remains eligible. Ties can only move earlier in declaration order.
    changed = True
    while changed:
        changed = False
        for i, row in enumerate(rows):
            choice = best(rows[:i] + rows[i + 1:])
            if choice != row:
                rows[i] = choice
                changed = True
        if not changed:
            changed = improve()
    return rows


def plan_batch(space, count, *, focus=None, allowed=None, history=None):
    """Choose legal recipes, excluding historical distinctBy keys before measuring reachability.

    Focus and balance are soft objectives. Coverage is measured against the filtered
    pool, even when count is too small to reach all pairs. Distances count differing
    axes within the new batch and are undefined for a singleton.
    """
    validate_space(space)
    axes = space['axes']
    keys = space['distinctBy']
    focus = [] if focus is None else focus
    allowed = {} if allowed is None else allowed
    history = [] if history is None else history
    _check_request(axes, count, focus, allowed)
    if type(history) is not list:
        raise ValueError('Expected a list of historical recipes')
    excluded = set()
    for row in history:
        validate_recipe(space, row)
        excluded.add(tuple(row[k] for k in keys))

    pool = []
    for row in iter_recipes(space):
        key = tuple(row[k] for k in keys)
        if key not in excluded and all(row[k] in values for k, values in allowed.items()):
            pool.append((key, row))
    capacity = len({key for key, _ in pool})
    if count > capacity:
        raise ValueError(f'Requested {count} recipes but distinctBy capacity is {capacity}')

    pairs = list(combinations(axes, 2))
    rows = _choose(pool, count, axes, pairs, focus, keys)
    validate_batch(space, rows)
    totals = {}
    for k, domain in axes.items():
        reachable = {r[k] for _, r in pool}
        freq = Counter(r[k] for r in rows)
        totals[k] = [{'value': v, 'count': freq[v]} for v in domain if v in reachable]

    def nearest(names):
        return min((_distance(a, b, names) for a, b in combinations(rows, 2)), default=None)

    return {
        'recipes': rows, 'capacity': capacity, 'candidateCount': len(pool),
        'focus': list(focus), 'axes': totals,
        'pairs': [
            {'axes': [a, b], 'reachable': len({(r[a], r[b]) for _, r in pool}),
             'covered': len({(r[a], r[b]) for r in rows})}
            for a, b in pairs
        ],
        'minDistance': nearest(axes), 'minDistinctDistance': nearest(keys),
    }
