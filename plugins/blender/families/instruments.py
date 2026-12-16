"""Parametric dial, coffer and optics assemblies in a local Z-up frame."""
from math import cos, pi, radians, sin

import numpy as np

from components.curves import curve_member
from components.solids import section_body
from components.layout import place_parts
from components.common import bead_profile, ring_profile, ellipse_profile
from structure.paths import sweep
from structure.sheets import radial
from sculpt.forms import revolve, loft
from sculpt.trace import operator

from .contract import validate

FORMS = ('armillary', 'casket', 'telescope')
__all__ = ('emit', 'FORMS')

I = np.eye(3)
X, Y, Z = I
O = np.zeros(3)


def rx(a):
    return np.array([X, [0, cos(a), -sin(a)], [0, sin(a), cos(a)]])


def rz(a):
    return np.array([[cos(a), -sin(a), 0], [sin(a), cos(a), 0], Z])


def frame(axis, normal):
    z = axis / np.linalg.norm(axis)
    y = np.cross(z, normal)
    y /= np.linalg.norm(y)
    return np.column_stack((np.cross(y, z), y, z))


FACE = rx(pi/2)
SIDE = frame(X, Y)


@operator('l4.instruments')
def emit(put, form, count, shape, scale):
    """Select graduation or stave density and change the polar axis, vault or aim."""
    validate(form, FORMS, count, shape, scale)

    def add(name, mesh, pos=O, rot=I, smooth=True):
        vertices, faces = mesh
        points = (np.asarray(vertices) @ rot.T + pos) * scale
        put(name, points, faces, smooth=smooth)

    if form == 'armillary':
        sectors = 12 * (count + 1)
        center = Z * 2.18
        _pedestal(add, center)
        _meridian(add, center, sectors)
        _orrery(add, center, sectors, radians((48, 64.8, 76)[shape-1]))
    elif form == 'casket':
        rise = (.8, 1., 1.2)[shape-1]
        staves = 7 + 2 * count
        _coffer(add)
        _vault(add, rise, staves)
        _keeper(add, rise)
    else:
        pivot = Z * 2.73
        pitch = (radians(8), .353, radians(32))[shape-1]
        ticks = 24 * (count + 1)
        _tripod(add, ticks)
        _fork(add, pivot, ticks * 2 // 3)
        _optics(add, pivot, pitch)


def turn(profile, n=80):
    return revolve(profile, segments=n)


def pearl(r, h, n=32):
    return turn(bead_profile(r, h), n)


def piping(r, w, h, n=128):
    return revolve(ring_profile(r, w, h), closed=True, segments=n)


def band(r, w, h, b, n=160):
    return revolve([(r-w,-h+b),(r-w+b,-h),(r+w-b,-h),(r+w,-h+b),
                    (r+w,h-b),(r+w-b,h),(r-w+b,h),(r-w,h-b)],
                   closed=True, segments=n)


def plate(poly, h, cut=0):
    return section_body(poly, [dict(z=-h), dict(z=h)], cut=cut)


def brick(a, b, c, cut=0):
    return plate([(-a,-b),(a,-b),(a,b),(-a,b)], c, cut)


def dial(mesh, count, radius, height=0, phase=0):
    p, r = radial([dict(count=count, radius=radius, height=height, phase=phase)])
    return place_parts(p, r, mesh, ids=[str(i) for i in range(count)])


def compass(r, h, waist=.26):
    a = np.arange(16)*pi/8
    d = np.array([1,waist,.57,waist]*4)*r
    return plate(np.column_stack((d*np.cos(a), d*np.sin(a))), h)


def stud(add, name, p, r, s):
    add(name+' bezel', turn([(0,-.23*s),(.80*s,-.23*s),(s,0),
        (s,.25*s),(.89*s,.35*s),(0,.35*s)], 48), p, r)
    add(name+' wire', piping(.78*s,.095*s,.11*s,48), p+r[:,2]*.36*s, r)
    add(name+' cabochon', pearl(.58*s,.43*s), p+r[:,2]*.35*s, r)


def wing(add, name, p, rot, size):
    for j in range(4):
        length = 1-.135*j
        base = -.062*j
        path = np.array([[0,base,0],[.27,base-.14,0],
             [length*.85, .12-j*.148,0],[length,.53-j*.235,0]])*size
        radii = [(0,.041*size),(.38,.082*size),(.7,.063*size),(1,.004*size)]
        profile = [(-1,-.24),(-.26,-.69),(.67,-.51),(1,0),
                   (.67,.51),(-.26,.69),(-1,.24)]
        add(name+' feather '+str(j), curve_member(path, radius=radii,
            normal=Y, steps=32, profile=profile), p, rot, False)


def _pedestal(add, c, *, radius=1., plume=0.):
    section = [(0,0),(.75,0),(.81,.035),(.82,.087),(.79,.11),
        (.72,.125),(.71,.17),(.74,.188),(.74,.228),(.71,.248),(.60,.26),
        (.52,.276),(.43,.322),(.36,.395),(.33,.45),(.32,.51),(.35,.53),
        (.35,.56),(.31,.59),(.21,.60),(.19,.64),(.19,.72),(0,.72)]
    add('Foot | turned bell', turn([(r*radius, z) for r, z in section],128))
    for j,(r,z,b) in enumerate([(.78,.107,.017),(.711,.145,.014),(.69,.246,.012),
                                  (.34,.455,.027),(.327,.508,.016)]):
        add('Foot | molding '+str(j), piping(r*radius,b,b),Z*z)
    add('Foot | knurl', dial(pearl(.028,.029,12),60,.716*radius,.149))
    lift = c[2] - 2.18
    for s in (1,-1):
        a = I if s == 1 else rz(pi)
        label = 'East' if s == 1 else 'West'
        for d in (-1,1):
            path = [(.28*radius,d*.24*radius,.336),(.70*radius,d*.37,.45+lift*.17),
                    (1.13,d*.13,.47+lift*.60),(1.175,d*.049,1.27+lift)]
            add(label+' bow '+str(d), curve_member(path, radius=[
                (0,.115),(.28,.074),(.62,.044),(1,.084)],steps=40,
                normal=Y, profile=ellipse_profile(1,.85,16)), O, a)
        add(label+' heel', curve_member([(.42*radius,0,.31),(.83*radius,0,.37+lift*.18),
            (.89,0,1.03+lift*.68),(1.22,0,1.26+lift)],radius=[(0,.106),(.58,.046),(1,.073)]), O, a)
        node = c + X*s*1.178 - Z*.92
        add(label+' lower bearing', pearl(.138,.158), node, FACE)
        wing(add, label, c + X*s*1.55, a @ FACE @ rz(plume), .77)
        add(label+' wing mount', pearl(.19,.28), c+X*s*1.53, FACE)
        for d in (-1,1):
            rot = FACE if d == -1 else rx(-pi/2)
            stud(add, label+' lower '+str(d), node+Y*d*.107, rot, .094)
            stud(add, label+' hinge '+str(d), c+X*s*1.53+Y*d*.20, rot, .142)


def _meridian(add, c, sectors):
    # Each sector starts with a long tick. Both faces share its angular pitch.
    lengths = (.045, .021, .030, .030, .021)
    pitch = 2*pi / (sectors * len(lengths))
    add('Meridian | dial', band(1.49,.068,.072,.009), c, FACE, False)
    add('Meridian | tracery', band(1.29,.028,.047,.007), c, FACE, False)
    add('Meridian | bridges', dial(brick(.081,.019,.038,.007),sectors,1.37),c,FACE,False)
    for d in (-1,1):
        for j,r in enumerate((1.435,1.544)):
            add('Lip '+str((d,j)), piping(r,.011,.014), c+Y*d*.069, FACE)
        for k, length in enumerate(lengths):
            mark = dial(brick(length, .009, .009), sectors, 1.534-length, d*.076, k*pitch)
            add('Degree '+str((d,k)), mark, c, FACE, False)
        stud(add,'Crown '+str(d),c+Z*1.482+Y*d*.12, FACE if d<0 else rx(-pi/2),.108)

    add('North rose', compass(.29,.113), c+Z*1.482, FACE,False)


def _orrery(add, c, sectors, tilt, *, planes=(.98, -.80), sun=1.):
    # The spindle and the two colures share the tilted polar axis.
    polar = FACE @ rz(tilt)
    mer = polar @ rx(planes[0])
    orbit = polar @ rx(planes[1])
    add('Pole', turn([(0,-1.64),(.036,-1.64),(.036,1.64),(0,1.64)],24), c, polar@SIDE)
    for d in (-1,1):
        tip = polar@rz(0 if d==1 else pi)@SIDE
        add('Polar spindle '+str(d), turn([(0,1.13),(.055,1.13),(.08,1.17),
            (.08,1.23),(.064,1.25),(.064,1.55),(.102,1.568),(.109,1.618),
            (.075,1.652),(.055,1.696),(.02,1.758),(0,1.78)],40),c,tip)
        add('Polar bead '+str(d), piping(.103,.013,.014,48),c+tip[:,2]*1.59,tip)
    for j,(r,rot) in enumerate([(1.15,mer),(.935,orbit)]):
        add('Colure '+str(j), band(r,.032,.052,.009), c, rot,False)
        for d in (-1,1):
            add('Colure rim '+str((j,d)),piping(r,.028,.014),c+rot[:,2]*d*.05,rot)
        add('Colure bosses '+str(j),dial(pearl(.047,.073,16),12,r),c,rot)
    equator = polar @ SIDE
    add('Equator',band(.756,.026,.058,.008),c,equator,False)
    add('Equator marks',dial(brick(.012,.009,.041),2*sectors,.786),c,equator,False)
    track = .54
    add('Lunar track shaft',sweep([-.94*Y,.94*Y],.021),c,orbit)
    add('Lunar track',piping(track,.022,.022),c,orbit)
    for j, (angle, size) in enumerate(((.58, .114), (2.78, .086), (4.57, .059))):
        add('Moon '+str(j), pearl(size, size), c + orbit @ rz(angle) @ X * track)
    add('Sun | compass',compass(.465 * sun**.5,.033,.39),c,FACE@rz(.17),False)
    add('Sun | sphere',pearl(.239*sun,.239*sun,64),c)
    add('Sun | girdle',piping(.23*sun,.026,.026),c,equator)


def escutcheon(shield):
    # Trace corresponding rays around the convex plate and the keyway.
    # The two neck corners precede the wider toe in polar angle.
    rim = np.asarray(shield)
    half = .534
    a = np.linspace(-pi/2+half,3*pi/2-half,49)
    hole = np.vstack((.087*np.column_stack((np.cos(a),np.sin(a))),
                      [-.067,-.191],[.067,-.191]))
    hole[len(a)//2] = [0,.087]  # Share the exact centre ray of the shield tip.
    def angles(outline):
        return np.arctan2(outline[:,1],outline[:,0])
    phi = np.unique(np.concatenate([angles(rim),angles(hole)]))
    rays = np.column_stack((np.cos(phi), np.sin(phi)))

    def sample(poly):
        edges = np.roll(poly,-1,axis=0)-poly
        normals = np.column_stack((edges[:,1],-edges[:,0]))
        offsets = np.sum(poly*normals,axis=1)
        theta = angles(poly)
        order = np.argsort(theta)
        side = order[np.searchsorted(theta[order],phi,side='right')-1]
        return rays*(offsets[side]/np.sum(rays*normals[side],axis=1))[:,None]

    outer, inner = sample(rim), sample(hole)
    levels = [(-.061,outer),(.047,outer),(.061,outer*.96),
              (.061,outer*.875),(.087,outer*.875),(.098,outer*.84),
              (.098,inner*1.28),(.112,inner*1.24),(.112,inner*1.09),
              (.101,inner),(-.061,inner)]
    n = len(phi)
    v = np.vstack([np.column_stack((xy,np.full(n,z))) for z,xy in levels])
    f = []
    for i in range(len(levels)):
        b = n*i
        c = n*((i+1)%len(levels))
        for j in range(n):
            k = (j+1)%n
            f.append((b+j,b+k,c+k,c+j))
    return v,f


INNER_STRAP = .974
SPRING = 1.40
COURSE = .232


def _pear_foot(add, suffix, foot):
    add('Pear foot '+suffix, turn([(0,0),(.124,0),(.153,.027),
        (.171,.086),(.165,.115),(.14,.171),(0,.171)],32), foot)
    add('Pear foot cuff '+suffix,piping(.151,.025,.021,40),foot+Z*.142)


def _coffer(add, *, dx=0., rows=4, strap=INNER_STRAP, footwork=_pear_foot):
    dz = COURSE * (rows-4)
    add('Hold',brick(1.59+dx,.887,.583+dz/2,.06),Z*(.786+dz/2),I,False)
    for j,(a,b,c,h) in enumerate([(1.69,.99,.065,.215),(1.652,.96,.024,.30),
                 (1.645,.954,.032,1.275),(1.68,.98,.031,1.328),
                 (1.639,.949,.035,1.405),(1.67,.982,.018,1.456)]):
        add('Framing '+str(j),brick(a+dx,b,c,.065),Z*(h if j < 2 else h+dz),I,False)
    for k in range(rows):
        add('Hull stave '+str(k),brick(1.609+dx,.931,.112,.03),Z*(.437+k*COURSE),I,False)
    grip = X*dx + Z*(dz/2)
    for s in (-1,1):
        rot = rz(pi) if s==-1 else I
        for d in (-1,1):
            footwork(add, str((s,d)), np.array([(1.431+dx)*s,d*.75,0]))
        for j in (-1,1):
            stud(add,'Handle socket '+str((s,j)),rot@(X*1.626+Y*.395*j+Z*1.02+grip),rot@SIDE,.129)
        bail = [(1.704,.395,1.02),(1.945,.395,1.02),(1.91,.427,.595),(1.91,0,.595),
                (1.91,-.427,.595),(1.945,-.395,1.02),(1.704,-.395,1.02)]
        add('Bail '+str(s),curve_member(bail,radius=[(0,.052),(.30,.043),(.5,.075),
            (.7,.043),(1,.052)], steps=56,segments=16),rot@grip,rot)
        for y in (-.177,.177):
            add('Bail cuff '+str((s,y)),piping(.067,.013,.022,32),rot@(X*1.91+Y*y+Z*.628+grip),FACE)

        x = s*strap
        add('Pintle '+str(s),sweep([X*(x-.236),X*(x+.236)],.044),Y*.987+Z*(1.36+dz))
        for j in range(-1,2):
            add('Hinge '+str((s,j)),turn([(0,-.063),(.063,-.063),(.074,-.051),
              (.074,.051),(.063,.063),(0,.063)],32),X*(x+j*.137)+Y*.995+Z*(1.36+dz),SIDE)


def _vault(add, rise, staves, *, dx=0., rows=4, strap=INNER_STRAP):
    dz = COURSE * (rows-4)
    spring = SPRING + dz
    # All arch sections share the same ellipse center and spring line.
    def arch(a, b, outer, inner=0, start=0, end=pi, n=72, bevel=0):
        t = np.linspace(start, end, n+1)
        u = np.column_stack((np.cos(t), rise*np.sin(t)))
        def section(x, d):
            points = u*(outer-d)
            if inner:
                points = np.vstack((points, u[::-1]*(inner+d)))
            return np.column_stack((np.full(len(points), x), points + [0,spring]))
        rings = [section(a,bevel), section(b,bevel)]
        if bevel:
            rings[1:1] = [section(a+bevel,0), section(b-bevel,0)]
        return loft(rings)

    add('Lid',arch(-1.59-dx,1.59+dx,.89),O,I,False)
    for k in range(staves):
        a,b = k*pi/staves,(k+1)*pi/staves
        add('Lid stave '+str(k), arch(-1.606-dx,1.606+dx,.935,.875,a+.005,b-.005,10),O,I,False)
    for s in (-1, 1):
        rot = rz(pi) if s == -1 else I
        add('End hoop '+str(s),arch(1.60+dx,1.684+dx,.978,.837,bevel=.016),O,rot,False)
        hub = rot @ (X * (1.62+dx) + Z * (spring + .423 * rise))
        add('Fan '+str(s), compass(.43 * rise,.04), hub, rot @ SIDE, False)
        stud(add, 'Fan stud '+str(s), hub + rot @ X * .051, rot @ SIDE, .15)

        for k, (x,w) in enumerate([(1.52+dx,.13),(strap,.079)]):
            center = s*x
            add('Arch strap '+str((s,k)),arch(center-w,center+w,1,.906,bevel=.015),O,I,False)
            add('Strap '+str((s,k)),brick(w,.987,.55+dz/2,.015),X*center+Z*(.813+dz/2),I,False)
            for j in (-1,1):
                line = center+j*(w-.028)
                add('Strap welt '+str((s,k,j)),arch(line-.012,line+.012,1.014,.989),O,I,False)
                add('Straight welt '+str((s,k,j)),brick(.013,.999,.513+dz/2),X*line+Z*(.803+dz/2),I,False)
            # Keep each rivet round and normal to the elliptic strap.
            for j, angle in enumerate(np.linspace(0, pi, staves-2)):
                point = X*center + Y*cos(angle) + Z*(spring + rise*sin(angle))
                normal = Y*cos(angle) + Z*sin(angle)/rise
                add('Strap stud '+str((s,k,j)), pearl(.037,.028,16), point, frame(normal, X))
            for j in (-1,1):
                for z in (.396,.793+dz/2,1.197+dz):
                    add('Rivet '+str((s,k,j,z)),pearl(.038,.026,16),X*center+Y*j*.985+Z*z,FACE)


def _keeper(add, rise, *, rows=4, shield=None, pin=.234, plume=0.):
    # Keep the mortise fixed in the shield while extending the hasp up to the vault.
    dz = COURSE * (rows-4)
    if shield is None:
        shield = [(-.30,.17),(-.295,-.112),(0,-.39),(.295,-.112),(.30,.17),(0,.34)]
    face = -Y*.969+Z*(.857+dz/2)
    add('Lock | escutcheon',escutcheon(shield),face,FACE,False)
    add('Lock | hasp',brick(.118,.065,.307+dz/4,.015),-Y*1.0+Z*(1.372+3*dz/4),I,False)
    anchor = -Y*.96 + Z*(SPRING + dz + .237*rise)
    add('Lock | top anchor',brick(.141,.094,.049,.015),anchor,I,False)
    root = .204 + (pin - .234)
    for s in (-1,1):
        wing(add,'Lock plume '+str(s),face+X*s*root-Y*.038+Z*.051,
            (I if s==1 else rz(pi))@FACE@rz(plume),.611)
        stud(add,'Lock pin '+str(s),face+X*s*pin-Y*.094+Z*.049,FACE,.062)

    add('Lock | rose',compass(.307,.045,.39),-Y*1.07+Z*(1.393+dz),FACE,False)
    stud(add,'Lock | rose hinge',-Y*1.118+Z*(1.393+dz),FACE,.12)


def _optics(add, pivot, angle, *, draw=0., reach=0., aperture=1., sight=0.):
    look = X*cos(angle)+Z*sin(angle)
    lens = frame(look,Y)

    def body(name, mesh, axial=0, shift=O, smooth=True):
        add(name,mesh,pivot+look*axial+lens@shift,lens,smooth)

    # The three straight drawtubes take equal travel. Move each shoulder with
    # its molding and knurl. The main tube extends beyond the altitude collar.
    def station(z):
        if z > .5:
            return z + reach
        return z - draw * sum(z < joint for joint in (-1.75, -1.4, -1.))

    def bore(r, z):
        return r*aperture if z > 1.282 else r

    profile = [(0,-1.946),(.088,-1.96),(.122,-1.98),
        (.142,-1.97),(.142,-1.911),(.11,-1.886),(.094,-1.856),(.094,-1.639),
        (.172,-1.62),(.172,-1.535),(.146,-1.51),(.146,-1.308),(.214,-1.298),
        (.25,-1.274),(.25,-1.18),(.218,-1.137),(.218,-.918),(.298,-.903),
        (.313,-.873),(.313,-.783),(.291,-.752),(.291,-.133),(.308,.17),
        (.357,1.026),(.379,1.09),(.39,1.282),(.478,1.386),(.484,1.71),
        (.513,1.727),(.513,1.805),(.495,1.824),(.442,1.824),(.432,1.812),
        (.432,1.69),(.419,1.681),(.419,1.645),(.398,1.646),(.396,1.569),
        (.35,1.552),(.28,1.574),(.165,1.597),(0,1.61)]
    body('Barrel | objective',turn([(bore(r,z),station(z)) for r,z in profile],128))
    for j,(z,r,w) in enumerate([(-1.847,.095,.014),(-1.534,.17,.017),(-1.167,.24,.018),
            (-.86,.314,.017),(-.77,.298,.019),(.954,.356,.016),(1.08,.383,.021),
            (1.244,.399,.025),(1.39,.477,.02),(1.455,.485,.014),(1.739,.511,.014),
            (1.805,.505,.012)]):
        body('Barrel lip '+str(j),piping(bore(r,z),w,w),station(z))
    for k,(z,r,h,count) in enumerate([(-1.576,.173,.034,40),(-1.233,.253,.03,44),
                                      (-.815,.315,.024,56),(1.168,.392,.05,72)]):
        body('Barrel knurl '+str(k),dial(brick(.012,.011,h,.004),count,r),station(z),smooth=False)
    for j in range(16):
        r = lens@rz(j*pi/8)@SIDE
        add('Hood rose '+str(j),compass(.105*aperture,.009,.33),
            pivot+look*station(1.58)+r[:,2]*bore(.487,1.58),r,False)
    body('Altitude collar',band(.322,.042,.171,.016),smooth=False)
    for d in (-1,1):
        body('Collar wire '+str(d),piping(.36,.02,.018),d*.145)
    _finder(body, rz(sight))


def _finder(body, roll):
    # The sight has its own paired mounts, parallel to the main optics.
    offset = roll @ (-X*.214+Y*.49)
    body('Finder',turn([(0,-.663),(.068,-.663),(.075,-.656),(.075,-.61),
        (.051,-.593),(.051,-.44),(.081,-.435),(.082,-.39),(.073,-.378),
        (.073,.33),(.092,.36),(.092,.494),(.084,.504),(.072,.504),
        (.072,.452),(0,.46)],48),-.232,offset)
    for j,z in enumerate([-.51,-.029]):
        body('Finder post '+str(j),sweep([offset*.49,offset*.94],.043,segments=16),z)
        body('Finder retainer '+str(j),band(.081,.016,.042,.007,48),z,offset,False)
        body('Sight screw '+str(j),pearl(.031,.028,20),z,offset+roll@Y*.095)


def _fork(add, pivot, divisions):
    # Brass steering fork. The transverse axle runs between fork arms.
    add('Altitude axle',turn([(0,-.659),(.099,-.659),(.099,.659),(0,.659)],48),pivot,FACE)
    for d in (-1,1):
        r = rz(pi) if d==-1 else I
        fork = [(0,-.125,1.807),(0,-.522,1.824),
                (0,-.554,2.15),(0,-.554,pivot[2])]
        add('Fork '+str(d),curve_member(fork,width=[(0,.34),(.47,.2),(.8,.175),(1,.277)],
            height=.152,normal=X,profile=ellipse_profile(1,.99,16),steps=48),O,r)
        add('Fork vein '+str(d),curve_member([(0,-.29,1.756),(0,-.563,1.8),
            (0,-.625,2.16),(0,-.625,pivot[2]-.09)],radius=.022,normal=X),O,r)
        p = pivot-r@Y*.561
        a = r@FACE
        add('Altitude gear '+str(d),turn([(0,-.091),(.179,-.091),(.226,-.061),(.226,.055),
            (.206,.079),(0,.079)],64),p,a)
        add('Altitude scale '+str(d),dial(brick(.018,.009,.021),divisions,.186,.083),p,a,False)
        add('Altitude star '+str(d),compass(.15,.02,.354),p+a[:,2]*.088,a,False)
        stud(add,'Altitude lock '+str(d),p+a[:,2]*.109,a,.089)


def _tripod(add, ticks, *, splay=1.086, lift=0.):
    add('Azimuth spindle', turn([(0,1.32),(.105,1.32),(.14,1.367),(.145,1.452),
        (.315,1.478),(.361,1.51),(.361,1.577),(.323,1.61),(.235,1.636),
        (.221,1.7),(.325,1.714),(.336,1.768),(.266,1.802),(.214,1.885),(0,1.885)]),Z*lift)
    add('Azimuth ticks',dial(brick(.013,.009,.024),ticks,.361,1.544),Z*lift,I,False)
    add('Azimuth cuff',piping(.245,.031,.025),Z*(1.68+lift))

    for k in range(3):
        rot = rz(pi*.12+k*2*pi/3)
        suffix = ' '+str(k)
        foot = X*splay+Z*.09
        hub = X*.31+Z*(1.504+lift)
        L = np.linalg.norm(hub-foot)
        leg = frame(hub-foot,Y)
        add('Leg'+suffix, section_body([(-.12,-.084),(.12,-.084),(.12,.084),(-.12,.084)],
            [dict(z=0,scale=.4),dict(z=.42,scale=.63),dict(z=L-.14),dict(z=L,scale=.86)],cut=.017),
            rot@foot,rot@leg,False)
        add('Leg foot'+suffix,turn([(0,0),(.073,0),(.10,.027),(.097,.068),(.072,.132),
                (.062,.144),(0,.144)],32),rot@X*splay)
        for j,(z,r) in enumerate([(.13,.062),(.632,.087),(L-.165,.123)]):
            add('Leg band'+suffix+str(j),brick(r+.018,r*.8+.016,.034,.021),
                rot@(foot+leg[:,2]*z),rot@leg,False)
        for d in (-1,1):
            add('Leg rib'+suffix+str(d),sweep([(.029*d,-.046,.13),(.05*d,-.083,L-.17)],.013),
                rot@foot,rot@leg)
            stud(add,'Leg pin'+suffix+str(d),rot@(hub+Y*d*.098),rot@rx(-d*pi/2),.084)
        add('Hinge'+suffix,pearl(.139,.118),rot@hub,rot@FACE)
        brace = foot+leg[:,2]*.632
        add('Spreader'+suffix,sweep([brace, X*.19+Z*.684],.029,segments=16),O,rot)
        add('Spreader shoe'+suffix,pearl(.07,.064,24),rot@brace)
    add('Spreader wheel',turn([(0,.61),(.189,.61),(.24,.662),(.24,.698),
        (.217,.72),(.086,.72),(.067,.76),(0,.76)],48))
