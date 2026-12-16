# 沿线变截面与挂接

从仓库根目录用 Blender Python 运行。详见[接口说明](../COMPONENT_CURVES.md)。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from components.curves import curve_member, sample_curve
from structure.paths import path_anchors, branch, sweep

controls = [(0,0,0), (0,0,1), (0,1,2), (0,1,3)]
base = dict(steps=16, samplingType='arcLength')
path = sample_curve(controls, **base)
profile = [(-1,-1), (1,-1), (1,1), (-1,1)]
v,f,m = curve_member(controls, width=[(0,.4),(1,.2)], height=.1,
                     profile=profile, normal=(1,0,0), twist=.3,
                     return_info=True, **base)
# 投影到扭后截面，核实首环的实际宽高。
ring = np.asarray(v)[m['rings'][0]] - path[0]
xy = ring @ m['frames'][0,:,:2]
np.testing.assert_allclose(np.ptp(xy, axis=0), [.4,.1])
# 沿原路径重新取标架，不继承构件的扭转。
opts = dict(at=.5, normal=(1,0,0), inclination=np.pi/2)
p,r = path_anchors(path, **opts)
arm = branch(path, [(0,0,0),(0,0,1)], **opts)
np.testing.assert_allclose(arm[1], p[0] + r[0,:,2])
part = sweep(arm, .03, segments=8)
```
