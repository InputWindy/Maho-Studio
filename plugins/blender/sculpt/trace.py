"""Isolate sculpt measurements from concurrent botany calls in a mixed recipe."""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps


_counts = ContextVar('sculpt_counts', default=None)


@contextmanager
def measure():
    """Collect completed calls in this scope, restoring the parent even on failure."""
    counts = {}
    token = _counts.set(counts)
    try:
        yield counts
    finally:
        _counts.reset(token)


def operator(name):
    def decorate(function):
        @wraps(function)
        def recorded(*args, **kwargs):
            result = function(*args, **kwargs)
            counts = _counts.get()
            if counts is not None:
                counts[name] = counts.get(name, 0) + 1
            return result
        return recorded
    return decorate
