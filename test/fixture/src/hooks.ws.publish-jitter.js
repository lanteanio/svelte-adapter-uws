// Drive the public publish APIs with values an application can compute locally.
export function message(ws, ctx) {
	const msg = ctx.msg ?? JSON.parse(Buffer.from(ctx.data).toString());
	if (msg.type !== 'windows') return;
	const values = [Infinity, 90000, 60000, 12.5, 0, -Infinity, NaN];
	const entries = values.map((jitterMs, i) => ({ topic: 'windows', event: msg.lane + i, data: i, options: { seq: false, jitterMs } }));
	if (msg.lane === 'batch') ctx.platform.batch(entries);
	else if (msg.lane === 'combined') ctx.platform.publishBatched(entries);
	else for (const e of entries) ctx.platform.publish(e.topic, e.event, e.data, e.options);
}
