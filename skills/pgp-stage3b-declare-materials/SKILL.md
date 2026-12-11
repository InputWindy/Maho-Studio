---
skillId: pgp-stage3b-declare-materials
operatorId: pgp.stage3.declare_material_vcycle
operatorScopeType: Stage
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.scene_hierarchy_ir/v1
outputSchemaType: maho.pgp.scene_hierarchy_ir/v1
stageOrdinal: 3
---

# Skill: Stage 3B Declare Materials V-Cycle（材质语义声明）

## Purpose

在已冻结的精雕几何上执行艺术家侧 V-Cycle：**只写材质声明，绝不改几何**。
产出 `DeclaredMaterialScene`：每个实体槽位都声明材质算法原型、所需顶点流、
所需贴图输入与继承自资产入库的约束强度。

本 Skill 与 Stage 3A 并行执行，随后把结果交给 Stage 4 做 DCC 编译。

## Inputs

- `inputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，输入 `stageType` 必须是 `SculptedGeometryScene`
- 硬前置：输入 `contentHash` 必须与重算值一致
- 上下文：`context.assets` 必须提供 `AssetIR` 库（读取槽位语义、UV 布局、约束强度、初值）
- 参数：
  - `maxMasterMaterialArchetypes`：L0 原型预算，默认 16
  - `concurrencyLimit`：默认 4

## Outputs

- `outputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，`stageType = DeclaredMaterialScene`
- 每个区域 `materialDeclarations[]`，逐实体槽位：
  - `materialArchetypeId`：自然表面按 Biome 归并，人造表面按画风归并
  - `requiredVertexStreamTypes`：资产槽位需求 ∪ 实体顶点流计划 ∪ 风格追加
    （非写实风格追加 `Color0SemanticMasks`，风格化 / 绘画风追加 `SmoothOutlineNormal`）
  - `requiredTextureInputTypes`：按 `constraintStrengthType` 推导
  - `constraintStrengthType`：继承自 `AssetIR` 槽位声明
  - `materialParameters`：标量 / 向量初值
- 每个实体写入 `declaredMaterialArchetypeId`
- 每个 Biome 写入 `environmentPayload.biomeMaterialPalette`

## V-Cycle Contract

### Top-Down
1. L0 写入 `materialStyleProfile`（ramp 分级、描边开关、语义掩码策略）。
2. 逐层逐实体声明槽位；区域声明按 `declarationId` 排序。
3. 并发上限受控，结果按 `regionId` 规范顺序合并。

### Bottom-Up（MaterialSeam）
1. 同层邻接对自动推导并去重。
2. 融合只写交界过渡带：调色板混合因子、ramp 分级偏移、粗糙度 / 金属度过渡、
   描边宽度混合与色温偏移。
3. 融合记录写入两侧区域 `seamFusions[]`，并向父节点汇总。

### L0 原型归并收敛
1. 统计全部声明的不同 `materialArchetypeId`。
2. 超预算时先按 `semanticSurfaceType` 归并到每个语义的唯一原型。
3. 仍超预算则统一归并到 `mmat_unified_surface`。
4. 同步重写声明、实体绑定、Biome 调色板与 `MaterialSeam.sharedArchetypeIds`。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.output.content-hash-integrity`
- `gate.scene.stage-transition`
- `gate.lineage.hashes`

## Failure Modes

- `MATERIAL_DECLARATION_MISSING`：存在未声明的几何槽位。
- `MATERIAL_BINDING_MISSING` / `MATERIAL_BINDING_MISMATCH`：实体未绑定或绑定了未声明的原型。
- `ARCHETYPE_BUDGET_EXCEEDED`：L0 原型数超过预算。
- `PREMATURE_COMPILED_REF`：声明阶段提前写入编译产物。
- `ASSET_NOT_IN_LIBRARY`：实体引用了库外资产。

## Evolution Notes

P2 将由艺术家 Agent 集群驱动声明；原型预算收敛算法、
声明完备性与约束强度继承规则保持不变。