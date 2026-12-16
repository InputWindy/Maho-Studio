"""Prototype design for the double-sided pierced dial, shared with production."""

DIAL_SPACE = {
    'version': 1,
    'preserve': [
        '固定外径，通体连成一个闭壳。',
        '双面保留凸缘、雕边和围绕圆心的放射节律。',
    ],
    'axes': {
        'petals': [6, 8, 10, 12, 16],
        'motif': ['lancet', 'lotus', 'ogee', 'kite'],
        'heart': ['star', 'eye', 'sun'],
        'accent': ['drop', 'pearl', 'none'],
        'fullness': [1, 2, 3],
    },
    'couplings': [
        'petals 决定扇区角距，motif 选主孔轮廓，fullness 在扇区内调节主孔宽度。',
        'accent 随主瓣间隙排布，none 时保留实面。',
        'heart 决定中心构造，双面雕边随实际开口轮廓变化。',
    ],
    'distinctBy': ['petals', 'motif'],
    'forbidden': [],
    'representatives': [
        dict(petals=6, motif='lancet', heart='star', accent='drop', fullness=3),
        dict(petals=8, motif='lotus', heart='eye', accent='pearl', fullness=2),
        dict(petals=10, motif='ogee', heart='sun', accent='none', fullness=1),
        dict(petals=12, motif='kite', heart='star', accent='pearl', fullness=2),
        dict(petals=16, motif='ogee', heart='sun', accent='drop', fullness=3),
    ],
}
