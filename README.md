# Maho Studio

**引擎无关（Engine-Agnostic）的可编程游戏生产平台与管线内核。**

Maho Studio 与 Maho Engine 是两个**完全平行**的独立项目：

- **Maho Studio** 定义中立的游戏生产 IR、嵌套算子图、V-Cycle 层级编排协议、DCC 编译契约
  与标准 `EngineBackend` 抽象接口；
- **Maho Engine 只是 Maho Studio 的一个可插拔引擎后端实现**。同一套契约下可以平等接入
  Unreal、Unity、Godot 或任何自定义运行时，而无需改动上层管线、IR、算子图或 Skill 定义。

当前仓库为 **P0 脚手架**：内核、冻结 IR 契约、通用 V-Cycle 编排器、6 大核心算子、
两个一等参考后端、6 份嵌套 Skill、零依赖 CLI 与三套全量单测全部落地并通过验收。

## 快速开始

要求 Node.js 24+，**零第三方依赖**，无需 `npm install`（仓库中不存在也不允许存在 `node_modules`）。

```powershell
git clone --recursive https://github.com/InputWindy/Maho-Studio.git
node src/cli.mjs operators --json
node src/cli.mjs skills --json
node src/cli.mjs backends --json
node src/cli.mjs run --backend=dryrun-reference --json
node src/cli.mjs run --backend=maho-engine --json
```

六种命令（`operators` / `skills` / `backends` / `validate` / `decompose` / `run`）、两个后端、
三个 `max-depth` 档位均返回合法 JSON 且退出码为 0。

## 五条一等公理

1. **Studio 与 Engine 彻底平行解耦**：内核只认中立 IR 与后端契约；引擎协议翻译严格隔离在
   `src/backends/maho_engine_backend.mjs` 内，并通过 `BackendRegistry` 与
   `dryrun-reference` 平等注册调用。
2. **一切阶段皆算子**：每个生产阶段都是强类型算子
   `(InputIR, Params, Constraints) -> (OutputIR, Diagnostics, Lineage)`，
   并与一份声明式 `SKILL.md` 契约 1:1 绑定。执行体（`AgentSwarm` / `DeterministicCode` /
   `DccBridge` / `EngineBackend`）与算子契约正交。
3. **几何外形、材质算法、输入资源三者彻底拆分**：外部成品资产经 `Op.0` 拆解为
   `AssetIR = 精雕几何 + 顶点流 + 材质槽声明 + 原始贴图强约束初值`，
   与 DCC 编译管线共用同一套数据模型。
4. **非刚性有机分区 + V-Cycle 双向层级迭代**：放弃刚性四叉树。Top-Down 按生态 / 空间语义
   有机分区并行精雕（任意分支因子），Bottom-Up 只写交界过渡带（Ecotone / Seam Band）。
5. **双阶段 3C + 精雕落地后美玩大并行**：白模阶段只做 Biome 分区定调与软 3C 动线约束；
   精雕几何冻结后才校准并锁定真正的 `Grounded3CSpec`，同时玩法开发线与
   材质声明 → DCC 编译线完全解耦并行。

## 数据流

```text
Op.0 decompose_asset           外部资产包 -> AssetIR（几何 + 顶点流 + 材质槽 + 强约束初值）
  └─> Stage 1 blockout_synthesize        -> BlockoutScene（分区 / 邻接 / 融合带 / 软 3C 意图）
        └─> Stage 2 sculpt_geometry_vcycle -> SculptedGeometryScene（geometry-only，冻结只读）
              ├─> Stage 3A calibrate_3c ------------> Grounded3CSpec（锚定精雕场景哈希）
              └─> Stage 3B declare_material_vcycle
                        └─> Stage 4 compile_dcc_lookdev -> CompiledLookDevScene
                              └─> EngineBackend.compileSceneBundle(...)
```

顶层编排用 `Promise.all` 让 **Stage 3A** 与 **Stage 3B → Stage 4** 两条分支真正并行，
最后统一交给选定后端投影。

## 六大核心算子

