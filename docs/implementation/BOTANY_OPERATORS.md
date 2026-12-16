# 植物同族生产的可复用边界

## 实作复盘与决定

延续 [Skyvein 复盘](SKYVEIN_FAMILY.md)。银汐的长中裂片与冷脉、蜜岸的阔肩斑边、赤帆的深裂与展枝分别暴露了轮廓、纹理和姿态需要独立控制。三株手工试制一轮 388.196 秒，初版展台串入合影，调整展台间距后重拍。随后十株固定批次运行 187.576 秒，独立会话 229.834 秒。见项目 SkyveinFamily 的单品、合影及 SkyveinTen 的回执、审片表与计量。阶段细分用时未测。原实现固定 A4 材质、叶数和枝序，成批远观垂挂轮廓趋同。制作人于 2026-12-16 审阅上述分项，要求将十项可迁移工序程序化，并让未参与开发的执行者制作晴羽草族复测。仅用上述试制中已实做的机制，没有批准训练，没有需要模型接管的固定计算。保留原始项目和源快照作为对照。

## 技术依据与验收方案

继承逐轴分层采样（McKay、Beckman、Conover）、形状保持 Hermite 插值、参数曲面共享纹理坐标、带约束的 Douglas–Peucker 多轨迹降采样、平滑格点噪声与线性混色、Blender mathutils BVH、相机空间包围盒及离线 HTML 图册。保留原生几何、可编辑材质和独立回读。共享模块放在 Blender 插件，专业配方留在调用方，核心和协议不变。

| 工序 | 通用输入与交付 | 验收与边界 |
| --- | --- | --- |
| 分层采样 | 种子、数量、维度到各轴分层样本 | 同输入同排序，每层恰一次，轴顺序不影响 |
| 截面插值、共享坐标、网格、精度 | 独立截面站、表面、端部及采样预算到带 UV 网格 | 端点、有效 UV、拓扑、锚点、预算和回放；叶形与脉络由项目定义 |
| 色素噪声 | 种子、格点、色带和遮罩到颜色 | 形状和可重复性，调色由主创判断 |
| 姿态避让、混合精度相交 | 原型、姿态候选到可行姿态与独立相交报告 | 拒绝无解，重开后独立复核，接触策略按物种说明 |
| 合集构图、审片图册 | 主体包围盒、机位与相对文件到展位及离线页 | 可见范围、重叠、链接、次序和非法输入 |

由主创保留风格、形态、生长方式、允许接触和审美通过判断。将技术通过和审美认可分开。先回归原有计划与原生输出，再在独立生产会话中用不同来源实测。按实调与产物核验复用，失败和返工计入用量。单次生产无法给出因果节省率。

## 接入说明

十项均在 `plugins/blender/botany`。每项都可以从项目单独导入，不要求加载 A4 或使用特定配方。Node 24 调用 JS 模块，Blender 4.5.13 的 Python 进程将插件的 `plugins/blender` 目录放入模块搜索路径。通过参数传入插件位置，避免机器路径进入作品。

| 计数键 | 模块入口 | 使用约束 |
| --- | --- | --- |
| strata | sample.mjs · strata | 轴名与命名空间作为稳定身份；项目将样本映射到艺术参数 |
| section | surface.py · section | 一维分段插值，由配方指定各站数值与特殊区段 |
| chart | surface.py · chart | 自定义二维投影与共享 UV；第三维来自项目的曲面定义 |
| mesh | surface.py · mesh | 两层行网格，末行一个尖点，生成 LeafUV 及 BladeShell |
| pigment | pigment.py · lattice_noise / mix_pigments | 两个入口按同一工序计数，线性颜色 |
| pose | placement.py · solve_poses | 刚性独立对象、调用方提供旋转候选，能原位通过也计一次求解 |
| lod | surface.py · lod | 返回保留的采样行下标，调用方据此重建各档网格 |
| clearance | placement.py · check_clearance | 建议另起进程从保存结果重建对象到各档网格的映射 |
| layout | layout.py · layout | 传入真实主体及观察方向；由调用方落实变换与相机 |
| gallery | gallery.mjs · renderGallery | 由调用方提供标题、编号、视图和作品；相对路径需与工程一致 |

详见[曲面与精度](BOTANY_SURFACE.md)、[色素与避让](BOTANY_PLACEMENT.md)、[采样与交付](BOTANY_ALBUM.md)。三者只依赖 Studio、Node 内建模块或 Blender 自带模块。全套用例随 `npm test` 执行。已有复拍能力仍可通过 `plugins/blender/proofs/index.mjs` 中的 `runBatch(planPath, output)` 读取项目相对工程路径、分辨率、采样和相机列表。

## 记录实际使用

```js
import { measure } from './plugins/blender/botany/trace.mjs';
import { strata } from './plugins/blender/botany/sample.mjs';
const { value, counts } = await measure(() =>
  strata({ seed: 45, count: 2, namespace: 'example.v1', axes: ['size', 'bend'] }));
```

```python
from botany.trace import measure
from botany.surface import section

with measure() as counts:
    samples = section([0, 0.5, 1], [0.3, 1, 0], [0.2, 0.8])
```

每个进程按阶段保存返回的 counts。内层计数作用域独立，未开启时不记录。一次向量化计算可以服务多个实例，一次求解也可能包含多个尝试。只把成功返回并产生有效下游结果的键计入复用覆盖。计数不衡量视觉质量、工作量或节省的 token。批次之外的样片、开发验证、失败重试和独立复测另列。
