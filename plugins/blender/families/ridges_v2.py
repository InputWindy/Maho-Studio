"""Five connected peaks with editable profiles, branching and bedding."""
from sculpt.trace import operator

from . import ridges
from .space import validate_recipe


SPACES = {
    'saddle': {
        'version': 2,
        'preserve': ['共用两层基座，主峰最高，两肩分立，前后两支低脊。', '附岩单独成件，逐片嵌入山面。'],
        'axes': {k: [1, 2, 3] for k in ('rise', 'lean', 'balance', 'edge', 'spur', 'fins', 'weather')},
        'couplings': [
            'rise 抬高主峰，balance 按峰高分配左右肩峰，edge 控制主峰截面沿高度的收窄。',
            'spur 同时改变前后低脊的高度和外伸。fins 联动每峰分枝数与出挑长度，鳍根插入母峰。',
            'lean 按高度推移山面和附岩。weather 控制岩层滑移与剥落岩片密度，按变形后的山面回投。',
        ],
        'distinctBy': ['rise', 'lean', 'balance', 'edge'],
        'forbidden': [],
        'representatives': [
            dict(rise=1, lean=3, balance=1, edge=1, spur=2, fins=3, weather=2),
            dict(rise=2, lean=2, balance=3, edge=3, spur=1, fins=1, weather=1),
            dict(rise=3, lean=1, balance=2, edge=2, spur=3, fins=2, weather=3),
        ],
    },
}

MENUS = {
    'saddle': 'rise 主峰低/中/高，lean 左倾/直立/右倾，balance 左肩高/双肩近齐/右肩高，'
              'edge 阔截顶/折刃/细尖，spur 前脊高挑/前后低展/后脊高挑，'
              'fins 岩鳍疏短/错落/密长，weather 层错与剥落轻/中/重',
}


# Section stations are height, half-width and depth/width in the summit frame.
_CROWNS = (
    [(0,1,1), (.37,.85,.94), (.67,.74,.85), (.72,.63,.86), (.93,.56,.72), (1,.38,.72)],
    None,  # Original stepped knife.
    [(0,1,1), (.29,.61,.88), (.44,.43,.81), (.50,.29,.78), (.81,.13,.73), (1,.022,1)],
)


def _strata(rise, balance, edge, spur, fins):
    height = (9.35, 12.52, 15.8)[rise-1]
    left, right = ((.78,.40), (.56,.59), (.39,.77))[balance-1]
    front, back = ((.51,.29), (.34,.35), (.28,.52))[spur-1]
    drift = ((-1.51,.18), (-.63,.53), (-.26,1.48))[spur-1]
    heights = (height, height*right, height*left, height*front, height*back)
    # Retain overlap at the foot even when the upper branch splays out.
    return ridges._beds(fins, heights, summit=_CROWNS[edge-1], spur_drift=drift,
                        fin_root=.72, fin_reach=(.62,1.,1.37)[fins-1])


def _bedding(lean, weather):
    return dict(shear=(-.205,.025,.233)[lean-1], slip=(.35,1.,1.71)[weather-1])


@operator('l4.ridges')
def emit(put, form, **recipe):
    if type(form) is not str or form not in SPACES:
        raise ValueError('Expected a declared ridge form')
    validate_recipe(SPACES[form], recipe)
    weather = recipe.pop('weather')
    bedding = _bedding(recipe.pop('lean'), weather)
    parts, axes = _strata(**recipe)
    points, faces = ridges._union(*parts)
    points = ridges._weather(points, **bedding)
    chips, polygons = ridges._outcrops(points, faces, axes, weather, shear=bedding['shear'])
    put(form, points.tolist(), faces)
    put('outcrops', chips, polygons, smooth=False)
