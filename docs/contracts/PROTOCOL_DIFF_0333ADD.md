# 协议差异清单：`0333add` → Studio 3.0 / C01

> **跨工单集成裁定（2026-12-14）**　采用方案 A。三份参考文件按字节迁回[核心协议](../CORE_PROTOCOL.md)、[运行与恢复](../RUN_SEMANTICS.md)和[宿主声明](../../src/runtime/host-v1.d.ts)的原锁路径。交付检查严格验证全部六项，路径映射仅在历史布局的临时副本上测试。以下保留 C01 当时的对账与决策记录。

**状态：只读对账完成。`studio.operator/1.0` 的字段、枚举、状态语义与哈希零修改。**

本文件记录工单 C01 从历史节点 `0333add`（`docs: freeze operator protocol 1.0 and its conformance checks`）恢复冻结契约时，`0333add` 的 `sdk/protocol-lock.json` 锁表与 Studio 3.0 当前允许写集之间的逐项映射。映射只用于**校验**，不是协议修订，也不改变任何锁摘要。

## 1. 结论

| 项目 | 结果 |
| --- | --- |
| 协议名 | `studio.operator/1.0`，未修改 |
| 锁文件 `sdk/protocol-lock.json` | 从 `0333add` 按字节恢复；未重算、未改写任何摘要 |
| 锁文件自身 SHA-256 | `sha256:d6fd32090f3949e4325ec238d8f2f31b3bec019dfdc00d741cc166261a8ada20` |
| 锁表条目 | 6 项，全部与 `0333add` 逐字节一致 |
| 原路径直接恢复 | 3 项：`sdk/PROTOCOL.md`、`sdk/v1.d.ts`、`src/core/protocol-v1.d.ts` |
| 只读参考副本 | 3 项：`docs/CORE_PROTOCOL.md`、`docs/RUN_SEMANTICS.md`、`src/runtime/host-v1.d.ts` |
| 冻结字段与状态语义 | 零修改；C01 只实现读取、规范化与校验 |

## 2. 锁表逐项映射

`protocol-lock.json` 的键是仓库相对路径，值是 `sha256:` 加 64 位小写十六进制。下表按锁表原顺序列出。

| `0333add` 锁键路径 | 锁摘要 | C01 实际校验位置 | 校验方式 | 状态 |
| --- | --- | --- | --- | --- |
| `docs/CORE_PROTOCOL.md` | `sha256:48f5d230ae70814fc1db25ebaf73a28c12bb3599984740dc5cf1864ea5dc01c8` | `docs/contracts/CORE_PROTOCOL.md` | 显式 `pathMap` 映射到只读副本 | 字节一致 |
| `docs/RUN_SEMANTICS.md` | `sha256:9787b2254965600fbddf0b8ab77f696e0a716b44bd515b27d629f2d08390e112` | `docs/contracts/RUN_SEMANTICS.md` | 显式 `pathMap` 映射到只读副本 | 字节一致 |
| `sdk/PROTOCOL.md` | `sha256:bd09fc6f8a3c53de98a150edc97bee271a5cb79bf0022288396cf13928567db8` | `sdk/PROTOCOL.md` | 原路径严格校验 | 字节一致 |
| `sdk/v1.d.ts` | `sha256:5f20d94e47094954af3c24dd7d2c13eb9b6a34e48b163087ad3dfe36f7178707` | `sdk/v1.d.ts` | 原路径严格校验 | 字节一致 |
| `src/core/protocol-v1.d.ts` | `sha256:a07a316926c049dcc7ef27eeb7490e1cd6b22e945a13cfd2a51adf5660fc39a8` | `src/core/protocol-v1.d.ts` | 原路径严格校验 | 字节一致 |
| `src/runtime/host-v1.d.ts` | `sha256:10abe668e8c437b15bd54e14e746b55dae15c653a83d408e928fb2ee61974125` | `docs/contracts/host-v1.d.ts` | 显式 `pathMap` 映射到只读副本 | 字节一致 |

字节数依次为 9462、19910、18416、95、6050、3227。所有文件均为 UTF-8 无 BOM、仅 LF。

副本按 `0333add` 原文保存，因此正文中的相对链接仍指向原路径。若原路径在当前树中不存在，链接不解析属于预期现象；对账以锁摘要与 `pathMap` 为准，禁止为了修链接而改动副本正文。

### 为什么后三项不落在原路径

C01 的可写集是 `sdk/`、`src/core/`、`scripts/`、`package.json`、`docs/contracts/`。根目录 `docs/CORE_PROTOCOL.md`、`docs/RUN_SEMANTICS.md` 与 `src/runtime/host-v1.d.ts` 不在可写集内；擅自写入就是越界。C01 因此：

1. 把可写集内的 3 个锁文件在**原路径**按字节恢复；
2. 把可写集外的 3 个锁文件按字节保存为 `docs/contracts/` 下的**只读参考副本**；
3. 用显式 `pathMap` 让 `verifyProtocolLock(rootDir, { pathMap })` 对副本复算 SHA-256，并与锁表原摘要逐项对账；
4. 不修改 `sdk/protocol-lock.json`，不重算摘要，不用“先改锁再校验”的方式掩盖差异。

