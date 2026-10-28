export function createEnvelopeNameProbe() {
	const holds = new WeakMap();
	const decisions = new WeakMap();
	return {
		init({ platform }) {
			platform.authorizeDelivery((ws, delivery) => {
				if (delivery.event === 'name-decision') decisions.get(ws)?.();
				return delivery.event === 'name-hold' ? holds.get(ws) : true;
			});
		},
		async message(ws, { data, platform }) {
			const msg = JSON.parse(Buffer.from(data).toString());
			let coercions = 0;
			const names = {
				number: 123, boolean: true, null: null, undefined: undefined, quote: 'bad"name', backslash: 'bad\\name', control: 'bad\u001fname',
				bigint: 123n, symbol: Symbol('name'), array: ['123'], boxed: new String('123'),
				object: { toString() { coercions++; return '123'; } },
				proxy: new Proxy({}, { get() { coercions++; throw new Error('name was inspected'); } })
			};
			const topic = msg.field === 'topic' ? names[msg.kind] : '123';
			const event = msg.field === 'event' ? names[msg.kind] : '123';
			await platform.subscribe(ws, '123');
			// Populate the production prefix cache with the string equivalent.
			platform.send(ws, '123', '123', { nonce: msg.nonce, value: 'warm' });
			let release;
			if (msg.method === 'coalesced') {
				holds.set(ws, new Promise(resolve => { release = resolve; }));
				platform.send(ws, 'probe', 'name-hold', msg.nonce);
				platform.sendCoalesced(ws, { key: 'keep', topic: '123', event: '123', data: { nonce: msg.nonce, value: 'original' } });
			}
			let typeError = false;
			let errorName = null;
			const attempt = () => {
				try {
					const value = { nonce: msg.nonce, value: 'invalid' };
					if (msg.method === 'publish') platform.publish(topic, event, value);
					else if (msg.method === 'send') platform.send(ws, topic, event, value);
					else platform.sendCoalesced(ws, { key: 'keep', topic, event, data: value });
				} catch (error) { typeError = error instanceof TypeError; errorName = error.name; }
			};
			if (msg.reentrant) {
				decisions.set(ws, attempt);
				platform.send(ws, 'probe', 'name-decision', msg.nonce);
				decisions.delete(ws);
			} else attempt();
			const report = { nonce: msg.nonce, typeError, errorName, coercions };
			if (release) {
				// This follows the retained original in the same deferred queue.
				platform.sendCoalesced(ws, { key: 'report', topic: 'probe', event: 'name-report', data: report });
				release(true);
			} else platform.send(ws, 'probe', 'name-report', report);
		}
	};
}

const probe = createEnvelopeNameProbe();
export const init = probe.init;
export const message = probe.message;
