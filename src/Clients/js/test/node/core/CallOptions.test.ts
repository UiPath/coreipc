import { AsyncResource } from 'async_hooks';
import { expect } from 'chai';
import { Observer } from 'rxjs';

import {
    Address,
    CallbackStoreImpl,
    ChannelManager,
    ConfigStore,
    ContractStore,
    IRpcChannel,
    IRpcChannelFactory,
    RpcCallContext,
    RpcMessage,
    Socket,
    Timeout,
    TimeSpan,
} from '../../../src/std';
import { IpcCallOptions } from '../../../src/node';
import { NodeAddressBuilder } from '../../../src/node/NodeAddressBuilder';
import { MockServiceProvider } from '../../infrastructure';

class MockService {
    DoWork(): Promise<void> {
        throw void 0;
    }
}

class MockAddress extends Address {
    get key() {
        return 'mock:call-options';
    }
    async connect(): Promise<Socket> {
        throw new Error('Should not be called in unit tests');
    }
}

const callbackEndpoint = 'ICallOptionsCallback';

class RecordingChannel implements IRpcChannel {
    public readonly timeouts = new Array<TimeSpan>();
    // Like a socket, it delivers incoming calls in the async context the connection was opened in.
    public readonly deliver: (methodName: string) => Promise<RpcMessage.Response>;

    constructor(observer: Observer<RpcCallContext.Incomming>) {
        this.deliver = AsyncResource.bind(
            (methodName: string) =>
                new Promise<RpcMessage.Response>(resolve => {
                    const request = new RpcMessage.Request(0, callbackEndpoint, methodName, []);
                    request.Id = 'server-request-1';
                    observer.next(new RpcCallContext.Incomming(request, async response => resolve(response)));
                }),
        );
    }

    get isDisposed() {
        return false;
    }
    async disposeAsync(): Promise<void> {}
    async call(request: RpcMessage.Request, timeout: TimeSpan): Promise<RpcMessage.Response> {
        this.timeouts.push(timeout);
        return new RpcMessage.Response(request.Id, JSON.stringify(null), null);
    }
}

class RecordingChannelFactory implements IRpcChannelFactory {
    public channel: RecordingChannel | undefined;

    create(...args: Parameters<IRpcChannelFactory['create']>): IRpcChannel {
        return (this.channel = new RecordingChannel(args[4]));
    }
}

function arrangeCallbacks(callback: object) {
    const address = new MockAddress();
    const callbackStore = new CallbackStoreImpl();
    callbackStore.set(callbackEndpoint, address, callback);

    const sp = new MockServiceProvider<NodeAddressBuilder>({
        implementation: {
            configStore: new ConfigStore<NodeAddressBuilder>(
                new MockServiceProvider<NodeAddressBuilder>({
                    implementation: { contractStore: new ContractStore() },
                }),
            ),
            contractStore: new ContractStore(),
            callbackStore,
        },
    });

    const factory = new RecordingChannelFactory();
    return { channelManager: new ChannelManager(sp, address, factory), factory };
}

describe('ambient call options', () => {
    it('are empty outside any scope', () => {
        expect(IpcCallOptions.current()).to.deep.equal({});
    });

    it('are visible inside the scope and restored after it', () => {
        const timeout = TimeSpan.fromSeconds(7);

        IpcCallOptions.run({ requestTimeout: timeout }, () => {
            expect(IpcCallOptions.current().requestTimeout).to.equal(timeout);
        });

        expect(IpcCallOptions.current()).to.deep.equal({});
    });

    it('nest, with the inner scope winning for its own duration', () => {
        const outer = TimeSpan.fromSeconds(7);
        const inner = TimeSpan.fromSeconds(3);

        IpcCallOptions.run({ requestTimeout: outer }, () => {
            const options = { ...IpcCallOptions.current(), requestTimeout: inner };
            IpcCallOptions.run(options, () => {
                expect(IpcCallOptions.current().requestTimeout).to.equal(inner);
            });
            expect(IpcCallOptions.current().requestTimeout).to.equal(outer);
        });
    });

    it('flow across asynchronous continuations', async () => {
        const timeout = TimeSpan.fromSeconds(5);

        await IpcCallOptions.run({ requestTimeout: timeout }, async () => {
            await Promise.resolve();
            expect(IpcCallOptions.current().requestTimeout).to.equal(timeout);
        });

        expect(IpcCallOptions.current()).to.deep.equal({});
    });

    it('are restored when the callback throws', () => {
        expect(() =>
            IpcCallOptions.run({ requestTimeout: TimeSpan.fromSeconds(5) }, () => {
                throw new Error('boom');
            }),
        ).to.throw('boom');

        expect(IpcCallOptions.current()).to.deep.equal({});
    });

    it('reach neither a callback nor the calls it makes, when the connection was opened inside a scope', async () => {
        const timeout = TimeSpan.fromSeconds(7);
        let seen: IpcCallOptions | undefined;
        const { channelManager, factory } = arrangeCallbacks({
            Probe: async () => {
                seen = IpcCallOptions.current();
                await channelManager.invokeMethod(MockService, 'DoWork', []);
                return 'done';
            },
        });

        await IpcCallOptions.run({ requestTimeout: timeout }, () => channelManager.invokeMethod(MockService, 'DoWork', []));
        const response = await factory.channel!.deliver('Probe');

        expect(response.Error).to.equal(null);
        expect(seen).to.deep.equal({});
        expect(factory.channel!.timeouts).to.deep.equal([timeout, Timeout.infiniteTimeSpan]);
    });

    it('treat a zero timeout as unset, so a call uses the client timeout even inside an outer scope', async () => {
        const { channelManager, factory } = arrangeCallbacks({});

        await IpcCallOptions.run({ requestTimeout: TimeSpan.fromSeconds(7) }, () =>
            IpcCallOptions.run({ ...IpcCallOptions.current(), requestTimeout: TimeSpan.zero }, () =>
                channelManager.invokeMethod(MockService, 'DoWork', []),
            ),
        );

        expect(factory.channel!.timeouts).to.deep.equal([Timeout.infiniteTimeSpan]);
    });
});
