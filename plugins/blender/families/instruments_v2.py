"""Independent finite design spaces for three static instruments."""
from math import radians

import numpy as np

from sculpt.trace import operator
from . import instruments as parts
from .instruments import I, O, Z
from .space import validate_recipe

SPACES = {
    'armillary': {
        'version': 2,
        'preserve': ['固定外盘直径与双面刻度。', '保留双翼、双侧弓托、极轴与日月。'],
        'axes': {
            'foot': [1, 2, 3], 'height': [1, 2, 3], 'pole': [1, 2, 3],
            'rings': [1, 2, 3], 'wings': [1, 2, 3], 'sun': [1, 2, 3],
            'sectors': [18, 30, 48],
        },
        'couplings': [
            'foot 改变钟座与珠圈半径，height 改变弓托的起势和终点，承点始终贴盘。',
            'pole 带动极轴与赤道，rings 使分环绕极轴开合，月轨随内环转动。',
            'wings 以两侧铰座为根，sun 改变日球、束圈与星芒，sectors 同步盘桥与刻度。',
        ],
        'distinctBy': ['height', 'pole', 'rings', 'wings'],
        'forbidden': [],
        'representatives': [
            dict(foot=3, height=1, pole=3, rings=1, wings=1, sun=2, sectors=48),
            dict(foot=2, height=2, pole=1, rings=3, wings=2, sun=3, sectors=18),
            dict(foot=1, height=3, pole=2, rings=2, wings=3, sun=1, sectors=30),
        ],
    },
    'casket': {
        'version': 2,
        'preserve': ['保留拱盖、四道双滚边箍、四足、双侧提环、背铰和有钥匙孔的羽翼锁牌。'],
        'axes': {
            'span': [1, 2, 3], 'rows': [3, 4, 6], 'vault': [1, 2, 3],
            'straps': [1, 2, 3], 'lock': [1, 2, 3], 'feet': [1, 2, 3],
            'staves': [7, 11, 15],
        },
        'couplings': [
            'span 定端板、提环和足位，rows 增减箱板，盖、锁扣和铰链随箱口升降。',
            'vault 改变椭圆拱高与端花，staves 同步盖板与钉距，straps 带动内箍、双滚边和背铰。',
            'lock 改盾形、销位和羽翼方向，feet 换承足剖面，箱底始终坐入足冠。',
        ],
        'distinctBy': ['span', 'rows', 'vault', 'feet'],
        'forbidden': [],
        'representatives': [
            dict(span=1, rows=3, vault=3, straps=1, lock=3, feet=2, staves=15),
            dict(span=2, rows=6, vault=2, straps=3, lock=2, feet=3, staves=11),
            dict(span=3, rows=4, vault=1, straps=2, lock=1, feet=1, staves=7),
        ],
    },
    'telescope': {
        'version': 2,
        'preserve': ['保留三段抽筒、遮光罩花饰、平行寻星镜与双臂俯仰叉。', '三脚落地并由撑杆相连。'],
        'axes': {
            'draw': [1, 2, 3], 'reach': [1, 2, 3], 'aperture': [1, 2, 3],
            'pitch': [6, 23, 40], 'splay': [1, 2, 3], 'height': [1, 2, 3],
            'sight': [1, 2, 3],
        },
        'couplings': [
            'draw 等距拉开三段抽筒和对应滚花，reach 伸长主筒，aperture 同步镜口、罩沿和花饰。',
            'pitch 绕横轴抬镜，sight 绕镜筒移寻星镜及其支柱，两镜光轴保持平行。',
            'height 升降转座和托叉，splay 改变足距，腿、撑杆与加强筋按铰接点重建。',
        ],
        'distinctBy': ['reach', 'aperture', 'pitch', 'splay'],
        'forbidden': [],
        'representatives': [
            dict(draw=3, reach=3, aperture=3, pitch=40, splay=3, height=1, sight=1),
            dict(draw=1, reach=2, aperture=2, pitch=23, splay=1, height=3, sight=2),
            dict(draw=2, reach=1, aperture=1, pitch=6, splay=2, height=2, sight=3),
        ],
    },
}

MENUS = {
    'telescope': ('draw 目镜收拢/半伸/全伸，reach 短主筒/中主筒/长主筒，aperture 小口/中口/阔口，'
                  'pitch 仰角度数，splay 窄脚/中脚/阔脚，height 矮架/中架/高架，sight 寻星镜左肩/正顶/右肩'),
    'casket': ('span 窄箱/中箱/长箱，rows 箱壁板层数，vault 扁拱/圆拱/高拱，'
               'straps 内箍靠中/均分/靠边，lock 菱锁垂羽/盾锁平羽/宽锁翘羽，'
               'feet 梨足/阶足/瓶足，staves 弧盖板数'),
    'armillary': ('foot 窄钟座/中座/阔座，height 低托/中托/高托，pole 斜轴/中轴倾角/近竖轴，'
                  'rings 浅开/错开/侧立，wings 垂翼/展翼/扬翼，sun 小日/中日/大日，sectors 盘桥分区数'),
}


