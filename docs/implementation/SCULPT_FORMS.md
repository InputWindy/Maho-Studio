# 截面与薄壳的拓扑生成

[五类实作复盘](SCULPT_OPERATORS.md)中，静物的 `craft.py` 用等序号顶点连接两圈，`lat` 将轴端扇面汇于单点。`ruins.py` 的 `Piece.between` 用同一连接关系容纳破损顶面。`tide.py` 的 `_shell` 只沿海水边界建墙，`blade.py` 反转底面绕序并缝合两侧。保留这些关系，去掉对八边形、矩形格、固定坐标轴和表面属性的依赖。海床可用同拓扑的底面表达，原工程的扇形简化与叶柄接合仍由项目负责。

对应的建模方法是 Blender 的 Bridge Edge Loops、Spin、Extrude 和 Solidify。截面按给定顺序连接，端盖使用原环多边形，非轴端之间建四边面。封闭后按三角扇的有符号体积统一向外。薄壳用有向半边配对提取边界，按多边形面积向量累加顶点法线，正面按输入绕序，背面反向，每条无配对边生成一个侧面。每个公开函数成功返回只计本名一次。

## 调用

将 `plugins/blender` 放在 Python 搜索路径中。四个入口都返回两个列表，可直接交给 `mesh.from_pydata(vertices, [], faces)`。不改输入，不创建场景或材质，长度单位由项目统一。

```python
from sculpt.forms import loft, revolve, extrude, thicken

base = [(0, 0, 0), (2, 0, 0), (2, 1, 0), (0, 1, 0)]
vertices, faces = loft([base, [(x, y, 2) for x, y, z in base]])
vertices, faces = revolve([(0, 0), (1, 1), (0, 2)], 32, axis=(1, 1, 0))
vertices, faces = extrude(base, (.5, 0, -1))
vertices, faces = thicken(base, [(0, 1, 2, 3)], [.2, .3, .3, .2], offset=-1)
```

- `loft(rings, *, caps=True)` 接收至少两个有相同点数的三维环，每环至少三点，首点不在末尾重复。项目负责各环起点、绕序与对应关系。相邻环面积法线夹角超过 90° 会被拒绝，急转处需补充截面。
- `revolve(profile, segments=64, *, origin=(0,0,0), axis=(0,0,1), caps=True, closed=False)` 按半径与轴向高度成对采样，整圈至少三段。零半径只能位于开剖面端点。闭剖面用 `closed=True` 连接末环和首环，无端盖。默认轴从正 X 开始旋转，其余轴将与轴最不平行的正坐标轴投影为起始方向。
- `extrude(polygon, vector, *, caps=True)` 平移三维平面多边形，向量须有法向分量。以上三项设 `caps=False` 省略端盖，开口面按输入顺序定向，挤出仍按向量确定朝外方向。
- `thicken(vertices, faces, thickness, *, normals=None, offset=0.0)` 接收零基三角形与四边形混合面，允许孔洞与多个开口连通分量。厚度是正标量或逐点全厚。可用单向量或逐点向量替代默认法线，归一化后须指向相邻面的正侧。偏移量范围为 −1 到 1。两层分别沿法线移动 `(offset + 1) * thickness / 2`、`(offset - 1) * thickness / 2`。−1 保留前层，1 保留后层，0 对称。顶点按前层、后层排列，面按前层、后层、侧壁排列。

## 验证边界

输入有非有限数、零面积面、无效索引、加厚面绕序冲突、非流形点边、孤点或无开口分量时拒绝。加厚按原面的面积法线检查两层投影方向，对四边形逐角检查两种剖分，拒绝退化或翻转的角。折角过大时，面积加权的方向可能无法同时朝向所有相邻面正侧，需调整采样或提供有效方向。使用简单无自交轮廓并避免极端扭曲，局部面积、方向和体积检查不能排除跨面穿插、翘曲端盖或侧壁因剖分方式产生的翻面以及有限精度下的顶点重合。沿顶点方向测量的厚度不保证棱角处的垂直间距。项目需另验自交、装配及原生网格剖分结果。

运行 `node --test test/sculpt/forms.test.mjs`，在 Blender 4.5.13 中核对截面、顶点、边邻接、体积与异常。用独立截面测试几何等价性，原资产不参与运行。
