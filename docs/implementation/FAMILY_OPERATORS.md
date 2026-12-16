# L4 资产族与造型控制

选型、首件审片、同族批量生产与原型归档遵循[资产生产管线](../ASSET_PRODUCTION_PIPELINE.md)。

## 制作依据

晴羽两轮十件白模中，窗肋围绕同一个开口排布，仪器的附件依赖转轴和安装面，花冠随花梗末端标架运动，碎岩要落到实际峰面。上一轮本地小模型逐件写脚本，十份首稿均未完成构建。改用六种几何零件后九件可以出图，但每件有两至十九组彼此分离的零件。窗框、花冠和支架的依赖关系需要在参数变化时持续成立。制作人已授权把这组经验程序化，未涉及训练、材质或美术资产入库。

采用参数化 CAD 的零件族和程序化造型中的形状文法。每类提供有限的结构分支和独立的分级参数。沿用已有精制配方的局部坐标、曲线和剖面算法，改变重复数时重算间距和附属构件位置，姿态变化时共享锚点与变换。在统一的局部空间完成组装，末端整体缩放。项目仍须决定选型、用途、尺寸和视觉验收。范围限于下表，其他形态需要新设计。

## 从 L3 设计单调用五轴圆窗

新族先由主美定边界和新品判据，L3 同步提交可编辑原型和[参数空间设计单](PARAMETER_SPACE.md)。独立复核代表件并经主美审片、复盘获准后，提炼 L4。项目锁定设计单版本与实现修订，批量选参和生成共用同一值域。

从 `families.dial_space` 导入 `DIAL_SPACE`，用 `families.space.validate_batch(DIAL_SPACE, recipes)` 校验整批。再从 `families.dial` 导入 `emit`，对每个完整配方调用 `emit(put, **recipe)`。例如 `emit(put, petals=8, motif='lotus', heart='eye', accent='pearl', fullness=2)`。固定外径，五轴均必填，回调沿用下文约定。按主瓣数和主孔轮廓判重，改变中心、次孔或饱满度可以调整细节。生成后仍须复核实际造型差异。

## 原有统一入口

在 Blender 4.5.13 内将仓库的 `plugins/blender` 加入模块搜索路径，导入 `from families.contract import emit`。调用 `emit(put, familyType, form, count, shape, scale)`，也可直接从对应模块导入 `emit(put, form, count, shape, scale)`。模块导出 `FORMS`。全参数必填。未知族、错误形态、非整数档位、布尔值及越界倍率均报错，不替调用方猜测参数。

- `put(name, vertices, faces, smooth=True)` 接收同坐标系内的局部部件，顶点为 XYZ，Z 向上，面索引从零开始。可按调用顺序保存同名部件，勿以重名覆盖。需原生窗饰锐边时让回调返回新建网格对象。挂接、材质、相机、灯光、入库和失败回滚归宿主。回调应写入隔离候选，整件成功后再发布。
- `count` 与 `shape` 是 1、2、3 三档。含义按下面从左到右排列。`scale` 是 0.25 到 4 的有限倍率，1 为原尺寸。各形态本地尺寸不同。
- 例子见[可执行短例](model-examples/family.md)。对照 [L3 设计](COMPONENT_OPERATORS.md) 和[检查范围](COMPONENT_INSPECTION.md)。

|familyType|form|数量档|造型档|
|---|---|---|---|
|flowers|rosette|主花外层 7 / 8 / 9 瓣|收拢 / 自然 / 舒展|
|flowers|bells|每弧茎 3 / 4 / 5 朵|收拢 / 自然 / 舒展|
|flowers|raceme|10 / 12 / 14 侧枝|收拢 / 自然 / 舒展|
|tracery|dial|8 / 12 / 16 主瓣|细瘦 / 适中 / 饱满|
|tracery|twin|顶花 3 / 4 / 5 叶|细瘦 / 适中 / 饱满|
|tracery|broken|6 / 7 / 8 扇骨|细瘦 / 适中 / 饱满|
|instruments|armillary|周天 120 / 180 / 240 刻度|极轴低 / 中 / 高|
|instruments|casket|9 / 11 / 13 盖板|拱盖低 / 中 / 高|
|instruments|telescope|方位 48 / 72 / 96 刻度|仰角低 / 中 / 高|
|ridges|saddle|副脊和附岩稀疏 / 适中 / 密集|低缓 / 陡峭 / 高耸|

## 验收

原生回归入口为 `node --test test/families/operators.test.mjs`。在 `sculpt.trace.measure()` 范围内收集 `l4.<familyType>` 和底层成功调用次数。内部嵌套计数不代表多次模型请求。已知形态可进行同输入重放和换档对照，原生后端版本、平台及精度可能影响数值结果。重放核对几何和参数，工程文件字节不作为几何等价条件。

独立重开，检查有限坐标、闭壳、绕序、自交和接触分组。检验单一装配时须同时核对 `ok`、`components` 长度及未决项。壳间允许有意嵌接。接触不保证焊接、受力、活动间隙或打印可用。审片应核对透空、支撑、姿态、外形和附属细节。实测同题仅反映既有造型族的复用，不能外推到未知题材。
