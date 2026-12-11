---
skillId: pgp-stage3a-calibrate-3c
operatorId: pgp.gameplay.calibrate_3c
operatorScopeType: Gameplay
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.scene_hierarchy_ir/v1
outputSchemaType: maho.pgp.gameplay_calibration/v1
stageOrdinal: 3
---

# Skill: Stage 3A Calibrate 3C（精雕落地后 3C 校准）

## Purpose

在 `SculptedGeometryScene` 冻结之后，基于真实精雕地形坡度、实际掩体 / 跳台高度与
视野遮挡重新微调并**冻结**真正指导玩法逻辑开发的 `Grounded3CSpec`。

本 Skill 与 Stage 3B（材质声明）→ Stage 4（DCC 编译）在顶层编排中通过
`Promise.all` 并行分叉：两条分支都只读取已冻结的精雕场景，互不阻塞。

## Inputs

- `inputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，输入 `stageType` 必须是 `SculptedGeometryScene`
- 硬前置：输入必须携带非空 `contentHash`，且重算哈希必须与存储值一致
- 可选上下文：`context.assets`（用于从真实资产包围盒推导掩体高度）
- 参数：暂无必需参数

## Outputs

- `outputSchemaType`：`maho.pgp.gameplay_calibration/v1`
- `grounded3CSpec`：
  - `sourceStageType` 恒为 `SculptedGeometryScene`
  - `sculptedSceneContentHash` 恒等于输入精雕场景的 `contentHash`
  - `evidence.calibratedFromHash` 与主锚点一致
  - `locomotion` / `camera` / `collision` 三组物理参数全部有限正数且互相自洽
- `gameplayLogicPlan`：`checkpoints` / `traversalRoutes` / `coverAnchors` / `hazards`
- `calibrationMetrics`：与 `grounded3CSpec.evidence` 逐字段镜像

## Procedure

1. 校验输入阶段；拒绝在精雕场景冻结之前调用（`PREMATURE_3C_CALIBRATION`）。
2. 重算精雕场景规范化哈希，与存储 `contentHash` 比对，拒绝被篡改的场景。
3. 采样地貌：坡度偏置、山脊振幅、可通行宽度、地标视线数、真实掩体高度。
4. 由实测证据推导 3C：
   - 坡度上限 = 实测坡度 + 安全余量（钳制 30°–60°）
   - 跳跃顶点 = 掩体高度 + 余量，且必须高于台阶高度
   - 行走 / 奔跑 / 冲刺速度按可通行宽度推导并保持单调递增
   - 相机跟随距离、跟随高度、俯仰区间与胶囊体尺寸自洽
5. 生成玩法逻辑计划：Biome 检查点、邻接通行动线、掩体锚点、水域危险区。
6. 输出 `GameplayCalibration`，把精雕哈希永久锚定进 `Grounded3CSpec`。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.scene.stage-transition`
- `gate.lineage.hashes`

## Failure Modes

- `SCULPTED_HASH_ANCHOR_REQUIRED`：`Grounded3CSpec` 未锚定精雕场景哈希。
- `EVIDENCE_ANCHOR_MISMATCH`：校准证据与被锚定场景不是同一份。
- `SCULPTED_SCENE_MUTATED`：精雕场景在冻结后被修改。
- `LOCOMOTION_INCONSISTENT` / `CAMERA_INCONSISTENT` / `COLLISION_INCONSISTENT`：3C 参数互不自洽。
- `PREMATURE_3C_CALIBRATION`：在冻结前抢跑校准。

## Evolution Notes

P2 将由 3C 校准与玩法逻辑 Agent 集群驱动执行体；本 Skill 的锚点不变量、
证据镜像不变量与输出契约保持不变。