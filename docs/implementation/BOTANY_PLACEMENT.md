# 植物表面色素、姿态与多档相交复核

延续[植物同族复盘](BOTANY_OPERATORS.md)与 Skyvein 的原生实现。色素沿用二维值噪声，在正态分布的格点之间用三次 smoothstep 分轴插值。色带在线性 RGB 空间逐层插值，保留原配方的浮点运算次序。姿态沿用有序候选搜索与受阻位置优先重排。轴对齐包围盒做粗筛，Blender 的 `mathutils.bvhtree.BVHTree.FromPolygons` 与 `overlap` 检测三角面穿插。避免重写三角形相交算法。细节档位可能独立切换，故每对对象都要检查各自档位的笛卡尔积。复验从已保存对象的世界矩阵重建每档表面，单独计算包围盒与 BVH，不读搜索缓存。

## 在 Blender 脚本里调用

将插件的 `plugins/blender` 目录加入 Python 搜索路径。下面的代码在工厂场景中创建两个简单的测试面，直接运行即可。生产时另启进程重开工程，以对象和所有精度原型重建映射，再调用 `check_clearance`。

```python
from math import pi
import bpy
from mathutils import Euler
from botany.pigment import lattice_noise, mix_pigments
from botany.placement import solve_poses, check_clearance

noise = lattice_noise(18, 32, 16, 4, 2)
tone = (0.5 + 0.1 * noise).clip(0, 1)
rgb = mix_pigments((0.1, 0.3, 0.2), (0.7, 0.9, 0.4), tone,
                   overlays=[((1, 1, 1), tone ** 2)], shade=0.8)

mesh = bpy.data.meshes.new("Panel")
mesh.from_pydata([(0, 0, 0), (1, 0, 0), (0, 1, 0)], [], [(0, 1, 2)])
parts = {}
for x in (0, 2):
    obj = bpy.data.objects.new("Sample", mesh)
    bpy.context.collection.objects.link(obj)
    obj.location.x = x
    parts[obj] = [mesh]

def candidates(obj):
    yield obj.rotation_euler.copy()
    yield Euler((0, 0, pi / 2))

solve_poses(parts, candidates)
bpy.context.view_layer.update()
print(check_clearance(parts))
```

## 输入、失败与未测范围

* `lattice_noise(seed, width, height, count_x, count_y)` 接收非负整数种子或项目自己的 NumPy Generator。尺寸与两个轴的格数均为正整数。结果是形状为 (height, width) 的 float32 标量场，不限于零到一。传入 Generator 会推进该随机流。
* `mix_pigments(base, tip, tone, *, overlays=(), shade=1., additive=())` 先按 tone 在两端色之间插值，再依次混合 overlays 中的 (RGB, 遮罩)，乘明暗系数 shade，最后累加 additive 中的 RGB 乘权重。各场按 NumPy 广播，插值遮罩和 tone 范围为 [0, 1]，颜色是三个有限数。输出的末轴是 RGB，保留超出显示范围的值。色相、遮罩、导出时的限幅与贴图绑定归配方决定。
* `parts` 按生长顺序将静态网格对象映射到各自从细到粗的局部网格序列，至少一档。不要漏列可能切换的档位。不同对象可有不同档数、拓扑和比例。姿态求解限定无父级、约束、动画、修饰器与增量变换的独立对象。传入可重复调用的纯函数，按偏好返回与对象旋转模式相同的有限 Euler 序列。只有所有对象通过后才写旋转，调用方随后更新视图层。失败位置提前后重试，若再次受阻则抛出 ValueError，保留原姿态。这种搜索不保证找到全局解。
* `check_clearance(parts)` 返回 pairsAtAllLevels（总档位对数）、bvhTests（进入细筛的对数）、intersections（相交档位对数）和 contacts。每条记录按对象名、从零起算的档序、另一对象名及其档序排列。仅测列出的不同对象之间的三角面穿插，依照 Blender 的原生精度，不加容差。未测自交、完全包裹、共面贴合、最小净距、风动或未列出的枝条。接触许可和艺术判断由项目负责。
