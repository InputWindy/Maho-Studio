# 局部弯曲、扭转、渐缩与剪切

## 方法与生产边界

采用 [Barr 的参数化空间变形](https://authors.library.caltech.edu/records/99pd2-73028)，将轴向坐标映射为局部截面的姿态和尺度。区域外的延续参考 [Blender Simple Deform 的 axis_limit 与 simpleDeform_bend](https://github.com/blender/blender/blob/v4.5.0/source/blender/modifiers/intern/MOD_simpledeform.cc)。剪切用标准仿射变换，沿轴行进一个区域长度时横移指定距离。这里用实际长度定义区域，遮罩作用在变形参数上。调用只生成新坐标，不依赖场景、修改器、材质或文件。

对应[五类实作复盘](SCULPT_OPERATORS.md)中的四处操作。

- 遗迹的 Piece.stone 在切角底环上方放置缩小的顶环。先渐缩，再由项目单独加破损高度，避免各角高度改变顶环比例。
- 银脊山的 _shear 在局部坐标下错移岩层。这里只提取线性横移与保护权重，断层函数、多方向叠加和支座选取留在项目。
- 草叶 blade 的直轴截面先扭转、再弯曲。固定弯曲平面且倾角随弧长线性变化时，可用圆弧精确积分。变曲率与方位转动仍需原来的路径积分。
- 花冠 _corolla 用行号控制二次转角。若行高不等距，可将整个点集置于区域终点之后，直接传行参数的平方作为扭转遮罩。截面设计仍由主创决定。

## 接口

`sculpt.deform` 的四个函数都接受实数坐标 `points[..., 3]`，包括单点、点集、网格顶点与多排截面。输出为同形的独立 float64 数组，顺序保持。每次调用按输入的当前坐标重新计算区域。网格连接、法线更新、翻面与自交检查由调用方负责。

共同关键字为 `origin=(0,0,0)`、`axis=(0,0,1)`、`region=(0,1)`、`mask=1`。轴会归一化。用点相对原点的有符号轴向投影 s 和区间 [a,b] 计算 t = clip((s−a)/(b−a), 0, 1)。遮罩 m 取 [0,1] 内可广播到点数组去掉末维后形状的权重，如每行一个权重用 `(行数,1)`。区域前固定，区域后保持末态。弯曲和剪切另接收 `direction=(1,0,0)`，其垂直于轴的分量归一化后为正方向。

| 调用 | 作用 |
| --- | --- |
| `bend(points, angle, **options)` | 截面随切线转过 angle·m·t 弧度。区域后的轴线沿终点切线延伸 |
| `twist(points, angle, **options)` | 按右手定则绕轴旋转 angle·m·t 弧度，保持半径 |
| `taper(points, scale, **options)` | 径向比例为 1 + (scale−1)·m·t。允许 scale 为零，此时满权重末环收至轴上，需另行合并重合顶点 |
| `shear(points, distance, **options)` | 沿指定横向平移 distance·m·t，保留轴向坐标 |

弯曲区内令 d 为自起点起的轴向距离，θ 为局部转角。轴线上横向与轴向的行程分别为 d·(1−cos θ)/θ 和 d·sin θ/θ。实现用半角公式消除小角度相减损失，零角取解析极限。恒定遮罩时中心线切向量的长度恒为 1，连续弧长保持，离散折线的弦长会更短。截面内外侧会压缩或伸展，半径达到曲率半径时可能折叠。变化的遮罩可使各点独立变形，不保证整条脊线等长或截面刚性。

拒绝非有限量、错误形状、空方向或与轴平行的方向、零轴、非递增区间、负比例和越界遮罩。时间和额外空间均随点数线性增长。

## 最小示例

在仓库根目录的 Blender 4.5.13 Python 环境中执行。

```python
import sys
from pathlib import Path
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path('plugins/blender').resolve()))
from sculpt.deform import bend, shear, taper, twist
from sculpt.trace import measure

strip = np.array([[[-.1, 0, z], [.1, 0, z]] for z in np.linspace(0, 1, 11)])
with measure() as counts:
    shaped = taper(strip, .6)
    shifted = shear(shaped, .05, direction=(0, 1, 0))
    rolled = twist(shifted, np.pi/4, mask=np.linspace(0, 1, 11)[:, None])
    curved = bend(rolled, np.pi/2, region=(.2, 1))
print(curved.shape, counts)
```

设置 MAHO_BLENDER_DIR 后执行 `node --test test/sculpt/deform.test.mjs`。回归使用制作源码的几何对照与解析解，不读取历史工程，不评判美术质量。
