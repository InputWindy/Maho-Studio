"""Open stone tracery, drafted in XY and erected along Z at delivery."""
import numpy as np
from math import pi, sin, cos
from mathutils.geometry import delaunay_2d_cdt
from components.curves import sample_curve
from components.solids import section_body
from structure.sheets import radial
from sculpt.forms import loft

from sculpt.trace import operator
from .contract import validate

FORMS = ('dial', 'twin', 'broken')
BED = .09
FULLNESS = (.74, .87, 1.)


def ccw(poly):
    p = np.asarray(poly, dtype=float)
    return p if p[:, 0] @ (np.roll(p[:, 1], -1) - np.roll(p[:, 1], 1)) > 0 else p[::-1]


def circle(r, n=192):
    a = np.arange(n) * (2*pi/n)
    return r * np.column_stack([np.cos(a), np.sin(a)])


def ray(n, r, phase=0, pitch=None):
    """Partial wheels use individual frames with a common angular pitch."""
    layers = ([dict(count=n, radius=r, phase=phase)] if pitch is None else
              [dict(count=1, radius=r, phase=phase+i*pitch) for i in range(n)])
    p, frames = radial(layers)
    for center, frame in zip(p, frames):
        yield lambda xy, frame=frame, center=center: np.asarray(xy) @ frame[:2, :2].T + center[:2]


def curve(*points, steps=24):
    return np.asarray(sample_curve([(x, y, 0) for x, y in points], steps=steps,
                                   samplingType='arcLength'))[:, :2]


def petal(*points, steps=24):
    a = curve(*points, steps=steps)
    return ccw(np.vstack([a, a[-2:0:-1] * (1, -1)]))


def miter(p):
    d = np.roll(p, -1, axis=0) - p
    d = d / np.linalg.norm(d, axis=1)[:, None]
    n = d[:, ::-1] * (1, -1)
    prev = np.roll(n, 1, axis=0)
    return (n + prev) / (1 + np.sum(n*prev, axis=1))[:, None]


def setback(p, width):
    # Offset edge collapse. Keep the sharper vertex of a vanishing span.
    while len(p) > 3:
        normals = miter(p)
        q = p - normals * width
        delta = np.roll(p,-1,axis=0)-p
        lengths = np.sum(delta * (np.roll(q,-1,axis=0)-q), axis=1)
        ratios = lengths / np.sum(delta*delta, axis=1)
        if ratios.min() > .08:
            return p, p-q
        i = int(ratios.argmin())
        j = (i+1)%len(p)
        bend = np.sum(normals*normals,axis=1)
        p = np.delete(p, j if bend[i] >= bend[j] else i, axis=0)
    raise ValueError('Molding consumes the opening')


def xyz(p, depth):
    return np.column_stack([p, np.full(len(p), depth)])


