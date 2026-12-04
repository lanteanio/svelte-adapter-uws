// Real-socket regression test for `platform.setMetrics(registry)`.
//
// Boots the real production `runtimemetrics` variant (which deliberately omits
// `websocket.metrics` and attaches its shared app registry inside `init()`),
// triggers real 403 (bad_origin), 503 (over_capacity & connection_capacity),
// and 429 (ip_rate_limit) adapter pre-hook upgrade refusals over TCP, and
// verifies both `/metrics` and `/runtime-metrics` observe every refusal on the
// single shared registry while the metrics module evaluated EXACTLY ONCE.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import { hasUWS, startRealRuntime, rawUpgrade } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

/**
 * Send a raw HTTP/1.1 WebSocket upgrade to a specific target path and keep the
 * TCP socket open after reading the status line so the test can hold a live
 * connection permit until it chooses to close it.
 * @param {number} port
 * @param {string} targetPath
 * @param {Record<string, string>} extraHeaders
 * @returns {Promise<{ status: string, raw: string, socket: net.Socket }>}
 */
function openRawUpgrade(port, targetPath, extraHeaders = {}) {
	return new Promise((resolve, reject) => {
		const lines = [
			`GET ${targetPath} HTTP/1.1`,
			`Host: 127.0.0.1:${port}`,
			'Connection: Upgrade',
			'Upgrade: websocket',
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
			'Sec-WebSocket-Version: 13'
		];
		for (const [name, value] of Object.entries(extraHeaders)) lines.push(`${name}: ${value}`);
		lines.push('', '');
		const socket = net.connect(port, '127.0.0.1', () => socket.write(lines.join('\r\n')));
		let buf = '';
		let settled = false;
		socket.on('data', (chunk) => {
			if (settled) return;
			buf += chunk.toString('latin1');
			const end = buf.indexOf('\r\n\r\n');
			if (end === -1) return;
			settled = true;
			const status = (buf.slice(0, buf.indexOf('\r\n')).match(/HTTP\/1\.1 (\d{3})/) || [, '???'])[1];
			resolve({ status, raw: buf, socket });
		});
		socket.on('error', (err) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});
	});
}

describeUWS('runtime platform.setMetrics over real sockets', () => {
	let server = null;

	beforeAll(async () => {
		delete /** @type {any} */ (globalThis).__runtimeMetricsModuleEvalCount;
		server = await startRealRuntime({ variant: 'runtimemetrics' });
	}, 400000);

	afterAll(async () => {
		await server?.stop();
	});

	it('mirrors Smooth evictions from an app authority created before metrics attachment', async () => {
		const response = await fetch(server.httpUrl + '/runtime-metrics');
		expect(response.status).toBe(200);
		const report = await response.json();
		for (const queue of ['client', 'server']) {
			const series = `smooth_commands_evicted_total{queue="${queue}"}`;
			expect(report.series[series]).toBe(1);
			expect(report.snapshotText).toContain(series + ' 1');
		}
	});

	it('counts 403 bad_origin, 503 capacity, and 429 ip_rate_limit on one single-eval registry', async () => {
		// 1. 403 foreign origin (rate count = 1/2).
		const badOrigin = await rawUpgrade(server.port, { Origin: 'http://evil.test' });
		expect(badOrigin.status).toBe('403');

		// 2. Start a held async upgrade (`?hold=1`, rate count = 2/2, inFlight = 1/1).
		const heldPromise = openRawUpgrade(server.port, '/ws?hold=1', { Origin: 'http://allowed.test' });
		await new Promise((r) => setTimeout(r, 50));

		// 3. Second concurrent upgrade hits 503 over_capacity (maxConcurrent = 1).
		const overCap = await rawUpgrade(server.port, { Origin: 'http://allowed.test' });
		expect(overCap.status).toBe('503');

		// Release the held upgrade via the app route -> upgrades to 101 and holds maxConnections = 1.
		const releaseRes = await fetch(server.httpUrl + '/runtime-metrics?release=1&bump=1');
		expect(releaseRes.status).toBe(200);
		const held = await heldPromise;
		expect(held.status).toBe('101');

		try {
			// 4. While held socket is open, another upgrade hits 503 connection_capacity.
			const connCap = await rawUpgrade(server.port, { Origin: 'http://allowed.test' });
			expect(connCap.status).toBe('503');
		} finally {
			held.socket.destroy();
		}
		await new Promise((r) => setTimeout(r, 100));

		// 5. Next upgrade from same IP exceeds upgradeRateLimit=2 -> 429 ip_rate_limit.
		const rateLimited = await rawUpgrade(server.port, { Origin: 'http://allowed.test' });
		expect(rateLimited.status).toBe('429');

		// 6. Verify app route `/runtime-metrics` AND `/metrics` read the EXACT same
		//    single registry instance and boot side effect ran ONLY ONCE.
		const appRes = await fetch(server.httpUrl + '/runtime-metrics');
		expect(appRes.status).toBe(200);
		const report = await appRes.json();

		expect(report.evalCount).toBe(1);
		expect(report.sameInstance).toBe(true);
		expect(report.series['app_runtime_probe_total']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="bad_origin"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="over_capacity"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="connection_capacity"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="ip_rate_limit"}']).toBe(1);
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="bad_origin"} 1');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="ip_rate_limit"} 1');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="connection_capacity"} 1');

		const platformScrape = await fetch(server.httpUrl + '/metrics');
		expect(platformScrape.status).toBe(200);
		const scrapeText = await platformScrape.text();
		expect(scrapeText).toContain('upgrade_rejected_total{reason="bad_origin"} 1');
		expect(scrapeText).toContain('upgrade_rejected_total{reason="ip_rate_limit"} 1');
		expect(scrapeText).toContain('upgrade_rejected_total{reason="connection_capacity"} 1');
		expect(scrapeText).toContain('app_runtime_probe_total 1');
	}, 30000);
});
