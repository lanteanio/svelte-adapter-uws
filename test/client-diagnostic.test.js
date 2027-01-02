// The browser client writes its diagnostic lines with src/client-diagnostic.js
// so the server's observability manifest stays out of browser bundles. That
// formatter skips validation because every client call site passes fixed
// metadata, so this test holds both halves of that bargain: each call site in
// the client passes literals the server formatter accepts, and for those
// inputs the two formatters write the same line byte for byte.

import { readFileSync } from 'node:fs';
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';
import { formatDiagnostic as formatClientDiagnostic } from '../src/client-diagnostic.js';
import { formatDiagnostic, normalizeDiagnosticMessage } from '../src/runtime/diagnostic-format.js';

const CLIENT_MODULES = ['src/client.js', 'src/client-connection.js', 'src/client-managed-topics.js', 'src/client-topics.js', 'src/client-ingress.js', 'src/client-diagnostic.js', 'src/plugins/crdt/channel.js'];
const FIXED_FIELDS = ['severity', 'component', 'event', 'message'];

/** @param {any} node @param {(node: any) => void} visit */
function walk(node, visit) {
	if (!node || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) for (const child of value) walk(child, visit);
		else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value, visit);
	}
}

/** Every formatDiagnostic(...) call in a client module, with its fixed fields. */
function callSites(file) {
	const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
	const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
	const sites = [];
	walk(ast, (node) => {
		if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'formatDiagnostic') return;
		const where = `${file}:${node.loc.start.line}`;
		expect(node.arguments.length, `${where} passes the fixed fields and at most attributes`).toBeLessThanOrEqual(FIXED_FIELDS.length + 1);
		/** @type {Record<string, string>} */
		const fixed = { source: 'svelte-adapter-uws' };
		FIXED_FIELDS.forEach((field, i) => {
			expect(node.arguments[i]?.type, `${where} ${field} must be a string literal`).toBe('Literal');
			expect(typeof node.arguments[i].value, `${where} ${field}`).toBe('string');
			fixed[field] = node.arguments[i].value;
		});
		sites.push({ where, fixed });
	});
	return sites;
}

const sites = CLIENT_MODULES.flatMap(callSites);

const ATTRIBUTES = [
	undefined,
	null,
	{ topic: 'room', ref: 1, epoch: 7 },
	{ topic: 'caf\u00e9 \u202e \u4e2d\u6587', reason: 'RATE_LIMITED', ref: 'r-1', help: 'https://svti.me/subscribe-denied' },
	{ code: 'CONTROL_FRAME_TOO_LARGE', limit: null, size: 9000 },
	{ reason: 'concurrency_limit', scope: 'connection', retryAfterMs: 250, nested: ['\u0001', '\u007f', { deep: '\ud83d\ude00' }] }
];

describe('client diagnostic lines', () => {
	it('finds the call sites it checks', () => {
		expect(sites.length).toBeGreaterThanOrEqual(8);
		for (const file of ['src/client-connection.js', 'src/client-managed-topics.js', 'src/client-topics.js', 'src/client-ingress.js', 'src/plugins/crdt/channel.js']) {
			expect(sites.some((site) => site.where.startsWith(file + ':')), file).toBe(true);
		}
	});

	it('passes metadata the server formatter accepts, and messages it would not rewrite', () => {
		for (const { where, fixed } of sites) {
			expect(() => formatDiagnostic(fixed), where).not.toThrow();
			expect(normalizeDiagnosticMessage(fixed.message), where).toBe(fixed.message);
		}
	});

	it('writes the same line as the server formatter for every call site', () => {
		for (const { where, fixed } of sites) {
			for (const attributes of ATTRIBUTES) {
				const input = attributes === undefined ? { ...fixed } : { ...fixed, attributes };
				expect(formatClientDiagnostic(fixed.severity, fixed.component, fixed.event, fixed.message, attributes), where).toBe(formatDiagnostic(input));
			}
		}
	});
});
