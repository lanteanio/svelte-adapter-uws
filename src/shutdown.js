/**
 * Register cleanup for the built server's post-drain phase. Each registration
 * owns its wrapper so disposing one never removes another copy of the listener.
 * Return the promise to the runtime so it can enforce the shared deadline.
 *
 * @param {import('./shutdown.js').ShutdownListener} listener
 * @returns {() => void}
 */
export function onShutdown(listener) {
	if (typeof listener !== 'function') throw new TypeError('onShutdown requires a function');
	const registered = (reason, context) => listener(reason, context);
	process.on('sveltekit:shutdown', registered);
	return () => {
		process.off('sveltekit:shutdown', registered);
	};
}
