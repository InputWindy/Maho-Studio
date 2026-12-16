# 薄片网格与面上定位

从仓库根目录用 Blender Python 运行。详见[接口说明](../STRUCTURE_SHEETS.md)。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from structure.sheets import sheet
from structure.placement import attach

v,f,m = sheet(2, lambda t: 1-t, .02, segments=(12,6),
              relief=lambda t,u: .05*t*u**2, return_info=True)
front = m['front']
assert front.shape == (13,7) and np.unique(front[-1]).size == 1
np.testing.assert_array_equal(m['opposite'][front], m['back'])
# 末排收尖，取正面的一块三角面。
tri = np.asarray(v)[[front[-2,0], front[-1,0], front[-2,1]]]
p,r = attach(tri, [1/3]*3, offset=.1)
np.testing.assert_allclose(p, tri.mean(axis=0) + .1*r[:,2])
```
