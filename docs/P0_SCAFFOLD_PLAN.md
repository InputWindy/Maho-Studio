# Maho Studio — P0 独立脚手架施工单

> **所属架构契约**：[`docs/PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md`](PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md)（权威基准，动笔前必读）。
> **工作目录**：本独立仓库根目录（`MahoStudio/`）。**绝对禁止修改仓库外的任何文件**（特别是不得改动平行的 `Maho` 引擎仓库）。
> **阶段目标**：一次性高标准搭起 `MahoStudio` 的 P0 可编程游戏管线（PGP）完整脚手架——通用算子内核、冻结 IR Schema 与校验器、通用 V-Cycle 双向层级编排器、6 大核心算子与默认确定性后端、引擎无关后端抽象层（含 `DryRunReferenceBackend` 与 `MahoEngineBackend` 适配器）、6 份嵌套 `SKILL.md`、零依赖 CLI 与 3 套全量自动化单测。

---

## 0. 必须死守的硬性红线

1. **严格仓库边界**：只允许在本 `MahoStudio` 仓库内新建/编辑文件（保留 `.git`、`.gitignore`、`LICENSE` 不乱动，`README.md` 可更新为正式总览）。严禁修改仓库外任何目录。
2. **引擎无关（Engine-Agnostic）**：
   - `src/core/` 与 `src/operators/` 中**严禁硬编码或导入任何特定引擎二进制路径或 Maho Engine 源码路径**；
   - Maho Engine 相关协议投影严格隔离在 `src/backends/maho_engine_backend.mjs` 内，并通过 `BackendRegistry` 统一注册与调用。
3. **零第三方依赖**：
   - 纯 Node.js 24 原生 ESM（`package.json` 设 `"type": "module"`，0 `dependencies`、0 `devDependencies`、严禁 `npm install` 或 `node_modules`）；
   - 仅使用 `node:*` 内置模块。
4. **命名红线**：全仓库所有文件（源码、JSON、Markdown、测试、注释）**0 出现禁用分类后缀（以 `K` 开头，大小写不敏感）**，所有分类枚举与字段一律用 **`Type`** 后缀。
5. **编码、路径与提交红线**：
   - 全部文件 UTF-8 无 BOM、LF 换行；
   - **零本机绝对路径**（禁止盘符如 `C:\`、用户名、主机名、UNC 路径）；
   - 严禁执行 `git commit`、`git restore`、`git checkout`、`git reset` 等任何 git 写命令。
6. **固化原则（不做假壳子）**：
   - 接口一次定对，数据结构校验、确定性内容哈希、V-Cycle 并发调度与自动邻接融合、3A/3B `Promise.all` 并行分叉合流、Stage 4 顶点流缺口推导 + 三档约束 + 内容哈希去重编译缓存、6 Skill 1:1 一致性验证、引擎后端投影全部真实落地并通过严格正负例测试。

---

## 1. 精确交付清单

```text
MahoStudio/
├── package.json                                  # name: "maho-studio", type: "module", 零依赖, scripts: test/check/start
├── README.md                                     # 平行项目定位、PGP 架构简介、CLI 用法、验收命令
├── src/
│   ├── cli.mjs                                   # 独立零依赖 CLI（operators / skills / backends / validate / decompose / run）
│   ├── core/
│   │   ├── canonical.mjs                         # Canonical JSON、SHA-256、contentHash、路径安全守卫
│   │   ├── ir_schemas.mjs                        # 全部冻结枚举与严格校验器（AssetIR / BlockoutGuideline / SceneHierarchyIR / Grounded3CSpec）
│   │   ├── operator_kernel.mjs                   # OperatorRegistry / ExecutorRegistry / InvariantGateRunner / OperatorKernel / LineageTree
│   │   ├── vcycle_runner.mjs                     # 通用 V-Cycle 双向层级编排器（非刚性有机分区 Top-Down 并发 + Bottom-Up 邻接融合）
│   │   └── pipeline_runner.mjs                   # 顶层 PGP 编排器（Op.0 -> Stage 1 -> Stage 2 -> [Stage 3A ∥ Stage 3B -> Stage 4] -> Backend Compile）
│   ├── operators/
│   │   ├── index.mjs                             # 一次性注册全部 6 大核心算子 + 门禁 + 默认确定性后端
│   │   ├── op_asset_decompose.mjs                # Op.0: pgp.ingest.decompose_asset
│   │   ├── op_stage1_blockout.mjs                # Op.1: pgp.stage1.blockout_synthesize
│   │   ├── op_stage2_sculpt_geometry.mjs         # Op.2: pgp.stage2.sculpt_geometry_vcycle
│   │   ├── op_stage3a_calibrate_3c.mjs           # Op.3A: pgp.gameplay.calibrate_3c
│   │   ├── op_stage3b_declare_materials.mjs      # Op.3B: pgp.stage3.declare_material_vcycle
│   │   └── op_stage4_compile_dcc.mjs             # Op.4: pgp.stage4.compile_dcc_lookdev
│   └── backends/
│       ├── backend_contract.mjs                  # 引擎无关后端契约校验与 BackendRegistry
│       ├── dryrun_backend.mjs                    # 通用参考后端（id: "dryrun-reference", engineFamilyType: "DryRunReference"）
│       └── maho_engine_backend.mjs               # Maho Engine 后端适配器（id: "maho-engine", engineFamilyType: "MahoEngine"）
├── skills/
│   ├── index.json                                # schemaType: "maho.pgp.skills_index/v1", skillCount: 6
│   ├── pgp-asset-decompose/SKILL.md
│   ├── pgp-stage1-blockout/SKILL.md
│   ├── pgp-stage2-sculpt-geometry/SKILL.md
│   ├── pgp-stage3a-calibrate-3c/SKILL.md
│   ├── pgp-stage3b-declare-materials/SKILL.md
│   └── pgp-stage4-compile-dcc/SKILL.md
└── test/
    ├── pgp_kernel_and_ir.test.mjs                # 规范哈希、全部 IR 校验与负例拦截、OperatorRegistry、Executor 正交切换、门禁拦截
    ├── pgp_vcycle_and_operators.test.mjs         # VCycleRunner（非刚性有机分区、任意分支因子、并发 Top-Down、邻接去重 Bottom-Up、3A/3B 并行、Stage 4 去重与三档约束）
    └── pgp_e2e_backends_and_cli.test.mjs         # 全链路 E2E、DryRun & MahoEngine 双后端编译投影对比、确定性复现、6 Skill 1:1 一致性、CLI --json 冒烟
