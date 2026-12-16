# 植物截面与双面网格

## 方法和边界

从 Skyvein 的生产脚本 blade.py 抽出四步。沿用局部单调三次 Hermite 方法，相邻割线同号时取调和平均，异号或平台处为零，两端使用单边割线。由项目指定水平切线与直线段。纹理和几何共用同一张参数曲面，投影时保留输入精度和稀疏广播。表面按规则行网格三角化，尖端合并成一对点，边缘封合。可选基部环带沿调用方给出的路径延伸。多轨迹降采样沿用 Douglas–Peucker 点到线段距离，以最差轨迹的最大偏差决定下一行，先锁定端点与指定锚点，等分时优先低行号。

截面形状、采样密度、投影、厚度、纹理、单位和各级预算由调用方决定。网格构造不判断物种、光照或艺术质量。畸变、自交及与外界接触须在作品回读时独立检查。


## 可复制的最小示例

从仓库根目录启动 Blender 4.5.13，执行以下 Python 代码。示例用无柄弯曲试片验证四个算子的组合，生成未链接的 Mesh 数据块。将投影函数和采样位置换成项目参数即可。

```python
import sys
from pathlib import Path
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path('plugins/blender').resolve()))
from botany.surface import chart, lod, mesh, section
from botany.trace import measure

def project(u, v):
    w = section([0, .5, 1], [1, 2, 0], v)
    return (2*u-1)*w, 20*v

with measure() as counts:
    v = np.linspace(0., 1., 11)[:, None]
    x, y, uv = chart([[0., .5, 1.]], v, project, with_uv=True)
    top = np.stack([x, y, .01*y**2], axis=-1)
    bottom = top - [0., 0., .05]
    rows = lod(np.concatenate([top, bottom], axis=1), 6, anchors=[5])
    def sample(data):
        return np.vstack([*data[rows[:-1]], data[rows[-1], 1]])
    surface = mesh('Sample', sample(top), sample(bottom), sample(uv), 3)
print(counts, len(surface.loop_triangles))
```

- `section(stations, values, v, flat=(), linear=())` 使用严格递增的有限站位和等长数值数组。flat 指定零切线站点下标，linear 指定直线段左端下标。查询禁止外推。
- `chart(u, v, project, with_uv=False)` 使用单位方形内可广播的标量或数组。project 接收稀疏或稠密的 u、v，返回可广播的 x、y。结果为 x、y，开启 with_uv 时追加末维为 2 的坐标数组。纹理可直接复用同一投影。
- `lod(rails, budget, anchors=())` 接受形如 (行, 轨迹, 维度) 的数组。返回有序行下标，含首尾和指定行。预算小于必选数时拒绝，超过行数时保留全体。首尾重合的轨迹按点距计分。预算为总行数上限，调用方按拓扑换算三角形数。
- `mesh(name, top, bottom, uv, columns)` 输入两组 (N,3) 坐标和共享 (N,2) 坐标。每行从左到右至少两列，沿 V 递增，末尾追加一个独立尖点，背面同序。默认以米为单位，可设置 units_per_metre。返回含 LeafUV 和 BladeShell 面属性的独立数据块，上表面与封边标 +1，背面标 −1。几何和 UV 零面积三角形都会导致失败，失败时释放数据块。
- 可选 stem 为从根向叶的环序列，省略最后与首行重合的接合环。每环按上排正序、下排逆序给出 2×列数个三维点。默认使用根环重心扇形封底，调用方保证根环对中心星形可见。cap_center 可指定中心，cap_uv 可指定根环 UV，中心 UV 为 (0.5,0.5)。edge_uv 控制边带宽度，materials 指定材质序列，stem_slot 控制柄与封底的材质下标。
- `measure()` 只记录当前作用域内成功返回的调用。嵌套作用域单独记账，退出后恢复外层。默认不记录，不写文件。

执行 `node --test test/botany/surface.test.mjs`，使用 MAHO_BLENDER_DIR 指定批准版本。覆盖平台段、非均匀站位、广播、锚点与退化轨迹、无柄和有柄闭合、UV 与几何退化、异常清理和独立计量。
