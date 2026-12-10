import { TimeSpan } from '../..';
import { TraceContextRuntime } from '../Telemetry';

/**
 * Read side of the ambient per-call options. The public API is `IpcCallOptions`, exported from the
 * Node entry point.
 *
 * NODE ONLY. The options live in `TraceContextRuntime.callOptions`, which only the Node entry point
 * gives a way to set. In the web build `current()` is always empty, and calls fall back to the
 * client-wide timeout exactly as they did before this existed.
 *
 * Lives here rather than in `../../../node` because `RpcRequestFactory` is shared code and cannot
 * import from a platform entry point.
 */
export module AmbientCallOptions {
    /** Options applied to every outgoing call on the current asynchronous flow. */
    export interface Options {
        /** Unset or zero, calls use the client's own timeout, even inside an outer scope. */
        readonly requestTimeout?: TimeSpan;
    }

    const empty: Options = Object.freeze({});

    /** The options in force on this flow; empty outside any scope (always, outside Node). */
    export function current(): Options {
        return TraceContextRuntime.callOptions.get() ?? empty;
    }
}