```

---

## 2. 关键模块精确要求

### 2.1 `src/core/canonical.mjs`
- 导出：`canonicalStringify(value)`、`canonicalJsonFile(value)`、`sha256Hex(input)`、`contentHash(value, omitKeys?)`、`assertNoMachinePath(value, label?)`、`containsMachinePath(text)`、`toSafeRelativePosixPath(pathText)`、`roundMetric(num, decimals?)`、`uniqueSorted(items)`。
- 拒绝 `NaN`/`Infinity`，对象键按 Unicode code-point 升序，确保跨平台逐字节一致。

### 2.2 `src/core/ir_schemas.mjs`
- 冻结全部枚举与 Schema 常量：
  - `ASSET_IR_SCHEMA = 'maho.pgp.asset_ir/v1'`
  - `BLOCKOUT_GUIDELINE_SCHEMA = 'maho.pgp.blockout_guideline/v1'`
  - `SCENE_HIERARCHY_IR_SCHEMA = 'maho.pgp.scene_hierarchy_ir/v1'`
  - `GROUNDED_3C_SPEC_SCHEMA = 'maho.pgp.grounded_3c_spec/v1'`
  - `PIPELINE_RUN_REPORT_SCHEMA = 'maho.pgp.pipeline_run_report/v1'`
  - `ASSET_CATEGORY_TYPES = ['Architecture', 'Props', 'Foliage', 'Lighting', 'Decals', 'Prefabs']`（**不含 `Materials`**）
  - `ASSET_SOURCE_TYPES = ['UeImported', 'ExternalDccImported', 'ProceduralGenerated', 'DccRemixed']`
  - `VERTEX_STREAM_TYPES = ['Position', 'Normal', 'Tangent', 'TexCoord0', 'TexCoord1', 'Color0SemanticMasks', 'SmoothOutlineNormal']`
  - `SEMANTIC_SURFACE_TYPES = ['Concrete', 'PaintedMetal', 'BareMetal', 'Wood', 'Stone', 'Glass', 'Fabric', 'Foliage', 'Terrain', 'Water', 'Emissive', 'Plastic', 'Decal']`
  - `UV_LAYOUT_TYPES = ['Tileable', 'UniqueBaked', 'TrimSheet', 'Triplanar']`
  - `TEXTURE_INPUT_TYPES = ['Albedo', 'Normal', 'Orm', 'Emissive', 'StylizedRamp', 'Height', 'CurvatureMask', 'AoMask']`
  - `CONSTRAINT_STRENGTH_TYPES = ['LockDetail', 'GuideStructure', 'IgnoreReference']`
  - `SCENE_STAGE_TYPES = ['BlockoutGuideline', 'BlockoutScene', 'SculptedGeometryScene', 'Calibrated3CScene', 'DeclaredMaterialScene', 'CompiledLookDevScene']`
  - `REGION_ROLE_TYPES = ['World', 'Biome', 'SubZone', 'MicroArea']`
  - `FOOTPRINT_SHAPE_TYPES = ['Polygon2D', 'Circle2D', 'Box2D']`
  - `FUSION_DOMAIN_TYPES = ['GeometrySeam', 'MaterialSeam']`
- 导出 `validateAssetIR`、`validateBlockoutGuideline`、`validateSceneHierarchyIR`、`validateGrounded3CSpec` 及对应 `assertValid*`（抛 `PgpSchemaError`）。
- 重点硬规则：
  - `AssetIR` 拒绝 `categoryType === 'Materials'`；若含 `initialBindings.textures` 必校验 `constraintStrengthType`；
  - `SceneHierarchyIR` 校验节点无环、父子一致、邻接合法、`blendBufferMeters > 0`；
    - `BlockoutScene` 必须含 `rough3cFlowIntent` 且禁止提前写入 `grounded3cSpec`；
    - `SculptedGeometryScene` 必须含 L0 太阳与天空且全部实体为 geometry-only（无烘焙纹理硬编码）；
    - `DeclaredMaterialScene` 必须所有实体槽位声明完成材质原型/顶点流/贴图需求且 L0 原型数 ≤ `maxMasterMaterialArchetypes`（默认 16）；
    - `CompiledLookDevScene` 必须所有材质声明均有对应编译产物覆盖；
  - `Grounded3CSpec` 必须绑定非空 `sculptedSceneContentHash` 且所有物理参数有限正数且自洽。

### 2.3 `src/core/operator_kernel.mjs`
- 自定义错误：`PgpError`、`PgpSchemaError`、`PgpInvariantError`、`PgpExecutorError`、`PgpBackendError`；
- `OperatorRegistry`、`ExecutorRegistry`、`InvariantGateRunner`、`OperatorKernel`；
- `OperatorKernel.invoke(operatorId, inputIR, options)` 全程校验输入 Schema、路由执行器（支持显式 `backendPreference` 切换后端）、校验输出 Schema、跑完所有不变量门禁、产出标准 `lineageRecord`。

### 2.4 `src/core/vcycle_runner.mjs`
- 通用 V-Cycle 双向层级调度器 `runVCycleHierarchy`：
  - **非刚性有机分区**：支持任意分支因子（如 3 个 Biome，下面分别裂成 2/4/5 个 SubZone），不硬编码四叉树；
  - **Top-Down（`depth = 0 .. maxDepth`）**：受控并发执行（`concurrencyLimit`），按 `regionId` 规范排序归并，确保并发且逐字节确定性；
  - **Bottom-Up（`depth = maxDepth .. 1`）**：自动提取同层全部无序邻接区域对（基于 `neighborRegionIds` + 空间缓冲带相交探测，去重排序），并发执行融合算子，只写交界过渡带 `seamFusions[]` 并向上汇总至父节点。

### 2.5 `src/operators/`（6 大核心算子 + 默认确定性后端）
1. `op_asset_decompose.mjs`（`pgp.ingest.decompose_asset`）：拆解 UE/外部成品资产为标准 `AssetIR`，将原贴图沉入 `initialBindings` 并推导 `constraintStrengthType`（`UniqueBaked` → `LockDetail`，`Tileable` → `GuideStructure`，无贴图 → `IgnoreReference`，允许显式覆写）。
2. `op_stage1_blockout.mjs`（`pgp.stage1.blockout_synthesize`）：白模搭建指导 → `BlockoutScene`（非刚性 Biome 分区、邻接关系、融合带宽度、软约束 `rough3cFlowIntent`）。
3. `op_stage2_sculpt_geometry.mjs`（`pgp.stage2.sculpt_geometry_vcycle`）：V-Cycle 多层级精雕——L0 太阳/天空/气候 → L1 Biome 景观 → L2 地貌水系植被 → L3 micro-area 摆放 `AssetIR` 纯几何实体 → Bottom-Up 逐层几何边界融合（`GeometrySeam`）。
4. `op_stage3a_calibrate_3c.mjs`（`pgp.gameplay.calibrate_3c`）：在冻结 `SculptedGeometryScene` 上按实测地貌坡度与掩体分布重新校准锁定 `Grounded3CSpec`，绑定 `sculptedSceneContentHash`。
5. `op_stage3b_declare_materials.mjs`（`pgp.stage3.declare_material_vcycle`）：艺术家同粒度 V-Cycle——Top-Down 为精雕几何声明材质算法原型、所需顶点流（含按风格追加 `Color0SemanticMasks`/`SmoothOutlineNormal`）、所需贴图输入与约束强度；Bottom-Up 执行 `MaterialSeam` 跨区视觉过渡融合并向上归并收敛 L0 `.mmat` 原型至预算上限内。
6. `op_stage4_compile_dcc.mjs`（`pgp.stage4.compile_dcc_lookdev`）：对比 `AssetIR.vertexStreams.presentStreamTypes` 与声明的 `requiredVertexStreamTypes` 生成顶点流补齐计划；结合 `initialBindings` 与 `constraintStrengthType` 生成纹理编译计划（对齐常见 DCC 算子 ID）；按内容哈希 `compileCacheKey` 做确定性跨实体编译缓存去重并统计 `compileCacheHits` / `uniqueCompilationCount`。

### 2.6 `src/backends/`（引擎无关抽象与平等后端实现）
- `backend_contract.mjs`：冻结 `ENGINE_BACKEND_CONTRACT_VERSION = 1`、`ENGINE_FAMILY_TYPES = ['DryRunReference', 'MahoEngine', 'UnrealEngine', 'CustomEngine']`、`BackendRegistry` 与契约校验；
- `dryrun_backend.mjs`：通用参考后端（`dryrun-reference`），将中立 `CompiledLookDevScene` + `Grounded3CSpec` 投影为引擎无关的 `maho.pgp.dryrun_bundle/v1` 交付清单；
- `maho_engine_backend.mjs`：Maho Engine 适配器后端（`maho-engine`），作为 `BackendRegistry` 的平等实现之一，将中立 `AssetIR` 投影为 Maho 兼容的材质/资产槽位描述，将 `CompiledLookDevScene` + `Grounded3CSpec` 投影为 Maho Engine 可消费的 `world_scene_manifest` 草案 + `masterMaterials[]` + `materialInstances[]` + `grounded3CConfig`（纯数据翻译，零硬编码本机路径、零依赖 Maho Engine 源码目录）。

### 2.7 `src/core/pipeline_runner.mjs` & `src/cli.mjs` & `skills/`
- `pipeline_runner.mjs`：完整编排 `Op.0 -> Stage 1 -> Stage 2 -> Promise.all([Stage 3A, Stage 3B -> Stage 4]) -> EngineBackend.compileSceneBundle`，支持可选落盘报告与产物目录（仅相对 POSIX 路径）；
- `skills/index.json` + 6 份 `SKILL.md`：与 `OperatorRegistry` 6 大核心算子 1:1 严格一致；
- `cli.mjs`：支持 `operators`、`skills`、`backends`、`validate`、`decompose`、`run`（支持 `--backend=dryrun-reference|maho-engine`、`--max-depth=1..3`、`--out-dir=<dir>`、`--json`），退出码 `0/1/2`。

---

## 3. 本机验收命令（DoD，在 `MahoStudio` 根目录执行）

```powershell
# 1. 全量 ESM 语法检查（0 error）
Get-ChildItem src, test -Recurse -Filter *.mjs | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }

# 2. 全量单元测试（3 套全部 0 failures）
node --test test\pgp_kernel_and_ir.test.mjs
node --test test\pgp_vcycle_and_operators.test.mjs
node --test test\pgp_e2e_backends_and_cli.test.mjs

# 3. CLI 全命令冒烟
node src\cli.mjs operators --json
node src\cli.mjs skills --json
node src\cli.mjs backends --json
node src\cli.mjs run --backend=dryrun-reference --json
node src\cli.mjs run --backend=maho-engine --json

# 4. 硬红线静态扫描（以下全部必须 0 命中）
# 4a. 零 node_modules
Get-ChildItem -Recurse -Directory -Filter node_modules
# 4b. 零禁用分类后缀命名（以 K 开头，大小写不敏感，排除 .git）
Select-String -Path (Get-ChildItem src, skills, test, docs, package.json, README.md -Recurse -File).FullName -Pattern '\b[A-Za-z0-9_]*K[i]nd\b' -CaseSensitive:$false
# 4c. 零本机绝对路径
Select-String -Path (Get-ChildItem src, skills, test, docs, package.json, README.md -Recurse -File).FullName -Pattern '[A-Za-z]:\\(Users|Program Files)|[/]Users[/]'
# 4d. 零 UTF-8 BOM
```
