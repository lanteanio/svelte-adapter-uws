import { createSmoothAuthority } from 'svelte-adapter-uws/plugins/smooth';
import { runtimeMetrics, attachMetrics, getModuleEvalCount, registerHeldUpgrade, releaseHeldUpgrades } from './runtime-metrics-store.js';

const smooth = createSmoothAuthority({ queueCap: 1, apply: (state, command) => state + command, metrics: runtimeMetrics });

export function init({ platform }) {
	attachMetrics(platform);
	// Re-attaching the exact same instance must be a safe no-op.
	platform.setMetrics(runtimeMetrics);
	smooth.ensure('metric-probe', {}, 0);
	smooth.enqueue('metric-probe', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
	smooth.inject('metric-probe', 1);
	smooth.inject('metric-probe', 1);
	smooth.remove('metric-probe');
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
