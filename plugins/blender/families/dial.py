"""Finite dial family using the double-sided moldings of the tracery workshop."""
from math import pi

from sculpt.trace import operator
from .dial_space import DIAL_SPACE
from .space import validate_recipe
from .tracery import (BED, FULLNESS, Stone, ccw, circle, diamond, dial_drop, dial_frame,
                      dial_lancet, dial_star, erect, petal, ray)


def _pane(motif):
    # Draft a single light at twelve divisions. All lobes share a common root.
    if motif == 'lancet':
        return dial_lancet()
    if motif == 'lotus':
        # Soft heel and a broad bell. The tangent at the crown crosses the axis.
        return petal((0,0),(.09,.154),(.37,.179),(.63,.245),
                     (.94,.324),(1.18,.19),(1.18,0),steps=44)
    if motif == 'ogee':
        # A double inflection draws the flame into a long concave spire.
        return petal((0,0),(.098,.121),(.26,.197),(.415,.197),
                     (.596,.197),(.654,.121),(.769,.112),
                     (.914,.101),(1.065,.089),(1.20,0),steps=48)
    return ccw([(.03,0),(.73,-.294),(1.21,0),(.73,.294)])


def _sun(s, n, sign):
    disk = s.boss((0,0), circle(.207,64), BED, .131, sign,
                  [(0,1),(.15,1),(.28,.94),(.34,.78),(.48,.78),
                   (.72,.69),(.91,.47),(1,.21)])
    marks = [disk]
    for loc in ray(n,.345,pi/n):
        center = loc((0,0))
        outline = loc(diamond(.117,.072*12/n)) - center
        marks.append(s.boss(center, outline, BED, .092, sign))
    return marks


def _eye(s, n, sign):
    # The eye is a through-hole. Place a bead between successive petal roots.
    return [s.boss(loc((0,0)), circle(.032,16), BED, .056, sign)
            for loc in ray(n,.426,pi/n)]


@operator('l4.tracery')
def emit(put, *, petals, motif, heart, accent, fullness):
    """Carve one upright dial at the fixed diameter of the original family."""
    validate_recipe(DIAL_SPACE, dict(petals=petals, motif=motif, heart=heart,
                                     accent=accent, fullness=fullness))
    stone = Stone()
    breadth = FULLNESS[fullness-1] * 12/petals
    stone.wheel(ray(petals,.5), _pane(motif), breadth, .046, True)
    if accent == 'drop':
        stone.wheel(ray(petals,1.31,pi/petals), dial_drop(), breadth, .023, False)
    elif accent == 'pearl':
        stone.wheel(ray(petals,1.595,pi/petals), circle(.122,48), 1., .026, False)
    if heart == 'eye':
        stone.opening(circle(.36,96), .055)
    dial_frame(stone, petals, dict(star=dial_star, eye=_eye, sun=_sun)[heart])
    erect(put, 'dial', stone, 1.)
