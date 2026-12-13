# 公开接口 1.0

返回[核心协议](../docs/CORE_PROTOCOL.md) · [运行与恢复](../docs/RUN_SEMANTICS.md)

[SDK 入口](v1.d.ts)只转出[核心类型声明](../src/core/protocol-v1.d.ts)。TypeScript 记法描述跨语言数据，不要求使用特定实现语言。对象字段及联合分支以下列声明为准，线上只传消息。宿主控制面独立于插件接口。

## 1. 值、类型与产物

[Shape、TypeDef、Value、ArtifactRef、Diagnostic 与 Result](../src/core/protocol-v1.d.ts)

- 一切字段默认必填。`?` 表示缺省，不能用 null 代替。首版内联业务值仅允许 Shape 可表达的值，保留 Json 是为了描述传输层。对象封闭，拒绝重复键、未知字段及无效 Unicode。声明的可选字段必须是已定义字段的子集。除明确的集合外，数组保序。features、dependencies、Record 的 optional 列表、after、reads、requires、permissions、supersede 为集合，生产方按 ASCII 升序排列。接收方拒绝重复或非规范顺序，不能静默改写再计算摘要。枚举值不得重复，协议偏好按给定顺序。
- Id 是区分大小写、非空的 ASCII 标识，允许字母、数字、点、下划线和短横线，首字符为字母或数字。字典键遵循同一规则，按数据键处理。共享契约用组织命名空间，端口名只在算子内唯一。类型、算子与插件版本用无前导零的三段非负整数，首版按精确版本和摘要匹配。Time 用 UTC 毫秒时间戳字符串，形如 `2026-01-01T00:00:00.000Z`。判断并发顺序用序号。
- Number 使用有限 binary64。Integer 限安全整数，UInt 还必须非负。更高精度由领域类型规定文本格式或使用产物。持续时间用整数毫秒。次数、字节、序号和栅栏一律用安全非负整数，耗尽时停止并报告，不允许回绕。
- Digest 为 `sha256:` 加 64 位小写十六进制。`H(x)` 为 RFC 8785 规范化后取 UTF-8 字节的 SHA-256。对象键按 UTF-16 码元排序，不根据地区排序或改写 Unicode。二进制内容直接对原始字节取摘要。Ref.digest 为完整定义的 H，定义自身不包含其 Ref。semantics 为版本化语义说明原始字节的摘要，说明必须可回读，含单位、坐标、精度及领域验证条件。相同 id 和版本对应不同定义时拒绝装配。
- 端口只接收一个 Value。可选输入通过省略表示。列表是明确的类型，多文件工程以不可变清单作为主产物。dependencies 是直接依赖的内容摘要集合，解析器必须能在同一授权范围内查得其记录，递归验证闭包并拒绝环。清单中的名称到内容映射由领域插件解释。变更依赖时必须更新清单本身。复制、搬迁或换服务器不改身份。
- 宿主每个授权域内用 content 查找唯一的字节长度和直接依赖集。相同字节若需要不同外部绑定，必须生成新的清单，把不同绑定写进清单内容。拒绝同一摘要绑定两份相互冲突的依赖记录。
- 项目保管字节、原生文件、缓存和访问地址。宿主在启动前核实授权及可读取性，流式核验内容摘要和长度。工作进程只拿到该次任务的局部绑定。输出先落到私有暂存区，宿主自行测量并封存。完整性检查不能替代领域验收。

## 2. 算子和提供者

[OperatorDef、PluginManifest、Offer、Need、Provider 与 Resolution](../src/core/protocol-v1.d.ts)

契约集单独装配。宿主可在没有任何提供者时理解一项需求并生成缺口。算子及类型是开放的命名空间，插件不能替换已登记定义。只有契约集中已知的类型和算子可以组成有效的图。未知定义拒绝整图，已知定义缺实现则生成能力缺口。每个 offer 只实现一个确切算子，特性是契约语义文档中定义的能力集合，要求全部满足。会改变端口含义或写入效果的差异必须定义新契约。执行参数一律走具名输入，包括种子、模型修订及明确的默认值。

| 效果 | 授权范围 | 复用和恢复 |
| --- | --- | --- |
| Compute | 仅读取固定输入，可产生私有候选输出 | 只有可复现且被宿主允许的成功结果可复用 |
| Observe | 读取授权的外部状态，可产生观测快照 | 每次重新观测。下游计算可将快照当固定输入 |
| Publish | 对单一已授权目标提交一次变更 | 禁用缓存。必须支持带条件提交及按原操作查询结果 |