| 算子 | `operatorId` | Skill | 职责 |
|---|---|---|---|
| Op.0 | `pgp.ingest.decompose_asset` | `pgp-asset-decompose` | 拆解外部成品资产为标准 `AssetIR`，推导三档约束强度 |
| Op.1 | `pgp.stage1.blockout_synthesize` | `pgp-stage1-blockout` | 非刚性 Biome 分区白模，邻接 / 融合带 / 软 3C 动线 |
| Op.2 | `pgp.stage2.sculpt_geometry_vcycle` | `pgp-stage2-sculpt-geometry` | V-Cycle 纯几何精雕 + 几何接缝融合 |
| Op.3A | `pgp.gameplay.calibrate_3c` | `pgp-stage3a-calibrate-3c` | 精雕落地后校准并冻结 `Grounded3CSpec` |
| Op.3B | `pgp.stage3.declare_material_vcycle` | `pgp-stage3b-declare-materials` | 材质原型 / 顶点流 / 贴图声明 + 画风融合 + 预算收敛 |
| Op.4 | `pgp.stage4.compile_dcc_lookdev` | `pgp-stage4-compile-dcc` | 顶点流缺口计划 + 三档纹理编译 + 内容哈希去重 |

## 冻结 IR 契约（Schema v1）

| Schema | 说明 |
|---|---|
| `maho.pgp.asset_ir/v1` | 资产原子契约；`categoryType` **禁止** `Materials`；贴图只进 `initialBindings` |
| `maho.pgp.blockout_guideline/v1` | 白模搭建指导：Biome 计划、融合带、软 3C 意图 |
| `maho.pgp.scene_hierarchy_ir/v1` | 跨阶段递归场景真源，`stageType` 单调推进 |
| `maho.pgp.grounded_3c_spec/v1` | 硬 3C 真源，必须锚定 `sculptedSceneContentHash` |
| `maho.pgp.asset_source_package/v1` | Op.0 输入包 |
| `maho.pgp.asset_library/v1` | Op.0 输出资产库 |
| `maho.pgp.gameplay_calibration/v1` | Op.3A 输出（3C + 玩法逻辑计划） |
| `maho.pgp.pipeline_run_report/v1` | 顶层运行报告 |

所有 IR 均为纯 JSON 值对象：Canonical JSON（键按 Unicode 码点排序）、确定性 SHA-256
`contentHash`、零本机绝对路径、分类字段统一 `Type` 后缀。

关键负例拦截（单测逐条覆盖）：

- `AssetIR.categoryType === 'Materials'` → `ASSET_CATEGORY_MATERIALS_FORBIDDEN`；
- `BlockoutScene` 写入 `grounded3CSpec` → `PREMATURE_3C_SPEC`
  （非规范拼写 `grounded3cSpec` → `NON_CANONICAL_3C_KEY`）；
- `SculptedGeometryScene` 缺少 L0 太阳 / 天空、或实体不再是 geometry-only → 直接拒绝；
- `Grounded3CSpec` 缺少 / 伪造 `sculptedSceneContentHash` → `SCULPTED_HASH_ANCHOR_REQUIRED`；
- `DeclaredMaterialScene` 存在未声明槽位、或 L0 原型超预算 → 拒绝；
- `CompiledLookDevScene` 的 `compileSummary` 与编译产物对不上 → `COMPILE_CACHE_ACCOUNTING_MISMATCH`。

## 通用 V-Cycle 编排

```js
runVCycleHierarchy({
  sceneIR, maxDepth, concurrencyLimit,
  seamDomainType: 'GeometrySeam' | 'MaterialSeam',
  topDownHandler, bottomUpFusionHandler,
  regionExpander, seamPairFilter,
});
```

- **Top-Down**：逐层并发，`concurrencyLimit` 受控；并发结果按 `regionId` 规范顺序合并，
  因此并发执行与串行执行逐字节一致。
- **非刚性分区**：`regionExpander` 可把任意叶子长成任意分支因子的子树（示例世界为 2 / 4 / 5），
  不假设四叉树、不写死 4。
- **Bottom-Up**：同层全部无序邻接对由 `neighborRegionIds` + 空间融合带相交探测共同推导，
  归并为 `(minRegionId, maxRegionId)` 去重排序后并发融合。
- **写权限约束**：融合只能写交界过渡带，`blendWidthMeters > blendBufferMeters` 或
  试图改写第三区域会直接抛 `SEAM_WRITE_OUT_OF_SCOPE`。
- **向上汇总**：融合结果写入两侧 `seamFusions[]`，并向父区域汇总 `seamRollup`。
- 超出 `maxDepth` 的既有区域会被确定性裁剪（`prunedRegionCount`），避免留下未精雕的悬空层。

## 引擎后端抽象

`src/backends/backend_contract.mjs` 冻结后端契约版本 `1` 与五项能力声明，
`BackendRegistry` 平等注册所有后端：