class Stone:
    def __init__(self):
        self.v = []
        self.f = []
        self.openings = [[], []]

    def patch(self, vertices, faces=(), flip=False):
        start = len(self.v)
        self.v.extend(vertices)
        self.f.extend(tuple(int(j)+start for j in (f[::-1] if flip else f)) for f in faces)
        return list(range(start, len(self.v)))

    def ring(self, p, depth):
        return self.patch(xyz(p, depth))

    def join(self, a, b, flip=False):
        assert len(a) == len(b)
        for i in range(len(a)):
            face = (a[i-1], a[i], b[i], b[i-1])
            self.f.append(face[::-1] if flip else face)

    def skin(self, outer, holes, front=True):
        indices = []
        loops = []
        for loop in [outer] + holes:
            loops.append(list(range(len(indices), len(indices)+len(loop))))
            indices.extend(loop)
        pts = [tuple(self.v[i][:2]) for i in indices]
        verts, _, faces, ids, _, src = delaunay_2d_cdt(pts, [], loops, 1, 1e-7)
        if len(verts) != len(pts) or any(len(pair) != 1 for pair in ids):
            conflicts = [tuple(round(x,4) for x in v) for v,pair in zip(verts,ids) if len(pair)!=1]
            raise ValueError(f'Intersecting or coincident moldings at {conflicts[:8]}')
        mapping = [indices[idx[0]] for idx in ids]
        for f, origins in zip(faces, src):
            if origins == [0]:
                self.f.append(tuple(mapping[i] for i in (f if front else f[::-1])))

    def opening(self, xy, width=.046, major=True):
        p, shift = setback(ccw(xy), width)
        lip = p - shift
        v, f = loft([xyz(lip, -.060), xyz(lip, .060)], caps=False)
        idx = self.patch(v, f, flip=True)
        profile = [(-.73,.080),(-.43,.090),(-.35,.090),(-.35,.113),
                   (-.25,.128),(-.12,.134),(.02,.133),(.15,.125),(.24,.108),(.24,BED)]
        if not major:
            profile = [(-.34, .104), (-.13,.112), (.12,.095), (.12,BED)]
        for side, direction in enumerate((1, -1)):
            current = idx[:len(p)] if side else idx[len(p):]
            for offset, z in profile:
                nxt = self.ring(p + shift * offset, direction*z)
                self.join(current, nxt, flip=not side)
                current = nxt
            self.openings[side].append(current)

    def boss(self, center, xy, base, height, sign=1, levels=((0,1),(.23,1),(.36,.85),(.44,.85),(1,.24))):
        p = ccw(xy)
        layers = [dict(z=base+level*height, scale=scale) for level, scale in levels]
        v, f = section_body(p, layers, caps=False)
        v = np.asarray(v) * (1,1,sign) + (*center,0)
        idx = self.patch(v, f, flip=sign<0)
        self.skin(idx[-len(p):], [], sign>0)
        return idx[:len(p)]

    def border(self, start, profile, contour, sign, end=None):
        current = start
        for distance, depth in profile:
            nxt = self.ring(contour(distance), sign*depth) if depth else end
            self.join(current, nxt, flip=sign > 0)
            current = nxt
        return current

    def wheel(self, frames, pattern, breadth, width, major, center=(0, 0)):
        pane = pattern * (1, breadth)
        for loc in frames:
            self.opening(loc(pane) + center, width, major)


def star(n, a, b):
    return circle(1, 2*n) * np.tile([a,b],n)[:, None]


def diamond(a,b):
    return [(a,0),(0,b),(-a,0),(0,-b)]


def dial_lancet():
    return petal((0,0),(.16,.108),(.67,.337),(.96,.269),
                 (1.08,.244),(1.12,.074),(1.21,0),steps=40)


def dial_drop():
    return petal((0,0),(.13,.032),(.277,.097),(.354,.173),
                 (.42,.134),(.41,.051),(.431,0))


def dial_star(s, n, sign):
    hub = s.boss((0,0),star(n,.459,.297), BED,.118,sign,
                 [(0,1),(.18,1),(.42,.85),(.43,.64),(.79,.61),(1,.33)])
    return [hub]


def dial_frame(s, n, relief):
    # An annular frieze interrupts the edge profile for the dial markers.
    inner = [(1.785,BED),(1.785,.112),(1.8,.138),(1.823,.147),
             (1.846,.138),(1.859,.112),(1.884,.112),(1.93,.171),(1.93,.19)]
    outer = [(2.102,.19),(2.116,.208),(2.129,.211),(2.145,.199),
             (2.145,.170),(2.173,.170),(2.207,.136),(2.207,.072),
             (2.179,.056),(2.179,.044),(2.201,.029),(2.201,0)]
    equator = s.ring(circle(2.201),0)
    for side, sign in enumerate((1,-1)):
        marks = []
        for j, loc in enumerate(ray(4*n,2.016)):
            a,b = (.078,.148) if j%n==0 else (.066,.081) if j%4==0 else (.031,.011)
            marks.append(s.boss(loc((0,0)), loc(diamond(a,b))-loc((0,0)),
                                .19, b*.46+.015, sign))
        hub = relief(s, n, sign)
        current = s.ring(circle(inner[0][0]), sign*BED)
        s.skin(current, s.openings[side]+hub, not side)
        current = s.border(current, inner[1:], circle, sign)
        border = s.ring(circle(outer[0][0]),sign*.19)
        s.skin(border,[current]+marks,not side)
        s.border(border, outer[1:], circle, sign, equator)


