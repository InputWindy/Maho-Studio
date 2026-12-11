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
| Maho Engine 适配器 | `maho-engine` | `MahoEngine` | `world_scene_manifest` + `FMaterialAsset[]` + `FMaterialInstanceAsset[]` + `grounded3CConfig` + `MASP/1` 会话契约 |

Maho 适配器是纯数据翻译：不启动引擎进程、不读二进制、不依赖 Maho 源码树，
所有内容路径都是仓库相对的虚拟 POSIX 路径。

## 仓库结构

```text
src/core/        canonical / ir_schemas / operator_kernel / vcycle_runner / pipeline_runner
src/operators/   6 大核心算子 + 组合根（注册表 / 门禁 / 双后端 / 示例世界）
src/backends/    后端契约与注册表 + dry-run 参考后端 + Maho Engine 适配器
skills/          index.json + 6 份 SKILL.md（与 OperatorRegistry 1:1）
test/            内核与 IR / V-Cycle 与算子 / E2E、后端、CLI 与仓库红线
docs/            架构契约书 + P0 施工单
```

## CLI

```text
operators [--json]                          列出冻结算子目录
skills    [--json]                          校验并列出 Skill 契约（含 SKILL.md 存在性与 1:1 一致性）
backends  [--json]                          列出已注册引擎后端
validate  --schema=<name> --file=<path>     校验单份 IR
decompose [--file=<path>|--sample] [--json] 拆解资产包为 AssetIR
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

- **P1**：Op.0 真实 UE / glTF 导出包深度拆解；Op.4 接入真实顶点流烘焙与程序化纹理合成器。
- **P2**：Stage 1–3 执行体切换为多模态 Agent 集群，契约与门禁保持不变。
- **P3**：`MahoEngineBackend` 接通 `MASP/1` 并发总线、离屏棚拍、离线 ShaderCook 与打包。

## License

见 [LICENSE](LICENSE)。