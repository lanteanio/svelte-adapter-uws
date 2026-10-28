// Compare same-origin checks with a per-call RegExp and a suffix check.
// Rotate baseline, candidate and identical-control arms over the same inputs.
// Each arm must answer every case correctly before its timing is measured.
//
// The Origin check runs once per WebSocket upgrade (per new connection),
// so this is per-request not per-message. Still on a hot path under
// high-fan-in workloads.
//
// Usage:
//   node bench/micro-origin.mjs [iterations] [rounds]
// Defaults: 5_000_000 iterations, 10 rounds.

import assert from 'node:assert/strict';
import { isOriginAllowed as extracted } from '../src/runtime/utils/origin.js';
import { invalidHost } from '../src/runtime/utils/request-target.js';

const ITERATIONS = parseInt(process.argv[2] || '5000000', 10);
const ROUNDS = parseInt(process.argv[3] || '10', 10);

// The same-origin implementation with a per-call anchored RegExp.
function baseline(reqOrigin, headers, ctx) {
	if (ctx.allowedOrigins === '*') return true;
	if (!reqOrigin) return ctx.hasUpgradeHook;
	if (ctx.allowedOrigins === 'same-origin') {
		try {
			const parsed = new URL(reqOrigin);
			if (ctx.pinnedOrigin) return parsed.origin === new URL(ctx.pinnedOrigin).origin;
			const requestHost = (ctx.hostHeader && headers[ctx.hostHeader]) || headers['host'];
			if (!requestHost || invalidHost(requestHost)) return false;
			const requestScheme = ctx.protocolHeader
				? (headers[ctx.protocolHeader] || (ctx.isTls ? 'https' : 'http'))
				: (ctx.isTls ? 'https' : 'http');
			const requestPort = ctx.portHeader ? headers[ctx.portHeader] : undefined;
			let expectedHost = requestHost;
			if (requestPort) expectedHost = requestHost.replace(/:[0-9]*$/, '') + ':' + requestPort;
			const defaultPort = requestScheme === 'https' ? '443' : '80';
			expectedHost = expectedHost.replace(new RegExp(':' + defaultPort + '$'), '');
			return parsed.host === expectedHost && parsed.protocol === requestScheme + ':';
		} catch {
			return false;
		}
	}
	if (Array.isArray(ctx.allowedOrigins)) return ctx.allowedOrigins.includes(reqOrigin);
	return false;
}

// Realistic input mix. The Origin validation in production sees a
// blend of same-origin success (the common case for a browser app
// hosted at the same origin), '*' wildcard (some public APIs), array
// allowlist (typical multi-tenant), and the rare malformed Origin.
const INPUTS = [
	// Same-origin success (browser app, no proxy headers)
	{
		reqOrigin: 'https://example.com',
		headers: { host: 'example.com', origin: 'https://example.com' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: false }
	},
	// Same-origin success with default port stripping
	{
		reqOrigin: 'https://example.com',
		headers: { host: 'example.com:443', origin: 'https://example.com' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: false }
	},
	// Same-origin success with proxy headers
	{
		reqOrigin: 'https://api.example.com',
		headers: {
			host: 'internal',
			origin: 'https://api.example.com',
			'x-forwarded-host': 'api.example.com',
			'x-forwarded-proto': 'https'
		},
		ctx: {
			allowedOrigins: 'same-origin',
			hostHeader: 'x-forwarded-host',
			protocolHeader: 'x-forwarded-proto',
			isTls: false,
			hasUpgradeHook: true
		}
	},
	// Same-origin reject (mismatched host)
	{
		reqOrigin: 'https://evil.com',
		headers: { host: 'example.com', origin: 'https://evil.com' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: false }
	},
	// Wildcard
	{
		reqOrigin: 'https://anywhere.com',
		headers: { host: 'example.com', origin: 'https://anywhere.com' },
		ctx: { allowedOrigins: '*', isTls: true, hasUpgradeHook: false }
	},
	// Array allowlist member
	{
		reqOrigin: 'https://app.example.com',
		headers: { host: 'api.example.com', origin: 'https://app.example.com' },
		ctx: {
			allowedOrigins: ['https://app.example.com', 'https://admin.example.com'],
			isTls: true,
			hasUpgradeHook: false
		}
	},
	// Array allowlist non-member
	{
		reqOrigin: 'https://other.com',
		headers: { host: 'api.example.com', origin: 'https://other.com' },
		ctx: {
			allowedOrigins: ['https://app.example.com', 'https://admin.example.com'],
			isTls: true,
			hasUpgradeHook: false
		}
	},
	// No Origin header, no upgrade hook -> reject
	{
		reqOrigin: undefined,
		headers: { host: 'example.com' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: false }
	},
	// No Origin header with upgrade hook -> accept (non-browser client)
	{
		reqOrigin: undefined,
		headers: { host: 'example.com' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: true }
	},
	// Malformed Origin header (URL parse throws)
	{
		reqOrigin: 'not a url',
		headers: { host: 'example.com', origin: 'not a url' },
		ctx: { allowedOrigins: 'same-origin', isTls: true, hasUpgradeHook: false }
	}
];

