"""Whorled, pendulous and racemose flowers in a basal plant frame.

Count changes organ multiplicity. Shape opens the petals or bell mouth.
Attachments use the sampled parent curve, including the ends of the pedicels.
"""
from math import pi, cos, sin, tau
from random import Random

import numpy as np
from components.common import bead_profile, part_seed
from components.curves import curve_member
from structure.sheets import radial, sheet
from sculpt.forms import revolve
from sculpt.fields import ridge
from sculpt.deform import twist
from sculpt.trace import operator
from .contract import validate

FORMS = ('rosette', 'bells', 'raceme')


def axes(direction, reference=(1, 0, 0)):
    return radial([dict(count=1)], axis=direction, reference=reference)[1][0]


def heading(angle, lift=0):
    return radial([dict(count=1, radius=0, phase=angle, elevation=lift)])[1][0]


def frame(put, origin, basis, scale=1):
    def place(label, points, polygons):
        return put(label, np.asarray(origin) + (np.asarray(points) * scale) @ basis.T, polygons)
    return place


def stem(put, name, controls, widths, steps=24, sides=12):
    v, f, data = curve_member(controls, radius=widths, segments=sides,
                              steps=steps, return_info=True)
    put(name, v, f)
    return np.asarray(data['positions'])


def bead(put, name, center, size, direction=(0, 0, 1), sides=20):
    basis = axes(direction, (0, 1, 0))
    v, f = revolve(bead_profile(1, 1, segments=12), segments=sides)
    frame(put, center, basis, size)(name, v, f)


def leaf(put, node, angle, lift, length, width, bend, roll, *, blade=False, breadth=1):
    # Preserve the rib section as the blade narrows, including its wall thickness.
    width *= breadth
    # The petiole and midrib share a tangent.
    base = frame(put, node, heading(angle, lift), length)
    x = .12 if not blade else .035
    stem(base, 'Petiole', [(0, 0, 0), (x*.4, 0, -.008), (x*.8, 0, 0), (x, 0, 0)],
         [(0, .025), (1, .014)], steps=10)
    def envelope(t):
        return (1-t)**.74 * (.23 + 1.62*np.sin(np.pi*t)**.94)
    def sculpture(t, u):
        vein = ridge(u, .17, .018) + .054 * np.abs(u)**1.35
        ripple = np.sin((t-.25*np.abs(u))*tau*5)*.004*u**2
        return envelope(t)*(vein + ripple + .013*u*np.cos(8*t))*breadth
    def margin(t, u):
        edge = .02 * np.cos(tau*8*t) * u**3 if not blade else 0.
        return 0*t, envelope(t)*width*(.1*np.sin(t*pi) + edge)
    mesh = sheet(1-x, lambda t: width*envelope(t),
                 lambda t, u: .0006*breadth + .022*width*envelope(t)*(2-u*u),
                 relief=sculpture, outline=margin, twist=roll, bend=bend,
                 segments=(44, 18))
    frame(base, (x-.013, 0, -.012), np.eye(3))('Lamina', *mesh)


def foliage(put, path, nodes, habit=(1, 1, 1)):
    extension, breadth, droop = habit
    for fraction, angle, lift, length, width, bend, roll in nodes:
        node = path[round(fraction * (len(path) - 1))]
        leaf(put, node, angle, lift, length*extension, width, bend*droop, roll, breadth=breadth)


def calyx(put, count, radius, height, length, width, lift, curl):
    centers, poses = radial([dict(count=count, radius=radius, height=height,
                                  phase=.6, elevation=lift)])

    def breadth(t):
        return width * (1-t)**.88 * (.45 + 1.36*np.sin(t*pi))

    mesh = sheet(length, breadth, lambda t, u: .003*length + .046*breadth(t),
                 bend=curl, twist=.24, segments=(20, 10),
                 relief=lambda t, u: breadth(t)*(.155*u*u + ridge(u, .26, .039)))
    for p, r in zip(centers, poses):
        frame(put, p, r)('Sepal', *mesh)


