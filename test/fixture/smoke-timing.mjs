const WARM_ROUTE_TIMEOUT_MS = 5000;
const COLD_ROUTE_TIMEOUT_MS = 30000;

export const COLD_ROUTE_EXTRA_MS = COLD_ROUTE_TIMEOUT_MS - WARM_ROUTE_TIMEOUT_MS;
export const RESTART_SMOKE_MODES = Object.freeze(['config', 'inline', 'inline-watch']);

/** Give each cold route request room for the cold SSR transform. */
export function createSmokeRouteProbe(path) {
	let cold = true;
	const probe = (origin, options) => {
		const isCold = options?.cold ?? cold;
		const timeout = isCold ? COLD_ROUTE_TIMEOUT_MS : WARM_ROUTE_TIMEOUT_MS;
		cold = false;
		return fetch(origin + path, { signal: AbortSignal.timeout(timeout) });
	};
	probe.resetCold = () => { cold = true; };
	return probe;
}
