# PreProduction Desk（会客厅）插件 —— 执行规格书

> 目标：把老 `Maho/Tools/MahoStudio/hub/lounge_service.mjs` 的会客厅范式，蒸馏成 `MahoStudio` 的一个新插件。
> 本文是三个并行执行器共同的**接口契约**，任何与本文字段名不一致的实现都算失败。

---

## 1. 为什么是"新插件家族"而不是又一个算子

资产管线（PGP）的入口目前只有两类：**ingest**（外部文件 → 资产库）和 **publish**（库 → 库）。
会客厅是第三类入口：**人的讨论 → 管线输入**。

它必须是插件，因为"定调"是一个可替换的能力（换一套方法论就换一个插件），而不是内核机制。
它不能是算子，因为它持有**人在回路中的决定**（采纳/搁置/驳回草稿卡），而算子是纯函数。

因此新增插件家族 `PreProductionDesk`，一个钩子 `runPreProductionDesk`，**全仓至多一个该家族插件**（和 publisher 的目标互斥同理）。

---

## 2. 数据模型（三层，逐层收窄）

```
desk 文档（会话真相，项目侧持久化）
   └─ deriveIntentContract → intent_contract（≤6 KiB，体验支柱 + 反白盒红线）
        └─ deriveBlockoutGuideline → blockout_guideline/v1（冻结 IR，Stage 1 的唯一输入）
```

**关键边界**：会客厅只产出 `blockout_guideline/v1`（已是冻结 schema），绝不自造几何/材质/算子。
它交付给 `pgp.stage1.blockout_synthesize` 的方式和 `createSampleBlockoutGuideline()` 完全一致 ——
所以这个插件的产物**立刻可被现有 Stage 1..4 消费**，不是死文档。

---

## 3. 文件清单（写集互不重叠）

| 文件 | 归属 | 职责 |
|---|---|---|
| `plugins/preproduction_desk/desk_vocabulary.mjs` | **W1** | 全部闭集词表、上限、角色标签 |
| `plugins/preproduction_desk/desk_document.mjs` | **W1** | 文档构造 + 严格校验 + 内容哈希 |
| `plugins/preproduction_desk/contract_derivation.mjs` | **W2** | desk → `intent_contract` |
| `plugins/preproduction_desk/blockout_derivation.mjs` | **W3** | desk+contract → `blockout_guideline/v1` |
| `plugins/preproduction_desk/desk_session.mjs` | **W4** | 纯会话操作（开线程 / 发消息 / 提卡 / 裁决） |
| `plugins/preproduction_desk/desk_store.mjs` | **W4** | 项目侧落盘 `.maho-studio/desk/desk.json` |
| `plugins/preproduction_desk/plugin.mjs` + `plugin.json` | **W4** | 插件入口与清单 |
| `plugins/preproduction_desk/README.md` | **W5** | 文档 |
| `test/plugin_preproduction_desk.test.mjs` | **W5** | 全套单测 |

**禁止**：任何执行器修改 `src/core/*`、其他插件、`package.json`。协议扩展由架构师本人做。

---

## 4. W1 规格：`desk_vocabulary.mjs` + `desk_document.mjs`

### 4.1 `desk_vocabulary.mjs`