Compute 和 Observe 的 commitType 为 None。Publish 必须为 Conditional。只能产出隔离副本的能力申报为 Compute，不能匹配 Publish。隔离副本合并进主修订须另找支持提交的提供者。限制针对业务副作用。计费调用、工具许可和外部服务访问另受宿主授权和用量约束。

注册时检查包与清单摘要、协议、offer 唯一性和契约引用。宿主核对探测结果与实际环境后形成 Provider，记录影响结果的工具、模型和执行条件。相同插件标识与版本必须绑定同一清单和分发包。相同身份的重复登记必须字节一致。候选匹配顺序为契约 → 特性 → 环境可用性 → 授权 → pin。无候选返回 Missing 和逐项原因。单个候选返回 Bound，多个候选返回 Choice，交项目选择并通过 Grant 固定到确切 Provider。匹配阶段仅筛选宿主允许的范围，Bound 不授予执行权限。调度器不得按发现次序选第一个。环境变化必须重新匹配。

features 只用于资格筛选，不得暗中改变运行选项。会影响输出的条件必须同时成为已声明输入或受版本控制的执行环境。provider.manifest 等于 H(PluginManifest)，packageDigest 绑定实际分发包，offerId 在清单内唯一。能力探测返回 Unknown 时不进入就绪候选。

## 3. 图、任务和授权

[Binding、Task、Plan、Proposal、Gap、Grant、ReviewRequest 与 Decision](../src/core/protocol-v1.d.ts)

- Output 边与 after 控制边共同构图。没有隐式端口、顺序或数据转换。可选输出只能直连可选输入。需要缺省策略时用显式的选择算子。读取不可变的输入引用无需申请可变资源。reads 专指外部可变资源，Compute 必须为空。仅 Publish 必须携带 target，其他效果禁止携带 target，expectedRevision 为 null 表示要求目标尚不存在。
- requires 为项目策略中定义的门禁标识。宿主为每个门禁解析实际评审对象，计算 `H({runId,taskId,gateId,policy,subjects,evidence})`，其中 evidence 取自 ReviewRequest。subjects 为有序的完整 Value 数组，包含被评修订和所有影响结论的参考条件。Decision.subject 与之完全匹配才有效。宿主生成 ReviewRequest，要求至少一项对象及审查依据。评审者逐项核对。Decision 绑定同一运行、消费者任务、门禁、策略和 subject，自己的 evidence 记录决定依据。审核插件可以给建议，宿主核实身份和独立性后才能记入决定。撤回通过新的 Reject 或 MoreEvidence 决定表达，replaces 必须指向被替代的当前决定。宿主独立推导强制门禁，禁止提案通过空 requires 或改名绕过。有效要求为强制门禁与任务附加门禁的并集，全部取得当前 Approve 才能放行。请求变化使原决定失效。决策只在所属 run 和 task 内生效。变更决定使相关旧授权失效，已生效的发布只能通过补偿处理。
- Grant.subject 按 `H({runId,task,provider,inputs,policy,decisions})` 计算，inputs 为已解析的 Value 字典，decisions 为按 gateId 排序的有效决定标识列表。Grant 限定本次尝试，发出后不得给另一尝试或续作复用。授权者验证权限清单和有效期，按 grantId 持久记录完整 Grant，同号不同内容拒绝。宿主从受信通道核实授权者和权限，普通消息里的标识不授予权限。
- budget 是维度到总额度的字典，单位由宿主的版本化策略声明。宿主预留额度再派发，记录实际消耗，拒绝无法计量或未知的必需维度。任务超时和尝试上限必须为正。提案不能改预算或授权。
- 首版允许的图变更为追加与显式替代。同一运行内 taskId 不得重新分配给其他节点。单次执行中发现缺口时用 Suspended.gap 提交需求和验收条件。宿主必须绑定实际输入、来源尝试和复现证据，形成 Gap。代理不能借此直接启动新任务。

## 4. 执行、写入与核实

[Invocation、Intent、Outcome、Reconciliation 与 Executor](../src/core/protocol-v1.d.ts)

仅 Publish 可返回 Applied，并且必须实现 reconcile。Produced 只适用于 Compute 和 Observe。发布一旦开始，未取得可验证证明的任何返回都不能推断未写入。成功输出必须满足全部必需端口且不得带 Error。插件提交的是候选结果，宿主验证后的回执才可解锁下游。

发布终答与核实都用 Published。proof 证明提交事实，output 仅在确实无法重建结果时允许缺失，此时即使提交已生效也不能放行下游。成功且没有输出端口时仍提供空 outputs 和 diagnostics。NotApplied 必须提供与本次 operationId、request 绑定的最终否定证明。Unknown 不具有否定效力。只有声明 Publish 的提供者可处理提交请求，核实授权只允许查询。

