# 曲线构件与挂接

## 工序依据

场景白模复盘中，窗肋与支架沿同一条三次曲线扫描不同的截面，花梗与水舌还随程改变半径。草、藤、花又用分枝首点做定位。把这些配方的共同计算交给 Blender 插件。曲线走势、局部密度、截面造型、交接关系及视觉验收由项目决定。

1. 按 [Studio 扫掠内核](../../plugins/blender/sweep/math_kernel.mjs) 的 `createBezierEvaluator` 逐段求 Bernstein 多项式，用 `buildArcLengthTable` 的累计弦长反查等弧长参数。反查使用全程参数，在共享端点后一小段从下一段零点继续插值，避免重复上一端点。
2. 复用 [开路径扫掠与分枝](STRUCTURE_PATHS.md) 的采样点中央差分、Wang 等人双反射标架、剖面检查与扫掠，沿用 [放样](SCULPT_FORMS.md) 的环间对应与封端。以离散路径为准，首尾方向沿相邻弦，确保换用旧配方的路径点后与原扫掠一致。
3. 复用内核 `detectSelfIntersection` 的局部推进量检查，进一步用 [放置检查](STRUCTURE_PLACEMENT.md) 的原生 BVH 复核非共顶点面。急弯局部折返报告采样段和剖面点，远端交叠报告段、剖面边或端盖。拒绝时不改半径或路径。按零起点报索引。检查只覆盖采样后的离散网格，受单精度、共面及共顶点过滤限制，无法证明连续曲线与相邻面的全局无交。
4. [薄片](STRUCTURE_SHEETS.md) 用生成中面的网格索引保存正反面对应关系，从实际封边取边界。两端三角扇的极点合并后仍可按参数网格寻址。

## 曲线接口

```python
from components.curves import curve_member, sample_curve
from structure.paths import path_anchors
from structure.sheets import sheet

p = [(0, 0, 0), (0, 1, 1), (1, 2, 1), (1, 3, 0)]
path = sample_curve(p, steps=40)
v, f, info = curve_member(p, width=[(0, .2), (1, .12)], height=.08,
                          samplingType='arcLength', twist=[(0, 0), (1, .4)],
                          normal=(1, 0, 0), return_info=True)
ends = info['positions'][[0, -1]], info['frames'][[0, -1]]
v2, f2 = curve_member(path, .03, pathType='Polyline', segments=8)
positions, frames = path_anchors(path, [.1, .3, .8], offset=[.02, -.01, 0])
a, b, grid = sheet(1, lambda t: 1-t, .01, return_info=True)
```

- `sample_curve(path, *, pathType='CubicBezier', steps=None, samplingType='parameter', resolution=None)` 返回含两端的位置数组。允许二维或三维开路径。三次曲线每段共享端点，共 3n+1 个控制点。默认全程 32n 步，给定正整数 steps 则输出 steps+1 点。Polyline 默认保留所有输入点。显式重采样等分全程，可能跨过折点。
- `parameter` 给每段相同的参数区间。`arcLength` 按累计长度等分，折线用实际段长，三次曲线用每段默认 96 份的弦长表，按插值参数回到原曲线上求值。仅三次曲线等弧长时可设 resolution，至少 2。弧长为数值近似，需按曲率和精度需求选取分辨率。
- `curve_member(path, radius=None, *, width=None, height=None, segments=None, profile=None, twist=0., normal=None, caps=True, return_info=False, ...)` 另接收上面四个采样选项，要求三维路径。截面分段、异形剖面、初始法向及封端同 sweep。radius 为原始截面的等比倍率，默认剖面是单位圆内接正十二边形。也可同时给 width 与 height，按剖面两个轴的实际包围宽高缩放，保留剖面原点。两种方式互斥。twist 为绕切向的绝对转角，单位弧度，相邻环间须小于半圈。
- 尺寸和扭转允许标量、每个输出点一个值或有序的 `[(进度, 值), ...]` 线性插值表。进度从 0 到 1 严格递增，依照所选采样方式。尺寸须处处为正。只在要求的采样点求值，不自动加环。
- 默认结果为 `(v, f)`。`return_info=True` 追加字典，positions 是各环路径点，frames 是已扭转的右手列标架，X、Y 为截面轴，Z 为路径切向，rings 为各环的顶点索引表。首末挂接取第 0 行和末行，两端均沿路径正向。每次成功记录 `l3.curve_member`，内部成功放样独立记录 `loft`。纯采样不计数。采样和放样成本随弧长表大小和网格大小线性增长，碰撞复核随候选面数变化。

## 结构辅助

- `path_anchors(parent, at, *, azimuth=0., inclination=0., offset=0., normal=None)` 返回 N 个位置及 N 个右手列标架，轴约定同 radial，局部朝向与径向偏距同 branch。at 为单个或非空一维弧长比例，后三种姿态及位移参数可逐项指定或广播标量。只建一次父路径标架与累计弦长表，保留调用顺序和重复查询。独立记录一次 `l2.path_anchors`。branch 仍仅记录自身。
- `sheet(..., return_info=True)` 追加字典。front、back 为中面采样网格到正反面顶点的二维索引表，每个极点行共享一个索引。row、column、t、u、opposite 与最终顶点逐个对应。极点保留首列，u 为 0。boundary 为正面有向边界边，与侧壁一一对应，用 opposite 可取背面。默认返回值和计数不变。

运行 `node --test test/components/curves.test.mjs test/structure/paths.test.mjs test/structure/sheets.test.mjs`。用既有内核交叉检查两种采样和转向，对照逐次分枝与批量查询、原扫掠与曲线成形、薄片极点与封边。
