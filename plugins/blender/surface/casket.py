"""Star-inlaid enamel caskets on the local sections of families.instruments_v2."""
from math import atan2, pi

from . import charts as C, layers as L, recipes as R

X, Y, Z = (1, 0, 0), (0, 1, 0), (0, 0, 1)
# Linear pigments in shadow, main body and edge light.
ENAMEL = {
    'Azure': ((.009, .017, .082), (.013, .086, .267), (.06, .316, .58)),
    'Jade': ((.006, .041, .068), (.008, .206, .184), (.13, .51, .359)),
    'Claret': ((.075, .009, .044), (.279, .022, .042), (.604, .099, .065)),
    'Pearl': ((.185, .221, .35), (.724, .625, .445), (.985, .925, .752)),
}
GOLD = ((.23, .069, .033), (.78, .398, .095), (1, .823, .394))
SILVER = ((.064, .091, .21), (.342, .458, .637), (.852, .98, 1))
TIMBER = (
    ((.035, .009, .025), (.123, .033, .045), (.327, .113, .059)),
    ((.077, .015, .022), (.274, .061, .031), (.547, .19, .062)),
    ((.147, .039, .017), (.453, .159, .045), (.798, .385, .116)),
)
# Color from the base of the cabochon to its crest, and the grazing tint.
JEWEL = (
    (((.72, .45, 1), (.329, .049, .594), (.073, .017, .198)), (.95, .74, 1)),
    (((.063, .98, .76), (.003, .333, .414), (.006, .052, .238)), (.49, 1, .91)),
    (((1, .77, .184), (.723, .194, .014), (.236, .027, .013)), (1, .936, .664)),
)
COLD = ((.006, .018, .062), (.012, .077, .171), (.055, .267, .435))
IVORY = ((.123, .18, .36), (.537, .728, .868), (1, .965, .794))
RESPONSE = ((-.49, -.62, .75), [
    (0, (.38, .38, .71)), (.38, (.62, .69, .93)), (.58, (.9, .92, 1)),
    (.78, (1, .99, .87))], .62)

PARTS = {
    'Staves': r'(Lid|Hull) stave \d+',
    'Recess': r'Hold',
    'Endgrain': r'Lid',
    'Harness': r'(Arch strap|Strap) \(.+\)',
    'Brightwork': [r'(Straight|Strap) welt .+', r'Framing [135]', r'End hoop .+',
                   r'.+ bezel', r'Bail cuff .+', r'Lock \| top anchor',
                   r'Pear foot cuff .+|Step (foot|crown) .+|Vase (bead|crown) .+',
                   r'Hinge \(-?1, 0\)'],
    'Pearls': r'Rivet .+|Strap stud .+|.+ wire|Pintle .+',
    'Enamel': [r'Framing [024]', r'Fan -?1', r'Lock \| hasp',
               r'Hinge \(-?1, -?1\)', r'Pear foot \(.+\)|Vase foot .+|Step waist .+'],
    'Bail': r'Bail -?1',
    'Lock': r'Lock \| escutcheon',
    'Star': r'Lock \| rose',
    'Wings': r'Lock plume -?1 feather [0-3]',
    'Turquoise': r'.+ cabochon',
}


def _sections(rows, cols, *, closed):
    """Quads between ordered cross-sections, with either a return or two caps."""
    for i in range(rows if closed else rows-1):
        a, b = i*cols, ((i+1) % rows)*cols
        for j in range(cols):
            k = (j+1) % cols
            yield a+j, a+k, b+k, b+j
    if not closed:
        yield tuple(range(cols))
        yield tuple(range((rows-1)*cols, rows*cols))


def _extent(mesh, axis):
    values = C.project(mesh, axis)
    return min(values), max(values)


def _midpoint(mesh, axis):
    return sum(_extent(mesh, axis)) / 2