```js
export const DESK_PARTICIPANT_ROLE_TYPES = Object.freeze([
  'ProducerOrchestrator', 'CreativeDirector', 'NarrativeDirector', 'ArtDirector', 'ChiefArchitect',
]);

export const DESK_DRAFT_CARD_TYPES = Object.freeze([
  'DesignPillar', 'StyleBibleEntry', 'LoreEntity', 'QuestOutline', 'TechnicalConstraint',
]);

export const DESK_CARD_STATUS_TYPES = Object.freeze([
  'Draft', 'Committed', 'PendingReview', 'Discarded',
]);

export const DESK_THREAD_STATUS_TYPES = Object.freeze(['Open', 'Committed', 'Archived']);

export const DESK_TOPIC_TYPES = Object.freeze([
  'Creative', 'Narrative', 'Art', 'Technical', 'Production',
]);

export const DESK_MESSAGE_AUTHOR_TYPES = Object.freeze(['Human', 'Agent']);

export const DESK_REFERENCE_TYPES = Object.freeze([
  'DesignOutline', 'WorldNote', 'TechnicalDoc', 'StyleReference', 'ConstraintNote',
]);

/**
 * 草稿卡类型 → IntentContract 字段。
 * `null` = 不属于契约（叙事素材超出 6 KiB 契约的语义边界，只能记入待审）。
 */
export const DESK_CARD_CONTRACT_FIELD_BY_TYPE = Object.freeze({
  DesignPillar: 'experiencePillars',
  StyleBibleEntry: 'antiWhiteboxRules',
  TechnicalConstraint: 'antiWhiteboxRules',
  LoreEntity: null,
  QuestOutline: null,
});

export const DESK_LIMITS = Object.freeze({
  maxPillars: 6,
  maxRules: 10,
  maxStatementChars: 160,
  maxRationaleChars: 400,
  maxMessageChars: 20000,
  maxReferenceChars: 200000,
  maxThreads: 32,
  maxMessagesPerThread: 200,
  maxCardsPerThread: 64,
  contractMaxBytes: 6144,
  maxBiomeRegions: 32,
  maxDesignSpineNotes: 24,
});

export const DESK_DECISION_TYPES = Object.freeze(['Commit', 'Hold', 'Discard']);

/** 角色显示名（人类可读，仅用于文档叙述，不参与任何判定）。 */
export function deskParticipantLabel(participantRoleType) { /* → '制作人' | '创意总导演' | ... | '未知角色' */ }

/** 严格标识符：`[a-z0-9]([a-z0-9_]*[a-z0-9])?`，长度 1..64。 */
export const DESK_IDENTIFIER_PATTERN = /^[a-z0-9](?:[a-z0-9_]*[a-z0-9])?$/;

export function isDeskIdentifier(value) { /* → boolean */ }
```

**中文只允许出现在人类可读的 `displayName` 常量里**，字段名/枚举值一律英文 PascalCase 或 lower_snake。

### 4.2 `desk_document.mjs`

```js
export const DESK_DOCUMENT_SCHEMA = 'maho.pgp.preproduction_desk/v1';
export const DESK_DOCUMENT_SCHEMA_VERSION = 1;

export function createDeskDocument({ projectName, styleType }) → desk
export function validateDeskDocument(desk) → { ok: boolean, errors: [{ path, message, code }] }
export function deskContentHash(desk) → 64-hex sha256 (通过 src/core/canonical.mjs 的 contentHash)
```

**文档形状（唯一权威）**：

```jsonc
{
  "schemaType": "maho.pgp.preproduction_desk/v1",
  "schemaVersion": 1,
  "deskId": "desk_<slug>",
  "projectName": "Harbor",
  "styleType": "Realistic",              // 复用 STYLE_TYPES
  "threads": [
    {
      "threadId": "thread_harbor_intent",
      "title": "港口基调",
      "topicType": "Creative",
      "statusType": "Open",
      "messages": [
        { "messageId": "msg_0001", "authorType": "Human", "participantRoleType": null,
          "body": "……", "createdAtOrder": 1 },
        { "messageId": "msg_0002", "authorType": "Agent", "participantRoleType": "ProducerOrchestrator",
          "body": "……", "createdAtOrder": 2 }
      ],
      "draftCards": [
        { "cardId": "card_0001", "cardType": "DesignPillar", "statusType": "Draft",
          "statement": "一句话支柱（≤160 字符）", "sourceMessageIds": ["msg_0002"],
          "decisionRationale": null }
      ],
      "referenceIds": []
    }
  ],
  "references": [
    { "referenceId": "ref_0001", "referenceType": "DesignOutline", "title": "切面大纲", "body": "……" }
  ],
  "worldBlueprint": {
    "worldBoundsMeters": [1200, 220, 1200],
    "designSpineNotes": ["……"],
    "biomeRegions": [
      { "regionName": "West Forest", "biomeType": "Forest", "centerXZ": [-520, 0],
        "radiusMeters": 300, "blendBufferMeters": 36,
        "neighborRegionNames": ["North Ridge"],
        "traversalIntentType": "AscendingPath",
        "entryDirections": ["South"], "exitDirections": ["NorthEast"],
        "landmarkNames": ["summit_beacon"], "subZoneCount": 4 }
    ]
  }
}
```

