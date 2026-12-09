# uipath-ipc

Python **client and server** for [UiPath.Ipc](https://github.com/UiPath/coreipc) — an interface-based RPC framework with .NET server and client, TypeScript client, and now a Python client and server.

This package speaks the same wire protocol as the .NET package, so a Python client can talk to any UiPath.Ipc server (and a Python `IpcServer` can host services for any client).

## Status

- **Scope**: client (`IpcClient`) and server (`IpcServer`), with bidirectional callbacks. Stream uploads/downloads are not implemented.
- **Transports**: Named Pipe, TCP. (WebSocket is on the roadmap.)
- **Python**: 3.10+.

## Install

```bash
pip install uipath-ipc
```

## Quick start

### 1. Define a contract

The contract is a Python ABC whose method names exactly match the .NET interface methods. Each method must be `async def`.

```python
from abc import ABC, abstractmethod


class IComputingService(ABC):
    @abstractmethod
    async def AddFloats(self, x: float, y: float) -> float: ...

    @abstractmethod
    async def Wait(self, duration: float) -> bool: ...
```

### 2. Create a client and call methods

```python
import asyncio
from uipath_ipc import IpcClient, NamedPipeClientTransport


async def main() -> None:
    transport = NamedPipeClientTransport(pipe_name="test")
    async with IpcClient(transport) as client:
        svc = client.get_proxy(IComputingService)

        result = await svc.AddFloats(1.5, 2.5)
        print(result)  # 4.0


asyncio.run(main())
```

The proxy returned by `get_proxy(IComputingService)` looks like an instance of the contract to your editor and type checker — call its methods normally.

## Features

### Cancellation

Cancellation in Python is **task-based**, not token-based. You cancel by cancelling the task that's awaiting:

```python
task = asyncio.create_task(svc.Wait(10.0))
await asyncio.sleep(0.1)
task.cancel()              # CancelledError propagates up through await
```

When the proxy observes `CancelledError` it re-raises it locally. Whether the *server* is also told to cancel depends on the method: an `@ipc_cancellable` method (see below) sends a `CancellationRequest` frame matching the in-flight request id; an unmarked method like `Wait` above cancels **locally only** (the server keeps running).

#### `@ipc_cancellable` and .NET `CancellationToken`

Because cancellation is task-based, a Python contract **never declares** a `CancellationToken` parameter — it's delivered out-of-band, not as an argument. When a method's .NET counterpart ends with a `CancellationToken`, mark it with `@ipc_cancellable`:

```python
from uipath_ipc import ipc_cancellable

class IRobotService(ABC):
    @ipc_cancellable
    @abstractmethod
    async def LongRunning(self, count: int) -> int: ...
    # .NET: Task<int> LongRunning(int count, CancellationToken ct = default)
```

The marker **controls whether a local cancellation is forwarded to the peer.** Cancel (or time out) the task awaiting an `@ipc_cancellable` call and the client sends a `CancellationRequest` so the peer can cancel its handler. **Cancel an *unmarked* call and nothing is sent — the cancellation stays local**, because a peer with no `CancellationToken` has nothing to act on.

It does **not** change the request's arguments: the token is never a parameter, so `Request.Parameters` is unaffected. The .NET server fills the missing trailing `CancellationToken` slot with a default and injects the real token by type; a Python server ignores the empty-string slot a .NET client sends for its token.

One constraint: .NET accepts a `CancellationToken` at any position (matched by type), but the Python signature omits it, so in a .NET↔Python pairing the token **must be the last .NET parameter** — otherwise the trailing arguments misalign on the wire.

### Timeouts

Configure a per-client default:

```python
async with IpcClient(transport, request_timeout=5.0) as client:
    ...
```

Or override per-call with `asyncio.timeout` (3.11+) / `asyncio.wait_for`:

```python
async with asyncio.timeout(1.0):
    await svc.Wait(10.0)   # raises TimeoutError after 1s
```

In both cases the call raises locally. The server is notified via a `CancellationRequest` **only for an `@ipc_cancellable` method**; for an unmarked method like `Wait` the timeout is local-only and the server runs to completion.

For a single call, pass a `Message` argument carrying the timeout — it overrides the client default for that call only:

```python
from uipath_ipc import Message, INFINITE_REQUEST_TIMEOUT

await svc.Install(pkg, Message(request_timeout=1200))                       # 20-minute call
await svc.SignIn(creds, Message(request_timeout=INFINITE_REQUEST_TIMEOUT))  # no deadline
```

`INFINITE_REQUEST_TIMEOUT` is the .NET `Timeout.InfiniteTimeSpan` rendition: no client-side deadline, and the server reads it as "no timeout". A `request_timeout` of `0` means "use the server's default" (it does not override the client default).

### Exception propagation

Server-side exceptions surface as `RemoteException`:

```python
from uipath_ipc import RemoteException

try:
    await svc.DivideByZero()
except RemoteException as ex:
    print(ex.message)       # "Attempted to divide by zero."
    print(ex.type_name)     # "System.DivideByZeroException"
    print(ex.stack_trace)   # the .NET stack
    print(ex.inner)         # inner RemoteException (chain), or None
    ex.is_remote_type("System.DivideByZeroException")   # True — .NET Is<T>() analog
```

`__cause__` is set on the exception chain so Python tracebacks display the inner errors naturally.

### Callbacks (server → client)

The server can invoke methods on objects that *the client* hosts. Define the callback contract, pass an instance to `IpcClient(callbacks={...})`, and the proxy on the server side can call into your Python object:

```python
from abc import ABC, abstractmethod


class IClientCallback(ABC):
    @abstractmethod
    async def EchoToClient(self, value: str) -> str: ...


class EchoHandler:
    async def EchoToClient(self, value: str) -> str:
        return f"echoed: {value}"


async with IpcClient(transport, callbacks={IClientCallback: EchoHandler()}) as client:
    tester = client.get_proxy(ICallbackTester)
    print(await tester.TriggerEcho("hi"))   # "echoed: hi"
```

Callback methods must be `async def` (like service handlers): a synchronous handler runs inline on the event loop, blocking the whole connection for its duration and escaping the request timeout. Exceptions raised inside the handler are wired back to the server as `RemoteException`. Server-initiated cancellations cancel the in-flight handler task.

### Hooks

Two optional hooks let you observe or gate the client (the analog of .NET's `BeforeConnect` / `BeforeOutgoingCall`). Each may be sync or `async`; **raising in a hook aborts** the connect/call.

```python
from uipath_ipc import CallInfo

async def launch_server() -> None:
    ...  # e.g. lazily start the server before the first connect (self-healing)

def log_call(ci: CallInfo) -> None:
    print(ci.endpoint, ci.method_name, ci.arguments, ci.new_connection)

async with IpcClient(transport, before_connect=launch_server, before_call=log_call) as client:
    ...
```

`before_connect` runs before each (re)connect; `before_call` runs before each outgoing call with a `CallInfo` (`endpoint`, `method_name`, `arguments`, and `new_connection` — `True` only on the call that opened the connection).

### Trace context (telemetry)

Opt in with `IpcClient(..., telemetry_propagation=TelemetryPropagationPolicy.BOTH)` / `IpcServer(..., telemetry_propagation=TelemetryPropagationPolicy.BOTH)` to carry the W3C `traceparent`, `tracestate` and `baggage` across calls and callbacks (wire-compatible with .NET's `TelemetryPropagation`). `OUTGOING` covers the calls an object makes (a client's calls, a server's callbacks), `INCOMING` the calls it handles (a server's calls, a client's callbacks); `NONE` (the default) sends and reads nothing.

- **Outgoing**: a `use_trace_context(TraceContext(...))` scope with a `traceparent` wins outright: only its own values are sent. A scope without one sends its `baggage` with the current OpenTelemetry span's `traceparent` and `tracestate`, or alone when there is no span. Scopes don't merge: an inner scope replaces the outer one. With no scope, the current OpenTelemetry span + baggage is used when `opentelemetry-api` is installed (`pip install "uipath-ipc[otel]"`); otherwise nothing is sent. OpenTelemetry takes any value. As its own propagators do, a baggage value whose `str()` raises is dropped, and any other part that can't be read is left out; the call goes on, and the first time a warning on the `uipath_ipc.trace_context` logger says why. To send nothing for a call, make it with no `use_trace_context` scope and an empty OpenTelemetry context attached (`token = opentelemetry.context.attach(opentelemetry.context.Context())`, then `opentelemetry.context.detach(token)`).
- **Incoming**: `incoming_trace_context()` returns the received values: the `tracestate` cut as below, the `baggage` as it arrived. With `opentelemetry-api` installed, the handler runs under an OpenTelemetry context whose (non-recording) remote parent is the caller's span, so nested calls continue the trace; without it, nested calls send nothing unless the handler forwards `incoming_trace_context()` with `use_trace_context` (when nothing arrived, that's `None`, and the scope changes nothing). Without `INCOMING`, handlers run in an empty OpenTelemetry context, so the spans they start are new traces, not children of whatever was current when the connection was opened (for an `IpcServer`, when it was started). More generally, handlers and callbacks run with none of the `contextvars` of whoever opened the connection or started the `IpcServer`: a `structlog` binding or a tenant variable set before `start()` doesn't reach them, as on .NET, whose receive loop starts without the opener's `ExecutionContext`. An invalid `traceparent` gives no remote parent (a new trace), not an error. Incoming trusts the caller: it picks the trace id, the sampled flag and the baggage your handler runs under and passes on. Turn it on only for peers you trust.
- **Rules**: the same on .NET, JS and Python, but for reading a received `baggage`. .NET writes and reads the headers through DiagnosticSource's W3C propagator, and Python writes the same bytes.
  - Only the exact lowercase names `traceparent`, `tracestate` and `baggage` are read. Other spellings, and `Correlation-Context`, are ignored.
  - A `traceparent` must follow W3C Trace Context §3.2. A received one that doesn't is ignored, and so is its `tracestate`. A higher version is read by its first 55 characters and sent on as version `00`.
  - A `tracestate` travels only with a `traceparent`. It is cut before its first member that breaks the grammar (a value can't hold a space), and to the whole members that fit in 256 characters. There is no member limit.
  - A `baggage` is sent as `key = value` members joined by `, `. A key must be a token and is sent as is; a member whose key isn't one is skipped. A value is percent-encoded as UTF-8, except visible ASCII other than `"`, `%`, `,`, `;` and `\`; a null value is sent empty, and a lone surrogate as U+FFFD. At most 64 members are sent, and sending stops at the first member that, with its `, `, would take the header to 8192 characters or more.
  - In a received `baggage`, a member whose key isn't a token, or whose value has a raw non-ASCII character or a broken `%` escape, is skipped. Keys aren't decoded. Values are trimmed and decoded, and an escape that isn't valid UTF-8 decodes to U+FFFD (JS and Python use their own UTF-8 decoders, so a broken sequence can give a different number of U+FFFD than on .NET). There are no limits on receive. Beyond that:
    - JS and Python read it as the OpenTelemetry propagators do: a member with no `=`, or with `=` first, is skipped too (`k=` has an empty value, as in OpenTelemetry Python and .NET; OpenTelemetry JS skips it), the properties (from the first `;`) are dropped, and of a repeated key the last one wins, in the first one's place.
    - .NET reads it through DiagnosticSource's W3C propagator, so with 10.x a member with no `=`, or with `=` first or last, is dropped with all the members after it, the properties stay in the value, and of a repeated key the first one wins.
  - Python sends each baggage key once, in map order, and can send a `baggage` alone. A `use_trace_context` scope's `baggage` is read as a received one and written again as above, so members a receiver couldn't read are dropped. .NET sends an `Activity`'s baggage newest first, so a key set on both a parent and a child goes twice, the child's first, and Python, which keeps the last, reads the parent's value.
  - `use_trace_context(...)` doesn't raise for bad values: as for a received header, a value that isn't text is left out, and so is an invalid `traceparent`, with its `tracestate`. The `tracestate` is cut as it is sent, so like the `baggage`, one with no member that can be sent is left out. When neither a `traceparent` nor a `baggage` is left, the scope changes nothing. The first time a scope leaves something out, a warning on the `uipath_ipc.trace_context` logger says why.

```python
from uipath_ipc import TraceContext, use_trace_context

with use_trace_context(TraceContext("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", baggage="userId=alice")):
    await svc.AddFloats(1.5, 2.5)
```

### Custom serialization (advanced)

The proxy materializes results into a contract's declared return type via reflection — `bytes`, `UUID`, `datetime`, `Decimal`, enums, and dataclasses all round-trip (see [Features](#features) above). If you need to (de)serialize values yourself, the same primitives are exported as `from_wire(value, hint)` / `to_wire(value)`. The contract vocabulary is intentionally narrow — plain JSON values and dataclasses — so the IPC layer stays decoupled from any modeling framework (pydantic, ORM entities, …); map IPC DTOs to your own validated/domain types at your boundary if you need them.

### Auto-reconnect

The client opens a connection lazily on the first call and reuses it. If the underlying stream drops (server restart, network blip), the **next** call transparently re-dials via the transport. The proxy instance remains valid across reconnects.

In-flight calls when the drop happens propagate the underlying error rather than silently retrying — that's the caller's policy choice.

## Transports

```python
from uipath_ipc import NamedPipeClientTransport, TcpClientTransport

NamedPipeClientTransport(pipe_name="test")                  # local
NamedPipeClientTransport(pipe_name="test", server_name="REMOTE")  # remote (Windows)
TcpClientTransport(host="127.0.0.1", port=5050)
```

On Windows the pipe name is used as a regular named pipe; on Linux it becomes the Unix domain socket `$TMPDIR/CoreFxPipe_<name>`, as in .NET. On macOS that overflows the 104-byte limit of a Unix domain socket path (`$TMPDIR` alone is 49 characters), so both transports map the name themselves, exactly like the .NET library and the TypeScript client:

1. A rooted name (starting with `/`) is used verbatim.
2. Otherwise the socket is `<root>/<name>`, with no `CoreFxPipe_` prefix. The root is the `UIPATH_PIPE_ROOT_PATH` environment variable when set and non-empty, else `$TMPDIR` (fallback `/tmp`).
3. The path is cut to at most 103 UTF-8 bytes without splitting a character.

Set `UIPATH_PIPE_ROOT_PATH` to a short, existing directory when `$TMPDIR` is too long for your pipe names; both peers must see the same value. Nothing changes on Windows or Linux.

Custom transports are easy: subclass `ClientTransport` and implement `connect()`.

## What's NOT implemented (yet)

- **Streams** (UploadRequest / DownloadResponse message types). Add on demand.
- **WebSocket transport**. Pending; will be an optional extra.
- **Configurable max message size** — the 2 MB cap (matching .NET's default) is fixed; .NET's `MaxReceivedMessageSizeInMegabytes` knob isn't exposed yet.

## Not supported / undefined behaviour (by design)

Distinct from the "not yet" list above — these are deliberate boundaries. The contract is a shared agreement between both peers, and the library trusts it rather than policing every misuse. This is IPC, not a versioned schema layer like gRPC/protobuf.

- **Both peers must agree on the contract.** Every argument and return must be serializable in *both* counterparts' worlds. A contract/wire mismatch — a field the other side can't decode, a value-typed return answered with empty `Data`, a result that doesn't match the declared type — is **undefined behaviour**: you may get a raw value, a `None`, or an opaque error. The library does **not** hand-hold with clean per-case diagnostics; iterate the contract until both sides round-trip.
- **Variadic `*args` are delivered undecoded.** A handler's `*args` elements arrive as their raw JSON-parsed values, *not* materialized to the declared element type — decoding `*args: T` is unsupported (no .NET/TS use case). Use explicit, individually-typed parameters.
- **Argument count must match the contract.** Too few args for a *required* parameter raises a loud `TypeError` (rather than silently filling a default); extra trailing args are ignored. A wrong arg count is a contract mismatch, not something the library papers over.
- **Request ids are library-managed** — unique per connection, generated by the proxy. Cancellation and response correlation key off them, so don't fabricate or reuse them on the low-level `Request` API.
- **A `CancellationToken` must be the *last* .NET parameter** in a .NET↔Python pairing — see the `@ipc_cancellable` marker under [Cancellation](#cancellation).

## Development

```bash
# Clone, set up env
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"

# Run tests
pytest

# Build wheel + sdist
pip install build
python -m build
```

## Wire protocol cheat sheet

- **Frame**: 5-byte header + UTF-8 JSON payload.
- **Header**: `[MessageType: uint8][PayloadLength: int32 LE]`.
- **Message types**: `Request=0`, `Response=1`, `CancellationRequest=2`, `UploadRequest=3`, `DownloadResponse=4`.
- **Request.Parameters** is a list of *individually JSON-encoded* strings — `[\"1.5\", \"\\\"hi\\\"\"]`, not `[1.5, \"hi\"]`.

## License

MIT.
