---
skillId: pgp-asset-decompose
operatorId: pgp.ingest.decompose_asset
operatorScopeType: Ingest
executorModeType: DeterministicCode
inputSchemaType: maho.pgp.asset_source_package/v1
outputSchemaType: maho.pgp.asset_library/v1
stageOrdinal: 0
---

# Skill: Asset Decompose（外部资产拆解入库）

## Purpose

把外部成品资产包（UE 导出、外部 DCC 导出、程序化生成或 DCC 重混）拆解为标准 `AssetIR`，
让「资产入库」与「风格化 LookDev 编译」共用同一套数据模型。

产出的 `AssetIR` 直接同构于 DCC 算子管线的输入：精雕几何 + 顶点流 + 材质槽声明 +
初始参数与原贴图强约束初值。

## Inputs

- `inputSchemaType`：`maho.pgp.asset_source_package/v1`
- 必填：`packageId`、`sourceType`、`assetEntries[]`
- 每个资产条目必填：`assetId`、`assetName`、`categoryType`、`meshPath`、`boundsMin`、
  `boundsMax`、`triangleCount`、`presentStreamTypes`、`materialSlotInputs[]`
- 每个材质槽输入必填：`slotIndex`、`slotName`、`semanticSurfaceType`、`uvLayoutType`、`textures`
- 可选：`constraintStrengthOverrideType` 显式覆写约束强度
- 上下文：无（本算子不使用资产库上下文）

## Outputs

- `outputSchemaType`：`maho.pgp.asset_library/v1`
- 资产按 `assetId` 升序排列，逐资产计算确定性 `lineage.contentHash`
- 关键派生：
  - `vertexStreams.requiredStreamTypes` = 基础四通道（Position / Normal / Tangent / TexCoord0）
    ∪ 源资产已有通道 ∪ 风格语义掩码需求
  - `initialBindings.textures` 只保存原贴图引用，绝不写进几何层

## Constraint Strength Derivation

| 条件 | `constraintStrengthType` | 语义 |
|---|---|---|
| `UniqueBaked` 或 `TrimSheet` | `LockDetail` | 原贴图高频细节是刚性先验，只允许调色 / 去光影 / 磨损叠加 |
| `Tileable` 或 `Triplanar` | `GuideStructure` | 只保留边缘 / 结构 / 高度 / AO 遮罩，可彻底替换材质类别 |
| 无任何源贴图 | `IgnoreReference` | 完全程序化重制 |
| 条目显式覆写 | 覆写值 | 人工裁决优先 |

多材质槽资产按最高强度聚合（`LockDetail` > `GuideStructure` > `IgnoreReference`）。

## Procedure

1. 校验整包结构与枚举；`categoryType` 不允许出现 `Materials`。
2. 逐条目推导 `constraintStrengthType`（显式覆写优先）。
3. 由 `boundsMax - boundsMin` 推导 `sizeMeters`（保留 4 位小数）。
4. 合并基础通道、源通道与语义掩码需求，得到 `requiredStreamTypes`。
5. 逐槽位生成 `materialSlots`，`declaredMaterialArchetypeId` 固定为 `null`（声明属于 Stage 3B）。
6. 把首槽贴图沉入 `initialBindings.textures`，写入标量与向量初值。
7. 以剔除 `lineage.contentHash` 的规范化 JSON 计算资产内容哈希。
8. 输出按 `assetId` 排序的资产库。

## Invariant Gates

- `gate.output.canonical-json`
- `gate.output.no-machine-path`
- `gate.output.engine-agnostic`
- `gate.lineage.hashes`

## Failure Modes

- `ASSET_CATEGORY_MATERIALS_FORBIDDEN`：把材质当成资产分类，违反几何 / 材质 / 输入资源三分原则。
- `MISSING_POSITION_STREAM` / `MISSING_NORMAL_STREAM`：顶点流不满足几何最低契约。
- `SIZE_BOUNDS_MISMATCH`：`sizeMeters` 与包围盒不自洽。
- `DUPLICATE_SLOT_INDEX`：同资产槽位索引重复。
- `MACHINE_PATH_DETECTED`：任何贴图或网格路径带本机绝对路径。

## Evolution Notes

P1 将把本 Skill 的执行体切换为真实 UE / glTF 导出包解析（`DccBridge`），
算子契约、Schema 与门禁保持不变；执行体与算子接口相互正交。