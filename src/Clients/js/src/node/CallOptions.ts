import { AsyncLocalStorage } from 'async_hooks';
import { AmbientCallOptions } from '../std';

const storage = new AsyncLocalStorage<IpcCallOptions>();

AmbientCallOptions.install(() => storage.getStore());

/**
 * Options applied to every IPC call on the current asynchronous flow. An explicit `Message`
 * argument on a call still overrides them.
 *
 * Node only — it is not exported from the web entry point, which has no way to track the
 * current asynchronous flow.
 */
export type IpcCallOptions = AmbientCallOptions.Options;

export module IpcCallOptions {
    /**
     * The options in force on this flow. Never `undefined`: outside any scope they are empty, so
     * `{ ...IpcCallOptions.current(), requestTimeout }` changes only what it names.
     */
    export function current(): IpcCallOptions {
        return AmbientCallOptions.current();
    }

    /**
     * Makes `options` the current ones within `callback`, including asynchronous continuations
     * of it. Nests: an inner scope wins for its own duration.
     *
     * There is deliberately no disposable (`using`) form: one built on `AsyncLocalStorage.enterWith`
     * leaks the options into the caller as soon as the scope spans an `await`.
     */
    export function run<T>(options: IpcCallOptions, callback: () => T): T {
        return storage.run(options, callback);
    }
}
