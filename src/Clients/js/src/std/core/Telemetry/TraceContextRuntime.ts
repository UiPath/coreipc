import type { AmbientCallOptions } from '../Proxies/AmbientCallOptions';
import type { TraceContext } from './TraceContext';
import { RequestHeaders, TraceHeaders } from './TraceHeaders';

/* @internal */
export interface AmbientSlot<T> {
    get(): T | undefined;
    run<R>(value: T | undefined, callback: () => R): R;
}

/** Bridges to the platform's idiomatic tracing library (OpenTelemetry on Node). */
/* @internal */
export interface TracingBridge {
    /** The active trace context. */
    current(): TraceContext | undefined;
    /** Runs `callback` in a fresh tracing context: the remote parent when one arrived, else no span at all. */
    runWithRemoteParent<R>(traceContext: TraceContext | undefined, callback: () => R): R;
}

/* @internal */
export class SynchronousSlot<T> implements AmbientSlot<T> {
    private _value: T | undefined;

    public get(): T | undefined {
        return this._value;
    }

    public run<R>(value: T | undefined, callback: () => R): R {
        const previous = this._value;
        this._value = value;
        try {
            return callback();
        } finally {
            this._value = previous;
        }
    }
}

/* @internal */
export class TraceContextRuntime {
    public static overrides: AmbientSlot<TraceContext> = new SynchronousSlot<TraceContext>();
    public static incoming: AmbientSlot<TraceContext> = new SynchronousSlot<TraceContext>();
    public static callOptions: AmbientSlot<AmbientCallOptions.Options> = new SynchronousSlot<AmbientCallOptions.Options>();
    public static bridge: TracingBridge | undefined;

    /** Called once, when a platform entry point loads, before any scope can be open. */
    public static install(createSlot: <T>() => AmbientSlot<T>, bridge?: TracingBridge): void {
        TraceContextRuntime.overrides = createSlot<TraceContext>();
        TraceContextRuntime.incoming = createSlot<TraceContext>();
        TraceContextRuntime.callOptions = createSlot<AmbientCallOptions.Options>();
        TraceContextRuntime.bridge = bridge;
    }

    public static getOutgoingHeaders(): RequestHeaders | undefined {
        const override = TraceContextRuntime.overrides.get();
        if (override?.traceparent) {
            return TraceHeaders.toHeaders(override);
        }
        // An override without a traceparent brings only its baggage: the ambient trace, if any, supplies the rest.
        const ambient = TraceContextRuntime.bridge?.current();
        const traceContext = override ? TraceHeaders.normalize(ambient?.traceparent, ambient?.tracestate, override.baggage) : ambient;
        return traceContext && TraceHeaders.toHeaders(traceContext);
    }

    public static runIncoming<R>(received: TraceContext | undefined, callback: () => R): R {
        // The handler may run in the async context captured when the connection was opened,
        // so an override, call options, incoming value or tracing context active back then must not leak into it.
        return TraceContextRuntime.overrides.run(undefined, () =>
            TraceContextRuntime.callOptions.run(undefined, () =>
                TraceContextRuntime.incoming.run(received, () =>
                    TraceContextRuntime.bridge ? TraceContextRuntime.bridge.runWithRemoteParent(received, callback) : callback(),
                ),
            ),
        );
    }
}
