# 成套避让与装配检查

晴羽场景白模复盘中，常春藤把叶片与柄成套送选，柄可接触主蔓，叶片要避开主蔓。草丛让成年的秆占住位置，只检查鞘部以上的叶面。两项都保留建模师给出的候选和优先级。复盘中的花药、云层、水滴又有不同的接触约定，成品必须能由另一进程独立检查。算法只返回几何证据，不写入场景，不评判造型。

## 依据与分工

- 筛选延续[分层网格与原生 BVH](STRUCTURE_PLACEMENT.md)。按已占用部件查冲突，一套全部通过才登记。固定件先全部登记，避免彼此互斥导致障碍物意外消失。
- 成品按共享边求面连通分量。用 Blender Mesh 的 loop triangles 保留原面编号，用 [BVHTree](https://docs.blender.org/api/current/mathutils.bvhtree.html) 执行壳内及壳间三角形相交查询。独立建图时只用交面及可定位的零距离见证。另列双向顶点到表面的近距见证，不把近距当连接。
- 完全包含只可能出现在外壳包围盒覆盖内壳的情况下。排除可见表面接触后，对闭合、边定向一致且无已知自交的外壳，采用 [libigl 的归一化立体角](https://github.com/libigl/libigl/blob/main/include/igl/solid_angle.cpp)与[绕数求和](https://github.com/libigl/libigl/blob/main/include/igl/winding_number.cpp)。在未检出相交的连通内壳上取最大净距的样本顶点，绕数绝对值为一表示在内，为零表示在外。缺乏可靠条件时记录未知。包含不提供连接边。
- 首轮独立检查读取实际交付的完整网格，无需筛选日志、生成时的部件排序、候选面掩码或临时场景。项目负责用稳定身份拆出需要单独约束的部件，传入同一坐标系的点与面。项目自己决定哪些部件可互嵌或分离。

## 接口约定

在 Blender Python 搜索路径中加入 `plugins/blender`。所有索引从零起。坐标在 Blender 原生单精度下检查，输入错误会抛出异常。空面集、重复或越界的面内索引、非有限坐标与零面积多边形均不接受。

`structure.placement.avoid_sets(groups, *, fixed=None, allow=())` 按组给出有序备选，每个备选是非空的部件字典。键为非空稳定名，值为 `(vertices, faces)` 或 `(vertices, faces, collision_faces)`。第三项为参与筛选的原面号序列，至少一个，不重复，不修改完整网格。固定障碍字典 fixed 同样支持局部面。名字只可在同组的不同备选中复用。allow 是成对的部件名，允许跨组或与固定件相交。同一备选内部不互筛，固定件也不互筛。

`components.inspection.check_assembly(meshes, *, required=(), forbidden=(), supports=(), floating=(), near=0.)` 接收非空字典 `{name: (vertices, faces)}`。required 和 forbidden 为无向部件名对。必需接触要求至少一个壳对存在直接表面接触。禁止相交也禁止包含，未知包含关系会报告无法判定。未指定的部件对允许互嵌。supports 列出一个或多个支撑件名时，每个未列入 floating 的壳都必须有路径通往任一支撑壳。允许悬空只豁免该部件自身。不给支撑件仍做逐壳自交检查、接触检查与分量统计。near 为非负近距观察半径。

## 读报告

- `avoid_sets` 的 `choices` 逐组返回选中序号或 `None`。每个失败备选在 `rejected` 记录组号 group、备选号 candidate、受阻件名 part 和首个阻挡件名 blocker。`bvhTests` 为实际 BVH 相交查询数。组内按给定顺序试选，部件按字典迭代顺序检查。不回溯，沿用原 `avoid` 的表面穿插语义，局部筛选不负责封闭体包含、贴合和安全间距。
- `check_assembly` 按稳定名称排序，壳按所属原面最小编号排序。壳键为 `(part, shell)`。每项 `shells` 记录部件名、壳序号、首面 firstFace、面数 faceCount、三角面数 triangleCount、是否每边恰有两面 closed、双面边绕序是否一致 consistent、壳内可疑原面号对 selfIntersections。壳的原面号允许交错。孤立顶点和无面的边没有壳。
- `contacts` 列出壳键对 shells、接触方式 contactType 与原面号对 faces。`intersection` 表示 BVH 报告相交，`touch` 表示双向顶点到面的零距采样，后者仅给出首个见证。`components` 列出由这些边连通的各组壳，包括单独的壳。同一部件的多个壳分别参与，禁止接触的实测边仍计入图。
- `proximity` 单列近距壳对、最小采样距离 distance 和见证面号对 faces。为减轻靠近外壳时立体角的数值误差，绕数取内壳上距外壳最远的已查询顶点。没有有效证据、外壳开放或边绕序不一致、有已测自交、绕数无法在双精度累积误差范围内归入零或一时列入 `unknown`。`containments` 和 `unknown` 均以 inner、outer 标出两壳。近距和包含可同时成立。
- `findings` 中的 issueType 包括壳内自交 selfIntersection、禁止接触 forbiddenContact、禁止包含 forbiddenContainment、禁交件对无法排除包含 unresolvedContainment、缺直接接触 missingContact、无支撑路径 unsupported。`ok` 只表示 findings 为空。未声明禁交的包含疑点仍须查看 unknown。全部字段可序列化为 JSON。
- `blindSpots` 列明单精度、共面与相切漏检、壳内共顶点三角形的排除、顶点近距未覆盖的边边极小值和单点包含假设。命中不证明焊合、嵌入深度或承重。局部豁免面只用于筛选。成品若有更细的接触区域要求，应按项目映射复核命中面与未测面。

## 重开复核

在独立 Blender 进程打开交付工程后，可按下例读取静态网格。这里假设对象名就是稳定名，存储网格就是待检查的几何。含修改器或实例时，调用方先取得对应的最终求值结果。新建的临时三角化网格仅存在于 Blender 的临时数据上下文中。

```python
import bpy
from components.inspection import check_assembly

parts = {
    obj.name: ([tuple(obj.matrix_world @ v.co) for v in obj.data.vertices],
               [tuple(p.vertices) for p in obj.data.polygons])
    for obj in bpy.context.scene.objects if obj.type == 'MESH'
}
report = check_assembly(parts, supports=['support'], required=[('support', 'panel')])
```

设置 MAHO_BLENDER_DIR 后运行 `node --test test/components/inspection.test.mjs test/structure/placement.test.mjs`。回归包括固定件交叠、整套回退、局部面、交错壳、多支撑、包含与未知、逐壳穿插、400 个分离件，以及另起进程重开并核实文件摘要与网格未变。
