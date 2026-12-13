// The same application calls drive the built server, Vite and createTestServer.
export function customWire(ws, platform, topic) {
	const state = {};
	const encode = () => Uint8Array.of(0x42);
	const stateful = {
		capability: 'custom.state:1', schemaVersion: 1, encode,
		state: { onAttach: () => state, onDetach() {} }
	};
	for (const version of [undefined, 0, 1, 127, 128, 255]) {
		const wire = { capability: 'custom:1', encode };
		if (version !== undefined) wire.schemaVersion = version;
		state.schemaVersion = version;
		platform.registerWireCodec(wire);
		for (const seq of [false, 1]) {
			const options = seq ? { seq, epoch: 9 } : { seq: false };
			const entries = [{ data: 42, seq }];
			platform.sendWire(ws, topic, 'single', 42, wire, options);
			platform.publishWire(topic, 'walk', 42, wire, options);
			platform.publishWireBatch(topic, 'batch', entries, wire, { epoch: 9 });
			platform.sendWire(ws, topic, 'selected', 42, stateful, options);
			platform.publishWire(topic, 'selected-walk', 42, stateful, options);
			platform.publishWireBatch(topic, 'selected-batch', entries, stateful, { epoch: 9 });
			if (!seq) platform.sendWireBatch(ws, topic, 'target-batch', entries, stateful);
			platform.publishWire(topic + '-shared', 'shared', 42, { ...wire, shared: true }, options);
		}
	}
	platform.send(ws, topic, 'finished', null);
}
