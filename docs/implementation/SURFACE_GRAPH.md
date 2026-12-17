# L1 · 可编辑材质图

延续星潮窗与子午星衡的噪声、色阶和微表面做法，将常春藤的表面坐标、蓝水的距离场和门楼的受光方向留给配方。采用 Blender 4.5.13 的 Shader Node Tree 和 Cycles 内置闭包。节点身份、可用插口和枚举以安装版本 RNA 为准。所有计算都在原生节点中完成，项目持有材质、贴图、单位、色彩空间、物体绑定和保存路径。

将 `plugins/blender` 加入模块搜索路径后，在 Blender 中运行。

```python
import bpy
from sculpt.trace import measure
from surface import Graph

mat = bpy.data.materials.new("Sample")
with measure() as counts:
    g = Graph(mat)
    field = g.noise(g.coord("Object"), scale=12)
    color = g.ramp(field, [(0, (.12, .08, .06)), (1, (.46, .32, .21))])
    normal = g.bump(field, strength=.2, distance=.001)
    shader = g.principled(color, normal=normal, **{"Coat Weight": .3})
    g.output(shader)
```

上例同一噪声同时驱动底色和高度。每个成功调用在当前作用域记一次 `mat.l1.<方法名>`。构造器和输入检查不计数。调用量只度量构图工作。多个部件共享材料时，使用次数、着色耗时和 token 另行记录。

## 构图规则

`Graph(mat)` 启用节点并保留已有节点树。首次为全新材质启用节点时移除自动模板。新建节点从左至右按依赖排布。各方法返回原生输出插口，例外是 `split` 返回三个插口，`output` 返回新活动输出节点。在同一实例上再次输出会替换该实例原先的输出，未连接的上游节点仍可编辑。

`g.check(value, expected='VALUE')` 校验同树可用输出或有限数值。向量常量为三元组，颜色为场景线性 RGB、RGBA 或灰度数。标量和颜色信号可在 Blender 中隐式转换，向量信号进入标量前请先投影或拆分。着色器插口独立，表面与体积分别连线。可用 `g.check(shader, 'SURFACE')` 或 `g.check(shader, 'VOLUME')` 校验闭包。错误枚举、维数、参数、插口或跨图引用抛出 `ValueError`。单次构造失败清除该节点，之前已完成的调用保留。运行期贴图、属性是否存在以及动态信号的取值范围由项目验证。

| 类别 | 方法与输入 |
| --- | --- |
| 标量 | `value(x)`、`math(op, *args, clamp=False)` 使用原生运算名，如 `SINE`、`POWER`、`MULTIPLY_ADD`，按启用插口检查元数 |
| 范围映射 | `map_range(x, a, b, low=0, high=1, *, interpolation='LINEAR', clamp=True)` 从不同端点 a、b 映射至 low、high，可选 `SMOOTHSTEP`、`SMOOTHERSTEP` |
| 向量 | `xyz(x,y,z)`、`split(v)`、`vector(op, *args)`。例如 `SCALE` 取向量和标量，`DOT_PRODUCT` 返回标量 |
| 空间 | `coord(name='Generated')`、`geometry(name='Normal')`、`uv(name='')`、`attribute(name, output='Fac')`、`transform(v, source, target, vector_type='VECTOR')`、`mapping(v, location, rotation, scale)`。空 UV 名使用活动 UV，旋转用弧度 |
| 采样 | `image(v, image, output='Color', extension='REPEAT', interpolation='Linear')` 只接收现有图像。三维 `noise(v, scale=5, detail=2, roughness=.5, distortion=0, *, output='Fac')`、`voronoi(v, scale=5, *, feature='F1', output='Distance', randomness=1)`。周期波带 `wave(v, scale=5, *, direction='X', distortion=0, phase=0)` |
| 颜色 | `color(rgb)`、`ramp(fac, stops, interpolation='LINEAR')`、`mix(fac, a, b, blend='MIX')`。色标为 2 到 32 个位置递增的 (位置, 常量色) 对，位置在 [0,1] |
| 法线 | `bump(height, strength=1, distance=1, normal=None)`、`normal_map(color, strength=1, space='TANGENT', uv_map='')`。法线贴图使用非颜色数据，切线空间须与 UV 一致 |
| 光学 | `fresnel(ior=1.45, normal=None)`、`principled(color, *, roughness=.5, metallic=0, normal=None, **inputs)`，额外参数按原生英文插口名传入。下表列出独立闭包 |

| 方法 | 控制 |
| --- | --- |
| `diffuse(color, roughness=0, normal=None)`、`glossy(color, roughness=.2, normal=None)` | 漫反射、镜面反射 |
| `refraction(color, ior=1.45, roughness=0, normal=None)`、`glass(color, ior=1.45, roughness=0, normal=None)` | 单独折射、玻璃的反射与折射 |
| `transparent(color=(1,1,1))`、`translucent(color, normal=None)`、`emission(color, strength=1)` | 透明、薄层漫透射、发光 |
| `absorption(color, density=1)`、`scatter(color, density=1, anisotropy=0)` | 体积吸收、散射。密度须匹配项目尺度 |
| `mix_shader(fac, a, b)`、`add_shader(a,b)`、`output(surface=None, volume=None)` | 在同一类闭包内混合或相加，输出至少连接一路。例如 `g.output(g.glass(1), g.add_shader(g.absorption(.5), g.scatter(.8)))` |

使用获准的 Blender 运行 `node --test test/surface/operators.test.mjs`，检查真实节点输入、输出、错误与调用记录。画面效果须另由项目复核。