def dial(s, count, fullness):
    n = 4*(count+1)
    # Keep the interleaved panes inside their sectors as the pitch changes.
    breadth = fullness * 12/n
    s.wheel(ray(n,.5), dial_lancet(), breadth, .046, True)
    s.wheel(ray(n,1.31,pi/n), dial_drop(), breadth, .023, False)
    dial_frame(s, n, dial_star)


def arch(lift=0, spire=2):
    # Preserve the spring and the rose seat. Change the tangent at the apex.
    controls = (
        [(1.135,3.91),(.91,4.47),(0,4.76)],
        [(1.135,3.62),(.83,4.31),(0,4.81)],
        [(1.135,3.76),(.879,4.16),(.558,4.404),
         (.285,4.612),(.122,4.905),(0,5.37)],
    )
    flank = curve((1.135,2.59),*controls[spire-1],steps=58) + (0,lift)
    return ccw(np.vstack([[(1.135,0)], flank,flank[-2::-1]*(-1,1),[(-1.135,0)]]))


def lancet(lift=0, cusp=2, sill=.263):
    shoulder, crown = (
        ([(.467,2.51),(.412,2.76),(.296,2.935)],
         [(.207,3.07),(.117,3.19),(0,3.297)]),
        ([(.467,2.50),(.42,2.61),(.286,2.67)],
         [(.441,2.92),(.163,3.105),(0,3.297)]),
        ([(.467,2.45),(.302,2.465),(.172,2.62)],
         [(.345,2.846),(.138,3.087),(0,3.297)]),
    )[cusp-1]
    head = np.vstack([curve((.467,2.23),*shoulder), curve(shoulder[-1],*crown)[1:]])
    flank = np.vstack([(.43,sill),(.467,sill+.037),head+(0,lift)]) * (.936,1)
    return ccw(np.vstack([flank,flank[-2::-1]*(-1,1)]))


def lilies(s, lift=0):
    # Pierced inverted lilies between each lancet and the rose.
    side = petal((0,0),(.14,.082),(.38,.174),(.514,0),steps=20)
    for hand in (-1,1):
        x,y = side.T
        pos = np.column_stack([hand*(.92 - x*.65 + y*.78),3.04+x*.76+y*.65])
        s.opening(pos+(0,lift),.022,False)


def rose(s, n, fullness, center):
    start = len(s.openings[0])
    pane = petal((0,0),(.075,.08),(.137,.221),(.29,.183),
                 (.389,.159),(.387,.052),(.445,0),steps=28)
    s.wheel(ray(n,.102), pane, fullness * 4/n, .027, False, center)
    for side, sign in enumerate((1,-1)):
        # Replace the interior group by the outer rim for subsequent skinning.
        petals = s.openings[side][start:]
        first = s.ring(circle(.562,116)+center,sign*BED)
        rim = s.border(first, [(.562,.121),(.574,.146),(.589,.154),(.603,.148),
                               (.615,.128),(.615,.111),(.632,.107),(.632,BED)],
                       lambda r: circle(r,116)+center, sign)
        for loc in ray(n,.35,pi/n):
            profile = loc(diamond(.183,.057*4/n))-loc((0,0))
            petals.append(s.boss(loc((0,0))+center,profile,BED,.093,sign))
        petals.append(s.boss(center,star(n,.089,.042),BED,.099,sign))
        s.skin(first,petals,sign>0)
        s.openings[side][start:] = [rim]


