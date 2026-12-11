# Maho Studio — 可编程游戏管线（Programmable Game Pipeline, PGP）架构契约书

> **文档状态**：定稿封板（v1.0，独立项目 `MahoStudio` 的顶层权威架构契约，作为 P0 脚手架及后续各算子与引擎后端精进的唯一基准）。
> **项目边界声明**：**Maho Studio 与 Maho Engine 是两个完全平行的独立项目**。
> - `MahoStudio` 是**引擎无关（Engine-Agnostic）的可编程游戏生产平台与管线内核**；
> - **Maho Engine 只是 `MahoStudio` 的一个可插拔引擎后端实现（`IEngineBackend`）**；未来可按同一后端契约平等接入 Unreal Engine、Unity、Godot 或任何自定义渲染/物理运行时，而无需改动上层管线、IR 契约、算子图或 Skill 定义。
> **工程红线**：固化原则（接口一次定对、不做推倒债）；零第三方依赖（纯 Node.js 24 原生 ESM）；全仓 0 禁用分类后缀（统一 `Type` 后缀）；UTF-8 无 BOM；零本机绝对路径。

---

## 0. 核心设计哲学：五条一等公理

传统面向人类开发者的游戏生产链路以“绑定具体引擎、打包好网格+材质+贴图的成品资产”为基本单位，并在白模期就按人类经验锁死厘米级 3C 尺寸。这套范式无法发挥大规模 Agent 集群的生产力。

**Maho Studio 可编程游戏管线（PGP）** 建立在五条一等公理之上：

1. **Studio 与 Engine 彻底平行解耦（Engine-Agnostic Kernel）**：
   - `MahoStudio` 内核只定义**中立的游戏生产 IR、嵌套算子图、V-Cycle 层级编排协议、DCC 编译契约与标准 `EngineBackend` 抽象接口**；
   - `MahoEngineBackend`（以及其他引擎后端）仅作为可插拔适配器挂载，负责把中立 IR 翻译为具体引擎命令（如场景操控、离线棚拍、材质编译、世界打包）。
2. **一切阶段皆算子（Operator-First & Nested Skills）**：
   - 每个生产阶段（含外部资产拆解入库、白模搭建、层级精雕、3C 校准、材质语义声明、DCC 纹理编译、引擎交付）都是强类型算子：
     `Operator: (InputIR, Params, Constraints) -> (OutputIR, Diagnostics, Lineage)`；
   - 算子天然支持**嵌套组合（Atomic / Composite / VCycleHierarchy）**，每个算子一一对应一份声明式 **Skill 契约**；
   - **执行体与算子接口正交**：同一个算子既可以由 **Agent 集群（`AgentSwarm`）** 驱动，也可以由 **确定性代码（`DeterministicCode`）** 或 **外部 DCC / 引擎工具（`DccBridge` / `EngineBackend`）** 驱动，所有产物统一接受**纯确定性不变量门禁（Invariant Gate）**验收。
3. **几何外形、材质算法、输入资源三者彻底拆分**：
   - 资产库不再以“成品 PBR 物体”和独立 `Materials` 材质球为主语；
   - 外部导入的带材质与贴图资产（如 UE 导出包），经 **`Op.0` 拆解算子**拆解为标准 `AssetIR`：**精雕几何 + 顶点流 + 材质槽声明 + 初始参数（原贴图作为强约束初值）**；
   - 这份 `AssetIR` **直接同构于 DCC 算子管线的输入**，打通“资产入库”与“风格化 LookDev 编译”的同一套数据模型。
4. **非刚性有机分区 + V-Cycle 双向层级迭代**：
   - 放弃让单个 Agent 事无巨细精雕整张世界的做法，也放弃死板紧凑的刚性四叉树网格切分（“四叉树 / 1→4→16→64”仅为同颗粒度多 Agent 并行层级的概念类比）；
   - **第一轮自上而下（Top-Down）**：按生态/空间语义有机分区逐层并行精雕，各 Agent 专注各自区域内部；
   - **第二轮自下而上（Bottom-Up）**：由专门的边界融合算子逐层向上只写交界过渡带（Ecotone / Seam Band），自然融合跨区地形、水系、摆件与画风接缝。