**校验规则（逐条 fail with 路径 + 码）**：
1. 顶层键严格等于上表；`schemaType` / `schemaVersion` 精确匹配。
2. `deskId` / `projectName` / 所有 `threadId` / `messageId` / `cardId` / `referenceId` 必须是合法标识符且**全局唯一**。
3. `styleType ∈ STYLE_TYPES`；`topicType` / `statusType` / `authorType` / `cardType` / `referenceType` 全部闭集。
4. `authorType === 'Human'` ⇒ `participantRoleType === null`；`'Agent'` ⇒ 必须是合法角色。
5. 线程数 ≤ 32，单线程消息 ≤ 200、卡 ≤ 64；`body` ≤ 20000 字符；`statement` ≤ 160 字符且非空；`decisionRationale` ≤ 400 或 `null`。
6. `statusType === 'Committed'` 的卡**必须有非空 `decisionRationale`**（人类必须写下理由）。
7. `CardType` 引用必须指向本线程已存在的 `cardId`；`sourceMessageIds` 必须指向本线程已存在的 `messageId`；`referenceIds` 必须指向 `references[]` 中存在的 `referenceId`。
8. `worldBlueprint.biomeRegions` ≤ 32；`worldBoundsMeters` 三轴正数且 ≤ 20000；`radiusMeters` ∈ [1, 50000]；`blendBufferMeters` ∈ (0, 500]；`subZoneCount` ∈ [1, 8] 整数；`centerXZ` 两元数值向量。
9. `neighborRegionNames` 必须指向本 blueprint 内已存在的 `regionName`，且不得包含自己。
10. `designSpineNotes` ≤ 24 条，每条 ≤ 400 字符、非空。

**错误码**（`code` 字段）：`INVALID_DESK_SCHEMA` / `UNKNOWN_DESK_KEY` / `DUPLICATE_DESK_ID` / `INVALID_DESK_ENUM` / `MESSAGE_AUTHOR_ROLE_MISMATCH` / `DESK_LIMIT_EXCEEDED` / `MISSING_DECISION_RATIONALE` / `DANGLING_DESK_REFERENCE` / `INVALID_BLUEPRINT_VALUE` / `SELF_NEIGHBOUR` / `UNKNOWN_NEIGHBOUR`。

---

## 5. W2 规格：`contract_derivation.mjs`

```js
export const INTENT_CONTRACT_SCHEMA = 'maho.pgp.intent_contract/v1';
export const INTENT_CONTRACT_SCHEMA_VERSION = 1;

/**
 * @param {object} desk 一个**已通过 validateDeskDocument** 的 desk 文档
 * @returns {{ contract: object|null, refusals: object[] }}
 *   refusals: [{ code, message, details }]
 */
export function deriveIntentContract(desk) → { contract, refusals }
```

**契约形状（唯一权威，键必须严格等于这 6 个）**：

```jsonc
{
  "schemaType": "maho.pgp.intent_contract/v1",
  "schemaVersion": 1,
  "contractId": "contract_<deskSlug>",
  "styleType": "Realistic",
  "experiencePillars": [ { "pillarId": "pillar_0001", "statement": "…" } ],
  "antiWhiteboxRules": [ { "ruleId": "rule_0001", "statement": "…" } ]
}
```