| 后端 | `backendId` | `engineFamilyType` | 投影 |
|---|---|---|---|
| 通用参考后端 | `dryrun-reference` | `DryRunReference` | `maho.pgp.dryrun_bundle/v1` 中立交付清单 |
| Maho Engine 适配器 | `maho-engine` | `MahoEngine` | `world_scene_manifest`（含 `benchmarkCameras[]` 审图机位） + `FMaterialDescriptor[]` + `FMaterialInstanceDescriptor[]` + `grounded3CConfig` + `MASP/1` 会话契约 |

Maho 适配器是纯数据翻译：不启动引擎进程、不读二进制、不依赖 Maho 源码树，
所有内容路径都是仓库相对的虚拟 POSIX 路径。

`FMaterialDescriptor[]` / `FMaterialInstanceDescriptor[]` 是**编译计划记录**（原型、语义面、
缓存 key、计划路径、引用计数），不是资产；真正的引擎文档只在项目导出时由
[`src/backends/maho_material_emitter.mjs`](src/backends/maho_material_emitter.mjs) 写成
`.mmat` / `.mmatinst` 两份带 `Guid` 的 JSON 文件，与 `world_scene_manifest.json` 一起落进项目 `Content/`。
审图机位同理：`benchmarkCameras[]` 由最终世界盒与最终出生点确定性推导（`cam_overview` 3/4 俯视全局、
`cam_entry` 出生点平视），无人工机位时也永远有可复核的画面。

## 确定性算子后端（零 DCC 依赖）

`Op.4` 推导出的计划必须有执行体，否则只是图纸。`src/executors/deterministic/` 就是执行体：
**14 个冻结 DCC 算子全部有纯 CPU 的确定性实现**，不安装任何 DCC 软件即可闭合 LookDev 环路。
它只交换 `DccAssetState` 与 PNG / GLB 字节，不认识任何游戏引擎。

| 能力 | 实现 |
|---|---|
| 顶点流 | 正面归一 / 贴地、硬边法线、MikkTSpace 风格 VEC4 切线、语义遮罩（曲率 / 遮挡 / 顶面 / 离地）、焊接平滑描边法线 |
| 形状 | 9-Slice 分段拉伸、FFD / Taper / Bend / Twist、硬边倒角、按材质槽或连通分量拆合 |
| 拓扑与 LOD | Garland-Heckbert QEM（边界 / UV 缝 / 材质缝约束）、LOD 链、紧致 AABB 碰撞代理 |
| UV | 角度阈值分岛投影、skyline 图集打包、纹素密度规范化与诚实漂移报告 |
| 纹理 | 确定性噪声（FBM / Worley / 划痕 / 条纹 / 流挂）、顶点遮罩 UV 光栅化 + 多轮 island dilation、Sobel 法线、卡通 Ramp + 去光影 + 色盘重映射 |

### 能力分级（`capabilityTierType`）

纯 CPU 实现对每个算子的可信度并不相同，把「产出了字节」当成「达到生产级」正是本表要防的失败模式。
每个算子必须声明档位、上限说明，`NativeAcceptable` 还必须写明什么情况下应改道厂商后端：

- **`NativeSufficient`**（9 个）：CPU 结果就是最终答案，可穷尽、与网格规模无关。
- **`NativeAcceptable`**（5 个）：可用于生产，但有已写明的质量或吞吐上限。例如遮挡通道是
  `aoRadiusMeters` 范围内的一环半球核、**不是射线烘焙**；智能展 UV 是盒子 / 平面投影级，
  有机曲面会明显拉伸；QEM 质量有竞争力但吞吐比优化的 C++ 简化器低约一个数量级。
- **`VendorRequired`**（6 项，`vendorOnlyCapabilityIds`）：**故意不实现**，显式声明缺口而非
  悄悄近似 —— 高精度射线烘焙、有机重拓扑、稳健布尔、雕刻、布料 / 毛发 / 流体仿真、
  原生工程格式解析。

```js
import { describeDeterministicCapabilities, compileDeclaredSlot } from './src/executors/deterministic/index.mjs';

describeDeterministicCapabilities();       // 档位、上限、升级建议、厂商能力缺口
const compiled = await compileDeclaredSlot({
  state,                                   // 由真实 .glb 载入的 DccAssetState
  vertexStreamCompletionPlan,              // Op.4 产出的顶点流计划
  textureCompilationPlan,                  // Op.4 产出的纹理编译计划
  resolution: 512,
});
// compiled.state.textures.{albedo,normal,orm,ramp} 是真实 RGBA 缓冲
// compiled.executedSteps 记录每一步真实执行过的算子与状态哈希
```

