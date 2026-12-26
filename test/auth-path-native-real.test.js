// Who may ask the auth path with `authPathRequireOrigin: false`, on the built
// server and in the dev server.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const pluginOptions = { allowedOrigins: ['https://listed.test'], authPathRequireOrigin: false };
const dev = async (options) => {
	const server = await bootViteDev({ pluginOptions: options, handler: { authenticate: () => {} } });
	return { port: server.port, stop: () => server.close() };
};

const post = (port, headers) => new Promise((resolve, reject) => {
	request({ port, host: '127.0.0.1', path: '/__ws/auth', method: 'POST', headers: { 'content-length': '0', ...headers } }, (response) => {
		response.resume().on('end', () => resolve(response.statusCode));
	}).on('error', reject).end();
});

describe.each([
	...(hasUWS ? [['the built server', () => startRealRuntime({ variant: 'authnative' }), 403]] : []),
	['the dev server', () => dev(pluginOptions), 403],
	['the dev server with devSkipOriginCheck', () => dev({ ...pluginOptions, devSkipOriginCheck: true }), 204]
])('the auth path for native clients on %s', (_name, boot, foreign) => {
	let server;
	beforeAll(async () => { server = await boot(); }, 400000);
	afterAll(async () => { await server?.stop(); });

	it('takes a request without an Origin and a listed one, and no other page', async () => {
		const crossSite = { 'sec-fetch-site': 'cross-site' };
		expect(await post(server.port, {})).toBe(204);
		expect(await post(server.port, { origin: 'https://listed.test' })).toBe(204);
		expect(await post(server.port, { origin: 'https://listed.test', ...crossSite })).toBe(204);
		expect(await post(server.port, { origin: 'https://foreign.test', ...crossSite })).toBe(foreign);
		expect(await post(server.port, { origin: 'https://foreign.test', 'x-requested-with': 'XMLHttpRequest' })).toBe(foreign);
		expect(await post(server.port, { origin: 'null' })).toBe(foreign);
		expect(await post(server.port, crossSite)).toBe(foreign);
	});
});
