# Maho Studio 3.0 接手指南 · 2026-12-14

**先核对 3.0 集成版本，再用一个真实、小范围的 Blender 修改任务检验制作流程。** 用户要求第一至第五阶段完成后暂停，目前已停在第五阶段。下文为下一轮建议工单，不代表已启动新场景、训练、发布或引擎清理。

## 先找对版本

1. 从任意 Studio 检出执行 `git worktree list`，进入后缀为 `studio-v3/MahoStudio` 的 **codex/studio-v3** 工区。用 `git status -sb`、`git log -1 --oneline` 和 `git ls-files --others --exclude-standard` 核对。`aa111ac` 只含早期基线。**从远端接手时要检出包含本文的 codex/studio-v3 版本。** 确认 package.json、插件、架构测试与 C01–C26 集成记录齐全。 不执行 clean、reset 或整目录覆盖。26 个分工区保留作对照，别将它们再覆盖集成版。
2. 本机 `Saved/MahoStudio-3.0-20261214/` 内有 README、check.log、tests.log、architecture.log、workflow.json、evidence/before-after.html 和源码包。这些本地证据不随 Git 分发，可按下方命令重新生成。源码包是第五阶段快照，早于这份交接。若只能访问早期基线，先取回 3.0 分支或此包，在独立目录复核。
3. 先读 [AGENTS.md](../AGENTS.md)、[架构哲学](ARCHITECTURE_PHILOSOPHY.md)、[架构设计](PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md)、[集成审计](acceptance/STUDIO_3_INTEGRATION.md) 与 [架构验收](work-orders/architecture/README.md)。以现行 package.json 与递归测试为准。旧文中的固定测试数、旧宿主或目录不能当作现状。

```powershell
Get-FileHash ./Saved/MahoStudio-3.0-20261214/MahoStudio-3.0-20261214.zip -Algorithm SHA256
```

本次重新核对的 SHA-256 为 `486BA86ED9A4B554D0795C5378854D7FBB0BC0649A2B93DA2D8462A25BC97A03`。不含机器配置、权重、原始材料、缓存和本次交接。不要将 `.local/`、`models/`、`Saved/` 或私有数据整体纳入 Git。

## 第五阶段已经证明了什么

- 已完成独立工区核对、架构审计、架构回归、缺陷修正和本地整合。Node 24.14.0 与 Blender 4.5.13 LTS 的干净副本验收记录为 106 个测试文件、905 项通过，零失败零跳过。A01–A10 的 20 项包含在全量中。C24 两套构造布局共 16 帧，含保护对象回读、侵入修复与异常检查。A10 另测真实中断、重新授权和恢复。
- 这是开发者工具与技术验收。没有得到新原画的艺术验收、真实引擎运行一致性、模型自主执行许可或跨机一键部署证明。C21 到制作端导出和独立回读，运行观测仍由调用方提供。C22 只验证受限推理与计划，C23 只验证训练工件证据。C24 是回归入口。
- 已修过被忽略的观察插件源码、授权撤销后重绑、缓存证据、交付漏件及协议原路径问题。保留 [冻结差异说明](contracts/PROTOCOL_DIFF_0333ADD.md) 中的原路径和锁。不要为通过检查重算锁值。

## 下一轮建议工单

### P0　固定可恢复的交付基线

比对工作树、源码包和交付清单，列明包后改动及漏件，检查未跟踪文件、忽略目录与链接。保护现有成果后再分工。后续变更由主 Agent 按授权走 git-commit-sanitized 脱敏审查，执行器不提交。未获授权时保留独立快照。不要批量暂存整个工区。

Node 24 内置模块即可，无需 npm install。将 MAHO_BLENDER_DIR 指向已批准的安装目录，若另有 MAHO_BLENDER_BIN 则核对其优先绑定。用独立干净副本运行，输出目录每次全新，逐项核查退出码。

```powershell
node --version
npm run check
npm run test:architecture
npm test
npm run verify:workflow -- --out-dir ./Saved/review-next
```

保留日志、真实帧和摘要。空套件、失败、跳过、取消、待办均不能计为通过。工具缺失须记录阻塞。验收命令成功也要独立复查结果。操作本机托管软件前读 C02、C08。**严禁覆盖或重装本机定制 SVN**，资产库地址留在本机配置。

