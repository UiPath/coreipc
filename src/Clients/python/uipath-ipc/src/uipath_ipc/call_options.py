"""Ambient options for outgoing IPC calls.

The caller-side counterpart of the server's ``IpcContext``: it lets a contract that takes no
``Message`` parameter still carry a per-call deadline, so a POCO contract needs no transport
type in its signature.
"""

from __future__ import annotations

import contextlib
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Iterator

__all__ = ["IpcCallOptions"]


@dataclass(frozen=True)
class IpcCallOptions:
    """Options applied to every call made on the current context."""

    #: Seconds before the caller gives up; negative means no timeout (see ``INFINITE_REQUEST_TIMEOUT``),
    #: as for ``Message.request_timeout``. None, the default, or 0 sets no deadline: calls use the client's
    #: own timeout, even inside an outer ``push``. Build on ``current()`` with ``dataclasses.replace`` to keep it.
    request_timeout: float | None = None

    @staticmethod
    def current() -> IpcCallOptions:
        """The options in force on this context. Never None: outside any scope they are empty,
        so ``dataclasses.replace(IpcCallOptions.current(), ...)`` changes only what it names."""
        return _current.get()

    @staticmethod
    @contextlib.contextmanager
    def push(options: IpcCallOptions) -> Iterator[IpcCallOptions]:
        """Make ``options`` the current ones for the block.

        Nests: the previous options are restored on exit. An explicit ``Message`` argument still wins.
        """
        token = _current.set(options)
        try:
            yield options
        finally:
            _current.reset(token)


_current: ContextVar[IpcCallOptions] = ContextVar(
    "uipath_ipc_call_options", default=IpcCallOptions()
)
