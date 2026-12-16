"""One closed Hedera shoot. Dimensions are in millimetres until upload."""
from math import pi
from pathlib import Path
import sys
import numpy as np
from tissue import ridges

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from botany.surface import chart, lod, mesh, section as interpolate


# Structural knots of blade radius, basal ears, wing spikes and sinuses.
STATIONS = np.array([
    0, .012, .041, .089, .154, .198, .228, .28, .357, .413, .45,
    .477, .513, .535, .581, .626, .715, .79, .853, .928, .973, 1])


def profile(widths):
    """Bind the same asymmetric section to both geometry and venation."""
    r = np.asarray(widths, dtype=np.float64)
    if (r.shape != STATIONS.shape or not np.isfinite(r).all() or r[0] != 1.5
            or r[-1] != 0 or np.any(r[:-1] <= 0)):
        raise ValueError('Invalid A4 half-widths or attachment station')
    skew = np.sin(STATIONS*8)
    left, right = r*(1+.036*skew), r*(1-.032*skew)
    def project(u, v):
        return _section(u, v, left, right)

    def sample(u, v, *, with_uv=False):
        return chart(u, v, project, with_uv=with_uv)

    return sample


def _outline(v, right, r):
    """Shape preserving cubic Hermite interpolation, then irregular edge teeth."""
    smooth = interpolate(STATIONS, r, v, flat=(10,), linear=(9, 10))
    rng = np.random.default_rng(345+right)
    cuts = np.zeros_like(v)
    for a,b in ((.05,.193),(.222,.42),(.465,.514),(.57,.942)):
        q = a
        while q < b:
            size = rng.uniform(.016,.044)
            tip = rng.uniform(.52,.82)
            cuts += rng.uniform(.009,.058)*np.interp(v,[q,q+size*tip,q+size*.82+.18*size*tip,q+size],
                                                     [0,1,-.4,0])
            q += size
    scar = .695 if right else .313
    cuts -= .115*np.exp(-((v-scar)/.008)**2)
    return smooth,cuts


def _section(u,v,left_r,right_r):
    """Blade position (mm) shared with the vascular atlas."""
    t,h = 2*np.asarray(u)-1,np.asarray(v)
    width,edge = (np.where(t<0,left,right) for left,right in
                  zip(_outline(h,False,left_r),_outline(h,True,right_r)))
    x = t*width*(1+edge*t**4)
    # Basal ears fold back towards the petiole, dying out below the wing lobes.
    ear = (30+3*np.sign(x))*np.tanh(np.abs(x)/23)
    y = 36 + 180*h - ear*np.exp(-3.8*h) + (1-np.exp(-h*8))*(
                (x/68)**2*9 + .15*x)
    x += np.sin(pi*h)*(3.7*np.sin(6.9*h)+4.7*np.sin(2.4*h))
    return x,y


_STEM_SEGMENTS = (15,6,3)


def _middle(top,bottom,chart,n):
    # Budgeted Douglas-Peucker in millimetres. Each decision protects both
    # outlines of both skins. Keep the common far-field lobe landmarks.
    # Nine columns keep the midrib and sample both sides of its flutes.
    # A closed tube plus tapered tip uses 4 * columns * (rows + stem) + 2 triangles.
    columns = np.rint(np.linspace(0,n-1,9)).astype(np.intp)
    rows = (3000-2)//(4*len(columns))-_STEM_SEGMENTS[1]
    v = chart[::n,1]
    left = np.arange(0,len(top),n)
    right = np.r_[left[:-1]+n-1,left[-1]]
    rails = np.stack((top[left],top[right],bottom[left],bottom[right]),axis=1)
    keep = lod(rails, rows+1, anchors=np.flatnonzero(np.isin(v, STATIONS)))
    ids = np.r_[(left[keep][:-1,None]+columns).ravel(),len(top)-1]
    return top[ids],bottom[ids],chart[ids],len(columns)


def _blade(level,section):
    if level == 1:
        return _middle(*_blade(0,section))
    u = np.linspace(-1.,1.,{0:45,2:5}[level])
    u *= .62+.38*u*u
    v = STATIONS[:-1]
    step = {0:.0077,2:.10}[level]
    v = np.concatenate([np.linspace(a,b,round((b-a)/step) or 1,endpoint=False)
                        for a,b in zip(v,STATIONS[1:])])
    t,h = np.meshgrid(u,v)
    a = np.abs(t)
    x,y,uv = section(.5+.5*t,h,with_uv=True)
    f = np.sin(pi*h)
    mid,lateral = ridges(.5+.5*t,h,section)
    wave = 31*h + .14*x + 1.32*np.sin(12*h)
    roll = (x/67)**2*(7.5*np.sin(h*13+1.1)+4.9*np.cos(h*21+t))
    curl = a**5*(3.8*np.sin(20*h+2.7*t)+1.45*np.cos(42*h+1.3*t))
    z = f*(13+4*np.sin(h*7.4)+5*np.cos(h*10.8)) + .18*x*np.sin(8.7*h)
    z +=  .15*(np.sqrt(x*x+6)-np.sqrt(6)) + roll
    z += f**.72*(curl + a*(1.04*np.sin(wave)+.47*np.cos(55*h-.29*x)) +
                 .18*a**3*np.sin(146*h+4*t))
    z += .33*lateral + .15*mid
    z *= 1-np.exp(-h*78)
    # Abaxial keel is stouter than the paired ridges on the light-facing surface.
    fade = (1-h)**.68
    skin = .115+.26*fade*(1-.69*a**4)
    conduit = .06 + .99*fade*mid+.32*fade*lateral
    above = z+.5*skin+.21*conduit
    below = z-.5*skin-.79*conduit
    above[0] = .12+.91*np.sqrt(1-u*u)
    below[0] = -above[0]
    def sheet(height,tip):
        return np.vstack((np.stack([x,y,height],-1).reshape(-1,3),[0,216,tip]))
    top = sheet(above,0)
    bottom = sheet(below,-.14)
    coords = np.vstack((uv.reshape(-1,2),[.5,1]))
    return top,bottom,coords,len(u)


def make(level, materials, section):
    top,bottom,chart,n = _blade(level,section)
    # Match the full basal section with the shoot. The cap has a centre at
    # the exact origin, usable as the attachment point for every resolution.
    length = _STEM_SEGMENTS[level]
    ring = np.vstack([top[:n],bottom[:n][::-1]])
    stem = []
    for j in range(length):
        h = j/length
        ring_slice = ring.copy()
        ring_slice[:,0] *= .81+.19*h**5
        ring_slice[:,2] *= 1+.23*np.sin(pi*h)
        ring_slice[:,0] += 1.65*np.sin(pi*h)
        ring_slice[:,1] *= h
        ring_slice[:,2] -= 3.3*np.sin(pi*h)
        stem.append(ring_slice)
    cap = .5+stem[0][:,[0,2]]/4
    return mesh('Skyvein · L'+str(level), top, bottom, chart, n,
                materials=materials, units_per_metre=1000, edge_uv=.005,
                stem=stem, cap_center=(0,0,0), cap_uv=cap, stem_slot=1)