def bud(put, origin, direction, length):
    flower = frame(put, origin, axes(direction), length)
    bead(flower, 'Ovary', (0, 0, .04), (.19, .19, .21))
    v, f = revolve([(0, .04), (.1, .055), (.204, .128), (.295, .25),
                    (.343, .39), (.345, .51), (.32, .63), (.26, .74),
                    (.18, .84), (.115, .9), (.065, .96), (.038, 1),
                    (0, 1.018)], segments=80)
    v = np.asarray(v)
    phase = np.arctan2(v[:, 1], v[:, 0]) * 5
    v[:, :2] *= (1 - .134*(.5 + .5*np.cos(phase))**5)[:, None]
    flower('Spiral bud', twist(v, 1.21, region=(0, 1.02)), f)
    calyx(flower, 5, .13, -.018, .65, .272, .75, 1.16)


def stamen(put, start, tip, radius, name='Anther'):
    start, tip = np.asarray(start), np.asarray(tip)
    delta = tip-start
    stem(put, 'Filament', [start, start + delta*[.08,.08,.42],
                           tip - delta*[.55,.55,.21], tip],
         [(0, radius*.53), (1, radius*.34)], steps=10, sides=8)
    bead(put, name, tip, (radius, radius*.77, radius*1.78), delta, 12)


def rolled_petal(length, width, bend, roll):
    """A narrow claw flares into a cupped blade with a notched, rolled rim."""
    def breadth(t):
        return width * (.14 + .83*np.sin(t*pi*.61)**1.35 + .04*t)

    def lip(t, u):
        lobe = .084*u**4 + .041*np.exp(-24*u*u)
        return -length*lobe*t**4, width*.085*t**2

    def veins(t, u):
        arc = .12*np.sin(pi*t*.84)*u*u
        folds = (.012*np.cos(4*pi*u + 1.7*t) + .025*np.cos(2*pi*u)) * t
        return width*(arc + folds - .14*t**7*(1-.45*np.cos(u*7)))

    return sheet(length, breadth, lambda t, u: .032*breadth(t)*(1.32-.32*u*u),
                 outline=lip, relief=veins, bend=bend, twist=roll, segments=(32, 24))


def whorl(put, level, petals, radius, height, phase, length, width, lift, curl):
    for j in range(petals):
        rng = Random(part_seed('rosette', level, j))
        angle = phase + tau*j/petals + rng.uniform(-.035, .035)
        tilt = lift + rng.uniform(-.11, .11)
        mesh = rolled_petal(length*rng.uniform(.95, 1.05), width,
                            curl+rng.uniform(-.11, .11), rng.uniform(.19, .43))
        base = (radius*cos(angle), radius*sin(angle), height)
        frame(put, base, heading(angle, tilt))(f'Whorl {level}', *mesh)


def corolla(flower, count, opening):
    bead(flower, 'Receptacle', (0, 0, .002), (.256, .256, .158))
    calyx(flower, 7, .115, -.101, .65, .25, .12, -.53)
    # Preserve angular coverage as the number of overlapping petals changes.
    layers = [(8, .15, -.012, .07, .91, .56, .58, -1.12),
              (7, .14, .061, .49, .775, .51, .98, -1.17),
              (6, .12, .103, .13, .573, .377, 1.18, -.77)]
    for level, (n, r, z, phase, length, width, lift, curl) in enumerate(layers, 1):
        petals = n + count - 2
        whorl(flower, level, petals, r, z, phase, length, width*n/petals,
              lift - .23*opening, curl - .16*opening)
    bead(flower,'Pistil',(0,0,.19),(.091,.091,.175))
    for j in range(5):
        a = j*tau/5
        bead(flower, 'Stigma', (.042*cos(a),.042*sin(a),.346), (.046,.046,.036))
    for n, r, h in [(14,.188,.338),(9,.134,.382)]:
        for j in range(n):
            a = j*tau/n+.35
            stamen(flower,(.07*cos(a),.07*sin(a),.11),
                   (r*cos(a+.14),r*sin(a+.14),h+.025*sin(11*a)),.025)


