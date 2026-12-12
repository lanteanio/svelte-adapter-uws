import { runtimeMetrics, boundBeforeInit, getModuleEvalCount, releaseHeldUpgrades } from '../../runtime-metrics-store.js';

export async function GET({ platform, url }) {
	if (url.searchParams.get('release') === '1') {
		releaseHeldUpgrades();
	}
	if (url.searchParams.get('bump') === '1') {
		runtimeMetrics.counter('app_runtime_probe_total').inc();
	}
	const snapshotText = platform?.metricsSnapshot ? await platform.metricsSnapshot() : null;
	return new Response(JSON.stringify({
		evalCount: getModuleEvalCount(),
		sameInstance: platform?.metrics === runtimeMetrics,
		boundBeforeInit,
		series: runtimeMetrics.snapshot(),
		instruments: runtimeMetrics.instrumentNames(),
		serialized: runtimeMetrics.serialize(),
		snapshotText
	}), {
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}
