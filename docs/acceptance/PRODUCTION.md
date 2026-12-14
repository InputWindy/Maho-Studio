# 制作链路复验 · A10

## 设计依据与验收口径

采用已有 C05 内容寻址和 C07 事件重放。参见 [运行语义](../RUN_SEMANTICS.md) 与 [补充验收记录](../PROGRAM_ACCEPTANCE_NOTES_20261214.md)。进程被终止后，本地目录可以已有完整工程，但只有完成独立回读、封存并获调度器记录的修订才可复用。工作目录按尝试隔离。重启必须读取原始证据、拒绝无新授权的续跑，并在另一进程重开候选检查保护对象。

- C11 显式绑定路径不存在时，不得报告可用或静默使用搜索路径中的另一工具。封存时要以独立回读所见的工程和回读文件摘要为准。任一字节被替换都应拒绝交付。
- C12、C13、C14 的装配、对照帧和便携包有各自的验证。C24 的恢复探针以字符串和完成态任务验证重放，不能证明中断中的原生工程可以恢复。A10 单独测量这一步，不给视觉批准。
- C15、C18 将几何采样和观察覆盖用于定位缺陷。C24 的部分观察样本源自布局生成的三角形，结论只覆盖所测区域。C16 检索不应把未知测量当成满足硬条件。C17 原生映射损失与 C21 未执行的加载、运行阶段需分别报告。
- C25 仅验放样与布置，C26 的落地、避让和密度另有独立验收。A10 不把测试原语的成功外推为这些专项能力已经通过，也不代替正式艺术评审。

## 命令行设计

复用 C11 固定建场和回读脚本。只读检查和制作都使用全新输出目录，拒绝复用或覆盖。输入仅限可信本机文件，工具发现和配方解释沿用插件。独立回读和字节一致性均通过才输出成功，保留损失记录。

## 从配方制作或检查现有工程

使用 Node 24，在仓库根目录运行。通过 `MAHO_BLENDER_DIR` 指向本机受信任的 Blender 安装目录。若另设了 `MAHO_BLENDER_BIN`，它优先绑定具体可执行文件，文件缺失即报错。工具和工程须来自可信来源。固定脚本以后台模式运行并禁用工程自动执行，不能提供操作系统级沙箱。

将以下内容以 UTF-8 保存为 `recipe.json`。

```json
{
  "recipeVersion": "1.0.0",
  "sceneName": "Assembly",
  "render": { "engineType": "CYCLES", "deviceType": "CPU" },
  "collections": [{ "name": "Item" }],
  "primitives": [
    { "name": "Item", "location": [0, 0, 0], "collection": "Item", "primitiveType": "cube" }
  ]
}
```

```powershell
node plugins/blender/session/cli.mjs --help
node plugins/blender/session/cli.mjs build --recipe recipe.json --out native-candidate
node plugins/blender/session/cli.mjs inspect --project native-candidate/scene.blend --out native-inspection
```

`inspect` 可独立使用，换成已有工程即可。每次指定一个全新目录，父目录须存在。两条命令都保留 `readback.json`，其中含对象、集合、材质、图像、外部依赖与损失记录。`build` 额外交付可编辑的 `scene.blend`、构建请求和摘要。失败后保留工作文件用于排查，不能把目录中已有文件当成通过凭据。退出码 0 表示本次检查通过或候选已产出，1 表示执行失败，2 表示调用格式错误。

可选的 `baseline` 形如 `{"baselineType":"File","filePath":"base.blend"}`。新增构件和集合使用与原件不同的名称。相对路径以配方所在目录为基准。材质、贴图、相机和单位的完整格式见 [C11](../implementation/C11.md)。

标准输出的 JSON 记录原始输入、工程和回读文件的 SHA-256。制作时再记录归一化配方摘要，并核对配方直接声明的基线与贴图。打包贴图核对原始字节和回读字节，外链贴图核对路径和执行前后文件摘要。检查已有工程时仅枚举回读器可见的依赖，未对间接引用逐项归档。记录含本机路径，分享前须脱敏。两条命令都不授予审批或发布权限。

## 实机记录

Node 24.14.0、Blender 4.5.13 LTS，运行下列命令，73 项通过，0 失败、0 跳过。

```powershell
node --test "test/architecture/production/*.test.mjs" "test/work-orders/C11/*.test.mjs" "test/work-orders/C16/*.test.mjs"
```

- A10 首个宿主先封存 378169 字节的基线。后继工程写盘后，测试终止实际 Blender 回读进程，宿主以 73 退出且不写成功收据。重开磁盘日志时，前序保持成功，后继进入 `AttemptInterrupted`，无新授权续跑被拒绝。未验收副本不在内容库中。
- 新授权触发独立尝试。实测派发顺序为 `attempt.base.1`、`attempt.addition.1`、`attempt.addition.2`。独立重开封存工程分别读到 1 和 2 个对象。前序原件摘要与保护对象的回读字段不变，后继 383291 字节。日志打印每轮实际摘要，文件长度和摘要均不作为跨轮固定期望值。验收覆盖进程中断与重放，未模拟物理掉电。
- 命令行实测拒绝既有输出目录、未授权参数、无效工具、缺失贴图和截断工程。原生执行器在回读后遇到工程或回读文档字节变化时返回 `ArtifactSealFailed`。目录检索拒绝未知字节数、负三角形数和残缺或倒置的边界。
