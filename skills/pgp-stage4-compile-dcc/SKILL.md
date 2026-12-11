---
skillId: pgp-stage4-compile-dcc
operatorId: pgp.stage4.compile_dcc_lookdev
operatorScopeType: Compile
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.scene_hierarchy_ir/v1
outputSchemaType: maho.pgp.scene_hierarchy_ir/v1
stageOrdinal: 4
---

# Skill: Stage 4 Compile DCC LookDev（DCC 纹理与顶点流编译）

## Purpose

把 `DeclaredMaterialScene` 编译为 `CompiledLookDevScene`：补齐声明的顶点流、
按约束强度编译真实纹理 / Ramp / ORM，并以内容哈希做跨实体编译缓存去重。

输出直接交给可插拔 `EngineBackend` 编译投影到目标引擎。

## Inputs

- `inputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，输入 `stageType` 必须是 `DeclaredMaterialScene`
- 硬前置：输入 `contentHash` 必须与重算值一致
- 上下文：`context.assets` 必须提供 `AssetIR` 库（读取当前顶点流与初值贴图）
- 参数：暂无必需参数

## Outputs

- `outputSchemaType`：`maho.pgp.scene_hierarchy_ir/v1`，`stageType = CompiledLookDevScene`
- 每个声明对应一个 `compiledLookDevRefs[]`：
  - `vertexStreamCompletionPlan`：`present / required / missing` 三集合 +
    每个缺口流一条 DCC 算子步骤（含 `estimatedVertexWrites`）
  - `textureCompilationPlan`：每种贴图输入一条编译步骤
  - `compiledTexturePaths`：与计划输出路径严格一致
  - `materialInstanceId`：同一编译缓存键共享同一材质实例
- 场景级 `compileSummary`：
  - `totalCompilationRequests`
  - `compileCacheHits`
  - `uniqueCompilationCount`
  - `compiledTextureCount`
  - `vertexStreamCompletionCount`

## Vertex Stream Completion

`missingStreamTypes = requiredStreamTypes − presentStreamTypes`，逐缺口映射 DCC 算子：

| 顶点流 | DCC 算子 |
|---|---|
| `Position` | `dcc.geom.rebuild_position_stream` |
| `Normal` | `dcc.geom.recompute_normals` |
| `Tangent` | `dcc.geom.recompute_tangents` |
| `TexCoord0` | `dcc.uv.rebake_unique_uv0` |
| `TexCoord1` | `dcc.uv.generate_lightmap_uv1` |
| `Color0SemanticMasks` | `dcc.bake.semantic_mask_ao_curvature` |
| `SmoothOutlineNormal` | `dcc.geom.smooth_outline_normals` |

## Texture Compilation by Constraint Strength

| `constraintStrengthType` | 纹理策略 | 源贴图用途 |
|---|---|---|
| `LockDetail` | 传递高频细节 + 去光影 + ORM 重打包 | `FullTransfer` |
| `GuideStructure` | 提取高度 / 曲率 / AO 结构遮罩后重新合成 | `StructureOnly` |
| `IgnoreReference` | 完全程序化合成，可叠加三平面投影 | `Ignored` |

## Compile Cache Key

`compileCacheKey` 是对「语义编译描述符」的 SHA-256，描述符包含：
材质原型、表面语义、UV 布局、约束强度、画风、所需顶点流、所需贴图输入、
当前已有顶点流、缺失顶点流、材质参数、源三角面数与源贴图集合哈希。

**刻意排除**实体 ID、区域 ID 与时间，因此同源同参的多个实体只编译一次：
`compileCacheHits = totalCompilationRequests − uniqueCompilationCount`。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.output.content-hash-integrity`
- `gate.scene.stage-transition`
- `gate.lineage.hashes`

## Failure Modes

- `COMPILED_REF_MISSING`：存在没有编译产物的声明。
- `STREAM_GAP_MISMATCH`：缺口集合与 DCC 步骤不一致。
- `COMPILE_CACHE_ACCOUNTING_MISMATCH`：缓存命中 / 唯一编译数 / 总请求数不自洽。
- `COMPILED_TEXTURE_PATH_MISMATCH`：贴图路径与编译计划不一致。
- `DECLARED_SCENE_MUTATED`：声明场景在编译前被篡改。

## Evolution Notes

P1 将把执行体切换为真实 DCC 管线（`DccBridge`），接入顶点流烘焙与程序化纹理 /
Ramp 合成器；算子契约、缓存键语义与门禁保持不变。