5. **双阶段 3C + 精雕落地后美玩大并行**：
   - 打破“白模阶段锁死精确 3C”的人类惯性：**白模阶段（Stage 1）只做 Biome 分区定调，以粗略 3C 动线逻辑作为软约束**；
   - **精雕几何场景落地后（Stage 2 完成）**，执行独立校准算子重新设计微调并冻结真正指导玩法逻辑开发的 **`Grounded3CSpec`**，同时**玩法开发线与材质声明/DCC 编译线完全解耦并行**。

---

## 1. 全景数据流与 6 大核心算子

```text
                ┌──────────────────────────────────────────────────────────────┐
                │  Op.0  pgp.ingest.decompose_asset (外部资产拆解入库算子)      │
                │  UE 等外部成品包 ──► AssetIR(精雕几何 + 顶点流 + 材质槽声明   │
                │                             + 初始参数/原贴图强约束初值)      │
                └─────────────────────────────┬────────────────────────────────┘
                                              │ (Geometry-Only 供给 Stage 2；InitialBindings 供给 Stage 4)
                                              ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────────┐
│  Stage 1 · pgp.stage1.blockout_synthesize                                                       │
│  输入: 会客厅风格/设计主干 + 白模场景搭建指导 (Biome 分区定调 + 粗略 3C 动线软约束)               │
│  执行: Agent 集群整体作为单算子                                                                   │
│  输出: BlockoutSceneIR (通过白模验收门禁)                                                         │
└─────────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                              ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────────┐
│  Stage 2 · pgp.stage2.sculpt_geometry_vcycle                                                    │
│  输入: 验收通过的 BlockoutSceneIR + 资产库纯几何实体                                              │
│  执行: V-Cycle 多层级并行精雕算子 (非刚性有机分区)                                                 │
│        [Top-Down]  L0 世界环境(太阳/天空/气候) → L1 Biome 景观 → L2 地貌水系植被 → L3 精雕摆件     │
│        [Bottom-Up] L3→L2 微区接缝融合 → L2→L1 生态过渡带融合 → L1→L0 全世界收口                   │
│  输出: SculptedGeometrySceneIR (Position/Geometry-Only 精雕几何场景，冻结只读)                    │
└──────────────────────────┬─────────────────────────────────────────────┬────────────────────────┘
                           │ (精雕几何冻结，美玩彻底并行)                  │
                           ▼                                             ▼
┌───────────────────────────────────────────────────┐   ┌─────────────────────────────────────────┐
│  Stage 3B · pgp.stage3.declare_material_vcycle    │   │  Stage 3A · pgp.gameplay.calibrate_3c   │
│  输入: SculptedGeometrySceneIR + 美术风格指导       │   │  输入: SculptedGeometrySceneIR          │
│  执行: 艺术家 Agent 集群同粒度 V-Cycle              │   │  执行: 3C 校准与玩法逻辑 Agent 集群      │
│        [Top-Down]  声明材质算法/顶点流/贴图输入     │   │  输出: Grounded3CSpec (真正指导玩法开发  │
│        [Bottom-Up] 跨区画风融合 + L0 原型归并       │   │        的精雕校准 3C) + 玩法逻辑产物     │
│  输出: DeclaredMaterialSceneIR                    │   │                                         │
└──────────────────────────┬────────────────────────┘   └────────────────────┬────────────────────┘
                           ▼                                                 │
┌───────────────────────────────────────────────────┐                        │
│  Stage 4 · pgp.stage4.compile_dcc_lookdev         │                        │
│  输入: DeclaredMaterialSceneIR                    │                        │
│        + AssetIR.initialBindings (原贴图强约束初值) │                        │
│  执行: DCC 算子管线 (补齐声明顶点流 + 按约束编译    │                        │
│        真实纹理/Ramp/ORM + 内容哈希去重缓存)        │                        │
│  输出: CompiledLookDevSceneIR                     │                        │
└──────────────────────────┬────────────────────────┘                        │
                           └──────────────────────────┬──────────────────────┘
                                                      ▼
                                  ┌───────────────────────────────────────────┐
                                  │  Engine Backend Adapter (可插拔引擎后端层)  │
                                  │  MahoEngineBackend | UnrealBackend | ...  │
                                  │  将中立 CompiledWorldIR + Grounded3CSpec   │
                                  │  编译/同步至目标引擎并驱动预览、验证与交付  │
                                  └───────────────────────────────────────────┘
```

