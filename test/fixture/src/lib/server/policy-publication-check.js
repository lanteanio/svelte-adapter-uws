// A normal application hook may publish both directly and while its delivery
// policy decides an outer frame. Capture exactly what the caller can observe.
export function checkPolicyPublication(ws, platform, { lane, topic }, codec) {
	let value = 'at-call';
	let calls = 0;
	const payload = { toJSON() { calls++; return { value }; } };
	function issue(event, data, seq) {
		const options = { seq };
		switch (lane) {
			case 'publish': return platform.publish(topic, event, data, options);
			case 'publishWire': return platform.publishWire(topic, event, data, codec, options);
			case 'publishWireBatch': return platform.publishWireBatch(topic, event, [{ data, seq }], codec);
			case 'batch': return platform.batch([{ topic, event, data, options }]);
			case 'publishBatched': return platform.publishBatched([{ topic, event, data, options }]);
			case 'publishGame': return platform.publishGame(null, topic, event, data);
			case 'sendWire': return platform.sendWire(ws, topic, event, data, codec, options);
			case 'sendWireBatch': return platform.sendWireBatch(ws, topic, event, [{ data }], codec);
			default: throw new Error('Unexpected publication method ' + lane);
		}
	}
	function catchesTypeError(fn) {
		try { fn(); return false; }
		catch (error) { return error instanceof TypeError; }
	}
	const dataRejected = catchesTypeError(() => issue('invalid-data', 1n));
	const hasSeq = lane !== 'publishGame' && lane !== 'sendWireBatch';
	const seqRejected = hasSeq ? catchesTypeError(() => issue('invalid-seq', 1, -1)) : null;
	const targeted = lane === 'sendWire' || lane === 'sendWireBatch';
	issue('accepted', payload, targeted ? undefined : true);
	const callsAtReturn = calls;
	value = 'after-call';
	return () => ({ dataRejected, seqRejected, callsAtReturn, totalCalls: calls });
}
