# Blender 表面 L4 · 材质族

在两轮实际制作中，宝匣反复需要定位铆钉、板缝和钥匙孔，莲座花反复需要恢复花瓣、叶片与花苞的组织坐标。这里沿用参数化零件族和材质实例的做法，将几何生成与着色分开。一个族复用相同的原生着色节点连接方式，独立的材质向量调节色阶、掩膜、纹理频率和表面响应。主色、订单、批次历史、文件和审片归项目。

## 离线规划

将 `plugins/blender` 放入 Python 搜索路径。`surface.family_spaces` 和 `plan` 可以脱离 Blender 使用。

```python
from surface.family import plan
from surface.family_spaces import MENUS, PALETTES, SPACES

report = plan('casket', 10, focus=['wood', 'glaze', 'star'], allowed={'metal': [1, 2]})
rows = report['recipes']
later = plan('casket', 2, history=rows)
```

`plan(form, count, *, focus=None, allowed=None, history=None)` 复用 `families.coverage.plan_batch` 的校验、历史排除与确定性选参。每族六轴各取整数 0、1、2，布尔值和浮点数无效。全 1 为参考档。每族共有 729 个组合，前四轴组成判重键，同批最多 81 个不同键。主色不参加选参。历史传同族的完整配方列表，即使只改细节轴也不能复用已排除的键。

`allowed` 按轴限制合法档位，历史排除与档位限制共同决定剩余候选数 `candidateCount` 和判重后容量 `capacity`。超过容量报错。`focus` 是优先覆盖的轴名列表，实际各轴分布和两两覆盖见 `axes` 和 `pairs`。这些统计用于核查订单与覆盖，作品仍须独立审图。

## 在原白模副本上着色

```python
from surface.family import shade

# objects 为同一件宝匣的原始部件，使用独立的网格副本。
bindings = shade('casket', objects, 'Azure', rows[0])
for obj in objects:
    obj.data.materials.clear()
    obj.data.materials.append(bindings[obj.name])
```

`shade(form, objects, palette, recipe)` 先校验族、完整配方与主色，再检查可编辑的单用户网格、有面、点坐标有限和对象模式。对象须使用建模时的原名、局部方向、尺度、点序与拓扑。要求提交整件白模。程序检查角色和依赖的截面结构，无法仅由拓扑证明局部方向或全部部件位置正确。

内部用 [L3 角色与配方](SURFACE_RECIPES.md) 按角色建图，用 [L3 坐标](SURFACE_CHARTS.md) 写入 FLOAT / POINT 属性。返回原对象名到新材质的字典，材质槽由调用方处理。未知角色、缺失必要角色、拓扑不合或属性重名会失败。本次新增点属性随失败撤销，材质构图失败由 L3 回收。再次制作请使用干净副本。不会更改点位、面、相机、灯光或文件。

| 族与主色 | 前四轴 | 细节轴 |
| --- | --- | --- |
| `casket` · Azure、Jade、Claret、Pearl | `wood` 深胡桃至蜜橡，`glaze` 同色釉由深至浅，`star` 细长星至阔菱，`metal` 哑光至亮光 | `grain` 木纹由粗至细，`jewel` 紫晶、碧玺、琥珀 |
| `rosette` · iris、frost、peach、pearl | `throat` 花心深色范围和 `rim` 花缘由窄至宽，`leaf` 冷青绿至暖黄绿，`silk` 丝纹由疏至密 | `vein` 叶脉由弱至强，`pollen` 花粉由稀至密 |

- 宝匣适用 `families.instruments_v2` 的同名形态。十二组角色共享材质。四道箍带同站位，取外带的钉位作分段基准。拱带和端钉的椭圆参数角都以 π/2 为中心，避免端钉中心在单精度舍入后越过负半轴切口。星纹按参数角分段。盖板与箱板沿各自板缝收边，侧拱端板保留横木纹。锁牌用十一道闭合截面区分金边、内壁和投影暗部，羽片按 33 道七点截面展开。
- 莲座花使用 `families.flowers` 的莲座花器官。十五类原名合并为十三组角色。三轮瓣用 33 × 25 双层片，叶和萼分别用 44 × 19 和 20 × 11 带尖双层片，花苞用 11 圈、每圈 80 点的双极网格。花缘沿片面坐标生成，正背面的透光与色阶分开控制。叶色与脉纹作用于叶和萼，花粉作用于花药和柱头。

每次成功调用分别记一次 `mat.l4.plan`、`mat.l4.shade`，内部 L1 至 L3 调用仍各自记录。原生测试运行 `node --test test/surface/operators.test.mjs`，用建模族现场生成白模，覆盖选参、历史、回滚、属性与实际着色节点。
