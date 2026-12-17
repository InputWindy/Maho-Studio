# Blender 表面 L2 组合

从[美术标准资产](../../art/standards/README.md)的制作复盘提炼。星潮和星衡把不同尺度的定向纹理与反射、凹凸对齐。银脊山用投射适配陡坡，蓝晶湾的白沫取决于重算的接触距离。常春藤沿同一展开参数生成组织和透光分布。门楼的冷暖用 Gooch 式法线点积重映射，排线沿用按明暗组织笔触的方法。调用方决定各阶画几层和何时断笔。噪声、凹凸和光学由原生节点求值。

## 接口

从 `surface.layers` 导入。下列函数均以 `surface.graph.Graph` 实例 g 为首参，表中省略。各场为本图输出插口或数值，颜色为线性 RGB(A)。同一计算内的坐标、方向、法线必须同空间，方向和法线处处非零。遮罩、粗糙度和权重字段按 0–1 供值。静态范围错误会拒绝。节点插口仅能在构图时检查类型和归属。调用方负责确认几何上确有属性和 UV，检查动态值域并在建图失败时弃用候选材质。

| 调用 | 返回和条件 |
| --- | --- |
| `multiscale(v, bands, *, detail=2, roughness=.5)` | 按至少两组不同正频率的 `(scale, weight)` 正权归一相加，返回噪声标量。 |
| `palette(field, stops, *, interpolation='LINEAR', base=None, coverage=None)` | 递增的 `(位置,色)` 映射到色带。可同时给底色及覆盖率加一层颜色。 |
| `directional(v, direction, *, scale, stretch, detail=2, roughness=.5, distortion=0)` | 沿 direction 伸长 stretch 倍后得到的噪声标量。方向场随位置变化时应由调用方先展开连续纹理坐标。 |
| `project(v, sample, *, plane='XY', normal=None, sharpness=1)` | 对 XY、XZ、YZ 或 TRIPLANAR 采样。`sample(uv0)` 接收投影后的三维插口，第三分量为零，返回同型标量或颜色插口。三平面要求法线，按对应轴绝对值的正幂归一混合，不负责切线法线贴图重定向。 |
| `broken_mask(mask, noise, *, amount, threshold=.5, softness=.1, gate=1)` | 噪声围绕 .5 扰动阈值，按完整过渡宽度 softness 平滑过渡，乘保护遮罩 gate。 |
| `microfacet(height, *, roughness, strength, distance, normal=None)` | 返回 `(粗糙度,法线)`。同一高度场从谷到峰插值粗糙度二元组，同时驱动 Bump，distance 为场景单位。 |
| `edge(distance, *, inner, outer)` | 与距离同单位，inner 到 outer 由 1 平滑降至 0。允许有符号距离。依赖实际边距、接触距离属性或直接计算的距离场，形体或相对位置改变后须重新计算。 |
| `growth(along, across, *, spacing, slope, width)` | 返回 `(坐标,主脉,侧脉,边缘坐标)`。须提供根尖 0–1 和横向 −1 至 1 的展开标量，输出坐标为 (横向,根尖,0)。主脉在中轴，侧脉沿绝对横向按 slope 偏移，在根尖轴上每 spacing 重复。width 是各轴衰减半径。边缘坐标为绝对横向。 |
| `gooch(normal, light, stops, *, interpolation='CONSTANT')` | 从背光到迎光对点积重映射后按色带分阶，返回颜色。传入指向光源的方向，遮挡与多灯组合由调用方处理。 |
| `hatch(v, across, pigment, *, frequency, width, dryness, softness=.05, phase=0)` | across 垂直于笔触，frequency 为单位长度周期数，width、softness 与 phase 以周期为单位。按 pigment 高值区留墨，dryness 为干笔强度，返回覆盖遮罩。 |
| `coating(base, layers)` | 返回由底至顶按 `(覆盖率,shader)` 叠加的着色器。每层定义覆盖区的完整材质，清漆反射由该层 Principled 的 Coat 输入控制。 |
| `thin(base, color, *, weight, normal=None)` | 返回表面与 Translucent 按透光权重混合的着色器。用于薄片漫透射，不计算厚介质光程。 |

每次成功构图由 `sculpt.trace.measure()` 以 `mat.l2.函数名` 计一次，内部 L1 调用另计。单平面采样回调执行一次，三平面三次。回调只组合本图节点。计数不代表像素执行量。

## 示例与检查

```python
import bpy
from surface.graph import Graph
from surface import layers as L

g = Graph(bpy.data.materials.new('Study'))
grain = L.directional(g, g.coord(), (0, 1, 0), scale=12, stretch=6)
color = L.palette(g, grain, [(.25, (.1, .04, .01)), (.75, (.55, .3, .12))])
rough, normal = L.microfacet(g, grain, roughness=(.55, .3), strength=.2, distance=.002)
g.output(g.principled(color, roughness=rough, normal=normal))
```

将 `plugins/blender` 加入 Python 搜索路径。设置 `MAHO_BLENDER_DIR` 后运行 `node --test test/surface/operators.test.mjs`。Blender 4.5.13 在独立场景中用 Cycles 渲染十二块试片，回读线性 EXR 验证输出，并检查各函数拒绝无效输入。试片只验证计算语义。
