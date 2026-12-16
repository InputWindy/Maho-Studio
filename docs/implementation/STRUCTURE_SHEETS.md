# 参数薄片与多圈布置

[结构复盘](STRUCTURE_OPERATORS.md)中，燕羽花的 blade、whorl 反复调整瓣尖和圈间接触。沿用参数网格和极点三角扇、Solidify 式双面偏移与圆周等角布置。先完成中面形变，再交给 [thicken](SCULPT_FORMS.md) 检查和封边，厚度按最终采样法线量取。两个入口独立使用，无场景写入。

```python
import numpy as np
from structure.sheets import sheet, radial

v, f = sheet(1.2, lambda t: .4*(1-t*t), .008, cup=.02,
             ridges=[(0, .18, lambda t: .012*(1-t))], twist=.3, bend=.5)
p, r = radial([dict(count=6, radius=.2, elevation=.2),
               dict(count=4, radius=.16, phase=.5, height=.08, elevation=.8)])
first = np.asarray(v) @ r[0].T + p[0]

# 波纹薄板，边缘随长度错移
panel = sheet(3, 1, .01, segments=(12, 48),
              relief=lambda t, u: .02*np.cos(4*np.pi*u),
              outline=lambda t, u: (0, .1*t))
```

## sheet(length, width, thickness, *, segments=(32, 16), cup=0, ridges=(), relief=0, outline=None, bend=0, twist=0)

- 局部 X 沿长，Y 沿全宽，Z 朝正面。正长度、两个正整数分段数。纵向 t 从 0 到 1，横向 u 从 −1 到 1。width、cup 及每条脊沟的三个值可给实数、每行一个样本或接收一维 t 的函数。全宽必须正，仅首末可为零，至少一行有宽度。零宽端只取 u=0，三角扇汇聚为一点。直接给数组时该行的位置与厚度须唯一。
- 中面为 `(length*t, width*u/2, cup*u²)`。脊沟为多个 `(中心 u, 横向 1/e 半径, 有符号高度)`，按 [ridge](SCULPT_FIELDS.md) 叠加。relief 再加任意高度。thickness 为正的总厚度。二者接收标量、可广播到网格的数组或函数 `(t,u) -> 值`。此处 t、u 为完整二维网格。
- 可传 `outline(t,u) -> (dx,dy)` 改平面轮廓，网格同上。拒绝平面投影中退化、翻面或凹折的单元。[twist 再 bend](SCULPT_DEFORM.md) 作用在 X 从零到 length 的区间，正扭转绕 +X，正弯曲朝 +Z。角度为弧度。任一单元的弯曲或扭转须小于半圈，弯曲区内的中面不能到达或越过弯曲中心轴。返回顶点、面列表，前半顶点为正面，先逐行再逐列，另一半为对应背面。
- 代价随采样点数和脊沟数的乘积增长。尖端曲率、高频起伏及厚度由项目取舍。采样过疏可能遗漏特征。局部封壳检查无法排除全局自交。

## radial(layers, *, origin=(0,0,0), axis=(0,0,1), reference=None)

每圈一个字典，必填正整数 count。非负半径 radius、沿轴位移 height、首件方位 phase 和仰角 elevation 默认零。reference 在轴垂面上的投影指向零方位，省略时取与轴最不平行的坐标轴投影，依次优先 X、Y、Z。零轴或平行参考方向无定义。

按输入圈序和圈内右手正转顺序，返回位置数组 `(N,3)` 和旋转数组 `(N,3,3)`。各帧的 X 从径向朝轴抬升，Y 为正转切向，Z 为两者叉积。仰角只改姿态。耗时与总实例数成正比，半径为零时允许共锚。间距、接触和遮挡仍由项目复核。
