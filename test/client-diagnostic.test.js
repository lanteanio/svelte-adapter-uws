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

const CLIENT_MODULES = ['src/client.js', 'src/client-connection.js', 'src/client-topics.js', 'src/client-ingress.js', 'src/client-diagnostic.js', 'src/plugins/crdt/channel.js'];
const FIXED_FIELDS = ['source', 'component', 'event', 'severity', 'message'];

/** @param {any} node @param {(node: any) => void} visit */
function walk(node, visit) {
	if (!node || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) for (const child of value) walk(child, visit);
		else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value, visit);
	}
}

/** Every formatDiagnostic({...}) call in a client module, with its fixed fields. */
function callSites(file) {
	const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
	const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
	const sites = [];
	walk(ast, (node) => {
		if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'formatDiagnostic') return;
		const [arg] = node.arguments;
		const where = `${file}:${node.loc.start.line}`;
		expect(arg?.type, where).toBe('ObjectExpression');
		/** @type {Record<string, string>} */
		const fixed = {};
		for (const property of arg.properties) {
			const key = property.key?.name ?? property.key?.value;
			if (!FIXED_FIELDS.includes(key)) continue;
			expect(property.value.type, `${where} ${key} must be a string literal`).toBe('Literal');
			expect(typeof property.value.value, `${where} ${key}`).toBe('string');
			fixed[key] = property.value.value;
		}
		expect(Object.keys(fixed).sort(), where).toEqual([...FIXED_FIELDS].sort());
		const keys = arg.properties.map((property) => property.key?.name ?? property.key?.value);
		expect(keys.filter((key) => !FIXED_FIELDS.includes(key) && key !== 'attributes'), `${where} passes only the fixed fields and attributes`).toEqual([]);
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
		for (const file of ['src/client-connection.js', 'src/client-topics.js', 'src/client-ingress.js', 'src/plugins/crdt/channel.js']) {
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
				expect(formatClientDiagnostic(input), where).toBe(formatDiagnostic(input));
			}
		}
	});
});
