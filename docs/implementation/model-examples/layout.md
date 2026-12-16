# 分层、切角与环形装配

从仓库根目录用 Blender Python 运行。详见[接口说明](../COMPONENT_SOLIDS.md)。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from components.solids import section_body
from components.layout import place_parts
from components.common import batch_meshes, bead_profile
from structure.sheets import radial
from sculpt.forms import revolve

xy = [(-1,-1),(1,-1),(1,1),(-1,1)]
layers = [dict(z=0), dict(z=1, scale=.8, offset=(.1,0), slope=(.1,0))]
piece = section_body(xy, layers, cut=.1)
p,r = radial([dict(count=3, radius=3, elevation=.2)])
v,f,m = place_parts(p, r, piece, ids=['a','b','c'], return_info=True)
start,end = m['parts'][1]['vertices']
np.testing.assert_allclose(v[start:end], np.asarray(piece[0]) @ r[1].T + p[1])
center = revolve(bead_profile(.5,.4))
result = batch_meshes([(v,f), center], ids=['outer','center'])
```
