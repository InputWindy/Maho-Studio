# 用 L4 调整长镜的分度与仰角

从仓库根目录用 Blender Python 运行。保持三脚架和整体尺度不变，把 `count` 和 `shape` 从一档调到三档。通过独立壳体数核对方位刻度，再从镜筒两端的环心测量仰角。

```python
import sys
sys.path.insert(0, "plugins/blender")
import numpy as np
from components.inspection import check_assembly
from families import contract

def telescope(count, shape):
    parts = {}
    def put(name, vertices, faces, smooth=True):
        parts[name] = (vertices, faces)
    contract.emit(put, 'instruments', 'telescope', count, shape, scale=1)
    return parts

def graduations(parts):
    report = check_assembly({'ticks': parts['Azimuth ticks']})
    return len(report['shells'])

def pitch(parts):
    rear = parts['Barrel lip 0'][0].mean(axis=0)
    front = parts['Barrel lip 11'][0].mean(axis=0)
    x, y, z = front - rear
    return np.degrees(np.arctan2(z, np.hypot(x, y)))

low, high = telescope(1, 1), telescope(3, 3)
assert (graduations(low), graduations(high)) == (48, 96)
np.testing.assert_allclose([pitch(low), pitch(high)], [8, 32])
np.testing.assert_array_equal(low['Leg 0'][0], high['Leg 0'][0])
```
