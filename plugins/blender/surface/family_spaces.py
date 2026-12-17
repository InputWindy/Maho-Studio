"""Finite surface controls independent of the geometry recipes and Blender."""


def _space(axes, preserve, couplings):
    return {
        'version': 1,
        'preserve': preserve,
        'axes': {name: [0, 1, 2] for name in axes},
        'couplings': couplings,
        'distinctBy': axes[:4],
        'forbidden': [],
        'representatives': [dict.fromkeys(axes, level) for level in (0, 1, 2)],
    }


SPACES = {
    'casket': _space(
        ['wood', 'glaze', 'star', 'metal', 'grain', 'jewel'],
        ['保留主釉色、原部件和几何。星纹在箍带滚边内且位于钉间，锁孔保留暗部。'],
        ['wood 和 grain 同时影响盖板、箱板与端板。glaze 联动釉面和箍带。',
         'star 依铆钉分段，metal 联动星纹、锁牌镶边和其他金属件。jewel 只改晶石。']),
    'rosette': _space(
        ['throat', 'rim', 'leaf', 'silk', 'vein', 'pollen'],
        ['保留主花色、原部件和几何。瓣片保留正背层次，花苞沿经线分瓣。'],
        ['throat、rim 和 silk 沿三轮花瓣的组织坐标变化。',
         'leaf 联动绿色组织，vein 调节叶脉，pollen 调节花粉。']),
}

PALETTES = {
    'casket': ('Azure', 'Jade', 'Claret', 'Pearl'),
    'rosette': ('iris', 'frost', 'peach', 'pearl'),
}

MENUS = {
    'casket': ('wood 木色深胡桃/栗木/蜜橡，glaze 釉明度深/中/浅，star 星纹形态细长星/菱星/阔菱，'
               'metal 金属光泽哑光/缎光/亮光，grain 木纹粗/中/细，jewel 晶石紫晶/碧玺/琥珀'),
    'rosette': ('throat 花心深色范围窄/中/宽，rim 花缘宽度窄/中/宽，leaf 叶色冷青绿/青绿/暖黄绿，'
                'silk 花瓣丝纹稀疏/中/密集，vein 叶脉弱/中/强，pollen 花粉稀薄/中/浓密'),
}