**验收原则**：CPU 实现与任一厂商 DCC 的输出不可能逐字节相同，因此唯一裁判是确定性门禁
（0 非有限数、0 退化面、面数预算、UV 利用率、PBR 物理安全窗、Ramp 单调性、法线可无损解码），
而不是「和某个 DCC 一致」。

## 编译请求契约（管线无状态，项目自持缓存）

DCC 算子管线**不认识项目**，只回答编译请求；编译产物由**项目**缓存进自己的 `Content/`：

- `describeCompileRequest(scene, assets)` —— 纯函数，只回答"会产出什么、key 是什么"，不编译、不落盘
- `partitionByCache(described, isPresent)` —— 项目自查已有/缺失
- `compileLookDevRequest(..., missKeys)` —— 只为缺失的 key 生产字节
- 恒等式 `describe(R).key === compile(R).key` 由"共用同一 descriptor"保证，并被测试断言

`compiledTexturePaths` 只含`真的会落盘`的文件；`Height` / `CurvatureMask` / `AoMask` 标为 `InsideBake`，不命名路径。

---
## 插件扩展层（核心中立，格式特化）

核心协议 `src/core/plugin_contract.mjs` 是**冻结的、厂商无关的**：它不认识任何引擎、格式或项目，
并有一条自动化测试强制核心源码里不得出现其插件的厂商字符串。与具体格式相关的一切都挂在核心之上。

| 冻结契约 | 内容 |
|---|---|
| `maho.pgp.plugin_manifest/v1` | `pluginId` / `pluginFamilyType` / `entryModule` / `capabilities`，字段封闭 |
| `PLUGIN_FAMILY_TYPES` | `IngestSourceAdapter` \| `LibraryPublisher` \| `OperatorBackend` \| `EngineBackend`（封闭集） |
| `PLUGIN_HOOK_NAMES` | `resolveIngestSource` / `publishAssets`（封闭钩子集） |
| `PLUGIN_CONTRACT_VERSION` | `1`，版本不符直接拒载 |

三条硬约束：

1. **插件不能重新定义 IR**：`emittedSchemaTypes` 只能落在管线已冻结的 schema 集内，
   `ingestSourceType` / `publishTargetType` 必须 PascalCase 且全局唯一；
2. **核心对插件产出行使验收权**：`PluginRegistry` 用管线**同一个** schema 校验器验证插件产物，
   插件漂移在接缝处失败，而不是污染下游；**声明了能力却没有实现对应钩子会直接拒载**；
3. **装载失败不静默**：`plugins/*/plugin.json` 载入失败即抛错 —— 静默跳过会让管线行为取决于
   「哪个插件恰好能 import」。

**接缝只在 `Op.0` 之前**：插件把外部导出解析成已冻结的 `asset_source_package`，因此 `Op.0`
永远不知道一个包从哪里来，算子契约对各种导出格式天然免疫。

```powershell
node src/cli.mjs plugins --json
node src/cli.mjs decompose --ingest-source=UeBridgeExport --ingest-root=<export-dir> --json
```

一等参考插件：

| 插件 | 声明 | 职责 |
|---|---|---|
| [`plugins/ue_bridge/`](plugins/ue_bridge/README.md)（`ue-bridge`） | ingest `UeBridgeExport` | 纯 Node 读取**已导出**的引擎目录，**不启动也不链接任何引擎编辑器** |
| [`plugins/ue_bundle/`](plugins/ue_bundle/README.md)（`ue-bundle`） | ingest `UeBundleExport` | **内置转换器**：吃引擎导出的多文档 Bundle，转成 Maho 空间的导出树再入库；**不启动任何宿主程序** |
| [`plugins/asset_library/`](plugins/asset_library/README.md)（`asset-library`） | ingest + publish `AssetLibraryCatalog` | 读资产库目录，也**发布**进资产库目录；**无渲染器、无缩略图、无引擎** |

三者的几何事实（面数、顶点流、包围盒）都**从 GLB 容器实测**，无法实测的网格**带结构化诊断丢弃**，v1
schema 承载不了的 per-slot 参数**显式上报为不可表示**而不是塞进私有字段。

资产库插件是**重建**而非搬运：原工具链为了拍缩略图而无头启动引擎、抓帧、审计像素，那 2,700 行
是整条链唯一不可移植的部分，也把「数据模型」绑在了「谁能给它拍照」上。重建后职责被切在它本该
在的接缝上：**条目是什么**归插件，**要花多少三角面**从字节实测，**长什么样**归浏览器按需渲染。
因此 `previewSourceType` 只有两个诚实取值：`BrowserRendered` / `Missing`，都不声称存在一张存图。
旧文档仍可读：`normalizePassport()` 接受旧形状并逐字段记录改名与丢弃。