limits 为已获批的本次额度。耗用由宿主计量或向受信计量方核对。检查点与缺口证据也必须经过相同的产物通道核验。没有恢复材料可以挂起，但之后只能重新执行。

checkpoint 仅能使用 offer 声明的类型。插件返回 Suspended 表示已停止执行。对外部写入没有“暂停后接着写”的默认假设。suspend 和 cancel 只确认收到请求。执行器接受暂停后要停止并返回 Suspended，检查点可选。若提交已经生效，必须优先返回 Applied。无法中断时回复 received 为 false。宿主处理终答时以持久化的停止原因裁决。

## 5. 产物通道和进程边界

[Workspace、ExecuteRequest、ControlRequest、ReconcileRequest 与 Progress](../src/core/protocol-v1.d.ts)

宿主为受信插件准备私有工作区。启动器给出工作区根，消息只含相对位置。路径使用正斜线，拒绝空段、父目录、盘符、路径别名冲突和链接越界。每次尝试分配不同的暂存区。挂载包含授权输入及检查点的依赖闭包，只读。Executor 接收 ExecuteRequest，包含 Invocation 和本次 Workspace。workspace.attemptId 必须匹配调用，核实时必须匹配 intent.attemptId，但使用全新目录。进程内也遵循同样的访问约束。

Outcome 和 Reconciliation 的 artifacts 是新增内容记录表，按 content 唯一且升序排列。递归解析所有产物引用，包括证明、诊断和检查点。每条依赖必须在本次授权输入、直接引用的记录或新增表中有完整 ArtifactRef。缺记录、冲突、环、未授权复用和不可达的额外记录都拒绝。Mount 集合覆盖输入闭包，按 content 查找。输出主文件及依赖按 `staging/sha256/十六进制摘要` 存放，引用已有内容时仍需读取授权。宿主导入不可变存储并核验后才签发回执。核实已生效的写入时，提供者必须能从持久记录重建证明和输出，核实调用另配只读输入和独立暂存区。已生效但证据损坏时允许修复证据，禁止重新提交。私有目录和参数检查不构成隔离不可信程序的沙箱。

**本机通信绑定**　使用双向标准流，每行一个 UTF-8 JSON-RPC 2.0 对象，LF 结束。字符串中的换行需转义，禁止批量消息。标准错误仅用于诊断。宿主分配连接内唯一字符串 id，响应按 id 关联，id 与操作、尝试身份互相独立。握手上限由启动配置提供。maxFrameBytes 是含末尾 LF 的正整数字节上限，Session 选双方上限较小值。首帧必须是 hello，Hello.features 表示必要传输特性，Session 必须完整确认。首版无扩展特性，双方传空数组。无共同协议或必要特性时拒绝启动，不可静默降级。

| 方向与方法 | params | result |
| --- | --- | --- |
| 宿主 → 插件 `hello` | Hello | Session，选择宿主偏好顺序中的首个共同协议，核对清单摘要 |
| 宿主 → 插件 `probe` | `{offerId}` | Probe，只读探测，适配器取出 offerId 调用本地 probe |
| 宿主 → 插件 `execute` | ExecuteRequest | Outcome，每次尝试至多一次有效终答 |
| 宿主 → 插件 `suspend` | ControlRequest | ControlAck，要求安全停止并尽可能保留检查点 |
| 宿主 → 插件 `cancel` | ControlRequest | ControlAck，要求终止，执行中仍需响应 |
| 宿主 → 插件 `reconcile` | ReconcileRequest | Reconciliation，只查原操作 |
| 插件 → 宿主 `progress` | Progress | 无回执通知，丢失不能影响正确性 |

握手示意，协议名为 `studio.operator/1.0`。

```json
{"jsonrpc":"2.0","id":"req-1","method":"hello","params":{"protocols":["studio.operator/1.0"],"features":[],"maxFrameBytes":1048576}}
```

上例大小只是客户端报价。无副作用的调用错误使用 JSON-RPC 错误响应。解析失败、非法请求、未知方法、参数无效、内部错误分别用 -32700、-32600、-32601、-32602、-32603。不兼容握手用 -32001 并关闭连接。控制请求无法匹配活动尝试时回复 received 为 false，禁止影响其他任务。业务失败使用 Outcome。消息层错误绝不证明外部写入未发生。畸形帧、超限、丢连接或无法关联的终答隔离该连接，按尝试最后持久状态恢复。只接受与已登记进程、尝试及绑定一致的结果。首版每连接同时执行一个任务，控制调用可交错。并行通过独立工作进程实现。长驻工具的会话、交互总线和线程切换由插件代理管理，禁止依赖未声明的上次任务残留状态。

## 6. 兼容性规则