---

## 2. 冻结的核心 IR 契约（Schema v1，引擎无关）

所有 IR 均为**纯 JSON 值对象**、Canonical JSON（键按 Unicode 码点排序）、确定性 SHA-256 `contentHash`、零本机绝对路径、所有分类字段统一 `Type` 后缀（零禁用分类后缀）。

### 2.1 `AssetIR`（`maho.pgp.asset_ir/v1`）—— 资产库与 DCC 管线的同构原子契约

外部导入资产经 `pgp.ingest.decompose_asset` 拆解后直接产出标准 `AssetIR`，其本身即是 DCC 算子管线的输入：
- `geometry` + `vertexStreams` = 精雕几何 + 顶点流；
- `materialSlots` = 声明式材质槽（含所需顶点流与输入贴图语义）；
- `initialBindings` = 初始参数 + 导入资产自带贴图，作为对 Agent 与 DCC 算子的**强约束初值**。

```jsonc
{
  "schemaType": "maho.pgp.asset_ir/v1",
  "schemaVersion": 1,
  "assetId": "env_prop_sm_control_console01",
  "assetName": "SM_ControlConsole01",
  "sourceType": "UeImported",            // UeImported | ExternalDccImported | ProceduralGenerated | DccRemixed
  "categoryType": "Props",               // Architecture | Props | Foliage | Lighting | Decals | Prefabs (无独立 Materials 分类)
  "geometry": {
    "meshPath": "assets/props/env_prop_sm_control_console01/mesh.glb",
    "boundsMin": [-0.6, 0.0, -0.4],
    "boundsMax": [0.6, 1.35, 0.4],
    "sizeMeters": [1.2, 1.35, 0.8],
    "frontAxisType": "NegZ",
    "pivotType": "BottomCenter",
    "triangleCount": 4820,
    "lodPaths": []
  },
  "vertexStreams": {
    "presentStreamTypes": ["Position", "Normal", "Tangent", "TexCoord0"],
    "requiredStreamTypes": ["Position", "Normal", "Tangent", "TexCoord0", "Color0SemanticMasks"],
    "streamLayoutNotes": {}
  },
  "materialSlots": [
    {
      "slotIndex": 0,
      "slotName": "MainChassis",
      "semanticSurfaceType": "PaintedMetal",
      "uvLayoutType": "UniqueBaked",          // Tileable | UniqueBaked | TrimSheet | Triplanar
      "declaredMaterialArchetypeId": null,
      "requiredVertexStreamTypes": ["Position", "Normal", "Tangent", "TexCoord0", "Color0SemanticMasks"],
      "requiredTextureInputTypes": ["Albedo", "Normal", "Orm"],
      "constraintStrengthType": "LockDetail"  // LockDetail | GuideStructure | IgnoreReference
    }
  ],
  "initialBindings": {
    "constraintStrengthType": "LockDetail",
    "scalars": { "roughnessFactor": 0.62, "metallicFactor": 0.45 },
    "vectors": { "baseColorTint": [1.0, 1.0, 1.0, 1.0] },
    "textures": {
      "albedo": "assets/shared/textures/abc123_console_d.png",
      "normal": "assets/shared/textures/def456_console_n.png",
      "orm": "assets/shared/textures/ghi789_console_orm.png"
    }
  },
  "lineage": {
    "sourceAssetId": "SM_ControlConsole01",
    "operatorId": "pgp.ingest.decompose_asset",
    "contentHash": "<sha256>"
  }
}
```

