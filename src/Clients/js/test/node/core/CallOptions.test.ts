import { expect } from 'chai';

import { TimeSpan } from '../../../src/std';
import { IpcCallOptions } from '../../../src/node';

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
});
