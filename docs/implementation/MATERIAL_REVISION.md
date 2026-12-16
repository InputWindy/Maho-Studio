# 局部材质修订

## 先从实际工作提炼

湖面调色和石材色阶调整都需要反复修改少量数值。主创指定目标、基线和改值，程序输出独立候选、摘要与观察图，保留输入原件。

Blender 的材质节点树、节点组实例、插口和色带是现成编辑接口。沿用乐观并发控制的思路，以工程内容摘要和旧值共同确认基线。复用 C11 的固定脚本进程边界和 C13 的 PNG 证据校验。C13 面向受控实验，临时切换变量后渲染，不承担保存嵌套节点编辑与对副本重新验收。新能力只处理局部修订。无建场语言，不修改冻结协议。使用项目持有的预设和缓存。

## 设计与收件界面

运行 `node plugins/blender/revision/cli.mjs --project source.blend --plan plan.json --out fresh`。只接受受信任的本地自包含工程，禁用自动执行。使用 Node 24 和 Blender 4.5。已有目录不覆盖。项目负责保存运行记录。只读探查模式用 `--material <材质名>` 替代 `--plan`，报告该材质可编辑目标、当前值和工程摘要。探查不写副本。

计划是严格 JSON 对象。必需 sourceSha256（sha256: 加 64 位小写十六进制）、material（精确名称）、changes（1 至 64 项），可选 preview（对象，cameras 为 1 至 12 个不同相机名，width、height 为 64 至 4096 的整数，samples 为 1 至 128 的整数）。每项变化包含 groups（逐级组实例节点名数组，顶层用空数组）、node（精确节点名）、before、after，及且仅及 input（输入插口名）或 stop（从 0 开始的色带索引）。值为有限标量或四个线性 RGBA 分量。拒绝未知字段、重叠目标、无效值、未命中、旧值不符、已连接输入、驱动动画覆盖、跨实例共享组。仅接受有效改值。只读和修改均不接受脚本、表达式或任意属性地址。名称仅在指定工程摘要内有效。

写入进程在新目录中保存 candidate.blend。后续进程重新载入副本，验证修改命中、其他受测内容一致，再按需渲染固定编号的 PNG。未通过校验不得声称成功。记录测量范围和局限，机器检查不能代替画面判断。以不同工程的两种编辑、反例拒绝、原件未动和可独立回读为收件条件。

## 制作时怎么用

设置 `MAHO_BLENDER_DIR` 指向批准的安装目录。在仓库根目录运行以下命令。输出目录每次取新名称。只在首次接触工程或输入摘要变化时探查，将结果与方案一起保留在项目侧。

```powershell
node plugins/blender/revision/cli.mjs --project source.blend --material "Stone" --out discovery
node plugins/blender/revision/cli.mjs --project source.blend --plan plan.json --out candidate-01
```

先从 `discovery/inspect.json` 取需要的目标。核对共享范围，一份材质会影响所有引用它的对象。对象列表按直接材质槽统计，同一集合在场景里可以实例化多次。如果只想改其中一件物体，应先在项目中分离材质。多个候选从同一个输入分别生成，以免误把上一次的变更带入下一次。

以下内容只示范格式。将摘要、名称、旧值和机位换成输入工程的实际记录。去掉整个 `preview` 字段可只生成和回读工程。

```json
{
  "sourceSha256": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "material": "Stone",
  "changes": [
    {"groups": [], "node": "Principled BSDF", "input": "Roughness", "before": 0.5, "after": 0.36},
    {"groups": ["Palette"], "node": "Color Ramp", "stop": 0, "before": [0, 0, 0, 1], "after": [0.03, 0.07, 0.14, 1]}
  ],
  "preview": {"cameras": ["Camera"], "width": 768, "height": 512, "samples": 12}
}
```

只消费退出码为 0 且状态为 `Verified` 的修订。失败目录里的文件留作诊断。按相机顺序查看 `frame-01.png` 等，合格后再进行正式渲染。需要严格固定渲染条件、审计多变量对照时继续使用 C13。预览帧不代表完成了不同设备之间的像素一致性测试。

## 交互成本与验证范围

探查摘要最多显示 6 个目标和 5 个引用对象。不要把整份工程记录或控制台日志载入对话。目标多时，在本地按节点名筛选已保存的清单，无须重开 Blender。例如在 PowerShell 7 中查看一个色带及其受影响对象。

```powershell
$probe = Get-Content discovery/inspect.json -Raw -Encoding utf8 | ConvertFrom-Json
$probe.materialObjects
$probe.targets | Where-Object node -eq 'Color Ramp' | ConvertTo-Json -Depth 6 -Compress
```

工具只操作使用节点的材质。组实例可有多层，沿途的共享组和动画树会被拒绝。已有链接不可拆除。标量与颜色按原生单精度比较，若写入后被工具截断则修订失败。修改仅影响给定材质的数据块，但渲染中其他表面的反光与投影可能随之改变。

每次从原件和副本分别采集以下摘要，详见 [revision_evidence.py](../../plugins/blender/revision/scripts/revision_evidence.py)。比较材质和节点组、世界与场景合成树、物体变换与绑定、网格属性与面起点、相机和图像等数据。指定编辑值另行逐个验证。曲线控制点、修改器、完整驱动依赖、动画各帧等未做全量比较。只用于可信、自包含的本地工程，禁用工程自动执行不等于操作系统沙箱。结果与过程日志归项目所有，日志可能含路径，分享前检查。

本次以已有湖面初稿重放五项调整，再以原项目独立回读器比较定稿。另取建筑工程验证色带变化。下一次遇到同类调整，先复用已核实的目标和计划，由主创选择参数和机位，程序执行和收证。新增节点、改变材质归属或重建水体仍需专门制作。
