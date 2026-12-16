# OW01 / OW02 · 从画面证据到区域计划

本阶段只做只读规划。没有生成场景、训练或授予执行权。单张透视图无法唯一确定景深、绝对尺度与背面。原画由主创或视觉提供者标注。机器承担摘要绑定、几何与拓扑复核、跨区归属和缺口定位。参考 C05 内容寻址、C19 稳定身份及 C20 修订影响，采用有向图可达性、区域接口和局部依赖。画面坐标与世界坐标分离，禁止根据像素比例假定世界距离。

插件独立于穿模应用。复用 SDK 的 sha256Bytes 和 canonicalDigest。项目文件版本 1 是该插件的本地数据约定，不改变 studio.operator/1.0。输入不得自动授权写入、生成、训练或发布。拒绝重复身份、未知字段、悬空归属、非有限数值、无效图像和原画摘要不符。结构错误与可补的业务缺口分开。

## 数据边界

以一份 PNG 和一份 UTF-8 JSON 为输入。下列类型记法说明全部字段。标识用字母或数字起始，后续允许字母、数字、点、短横线和下划线。画面 uv 以左上为原点，向右向下归一到 0–1。世界点遵循项目声明的右手坐标系，以米计。三维点只有项目测量或明确设计可填写，未知填 null。写入的点是调用方陈述，规划器不背书其真实性。

```text
Intent {
  version: 1, title: string, imageSha256: "sha256:<64 lowercase hex>",
  usageType: "LocalReview" | "ProductionPlanning",
  basis: string, upAxis: "Y" | "Z",
  regions: [{ id, label, protected: boolean, requiredAssetIds: id[] }],
  anchors: [{ id, label, regionId, uv: [u,v] | null,
              positionMeters: [x,y,z] | null,
              evidenceType: "Visible" | "Inferred" | "Unknown", note: string }],
  sightlines: [{ regionId, anchorId }],
  links: [{ id, from, to, bidirectional: boolean, widthMeters: positive | null }],
  routes: [{ id, label, anchorIds: id[] }],
  assets: [{ id, digest: "sha256:<64 lowercase hex>" }]
}
```

区域至少一个，每区至少一个锚点。每个锚点仅由一个区域持有。sightlines 指向需要观察的共享地标，仅创建引用，不重复建模，不声明实际可见。Visible 需要 uv，Unknown 不得带世界点。links 端点使用锚点 ID，单向和双向均可，拒绝重复有向边。routes 按途经点有序给出，至少两点，逐段检查显式边。缺少合法连接单独报告，不能用直线自动补桥。assets 仅表示提交方所声明的资产目录修订，不证明文件存在或有使用权。

## 计算与交付

纯函数 planWorld(intent, image) 接受已读取的 image = {sha256, width, height}，返回可序列化对象。报告中保留完整 intent 和 image，另含下列字段。issues 的 code 用英文稳定值，message 面向人。按影响范围记录相关区域。未知的三维点不计入已知距离，路线任一段未知或断开时总长填 null。完整路线的长度是项目折线米数，未经碰撞、坡度或实物通行验收。

```text
{
  intent, image, revisionDigest,
  statusType: "NeedsInput" | "Candidate",
  regions: [{id, ownedAnchorIds, referencedAnchorIds, neighborIds,
             dependencyRegionIds, missingAssetIds, revisionDigest}],
  routes: [{id, lengthMeters: number | null, segments:
            [{from, to, linkId: id | null, lengthMeters: number | null}]}],
  issues: [{code, regionIds: id[], message}]
}
```

revisionDigest 由 SDK 计算。集合次序无语义，路线点次序有语义。区域摘要只受相关信息影响，包含图像与空间依据、区域、所需资产、锚点、外部引用锚点、边界接口与相连端点；无关区域变更不影响保护区。跨区连接同时归属两端的检查范围。区域摘要是计划的输入指纹，不能用来直接复用 Blender 产物。候选状态仍需独立复核。

命令从插件目录的 cli.mjs 进入。inspect 读取 PNG 并给出摘要及宽高。plan 复核同一份原画与意图，输出到全新目录的 plan.json 和 review.html，只用本机资源。退出码 0 表示候选，1 表示已定位的待补输入，2 表示输入错误或未交付。对照页须指出图上可见锚点、推断、未知、空间与路线缺口；不得用二维图替代三维场景。原画与本地评审页不得擅自外发。


## 第一项原生交接 · 路线截面放样

依据 [C25](../../work-orders/code/C25.md) 和现有 [放样实现说明](../../implementation/C25.md)，复用其几何、数值判定与独立回读。按路线范围交接，不从一张画自动决定曲线、截面或护栏。只解决定宽、开放折线的单项候选。使用者给出具体路线、计划摘要、截面和显式选择。仅返回可核验的 C25 输入，不发起安装、发布或修改基线。由获准的本地宿主调用 executeCurveSweep。

输入为完整计划及 { revisionDigest, routeId, profile }。profile 按 C25 的显式二维点、原点和闭合声明传入，横向跨度以米计，应与沿途各段声明宽度一致。路线中心线不变。项目声明为右手 Y 向上时，按绕 X 轴正转 90 度变为 [x, -z, y]；Z 向上直接使用。保持原始有序折线与米制，采用 C25 的 ZUpConstrained。禁止自动平滑、猜高度、补缺失段、在变宽处取平均。

先从原始意图和图像描述重新推导计划并比对修订，不采信修改过的派生数据。检查路线实际使用的每段和锚点，缺位置、宽度、退化段、断路或截面不匹配时拒绝。路线外的未决资料不得伪造成已完成，保留在世界计划中。该放样候选只生成独立几何，不改写沿途区域或宣称碰撞、净空与美术通过。保护区域不授予任何写权限。候选的来源含原画、计划和具体路线标识；本地复核用途不扩大。