def _prepare(objects, parts):
    bank = {o.name: o.data for o in objects}
    missing = PARTS.keys() - set(parts.values())
    if missing:
        raise ValueError(f'Missing casket roles {sorted(missing)}')
    plate = bank['Lock | escutcheon']
    count, rest = divmod(len(plate.vertices), 11)
    if rest or count < 3:
        raise ValueError('Expected eleven closed escutcheon sections')
    C._topology(plate, _sections(11, count, closed=True))
    C.write(plate, {'Section': [i for i in range(11) for _ in range(count)]})
    throat = C.project(plate, Z)[-count:]
    pivot = (min(throat)+max(throat))/2
    opening = max(C.project(plate, X)[-count:]), (max(throat)-min(throat))/2
    if min(opening) <= 0:
        raise ValueError('Expected an open keyway centered on the X origin')

    # All four harnesses share the same stations in this family.
    arch = bank.get('Arch strap (-1, 0)')
    if arch is None:
        raise ValueError('Missing outer arch strap')
    base, top = _extent(arch, Z)
    radius = _extent(arch, Y)[1]
    rise = top-base
    if min(radius, rise) <= 0:
        raise ValueError('Expected a raised elliptical arch')
    rails = sorted(_midpoint(m, Z) for k, m in bank.items() if k.startswith('Rivet (-1, 0, -1,'))
    # Center angles at pi/2 as in arc(). A rounded stud center can lie
    # below the spring line at either end, across the usual atan2 seam.
    studs = sorted(pi/2 + atan2(-_midpoint(m, Y)/radius, (_midpoint(m, Z)-base)/rise)
                   for k, m in bank.items() if k.startswith('Strap stud (-1, 0,'))
    staves = sum(k.startswith('Lid stave ') for k in bank)
    if len(rails) != 3 or len(studs) != staves-2 or staves < 4:
        raise ValueError('Mismatched straight or arched rivet stations')

    def arc(mesh):
        return C.angle(mesh, (0, radius, 0), (0, 0, rise), origin=(0, 0, base), center=pi/2)

    for name, mesh in bank.items():
        role = parts[name]
        if role == 'Harness':
            field, knots = (arc(mesh), studs) if name.startswith('Arch') else (C.project(mesh, Z), rails)
            C.write(mesh, {'Across': C.unit(C.project(mesh, X)),
                           'Pitch': C.segments(field, knots), 'Intervals': len(knots)-1})
        elif role == 'Staves':
            field = C.project(mesh, Z) if name.startswith('Hull') else arc(mesh)
            C.write(mesh, {'Course': C.unit(field)})
        elif role == 'Wings':
            if len(mesh.vertices) != 33*7:
                raise ValueError('Expected 33 seven-point quill sections')
            C._topology(mesh, _sections(33, 7, closed=False))
            C.write(mesh, {'Quill': [i/32 for i in range(33) for _ in range(7)],
                           'Barb': [0, .36, .82, 1, .82, .36, 0]*33,
                           'Tier': int(name.split()[-1])/3})
    return pivot, opening


def _stops(colors):
    return list(zip((.21, .5, .79), colors))


def _metal(g, tones, gloss, burnish=False):
    roughness = (((.49, .36), (.34, .19), (.19, .09)) if burnish else
                 ((.58, .41), (.43, .24), (.25, .12)))[gloss]
    p = g.coord('Object')
    grain = L.directional(g, p, X, scale=105, stretch=4)
    normal = g.vector('DOT_PRODUCT', g.geometry(), (.17, -.22, .95))
    field = g.math('MULTIPLY_ADD', normal, .32, .536)
    col = R.pigment(g, field, _stops(tones), wash=[(grain, .12)])
    return R.finish(g, col, roughness=roughness,
                    relief=(grain, .09, .00065), metallic=.6 if burnish else .48,
                    coat=(.19, (.37, .18, .08)[gloss]), glow=.24 if burnish else .155)


def _enamel(g, tones):
    p = g.coord('Object')
    cloud = L.multiscale(g, p, [(3.4, 3), (16, 1)])
    rim = g.fresnel(1.47)
    body = R.pigment(g, cloud, _stops(tones), wash=[(g.split(g.coord())[2], .3)],
                     overlays=[(rim, tones[2])])
    return R.finish(g, body, roughness=(.44, .28), metallic=.19, coat=(.34, .18),
                    relief=(cloud, .16, .001), glow=.083, response=RESPONSE)


def _starwork(g, star):
    # The flared diamond is confined to the central strip between two studs.
    width, length, exponent = ((3.78, 1.55, .57), (2.76, 1.59, .66), (2.28, 1.97, .96))[star]
    u = g.math('ABSOLUTE', g.math('MULTIPLY_ADD', g.attribute('Across'), 2, -1))
    pitch = g.attribute('Pitch')
    v = g.math('ABSOLUTE', g.math('MULTIPLY_ADD', g.math('FRACT', pitch), 2, -1))
    inward = g.math('MINIMUM', pitch, g.math('SUBTRACT', g.attribute('Intervals'), pitch))
    safe = g.map_range(inward, .12, .18)
    d = g.math('ADD', g.math('POWER', g.math('MULTIPLY', u, width), exponent),
                       g.math('POWER', g.math('MULTIPLY', v, length), exponent))
    outside = L.edge(g, d, inner=.98, outer=1.07)
    hollow = g.map_range(d, .69, .77)
    core = L.edge(g, d, inner=.43, outer=.52)
    return g.math('MULTIPLY', safe, g.math('MAXIMUM', core, g.math('MULTIPLY', outside, hollow)))