#### 三档初值约束语义（`constraintStrengthType`）
| 取值 | 约束强度 | 语义与适用场景 |
|---|---|---|
| **`LockDetail`** | 强约束 | 导入资产自带贴图作为刚性先验：DCC 算子必须保留原始高频细节/文字/结构缝，只允许重调色、去光影、风格化重映射与磨损叠加（Hero 道具、标牌、精密机械）。 |
| **`GuideStructure`** | 结构引导 | 仅提取原贴图的边缘/结构/高度/AO 作为引导遮罩，允许彻底替换表面材质类别与画风。 |
| **`IgnoreReference`** | 零约束 | 完全忽略原贴图，仅凭几何遮罩与材质声明从零程序化生成（平铺墙体、岩石、地表、自然构件）。 |

---

### 2.2 `SceneHierarchyIR`（`maho.pgp.scene_hierarchy_ir/v1`）—— 跨阶段演进的递归场景真源

同一份中立场景 IR 随阶段单调推进 `stageType`：
`BlockoutGuideline` → `BlockoutScene` → `SculptedGeometryScene` → `Calibrated3CScene` / `DeclaredMaterialScene` → `CompiledLookDevScene`。

#### 非刚性有机分区节点（支持任意分支因子、非紧凑边界 + 重叠融合带）

```jsonc
{
  "regionId": "biome_mountain_north",
  "parentRegionId": "world_root",
  "depth": 1,
  "regionRoleType": "Biome",                  // World | Biome | SubZone | MicroArea
  "biomeType": "Mountain",                    // Mountain | Lake | Forest | Desert | Ruin | Industrial | Coastal | Custom
  "spatialFootprint": {
    "shapeType": "Polygon2D",                 // Polygon2D | Circle2D | Box2D
    "centerXZ": [0.0, 420.0],
    "radiusMeters": 320.0,
    "polygonXZ": [[-280, 160], [260, 180], [310, 680], [-250, 650]],
    "blendBufferMeters": 36.0                 // 融合带宽度：Top-Down 不侵犯邻区核心，Bottom-Up 专写重叠融合带
  },
  "neighborRegionIds": ["biome_forest_west", "biome_lake_east"],
  "childRegionIds": ["subzone_ridge_a", "subzone_valley_b", "subzone_pass_c"],
  "topDownStatusType": "Completed",
  "bottomUpFusionStatusType": "Completed",
  "rough3cFlowIntent": {                      // Stage 1 软约束：仅标明大致 3C 动线逻辑与 Biome 定调
    "entryDirections": ["South"],
    "exitDirections": ["East"],
    "traversalIntentType": "AscendingPath",
    "landmarkVisibilityTargets": ["world_summit_beacon"]
  },
  "environmentPayload": {},                   // L0: sun/sky/climate; L1-L2: terrain/water/foliage macro params
  "geometryEntities": [],                     // L3: geometry-only 实例摆放 (transform + assetId，零材质/纹理写死)
  "materialDeclarations": [],                 // Stage 3B: 材质算法原型 + 所需顶点流 + 所需贴图输入 + 约束强度
  "compiledLookDevRefs": []                   // Stage 4: 去重编译键 -> 补齐顶点流计划 + 编译纹理路径 + 材质实例绑定
}
```

#### 边界融合契约（`seamFusions[]`）
- Bottom-Up 阶段对同层所有相邻区域对 `(minRegionId, maxRegionId)` 自动生成确定性融合任务；
- 融合算子仅获得交界融合带的写权限，严禁破坏两侧核心区主体；
- 区分 `GeometrySeam`（地形/水系/摆件过渡）与 `MaterialSeam`（跨区画风过渡 + L0 材质算法原型向上归并收敛）。

---

### 2.3 `Grounded3CSpec`（`maho.pgp.grounded_3c_spec/v1`）—— 精雕落地后的硬 3C 真源

- 只能在 `SculptedGeometryScene` 验收冻结**之后**生成，强制携带 `sculptedSceneContentHash`；
- 基于真实精雕地形坡度、实际掩体/跳台高度与视野遮挡重新微调锁定精确 3C 数值，作为下游玩法逻辑开发的硬约束。

