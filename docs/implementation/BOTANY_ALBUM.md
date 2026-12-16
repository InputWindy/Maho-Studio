# 分层采样、合集排布与离线审片

[实作依据](BOTANY_OPERATORS.md)与[常春藤回顾](SKYVEIN_FAMILY.md)中的展台串入问题决定了验证范围。同一份样本索引贯穿配方、展位与图册。品种范围、灯光、机位选择、接触策略和艺术判断交给项目。

- 沿用 McKay、Beckman、Conover (1979) 的 Latin hypercube sampling。按版本、种子、轴名、样本索引取规范摘要，在每轴独立排序并在层内抖动。新增维度不扰动旧轴，变更样本量会重新分层。
- Blender 正交相机空间包围盒由物体局部八角经过世界矩阵和逆相机旋转得到。枚举行数，用每个视图相对单独最优的最大取景损失择优。所有展台复用同一行序。投影分离约束保证另一台的主体落在本机位画外。
- 离线页沿用复拍插件的相对路径和原生单选组，CSS 按序号联动。项目交付前仍需核实工程、相机顺序、图像存在性及摘要。生成页面不触碰文件系统。

## Node 24 示例

在仓库根以 ES 模块调用。三项算子可以单独调用，计数包装可选。嵌套和并发测量各自统计成功完成的调用。

```js
import { strata } from './plugins/blender/botany/sample.mjs';
import { renderGallery } from './plugins/blender/botany/gallery.mjs';
import { measure } from './plugins/blender/botany/trace.mjs';

const { value, counts } = await measure(() => {
  const samples = strata({ namespace: 'study.v1', seed: 42, count: 2, axes: ['x', 'y'] });
  const html = renderGallery({
    title: '两件样品',
    items: [{ id: 'A', title: '甲' }, { id: 'B', title: '乙' }],
    views: { labels: ['正面', '侧面'], width: 1280, height: 720, selected: 0 },
    family: { id: 'Pair', caption: '从左到右', views: { labels: ['合影'], width: 1920, height: 720 } },
  });
  return { samples, html };
});
console.log(value.samples.x, counts);
```

- `seed` 为无符号 32 位整数，`count` 在 1 到 2²⁰ 之间，保留层内 32 位抖动精度。轴名唯一且非空。每个数组按样本索引返回 [0, 1) 数值。每轴排序成本 O(n log n)，存储随轴数和样本量的乘积增长。
- 调用方将 HTML 保存为交付根的 `index.html`，同级 `Plants/<id>.blend` 和 `Plates/<id>/01.png` 起的帧序与标签一一对应。标识符以 ASCII 字母或数字开头，后续允许字母、数字、下划线和短横，排除设备保留名与大小写重名。可省略 `family`，可设 `brand`、`subtitle`。每组标签非空，`selected` 从零起算，默认首帧。需要支持 CSS `:has()` 的浏览器。

## Blender 4.5.13 示例

在工厂场景中运行，先将插件目录 `plugins/blender` 加入 Python 模块路径。

```python
import bpy
from botany.layout import layout

bpy.context.view_layer.update()
groups = {"Front": [[bpy.data.objects["Cube"]]]}
aspect = 16 / 9
[(name, rotation, center, width, depth, moves)] = layout(groups, {"Front": (0, -1, 0)}, aspect)
print(name, center, width, moves)
```

每个机位按同一顺序给出等量、非空的主体组，每个主体可含多个物体。传入从目标指向相机的方向向量或 mathutils 四元数。宽高比为正，间距倍率 `spacing` 大于 1，默认 1.10。物体须有有效包围盒，修改器需用求值后对象，实例须展开到正确世界矩阵。算子不改场景。项目给每组单独实例施加对应的世界平移 `moves[i]`。相机朝向为 `rotation`，取景中心为 `center`，水平视宽为 `width`，主体最大厚度为 `depth`。正交相机自动适配、方形像素、无移轴时使用 `ortho_scale = width / min(aspect, 1)`。项目根据景深范围设置机位距离和裁剪面，另验投影外的阴影与反射。

## 复验

配置批准的 Blender 后运行 `node --test test/botany/album.test.mjs test/skyvein/*.test.mjs`。检查每轴分层、乱序、作用域、链接和非法输入。原生测试将七组主体分别投影到横幅与竖幅的三个机位，检查行序、出框、重叠和其他展台侵入。常春藤原测试另验计划摘要、原生重开、批量复拍和链接。