def _armillary(add, foot, height, pole, rings, wings, sun, sectors):
    center = Z * (2.18, 2.60, 3.12)[height-1]
    parts._pedestal(add, center, radius=(.86, 1., 1.28)[foot-1],
                    plume=radians((-43, 0, 36)[wings-1]))
    parts._meridian(add, center, sectors)
    parts._orrery(add, center, sectors, radians((22, 51, 74)[pole-1]),
                  planes=((.44, -.36), (.98, -.80), (1.39, -1.18))[rings-1],
                  sun=(.68, 1., 1.33)[sun-1])


def _step_foot(add, suffix, p):
    add('Step foot '+suffix, parts.brick(.196, .196, .047, .038), p+Z*.047, I, False)
    add('Step waist '+suffix, parts.brick(.135, .135, .085, .024), p+Z*.161, I, False)
    add('Step crown '+suffix, parts.brick(.187, .187, .041, .032), p+Z*.258, I, False)


def _turned_foot(add, suffix, p):
    profile = [(0,0),(.122,0),(.153,.027),(.153,.072),(.104,.104),
               (.092,.128),(.074,.194),(.095,.263),(.15,.307),
               (.172,.361),(.159,.414),(.135,.462),(0,.462)]
    add('Vase foot '+suffix, parts.turn(profile, 48), p)
    add('Vase bead '+suffix, parts.piping(.104,.021,.026,48), p+Z*.119)
    add('Vase crown '+suffix, parts.piping(.154,.026,.022,48), p+Z*.416)


def _raised(add, lift):
    def mounted(name, mesh, pos=O, rot=I, smooth=True):
        add(name, mesh, pos+Z*lift, rot, smooth)
    return mounted


def _casket(add, span, rows, vault, straps, lock, feet, staves):
    # Reserve an end hoop and a central keeper before dividing the usable span.
    dx = (-.33, 0., .59)[span-1]
    rise = (.63, 1., 1.32)[vault-1]
    strap = .56 + (1.59 + dx - .90)*(.16, .55, .94)[straps-1]
    lift = (0., .128, .291)[feet-1]
    foot = (parts._pear_foot, _step_foot, _turned_foot)[feet-1]

    mounted = _raised(add, lift)

    def support(put, suffix, p):
        foot(add, suffix, p)

    parts._coffer(mounted, dx=dx, rows=rows, strap=strap, footwork=support)
    parts._vault(mounted, rise, staves, dx=dx, rows=rows, strap=strap)
    shield, pin, plume = (
        ([(-.255,.046),(0,-.40),(.255,.046),(0,.31)], .187, -38),
        (None, .234, 0),
        ([(-.39,.16),(-.365,-.10),(-.155,-.314),(.155,-.314),
          (.365,-.10),(.39,.16),(.21,.286),(-.21,.286)], .311, 15),
    )[lock-1]
    parts._keeper(mounted, rise, rows=rows, shield=shield, pin=pin, plume=radians(plume))


def _telescope(add, draw, reach, aperture, pitch, splay, height, sight):
    lift = (-.36, 0., .68)[height-1]
    mounted = _raised(add, lift)
    pivot = Z*2.73
    parts._tripod(add, 72, splay=(.74, 1.086, 1.57)[splay-1], lift=lift)
    parts._fork(mounted, pivot, 48)
    parts._optics(mounted, pivot, radians(pitch), draw=(-.142, 0., .22)[draw-1],
                  reach=(-.41, 0., .82)[reach-1], aperture=(.84, 1., 1.34)[aperture-1],
                  sight=radians((-34, 0, 34)[sight-1]) - np.arctan2(.214, .49))


_BUILDERS = {'armillary': _armillary, 'casket': _casket, 'telescope': _telescope}


@operator('l4.instruments')
def emit(put, form, **recipe):
    if type(form) is not str or form not in SPACES:
        raise ValueError('Unknown instrument form')
    validate_recipe(SPACES[form], recipe)

    def add(name, mesh, pos=O, rot=I, smooth=True):
        vertices, faces = mesh
        put(name, np.asarray(vertices) @ rot.T + pos, faces, smooth=smooth)

    _BUILDERS[form](add, **recipe)
