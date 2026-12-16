# 显式需求归并与复用规划

参见[试制边界](../acceptance/ASSET_REUSE_PILOT.md)和[插件入口](../../plugins/asset-library/reuse/index.mjs)。沿用构建图的节点归并、C16 的来源核验和 C05 的内容寻址。一个制作节点可以有多个互不相同的订阅者。

## 输入

`asset.reuse.plan` 是确定性 Compute。宿主装载 `contracts` 与 `manifest`，把环境摘要和已有内容存储作为 `createReuseExecutor({environment,store})` 的端口。输入 `batch` 和输出 `plan` 都是 UTF-8 JSON Artifact，输出使用 SDK 规范序列化。同一输出可以来自不同输入顺序，输入血缘由每次执行的回执保留。

| batch 字段 | 责任 |
| --- | --- |
| requests | 每条含 assetId、revision、mountId 三个协议 Id 及 requirements 对象。宿主先统一单位、修订和所有硬约束，数组顺序有意义。重复挂点、遗漏或多余字段拒绝整个批次。 |
| intendedUse | 一个明确用途 Id。所有来源授权都必须覆盖这一用途。 |
| catalog | 宿主用 C16 buildAssetCatalog 构建的完整快照。 |
| review | 宿主运行 reviewAssetSources(catalog, repositories) 所得。使用 queryAssetCatalog 遍历，再逐项执行 verifyAssetEntry。 |
| candidates | 逐条映射设计身份 assetId、revision、requirements 到 C16 内容身份 catalogAssetId。approval 为空时保留未决。 |
| scope | 经宿主核实的范围声明，含 statusType、catalogDigest 和 evidenceDigest。只有 Complete、覆盖全部目录条目、来源完整且没有扫描诊断的非空快照才能生成缺件工单。 |

approval 的 subject 由 `approvalSubject(candidate, entry, intendedUse)` 绑定设计、要求、完整来源记录和用途，另需 evidenceDigest。新准入使用 decisionType Approved 及不同的 producer、reviewer。PriorUse 仅用于宿主已核实的存量基线。执行器不认证操作者身份、鉴定证据真伪或代为批准。宿主负责验证独立决定、区分存量和新增、限制用途和保护输入快照。无条目的原始库不能默认为查完，需先核实馆藏及范围。

## 消费与重跑

输出 decisions 依照身份和修订排序。每组保留排序后的 mounts，硬约束不一致则 Blocked。唯一已核验且获准的来源返回 Reuse 和摘要。多个候选、用途不符、证据过期、来源改变或未获准均阻断。仅在明确缺少候选且范围完整时生成 Create。它代表一个待制作节点，宿主负责原子认领、人工制作和独立评审。

观察与计算分离。宿主应在消费计划前复扫目录并再次核对来源、决定和原件摘要，变化就停止并重新规划。快照和回执不能锁住外部文件。新增合格版本后重新运行同一批需求即可检验工单是否消失。插件不写目录、发布资产、排程人员或做造型判断。

运行 `node --test test/asset-library/reuse.test.mjs` 检验合并、不同修订、授权、歧义、空目录、真实文件变动、协议输出和失败分支。

## 独立的本地认领端口

宿主可单独导入 [claimAssetWork](../../plugins/asset-library/reuse/claims.mjs)。纯计划入口不加载数据库。调用 `claimAssetWork(path, {assetId, revision, owner, brief, assignmentType})`，path 指向宿主选择的本地 SQLite 文件，brief 是稳定工作说明摘要，其余字段为协议 Id。摘要应覆盖硬约束，重复订阅或换人不得改变同一版本的工作定义。按 (assetId, revision) 主键原子插入，返回 inserted 和账内的实际归属。摘要不兼容会抛错，其他认领者只能读到已记录的负责人。历史人工分派可以单独标记，此时插入只是补录。

共享范围由该账本决定。永久认领防止重复建单。C06 写租约仍负责限时写权限与防止过期写入。此表不授予写权限、发消息、转派、自动解锁或保证外部副作用恰好一次。避免将 SQLite 文件放在不能可靠锁定的跨机文件系统。宿主负责账本留存和故障后的人工查证。

运行 `node --test test/asset-library/claims.test.mjs` 验证六进程争抢、重读、内容冲突、修订和账本隔离。
