let next = 0;
export default {
	startSpan(name, options) {
		const id = (++next).toString(16).padStart(16, '0');
		const traceId = options.parent?.traceparent.slice(3, 35) ?? id.repeat(2);
		const traceContext = { traceparent: '00-' + traceId + '-' + id + '-01' };
		process.emit('hookcrash:span', { name, options, traceContext });
		return {
			traceContext,
			recordException(error) { process.emit('hookcrash:trace-error', { name, error }); }
		};
	}
};
