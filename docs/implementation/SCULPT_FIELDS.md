# 局部场与三角形方向保护

[五类实作复盘](SCULPT_OPERATORS.md)列出原件与制作边界。这里保留蓝晶湾的方向波、银脊山的平滑支座遮罩和局部回溯、常春藤的横向脊线。资产只用于复核。调用只计算数组，不依赖外部工程、材质、场景或随机状态。坐标系、尺度、波谱和截面由项目选择。

## 调用

将 `plugins/blender` 加入 Blender 的模块搜索路径。以同一坐标系内的三点为例，第一点受保护，另外两点沿单位法线移动。

```python
import numpy as np
from sculpt.fields import displace, falloff, guard, ridge, wave
from sculpt.trace import measure

p = np.array([[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]])
with measure() as counts:
    mask = falloff(np.linalg.norm(p - p[0], axis=-1), .1, .9)
    height = wave(.1, .03, points=p, direction=(1, 1, 0), wavelength=3.)
    height += ridge(p[:, 0], .4, -.01)
    candidate = displace(p, (0, 0, 1), height, mask)
    result = guard(p, candidate, [[0, 1, 2]])
```

`measure()` 只统计当前作用域内成功返回的调用，嵌套块单独计数，异常退出后恢复外层。上例每个算子各记一次，计数与植物工具分开。调用次数不能证明节约时间或艺术达标。

## 数值约定与适用范围

输入非空、实数且有限。场按 NumPy 广播，坐标最后一维为向量，标量场不另加尾维。保留输入，使用双精度计算。非法形状或参数抛出 `ValueError`。坐标与波长使用相同单位，相位为弧度。

| 接口 | 来源与含义 |
| --- | --- |
| `falloff(distance, start, end)` | 银脊山 `silver/Source/ridge.py::_mobility`。要求 start < end。归一化距离截到 [0,1]，返回三次 Hermite 函数 t²(3−2t)。支点半径内为 0，过渡带以外为 1。对各支点结果取逐点最小值与原作先取最小再平滑等价，空支点集用全 1。反向衰减取 1 减去结果。 |
| `wave(phase=0., amplitude=1., *, points=None, direction=None, wavelength=None, envelope=1.)` | 蓝晶湾 `azurite/Source/tide.py::_wavefield` 与常春藤 `ivy/Source/blade.py::_blade`。基本式为 amplitude × envelope × sin(phase)。投影参数三个同时提供时，相位加上 2π × 点在单位方向上的投影 / 正波长。支持二维或三维非零方向。相位与包络可逐点调制，多波列由项目求和。 |
| `ridge(offset, width, height=1.)` | 常春藤 `ivy/Source/tissue.py::_bell`、`ridges` 与 `blade.py::_blade`。局部横向偏距产生 height × exp(−(offset / width)²)。width 为正，代表峰高降至 1/e 的距离。height 负值刻沟。钟形尾部无硬截断。 |
| `displace(points, direction, distance, mask=1.)` | 银脊山 `_shear`、`_etch`。三维点加 direction × distance × mask。遮罩须在 [0,1]。保留方向长度，允许逐点传入削弱过的平滑法线或零向量。若 distance 要表示实际长度，传单位方向。 |
| `guard(points, candidate, triangles, *, min_ratio=.28, max_steps=15)` | 银脊山 `_etch` 的局部折半回溯。两组同序 N×3 坐标与非空 M×3 整数索引。原面必须非退化。min_ratio 在 (0,1]，max_steps 为非负整数。默认值复现原作首次检查和至多 15 次折半后的检查。 |

设原三角形两边叉积为 B，候选为 A。要求 A·B ≥ min_ratio × B·B，即沿原法向投影的有向面积保持足够比例。每轮只把失败面涉及的顶点向原位折半一次，重新检查所有面，包括共享顶点的邻面。预算耗尽仍失败就抛出异常。传 0 步时只检验候选。该判断针对小幅局部变形。大角度刚体旋转也可能触发回退。它不验证全局自交、水密性、装配、连续运动路径或写入较低精度网格后的状态。应在最终精度与实际三角剖分下重新验收。

## 复验

指定已批准的 Blender 4.5.13 后运行 `node --test test/sculpt/fields.test.mjs`。测试在原生解释器内用独立公式复算波列、支点和叶脉样点，并核对局部回溯、异常与作用域。它不重建原资产。

蓝晶湾原网格使用单精度，在投影和波列累加时均有舍入。首次直接比较 625 个原网格样点的九列合波，双精度投影与原结果最大相差约 6.96×10⁻⁷ 米。回归分开检查原单精度相位输入与双精度方向投影，不保证跨精度逐位重现。
