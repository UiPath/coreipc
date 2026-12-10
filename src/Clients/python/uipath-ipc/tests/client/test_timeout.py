"""Tests for client-side request timeouts."""

from __future__ import annotations

import asyncio
import json
import struct
from abc import ABC, abstractmethod

import pytest

from uipath_ipc import IpcCallOptions, IpcClient, Message, ipc_cancellable
from uipath_ipc.transport.base import ClientTransport
from uipath_ipc.wire import CancellationRequest, MessageType, Response


class _BufferWriter:
    def __init__(self) -> None:
        self.buffer = bytearray()

    def write(self, data: bytes) -> None:
        self.buffer.extend(data)

    async def drain(self) -> None:
        pass

    def close(self) -> None:
        pass

    async def wait_closed(self) -> None:
        pass


class _FakeTransport(ClientTransport):
    def __init__(self) -> None:
        self.reader = asyncio.StreamReader()
        self.writer = _BufferWriter()

    async def connect(self):  # type: ignore[override]
        return self.reader, self.writer  # type: ignore[return-value]


def _response_frame(resp: Response) -> bytes:
    payload = resp.to_json().encode("utf-8")
    return struct.pack("<Bi", int(MessageType.RESPONSE), len(payload)) + payload


def _split_frames(buf: bytes) -> list[tuple[int, bytes]]:
    out = []
    i = 0
    while i + 5 <= len(buf):
        msg_type = buf[i]
        length = int.from_bytes(buf[i + 1 : i + 5], "little", signed=True)
        i += 5
        out.append((msg_type, bytes(buf[i : i + length])))
        i += length
    return out


class IComputingService(ABC):
    # @ipc_cancellable so a client-side timeout forwards a CancellationRequest
    # (the cancellation tests below rely on it); AddFloats is left unmarked.
    @ipc_cancellable
    @abstractmethod
    async def Wait(self, duration: float) -> bool: ...

    @abstractmethod
    async def AddFloats(self, x: float, y: float) -> float: ...


# --- happy path ----------------------------------------------------------

async def _await_first_frame(t, ticks: int = 200) -> None:
    """Yield until the request frame has actually been written.

    A single ``sleep(0)`` is enough on a fast machine and not on a CI agent; the
    sibling test below already polls for the same reason.
    """
    for _ in range(ticks):
        await asyncio.sleep(0)
        if _split_frames(bytes(t.writer.buffer)):
            return
    raise AssertionError("no frame was written")


class IMessageService(ABC):
    @abstractmethod
    async def Ping(self, message: Message) -> str: ...


async def test_request_timeout_raises_timeout_error() -> None:
    t = _FakeTransport()
    async with IpcClient(t, request_timeout=0.05) as client:
        svc = client.get_proxy(IComputingService)
        start = asyncio.get_running_loop().time()
        with pytest.raises(asyncio.TimeoutError):
            await svc.Wait(10.0)  # response never arrives → times out
        # Upper bound: the deadline fired promptly (not "eventually" for the
        # wrong reason on a slow runner). Generous margin to stay non-flaky.
        assert asyncio.get_running_loop().time() - start < 2.0


async def test_timeout_sends_cancellation_to_server() -> None:
    t = _FakeTransport()
    async with IpcClient(t, request_timeout=0.05) as client:
        svc = client.get_proxy(IComputingService)
        with pytest.raises(asyncio.TimeoutError):
            await svc.Wait(10.0)

        # Allow the fire-and-forget cancellation task to run
        for _ in range(20):
            await asyncio.sleep(0)
            if len(_split_frames(bytes(t.writer.buffer))) >= 2:
                break

        frames = _split_frames(bytes(t.writer.buffer))
        # Frame 0 is the original Request, frame 1 should be the cancellation
        assert len(frames) == 2
        assert frames[0][0] == int(MessageType.REQUEST)
        assert frames[1][0] == int(MessageType.CANCELLATION_REQUEST)
        cancel = CancellationRequest.from_json(frames[1][1].decode("utf-8"))
        assert cancel.request_id == "1"


async def test_client_wide_timeout_does_not_ride_the_wire() -> None:
    """The client-wide request_timeout is a LOCAL await deadline only; it must
    NOT be serialized as Request.TimeoutInSeconds. Mirrors .NET
    ServiceClient.Invoke, where the wire carries `messageTimeout` (0 == "use
    the server default") and the client-wide `clientTimeout` stays local —
    only an explicit per-call Message timeout rides the wire. Sending the
    client's SLA on the wire would silently impose it as the server's
    processing/cancellation deadline."""
    t = _FakeTransport()
    async with IpcClient(t, request_timeout=2.5) as client:
        svc = client.get_proxy(IComputingService)
        task = asyncio.create_task(svc.AddFloats(1.0, 2.0))
        # Poll: on 3.10/3.11 asyncio.wait_for schedules the wrapped coroutine
        # a turn later than on 3.12+, so one sleep(0) isn't enough.
        for _ in range(50):
            await asyncio.sleep(0)
            if _split_frames(bytes(t.writer.buffer)):
                break

        frames = _split_frames(bytes(t.writer.buffer))
        req_payload = json.loads(frames[0][1].decode("utf-8"))
        assert req_payload["TimeoutInSeconds"] == 0  # server default, NOT 2.5

        # Tidy up
        t.reader.feed_data(_response_frame(Response(request_id="1", data="3.0")))
        await asyncio.wait_for(task, timeout=1.0)


