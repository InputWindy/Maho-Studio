# 分层实体与按标架装配

## 生产依据和方法

场景白模复盘中，山石和礁石按相邻边长的比例切角，包角按实际距离切角。台座、铺石和扣件也反复生成多层一一对应的轮廓。窗肋、刻度、花瓣和叶片经过定位后都有重复的局部变换和索引重排。这里仅固化几何步骤。断层、侵蚀、轮廓节奏、间距和变体选择仍由配方指定。没有训练步骤。

- 沿用 CAD 的直线倒角和对应截面放样。截角按入边、出边依次取点，保留原角编号。复用 `structure.paths._check_outline` 的简单环检查、`sculpt.forms.loft` 的对应桥接和封端。`sculpt.forms.revolve` 已处理回转轴和极点，珠、环辅助仅生成剖面。
- 采用列向量仿射变换和带基址的索引拼接。取 `structure.sheets.radial` 或 `structure.placement.attach` 输出的列标架。反射时反转面绕序，保留首点以维持扇形剖分的对角线。复用 `structure.placement._polygons` 以原生坐标精度检查面。
- 部件身份由项目持有。按身份派生的随机流独立于合批顺序。更换既有配方的随机派生方式需要单独决定。

## 分层截面

`components.solids.section_body(outline, layers, *, cut=0., cut_units='distance', caps=True, return_info=False)`

- 输入一个简单 XY 环，至少三点，首尾不重合，顺逆时针均可。至少两层，依次给字典，每层必填标高 `z`。可选正标量或 XY 二元组 `scale`、二元组 `offset` 和 `slope`、覆盖全局值的 `cut`。先以原点为中心缩放，再切角，最后平移。局部点 `(x,y)` 的高度为 `z + slope[0]*x + slope[1]*y`，偏移不改变局部高度。
- `cut` 可为统一值或按原角给值。单位 `distance` 为缩放后沿边距离，`fraction` 为各自边长比例。零表示保留原点。各层被切角的集合必须一致。负值、整条边被切掉、轮廓回折和自交均拒绝。缩放不提供几何等距内偏。多环、带洞、极点、自动配对和逐层改变点数不在本接口范围内。
- 标高严格递增，相邻平面在两环的 XY 域上须严格有序。平面差为仿射函数，检查两环所有顶点即可覆盖它们的凸包。在原生单精度下按各顶点的实际 XY 坐标复核与另一层的高差，拒绝舍入后重合或穿层。相邻法线方向和侧面退化另行检查。超出上述条件的斜切即使局部可行也拒绝。该检查不保证跨段任意表面无自交。
- `caps` 为布尔值或一对布尔值，顺序为底、顶。封盖使用原环多边形，朝外。默认返回 `(vertices, faces)`。传 `return_info=True` 追加字典，`sections` 为逐层顶点编号，`corners` 为环上各点的原角编号，`sides` 为逐段逐边的面编号，`bottom` 和 `top` 为封盖面编号或 `None`。索引从零起算。

## 公共工具

均从 `components.common` 导入。

- `chamfer_profile(outline, cut, *, cut_units='distance')` 与分层截面共享切角约定。`ellipse_profile(rx, ry, segments=32)` 返回 XY 椭圆，正 X 起步，按逆时针等角采样，不重复首点。`bead_profile(radius, half_height, segments=16)` 返回从下极到上极的半椭圆，含两个轴上点，按区间数采样。`ring_profile(radius, rx, ry, segments=12)` 返回以 (radius, 0) 为中心的椭圆，要求 radius 大于 rx。后两者可分别传给 `revolve(profile)` 和 `revolve(profile, closed=True)`。
- `part_seed(seed, *identity)` 要求根种子和至少一个部件身份。各项为整数或非空字符串。将数组按紧凑 JSON 和 UTF-8 编码，取 BLAKE2b 的 64 位摘要，个性化字段为 `studio.part.v1`，按大端读取。建议身份含区域、部件、属性。哈希值不充当唯一编号。
- `batch_meshes(meshes, *, ids, smooth=None, return_info=False)` 顺序拼接各个 `(vertices, faces)`，不焊接。要求逐件唯一的整数或非空字符串编号。`smooth` 为全体或逐件布尔标记，仅作为映射元数据，不设置场景属性。返回值约定同分层截面。`info['parts']` 每件记录 `id`、`smooth` 以及 `vertices` 和 `faces` 两个半开区间。区间内的成品面号减起点即源面号。

## 装配

`components.layout.place_parts(positions, frames, mesh=None, *, ids, variants=None, axes=..., scale=1., angle=0., offset=(0,0,0), sockets=None, smooth=None, return_info=False)`

- 接收一对位置、正交列标架，或相同批次形状的位置和标架数组，按行优先展开。共用 `mesh` 和逐位置网格 `variants` 二选一。编号、平滑标记和映射同合批。调用方必须提供长期身份，避免用遍历位置代替。
- 局部点先乘带符号的轴向比例，再经局部正交列标架 `axes`（默认单位阵）调整，绕放置标架 Z 轴按右手方向转 `angle` 弧度，加放置标架内的 `offset`，最后乘 `frames` 并加 `positions`。允许镜像，拒绝零缩放。轴、角、偏移可共用或按展开后的件数传入。比例用标量、XYZ 或逐件 (N,1)、(N,3)。
- `sockets` 为名字到局部三维点的字典，可逐件提供字典。开启追溯会在每件记录里追加四阶齐次矩阵 `matrix`、反射标志 `mirrored` 及变换后的 `sockets`。不自动解算连接约束或避让。

```python
from components.layout import place_parts
from components.solids import section_body
from structure.sheets import radial

tile = section_body([(-1,-1), (1,-1), (1,1), (-1,1)],
                    [dict(z=0), dict(z=1, scale=.8, slope=(.1, 0))], cut=.1)
sites = radial([dict(count=3, radius=3)])
v, f, info = place_parts(*sites, tile, ids=['a', 'b', 'c'],
                         sockets={'foot': (0,0,0)}, return_info=True)
```

设置 MAHO_BLENDER_DIR 后执行 `node --test test/components/solids.test.mjs`。核对原生封盖绕序、规则件与破损轮廓、变换和镜像、源件追溯及错误定位。测试不裁定艺术效果。