def twin(s, count, fullness, *, lift=0, spire=2, divisions=1, cusp=2):
    # Split both through-lights at the same levels. Each transom is solid stone
    # between two molded reveals, with its own relief on the two exposed beds.
    rails = np.linspace(.263,2.23+lift,divisions+1)[1:-1]
    for sign in (-1,1):
        sill = .263
        for z in rails:
            flank = np.array([(.43,sill),(.467,sill+.037),(.467,z-.103),(.43,z-.066)]) * (.936,1)
            s.opening(np.vstack([flank,flank[::-1]*(-1,1)]) + (.534*sign,0),.065)
            sill = z+.066
        s.opening(lancet(lift,cusp,sill) + (.534*sign,0),.065)
    lilies(s,lift)
    rose(s, count+2, fullness, (0,3.78+lift))
    p = arch(lift,spire)
    out = miter(p)
    waist = s.ring(p+.246*out,0)
    if spire == 3:
        finial = petal((0,0),(.134,.16),(.237,.078),(.373,0))
        s.opening(finial[:,::-1]+(0,4.716+lift),.025,False)
    s.opening(petal((0,0),(.136,.142),(.43,.186),(.513,0))[:,::-1]+(0,2.566+lift),.03,False)
    for hand in [-1,1]:
        lower = petal((0,0),(.215,.035),(.348,.038),(.479,0))
        x,y = lower.T
        s.opening(np.column_stack([hand*(.679+y)*np.sin(.214+1.38*x),3.78+lift-(.679+y)*np.cos(.214+1.38*x)]),.014,False)
        high = petal((0,0),(.153,.064),(.466,.072),(.689,0))
        x,y = high.T
        s.opening(np.column_stack([hand*(.717+y)*np.sin(.222+1.39*x),3.78+lift+(.717+y)*np.cos(.222+1.39*x)]),.033,False)
    for side, sign in enumerate((1,-1)):
        marks = []
        def relief(c, profile, height, levels=None):
            opt = {} if levels is None else dict(levels=levels)
            marks.append(s.boss(c,profile,BED,height,sign,**opt))

        relief((0,4.558+lift),diamond(.119,.131),.112)
        for x in (-.534,.534):
            relief((x,.133),diamond(.433,.084),.08)
            for z in rails:
                relief((x,z),diamond(.463,.045),.086)
        for x in (-1.053,0,1.053):
            # Stepped plinth and a fan-shaped capital terminate the mullion.
            def block(z,lower,upper,h,depth):
                relief((x,z),[(-lower,-h),(lower,-h),(upper,h),(-upper,h)],
                       depth,[(0,1),(.58,1),(.88,.88),(1,.70)])
            block(.195,.078,.078,.101,.136)
            block(.354,.077,.048,.051,.119)
            block(1.243+lift/2,.05,.045,.830+lift/2,.093)
            block(2.115+lift,.062,.062,.033,.123)
            block(2.244+lift,.046,.058,.087,.141)
            block(2.381+lift,.063,.063,.041,.156)
            if x:
                relief((x,2.55+lift),diamond(.071,.118),.115)
        holes = s.openings[side]
        current = s.ring(p,BED*sign)
        s.skin(current,holes+marks,not side)
        profile = [(0,.123),(.018,.146),(.038,.153),(.057,.145),
                   (.074,.124),(.096,.124),(.096,.164),(.135,.203),
                   (.165,.216),(.186,.212),(.208,.18),(.208,.157),
                   (.235,.157),(.26,.133),(.26,.087),(.246,.073),(.246,0)]
        s.border(current, profile, lambda d: p+d*out, sign, waist)


def polar(r,t):
    return np.column_stack([r*np.cos(t), r*np.sin(t)])


def coronet(s, sign, loss=0):
    # End caps share the broken sill contour of this half-round molding.
    profile = [(2.228,BED),(2.228,.123),(2.252,.141),(2.276,.135),
               (2.288,.114),(2.32,.114),(2.351,.153),(2.36,.187),
               (2.433,.187),(2.493,.142),(2.493,.117),(2.52,.117),
               (2.552,.147),(2.58,.147),(2.603,.124),(2.603,BED)]
    rows = []
    for r,z in profile:
        t0 = (.4+.155*(r-2.236)+.024*sin(49*r)) if sign>0 else (.398+.04*cos(23*r))
        t = np.linspace(t0+loss,pi,140)
        rows.append(s.ring(polar(r,t),sign*z))
    for a,b in zip(rows,rows[1:]):
        for i in range(1,len(a)):
            f = (a[i-1],b[i-1],b[i],a[i])
            s.f.append(f if sign>0 else f[::-1])
    # Fill each tip in local section coordinates.
    _, _, faces, ids, _, _ = delaunay_2d_cdt(profile,[],[list(range(len(rows)))],1,1e-7)
    for end in (0,-1):
        for tri in faces:
            f = [rows[ids[j][0]][end] for j in tri]
            s.f.append(f if (end==0)==(sign>0) else f[::-1])
    return rows[-1] + rows[0][::-1]


