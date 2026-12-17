"""Plan offline, then build on private mesh copies inside Blender."""
from families.coverage import plan_batch
from families.space import validate_recipe
from sculpt.trace import operator
from .family_spaces import PALETTES, SPACES


def _space(form):
    if type(form) is not str or form not in SPACES:
        raise ValueError(f'Unknown surface family {form!r}')
    return SPACES[form]


@operator('mat.l4.plan')
def plan(form, count, *, focus=None, allowed=None, history=None):
    """Plan a deterministic batch. The project supplies palettes and history."""
    return plan_batch(_space(form), count, focus=focus, allowed=allowed, history=history)


def _preflight(objects):
    import bpy
    from . import charts

    before = {}
    for obj in objects:
        if not isinstance(obj, bpy.types.Object) or obj.type != 'MESH':
            raise ValueError('Expected mesh objects')
        mesh = obj.data
        if mesh in before or mesh.users != 1 or not mesh.is_editable or not mesh.polygons:
            raise ValueError(f'{obj.name}: expected an independent writable mesh with faces')
        charts._size(mesh)
        before[mesh] = set(mesh.attributes.keys())
    return before


@operator('mat.l4.shade')
def shade(form, objects, palette, recipe):
    """Add point fields and return materials by object name. The caller owns slots."""
    validate_recipe(_space(form), recipe)
    if type(palette) is not str or palette not in PALETTES[form]:
        raise ValueError(f'Expected {form} palette in {PALETTES[form]}')
    if form == 'casket':
        from .casket import build
    else:
        from .rosette import build

    objects = tuple(objects)
    before = _preflight(objects)
    try:
        return build(objects, palette, recipe)
    except Exception:
        # L3 bind owns material rollback. L4 owns attributes across the whole assembly.
        for mesh, names in before.items():
            for name in set(mesh.attributes.keys()) - names:
                mesh.attributes.remove(mesh.attributes[name])
        raise