---

## 3. 通用算子内核与可插拔引擎后端抽象

### 3.1 通用算子内核（`src/core/`）
- **`OperatorRegistry`**：冻结注册 6 大核心算子（支持后续扩展任意子算子），每个算子绑定 `operatorId`、`operatorScopeType`、`skillId`、`inputSchemaType`、`outputSchemaType`、`executorModeType`、`childOperatorIds`、`invariantGateIds`；
- **`ExecutorRegistry`**：按 `(operatorId, backendType)` 路由执行器（`AgentSwarm` | `DeterministicCode` | `DccBridge` | `EngineBackend`），同一条管线可混合多种后端；
- **`InvariantGateRunner`**：与后端完全无关的确定性验收门禁；
- **`VCycleRunner`**：通用 Top-Down 并发精雕 + Bottom-Up 边界融合双向层级调度器。

### 3.2 引擎后端抽象层（`src/backends/`）—— Maho Engine 作为平等的后端之一
定义中立的 **`EngineBackendContract`**，隔离 Studio 管线与任何具体游戏引擎：
- `backendId`（如 `'maho-engine'`、`'unreal-engine'`、`'null-dryrun'`）
- `engineFamilyType`（`'MahoEngine'` | `'UnrealEngine'` | `'CustomEngine'` | `'DryRunReference'`）
- `capabilities`（明确声明当前后端支持哪些能力：`supportsAssetIngest`、`supportsRealtimeSwarmBus`、`supportsHeadlessCapture`、`supportsMaterialCook`、`supportsWorldExport`）
- 标准方法契约：
  1. `describeCapabilities()` — 返回能力声明与协议版本；
  2. `translateAssetIR(assetIR)` — 将中立 `AssetIR` 翻译为目标引擎资产描述（例如 Maho Engine 的 `.mspec` / `MaterialIR` / 顶点流布局）；
  3. `compileSceneBundle({ compiledSceneIR, grounded3CSpec, assets })` — 将最终 `CompiledLookDevScene` + `Grounded3CSpec` 翻译为目标引擎可加载的世界包描述（例如 Maho Engine 的 `world_scene_manifest` 投影、材质实例表与 3C 配置，**且不强依赖本机是否已编译该引擎二进制**）。

本仓同时提供两个一等参考后端实现：
- `DryRunReferenceBackend`（零外部依赖的通用参考后端，用于端到端协议自检与离线测试）；
- `MahoEngineBackend`（面向 Maho Engine 的适配翻译层：将中立 IR 投影为 Maho 的 `world_scene_manifest`（含由最终世界盒与最终出生点确定性推导的 `benchmarkCameras[]` 审图机位）/ `FMaterialDescriptor` / `FMaterialInstanceDescriptor` 描述记录 / `MASP/1` 会话契约，且通过配置注入外部路径，**源码零硬编码本机路径、零强制耦合 Maho 源码树**）。`FMaterialDescriptor` / `FMaterialInstanceDescriptor` 是**编译计划记录**（原型、语义面、缓存 key、计划路径、引用计数），不是资产：真正的 `.mmat` / `.mmatinst` JSON 文档只在 `exportMahoWorldPackage()` 导出项目时由 `maho_material_emitter.mjs` 写出。

### 3.3 插件扩展层（`src/core/plugin_contract.mjs` + `plugins/`）

**定位**：管线核心是中立的固化协议，任何**与具体工具格式相关**的能力一律作为插件挂在核心之上。核心层不出现任何厂商/格式/项目名称，这一点由自动化测试强制（核心源码不得包含其插件的厂商字符串）。

冻结协议由核心持有：

| 概念 | 契约 |
|---|---|
| `PLUGIN_MANIFEST_SCHEMA` | `maho.pgp.plugin_manifest/v1`，字段封闭（`pluginId` / `pluginFamilyType` / `entryModule` / `capabilities`） |
| `PLUGIN_FAMILY_TYPES` | `IngestSourceAdapter` \| `LibraryPublisher` \| `OperatorBackend` \| `EngineBackend`（**封闭集**，新增一族是核决定，不是插件决定） |
| `PLUGIN_HOOK_NAMES` | `resolveIngestSource` / `publishAssets`（封闭钩子集） |
| `PLUGIN_CONTRACT_VERSION` | `1`；版本不符直接拒载 |

