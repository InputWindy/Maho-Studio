"""Surface family for the paired sheets and twisted bud in families.flowers.rosette."""
from . import charts as C, layers as L, recipes as R


IVORY = (1, .94, .77)
# Throat, shadow, body, open light, lip. Scene-linear pigments.
SILK = {
    'iris': ((.24, .049, .32), (.082, .043, .34), (.139, .105, .62),
             (.28, .38, .9), (.66, .69, 1)),
    'frost': ((.18, .094, .39), (.056, .18, .55), (.081, .51, .89),
              (.38, .82, 1), (.84, .97, 1)),
    'peach': ((.38, .044, .19), (.77, .062, .16), (.98, .24, .24),
              (1, .54, .38), (1, .83, .65)),
    'pearl': ((.51, .26, .33), (.39, .4, .67), (.72, .77, .94),
              (.92, .92, .98), (1, .96, .83)),
}
# Check all organs before grouping those with shared pigments.
ORGANS = {
    'Whorl 1': 'Outer', 'Whorl 2': 'Middle', 'Whorl 3': 'Heart',
    'Lamina': 'Blade', 'Sepal': 'Calyx', 'Spiral bud': 'Spiral',
    'Flowering stem': 'Stalk', 'Bud spur': 'Stalk', 'Petiole': 'Leaf joint',
    'Receptacle': 'Cup', 'Ovary': 'Cup', 'Filament': 'Thread', 'Anther': 'Pollen',
    'Pistil': 'Pistil', 'Stigma': 'Crown',
}
OPEN = {'Outer': -.048, 'Middle': .002, 'Heart': .047}
SHEET = {'Blade': (44, 19), 'Calyx': (20, 11)}
SKY = ((-.42, -.32, .85), [(0, (.60, .66, 1)), (.39, (.78, .82, 1)),
                           (.61, (1, .96, .90)), (.84, (1, 1, .96))], .58)


def prepare(mesh, role):
    if role in OPEN or role in SHEET:
        rows, cols = SHEET.get(role, (33, 25))
        t, u, back = C.sheet(mesh, rows, cols, tip=role in SHEET)
        C.write(mesh, {'Length': t, 'Span': u, 'Reverse': back})
    elif role == 'Spiral':
        t, x, y = C.rings(mesh, 11, 80)
        C.write(mesh, {'Length': t, 'MeridianX': x, 'MeridianY': y})


# Move shadow and midtone stops together, anchoring both open light and lip.
THROAT = ((.125, .56), (.25, .69), (.395, .785))
# Half-height boundary and feather in normalized sheet space.
RIM = ((.99, .018), (.975, .036), (.936, .052))
# Fibre scale, fan frequency, pigment opacity and fibre wash.
STRANDS = ((13, 2.5, .19, .11), (24, 5, .29, .17), (38, 9, .41, .25))


def petal(g, role, ink, recipe):
    shadow, body = THROAT[recipe['throat']]
    threshold, softness = RIM[recipe['rim']]
    scale, frequency, opacity, wash = STRANDS[recipe['silk']]
    t, u, reverse = map(g.attribute, ('Length', 'Span', 'Reverse'))
    m = g.math
    width = m('ABSOLUTE', u)
    silk = g.xyz(u, t, 0)
    fiber = L.directional(g, silk, (0, 1, 0), scale=scale, stretch=11, distortion=.23)
    stain = L.multiscale(g, g.coord('Object'), [(10, 2), (34, 1)])
    exposure = m('MULTIPLY_ADD', reverse, -.048, OPEN[role])
    field = m('ADD', m('MULTIPLY_ADD', width, .055, exposure), t)
    # The fine veins fade into the shoulders before the milk-white edge.
    fan = m('MULTIPLY', u, m('MULTIPLY_ADD', t, .29, .84))
    lines = L.hatch(g, g.xyz(fan, t, 0), (1, 0, 0), fiber,
                    frequency=frequency, width=.098, dryness=.095, softness=.067)
    fade = L.edge(g, field, inner=.34, outer=.91)
    vein = m('MULTIPLY', lines, m('MULTIPLY', fade, opacity))
    lip = L.broken_mask(g, m('MAXIMUM', t, width), fiber, amount=.042,
                        threshold=threshold, softness=softness, gate=g.map_range(t, .17, .83, .13, .92))
    color = R.pigment(g, field, list(zip((0, shadow, body, .917, 1), ink)),
                      wash=[(fiber, wash), (stain, .21)],
                      overlays=[(vein, ink[0]), (lip, IVORY)])
    return R.finish(g, color, roughness=(.68, .5), specular=.22,
                    relief=(fiber, .18, .00032), response=SKY, thin=.16, glow=.115)


# Vary hue across the entire green ramp without changing reverse illumination.
LEAF = (
    ((.016, .123, .152), (.021, .221, .217), (.039, .369, .218),
     (.115, .58, .205), (.45, .813, .24)),
    ((.022, .132, .123), (.03, .223, .161), (.086, .365, .118),
     (.245, .57, .098), (.61, .79, .18)),
    ((.051, .13, .09), (.085, .213, .086), (.179, .343, .067),
     (.392, .53, .06), (.736, .752, .14)),
)
# Midrib radius, branch tint, spine tint and bump strength.
VEIN = ((.011, .4, .35, .13), (.022, .74, .65, .25), (.04, .96, .87, .35))


