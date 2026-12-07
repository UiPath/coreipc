import { TimeSpan } from '../..';

/**
 * Read side of the ambient per-call options. The public API is `IpcCallOptions`, exported from the
 * Node entry point.
 *
 * NODE ONLY. Tracking "the current asynchronous flow" needs `AsyncLocalStorage`, which browsers
 * have no equivalent of, so only the Node entry point installs a provider. In the web build nothing
 * installs one, `current()` is always empty, and calls fall back to the client-wide timeout exactly
 * as they did before this existed.
 *
 * Lives here rather than in `../../../node` because `RpcRequestFactory` is shared code and cannot
 * import from a platform entry point.
 */
export module AmbientCallOptions {
    /** Options applied to every outgoing call on the current asynchronous flow. */
    export interface Options {
        /** Unset, calls use the client's own timeout, even inside an outer scope. */
        readonly requestTimeout?: TimeSpan;
    }

    export type Provider = () => Options | undefined;

    const empty: Options = Object.freeze({});
    let provider: Provider | undefined;

    /** Installed by the Node entry point at import time. */
    export function install(value: Provider | undefined): void {
        provider = value;
    }

    /** The options in force on this flow; empty outside any scope (always, outside Node). */
    export function current(): Options {
        return provider?.() ?? empty;
    }
}
