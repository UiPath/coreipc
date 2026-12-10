"""Ambient call options: a POCO contract can still carry a per-call deadline."""

import asyncio
from dataclasses import replace

import pytest

from uipath_ipc import IpcCallOptions


def test_empty_outside_any_scope():
    assert IpcCallOptions.current() == IpcCallOptions()


def test_push_sets_and_restores_and_nests():
    with IpcCallOptions.push(IpcCallOptions(request_timeout=7)):
        assert IpcCallOptions.current() == IpcCallOptions(request_timeout=7)
        with IpcCallOptions.push(replace(IpcCallOptions.current(), request_timeout=3)):
            assert IpcCallOptions.current() == IpcCallOptions(request_timeout=3)
        assert IpcCallOptions.current() == IpcCallOptions(request_timeout=7)
    assert IpcCallOptions.current() == IpcCallOptions()


def test_push_restores_on_error():
    with pytest.raises(RuntimeError):
        with IpcCallOptions.push(IpcCallOptions(request_timeout=5)):
            raise RuntimeError("boom")
    assert IpcCallOptions.current() == IpcCallOptions()


async def test_does_not_leak_into_a_sibling_task():
    seen: list[object] = []

    async def sibling() -> None:
        seen.append(IpcCallOptions.current())

    with IpcCallOptions.push(IpcCallOptions(request_timeout=9)):
        # A task created inside the scope copies the context...
        inside = asyncio.create_task(sibling())
        await inside
    # ...one created outside it does not.
    await asyncio.create_task(sibling())

    assert seen[0] == IpcCallOptions(request_timeout=9)
    assert seen[1] == IpcCallOptions()
