"""Blender shader construction and offline family planning."""

__all__ = ['Graph']


def __getattr__(name):
    if name == 'Graph':
        from .graph import Graph
        return Graph
    raise AttributeError(name)
