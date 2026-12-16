# L3 参数空间设计单

**设计原型时同时设计同族能怎样变化。** 主美先确定用途、视觉语言、不可动的边界和什么差异足以算新品。造型者在 [L3 构件制作](COMPONENT_OPERATORS.md) 时交付原型和设计单。参考参数化 CAD 零件族，以形状文法描述父件与附件的关系，用有限域约束排除不能成立的组合。按单因素覆盖选取代表件，包含每一轴的端点和中间档。项目保存风格、实际选件、原生工程、图像、失败和审片记录。

## 从原型到批产

1. 在原型上标出固定尺度、接口、轮廓和可变化的结构。给每个参数写明值域和作用，写清改一处后哪些位置、间距、连接要一起重算。不同族自行定义新品判据。例如圆窗看主瓣数和主孔轮廓，其他族不能照搬。整体缩放或改名不构成新品。
2. 在同一设计单列出禁配和完整代表配方。先验单，再做代表件。对容易相互挤占的极端组合另加试件。逐件独立重开，检查实际装配，主美看正反面与局部，判断剪影是否可辨、保留项是否成立。出现失真或碰撞，回到原型修订联动、调整值域或明确禁配，保留反例并重验。
3. 经独立复核、主美认可和[专项复盘获准](../SPECIALTY_DEVELOPMENT.md)后，才能把稳定的联动提炼为 [L4 族算子](FAMILY_OPERATORS.md)。沿用同一份设计单校验输入。宿主锁定设计单和实现修订，给定配方可直接执行，选参模型只提出数据。批次先核对请求数量与差异，再生成、重开、逐件审片和[归档](../ASSET_PRODUCTION_PIPELINE.md)。

## 可执行约定

设计单是插件内可直接序列化的字典。修改族的参数语义、联动或验收边界时更新修订，项目保留原版用于重放。无须改动调度契约或冻结 IR。

|字段|含义|
|---|---|
|`version`|设计单的正整数修订号。|
|`preserve`|非空文本列表，列明所有配方都要保留的特征。|
|`axes`|轴名到非空值列表的映射。每轴使用互异的整数或互异的非空字符串，按设计顺序排列。|
|`couplings`|非空文本列表，说明造型者要实现的联动。几何效果仍须回读与审片。|
|`distinctBy`|非空轴名列表。批次内这些轴取值组成的元组必须唯一。|
|`forbidden`|禁配列表。每条是非空部分配方，条内所有字段同时命中就淘汰。多条取并集。例如 `[{"rows":3,"rim":"thin"}]` 只禁三层与薄边同时出现。|
|`representatives`|完整合法配方列表。每个轴值至少出现一次，不保证两两或更高阶组合覆盖。|

在模块路径包含 `plugins/blender` 的环境使用。校验失败抛出 `ValueError`，不会补默认值、容忍额外字段或转换类型。代表件覆盖检查用于原型试制，成批新品另用 `validate_batch` 检查差异。

```python
from families.dial_space import DIAL_SPACE
from families.space import count_recipes, iter_recipes, validate_batch, validate_recipe, validate_space

validate_space(DIAL_SPACE)
samples = DIAL_SPACE['representatives']
validate_batch(DIAL_SPACE, samples)
validate_recipe(DIAL_SPACE, samples[0])
assert count_recipes(DIAL_SPACE) == 540
keys = DIAL_SPACE['distinctBy']
assert len({tuple(r[k] for k in keys) for r in iter_recipes(DIAL_SPACE)}) == 20
```

## 圆窗的五轴

[`DIAL_SPACE`](../../plugins/blender/families/dial_space.py) 保存值域和五件代表配方。固定外径和双面雕边，主瓣数 `petals` 决定扇区角距，主孔 `motif` 可选尖拱长矛、圆润莲瓣、曲线火焰或折线菱形。`heart` 在星芒、镂空圆心和放射太阳之间选择。`accent` 选择反插小滴孔、小圆孔或留空。`fullness` 从 1 到 3 依次加宽主孔。

五轴共有 5 × 4 × 3 × 3 × 3 = **540 个合法配方**。按 `petals` 与 `motif` 的组合判重，单批最多 **20 种主剪影组合**。五件代表配方覆盖每轴的所有取值，最密瓣同时试饱满宽度与滴孔。覆盖说明参数被选到，不能推导造型都成立。分列报告配方容量、实际生成数、技术检查通过数、主美审片数与获准件数。
