"""The family router accepts only exact JSON scalar types and named builders."""
from math import inf, nan, nextafter

from families import flowers, instruments, ridges, tracery
from families.contract import emit, validate
from sculpt.trace import measure


def reject(*recipe):
    def unexpected(*args, **kwargs):
        raise AssertionError('Invalid input emitted a part')

    with measure() as calls:
        try:
            emit(unexpected, *recipe)
        except ValueError:
            assert not calls
        else:
            raise AssertionError(recipe)


def check(familyType, module):
    form = module.FORMS[0]
    recipe = (familyType, form, 2, 2, 1)
    for field, values in enumerate((
            (None, '', True, [], familyType.upper(), 'families.' + familyType),
            (None, '', True, [], form.upper(), form + ' '),
            (None, False, True, 0, 1.0, 2.5, '2', 4, nan, inf),
            (None, False, True, 0, 1.0, 2.5, '2', 4, nan, inf),
            (None, False, True, -1, 0, nextafter(.25, 0), nextafter(4, inf),
             '1', nan, inf, -inf, 10**400))):
        for value in values:
            reject(*recipe[:field], value, *recipe[field+1:])
    for scale in (.25, 1, 1.5, 4):
        assert validate(form, module.FORMS, 1, 3, scale) is None

    names = []

    def collect(name, vertices, faces, smooth=True):
        names.append(name)

    with measure() as calls:
        emit(collect, *recipe)
    assert names
    assert {k: v for k, v in calls.items() if k.startswith('l4.')} == {'l4.'+familyType: 1}


if __name__ == '__main__':
    for name, module in [('flowers', flowers), ('instruments', instruments),
                         ('tracery', tracery), ('ridges', ridges)]:
        check(name, module)