async def test_no_timeout_default_waits_indefinitely() -> None:
    """Without request_timeout set, a slow response simply isn't timed out
    by the client. We verify by polling briefly that the call is still pending."""
    t = _FakeTransport()
    async with IpcClient(t) as client:
        svc = client.get_proxy(IComputingService)
        task = asyncio.create_task(svc.AddFloats(1.0, 2.0))
        await asyncio.sleep(0.05)
        assert not task.done()

        # Resolve so the test exits cleanly
        t.reader.feed_data(_response_frame(Response(request_id="1", data="3.0")))
        await asyncio.wait_for(task, timeout=1.0)


async def test_request_timeout_in_seconds_field_is_zero_by_default() -> None:
    """No client-side timeout sends ``TimeoutInSeconds: 0`` on the wire.

    The .NET Request.TimeoutInSeconds is a non-nullable double, with 0 as the
    sentinel for 'no timeout, use the server's default'. Emitting null would
    make the .NET-side Newtonsoft.Json deserializer reject the whole request.
    """
    t = _FakeTransport()
    async with IpcClient(t) as client:
        svc = client.get_proxy(IComputingService)
        task = asyncio.create_task(svc.AddFloats(1.0, 2.0))
        await asyncio.sleep(0)

        frames = _split_frames(bytes(t.writer.buffer))
        req_payload = json.loads(frames[0][1].decode("utf-8"))
        assert req_payload["TimeoutInSeconds"] == 0

        # Tidy up
        t.reader.feed_data(_response_frame(Response(request_id="1", data="3.0")))
        await asyncio.wait_for(task, timeout=1.0)


async def test_negative_client_wide_timeout_is_local_and_unbounded() -> None:
    """A negative client-wide request_timeout is a LOCAL deadline that imposes
    no instant cutoff (non-positive => unbounded, never wait_for(<negative>))
    and — like any client-wide timeout — does NOT ride the wire. (A per-call
    negative Message timeout, which DOES ride the wire, is clamped to the
    -0.001 infinite sentinel; see test_ipc_client.)"""
    t = _FakeTransport()
    async with IpcClient(t, request_timeout=-5.0) as client:
        svc = client.get_proxy(IComputingService)
        task = asyncio.create_task(svc.AddFloats(1.0, 2.0))
        for _ in range(50):
            await asyncio.sleep(0)
            if _split_frames(bytes(t.writer.buffer)):
                break

        frames = _split_frames(bytes(t.writer.buffer))
        req_payload = json.loads(frames[0][1].decode("utf-8"))
        assert req_payload["TimeoutInSeconds"] == 0  # client-wide never on the wire
        assert not task.done()  # negative => unbounded local, not an instant timeout

        # Tidy up
        t.reader.feed_data(_response_frame(Response(request_id="1", data="3.0")))
        await asyncio.wait_for(task, timeout=1.0)


async def test_ambient_call_options_ride_the_wire_on_a_poco_contract() -> None:
    """A contract with no Message parameter still gets a per-call deadline."""
    t = _FakeTransport()
    async with IpcClient(t) as client:
        svc = client.get_proxy(IComputingService)
        with IpcCallOptions.push(IpcCallOptions(request_timeout=12.5)):
            task = asyncio.create_task(svc.AddFloats(1.0, 2.0))
            await _await_first_frame(t)

        frames = _split_frames(bytes(t.writer.buffer))
        req_payload = json.loads(frames[0][1].decode("utf-8"))
        assert req_payload["TimeoutInSeconds"] == 12.5

        t.reader.feed_data(_response_frame(Response(request_id="1", data="3.0")))
        await asyncio.wait_for(task, timeout=1.0)


async def test_an_explicit_message_still_beats_the_ambient() -> None:
    t = _FakeTransport()
    async with IpcClient(t) as client:
        svc = client.get_proxy(IMessageService)
        with IpcCallOptions.push(IpcCallOptions(request_timeout=12.5)):
            task = asyncio.create_task(svc.Ping(Message(request_timeout=3.0)))
            await _await_first_frame(t)

        frames = _split_frames(bytes(t.writer.buffer))
        req_payload = json.loads(frames[0][1].decode("utf-8"))
        assert req_payload["TimeoutInSeconds"] == 3.0

        t.reader.feed_data(_response_frame(Response(request_id="1", data='"pong"')))
        await asyncio.wait_for(task, timeout=1.0)


async def test_a_none_ambient_timeout_keeps_the_client_deadline() -> None:
    t = _FakeTransport()
    async with IpcClient(t, request_timeout=0.05) as client:
        svc = client.get_proxy(IComputingService)
        start = asyncio.get_running_loop().time()
        with IpcCallOptions.push(IpcCallOptions(request_timeout=None)):
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(svc.Wait(10.0), timeout=5.0)
        assert asyncio.get_running_loop().time() - start < 2.0
