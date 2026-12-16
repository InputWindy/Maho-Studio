"""Skyvein • continuous venation and double-sided leaf tissues in metres.

LeafUV is local to one blade. All instances share the same maps. A spatial
fourth noise coordinate varies chlorophyll and age between linked leaves.
"""
from pathlib import Path
import sys

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from botany.pigment import lattice_noise, mix_pigments


# Origins are distances along the midrib in mm. Each lateral seeks a
# specific lobe or tooth in the actual outline, never a straight UV strip.
_VEINS = ((4.,.198,6.),(11.,.45,30.),(37.,.534,18.),
          (66.,.636,12.),(89.,.745,10.),(113.,.842,6.),(138.,.929,4.))


def _tracks(u,v,section):
    x,y = section(u,v)
    dx = np.abs(x-section(.5,v)[0]).astype(np.float32)
    y = y.astype(np.float32)
    side = np.sign(u-.5)
    for j,(start,end,bend) in enumerate(_VEINS):
        edge,h = section(np.array([0.,1.]),end)
        span = np.abs(edge-section(.5,end)[0])
        left = u<.5
        t = dx/np.where(left,span[0],span[1]).astype(np.float32)
        rise = np.where(left,h[0],h[1]).astype(np.float32)
        root = 36.+start+2.4*np.sin(j*2.5+.55)*side
        line = root+(rise-root)*t
        line += t*(1.-t)*(bend+3.4*side+3.7*np.sin(t*8.+j*1.7))
        width = (1.77-.11*j)*(1.-.54*np.minimum(t,1.))
        weight = np.clip((1.075-t)*12.,0.,1.)
        yield (y-line)/180.,width/180.,weight,t


def _bell(x):
    return np.exp(-x*x)


def ridges(u,v,section):
    """Shared cross sections for the high resolution shell and the material."""
    primary = _bell((u-.5)/(.017-.01*v))
    lateral = np.zeros_like(primary)
    for delta,width,weight,_ in _tracks(u,v,section):
        lateral = np.maximum(lateral,weight*_bell(delta/width))
    return primary,lateral*(1.-.36*np.abs(u*2.-1.))*(1.-.28*v)


WIDTH, HEIGHT = 1536, 2048


def _lattice(u,v,grain,rng,section):
    x = np.abs(2.*u-1.)
    main, smooth = ridges(u,v,section)
    veins = _bell((u-.5)/(.009-.005*v))
    flank = np.zeros_like(veins)
    riblets = np.zeros_like(veins)
    # Each lateral feeds an alternating fan of progressively finer veins.
    # Evaluate the short tributaries only within their horizontal span.
    for j,(delta,width,weight,radius) in enumerate(_tracks(u,v,section)):
        dy = delta+.00076*grain
        np.maximum(veins,weight*_bell(dy/(.51*width))*(.94-.39*x),out=veins)
        flank += weight*(dy/.03)*_bell(dy/.044)
        for side in (-1,1):
            region = (np.abs(dy)<.107)&(radius<1.06)&(side*(u-.5)>0)
            d = dy[region]
            r = radius[region]
            fingers = np.zeros_like(r)
            for k in range(8):
                rnd = rng.uniform
                begin = .06+k*.108+rnd(-.03,.03)
                reach = rnd(.144,.348)
                t = np.clip((r-begin)/reach,0.,1.)
                a = rnd(.037,.087)*(-1 if (j+k)%2 else 1)
                curve = d+a*t*(1.55-.55*t)+.004*np.sin(6.*t)
                half = .00286-.00197*t
                np.maximum(fingers,_bell(curve/half)*(1.-t)**.61,out=fingers)
                s = np.maximum(0.,(t-.31)/.69)
                shoot = curve-.043*s*np.sign(a)
                tip = _bell(shoot/.00147)*s*(1.-s)*2.3
                np.maximum(fingers,tip,out=fingers)
            riblets[region] = np.maximum(riblets[region],fingers*weight[region])
    return main, smooth, np.maximum(veins,.685*riblets), flank


def _image(title,data):
    image = bpy.data.images.new('Skyvein · '+title,width=WIDTH,height=HEIGHT,
                                alpha=True,float_buffer=False,is_data=True)
    image.colorspace_settings.name = 'Non-Color'
    image.alpha_mode = 'CHANNEL_PACKED'
    image.file_format = 'PNG'
    if not np.isfinite(data).all():
        raise ValueError('Invalid leaf data')
    image.pixels.foreach_set(np.clip(data,0.,1.).astype(np.float32,copy=False).ravel())
    image.update()
    image.pack()
    if not image.packed_file:
        raise ValueError('Packing failed')
    image.filepath_raw = image.packed_files[0].filepath = '//Skyvein_'+title+'.png'
    return image


def tissues(section, seed, pigment):
    rng = np.random.default_rng(seed)
    u = np.linspace(0.,1.,WIDTH,dtype=np.float32)[None,:]
    v = np.linspace(0.,1.,HEIGHT,dtype=np.float32)[:,None]
    x = np.abs(2.*u-1.)
    cloud = lattice_noise(rng,WIDTH,HEIGHT,4,6)
    fleck = lattice_noise(rng,WIDTH,HEIGHT,19,30)
    spray = lattice_noise(rng,WIDTH,HEIGHT,76,129)
    granules = lattice_noise(rng,WIDTH,HEIGHT,252,373)
    main,branch,vein,flank = _lattice(u,v,spray,rng,section)
    tissue = .184*cloud+.274*fleck+.19*spray+.09*granules
    # A mature leaf has a deep, slightly glaucous base. Starch-rich tissue
    # is lighter towards the lobes. The zones beside the ribs fall into shade.
    margin = _bell((1.-x)/(.022+.035*np.sin(9.*v)**2))
    fade = np.clip((x+.115*fleck+.063*spray-.818)*3.,0.,1.)
    spot = np.clip((.63*fleck+.37*spray+.59*granules-1.42)*2.15,0.,1.)
    dry = np.clip((.55*fade+.42*margin+.51*spot+.38*v-.767)*2.4,0.,1.)
    shade = .714+.258*v+.122*np.sin(v*3.14)+.286*tissue+.172*flank
    shade += .121*margin-.183*main-.151*branch+.373*vein-.37*spot
    # Vary the base-to-tip gradient along the tissue and shadowed veins.
    # Margin width is measured in half-blade units on the same chart.
    variation = pigment['marbling']
    tone = np.clip(v + variation*(.31*cloud+.13*fleck-.34*flank), 0., 1.)
    border = pigment['border']
    # Scale the trial's irregular margin by its relative width. At zero
    # width there is no rim, even in the brightest mottled tissue.
    edge = x + (border/.265)*variation*(.114*cloud+.078*fleck+.036*granules)
    rim = np.clip((edge - 1. + border)*8., 0., 1.)
    rim = rim*rim*(3.-2.*rim)
    channels = mix_pigments(pigment['base'], pigment['tip'], tone,
                            overlays=[(pigment['edge'], rim)], shade=shade,
                            additive=[(pigment['vein'], vein)])
    chlorophyll = np.concatenate((channels, vein[..., None]), axis=-1)
    raised = (.467+.308*vein+.121*main+.075*branch+.087*flank+
              .082*tissue+.034*granules-.15*spot-.061*margin)
    thin = .409+.13*v+.082*tissue+.191*margin+.09*fade-.265*vein-.139*main
    bloom = .478+.118*spray+.149*fleck+.101*cloud+.073*granules
    signal = np.stack((raised,thin,bloom,.69*fade+.22*spot+.32*dry),axis=-1)
    return _image('Chlorophyll',chlorophyll),_image('Tissues',signal)
