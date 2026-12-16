# 分环放样、扭转与掩码位移

从仓库根目录用 Blender Python 运行。详见[接口说明](../SCULPT_FIELDS.md)。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from components.common import ellipse_profile
from sculpt.forms import loft
from sculpt.deform import twist
from sculpt.fields import falloff, ridge, wave, displace

xy = ellipse_profile(1,.6,16)
rings = [np.column_stack((xy, np.full(len(xy), z))) for z in np.linspace(0,2,9)]
v,f = loft(rings)
p = twist(v, .5, region=(0,2))
z = p[:,2]
mask = falloff(z, 0, .5)
amount = wave(np.pi*z, .1, envelope=ridge(z-1,.7))
q = displace(p, (1,0,0), amount, mask)
np.testing.assert_allclose(q[:16], rings[0])
```
