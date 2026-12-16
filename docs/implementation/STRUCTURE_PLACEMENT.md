# 数组几何的附着与避让

参见[结构工序复盘](STRUCTURE_OPERATORS.md)。贴花、支座与附生叶共享面上定位，采用三角形重心插值与正交切线标架。避让延续 [botany 的候选检测](BOTANY_PLACEMENT.md)，直接处理同一坐标系内的顶点和面，不读取场景。宽相参考 Ericson《Real-Time Collision Detection》第 7 章的分层网格，窄相沿用 Blender 的 `mathutils.bvhtree.BVHTree.FromPolygons` 与 `overlap`。

## 接口

- `attach(triangle, weights, *, offset=0., angle=0.)` 返回位置与旋转矩阵两个 NumPy 数组。按前三点 A、B、C 的顺序提供三角形坐标 `(..., 3, 3)` 和非负重心权重 `(..., 3)`，权重和为一。Z 为绕序法线，X 初始沿 AB，Y 为 Z 叉乘 X。沿 Z 偏移 offset，绕 Z 右手旋转 angle 弧度。批次维与两项参数按 NumPy 规则广播。列轴组成标架，重排索引或改变拓扑后需重新绑定。退化面、非有限量和无效权重会报错。
- `avoid(groups, *, allow=())` 接收非空有序组，每组至少一个候选 `(vertices, faces)`，所有顶点都已变换。面为从零起算的索引序列，全部为三角面时直接使用，混合多边形交由 Blender 剖分。要复现指定对角线，传入已知三角索引。按组顺序取首个没有穿过已选表面的候选，允许相交的组对显式列入 allow。固定障碍写成排在前面的单候选组。输入全量校验，组号越界、自配对、空网格、非有限点、越界或重复面内索引、零面积面会报错。
- 返回字典中 `choices[i]` 是第 i 组选中的候选序号，全部受阻则为 `None`。每次失败在 `rejected` 中记录三元组（组号、候选序号、首个阻挡组号），`bvhTests` 是实际进行的网格对相交查询数。所有序号从零起算。顺序代表项目优先级，算法不回溯，不能保证找到全局可行解。

按轴对齐包围盒最长边选用能容纳该边长的二次幂网格，每个已选盒登记在本层与更粗的已有层。查询本层时能找到更小的物件，逐层向上只查该层本身的物件。候选与已选盒重叠才按需建立并缓存原生 BVH。每个盒每层最多占八格。拥挤时仍可能有平方量级的相交查询。沿用 Blender 单精度面穿插语义，未检查共面贴合、完全包裹、候选内部自交或最小间距。

## 示例

将 `plugins/blender` 加入 Blender 的 Python 搜索路径。把一块竖向饰片放到三角形墙板上，优先试插入，再试留缝。若项目允许插入，可传 `allow=[(0, 1)]`。

```python
import numpy as np
from structure.placement import attach, avoid

wall = np.array([[0, 0, 0], [2, 0, 0], [0, 0, 2]])
faces = [(0, 1, 2)]
p, frame = attach(wall, [.5, .25, .25], offset=[-.1, .1], angle=np.pi/4)
plate = np.array([[-.1, 0, 0], [.1, 0, 0], [0, 0, .5]])
options = [(plate @ axes.T + point, faces) for point, axes in zip(p, frame)]
report = avoid([[(wall, faces)], options])
assert report['choices'] == [0, 1]
assert report['rejected'] == [(1, 0, 0)]
```

设置 MAHO_BLENDER_DIR 后运行 `node --test test/structure/placement.test.mjs`。