def rosette(put, count, opening, *, height=1, sway=1, bloom=.455,
            spur=(1, 1), habit=(1, 1, 1)):
    main = stem(put, 'Flowering stem', [(0, 0, 0), (.137*sway, -.05, .59*height),
                (-.19*sway, .21, .93*height), (-.205*sway, .023, 1.155*height)],
                [(0, .025), (.63, .016), (.94, .013), (1, .026)], steps=48, sides=16)
    flower = frame(put, main[-1], axes((-.135, -.79, .71)), bloom)
    corolla(flower, count, opening)
    reach, rise = spur
    branch = stem(put, 'Bud spur', [main[17], (.222*reach, -.055, .62*height),
                  (.375*reach, -.08, (.62+.051*rise)*height),
                  (.442*reach, -.06, .92*rise*height)], [(0, .014), (1, .009)])
    bud(put, branch[-1], (.25, .074, 1), .289)
    foliage(put, main, [
        (.04, 3.66, 1.05, .67, .385, -1.42, -.65),
        (.10, .55, .98, .598, .36, -1.38, .48),
        (.17, 1.89, 1.21, .616, .34, -.97, .24),
        (.21, -.88, .85, .46, .414, -1.38, .54),
        (.29, 3.31, 1.09, .546, .376, -1.51, .51),
        (.48, 1.01, .76, .37, .33, -1.13, .22),
        (.60, 3.86, .64, .297, .315, -1.02, -.51)], habit)
    foliage(put, branch, [(.54, -.34, .83, .31, .36, -1.45, .62),
                          (.75, 2.2, 1.06, .192, .31, -.59, -.4)])


def bell(put, node, direction, length, phase, opening):
    flower = frame(put, node, axes(direction), length)
    bead(flower, 'Ovary', (0, 0, .014), (.139, .139, .164))
    # Closed cross-section follows the tube down, rolls over the lip and
    # returns along the inside to the throat. Six broad sinuses shorten it.
    profile = [(0,.04),(.127,.066),(.182,.12),(.243,.173),(.30,.26),
               (.329,.358),(.343,.48),(.346,.617),(.339,.699),(.344,.766),
               (.368,.815),(.411,.854),(.464,.879),(.498,.883),(.507,.9),
               (.491,.914),(.453,.913),(.394,.886),(.343,.84),(.307,.776),
               (.299,.707),(.308,.612),(.304,.485),(.287,.372),(.263,.285),
               (.218,.213),(.156,.168),(.093,.145),(0,.142)]
    v,f = revolve(profile, segments=84)
    v = np.asarray(v)
    a = np.arctan2(v[:,1],v[:,0])
    lobe = .5+.5*np.cos(6*a+phase)
    along = v[:,2]/.914
    v[:,:2] *= (1+.05*lobe-.19*(1-lobe)**2*along**3)[:,None]
    # Expand both walls together, leaving the calyx and throat anchored.
    v[:, :2] *= (1 + .22*opening*along**3)[:, None]
    v[:,2] += (.175*lobe-.074 + .021*np.sin(a*3)) * along**4
    flower('Fluted bell', twist(v,.22,region=(0,1)), f)
    calyx(flower, 6, .105, -.035, .49, .186, .53, 1.27)
    for j in range(6):
        a = j*tau/6+phase
        stamen(flower,(.055*cos(a),.055*sin(a),.092),
               (.185*cos(a),.185*sin(a),1.034+.054*sin(7*a)),.037)
    stamen(flower,(0,0,.082),(0,0,1.17),.054,'Style')


