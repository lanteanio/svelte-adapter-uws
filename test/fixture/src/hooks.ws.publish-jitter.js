// Drive the public publish APIs with values an application can compute locally.
const statelessWire = { capability: 'jitter.stateless:1', schemaVersion: 1, encode: () => null };
const statefulWire = {
	capability: 'jitter.stateful:1',
	schemaVersion: 1,
	state: { onAttach: () => ({}) },
	encode: () => null
};

export function message(ws, ctx) {
	const msg = ctx.msg ?? JSON.parse(Buffer.from(ctx.data).toString());
	if (msg.type === 'wire-windows') {
		const opts = { seq: false, jitterMs: 5000 };
		ctx.platform.publishWire('windows', 'wire0', 0, statelessWire, opts);
		ctx.platform.publishWire('windows', 'wire1', 1, statefulWire, opts);
		ctx.platform.publishWireBatch('windows', 'wire2', [{ data: 2 }, { data: 3 }], statelessWire, opts);
		ctx.platform.publishWireBatch('windows', 'wire3', [{ data: 4 }, { data: 5 }], statefulWire, opts);
		return;
	}
	if (msg.type !== 'windows') return;
	const values = [Infinity, 90000, 60000, 12.5, 0, -Infinity, NaN];
	const entries = values.map((jitterMs, i) => ({
		topic: 'windows',
		event: msg.lane + i,
		data: i,
		options: { seq: false, relay: false, compress: false, jitterMs }
	}));
	// Observe whether the platform captured options before user serialization.
	// Direct publishes are separate calls; multi-entry calls must capture later entries too.
	const target = msg.lane === 'direct' ? 0 : 1;
	entries[0].data = {
		toJSON() {
			const opts = entries[target].options;
			opts.jitterMs = 1;
			opts.seq = 999;
			opts.relay = true;
			opts.compress = true;
			return 0;
		}
	};
	if (msg.lane === 'batch') ctx.platform.batch(entries);
	else if (msg.lane === 'combined') ctx.platform.publishBatched(entries);
	else for (const e of entries) ctx.platform.publish(e.topic, e.event, e.data, e.options);
}
