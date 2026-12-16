# 开路径扫掠与分枝

[工序复盘](STRUCTURE_OPERATORS.md)中的枝干、花丝与拱券都沿路径排布截面。逐段重新选世界轴会在竖直段或反弯处翻转。沿用 [Studio 扫掠内核](../../plugins/blender/sweep/math_kernel.mjs) 的开折线路径切线、累计弦长反查与 Wang 等人 2008 年双反射法（算法 1）。每步先以弦向量作法向反射上一帧的法向与切向，再以目标切向和反射后切向之差作法向反射，最后正交化。全程无需曲率。环间拓扑与端盖交给 [loft](SCULPT_FORMS.md)。

## 调用

将 `plugins/blender` 放在 Python 搜索路径中。两项均以输入坐标系为准，长度单位一致，角度用弧度。路径为至少两个有限三维点的开折线。端点切向沿邻弦，内点切向从前一点指向后一点。可指定初始 `normal`，投影到首截面；省略时沿用内核，以正 Z 为先，切向与正 Z 点积绝对值超过 0.99 时改用正 Y。副法向为切向叉乘法向。

- `sweep(path, radius, *, segments=None, profile=None, twist=0., normal=None, caps=True)` 返回可交给 `mesh.from_pydata` 的顶点与面。默认用正十二边形，指定 `segments` 至少三边。也可改给 `profile`，按法向、副法向提供至少三个二维点，不重复首点。两种指定方式互斥。正值 `radius` 乘以剖面坐标，`twist` 为各环绕切向的绝对转角，均可为标量或每个路径点一个数。正转从法向转向副法向。开口时侧面沿用剖面绕序，逆时针朝外。
- `branch(parent, local, *, at, azimuth=0., inclination=0., offset=0., normal=None)` 返回子路径世界点列表，可再作父路径或直接扫掠。`at` 在 [0, 1] 内，按父路径总弧长比例定位。恰在节点沿用该点标架，段内按弦线性定位，取弦切向并从左端双反射传递。方位角从法向转向副法向。子路径首点平移至锚点再沿方位偏移 `offset`，其余点保留相对首点的形状和距离。局部 Z 起始朝父切向，X 朝方位，Y 为 Z 叉乘 X，再绕 Y 正转倾角使 Z 倾向方位。径向偏移是实际距离，可带符号，调用方按需要计算嵌入量。

```python
from math import pi
from structure.paths import branch, sweep

stem = [(0, 0, 0), (0, 0, 2), (.3, 0, 3)]
shoot = branch(stem, [(0, 0, 0), (0, 0, .6), (.1, .2, 1)],
               at=.45, inclination=pi/3, offset=.04, normal=(1, 0, 0))
vertices, faces = sweep(shoot, [.08, .05, .01], segments=8)

arch = [(-2, 0, 0), (-1.4, 0, 1.4), (0, 0, 2), (1.4, 0, 1.4), (2, 0, 0)]
stone = [(-1, -.5), (1, -.5), (1, .5), (-1, .5)]
vertices, faces = sweep(arch, .14, profile=stone, normal=(0, 1, 0))
```

## 边界与验证

重复相邻点、闭合路径、原地折返、退化初始方向与非有限参数均拒绝。分枝后再核对一次路径，拒绝平移到大坐标后浮点精度不足造成的点重合。异形剖面先检查重合与折返，再按边的轴对齐包围盒筛选非相邻边，用内核 `segmentsCross2d` 的方向判别检查相交及接触。扫掠还遵循放样的面积、转角和退化三角形检查。

项目负责采样密度与全局自交复核。分枝不推断父路径的扭转与半径，不焊接网格。折点两侧弦方向不同，若需连续朝向，先采样光顺路径。需曲线细分、闭合修正或完整扫掠诊断时使用原内核。

运行 `node --test test/structure/paths.test.mjs`，在 Blender 中对照原内核方向，检查枝条、拱券的尺寸与拓扑、递归接入和非法输入。`sculpt.trace.measure` 对一次成功扫掠记录一次 `l2.sweep` 和一次 `loft`，分枝只记录一次 `l2.branch`。
