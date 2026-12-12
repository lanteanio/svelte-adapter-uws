// No sample crosses the saturation threshold, independent of scheduler speed.
export default {
	schemaVersion: 1,
	name: 'unsaturated',
	target: 'https://capacity.example.invalid',
	expectedPeak: { arrivalsPerSecond: 100, liveConnections: 1, messagesPerSecond: 1 },
	release: {
		appRevision: 'test',
		imageDigest: 'sha256:' + '0'.repeat(64),
		worktree: 'clean',
		packages: {
			'svelte-adapter-uws': 'test',
			'svelte-realtime': 'test',
			'svelte-adapter-uws-extensions': 'test'
		}
	},
	environment: { location: 'test', hostClass: 'test', osImage: 'test', powerProfile: 'test', networkPath: 'test' },
	topology: {
		regions: ['test'], instancesPerRegion: 1, workersPerInstance: 1,
		cpuPerInstance: 1, memoryMiBPerInstance: 128, loadBalancer: 'test', dataStores: ['test'],
		autoscaling: { minInstances: 1, maxInstances: 1, signal: 'test', target: 1, cooldownSeconds: 0 }
	},
	phases: ['warmup', 'expected_peak', 'overload', 'recovery'].map(name => ({
		name, durationMs: 40, arrivalRate: name === 'overload' ? 200 : 100
	})),
	scenarios: [{ name: 'probe', weight: 1, description: 'local probe', run() { return { ok: true }; } }],
	slo: {
		p95MsMax: 100, p99MsMax: 100, errorRateMax: 0, recoveryP95MsMax: 100,
		recoveryErrorRateMax: 0, recoveryWindowMs: 20, recoveryWithinMs: 40
	},
	generator: { sampleIntervalMs: 5 },
	saturation: [{ resource: 'test', metric: 'load', operator: 'gte', threshold: 1, unit: 'ratio' }],
	sample() { return { load: 0 }; }
};
