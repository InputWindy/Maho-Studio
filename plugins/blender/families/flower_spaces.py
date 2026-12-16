"""Finite organ and growth controls for the three flowering habits."""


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
    'rosette': _space(
        ['三轮错位卷边花瓣、双圈雄蕊和侧枝螺旋苞。', '茎根固定，叶柄与叶脉连续。'],
        ['height', 'sway', 'bloom', 'opening', 'petals', 'spur', 'leafLength', 'leafShape'],
        ['height 和 sway 重画主茎，花托与各级叶柄取实际茎节。',
         'bloom 同步缩放花冠、萼与蕊。opening 控制三轮瓣的仰角和反卷，petals 变更瓣数时按角距分配瓣宽。',
         'spur 从主茎分叉点展开，苞头与侧叶跟随新枝。leafLength 作用于主茎叶，leafShape 联动叶宽和弯曲。'],
        ['height', 'sway', 'bloom', 'opening'],
        [(1, 3, 2, 1, 3, 2, 1, 2), (2, 1, 1, 3, 2, 3, 3, 1), (3, 2, 3, 2, 1, 1, 2, 3)]),
    'bells': _space(
        ['同根高低双拱，各带顶苞。', '铃身双壁、六裂翻边、外露花柱与交错悬梗。'],
        ['rise', 'span', 'tier', 'bells', 'bloom', 'flare', 'leafLength', 'leafShape'],
        ['rise 抬升双拱，tier 控制副拱落差，span 改变外伸幅度，增铃时延长承花弧段。',
         '悬梗、苞与苞片取实际弧上位置，bloom 控制铃身与蕊的递减尺度，flare 同步展收口沿内外壁。',
         'leafLength 控制根生叶长，leafShape 联动叶宽和外弯。'],
        ['rise', 'span', 'tier', 'bells'],
        [(1, 3, 2, 1, 3, 2, 1, 3), (2, 1, 3, 2, 2, 3, 2, 1), (3, 2, 1, 3, 1, 1, 3, 2)]),
    'raceme': _space(
        ['蝶形旗瓣、双翼和龙骨瓣，交替侧生。', '下开上苞，顶苞沿穗轴末端生长。'],
        ['height', 'sway', 'florets', 'reach', 'bloom', 'wings', 'leafLength', 'leafShape'],
        ['height 和 sway 重画穗轴，florets 增加时延长穗轴，节间向顶端缩短。',
         'reach 改变侧梗伸展，bloom 同步控制花径、花苞与梗粗，wings 按花龄改变瓣片倾角和弯曲。',
         '每对花梗与苞片共用穗节点。leafLength 控制基叶长，leafShape 联动叶宽和弯曲。'],
        ['height', 'sway', 'florets', 'reach'],
        [(1, 2, 1, 3, 3, 2, 2, 3), (2, 3, 2, 1, 2, 1, 3, 1), (3, 1, 3, 2, 1, 3, 1, 2)]),
}

MENUS = {
    'rosette': 'height 茎矮/中/高，sway 近直/偏弯/大弯，bloom 花冠小/中/大，opening 抱合/半展/盛开，'
               'petals 外轮六/八/十瓣，spur 侧苞高举/斜伸/低展，leafLength 短/中/长，leafShape 细立/舒展/宽垂',
    'bells': 'rise 拱低/中/高，span 收窄/平展/宽展，tier 双拱近齐/错落/悬殊，bells 每拱三/四/五铃，'
             'bloom 铃小/中/大，flare 收口/微翻/外撇，leafLength 短/中/长，leafShape 细立/舒展/宽垂',
    'raceme': 'height 穗矮/中/高，sway 左垂/微弯/右挑，florets 六/八/十侧花位，reach 贴轴/斜出/长伸，'
              'bloom 花小/中/大，wings 合翼/半展/展翅，leafLength 短/中/长，leafShape 细立/舒展/宽垂',
}
