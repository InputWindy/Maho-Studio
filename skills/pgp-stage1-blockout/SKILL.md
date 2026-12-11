---
skillId: pgp-stage1-blockout
operatorId: pgp.stage1.blockout_synthesize
operatorScopeType: Stage
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.blockout_guideline/v1
outputSchemaType: maho.pgp.scene_hierarchy_ir/v1
stageOrdinal: 1
---

# Skill: Stage 1 Blockout Synthesize（白模分区定调）

## Purpose

把「会客厅风格 / 设计主干 + 白模搭建指导」合成为 `BlockoutScene`：
非刚性 Biome 分区、显式邻接关系、融合带宽度，以及**只作为软约束**的 `rough3cFlowIntent`。

本阶段刻意**不锁死** 3C 数值。精确 3C 由 Stage 3A 在精雕几何冻结之后重新校准，
这是 PGP 与人类传统「白模期锁 3C」范式的关键分歧点。

## Inputs

- `inputSchemaType`：`maho.pgp.blockout_guideline/v1`
- 必填：`guidelineId`、`styleType`、`designSpineNotes[]`、`worldBoundsMeters`、
  `biomePlans[]`、`microAreaFanoutRange`、`maxDepth`
- 每个 Biome 计划必填：`regionId`、`regionName`、`biomeType`、`centerXZ`、
  `radiusMeters`、`blendBufferMeters`、`neighborRegionIds[]`、`subZoneCount`、`rough3cFlowIntent`

## Outputs

- `outputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，`stageType = BlockoutScene`
- 层级：`world_root`（depth 0）→ Biome（depth 1）→ SubZone（depth 2）
- 每个区域携带：
  - `spatialFootprint`（Circle2D / Polygon2D / Box2D + `blendBufferMeters`）
  - `neighborRegionIds`（严格对称、同层、禁止父子互指）
  - `topDownStatusType = Pending`、`bottomUpFusionStatusType = Pending`
  - `rough3cFlowIntent`（入口 / 出口方位、动线意图、地标可见性目标）
- 白模体块只写在 `environmentPayload.blockoutMassing`，
  `geometryEntities` 必须为空（白模阶段还不允许摆放资产实例）

## Procedure

1. 校验指导书；Biome `regionId` 唯一，邻接必须指向已声明的 Biome。
2. 邻接关系对称化：`A → B` 自动补全 `B → A`。
3. 生成 `world_root`：半径取世界包围盒一半，融合带按短边 2% 且不小于 8 米。
4. 逐 Biome 生成 depth 1 区域，按 `neighborRegionIds` 写入对称邻接。
5. 按 `subZoneCount`（任意分支因子，示例世界为 2 / 4 / 5）在 Biome 圆内切扇区，
   生成 depth 2 SubZone，环状邻接（首尾相连）。
6. 全部区域写入 `rough3cFlowIntent`；根区域汇总各 Biome 的入口 / 出口 / 地标。
7. 计算场景 `contentHash` 并输出。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.output.content-hash-integrity`
- `gate.scene.stage-transition`
- `gate.lineage.hashes`

## Failure Modes

- `PREMATURE_3C_SPEC`：白模阶段写入 `grounded3CSpec`，提前锁死 3C。
- `ROUGH_3C_INTENT_REQUIRED`：区域缺少软约束动线意图。
- `NEIGHBOUR_ASYMMETRIC` / `NEIGHBOUR_DEPTH_MISMATCH`：邻接不对称或跨层。
- `BLEND_WIDTH_EXCEEDS_BUFFER`：融合带超出预算。
- `BLOCKOUT_ENTITY_FORBIDDEN`：白模阶段提前摆放资产实例。

## Evolution Notes

P2 将把执行体切换为 Agent 集群（`AgentSwarm`）：由多模态 Agent 依据设计主干讨论分区，
执行体替换不影响 `BlockoutScene` 契约、邻接不变量与下游 V-Cycle。