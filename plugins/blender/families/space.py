"""Finite recipe domains for prototype review and family production."""
from itertools import product


_FIELDS = {'version', 'preserve', 'axes', 'couplings', 'distinctBy', 'forbidden', 'representatives'}


def _text(value):
    return type(value) is str and bool(value.strip())


def _check_fields(axes, recipe, *, partial=False):
    if type(recipe) is not dict or not recipe or not recipe.keys() <= axes.keys():
        raise ValueError(f'Expected a non-empty selection of {list(axes)}')
    if not partial and recipe.keys() != axes.keys():
        raise ValueError(f'Missing axes: {sorted(axes.keys() - recipe.keys())}')
    for name, value in recipe.items():
        domain = axes[name]
        if type(value) is not type(domain[0]) or value not in domain:
            raise ValueError(f'Expected {name} in {domain}, got {value!r}')


def _excluded(space, recipe):
    return any(all(recipe[k] == v for k, v in rule.items()) for rule in space['forbidden'])


def _check_recipe(space, recipe):
    _check_fields(space['axes'], recipe)
    if _excluded(space, recipe):
        raise ValueError(f'Forbidden combination: {recipe}')


def validate_space(space):
    """Check the declaration and require legal samples covering each axis value."""
    if type(space) is not dict or space.keys() != _FIELDS:
        raise ValueError(f'Expected design fields {sorted(_FIELDS)}')
    if type(space['version']) is not int or space['version'] < 1:
        raise ValueError('Expected positive integer version')
    for name in ('preserve', 'couplings', 'distinctBy'):
        values = space[name]
        if type(values) is not list or not values or not all(map(_text, values)):
            raise ValueError(f'Expected non-empty strings in {name}')

    axes = space['axes']
    if type(axes) is not dict or not axes or not all(map(_text, axes)):
        raise ValueError('Expected named axes')
    for name, domain in axes.items():
        if type(domain) is not list or not domain:
            raise ValueError(f'Expected a non-empty list for {name}')
        if not (all(type(v) is int for v in domain) or all(map(_text, domain))):
            raise ValueError(f'Expected integers or strings for {name}')
        if len(set(domain)) != len(domain):
            raise ValueError(f'Duplicate value for {name}')

    keys = space['distinctBy']
    if len(set(keys)) != len(keys) or not set(keys) <= axes.keys():
        raise ValueError('Expected distinct axis names in distinctBy')
    if type(space['forbidden']) is not list:
        raise ValueError('Expected a list of forbidden combinations')
    for rule in space['forbidden']:
        _check_fields(axes, rule, partial=True)

    samples = space['representatives']
    if type(samples) is not list or not samples:
        raise ValueError('Expected representative recipes')
    for sample in samples:
        _check_recipe(space, sample)
    for name, domain in axes.items():
        missing = set(domain) - {sample[name] for sample in samples}
        if missing:
            raise ValueError(f'Representatives missing {name}: {sorted(missing)}')


def validate_recipe(space, recipe):
    """Reject incomplete, mistyped, out-of-domain or forbidden recipes."""
    validate_space(space)
    _check_recipe(space, recipe)


def validate_batch(space, recipes):
    """Validate a non-empty batch using the family's definition of novelty."""
    validate_space(space)
    if type(recipes) is not list or not recipes:
        raise ValueError('Expected a non-empty list of recipes')
    seen = {}
    for index, recipe in enumerate(recipes):
        _check_recipe(space, recipe)
        key = tuple(recipe[name] for name in space['distinctBy'])
        if key in seen:
            raise ValueError(f'Recipes {seen[key]} and {index} repeat {key}')
        seen[key] = index


def iter_recipes(space):
    """Yield fresh legal recipes in declaration order."""
    validate_space(space)
    axes = space['axes']
    for values in product(*axes.values()):
        recipe = dict(zip(axes, values))
        if not _excluded(space, recipe):
            yield recipe


def count_recipes(space):
    """Count legal assignments, including minor variations of one silhouette."""
    return sum(1 for _ in iter_recipes(space))
