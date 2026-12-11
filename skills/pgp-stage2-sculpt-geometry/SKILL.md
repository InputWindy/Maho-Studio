---
skillId: pgp-stage2-sculpt-geometry
operatorId: pgp.stage2.sculpt_geometry_vcycle
operatorScopeType: Stage
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.scene_hierarchy_ir/v1
outputSchemaType: maho.pgp.scene_hierarchy_ir/v1
stageOrdinal: 2
---

# Skill: Stage 2 Sculpt Geometry V-Cycle（层级精雕几何）

## Purpose

在验收通过的 `BlockoutScene` 上执行通用 V-Cycle 双向层级精雕，
产出冻结只读的 `SculptedGeometryScene`：**纯几何 + 顶点流，零烘焙材质 / 纹理**。

## Inputs

- `inputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，输入 `stageType` 必须是 `BlockoutScene`
- 上下文：`context.assets` 必须是 Op.0 产出的 `AssetIR` 库（几何供给）
- 参数：
  - `maxDepth`：1..3（默认 3）
  - `concurrencyLimit`：正整数（默认 4）
  - `microAreaFanoutRange`：[min, max]，1 ≤ min ≤ max ≤ 8

## Outputs

- `outputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，`stageType = SculptedGeometryScene`
- L0 `world_root.environmentPayload` 必含 `sun` 与 `sky`（以及 `climate`）
- L1 / L2 写入 `terrainMacro` / `water` / `vegetation`
- 最深层写入 `geometryEntities`：全部 `geometryOnly = true`、
  `declaredMaterialArchetypeId = null`、`textureInputTypes = []`
- `contentHash` 冻结；本阶段之后不允许再修改几何

## V-Cycle Contract

### Top-Down（depth 0 → maxDepth，受控并发）

1. 每一层区域按 `regionId` 规范排序后并发执行，并发上限 `concurrencyLimit`。
2. 并发结果按 `regionId` 顺序合并，保证与串行执行逐字节一致。
3. 叶子区域可由 `regionExpander` 有机生长出**任意分支因子**的子区域：
   示例世界为 2 / 4 / 5，不假设四叉树，也不写死 4。

### Bottom-Up（depth maxDepth → 1，邻接自动配对）

1. 同层全部无序邻接对由 `neighborRegionIds` 与空间融合带相交探测共同推导。
2. 邻接对归并为 `(minRegionId, maxRegionId)` 并去重排序。
3. 融合算子只获得交界融合带写权限：`blendWidthMeters ≤ blendBufferMeters`，
   严禁越界改写两侧核心区（越界直接抛 `SEAM_WRITE_OUT_OF_SCOPE`）。
4. 融合记录以 `GeometrySeam` 写入两侧区域 `seamFusions[]`，并向父节点汇总
   `environmentPayload.seamRollup`。

## Procedure

1. 校验输入阶段与几何冻结前置条件。
2. 校验 `context.assets` 非空并建立 `assetId → AssetIR` 索引。
3. 运行 `runVCycleHierarchy`，域为 `GeometrySeam`。
4. L0 生成太阳 / 天空 / 气候；L1–L2 生成地貌水系植被；最深层摆放纯几何实例。
5. 逐层自底向上融合几何接缝。
6. 阶段切换为 `SculptedGeometryScene`，清除 `compileSummary` 与任何 `grounded3CSpec`，
   写入新的 `contentHash`。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.output.content-hash-integrity`
- `gate.scene.stage-transition`
- `gate.lineage.hashes`

## Failure Modes

- `L0_ENVIRONMENT_REQUIRED`：根区域缺少 sun / sky。
- `GEOMETRY_ONLY_VIOLATED`：实体被写入材质或纹理输入。
- `PREMATURE_MATERIAL_DECLARATION`：精雕阶段提前声明材质。
- `ASSET_LIBRARY_REQUIRED`：缺少纯几何资产供给。
- `SEAM_WRITE_OUT_OF_SCOPE`：融合越界改写核心区。

## Evolution Notes

P2 将把每一层执行体替换为 Agent 集群；调度契约、邻接推导、
融合带写权限与确定性排序保持不变。