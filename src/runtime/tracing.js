import { AsyncLocalStorage } from 'node:async_hooks';
import { tracingProvider } from './tracing-bridge.js';
import { diagnosticError } from './diagnostic.js';
import {
	normalizeTraceContext,
	extractTraceContext,
	injectTraceContext
} from '../trace-context.js';

const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const active = new AsyncLocalStorage();

const provider = tracingProvider && typeof tracingProvider.startSpan === 'function'
	? tracingProvider
	: null;

export const tracingEnabled = provider !== null;

export { normalizeTraceContext, extractTraceContext, injectTraceContext };

/** @returns {{ traceparent: string, tracestate?: string } | null} */
export function activeTraceContext() {
	return active.getStore() ?? null;
}

/**
 * Resolve the connection fallback only outside an explicit context boundary.
 * @param {{ connectionTraceContext?: { traceparent: string, tracestate?: string } | null }} connection
 * @returns {{ traceparent: string, tracestate?: string } | null}
 */
export function resolveTraceContext(connection) {
	const context = active.getStore();
	return context === undefined ? connection.connectionTraceContext ?? null : context;
}

/**
 * Run work with a validated W3C context as the active context. Null or invalid
 * contexts clear inherited context for this callback and its async descendants.
 * @template T
 * @param {unknown} context
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithTraceContext(context, fn) {
	const normalized = normalizeTraceContext(context);
	return active.run(normalized, fn);
}

function contextFromSpan(span, parent) {
	let candidate = null;
	try {
		candidate = span?.traceContext ?? span?.context ?? null;
		if (typeof candidate === 'function') candidate = candidate.call(span);
	} catch {}
	const normalized = normalizeTraceContext(candidate);
	if (normalized !== null) return normalized;
	let otel = null;
	try { if (typeof span?.spanContext === 'function') otel = span.spanContext(); } catch {}
	if (otel && /^[0-9a-f]{32}$/.test(otel.traceId) && otel.traceId !== ZERO_TRACE_ID &&
		/^[0-9a-f]{16}$/.test(otel.spanId) && otel.spanId !== ZERO_SPAN_ID) {
		const flags = Number.isInteger(otel.traceFlags) ? (otel.traceFlags & 0xff) : 0;
		return {
			traceparent: '00-' + otel.traceId + '-' + otel.spanId + '-' + flags.toString(16).padStart(2, '0'),
			...(parent?.tracestate === undefined ? {} : { tracestate: parent.tracestate })
		};
	}
	return parent;
}

// OpenTelemetry's SpanStatusCode.ERROR.
const ERROR_STATUS = Object.freeze({ code: 2 });

/** Spans that named their failure by an exception. @type {WeakSet<object>} */
const failed = new WeakSet();

/**
 * Whether the thrown value is an answer rather than a failure: what SvelteKit's
 * redirect() and error() below 500 throw is no Error and carries its status.
 * @param {any} error
 */
function isAnswer(error) {
	try { return !(error instanceof Error) && Number.isInteger(error?.status) && error.status < 500; }
	catch { return false; }
}

/**
 * Send a bounded exception to the provider without exposing the original value,
 * and mark the span as failed.
 * @param {any} span
 * @param {unknown} error
 */
export function recordTraceException(span, error) {
	if (span == null) return;
	const { name, code, message } = diagnosticError(error);
	const projected = new Error(message);
	projected.name = name;
	if (code !== null) /** @type {any} */ (projected).code = code;
	projected.stack = undefined;
	try { span.recordException?.(projected); } catch {}
	if (isAnswer(error)) return;
	failed.add(span);
	try { span.setAttribute?.('error.type', name); } catch {}
	try { span.setStatus?.(ERROR_STATUS); } catch {}
}

function finishSpan(span) {
	try { span?.end?.(); } catch {}
}

/**
 * Start one optional vendor-neutral span and keep its W3C context active across
 * synchronous and asynchronous work. A provider receives only plain data and
 * may adapt it to OpenTelemetry, another tracer, or a test recorder.
 *
 * @template T
 * @param {string} name
 * @param {{ kind?: 'server' | 'consumer' | 'producer' | 'internal', parent?: unknown, link?: unknown, attributes?: Record<string, string | number | boolean> }} options
 * @param {(span: unknown) => T} fn
 * @returns {T}
 */
export function traceOperation(name, options, fn) {
	if (provider === null) return fn(null);
	const requested = options?.parent;
	const parent = requested === null ? null : normalizeTraceContext(requested) ?? activeTraceContext();
	let span = null;
	try {
		const spanOptions = {
			kind: options?.kind ?? 'internal',
			parent,
			attributes: options?.attributes ?? {}
		};
		const link = normalizeTraceContext(options?.link);
		if (link) spanOptions.links = [link];
		span = provider.startSpan(name, spanOptions);
	} catch {
		return active.run(parent, () => fn(null));
	}
	const context = contextFromSpan(span, parent);
	const execute = () => {
		let result;
		try { result = fn(span); }
		catch (error) { recordTraceException(span, error); finishSpan(span); throw error; }
		if (result && typeof result.then === 'function') {
			return result.then(
				(value) => { finishSpan(span); return value; },
				(error) => { recordTraceException(span, error); finishSpan(span); throw error; }
			);
		}
		finishSpan(span);
		return result;
	};
	return active.run(context, execute);
}

/**
 * A span for one HTTP request that also gets the status code of the answer. From
 * 500 on it is marked as failed; a 4xx is no failure of a server.
 *
 * @template T
 * @param {string} name
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {Parameters<typeof traceOperation>[1]} options
 * @param {(span: unknown) => T} fn
 * @returns {T}
 */
export function traceHttp(name, res, options, fn) {
	return traceOperation(name, options, (/** @type {any} */ span) => {
		if (span === null) return fn(span);
		const { writeStatus } = res;
		const tracedWriteStatus = (/** @type {any} */ line) => {
			const status = parseInt(String(line), 10);
			try { span.setAttribute?.('http.response.status_code', status); } catch {}
			if (status >= 500) {
				if (!failed.has(span)) try { span.setAttribute?.('error.type', String(status)); } catch {}
				try { span.setStatus?.(ERROR_STATUS); } catch {}
			}
			return writeStatus.call(res, line);
		};
		res.writeStatus = tracedWriteStatus;
		return fn(span);
	});
}

export const trace = Object.freeze({
	get enabled() { return tracingEnabled; },
	current: activeTraceContext,
	extract: extractTraceContext,
	inject(carrier, context = activeTraceContext()) { return injectTraceContext(carrier, context); },
	run: traceOperation,
	withContext: runWithTraceContext
});