### P1　用真实创作发现缺口，优先于继续扩展核心

从获准使用的可信工程选一项真实局部修改，记录原始委托、参考图、目标对象、保护项、未决歧义和预算。历史 `datasets/baselines/sky-tree/` 可作数据线索，使用前核对权利和用途。暮色小镇已停止，勿复活为必做项目。没有获准新输入时先回读现有受信工程，明确标记真实制作待验证。

按 [制作入口](acceptance/PRODUCTION.md) 从只读检查开始。下列命令的输入文件须先准备，build 只接受现行配方。不要把配方建场当成任意工程的局部编辑。

```powershell
node plugins/blender/session/cli.mjs --help
node plugins/blender/session/cli.mjs inspect --project source.blend --out source-inspection
node plugins/blender/session/cli.mjs build --recipe recipe.json --out native-candidate
node plugins/blender/session/cli.mjs inspect --project native-candidate/scene.blend --out native-inspection
```

交付原生候选、重开回读、对象级差异、受保护对象摘要、几何检查、前后多视角图、遗漏与返工日志。根据可见性与遮挡发现补拍需求，禁止写死项目镜头。制作人主持独立评审，执行者不能自批。画面不达标先定位素材、算子或制作工具的缺口。挂起受影响任务，写可复用工单，禁止用玩法、特例或降低标准掩盖。记录程序耗时、人工介入和失败原因，决定下一项真正值得自动化的动作。

### P2　补齐 C21 的真实运行观测

可与 P1 并行清点 [C21](work-orders/code/C21.md) 和引擎播放器现有输入输出。先确认是否已有可用的原生包编译路径，缺失时独立立项。与引擎负责人交换同一修订、内容摘要、对象身份、相机、时间点和目标能力。分开存证 Blender 原件、转换回读、引擎加载状态及真实帧。缺一阶段就标未验证。用坏包、错误修订、缺着色器等负例证明演示内容无法冒充交付。制作端先通过美术评审，再定位转换损失和渲染差异。

Maho 是可移除的执行后端。具体适配归插件，Studio 核心不写引擎词汇，也不直接读写 engine 子模块。引擎需求发往独立的 MahoEngine2 仓库。没有 Maho 时，Blender 任务仍应完成。没有 Studio 时，发布游戏仍应运行。

### P3　只收集可复核的候选数据，训练交还指定监督者

用户限定普通接手 Agent 做程序工作。**不要代训、代标最终答案、挂载实验权重或批准模型上线。** 先读 [S01 实验](S01_LOCAL_TRAINING_20261214.md)、[S02–S14 复核](S02_S14_LOCAL_REVIEW_20261214.md)、[公开数据小样](PUBLIC_DATA_PILOT_20261214.md) 和 [程序验收补充](PROGRAM_ACCEPTANCE_NOTES_20261214.md)。

- S01 的两版 LoRA 未稳定胜过 Qwen3.5-4B 原版加六条示范，已回滚。S02 未过权限与整单正确率要求，暂停同分布迭代。不可用示范或语法正确替代权限校验。模型只提议，程序检查依赖、数值、写集、批准和结果。
- 在获得许可后，P1 可记录原始委托、当时对象表、澄清往返、最终保护项与独立复查。S08 需要真实脚本修订与隔离回读，S09 需要获准原画和可见区域证据。按项目、来源和修订族隔离，保留测试集，未获准材料不用于训练。原始实验在本机 `.local/supervision/`、`.local/train/` 与 `models/`。
- 新基座、可靠算法或新 DCC 都应能通过提供者替换接入。保持 studio.operator/1.0 冻结。通用调度只处理契约、绑定、权限、依赖、恢复和证据。用 A01–A10 验证替换与退出，先证明现有机制无法表达需求再讨论协议升级。

## 下一次交付

先交一份可恢复版本清单和真实修改任务记录，分别列已验证、失败、缺能力及待授权事项。附可复跑命令、输入修订、工具版本、产物位置、失败归属与下一责任人。不要用回归总数代替真实创作质量。