def _timber(g, pivot, opening, tones, frequency):
    p = g.coord('Object')
    across = g.attribute('Course')
    seam = g.math('MINIMUM', across, g.math('SUBTRACT', 1, across))
    edge = L.edge(g, seam, inner=.008, outer=.083)
    vein = L.directional(g, p, X, scale=34*frequency, stretch=12, detail=2, distortion=.47)
    pore = L.directional(g, p, X, scale=135*frequency, stretch=19, detail=1)
    broad = L.directional(g, p, X, scale=7*frequency, stretch=3, distortion=.26)
    # Shadow inside the keyway belongs to the front panel behind its opening.
    x, y, z = g.split(p)
    aperture = g.math('MAXIMUM', g.math('DIVIDE', g.math('ABSOLUTE', x), opening[0]),
                      g.math('DIVIDE', g.math('ABSOLUTE', g.math('SUBTRACT', z, pivot)), opening[1]))
    dark = g.math('MULTIPLY', L.edge(g, aperture, inner=1, outer=1.22), g.map_range(y, -.78, -.89))
    ribbon = g.ramp(vein, [(.24, .4), (.41, .53), (.437, .38), (.468, .448), (.60, .57), (.78, .61)])
    body = R.pigment(g, ribbon, _stops(tones), wash=[(broad, .38), (pore, .18)],
                     overlays=[(g.math('MULTIPLY', edge, .54), (.066, .012, .022)),
                               (dark, (.004, .005, .019))])
    return R.finish(g, body, roughness=(.57, .36), relief=(ribbon, .27, .0023),
                    response=RESPONSE, coat=(.18, .27), glow=.056)


def _glaze(tones, level):
    # Interpolate toward shadow or edge in the same enamel palette.
    target = tones[level]
    amount = (.56, 0, .43)[level]
    return [tuple(x + (y-x)*amount for x, y in zip(tone, target)) for tone in tones]


def build(objects, palette, recipe):
    """Use the validated family vector to bind one shared shader per role."""
    glaze = _glaze(ENAMEL[palette], recipe['glaze'])
    foil = SILVER if palette == 'Pearl' else GOLD
    wood = TIMBER[recipe['wood']]
    frequency = (.49, 1, 1.92)[recipe['grain']]
    gloss = recipe['metal']
    parts = R.roles(objects, PARTS, strip_suffix=False)
    pivot, opening = _prepare(objects, parts)

    def shader(g, role):
        if role == 'Staves':
            return _timber(g, pivot, opening, wood, frequency)
        if role == 'Recess':
            return R.finish(g, (.033, .007, .019), roughness=.56)
        if role == 'Endgrain':
            rings = L.directional(g, g.coord('Object'), Y, scale=27*frequency,
                                  stretch=9, distortion=.59)
            heart = R.pigment(g, rings, _stops(wood), wash=[(g.split(g.coord())[2], .23)])
            return R.finish(g, heart, roughness=(.54, .34), relief=(rings, .2, .0018),
                            response=RESPONSE, coat=(.14, .28), glow=.14)
        if role == 'Enamel':
            return _enamel(g, glaze)
        if role == 'Harness':
            return L.coating(g, _enamel(g, glaze),
                             [(_starwork(g, recipe['star']), _metal(g, foil, gloss, True))])
        if role == 'Lock':
            row = g.attribute('Section')
            # Keep the gilt lips on their own sections and the inner wall in shadow.
            plate = g.ramp(g.math('DIVIDE', row, 10), [
                (.195, 0), (.201, 1), (.299, 1), (.305, 0),
                (.596, 0), (.601, 1), (.896, 1), (.901, 0)])
            return L.coating(g, _enamel(g, COLD), [
                (plate, _metal(g, foil, gloss)),
                (g.map_range(row, 8.98, 9.01), R.finish(g, (.007, .011, .042), roughness=.56))])
        if role == 'Bail':
            copper = ((.082, .023, .019), (.39, .146, .053), (.73, .372, .122))
            return _metal(g, SILVER if palette == 'Pearl' else copper, gloss)
        if role in ('Star', 'Brightwork', 'Pearls'):
            pearls = ((.26, .129, .057), (.934, .657, .242), (1, .923, .612))
            return _metal(g, pearls if role == 'Pearls' else foil, gloss, role != 'Brightwork')
        if role == 'Wings':
            t = g.attribute('Quill')
            s = g.attribute('Barb')
            field = g.math('MULTIPLY_ADD', t, .55, .37)
            opal = R.pigment(g, field, _stops(IVORY), wash=[(s, .23), (g.attribute('Tier'), -.26)])
            goldline = g.map_range(s, .72, .83)
            base = R.finish(g, opal, roughness=.31, metallic=.19, glow=.19,
                            response=RESPONSE, coat=(.19, .16))
            return L.coating(g, base, [(goldline, _metal(g, GOLD, gloss))])
        if role == 'Turquoise':
            depth = g.split(g.coord())[2]
            rim = g.fresnel(1.64)
            tones, edge = JEWEL[recipe['jewel']]
            tint = R.pigment(g, depth, _stops(tones), overlays=[(rim, edge)])
            return R.finish(g, tint, roughness=.158, metallic=.23, coat=(.61, .1), glow=.52)
        raise ValueError(role)

    return R.bind(parts, shader, prefix='Meridian '+palette+' · ')
