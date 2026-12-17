# Blender 表面 L3 · 点坐标

生产中，平板和拱板上的纹样需要跨不等间距的分段连续过渡。成对曲面和扭转环面又要随原拓扑展开。前者用局部正交投影、椭圆的参数角与分段线性插值，后者按建模时的参数网格恢复坐标，以正余弦消除周期接缝。调用方决定方向、采样规格和纹样，不推测语义。

```python
from math import pi
from surface import charts as C

# 每组示例使用各自的原始 Mesh，属性通过 g.attribute('...') 读取。
z = C.project(panel, (0, 0, 1))
C.write(panel, {'Along': C.unit(z), 'Pitch': C.segments(z, stations)})
a = C.angle(arch, (0, depth, 0), (0, 0, rise), origin=(0, 0, base), center=pi/2)
C.write(arch, {'Pitch': C.segments(a, [0, pi]), 'Periods': periods})
t, u, back = C.sheet(sheet, rows, cols, tip=True)
C.write(sheet, {'Along': t, 'Across': u, 'Back': back})
t, x, y = C.rings(shell, rows, cols)
C.write(shell, {'Along': t, 'Cos': x, 'Sin': y})
```

各函数名为 `mat.l3.` 后的计量名。只计成功执行的调用。坐标按原始顶点顺序返回列表，均限物体局部空间。

- `project(mesh, axis, *, origin=(0,0,0))` 返回沿轴的有符号距离，自动归一方向。两个方向分别调用即可作平面投影。
- `angle(mesh, u, v, *, origin, center=0)` 从半轴向量 u 到 v 为正向，二者非零正交。返回以 center 为中心、左闭右开的 2π 弧度区间内的参数角。它不度量弧长。切线位于 center ± π，应落在曲面之外。上半弧取 π/2，下半弧取 −π/2，端点即使略跨基线也保持连续。轴心点无角度，拒绝。
- `unit(values)` 按最小最大值映射至 0–1，拒绝常量。`segments(values, knots)` 把至少两个严格递增的分界值映射为连续整数 0、1、…，区间外沿首末段线性延伸。
- `sheet(mesh, rows, cols, *, tip=False)` 要求两层完整行优先四边形网格，行列至少为 2，四周用对应边封合。tip 表示每层末行后另有一个三角扇尖点。返回纵向 0–1、横向 −1 至 1、层号 0 或 1。尖点横向为 0。
- `rings(mesh, rows, cols)` 要求起点、rows 圈、终点，圈间为闭合四边形带，两端为三角扇，每圈至少 3 点。纵向按两极连线投影，极点取 0 和 1。其余两场为每圈从第一个点起按序等分的余弦、正弦，极点均为 0。两类网格均检查顶点数、边和面连接。行列语义和方向仍由建模方确认。
- 只有 `write(mesh, fields)` 修改原网格，所有共用该网格的物件都会受影响。传名称到逐点数列或常数的字典，或名称和值的配对序列。整批预检长度、有限浮点数、公开名称和冲突，以 FLOAT / POINT 写入。失败撤销本批新增项。重算请使用干净的候选网格。

原生回归见 `test/surface/charts.py`，执行 `node --test test/surface/operators.test.mjs`。