三条不可让步的约束：

1. **插件产出不得重新定义 IR**：插件的 `emittedSchemaTypes` 只能落在管线已冻结的 schema 集内，`ingestSourceType` / `publishTargetType` 必须 PascalCase 且全局唯一；否则 `DUPLICATE_INGEST_SOURCE_TYPE` / `DUPLICATE_PUBLISH_TARGET_TYPE` / `UNDECLARED_PLUGIN_OUTPUT`。**声明了能力却没有对应钩子，在 definePgpPlugin 阶段即拒载**（`CLAIMED_CAPABILITY_WITHOUT_HOOK`）。
2. **核心对插件输出行使验收权**：`PluginRegistry` 用管线**同一个** schema 校验器验证插件产物，插件漂移在接缝处失败而不是污染下游（`INVALID_PLUGIN_OUTPUT_SCHEMA`）。
3. **加载失败不静默**：`plugins/*/plugin.json` 载入失败即抛错。静默跳过会让管线行为取决于"哪个插件恰好能 import"，随后变成一句令人费解的 `INGEST_SOURCE_TYPE_UNAVAILABLE`。

**接缝位置**：插件只插在 `Op.0` **之前**——把外部导出解析为已冻结的 `asset_source_package`。`Op.0` 因此永远不知道一个包从哪里来，算子契约对导出格式完全免疫。

```text
外部导出（可选宿主侧前置，如引擎编辑器内一次性导出）
        │
        ▼
plugins/<id>/  ── resolveIngestSource ──►  maho.pgp.asset_source_package/v1
        │                                        │
        └── 由 PluginRegistry 校验产出 ───────────┘
                                                 ▼
                                    Op.0（不认识任何导出格式）
```

一等参考插件（每个插件 claim 一个独立的 `ingestSourceType`，互不污染）：

| 插件 | `ingestSourceType` | 输入 | 引擎依赖 |
|---|---|---|---|
| `plugins/ue_bridge/` | `UeBridgeExport` | 引擎已导出的目录（`Content/Worlds/<World>/world_scene_manifest.json` + `.glb` + `.png`） | 无（编辑器只属于上游一次性导出） |
| `plugins/ue_bundle/` | `UeBundleExport` | 引擎导出 Bundle（多文档 + 二进制载荷），**内置转换器**转成 Maho 空间导出树 | 无（转换纯 Node，宿主程序启动器刻意不 vendored） |
| `plugins/asset_library/` | `AssetLibraryCatalog` | 资产库目录（`Catalog/catalog_index.json` + `Library/**/asset.mspec.json` + 网格） | **无渲染器、无缩略图、无引擎** |

`ue_bridge` 的诚实性约束见其 `README.md`：几何事实（面数、顶点流）**从 GLB 容器实测**，无法实测
的网格**带结构化诊断丢弃**，无法表示的 per-slot 参数**显式上报为不可表示**而不是塞进私有字段。

`asset_library` 是**重建**而非搬运，理由是原工具链把渲染绑进了数据模型：为了拍缩略图，它无头启动
引擎、走 MCP 抓帧、审计像素 —— 那是整条链唯一不可移植的部分，也让「条目是什么」依赖于「谁能给它
拍照」。重建后职责切回正确接缝：**条目是什么**归插件，**要花多少三角面**从字节实测，**长什么样**
归浏览器按需渲染。因此 `previewSourceType` 只有 `BrowserRendered` / `Missing` 两个取值，都不声称
存在一张存图；`Materials` 不再是一等资产分类（管线本就禁止）；材质表面 / UV / 朝向词表直接复用
`src/core/ir_schemas.mjs`，不再持有第二份拼写。旧版护照仍可读，`normalizePassport()` 在入口归一化
并逐字段记录改名与丢弃 —— 精炼模型不等于「你的库读不了了」。