它同时提供**写**的一半（`publishAssets`）：几何事实、包围盒与 `bottomCenterOffset` 全部从刚写入
的字节实测，贴图按内容寻址去重，索引从磁盘上的护照**重建**而非打补丁，最后用**自己的 reader**
把库读回来逐条验签 —— 写不出能被自己读回的库，就等于没发布。

**新增一个 ingest 源 = 新增一个 `plugins/` 子目录**（一份 manifest + 一个钩子 + 自己的测试），
核心、算子与各阶段零改动。

## 仓库结构

```text
src/core/        canonical / ir_schemas / operator_kernel / vcycle_runner / pipeline_runner
src/operators/   6 大核心算子 + 组合根（注册表 / 门禁 / 双后端 / 示例世界）
src/backends/    后端契约与注册表 + dry-run 参考后端 + Maho Engine 适配器
src/executors/deterministic/  纯 CPU 算子执行体：14 个 DCC 算子 + GLB / PNG / PBR 审计支撑库
src/support/     跨插件共用的中立工具（GLB 几何探测）
plugins/         插件扩展：ue_bridge（引擎导出源）、asset_library（资产库目录源）
skills/          index.json + 6 份 SKILL.md（与 OperatorRegistry 1:1）
test/            内核与 IR / V-Cycle 与算子 / E2E、后端、CLI 与仓库红线 / 算子执行体 / 各插件各一套
docs/            架构契约书 + P0 施工单 + 各插件规格书
engine/          子模块（submodule）：Maho Engine 本体，Studio 的其中一个运行时后端
```

## 引擎子模块

`engine/` 是 **git submodule**，只跟踪 `https://github.com/InputWindy/Maho.git` 的 **`release`** 发布分支（引擎日常迭代在 `master`，达到里程碑后合并到 `release`）。

| 场景 | 命令 |
|---|---|
| 首次克隆（连同引擎） | `git clone --recursive https://github.com/InputWindy/Maho-Studio.git` |
| 已克隆但引擎目录为空 | `git submodule update --init --recursive` |
| 把引擎推进到最新 `release` 里程碑 | `git submodule update --remote engine` |
| 只在 Studio 内开发（不拉引擎） | 不初始化子模块即可，全部 329 个测试与所有 CLI 命令照常工作 |

**为什么是子模块而不是拷贝**：Studio 与 Engine 是**平行开发的两个仓库**，各自有独立的红线、构建与发布节奏。
子模块把"我依赖哪个引擎发布版本"钉成一个 40 位的 gitlink，既可精确复现，又不会把引擎的 C++ 构建产物、
第三方库或历史带进 Studio 的提交历史。Studio 自身仍然**零依赖**：不初始化子模块，它照样能跑。

> **`engine/` 是只读依赖，且只消费引擎的 `release` 分支。改引擎请改引擎自己的那个 checkout 的 `master` 分支，不要在这个仓库里改。**
> 流程是：在引擎仓 `master` 迭代 → 构建 + `MahoSandbox` → 达到里程碑后合并到 `release` 并推送 → 回到本仓 `git submodule update --remote engine`
> → 提交新的 gitlink。`engine/` 一旦变脏或被固定到别的提交，本仓的测试会直接失败 —— 这条约定由
> `test/pgp_e2e_backends_and_cli.test.mjs` 里两条断言强制执行，而不是靠文档自觉。
> 完整规则见 [`AGENTS.md`](AGENTS.md)。

## CLI

```text
operators [--json]                          列出冻结算子目录
skills    [--json]                          校验并列出 Skill 契约（含 SKILL.md 存在性与 1:1 一致性）
backends  [--json]                          列出已注册引擎后端
plugins   [--json]                          列出已装载插件与其声明的 ingest 源类型
validate  --schema=<name> --file=<path>     校验单份 IR
decompose [--file=<path>|--sample] [--json] 拆解资产包为 AssetIR
decompose --ingest-source=<Type> --ingest-root=<dir> [--source-type=<Type>] [--json]
                                            先经插件解析外部导出，再拆解
publish   --target=<Type> --library=<dir> --input=<json> [--overwrite=Reject|Replace] [--dry-run] [--json]
publish   --target=<Type> --library=<dir> --ingest-source=<Type> --ingest-root=<dir> [同左]
                                            直接吃 ingest 产物入库（入库接线，无需手工拼 items）
run       [--backend=<id>] [--max-depth=1..3] [--out-dir=<相对路径>] [--json]
```

