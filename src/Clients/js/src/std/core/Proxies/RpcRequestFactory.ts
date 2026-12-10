import {
    CancellationToken,
    Primitive,
    PublicCtor,
    Timeout,
    TimeSpan,
} from '../..';
import { Address, Converter, Message, RpcMessage, ServiceId } from '..';
import { AmbientCallOptions, IServiceProvider } from '.';
import { TelemetryPropagationPolicy, TraceContextRuntime } from '../Telemetry';

/* @internal */
export class RpcRequestFactory {
    public static create<TService>(params: {
        sp: IServiceProvider;
        service: PublicCtor<TService>;
        address: Address;
        methodName: keyof TService & string;
        args: unknown[];
    }): [
        RpcMessage.Request,
        PublicCtor | Primitive | undefined,
        CancellationToken,
        TimeSpan,
    ] {
        const maybeServiceContract = params.sp.contractStore.maybeGet(
            params.service,
        );
        const maybeOperationContract =
            maybeServiceContract?.operations.maybeGet(params.methodName);

        const endpoint = maybeServiceContract?.endpoint ?? params.service.name;
        const serviceId = new ServiceId<TService>(params.service, endpoint);

        const operationName =
            maybeOperationContract?.operationName ?? params.methodName;

        const hasEndingCt =
            maybeOperationContract?.hasEndingCancellationToken ?? false;

        const returnsPromiseOf = maybeOperationContract?.returnsPromiseOf;

        let message: Message | undefined;
        let ct: CancellationToken | undefined;

        for (const arg of params.args) {
            if (arg instanceof Message) {
                message = arg;
            }
            if (arg instanceof CancellationToken) {
                ct = arg;
            }
        }

        ct = ct ?? CancellationToken.none;

        const ambientTimeout = AmbientCallOptions.current().requestTimeout;
        const timeout =
            message?.RequestTimeout ??
            (ambientTimeout?.isZero ? undefined : ambientTimeout) ??
            params.sp.configStore.getRequestTimeout(
                params.address,
                params.service,
            ) ??
            Timeout.infiniteTimeSpan;

        let args = params.args;

        if (
            hasEndingCt &&
            (params.args.length === 0 ||
                !(
                    params.args[params.args.length - 1] instanceof
                    CancellationToken
                ))
        ) {
            args = [...args, CancellationToken.none];
        }

        const rpcRequest = Converter.toRpcRequest(
            endpoint,
            operationName,
            args,
            timeout,
        );

        if (params.sp.configStore.getTelemetryPropagation(params.address) & TelemetryPropagationPolicy.Outgoing) {
            const headers = TraceContextRuntime.getOutgoingHeaders();
            if (headers) {
                rpcRequest.Headers = headers;
            }
        }

        return [rpcRequest, returnsPromiseOf, ct, timeout];
    }
}
