let next = 0;
export default {
	startSpan(name, options) {
		const id = (++next).toString(16).padStart(16, '0');
		const traceId = options.parent?.traceparent.slice(3, 35) ?? id.repeat(2);
		const traceContext = { traceparent: '00-' + traceId + '-' + id + '-01' };
		process.emit('hookcrash:span', { name, options, traceContext });
		const attributes = {};
		return {
			traceContext,
			setAttribute(key, value) { attributes[key] = value; },
			setStatus(status) { attributes.status = status; },
			end() { process.emit('hookcrash:end', { name, attributes }); },
			recordException(error) { process.emit('hookcrash:trace-error', { name, error }); }
		};
	}
};
