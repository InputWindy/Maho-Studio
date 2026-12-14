# A 系列 · 架构验收

[架构哲学](../../ARCHITECTURE_PHILOSOPHY.md) · [集成审计](../../acceptance/STUDIO_3_INTEGRATION.md) · [程序工单](../code/README.md)

这组工单判断新能力能否独立加入、退出和恢复。验收针对可观察的行为，复用已有程序与隔离的试验输入。编号对应验收目标，允许一项试验同时验证多个目标。没有模型或制作插件仍应能运行通用部分。需要真实工具的试验必须单独确认工具可用。

| 工单 | 变更或故障 | 必须观察到的结果 | 实证入口 |
| --- | --- | --- | --- |
| A01 可选推理与训练 | 只复制通用机制与必要的存储适配，去掉推理、训练和模型目录 | 纯程序任务完成，后继输入与前序交付一致 | [最小部署](../../../test/architecture/boundaries/removal.test.mjs) |
| A02 可选制作工具 | 同一副本不携带 Blender 或其他制作插件 | 只有需要缺失能力的分支挂起，无关任务完成 | [最小部署](../../../test/architecture/boundaries/removal.test.mjs) |
| A03 同契约替换 | 同一计划绑定不同提供者 | 上层计划与算子语义保持，回执能区分执行者 | [能力生命周期](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) |
| A04 算法替代模型 | 用确定性解析替换隔离的模型接口夹具 | 交付由同一断言校验，不再触发模型接口。只验证可替换性，模型真实效果另验 | [能力生命周期](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) |
| A05 新领域 | 以馆藏编号提取为例，注册图形制作以外的能力 | 无需修改核心或增加领域分支，输入、结果与回执可核对 | [能力生命周期](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) |
| A06 移除与恢复 | 撤下绑定，保留旧清单、允许列表或精确指定 | 不得复活已撤下的绑定。缺口可定位，恢复后不重做无关成果 | [能力生命周期](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) |
| A07 历史可追溯 | 升级、降级、卸载，关闭并重开证据库 | 回执与事件链仍可复核，宿主和注入存储读取一致 | [存储装配](../../../test/architecture/mechanisms/evidence-assembly.test.mjs) · [能力生命周期](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) |
| A08 依赖与交付 | 删除相对引用目标，引入跨层依赖，使用与缓存同名的源码目录 | 非法依赖和缺件被拒，合法源码不丢失，本机私有材料不参与交付 | [交付清单](../../../test/architecture/boundaries/delivery.test.mjs) |
| A09 授权与批准 | 绑定后换执行者、改决定、撤销或复用授权 | 未获新授权不得执行或消耗尝试，重新打开后旧授权仍不可冒用 | [权限回归](../../../test/architecture/mechanisms/provider-lifecycle.test.mjs) · [审批与撤回](../../../test/architecture/mechanisms/host-checks.test.mjs) |
| A10 真实中断与局部恢复 | 在原生工程已写出、独立回读尚未完成时终止进程，重开宿主 | 不认领半成品，重新授权后只重做中断部分，独立检查原件、保护项与依赖 | [中断恢复](../../../test/architecture/production/recovery.test.mjs) · [C24](../code/C24.md) |

## 执行与裁定

在工区根目录使用 Node 24。由本机已安装的 Blender 提供实机能力，设置 `MAHO_BLENDER_DIR` 指向其安装目录。无需模型、网络或本机训练资料。

```powershell
npm run check
node --test "test/architecture/**/*.test.mjs"
npm test
```

架构专项用于快速定位。正式复验还要在干净副本运行完整套件，并通过 [C24 独立入口](../../../test/acceptance/cli.mjs) 取得真实帧与证据包。命令成功只证明所测范围。执行器不批准自己的作品，结构化证据不能替代艺术评审。缺工具、未验证及失败都要分别保留。
