# OW03 依赖工单 · C25 远离原点的放样精度

状态为待共享插件修复。复核基线为 Studio 315bc02 和 Blender 4.5.13 LTS。消费者包括路线、堤岸与沿曲线建模。共享能力应独立变更，本应用保持原始坐标、路径密度、截面与验收标准。

## 独立复现

用 [C25 公开入口](../../../plugins/blender/sweep/index.mjs) 的 planCurveSweep 和 executeCurveSweep，按[使用说明](USAGE.md)分别绑定独立的空输出位置与同一可执行文件。无需原画、项目文件或业务插件。下例分别取 y 为 0、200、1000，单位为米。除平移外保持所有输入相同。

```js
function straightSpan(y) {
  return {
    curveId: 'translation', unitSystem: 'METRIC', scaleLength: 1,
    path: { pathType: 'Polyline', closed: false, points: [[0,y,0], [10,y,0]] },
    profile: {
      origin: [0,0], closed: true,
      points: [[-1.725,0], [1.725,0], [1.725,-0.5], [-1.725,-0.5]]
    },
    frameModeType: 'ZUpConstrained'
  };
}
```

| Y 平移（米） | 预检 | 原生回读的最大截面边长误差（微米） | 结果 |
| ---: | --- | ---: | --- |
| 0 | Planned | 0.04768 | Verified |
| 200 | Planned | 12.20703 | SweepProfileDeviationExceeded |
| 1000 | Planned | 48.82813 | SweepProfileDeviationExceeded |

三次实测值逐一等于 `Math.abs(Math.fround(y + 1.725) - Math.fround(y - 1.725) - 3.45)`。这是直线案例的诊断式，不能替代实际验收。

## 证据与影响

1. [数值内核](../../../plugins/blender/sweep/math_kernel.mjs)用双精度预检。默认截面误差限为 10 微米。[构建脚本](../../../plugins/blender/sweep/scripts/build_sweep.py)在 ring_vertices 内将中心与基向量转为 mathutils.Vector，再以世界坐标相加。上述三例按双精度重算边长误差均低于 0.000001 微米。
2. 独立进程逐点对比构建时相同向量运算与重开后的网格。三个平移样本及六条真实路径的顶点差均为零。偏差在构造向量时已出现。仅换导出格式或重开工具不能消除该误差。
3. [回读脚本](../../../plugins/blender/sweep/scripts/readback_sweep.py)从 vertex.co 拟合截面中心并检查半径和边长，取二者最大值。真实路径中五条未通过，其中部分由半径误差触发。只修正边长检查不能解决问题。对象引入局部原点后，若继续用原始局部坐标对照世界声明，将导致错误结论。

## 设计与退出条件

- 采用局部坐标表达和高精度空间变换。区分对象内几何误差与世界空间定位误差。建立可解释的存储精度预算。超出单个局部坐标范围时，明确分块、接缝、控制点标识、材质和沿线构件的归属。评估已有单网格读者和计划摘要的兼容性，涉及公开契约时先决定版本。
- 构建前判断原生表示能否承载需求。确实不可表示的输入须返回明确原因和受影响范围。上表三例均应支持，不能一律拒绝。保留相同世界位置及现有精度门限，禁止放宽断言、减少采样、在业务侧平移或用计划值替代回读。
- 独立回读根据真实对象变换恢复世界空间，验证控制曲线、截面半径、边长、总长、帧、沿线放置与跨块连续性。检查非零原点、旋转、多轴正负平移、长斜坡及闭合回路。篡改变换、错移分块或破坏截面必须失败。
- 复跑三组最小样本、六条历史路径与独立新来源，保留正反证据和全套回归。未通过的输出不得进入装配、可通行性或视觉验收。
