"""Count completed calls inside the current measurement scope only."""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps


_counts = ContextVar('botany_counts', default=None)


@contextmanager
def measure():
    """An inner scope collects its own calls and restores the outer scope on exit."""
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