**规则**：
1. 只采集 `statusType === 'Committed'` 的卡。
2. `DESK_CARD_CONTRACT_FIELD_BY_TYPE[cardType] === null` 的卡（`LoreEntity` / `QuestOutline`）**不进入契约**，改记为 `refusals` 中的 `NARRATIVE_OUT_OF_CONTRACT`（信息性，不算失败）。
3. 支柱 ≤ 6、红线 ≤ 10。超出时**拒绝整份契约**（`contract: null`），refusal 码 `CONTRACT_PILLAR_LIMIT` / `CONTRACT_RULE_LIMIT` —— 不允许静默截断。
4. 序列化后的 UTF-8 字节数 > 6144 时拒绝，码 `CONTRACT_TOO_LARGE`（`details.byteLength`）。
5. 一条已提交支柱/红线都没有（两数组皆空）时拒绝，码 `CONTRACT_EMPTY`。
6. `pillarId` / `ruleId` 按**提交顺序**确定性编号 `pillar_0001`…；不得依赖 Map 迭代顺序。
7. 同一 `statement` 重复出现时保留第一次、后续跳过并记 `DUPLICATE_CONTRACT_STATEMENT` refusal（信息性）。
8. 输出必须能被 `src/core/ir_schemas.mjs` 的 `contentHash` 稳定哈希（键序由 canonical 序列化决定）。

---

## 6. W3 规格：`blockout_derivation.mjs`

```js
/**
 * @param {{ desk: object, contract: object }} request
 * @returns {{ guideline: object|null, refusals: object[] }}
 */
export function deriveBlockoutGuideline({ desk, contract }) → { guideline, refusals }
```

**必须产出通过 `validateBlockoutGuideline()` 的文档**，键严格等于：
`schemaType, schemaVersion, guidelineId, styleType, designSpineNotes, worldBoundsMeters, biomePlans, assetLibraryAssetIds, microAreaFanoutRange, maxDepth`。

映射规则：
1. `guidelineId = 'guideline_' + <deskId 去掉 'desk_' 前缀>`，必须是合法标识符。
2. `styleType` 取自 `desk.styleType`。
3. `designSpineNotes` = `desk.worldBlueprint.designSpineNotes`，**再追加**由契约支柱生成的备注：每条支柱 → `'Pillar: ' + statement`（保证 ≥1 条，且每条 ≤400 字符；超长的按 400 字符硬截断并记 `DESIGN_SPINE_NOTE_TRUNCATED` refusal）。
4. `worldBoundsMeters` = `desk.worldBlueprint.worldBoundsMeters`。
5. 每个 biomeRegion → 一个 `biomePlans[]` 条目：
   - `regionId` = `'biome_' + slug(regionName)`（合法标识符、bounded 1..64）
   - `regionName` = 原名（≤120 字符）
   - `biomeType` = 原值（必须 ∈ BIOME_TYPES）
   - `centerXZ` / `radiusMeters` / `blendBufferMeters` / `subZoneCount` 直传
   - `neighborRegionIds` = 邻居 regionName 经同一 slug 规则映射后的 id 列表
   - `rough3cFlowIntent` = `{ entryDirections, exitDirections, traversalIntentType, landmarkVisibilityTargets }`，其中 `landmarkVisibilityTargets` = `landmarkNames` 经 `landmark_<slug>` 映射
6. `assetLibraryAssetIds` = `[]`（会客厅不点名资产；资产由 Stage 2 结合资产库决定）。若 desk 无该字段则空数组。
7. `microAreaFanoutRange` 与 `maxDepth`：**必须**查看 `src/core/ir_schemas.mjs` 里这两个字段的真实约束后再取值；默认 `microAreaFanoutRange = [2, 4]`、`maxDepth = 2`，若 schema 要求别的形状按 schema 来。
8. 拒绝条件（`guideline: null`）：无 biomeRegions（`NO_BIOME_REGION`）、契约缺失（`CONTRACT_REQUIRED`）、任何区域名无法映射成合法标识符（`REGION_NAME_NOT_IDENTIFIABLE`）。

---

## 7. W4 规格：会话操作 + 存储 + 插件入口

`desk_session.mjs` —— **纯函数**，输入 desk，返回**新 desk**（绝不原地改）：

```js
export function openThread(desk, { threadId, title, topicType })                 → desk
export function postMessage(desk, { threadId, authorType, participantRoleType, body }) → desk
export function proposeDraftCard(desk, { threadId, cardType, statement, sourceMessageIds }) → desk
export function decideDraftCard(desk, { threadId, cardId, decisionType, decisionRationale }) → desk
export function archiveThread(desk, { threadId })                                → desk
```

