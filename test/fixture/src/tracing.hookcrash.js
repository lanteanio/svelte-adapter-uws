export default {
	startSpan(name) {
		return {
			recordException(error) { process.emit('hookcrash:trace-error', { name, error }); }
		};
	}
};
