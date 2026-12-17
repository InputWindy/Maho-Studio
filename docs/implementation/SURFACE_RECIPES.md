# L3 · 部件角色与表面配方

沿用 Blender 的集合式绑定和着色闭包组合。项目定义名字、画法和物理尺度。以下例子在 Blender 默认场景可运行，`plugins/blender` 需在搜索路径内。

```python
import bpy
from surface import layers as L, recipes as R

def shader(g, role):
    v = g.coord()
    grain = L.directional(g, v, (0, 1, 0), scale=12, stretch=5)
    field = L.multiscale(g, v, [(3, 2), (10, 1)])
    stops = [(0, (.05, .07, .12)), (1, (.8, .6, .3))]
    color = R.pigment(g, field, stops, wash=[(grain, .3)])
    return R.finish(g, color, roughness=(.5, .3), relief=(grain, .2, .001), coat=(.3, .2))

parts = R.roles([bpy.data.objects['Cube']], {'face': ['Cube', r'Panel [0-9]+']})
bindings = R.bind(parts, shader, prefix='Study ')
```

**按角色建材质**　`roles(objects, rules, strip_suffix=True)` 返回原物件名到角色名的字典。每个角色给一个正则或一组正则，按全名匹配，默认先去掉末尾的点和至少三位数字。允许未使用角色。空集合、非网格、重复物件名、漏配和跨角色冲突均报错。可按 `parts[obj.name]` 分组写属性。`bind(parts, shader, prefix='')` 按角色排序，每个用到的角色调用一次 `shader(g, role)`，接通输出并返回原名到新材质的字典。由宿主写槽。

**画颜色**　`pigment(g, field, stops, wash=(), overlays=(), interpolation='LINEAR')` 逐层应用 `wash=[(噪声, 幅度), ...]`，每层将 `field + (噪声 - .5) * 幅度` 限在 0–1。按递增的 `(位置, 线性色)` 色阶映射，再从底至顶混入 `overlays=[(遮罩, 色), ...]`。常量幅度非零，常量遮罩介于 0 和 1 之间，不含端点。

**做表面**　`finish(g, color, roughness=.5, metallic=0, specular=.5, normal=None, relief=None, response=None, coat=None, glow=0, thin=0)` 返回表面闭包。可直接传自绘色场。可选项均按关键字传入。

- `relief=(高度, 强度, 距离)` 搭配 `roughness=(谷, 峰)`，共用凹凸法线。无凹凸时用单一粗糙度或插口。
- `response=(朝光方向, 色阶, 权重)` 按几何法线计算冷暖分阶，相乘混入反射底色。`specular` 控制 Specular IOR Level，`coat=(权重, 粗糙度)` 加清漆。
- `glow` 为发光强度，`thin` 为薄片漫透射占比，均用原色。纯透光用 `g.translucent`。以上显式凹凸、冷暖、清漆权重须大于零。动态插口值域由项目保证。可外接 [L2](SURFACE_LAYERS.md) 的 `coating`。

每次成功调用记一次 `mat.l3.函数名`，内部 [L1](SURFACE_GRAPH.md)、L2 另计。
