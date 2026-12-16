# 原画空间规划 · 本地使用

在 Studio 根目录用 Node 24 运行。命令只读输入，每次写到新的输出目录。示例用的文件名和路线 ID 可替换，所有示例目录的父目录需已存在。无需安装依赖，规划阶段不启动 Blender、模型或引擎。插件处理的是**带图像依据的显式意图**。标注和空间设计由主创或上游提供者完成，不能把单幅画的推断当成实测三维几何。

## 准备与审阅

```powershell
$cli = 'plugins/concept-to-open-world/cli.mjs'
node $cli inspect --image reference.png
node $cli plan --image reference.png --intent intent.json --out review-01
```

inspect 返回 sha256、width、height。使用静态 PNG，最大 128 MiB，解压扫描行上限 512 MiB。项目意图的 [完整结构](PLANNING.md) 以 1 为版本。从已核准的图像记录取得 imageSha256。换图时必须重新检查标注。不要编写自动将旧图摘要替换为新图摘要的脚本。

下面是两点跨区的最小结构示例。画面位置与三维点仅说明字段，使用时请按实际目标重做。把尖括号内的提示替换为 inspect 返回的完整摘要后才是有效输入。

```json
{
  "version": 1,
  "title": "岸边步道",
  "imageSha256": "<带 sha256 前缀的实际摘要>",
  "usageType": "LocalReview",
  "basis": "平面米制点取自项目测量，画面构图由主创标注",
  "upAxis": "Z",
  "regions": [
    { "id": "bank", "label": "岸边", "protected": false, "requiredAssetIds": [] },
    { "id": "pier", "label": "码头", "protected": true, "requiredAssetIds": [] }
  ],
  "anchors": [
    { "id": "entry", "label": "入口", "regionId": "bank", "uv": [0.3,0.8], "positionMeters": [0,0,0], "evidenceType": "Visible", "note": "左侧落脚处" },
    { "id": "tip", "label": "尽端", "regionId": "pier", "uv": null, "positionMeters": [6,8,0], "evidenceType": "Inferred", "note": "设计点，画面未证实" }
  ],
  "sightlines": [{ "regionId": "bank", "anchorId": "tip" }],
  "links": [{ "id": "span", "from": "entry", "to": "tip", "bidirectional": true, "widthMeters": 2 }],
  "routes": [{ "id": "walk", "label": "沿岸行走", "anchorIds": ["entry","tip"] }],
  "assets": []
}
```

plan 返回 0 表示结构完整的候选，1 表示已输出待补信息，2 表示错误。读取 plan.json 中的 issues，再离线打开 review.html。点击原画编号切换对应区域，开关标注查看构图，展开路线查看跨区每段长度。页面内嵌原图，使用范围与原件相同。摘要只验证内容，不能证明权利、签名或发布许可。

## 交接一段可独立制作的路线

把 C25 截面另存为 profile.json。横向相对原点跨度须等于各段声明宽度，截面点和原点都以米计。

```json
{"points":[[-1,0],[1,0],[1,-0.2],[-1,-0.2]],"origin":[0,0],"closed":true}
```

从已审阅计划或宿主封存记录取出 revisionDigest，保存在调用方，防止执行前被替换。以下命令要求将占位符换成该值。

```powershell
$revision = '<选中的计划摘要>'
node $cli route --image reference.png --plan review-01/plan.json --revision $revision --route walk --profile profile.json --out route-01
```

route 返回 0 后，route-input.json 内有具体 sweepPlan、路线 ID、原图摘要、用途和计划摘要。它不会写入任何场景，不能替代写集授权。世界含其他未知项时仍可独立检查已明确的路线。**截面单独输入，计划摘要不包含截面。** 宿主须另行绑定截面与 C25 planDigest，核实后方可执行。输入支持定宽开放折线，拒绝近似变宽、未知宽度、缺失连接和重合端点。

## 已有项目宿主怎样调用

在应用宿主分别导入两个插件。下例只执行数值预检。在仓库根目录用 Node 模块模式运行，输入为刚才的交付文件。

```js
import { readFileSync } from 'node:fs';
import { planCurveSweep } from './plugins/blender/sweep/index.mjs';

const input = JSON.parse(readFileSync('route-01/route-input.json', 'utf8'));
const result = planCurveSweep(input.sweepPlan);
console.log(result.statusType, result.planDigest, result.totals, result.diagnostics);
```

宿主核对批准范围、完整参数摘要及工具身份后，可将同一份 sweepPlan 作为 plan，配合全新 outputDirectory 和已绑定的 blenderPath 调用 C25 的 executeCurveSweep。检查 Produced、独立回读 Verified、实际文件摘要、单位、坐标轴与误差。输出原生候选含可编辑控制曲线和放样网格，未证明两者存在自动重建关联。切勿把路线几何视为最终桥梁美术或通行证明。

## 复核

```powershell
node --test "test/features/concept-to-open-world/*.test.mjs"
npm run check
npm test
```

前两条用于定位问题。全量和跨工具验收按仓库规则绑定批准的 Blender。在生产任务外保留独立程序校验和艺术复核。
