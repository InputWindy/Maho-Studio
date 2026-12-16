"""Finite controls for paired lancets and fractured fanlights."""
from sculpt.trace import operator

from . import tracery
from .space import validate_recipe


def _space(preserve, axes, couplings, distinct, samples):
    return {
        'version': 2,
        'preserve': preserve,
        'axes': {key: [1, 2, 3] for key in axes},
        'couplings': couplings,
        'distinctBy': distinct,
        'forbidden': [],
        'representatives': [dict(zip(axes, values, strict=True)) for values in samples],
    }


SPACES = {
    'twin': _space(
        ['双联尖拱和三座柱脚。', '冠花、两翼百合孔和双面雕边，共用一个闭壳。'],
        ['height', 'spire', 'divisions', 'cusp', 'petals', 'fullness'],
        ['height 延长柱身与直窗，柱头、拱肩和冠花整体跟随，柱脚不动。',
         'spire 调整两侧拱线在尖顶的切向，焰尖另开滴孔。cusp 重画双窗肩部的收腰。',
         'divisions 沿直窗等距分格，每个横档均有双面压边。',
         'petals 控制冠花及间插菱饰数，fullness 在各自扇区内改变瓣宽。'],
        ['height', 'spire', 'divisions', 'cusp'],
        [(1, 1, 3, 3, 2, 1), (2, 3, 2, 1, 3, 3), (3, 2, 1, 2, 1, 2)]),
    'broken': _space(
        ['下沿折断，残余拱圈和扇骨连成单个闭壳。', '双面雕边及扇心冠饰。'],
        ['fracture', 'rays', 'motif', 'accent', 'fullness'],
        ['fracture 改变残存弧长与断口走向，双面拱圈端帽及首孔随断口收退。',
         'rays 在残存弧内重分角距，末扇骨到下沿留出固定比例的扇区。',
         'motif 重画主孔，fullness 按角距改变孔宽及扇骨粗细，accent 位于相邻两孔的角平分线上。'],
        ['fracture', 'rays', 'motif', 'accent'],
        [(1, 1, 2, 3, 2), (2, 2, 3, 2, 1), (3, 3, 1, 1, 3)]),
}

MENUS = {
    'twin': 'height 柱矮/中/高，spire 缓尖/直尖/焰尖，divisions 双窗各一/二/三格，'
            'cusp 窗肩顺弧/浅收腰/深收腰，petals 冠花三/四/五瓣，fullness 瓣窄/中/宽',
    'broken': 'fracture 断口低缺/斜断/深折，rays 主孔六/七/八，motif 尖叶/圆瓣/菱格，'
              'accent 间插滴孔/珠孔/留实，fullness 主孔窄/中/宽',
}


def _twin(stone, height, spire, divisions, cusp, petals, fullness):
    tracery.twin(stone, petals, (.55, .78, 1)[fullness-1], lift=(-.76, 0, 1.04)[height-1],
                 spire=spire, divisions=divisions, cusp=cusp)


def _broken(stone, fracture, rays, motif, accent, fullness):
    # The two cuts preserve the decorated sill. The upper teeth stop short of
    # the cap return on both faces, including its irregular back edge.
    loss, cut = (
        (-.20, [(-2.678,-.239),(1.48,-.239),(1.548,-.126),(1.791,-.154),
                (1.952,-.047),(1.85,.062),(2.054,.163),(2.252,.11),
                (2.431,.224),(2.511,.151)]),
        (0, None),
        (.41, [(-2.678,-.239),(.952,-.239),(1.044,-.054),(.886,.123),
               (.721,.097),(.539,.282),(.68,.421),(.926,.407),
               (1.156,.768),(1.025,.885),(1.267,1.017),(1.42,.981),
               (1.514,1.223),(1.765,1.342),(1.737,1.483),(1.882,1.525)]),
    )[fracture-1]
    tracery.broken(stone, rays, (.63, .815, 1)[fullness-1], loss=loss, fracture=cut,
                   motif=motif, accent=accent)


@operator('l4.tracery')
def emit(put, form, **recipe):
    if type(form) is not str or form not in SPACES:
        raise ValueError('Expected a declared tracery form')
    validate_recipe(SPACES[form], recipe)
    stone = tracery.Stone()
    dict(twin=_twin, broken=_broken)[form](stone, **recipe)
    tracery.erect(put, form, stone, 1.)
