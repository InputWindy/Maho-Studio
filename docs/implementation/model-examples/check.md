# 成套筛选与独立检查

从仓库根目录用 Blender Python 运行。详见[接口说明](../COMPONENT_INSPECTION.md)。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from sculpt.forms import extrude
from structure.placement import avoid_sets
from components.inspection import check_assembly

def cube(x):
    base = np.array([(0,0,0),(1,0,0),(1,1,0),(0,1,0)])
    return extrude(base + x, (0,0,1))

fixed = {'a':cube(0)}
options = [{'b':cube(.5)}, {'b':cube(2)}]
choice = avoid_sets([options], fixed=fixed)['choices'][0]
assert choice == 1
pair = [('a','b')]
apart = check_assembly(fixed | options[choice], forbidden=pair)
assert apart['ok'] and len(apart['components']) == 2
joined = check_assembly(fixed | options[0], required=pair, supports=['a'])
assert joined['ok'] and joined['contacts']
```
