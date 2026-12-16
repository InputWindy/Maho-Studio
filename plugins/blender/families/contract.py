"""Strict recipe validation and lazy dispatch to the supported part families."""
from math import isfinite


def validate(form, forms, count, shape, scale):
    """Validate JSON scalar types and reject coercion before emitting any mesh."""
    if type(form) is not str or form not in forms:
        raise ValueError(f'Expected form in {forms}')
    for name, value in (('count', count), ('shape', shape)):
        if type(value) is not int or not 1 <= value <= 3:
            raise ValueError(f'Expected integer {name} in [1, 3]')
    if type(scale) not in (int, float) or not .25 <= scale <= 4 or not isfinite(scale):
        raise ValueError('Expected finite scale in [0.25, 4]')


def emit(put, familyType, form, count, shape, scale):
    """Select only registered modules. Each family validates and measures its own call."""
    if type(familyType) is not str:
        raise ValueError('Expected string familyType')
    if familyType == 'flowers':
        from . import flowers as family
    elif familyType == 'instruments':
        from . import instruments as family
    elif familyType == 'tracery':
        from . import tracery as family
    elif familyType == 'ridges':
        from . import ridges as family
    else:
        raise ValueError('Unknown familyType')
    return family.emit(put, form, count, shape, scale)