def green(g, role, recipe):
    width, branch_tint, spine_tint, strength = VEIN[recipe['vein']]
    leaves = LEAF[recipe['leaf']]
    t, u, reverse = map(g.attribute, ('Length', 'Span', 'Reverse'))
    m = g.math
    v, rib, side, span = L.growth(g, t, u, spacing=.2, slope=.25, width=width)
    fleck = L.directional(g, v, (0, 1, 0), scale=17, stretch=6, distortion=.35)
    light = L.multiscale(g, g.coord('Object'), [(4, 2), (17, 1)])
    cool = m('MULTIPLY_ADD', reverse, -.073, .17 if role == 'Calyx' else .055)
    body = m('MULTIPLY_ADD', span, -.18, m('ADD', t, cool))
    # Let side veins break up where the surface starts to curl.
    tips = L.edge(g, span, inner=.24, outer=.94)
    branches = m('MULTIPLY', side, m('MULTIPLY', fleck, tips))
    spine = m('MULTIPLY', rib, g.map_range(t, .42, .97, spine_tint, .04))
    trim = L.broken_mask(g, span, light, amount=.038, threshold=.961, softness=.064,
                         gate=g.map_range(t, .19, .93, .05, .74))
    color = R.pigment(g, body, list(zip((0, .28, .57, .78, 1), leaves)),
                      wash=[(light, .46), (fleck, .19)],
                      overlays=[(m('MULTIPLY', branches, branch_tint), (.52, .76, .22)),
                                (spine, (.65, .83, .27)), (trim, (.81, .9, .31))])
    relief = m('MAXIMUM', branches, m('MULTIPLY', rib, .86))
    return R.finish(g, color, specular=.32, roughness=(.53, .43), response=SKY,
                    relief=(relief, strength, .00091 if role == 'Blade' else .00037),
                    thin=.12, glow=m('MULTIPLY_ADD', reverse, .119, .083))


def bud(g, ink):
    t, x, y = map(g.attribute, ('Length', 'MeridianX', 'MeridianY'))
    m = g.math
    arc = m('ARCTAN2', y, x)
    ribs = m('COSINE', m('MULTIPLY', arc, 5))
    gate = g.map_range(m('MINIMUM', t, m('SUBTRACT', 1, t)), 0, .14)
    seam = m('MULTIPLY', g.map_range(ribs, .32, 1), gate)
    fiber = L.directional(g, g.xyz(x, y, t), (0, 0, 1), scale=13, stretch=4)
    light = m('MULTIPLY_ADD', seam, -.12, t)
    line = m('MULTIPLY', seam, g.map_range(t, .42, .94, 0, .58))
    color = R.pigment(g, light, [(0, (.038, .21, .11)), (.154, (.39, .58, .15)),
                                 (.245, ink[4]), (.34, ink[3]),
                                 (.54, ink[2]), (.79, ink[3]), (1, ink[4])],
                      wash=[(fiber, .14)], overlays=[(line, IVORY)])
    return R.finish(g, color, roughness=(.66, .5), specular=.23, response=SKY,
                    relief=(fiber, .13, .00034), glow=.07, thin=.095)


GRADIENTS = {
    'Stalk': ((.019, .102, .088), (.083, .28, .086), (.42, .59, .12)),
    'Leaf joint': ((.039, .163, .093), (.046, .18, .121), (.022, .132, .123)),
    'Cup': ((.017, .14, .116), (.14, .39, .078), (.63, .72, .18)),
    'Pistil': ((.42, .16, .031), (.88, .45, .046), (.99, .76, .18)),
    'Thread': ((.79, .27, .038), (.99, .66, .19), IVORY),
    'Pollen': ((.57, .067, .02), (.98, .35, .014), (1, .74, .085)),
    'Crown': ((.89, .22, .026), (.98, .63, .04), (1, .94, .45)),
}


# Shift the grain coverage window; keep full pollen warm at high density.
POLLEN = ((.67, .81, IVORY), (.57, .71, IVORY), (.465, .605, (1, .85, .39)))


def accent(g, role, recipe):
    v = g.coord()
    height = g.split(v)[2]
    grains = role in ('Pollen', 'Crown')
    texture = (g.noise(v, scale=9, detail=2) if grains else
               L.directional(g, v, (0, 0, 1), scale=9, stretch=5))
    dust = []
    if grains:
        start, full, tint = POLLEN[recipe['pollen']]
        dust.append((g.map_range(texture, start, full, 0, .75), tint))
    color = R.pigment(g, height, list(zip((0, .52, 1), GRADIENTS[role])),
                      wash=[(texture, .42)], overlays=dust)
    return R.finish(g, color, roughness=(.64, .43), specular=.34, response=SKY,
                    relief=(texture, .31, .00028), glow=.26 if grains else .084)


def build(objects, palette, recipe):
    """Build on validated, independent meshes via surface.family.shade."""
    ink = SILK[palette]
    names = R.roles(objects, {name: name for name in ORGANS})
    missing = ORGANS.keys() - set(names.values())
    if missing:
        raise ValueError(f'Missing rosette organs: {sorted(missing)}')
    parts = {name: ORGANS[organ] for name, organ in names.items()}
    for obj in objects:
        prepare(obj.data, parts[obj.name])

    def paint(g, role):
        if role in OPEN:
            return petal(g, role, ink, recipe)
        if role in SHEET:
            return green(g, role, recipe)
        if role == 'Spiral':
            return bud(g, ink)
        return accent(g, role, recipe)

    return R.bind(parts, paint, prefix='Rosette ' + palette + ' · ')