严格模式（不传 `pathMap`）在 C01 工作区会返回 3 条 `protocol-lock.missing`，明确指出原路径缺失。这不是失败掩饰，而是把边界暴露给主 Agent 裁定。

## 3. 旧义、新义与迁移建议

### 旧义

`0333add` 用 6 个仓库相对路径锚定协议 1.0 的公开文本与声明。锁摘要就是这些路径上 UTF-8 字节的 SHA-256；任何普通实现改动都不得刷新摘要来规避差异。

### 新义

C01 没有引入“新协议”。3.0 只是把同一份字节放到当前写集允许的位置，并在校验时显式声明位置映射。**内容、字段、枚举、状态机、摘要输入全部相同。**

### 迁移建议（交主 Agent 裁定）

| 方案 | 做法 | 代价与风险 | 建议 |
| --- | --- | --- | --- |
| A. 恢复原路径 | 由拥有根 `docs/` 与 `src/runtime/` 写集的后续工单把 3 个文件按字节放回锁键路径 | 需要跨工单协调；锁文件完全不动 | **推荐**，这是唯一能让严格模式零配置通过的方式 |
| B. 保留参考副本 + 显式映射 | 维持 C01 现状，CI 使用 `pathMap` 对账 | 严格模式会持续报告 3 条缺失；映射表必须与锁表同步维护 | 可作为过渡 |
| C. 发布路径映射的新协议版本 | 新增版本、迁移说明、新旧对照向量，并发布新锁 | 属于协议变更，需要独立版本决策；不能在 1.0 内悄悄改锁 | 不建议为 C01 这么做 |

无论选哪种，**禁止**为了让严格模式通过而重算或改写 `sdk/protocol-lock.json` 的摘要。C01 已用测试锁定锁文件自身摘要与 6 项条目摘要。

## 4. Studio 3.0 边界带来的差异

以下差异属于**实现与检查范围**，不属于协议语义。

| 主题 | `0333add` | Studio 3.0 / C01 | 影响 |
| --- | --- | --- | --- |
| 检查入口 | `scripts/check.mjs` 只做 UTF-8 与 `node --check` | 增加编码、声明、红线、依赖、越层引用、协议锁六类检查 | 只扩大交付门禁，不改协议 |
| 源码范围 | 根目录、`docs/`、`src/`、`sdk/`、`plugins/`、`scripts/`、`test/` | 增加 `environment/`、`tools/`，并扫描 `datasets/` 中未被排除的文本 | 3.0 新增域目录同样受编码与红线约束 |
| 排除项 | 无显式数据集排除 | `engine/`、`datasets/baselines/*/raw/`、`datasets/baselines/*/local/`、`datasets/releases/`、`.git/`、`node_modules/` | 只读语料与本地产物不参与门禁 |
| 测试发现 | `test/**/*.test.mjs` | 递归覆盖 `test/work-orders/C*/**/*.test.mjs` | 工单回归自动纳入 |
| 零依赖 | `package.json` 零依赖 | 保持零依赖，增加 `exports` 映射 | 不引入第三方包 |
| SDK 公开面 | 只有类型入口 | 增加公开常量、JCS/摘要、值/输出/契约校验、协议锁读取 | 宿主控制面仍不导出 |
| 宿主声明 | `src/runtime/host-v1.d.ts` | 字节保存在 `docs/contracts/host-v1.d.ts` | 只读参考，不进入 SDK |

**没有变化的项：** `EffectType`、`CommitType`、`RepeatabilityType`、`SeverityType`、`AvailabilityType`、`ResolutionStatus`、`SourceType`、`VerdictType`、`OutcomeStatus`、`ReconciliationStatus`、`TaskState`、`RunStatus`、`JSON-RPC` 错误码、端口必填性、可选输出规则、Compute/Observe/Publish 的 reads 与 target 约束、`Ref.digest = H(完整定义)`、`Grant.subject` 与 `Decision.subject` 的计算输入。

## 5. 复现与结果

在 C01 工作区执行：

```powershell
npm run check
npm test
node --test "test/work-orders/C01/*.test.mjs"
```

实测结果：

- `npm run check`：38 个文本文件、13 个模块、3 个声明文件，0 条诊断；协议锁 3 条参考副本映射被打印。
- `npm test`：3 个测试文件、49 个用例，0 failed、0 skipped、0 todo、0 cancelled。
- `node --test "test/work-orders/C01/*.test.mjs"`：49 个用例全部通过，0 skipped。

对账测试位于 `test/work-orders/C01/protocol-lock-and-vectors.test.mjs`，覆盖 6 项锁摘要、锁文件自身摘要、第 7 节 4 个互操作摘要、损坏锁摘要、缺失参考副本与严格/映射两种模式。

## 6. 未决项

1. 是否由主 Agent 安排后续工单恢复 `docs/CORE_PROTOCOL.md`、`docs/RUN_SEMANTICS.md`、`src/runtime/host-v1.d.ts` 的原路径（方案 A）。
2. 若主 Agent 决定长期保留 `docs/contracts/` 参考副本，是否把 `pathMap` 固化为后续工单的默认对账方式（方案 B）。
3. 任何涉及锁表路径、协议版本或摘要输入的变更，都必须走独立版本与迁移评审，不能作为 C01 的后续修补。