def broken(s, count, fullness, *, loss=0, fracture=None, motif=1, accent=1):
    n = count+5
    start = 38*pi/180+loss
    # Preserve the sill clearance as a fraction of a sector, including
    # the setback at the last ray (ten degrees for a 22 degree pitch).
    pitch = (pi-start)/(n-1 + 10/22)
    breadth = fullness * pitch/(22*pi/180)
    if motif == 1:
        main = petal((0,0),(.201,.106),(.829,.246),(1.043,.24),
                     (1.40,.24),(1.475,.078),(1.651,0),steps=48)
    elif motif == 2:
        main = petal((0,0),(.21,.168),(.681,.151),(1.13,.187),
                     (1.494,.216),(1.651,.168),(1.651,0),steps=48)
    else:
        # Leave radial room for the long miters of an acute diamond.
        main = ccw([(.052,0),(.689,-.201),(1.534,0),(.689,.201)])
    s.wheel(ray(n,.52,start,pitch), main, breadth, .055, True)
    if accent == 1:
        drop = petal((0,0),(.136,.018),(.294,.103),(.405,.172),
                     (.509,.113),(.528,.051),(.534,0),steps=30)
        s.wheel(ray(n-1,1.63,start+pitch/2,pitch), drop, breadth, .025, False)
    elif accent == 2:
        bead = circle(.13*pitch/(22*pi/180),48)
        s.wheel(ray(n-1,1.997,start+pitch/2,pitch), bead, 1., .025, False)
    edge = polar(2.678,np.linspace(.315+loss,pi,167))
    if fracture is None:
        fracture = [(-2.678,-.239),(.918,-.239),(.97,-.154),
                    (1.091,-.101),(1.031,.008),(1.164,.111),
                    (1.119,.22),(1.327,.281),(1.37,.373),
                    (1.601,.317),(1.839,.403),(1.723,.467),
                    (1.778,.573),(2.002,.55),(2.19,.683),
                    (2.317,.612),(2.394,.746),(2.46,.728)]
    outline = ccw(np.vstack([edge,fracture]))
    shift = miter(outline)
    core = s.ring(outline,0)
    cap = [(-.41,-.086),(.41,-.086),(.465,.003),(.282,.127),
           (.237,.218),(.128,.231),(0,.429),(-.128,.231),
           (-.237,.218),(-.282,.127),(-.465,.003)]
    for side,sign in enumerate((1,-1)):
        current = core
        for d,z in [(0,.052),(-.027,BED)]:
            p = outline + d*shift
            for k in range(len(edge)+3,len(p)):
                p[k] += np.array([.022*cos(3*k),.023*sin(k)]) * sign*z/BED
            nxt = s.ring(p,sign*z)
            s.join(current,nxt,side)
            current = nxt
        marks = [coronet(s,sign,loss)]
        marks.append(s.boss((0,0),cap,BED,.171,sign))
        marks.append(s.boss((-1.534,-.109),diamond(1.03,.075),BED,.092,sign))
        marks.append(s.boss((.69,-.109),diamond(.174,.068),BED,.077,sign))
        s.skin(current,s.openings[side]+marks,not side)


@operator('l4.tracery')
def emit(put, form, count, shape, scale):
    """Carve a two-sided window with independently selectable pitch and fullness."""
    validate(form, FORMS, count, shape, scale)
    stone = Stone()
    build = dict(dial=dial, twin=twin, broken=broken)[form]
    build(stone, count, FULLNESS[shape-1])
    erect(put, form, stone, scale)


def erect(put, form, stone, scale):
    points = np.asarray(stone.v)[:, (0, 2, 1)] * (scale, -scale, scale)
    obj = put(form, points.tolist(), stone.f)
    if hasattr(getattr(obj, 'data', None), 'set_sharp_from_angle'):
        obj.data.set_sharp_from_angle(angle=pi/7)