for (const [scheme, host] of [
	['http', 'example.com:8080'], ['https', 'example.com:4433'],
	['http', '[2001:80::1]'], ['https', '[2001:443::1]']
]) INPUTS.push({ reqOrigin: `${scheme}://${host}`, headers: { host },
	ctx: { allowedOrigins: 'same-origin', isTls: scheme === 'https', hasUpgradeHook: false } });
INPUTS.push({ reqOrigin: 'https://example.com:8443',
	headers: { host: 'example.com:3000', 'x-forwarded-port': '8443' },
	ctx: { allowedOrigins: 'same-origin', isTls: true, portHeader: 'x-forwarded-port', hasUpgradeHook: false } });
const EXPECTED = [true, true, true, false, true, true, false, false, true, false, true, true, true, true, true];
const ARMS = { baseline, candidate: extracted, control: baseline };
for (const [name, fn] of Object.entries(ARMS)) {
	for (const [i, input] of INPUTS.entries()) {
		assert.equal(fn(input.reqOrigin, input.headers, input.ctx), EXPECTED[i], `${name} case ${i}`);
	}
}

function median(xs) {
	const s = [...xs].sort((a, b) => a - b);
	const n = s.length;
	return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function stddev(xs) {
	const m = mean(xs);
	return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

function runOnce(fn) {
	const t0 = performance.now();
	let acc = 0;
	for (let i = 0; i < ITERATIONS; i++) {
		const input = INPUTS[i % INPUTS.length];
		if (fn(input.reqOrigin, input.headers, input.ctx)) acc++;
	}
	const t1 = performance.now();
	return { ms: t1 - t0, acc };
}

console.log(`Node ${process.version}, ${ITERATIONS.toLocaleString()} iterations x ${ROUNDS} rounds`);
console.log(`isOriginAllowed (${INPUTS.length} checked cases, including 80xx ports and IPv6)`);

// Warmup
for (let i = 0; i < 3; i++) for (const fn of Object.values(ARMS)) runOnce(fn);
const samples = Object.fromEntries(Object.keys(ARMS).map(name => [name, []]));
const names = Object.keys(ARMS);
for (let r = 0; r < ROUNDS; r++) {
	const order = names.slice(r % names.length).concat(names.slice(0, r % names.length));
	let accumulator;
	for (const name of order) {
		const result = runOnce(ARMS[name]);
		if (accumulator !== undefined) assert.equal(result.acc, accumulator, 'timed arms must agree');
		accumulator = result.acc;
		samples[name].push(result.ms);
	}
	console.log(`  Round ${r + 1}/${ROUNDS}: ` + names.map(name => `${name} ${samples[name].at(-1).toFixed(1)}ms`).join('  '));
}
for (const name of names) console.log(`${name}: median ${median(samples[name]).toFixed(2)}ms; stddev ${stddev(samples[name]).toFixed(2)}ms`);
const base = median(samples.baseline);
for (const name of ['candidate', 'control']) console.log(`${name} vs baseline: ${((median(samples[name]) / base - 1) * 100).toFixed(2)}% elapsed`);