def pendant(arc, position, sign, stage, side, opening, bloom=1, stagger=1):
    extent = (.343 - .135*stage)*bloom
    lateral = (-.106 if side == 0 else .082)*stagger
    drop = .182 - .077*stage
    branch = frame(arc, position, np.eye(3))
    path = stem(branch, 'Pedicel', [(0, 0, 0), (.031*sign, .53*lateral, -.035),
                (.052*sign, .94*lateral, -drop*.63), (.066*sign, lateral, -drop)],
                [(0, .008), (1, .006)], steps=12, sides=9)
    leaf(arc, position, .4 if sign > 0 else pi-.4, .62-.87*stage,
         extent*.55, .205, -.705, .68)
    direction = (sign*(.08+.27*stage), lateral*2-.12, -1)
    bell(branch, path[-1], direction, extent, 1.8*stage+.2*sign, opening)


def scape(arc, sign, number, opening, *, rise=1, span=1, bloom=1, stagger=1):
    # A longer arch carries the additional pedicels at a similar spacing.
    spread = sign * (span + .12*(number-4))
    path = stem(arc, 'Scape', [(0, 0, 0), (.061*spread, .12, .606*rise),
                (-.094*spread, .12, 1.528*rise), (.353*spread, .06, 1.535*rise),
                (.811*spread, 0, 1.542*rise), (1.17*spread, -.055, 1.292*rise),
                (1.333*spread, -.04, .924*rise)],
                [(0, .023), (.41, .016), (.61, .012), (1, .0075)], steps=80, sides=16)
    for j in range(number):
        stage = j/(number-1)
        anchor = path[round((.47+.37*stage)*(len(path)-1))]
        pendant(arc, anchor, sign, stage, j % 2, opening, bloom, stagger)
    bud(arc, path[-1], (sign*.436, -.05, -1), .186)


def bells(put, count, opening, *, rise=1, span=1, tier=.795, bloom=1,
          stagger=1, habit=(1, 1, 1)):
    bead(put, 'Crown', (0, 0, .054), (.064, .057, .096))
    for sign, size, yaw, height in [(-1, 1, -.14, 1), (1, .92, .13, tier)]:
        arc = frame(put, (0, 0, .04), heading(yaw), (size, size, height))
        scape(arc, sign, count+2, opening, rise=rise, span=span, bloom=bloom, stagger=stagger)
    extension, breadth, droop = habit
    for a,b,l,w,c,t in [
            (3.5,1.18,1.04,.229,-1.8,-.75),
            (.33,1.28,.964,.197,-1.63,.38),
            (2.17,1.48,.923,.193,-.62,.89),
            (5.22,1.24,.898,.275,-1.11,-.73),
            (2.56,1.26,.891,.193,-1.17,.54),
            (-.265,1.1,.76,.243,-2.04,-.87),
            (3.94,.94,.72,.227,-2.23,.54)]:
        leaf(put, (.019*cos(a), .019*sin(a), .051), a, b,
             l*extension, w, c*droop, t, blade=True, breadth=breadth)


def winged(put, point, normal, scale, opening):
    flower = frame(put, point, axes(normal), scale)
    bead(flower, 'Receptacle', (0,0,.059), (.192,.171,.275))
    calyx(flower, 5, .115, -.023, .527, .216, 1.19, -.735)
    # The standard has a central notch, the wings are swept back,
    # and the keel bends in the opposite direction to cradle the filaments.
    for name, a, tilt, curl, length, width, roll, notch in [
            ('Standard',pi/2,1.33,-1.46,.942,1.17,.06,.103),
            ('Wing',.028,1.17,-1.35,1.048,.578,-.48,.018),
            ('Wing',pi-.028,1.17,-1.35,1.048,.578,.48,.018),
            ('Keel',-pi/2,.71,1.21,.873,.564,.04,0)]:
        def envelope(t):
            return .097 + .91*np.sin(t*pi*.567)**1.61
        def relief(t,u):
            vein = ridge(u,.145,.028)
            return width*envelope(t)*(.165*u*u+vein+.018*np.cos(3*pi*u)*t)
        def edge(t,u):
            return -length*(.113*u**4 + notch*np.exp(-19*u*u))*t**4, 0*u
        rotation = heading(a,tilt+.39*(1-opening))
        mesh = sheet(length, lambda t: width*envelope(t),
                     lambda t,u: .033*width*envelope(t), outline=edge, relief=relief,
                     bend=curl*opening, twist=roll, segments=(28,18))
        frame(flower,(.09*cos(a),.09*sin(a),.127),rotation)(name,*mesh)
    for k in range(-2,3):
        stamen(flower,(.017*k,0,.224),(.073*k,.015-.029*abs(k),.88-.027*abs(k)),.035)
    stamen(flower,(0,.05,.225),(0,.135,.939),.041,'Style')