每条操作在返回前**必须调用 `validateDeskDocument`**，不合法则抛 `PreProductionDeskError`（`code: 'DESK_INVARIANT_VIOLATED'`，`details.errors` 前 8 条）。
`decideDraftCard` 的 `decisionType`：`Commit` → `Committed`（必须有 rationale）、`Hold` → `PendingReview`、`Discard` → `Discarded`。
`messageId` / `cardId` 按线程内序号确定性生成（`msg_0001`、`card_0001`），不复用已删除编号。

`desk_store.mjs`：

```js
export const DESK_RELATIVE_DIR = '.maho-studio/desk';
export const DESK_FILE_NAME = 'desk.json';
export function readDeskDocument(projectDirectory) → desk | null
export async function writeDeskDocument(projectDirectory, desk) → { relativePath, byteLength }
```
落盘用 `src/core/canonical.mjs` 的 canonical JSON，LF 结尾；读取时校验，不合法抛错带路径。

`plugin.mjs` + `plugin.json`：

```json
{
  "schemaType": "maho.pgp.plugin_manifest/v1",
  "schemaVersion": 1,
  "pluginContractVersion": 1,
  "pluginId": "preproduction-desk",
  "displayName": "Pre-production desk (lounge)",
  "pluginFamilyType": "PreProductionDesk",
  "entryModule": "plugin.mjs",
  "capabilities": {
    "ingestSourceTypes": [],
    "publishTargetTypes": [],
    "viewTargetTypes": [],
    "emittedSchemaTypes": ["maho.pgp.intent_contract/v1", "maho.pgp.blockout_guideline/v1"],
    "requiresHostApplication": false,
    "hostApplicationNote": "…",
    "isolationNote": "…"
  }
}
```

钩子签名：

```js
runPreProductionDesk({ desk, action }) → { desk, contract, guideline, refusals }
```
`action` 是下列之一：`{ actionType: 'OpenThread', … }` / `'PostMessage'` / `'ProposeDraftCard'` / `'DecideDraftCard'` / `'ArchiveThread'` / `'DeriveOnly'`。
`DeriveOnly` 不改 desk，只重算 contract + guideline。
**契约与 guideline 永远重算**（不缓存），所以返回值总是自洽。

---

## 8. 硬红线（全部执行器）

1. 零第三方依赖；只用 `node:fs` / `node:path` / `node:crypto` 与仓库自有模块。
2. UTF-8 无 BOM、LF only、零本机绝对路径、零 `node_modules`。
3. **禁用与 `Type` 竞争的那个分类后缀**（含注释与文档），一切分类字段一律用 `Type` 结尾。
4. `src/core/ir_schemas.mjs` **只读**（冻结契约，由架构师按需扩展）。
5. 不允许 `git add` / `git commit`。
6. 不许为了让测试变绿而放宽断言、加 skip、或把失败改警告。
7. 中文只用于人类可读文案常量，不得进入字段名或枚举值。

---

## 9. 完成定义（DoD）

- `node --check` 全部新文件通过。
- `npm run check` 退出码 0（W5 负责把新文件加进 `package.json` 的 check 链）。
- `node --test "test/*.test.mjs"` 全绿，且新增测试覆盖：
  - 校验：10 类错误码各有至少一条反例；
  - 会话：开线程 → 发消息 → 提卡 → 三种裁决 → 归档，全程纯函数（输入 desk 未被修改）；
  - 契约：6 支柱上限、10 红线上限、6 KiB 上限、空契约拒绝、叙事卡不入契约；
  - blockout：**产物必须通过 `validateBlockoutGuideline`**，且能被 `pgp.stage1.blockout_synthesize` 真实消费（跑一次算子，断言 Stage 1 产出非空 region）；
  - 端到端：desk → contract → guideline → Stage 1 → Stage 2 → Stage 3B → Stage 4，全链路 0 抛错。