---

### 3.4 编译请求契约（管线不感知项目，项目自持缓存）

**定位**：DCC 算子管线是**无状态的生产者**。它不认识项目、不存缓存、不记历史；缓存属于项目，因为编译产物本来就要随项目版本一起发布。对项目而言，它是一个「有求必应」的黑盒。

`	ext
项目                                            DCC 管线
──────────────────────────────────────────      ──────────────────────────────────
describeCompileRequest(scene, assets)  ───────► 纯函数：每个编译单元的 key + 产物路径
                                                （不编译、不落盘、无副作用）
partitionByCache(described, isPresent)          ── 项目自查 Content/ 已有哪些单元
compileLookDevRequest(..., missKeys)   ───────► 只为 missKeys 生产字节（无写盘）
项目把字节写进自己的 Content/<artifactPath>      ── 项目持有产物
`

**三条不可让步的性质**：

1. **describe(R).key === compile(R).key** —— 二者共用同一个 descriptor 实现，所以是构造保证，不是约定；测试当作恒等式断言。
2. **烘焙旋钮进 key** —— akeResolution / akeSeed 是编译输入，不同分辨率必须是不同 key，否则先跑的那次会静默定义另一次。
3. **rtifactOutputType 区分「文件」与「烘焙内部」** —— `File` 才产生可缓存文件；`InsideBake`（Height / CurvatureMask / AoMask）在合成 Albedo / Normal / ORM 时被消费，**不命名任何路径**。compiledTexturePaths 只含 `File` 条目，因此「计划长度 = 缓存文件数」这个旧等式已废弃。

**为什么字节不放进 IR**：IR 是会被哈希与比较的 JSON；把 PNG 字节塞进去会让运行报告不可序列化、内容哈希失去意义。所以产出字节的一半以独立函数存在于算子旁边，而不是算子内部。

---
## 4. 独立仓库目标结构（`MahoStudio/`）