退出码：`0` 成功、`1` 校验 / 运行失败、`2` 用法错误。
`--out-dir` 只接受仓库相对的 POSIX 路径，越界（`..`、绝对路径、盘符）会被拒绝。

## 确定性与安全

- 无 `Math.random`、无时钟、无环境相关输入；所有随机性来自 SHA-256 派生的
  `hashUnitInterval(seed, salt)`，同一输入必然复现同一世界。
- `contentHash` 剔除 `contentHash` 字段后规范化哈希，跨平台逐字节一致。
- `assertNoMachinePath` 在门禁层拦截盘符、UNC、用户目录、`AppData` / `Program Files`
  以及运行期用户名 / 主机名路径段。
- 统一错误分类：`PgpError` / `PgpSchemaError` / `PgpInvariantError` /
  `PgpExecutorError` / `PgpBackendError`，均带稳定 `code` 与结构化 `details`。

## 测试与验收

```powershell
# 1. 语法检查
node --check src/cli.mjs
node --test test/pgp_kernel_and_ir.test.mjs
node --test test/pgp_vcycle_and_operators.test.mjs
node --test test/pgp_e2e_backends_and_cli.test.mjs

# 2. 一键全量
npm test
```

三套测试覆盖：Canonical JSON 与哈希、四类 IR 正负例、注册表与执行体正交切换、门禁拦截、
血缘树、非刚性 V-Cycle（2/4/5 分支、受控并发、邻接去重、越界写拒绝）、6 大算子真实行为、
3A / 3B 真并行、双后端投影对比、逐字节复现、Skill 1:1、CLI 全命令与仓库红线
（0 依赖、0 `node_modules`、0 禁用分类后缀、0 字面量本机路径、UTF-8 无 BOM、仅 LF）。

确定性算子后端另有 3 套专项测试（`test/dcc_*.test.mjs`，共 54 例，全部离线自造夹具、0 跳过）：
D1 覆盖算子 IR、后端路由、顶点流、形状变形、QEM 减面、展 UV 与 GLB 往返；D2 覆盖程序化 PBR、
1D/2D Ramp、平滑描边法线与物理审计；D3 覆盖能力分级、计划到算子的绑定完整性、真实执行与逐字节确定性。

插件另有 4 套专项测试（`test/plugin_*.test.mjs`，64 例）：核心协议封闭性、manifest 拒收、源类型与
发布目标的唯一性、冻结注册表、声明能力必须有对应钩子、插件产出的 schema 验收；在一份**真实生成的
导出目录**与一份**真实生成的库目录**（真 GLB + 真 PNG + 旧版护照）上跑通「插件 → asset_source_package
→ Op.0 → AssetIR」全链路与逐字节复现；以及发布器「写 → 读回 → 再拆解」的闭环、贴图内容去重、
幂等重发、覆盖策略、dry run 与原子写不留临时文件。

## 扩展指南

**新增算子**：实现 `OPERATOR_ID` / `OPERATOR_DEFINITION` / `executor` / `registerOperator`，
在 `src/operators/index.mjs` 的 `CORE_OPERATOR_MODULES` 注册，补一份 `SKILL.md` 与
`skills/index.json` 条目即可 —— 内核、门禁、血缘、CLI 与测试会自动纳入。

**新增引擎后端**：实现 `describeCapabilities()`、`translateAssetIR()`、
`compileSceneBundle()` 三个方法与能力声明，交给 `BackendRegistry.register()`；
上层管线、IR 与算子零改动。

## P0 范围与后续

P0 交付的是**真实可运行的确定性参考实现**：数据结构、哈希、并发调度、融合收敛、
缓存去重与后端投影全部是真实现，不是占位壳。

- **P1**：Op.0 真实 UE / glTF 导出包深度拆解；Op.4 的计划经 `src/executors/deterministic/`
  真实执行并落盘 GLB / PNG 产物（执行体已就绪，剩余工作是把产物写入接入 `Op.4` 的管线路径）。
- **P2**：Stage 1–3 执行体切换为多模态 Agent 集群，契约与门禁保持不变。
- **P3**：`MahoEngineBackend` 接通 `MASP/1` 并发总线、离屏棚拍、离线 ShaderCook 与打包。

## License

见 [LICENSE](LICENSE)。