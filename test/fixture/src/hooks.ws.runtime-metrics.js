import { runtimeMetrics, getModuleEvalCount, registerHeldUpgrade, releaseHeldUpgrades } from './runtime-metrics-store.js';

export function init({ platform }) {
	platform.setMetrics(runtimeMetrics);
	// Re-attaching the exact same instance must be a safe no-op.
	platform.setMetrics(runtimeMetrics);
}

export function upgrade({ url }) {
	if (url.includes('hold=1')) {
		return new Promise((resolve) => {
			registerHeldUpgrade(() => resolve({ held: true }));
		});
	}
	return { ok: true, evalCount: getModuleEvalCount() };
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'release-held') {
		releaseHeldUpgrades();
		platform.send(ws, 'rt-metrics', 'released', { ok: true });
	}
}