```text
MahoStudio/
├── package.json                                  # {"name":"maho-studio","type":"module","private":true}, 零依赖
├── README.md                                     # Maho Studio 总览：与 Maho Engine 平行定位、PGP 架构、CLI 用法
├── docs/
│   ├── PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md # 本架构契约书（封板）
│   └── P0_SCAFFOLD_PLAN.md                       # P0 脚手架施工单
├── src/
│   ├── cli.mjs                                   # 独立零依赖 CLI（operators / skills / backends / plugins / validate / decompose / run）
│   ├── core/
│   │   ├── canonical.mjs                         # Canonical JSON、SHA-256、contentHash、路径安全守卫
│   │   ├── ir_schemas.mjs                        # 全部冻结枚举与 IR 校验器（AssetIR / BlockoutGuideline / SceneHierarchyIR / Grounded3CSpec）
│   │   ├── operator_kernel.mjs                   # OperatorRegistry / ExecutorRegistry / InvariantGateRunner / OperatorKernel / LineageTree
│   │   ├── vcycle_runner.mjs                     # 通用 V-Cycle 双向层级编排器（非刚性有机分区 Top-Down 并发 + Bottom-Up 边界融合）
│   │   ├── plugin_contract.mjs                   # 冻结的插件协议：manifest 校验 / 钩子集 / PluginRegistry / 目录装载
│   │   └── pipeline_runner.mjs                   # 顶层 PGP 编排器（Op.0 -> Stage 1 -> Stage 2 -> [Stage 3A ∥ Stage 3B -> Stage 4] -> Backend Export）
│   ├── operators/
│   │   ├── index.mjs                             # 注册全部 6 大核心算子 + 默认确定性参考后端
│   │   ├── op_asset_decompose.mjs                # Op.0: pgp.ingest.decompose_asset
│   │   ├── op_stage1_blockout.mjs                # Op.1: pgp.stage1.blockout_synthesize
│   │   ├── op_stage2_sculpt_geometry.mjs         # Op.2: pgp.stage2.sculpt_geometry_vcycle
│   │   ├── op_stage3a_calibrate_3c.mjs           # Op.3A: pgp.gameplay.calibrate_3c
│   │   ├── op_stage3b_declare_materials.mjs      # Op.3B: pgp.stage3.declare_material_vcycle
│   │   └── op_stage4_compile_dcc.mjs             # Op.4: pgp.stage4.compile_dcc_lookdev
│   └── backends/
│       ├── backend_contract.mjs                  # 引擎无关后端契约与 BackendRegistry
│       ├── dryrun_backend.mjs                    # 通用参考后端（DryRunReference）
│       └── maho_engine_backend.mjs               # Maho Engine 适配器后端（作为可插拔实现之一）
├── src/support/                                  # 跨插件共用的中立工具
│   └── glb_probe.mjs                             # 从 GLB 容器实测面数与顶点流（两个插件共用）
├── plugins/
│   ├── ue_bridge/                                # ingestSourceType = UeBridgeExport
│   │   ├── plugin.json / plugin.mjs              # manifest + 唯一钩子 resolveIngestSource
│   │   ├── bridge_reader.mjs                     # 导出目录 -> asset_source_package（几何事实实测，不可用则带诊断丢弃）
│   │   ├── taxonomy_map.mjs                      # 名称/混合模式 -> 分类与表面语义（可覆盖，逐条记录判定依据）
│   │   └── README.md
│   └── asset_library/                            # ingest + publish AssetLibraryCatalog（无渲染器 / 无缩略图 / 无引擎）
│       ├── plugin.json / plugin.mjs
│       ├── core/taxonomy.mjs                     # 封闭词表（无 Materials 分类）+ 分类启发式
│       ├── core/passport.mjs                     # 干净护照模型 + 旧文档入口归一化 + 严格校验
│       ├── core/catalog.mjs                      # 轻索引投影与结构化检索
│       ├── core/semantic_card.mjs                # 六档 profile 语义卡 + 光度包络硬规则
│       ├── core/reader.mjs                       # 库目录 -> asset_source_package（面数实测胜于声明）
│       ├── core/publisher.mjs                    # 写库：几何实测、贴图内容寻址、索引重建、用自己的 reader 验签
│       └── README.md
├── skills/
│   ├── index.json                                # schemaType: "maho.pgp.skills_index/v1", skillCount: 6
│   ├── pgp-asset-decompose/SKILL.md
│   ├── pgp-stage1-blockout/SKILL.md
│   ├── pgp-stage2-sculpt-geometry/SKILL.md
│   ├── pgp-stage3a-calibrate-3c/SKILL.md
│   ├── pgp-stage3b-declare-materials/SKILL.md
│   └── pgp-stage4-compile-dcc/SKILL.md
└── test/
    ├── pgp_kernel_and_ir.test.mjs
    ├── pgp_vcycle_and_operators.test.mjs
    └── pgp_e2e_backends_and_cli.test.mjs
```

---

## 5. 演进路线图（P0 脚手架 → P1..P4 精进）

- **P0（本次施工）**：封板本架构契约，搭建完整的 `MahoStudio` 独立仓库 P0 脚手架（内核 + IR + V-Cycle + 6 核心算子 + 引擎后端抽象与 MahoEngine 适配器骨架 + 6 份嵌套 Skill + CLI + 全量单测）。
- **P1（资产拆解与 DCC 真编译精进）**：完善 `Op.0` 对真实 UE/glTF 导出包的深度拆解，并将 `Op.4` 的 `DccBridge` 执行器接入真实几何顶点流烘焙与程序化纹理/Ramp 合成器。
- **P2（Agent 集群执行器精进）**：接入多模态 LLM Provider 与并发 Agent Swarm 调度器，实装 Stage 1–3 的真实自然语言与视觉反馈驱动。
- **P3（Maho Engine 实时后端打通）**：把 `MahoEngineBackend` 接入 Maho Engine 的 `MASP/1` 并发总线、离屏棚拍、离线 ShaderCook 与 Shipping 打包，形成完整端到端可玩游戏产线，并保持对其他引擎后端的平等扩展能力。
