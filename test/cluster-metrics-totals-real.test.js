// The totals of platform.metricsSnapshot() in a real cluster: they never fall
// from one scrape to the next, and the last counts of a worker outlive it.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, freePort, hasUWS } from './helpers/real-runtime.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

/** Every cumulative series of a document. */
function totals(text) {
	return new Map(text.split('\n')
		.map((line) => /^(\w+(?:_total|_sum|_count|_bucket)(?:\{.*\})?) (\S+)$/.exec(line))
		.filter(Boolean).map(([, series, value]) => [series, Number(value)]));
}

(hasUWS ? describe : describe.skip)('cluster metric totals on the built runtime', () => {
	let child;
	const clients = [];
	beforeAll(() => { expect(buildFixtureOnce('clustermetrics')).toBe(true); }, 400_000);
	afterEach(() => {
		for (const client of clients.splice(0)) client.close();
		child?.kill('SIGKILL');
	});

	async function boot(workers) {
		const port = await freePort();
		let output = '';
		const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: String(workers), CLUSTER_MODE: 'acceptor', NODE_ENV: 'production' };
		// A fatal assertion only throws under a test runner.
		delete env.VITEST;
		child = spawn(process.execPath, [path.join(variantOut('clustermetrics'), 'index.js')], { cwd: fixtureDir, env });
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
		const registered = () => (output.match(/Worker thread \d+ registered/g) ?? []).length;
		await vi.waitUntil(() => registered() >= workers && output.includes('Acceptor listening'), { timeout: 30_000 });
		/** One connection for every worker. */
		const peers = new Map();
		while (peers.size < workers) {
			const client = await connectRealClient(`ws://127.0.0.1:${port}/ws`);
			clients.push(client);
			client.scrape = async () => {
				const from = client.frames.length;
				client.send({ type: 'scrape' });
				const read = () => client.frames.slice(from).map(String).filter((frame) => frame.includes('"document"')).map((frame) => JSON.parse(frame).data)[0];
				await vi.waitUntil(read, { timeout: 10_000 });
				return read();
			};
			peers.set((await client.scrape()).threadId, client);
		}
		return { peers: [...peers.values()], registered };
	}

	it('counts a fatal assertion that ended its worker', async () => {
		const { peers: [doomed, other], registered } = await boot(2);
		doomed.send({ type: 'fatal' });
		await vi.waitUntil(() => registered() >= 3, { timeout: 30_000 });
		const series = 'framework_assertion_violations_total{category="test.last-words",severity="fatal"}';
		await vi.waitUntil(async () => totals((await other.scrape()).text).get(series) === 1, { timeout: 10_000, interval: 100 });
	}, 90_000);

	it('never reports a lower total, also while a worker is replaced', async () => {
		const { peers } = await boot(4);
		for (const [i, peer] of peers.entries()) for (const value of [0.1, 0.0588, 0.3]) peer.send({ type: 'spend', value: value + i / 7 });
		const [doomed, ...others] = peers;
		let before = new Map();
		for (let scrape = 0; scrape < 150; scrape++) {
			if (scrape === 75) doomed.send({ type: 'fatal' });
			const { text } = await others[scrape % others.length].scrape();
			const now = totals(text);
			if (scrape > 0 && text.includes('metrics_snapshot_degraded 0')) {
				// A counter still at zero is left out while a worker is missing.
				for (const [series, value] of before) expect(now.get(series) ?? 0, series + ' at scrape ' + scrape).toBeGreaterThanOrEqual(value);
			}
			if (now.size > 0) before = now;
		}
		expect(before.get('app_spent_total')).toBeCloseTo(4 * 0.4588 + 18 / 7, 10);
	}, 90_000);
});