def lateral(put, anchor, angle, stage, opening, bloom=1, spread=1):
    """Successively younger flowers have shorter pedicels and less open wings."""
    size = (.285 - .174*stage)*bloom
    reach = (.261 - .21*stage)*spread
    rise = size*(.31 + .352*stage)
    axis = heading(angle)
    arm = frame(put, anchor, axis)
    path = stem(arm, 'Pedicel', [(0, 0, 0), (.41*reach, 0, .32*rise),
                (.67*reach, 0, .91*rise), (reach, 0, rise)],
                [(0, .048*size), (1, .033*size)], steps=16, sides=10)
    leaf(put, anchor, angle+.46, .65+.22*stage, size*.87, .23, -.932, -.42)
    if stage < .7:
        direction = axis @ (1, .094*cos(44*stage), .124+.572*stage)
        aperture = (1 - stage**2) * (1 + .16*opening)
        winged(put, anchor + axis @ path[-1], direction, size, aperture)
    else:
        bud(arm, path[-1], (1, 0, 1.23+3.08*(stage-.7)), size)


def raceme(put, count, opening, *, rise=2.017, sway=-.084, bloom=1,
           spread=1, habit=(1, 1, 1)):
    number = 8 + 2*count
    height = rise + .12*(number-12)
    spine = stem(put, 'Rachis', [(0, 0, 0), (-.035, .075, .535),
                 (.243, .052, height-.559), (sway, -.016, height)],
                 [(0, .024), (.42, .015), (.68, .011), (1, .006)], steps=84, sides=16)
    foliage(put, spine, [
        (.025, .42, 1.06, .706, .273, -1.47, .58),
        (.06, 3.47, 1.14, .794, .246, -1.51, -.47),
        (.095, -.78, 1.1, .582, .293, -1.49, -.65),
        (.13, 2.16, 1.07, .661, .311, -.97, -.4),
        (.18, .24, 1.11, .564, .284, -1.36, -.71),
        (.226, 3.34, .911, .457, .259, -1.29, .47),
        (.274, -.933, .81, .352, .252, -.96, .76),
        (.32, 2.67, 1.15, .316, .21, -1.23, .38)], habit)
    for j in range(number):
        stage = j/(number-1)
        # The diminishing internodes alternate in azimuth on the rachis.
        at = .37 + .55*stage + .044*stage*(1-stage)
        sign = 1 if j % 2 else -1
        angle = -pi/2 + sign*(.8 + .21*sin(2.4*j) + .78*stage**3)
        lateral(put, spine[round(at*(len(spine)-1))], angle, stage, opening, bloom, spread)
    bud(put, spine[-1], spine[-1]-spine[-2], .126*bloom)


@operator('l4.flowers')
def emit(put, form, count, shape, scale):
    """Emit a complete plant with the root at the origin and growth along +Z."""
    validate(form, FORMS, count, shape, scale)
    build = dict(rosette=rosette, bells=bells, raceme=raceme)[form]
    build(frame(put, (0, 0, 0), np.eye(3), scale), count, shape-2)