1. 传输协议主版本隔离，次版本也必须在 hello 中精确协商。新增必填字段、改变含义或打破状态不变量需要新主版本。新增可选字段或方法至少提升次版本。旧端只能收到其已协商版本的字段。
2. 插件发布版本、协议版本、类型版本和算子版本独立。新插件可以继续提供旧算子，不能重新解释旧端口。不同契约的迁移由显式转换任务完成。
3. 环境摘要须绑定影响结果的工具修订及设置。无法充分描述的执行必须标记 Variable。不可复现的执行不允许自动复用。
4. 实施跨语言适配后按同值摘要、错误响应、取消、暂停、进程中断和原操作核实逐一验收。插件接口没有直接发放授权、确认验收或修改图的入口。

## 7. 手算一次接口往返

本例只说明契约。没有注册示例插件，没有运行调度器。假设项目要求计算字符串的 UTF-8 字节数，数据为 `A山🌙`，对应 1 + 3 + 4 = 8 字节。插件声明为确定性计算，实际选择和授权由宿主完成。示例中的时限由项目指定。

下面三段语义文本分别对应输入类型、输出类型和算子。semantics 对各段原文的 UTF-8 字节取摘要，不含反引号、引号或末尾换行。

- `Unicode scalar sequence`
- `Non-negative safe integer in bytes`
- `Count UTF-8 bytes without BOM or normalization`

**契约集 ContractSet**

```json
{
  "types": [
    {
      "id": "example.text",
      "version": "1.0.0",
      "semantics": "sha256:2fc77505aa084b9696b76716411f6fc3df408cab5e5123068b2e2a3cd2d1435a",
      "storageType": "Inline",
      "shape": {
        "shapeType": "Text"
      }
    },
    {
      "id": "example.bytes",
      "version": "1.0.0",
      "semantics": "sha256:27fc66e78ddbb592b20e74af225713dbefe8d940b4184966bcf7646f86159fc8",
      "storageType": "Inline",
      "shape": {
        "shapeType": "Integer"
      }
    }
  ],
  "operators": [
    {
      "id": "example.utf8-size",
      "version": "1.0.0",
      "semantics": "sha256:002026bba79e8196fdf9a072f4007f899fe249989e01d733cd3ece31a5aeb391",
      "inputs": {
        "source": {
          "type": {
            "id": "example.text",
            "version": "1.0.0",
            "digest": "sha256:7bd4b3663044b68cfa99b710eda666b1ca0de4bcd88595ad26faf4a127473f27"
          },
          "optional": false
        }
      },
      "outputs": {
        "size": {
          "type": {
            "id": "example.bytes",
            "version": "1.0.0",
            "digest": "sha256:a1e439695d702be31bc992cd875cc7128428e362e089669e8d8e52d34d881d18"
          },
          "optional": false
        }
      },
      "effectType": "Compute"
    }
  ]
}
```

**任务 Task**　这里的 operator.digest 覆盖完整算子定义，含输入与输出类型的版本和摘要。

```json
{
  "taskId": "measure",
  "need": {
    "operator": {
      "id": "example.utf8-size",
      "version": "1.0.0",
      "digest": "sha256:ce1ec427116a32dc5d72ceb0c0f21a4b67a821f50f4ea0a84a360034fe2ac12c"
    },
    "features": []
  },
  "inputs": {
    "source": {
      "sourceType": "Value",
      "value": {
        "type": {
          "id": "example.text",
          "version": "1.0.0",
          "digest": "sha256:7bd4b3663044b68cfa99b710eda666b1ca0de4bcd88595ad26faf4a127473f27"
        },
        "storageType": "Inline",
        "value": "A山🌙"
      }
    }
  },
  "after": [],
  "reads": [],
  "requires": [],
  "maxAttempts": 1,
  "timeoutMs": 5000
}
```

**插件终答 Outcome**　宿主还须验证输出类型及数值。若插件返回字符串 `"8"`，拒绝并指向端口 `size`，不得自动转换成整数。

```json
{
  "statusType": "Produced",
  "outputs": {
    "size": {
      "type": {
        "id": "example.bytes",
        "version": "1.0.0",
        "digest": "sha256:a1e439695d702be31bc992cd875cc7128428e362e089669e8d8e52d34d881d18"
      },
      "storageType": "Inline",
      "value": 8
    }
  },
  "diagnostics": []
}
```

跨语言核对点为 `H(输入 Value) = sha256:6c79cd3a2119cb53828cd0e699d0e254d7f86db5e5effc8668fddaedc6fcfe81`。改变 taskId 或 timeoutMs 不会改变该值。若下游需要文本而非字节数，必须提供显式的转换任务。
