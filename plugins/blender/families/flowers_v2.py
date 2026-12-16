"""Build one rooted plant from a finite selection of growth and organ controls."""
from sculpt.trace import operator

from . import flowers
from .flower_spaces import MENUS, SPACES
from .space import validate_recipe


def _habit(leafLength, leafShape):
    width, droop = ((.68, .72), (1, 1), (1.18, 1.13))[leafShape-1]
    return (.75, 1, 1.23)[leafLength-1], width, droop


def _rosette(put, height, sway, bloom, opening, petals, spur, **leaves):
    flowers.rosette(put, 2*petals-2, opening-2,
                    height=(.85, 1.13, 1.43)[height-1],
                    sway=(.15, 1.28, 2.48)[sway-1],
                    bloom=(.335, .455, .586)[bloom-1],
                    spur=((.98, 1.18), (1.34, 1), (1.77, .84))[spur-1],
                    habit=_habit(**leaves))


def _bells(put, rise, span, tier, bells, bloom, flare, **leaves):
    # Alternate the hanging flowers in depth so the return of the rim stays visible.
    size = (.76, 1, 1.19)[bloom-1]
    flowers.bells(put, bells, flare-2, rise=(.92, 1.12, 1.35)[rise-1],
                  span=(.9, 1.23, 1.56)[span-1], tier=(.97, .795, .64)[tier-1],
                  bloom=size, stagger=1.6*size, habit=_habit(**leaves))


def _raceme(put, height, sway, florets, reach, bloom, wings, **leaves):
    flowers.raceme(put, florets-2, wings-2,
                   rise=(2.29, 2.76, 3.23)[height-1],
                   sway=(-.85, -.084, .8)[sway-1],
                   bloom=(.73, .9, 1.08)[bloom-1],
                   spread=(.76, 1.3, 1.94)[reach-1], habit=_habit(**leaves))


@operator('l4.flowers')
def emit(put, form, **recipe):
    if type(form) is not str or form not in SPACES:
        raise ValueError('Expected a declared flower form')
    validate_recipe(SPACES[form], recipe)
    dict(rosette=_rosette, bells=_bells, raceme=_raceme)[form](put, **recipe)
