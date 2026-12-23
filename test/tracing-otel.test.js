// The OpenTelemetry recipe of docs/platform.md, run with the real SDK.

import { readFileSync } from 'node:fs';
import * as api from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { error, redirect } from '@sveltejs/kit';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const exporter = new InMemorySpanExporter();
api.trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
api.propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const docs = readFileSync(new URL('../docs/platform.md', import.meta.url), 'utf8');
const source = /```js\n(\/\/ src\/lib\/server\/tracing\.js[\s\S]*?)```/.exec(docs)[1]
	.replace(/import (\{[^}]*\}) from "@opentelemetry\/api";/, 'const $1 = api;')
	.replace('export const tracing =', 'return');
const tracing = new Function('api', source)(api);

vi.doMock('../src/runtime/tracing-bridge.js', () => ({ tracingProvider: tracing }));
const { trace, traceHttp, traceOperation } = await import('../src/runtime/tracing.js');

const ERROR = { code: api.SpanStatusCode.ERROR };
const UNSET = { code: api.SpanStatusCode.UNSET };
const upgrade = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' };

beforeEach(() => exporter.reset());
afterAll(() => { api.trace.disable(); api.propagation.disable(); });

it('links a message to its upgrade and starts a trace of its own', () => {
	traceOperation('adapter.websocket.message', { kind: 'consumer', parent: null, link: upgrade }, () => {});
	const [span] = exporter.getFinishedSpans();
	expect(span.links.map(({ context }) => context)).toMatchObject([{ traceId: upgrade.traceparent.slice(3, 35), spanId: upgrade.traceparent.slice(36, 52) }]);
	expect(span.spanContext().traceId).not.toBe(upgrade.traceparent.slice(3, 35));
	tracing.startSpan('unreadable link', { kind: 'internal', parent: null, links: [{ traceparent: 'x' }], attributes: {} }).end();
	expect(exporter.getFinishedSpans()[1].links).toEqual([]);
});

it.each([
	['an Error', () => { throw new TypeError('secret text'); }, ERROR, 'TypeError'],
	['a rejection', async () => { throw new RangeError('secret text'); }, ERROR, 'RangeError'],
	['error(500)', () => error(500, 'broken'), ERROR, expect.any(String)],
	['error(404)', () => error(404, 'missing'), UNSET, undefined],
	['redirect()', () => redirect(303, '/login'), UNSET, undefined],
	['nothing', () => 1, UNSET, undefined]
])('ends a span that threw %s with its status', async (_name, fn, status, type) => {
	try { await trace.run('work', {}, fn); } catch { /* the caller's business */ }
	const [span] = exporter.getFinishedSpans();
	// The status carries no text of the error.
	expect(span.status).toEqual(status);
	expect(span.attributes['error.type']).toEqual(type);
});

it('keeps the name of the exception on the 500 that answers it', async () => {
	const lines = [];
	const res = { writeStatus(line) { lines.push(line); return this; } };
	await traceHttp('adapter.http.ssr', res, { kind: 'server' }, async (span) => {
		const { recordTraceException } = await import('../src/runtime/tracing.js');
		recordTraceException(span, new TypeError('x'));
		res.writeStatus('500 Internal Server Error');
	});
	const [span] = exporter.getFinishedSpans();
	expect(lines).toEqual(['500 Internal Server Error']);
	expect(span.status).toEqual(ERROR);
	expect(span.attributes).toMatchObject({ 'error.type': 'TypeError', 'http.response.status_code': 500 });
});
