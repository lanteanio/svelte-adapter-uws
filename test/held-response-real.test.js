// A Response kept in a module variable and returned from every request. Its
// body can go out once. Every later answer says so instead of arriving as an
// empty 200, and a Response without content can be returned again and again.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const SPENT = /^Fatal error: Response body is locked\. This can happen when the response was already read/;

(hasUWS ? describe : describe.skip)('one Response object returned from several requests', () => {
	let server;
	let diagnostic;
	let id = 0;
	beforeAll(async () => {
		server = await startRealRuntime();
		diagnostic = await import('./fixture/build/diagnostic.js');
	}, 400000);
	afterAll(async () => {
		diagnostic?.setOperationalEventSink(null);
		await server?.stop();
	});

	/** A route holding a fresh Response of this kind. */
	const route = (kind, query = '') => `${server.httpUrl}/held-response?kind=${kind}&id=${++id}${query}`;
	const ask = async (url, options) => {
		const response = await fetch(url, options);
		return { status: response.status, body: await response.text() };
	};
	const lanes = [
		['anonymous', 'text', {}],
		['shared', 'public', {}],
		['streamed past the sharing cap', 'large', {}],
		['credentialed', 'text', { headers: { cookie: 'session=test' } }],
		['POST', 'text', { method: 'POST' }]
	];

	it.each(lanes)('answers 500 to the second request (%s)', async (_lane, kind, options) => {
		const url = route(kind);
		const first = await ask(url, options);
		expect(first.status).toBe(200);
		expect(first.body.length).toBeGreaterThan(0);
		for (let i = 0; i < 2; i++) {
			const next = await ask(url, options);
			expect(next.status).toBe(500);
			expect(next.body).toMatch(SPENT);
		}
	});

	it.each(lanes)('sends the body to one of six requests at once (%s)', async (_lane, kind, options) => {
		const url = route(kind, '&gather=6');
		const answers = await Promise.all(Array.from({ length: 6 }, () => ask(url, options)));
		expect(answers.map(a => a.status).sort()).toEqual([200, 500, 500, 500, 500, 500]);
		for (const answer of answers) if (answer.status === 500) expect(answer.body).toMatch(SPENT);
	});

	it('answers 500 after a HEAD gave the body up', async () => {
		const url = route('text');
		expect((await ask(url, { method: 'HEAD' })).status).toBe(200);
		expect(await ask(url)).toEqual({ status: 500, body: expect.stringMatching(SPENT) });
	});

	it('answers 500 after a client left before the first bytes', async () => {
		const url = route('late');
		delete globalThis.__heldLate;
		const { inFlightCount } = (await import('./fixture/build/handler/state.js')).counters;
		const leave = new AbortController();
		const left = ask(url, { signal: leave.signal }).catch((error) => error.name);
		await expect.poll(() => globalThis.__heldLate).toBeDefined();
		leave.abort();
		expect(await left).toBe('AbortError');
		await expect.poll(async () => (await import('./fixture/build/handler/state.js')).counters.inFlightCount).toBe(inFlightCount);
		globalThis.__heldLate.resolve();
		for (let i = 0; i < 2; i++) expect(await ask(url)).toEqual({ status: 500, body: expect.stringMatching(SPENT) });
	});

	it.each([
		['empty', {}], ['emptypublic', {}], ['null', {}],
		['empty', { headers: { cookie: 'session=test' } }], ['empty', { method: 'POST' }]
	])('returns a Response with no content any number of times (%s, %j)', async (kind, options) => {
		const url = route(kind, '&gather=6');
		const together = await Promise.all(Array.from({ length: 6 }, () => ask(url, options)));
		expect((await ask(url, { method: 'HEAD' })).status).toBe(200);
		expect([...together, await ask(url, options), await ask(url, options)])
			.toEqual(Array(8).fill({ status: 200, body: '' }));
	});

	it.each(['GET', 'HEAD'])('reports the failure under the id it answers with (%s)', async (method) => {
		const url = route('text');
		await ask(url);
		const events = [];
		diagnostic.setOperationalEventSink((record) => { events.push(record); });
		const answer = await fetch(url, { method, headers: { 'x-request-id': 'spent-' + method } });
		diagnostic.setOperationalEventSink(null);
		expect(answer.status).toBe(500);
		expect(answer.headers.get('x-request-id')).toBe('spent-' + method);
		expect(await answer.text()).toMatch(method === 'HEAD' ? /^$/ : SPENT);
		expect(events.filter(({ event }) => event === 'runtime.ssr.failed')).toEqual([expect.objectContaining({
			attributes: { requestId: 'spent-' + method, error: expect.objectContaining({ message: expect.stringContaining('Response body is locked') }) }
		})]);
	});

	it('returns an empty Response again after a HEAD gave its body up', async () => {
		const url = route('empty');
		expect((await ask(url, { method: 'HEAD' })).status).toBe(200);
		expect(await ask(url)).toEqual({ status: 200, body: '' });
	});

	it('returns an empty Response after the boot warmup rendered it', async () => {
		const url = route('empty');
		expect(await server.handler.warmSSR([url.slice(server.httpUrl.length)], {})).toBe(1);
		expect(await ask(url)).toEqual({ status: 200, body: '' });
	});
});
