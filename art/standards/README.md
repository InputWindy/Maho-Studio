# 美术标准资产

[离线图册](index.html) · [浮空岛原图](plates/Island.png) · [原生集合](native/) · [版本及摘要](catalog.json)

本目录收录制作人选定的七类基准。图版负责说明取舍，原生集合用于本地取件。图中其他物件、早期试制版和同系列之外的作品不随图版获得单件准入。

## 取用

使用 Blender 4.5.13 LTS。通过文件菜单的「追加」选择下列文件，再选 Collection 下的同名集合。静物以原点为落点，场景拆件保留原位置，追加后可用小键盘句点聚焦所选物体。文件按原生库写出，直接打开时 Blender 可能提示 Library file。已经核对实际载入的场景和集合。星潮、子午六件只含单件，不附摄影棚。其余五件含相机，可用 Cycles 复拍。改动请另存为项目副本。

在 Studio 中用 C16 扫描本目录下的 native 子目录。每份母件附有同名 asset.json 和 license.json。集合内贴图已经打包。沿用 LocalPrototype，用于本地美术原型。此次准入不授予训练、公开分发或商业使用权。

## 01　静物

| 单件 | 取用 | 重点 |
| --- | --- | --- |
| [星潮 · 引星](plates/Needle.png) | [Needle](native/Needle.blend) | 窄长梯窗与细分玻璃 |
| [星潮 · 双潮](plates/Tides.png) | [Tides](native/Tides.blend) | 双联窗的透光层次 |
| [星潮 · 曜轮](plates/Orrery.png) | [Orrery](native/Orrery.blend) | 圆窗与下部尖拱的比例 |
| [星潮 · 潮痕](plates/Relic.png) | [Relic](native/Relic.blend) | 残框、裂口和侵入窗格的藤蔓 |
| [子午航箱](plates/Coffer.png) | [Coffer](native/Coffer.blend) | 木面、包角与金属扣 |
| [子午星衡](plates/Balance.png) | [Balance](native/Balance.blend) | 修订 2，十二颗银星贴合砝码棱面 |
| [蓝色有三种重量](plates/Glass.png) | [色材简报](glass.md) | 天海、透光玻璃与吸光深蓝织物 |
| [遗迹石门和石柱](plates/Choir.png) · [石板路](plates/Steps.png) | [Choir](native/Choir.blend) | 原版的两层拱、东西立柱、残柱和石阶，共六个网格 |

星潮四窗的窗台底面中心为原点，正面朝 −Y。子午两件以底座中心为原点，星衡正面朝 +X。遗迹保留同一坐标系，石板路为 Pilgrim steps。旗帜、悬藤和侧窗实例未随遗迹拆出。

## 02　植被

[天穹常春藤 A4](plates/Skyvein.png) · [Skyvein](native/Skyvein.blend)

以单叶的回抱叶肩、叶尖厚度和两面叶脉为准。保留独立标本、一百片共享网格的叶子和枝条曲线。face 看单叶，vine 看整株。三档网格供离线选用。

## 03　山体

[银脊山](plates/Silvergneiss.png) · [Silvergneiss](native/Silvergneiss.blend)

只取 Westwind · summit teeth 主峰网格及其材质，共 1,793,670 个顶点。argent 看峰线，incision 看近景断面。山下花坡、岛根、其他山体和云层未随件收录。

## 04　水体

[透明蓝水](plates/Azurite.png) · [近岸白沫](plates/Foam.png) · [Azurite](native/Azurite.blend)

采用蓝晶湾 D2 静态水体。保留封闭水体、四组接触海床与礁岸、岸距和水下光纹数据图。glass 看折射，breaker 看碎泡。海底焦散跟随受光面，白沫沿交线聚散，水面高光随视角变化。移动礁石、改变海平面或波形后需要重算岸距。仅复制水面会把白沫留在原处。

## 05　云

[绘制云片独立复拍](plates/Windward.png) · [Windward](native/Windward.blend)

只收录浮空岛原版的碧蓝幻想式日式 JRPG 绘制云片。七层共 77 张透明四边形，使用 Peaks 和 Tides 两张原创图集。云片固定在世界空间，适用于远景。背面、近距离穿云和改光需要另审。体积云和风暴云未收录。

## 06　整体组合

[浮空岛原图 · 2880 × 1920](plates/Island.png)

以制作人提供的 PNG 原文件为准。对照峰线、拱门、湖岸、瀑口、岛底及天空的层次。原图的准入不扩展至其他浮空岛版本。

## 07　母材质族

[描边与排线图版](plates/Quill.png) · [完整节点和合成器](native/Choir.blend)

直接打开 Choir，以 crest 机位复拍。石材从 Pale ashlar 的 Mineral palette 和 Wash and quill 入手。另有岩面、草坡、树皮、冠层、叶、花、湖面和水帘的节点组。共九个节点组，代表材质和贴图随库保存。

场景中保留十个 AOV 和 102 个合成节点。勾线依赖覆盖、距离、法线和分区遮罩。跨项目复用时保留场景、视图层、材质 AOV 输出和合成链。只追加几何不会得到成片描边。按 F12 检查暖色亮面、蓝紫阴影、随距离收细的轮廓和断续斜排线。

## 来源与核验

馆内条目与《晴羽 · 云根浮屿》全岛版按原件摘要定位。原图字节保持不变。其他图版移除文件路径、时间等附加元数据，保留图像数据。云片图由拆分后的集合独立复拍。原件与取用副本摘要分开记录，清单中的来源路径用于追溯，无须连接原馆。

已独立重开 11 份母件，比对集合对象、父级、世界变换、网格坐标、面拓扑及材质槽，核对内嵌依赖。美术准入不代表实时渲染、动态切换或引擎性能通过验收。

[岩壁贴图归属](credits.md) · [六张贴图的来源与摘要](scans.json)
