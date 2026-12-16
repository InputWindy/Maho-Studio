# Blender 建模速查 · L1–L4

从仓库根目录运行时先 `import sys`，再 `sys.path.insert(0, "plugins/blender")`。按标题导入，如 `from components.curves import curve_member`。点为 XYZ，角用弧度。网格 `(V,F)` 为 N×3 点和从零编号的多边形索引序列，切片前用 `np.asarray(V)`。环不重抄首点。下列链接各含一个独立短例。

## [资产族](model-examples/family.md) · families.contract

用 `emit(put, familyType, form, count, shape, scale)` 选择窗饰、陈设、花序或山脊。数量和造型各三档，统一倍率 0.25 到 4。见[形态与参数表](FAMILY_OPERATORS.md)。

新族在 L3 同步设计原型与[参数空间](PARAMETER_SPACE.md)。五轴圆窗用 `from families.dial_space import DIAL_SPACE` 取值域，`from families.space import validate_batch` 后调用 `validate_batch(DIAL_SPACE, recipes)`。从 `families.dial` 导入 `emit`，逐件调用 `emit(put, **recipe)`。

## [沿线成形](model-examples/curve.md) · components.curves / structure.paths

- `sample_curve(path, steps=n, samplingType='arcLength')` 得 n+1 点。默认等参数三次 Bézier，3k+1 控制点，默认 32k 步。折线 `pathType='Polyline'` 仅默认等参数且省略 steps 时保证保留折点。
- `curve_member(path, radius, return_info=True)` 接同样采样参数，三维开路径，返回 V,F,info。radius 为正倍率，或换成 `width=w, height=h` 指定截面全宽高。尺寸及 twist 可给常量、逐采样点值或覆盖 0→1 的有序 (进度,值) 表。
- 已采样点不传 steps，直接 `sweep(path, radius, twist=0, normal=None)`，倍率和绝对扭角仅标量或逐点。两者默认 12 边，二选一传 `segments` 或 `profile=二维简单环`。Z 沿切向，初始 X 取 normal 的横向投影，Y=Z×X。需扭后标架取上面 info 的 positions、frames、rings。
- `path_anchors(parent, at, azimuth=0, inclination=0, offset=0)` 按折线弧长比例取位置 P 和标架 R。方位绕切向，倾角从切向转向径向，偏移沿径向。`branch(parent, local, at=t)` 以局部首点挂接，+Z 沿新方向。

## [薄片与布点](model-examples/sheet.md) · structure.sheets / structure.placement

- `sheet(length,width,thickness,segments=(32,16),return_info=True)` 沿 X，Y 全宽，Z 起伏。先绕 X 扭转 twist，再向 +Z 弯 bend，最后加厚。width、cup 可接一维 t（默认 33 点），thickness、relief 接二维网格 (t,u)（默认 33×17），outline(t,u) 返回 dx,dy。t∈[0,1]，u∈[-1,1]。仅首末可零宽，厚度须正。用 info 的 front/back 索引表处理合并极点。
- `radial([dict(count=n,radius=r,height=z,phase=a,elevation=b)])` 返回 P,R。X 径向上仰 b，Y 环向。`placement.attach(triangle,weights,offset=0,angle=0)` 用和为 1 的非负重心权重，Z 为面法向，X 从首边起转。

## [实体与装配](model-examples/layout.md) · components.solids / layout / common

- `section_body(outline,layers,cut=0)` 输入单个 XY 环。逐层字典 z 严增，scale 正数或 XY，offset、slope 为 XY。缩放后沿边切角再平移，局部高度 z+slope·xy。各层切同一组角。
- `ellipse_profile(rx,ry)`、`chamfer_profile(outline,cut)` 得 XY 环。`revolve(bead_profile(r,半高))` 含两极。`revolve(ring_profile(R,rx,ry),closed=True)` 要求 R>rx。
- `place_parts(P,R,mesh,ids=names)`。P 为 N×3，R 为 N×3×3，轴是**列**，单件行点变换 `V @ R[i].T + P[i]`。局部依次 scale、axes、绕 Z 转 angle、加 offset 再放置。逐件等比用 (N,1)。`batch_meshes(meshes,ids=names)` 仅拼接。两者可加 return_info=True 查 parts。稳定随机种子 `part_seed(seed,*identity)`。

## [造型与变形](model-examples/form.md) · sculpt.forms / fields / deform

- `loft(rings)` 等点数同绕序三维环，`extrude(polygon,vector)` 平面三维环，`revolve(profile,segments=64)` 用 (半径,高度)，闭剖面加 closed=True。`thicken(V,F,thickness)` 用三角或四边面。
- `displace(V,direction,distance,mask=1)` 不归一方向。`falloff(d,start,end)` 从 0 升到 1，`ridge(x,width,height)` 为高斯脊。`bend(V,angle)`、twist、taper、shear 默认沿 Z，region=(0,1) 为轴向距离。

## [碰撞检查](model-examples/check.md) · structure.placement / components.inspection

`avoid_sets(groups,fixed=obstacles)` 按组顺序选候选，查 choices。`check_assembly({名字:网格},required=[],forbidden=[],supports=[])` 用同坐标系完整网格，前两项传名字对，支撑传名字。检查 findings、unknown、blindSpots，近距不算连接。
