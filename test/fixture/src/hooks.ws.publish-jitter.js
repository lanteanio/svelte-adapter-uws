// Drive the public publish APIs with values an application can compute locally.
export function message(ws, ctx) {
	const msg = ctx.msg ?? JSON.parse(Buffer.from(ctx.data).toString());
	if (msg.type !== 'windows') return;
	const values = [Infinity, 90000, 60000, 12.5, 0, -Infinity, NaN];
	const entries = values.map((jitterMs, i) => ({ topic: 'windows', event: msg.lane + i, data: i, options: { seq: false, jitterMs } }));
	// Observe whether the platform captured the window before user serialization.
	// Direct publishes are separate calls; batches must capture later entries too.
	const target = msg.lane === 'direct' ? 0 : 1;
	entries[0].data = { toJSON() { entries[target].options.jitterMs = 1; return 0; } };
	if (msg.lane === 'batch') ctx.platform.batch(entries);
	else if (msg.lane === 'combined') ctx.platform.publishBatched(entries);
	else for (const e of entries) ctx.platform.publish(e.topic, e.event, e.data, e.options);
}
