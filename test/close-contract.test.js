// The close contract has one definition (src/runtime/utils/close-contract.js),
// published through `svelte-adapter-uws/connection`. These tests pin its
// values, the hold-or-leave rule, and that every surface reads that one
// definition: the runtime, createTestServer, the Vite dev plugin and the client
// take the codes from it, and the presence plugin takes its grace decision from
// the exported predicate rather than a table of its own.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as connection from '../src/connection.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { mockPlatform, mockWs } from './_helpers.js';
import { expectStatement } from './helpers/source-pins.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const DEFINITION = 'src/runtime/utils/close-contract.js';
const HELD = [1000, 1001, 1005, 1006, 1011, 1012, 1014];

/** The rule as the protocol text states it, written out independently. */
const oracle = (code, leave) => leave !== true && HELD.includes(code);

/** Every close code a surface can report, and the shapes a context may arrive in. */
const CODES = [undefined, null, NaN, '1000', 1000.5, -1, ...Array.from({ length: 5000 }, (_, i) => i), 5000, 65535];
const LEAVES = [undefined, false, true, 'true', 1];

/**
 * Count the cases where `decide` disagrees with the oracle. A failure prints the
 * count and the first few cases, never the whole domain.
 */
function disagreements(decide) {
	let count = 0;
	const sample = [];
	for (const code of CODES) {
		for (const leave of LEAVES) {
			if (decide(code, leave) === oracle(code, leave)) continue;
			count++;
			if (sample.length < 5) sample.push(String(code) + '/' + String(leave));
		}
	}
	return { count, sample: sample.join(', ') };
}

describe('the close contract values', () => {
	it('names the leave code, the revocation code and the registered reasons', () => {
		expect(connection.LEAVE_CLOSE_CODE).toBe(4410);
		expect(connection.REVOCATION_CLOSE_CODE).toBe(4403);
		expect([...connection.REVOCATION_REASONS]).toEqual(['session_revoked', 'user_banned', 'tenant_suspended', 'replaced', 'policy']);
		expect(Object.isFrozen(connection.REVOCATION_REASONS)).toBe(true);
		expect(() => { /** @type {any} */ (connection.REVOCATION_REASONS).push('x'); }).toThrow(TypeError);
	});

	it('holds only after a drop, a navigation or a restart, and never after a leave', () => {
		const { count, sample } = disagreements((code, leave) => connection.mayHoldAfterClose({ code, leave }));
		expect(count, 'cases that disagree with the rule: ' + sample).toBe(0);
		for (const code of HELD) expect(connection.mayHoldAfterClose({ code }), String(code)).toBe(true);
		for (const code of [4410, 4403, 4401, 1008, 1013, 4429, 4000, 1002, 1003, 1015]) {
			expect(connection.mayHoldAfterClose({ code, leave: false }), String(code)).toBe(false);
		}
		expect(connection.mayHoldAfterClose({ code: 1006, leave: true })).toBe(false);
	});

	it('ends the state for a context that carries no code, or no context at all', () => {
		for (const close of [undefined, null, {}, { leave: false }, 1006, '1006', [1006]]) {
			expect(connection.mayHoldAfterClose(/** @type {any} */ (close)), JSON.stringify(close) ?? String(close)).toBe(false);
		}
	});
});

describe('PROTOCOL.md section 3.7 states the same rule', () => {
	// The WebSocket close codes by their registered names (RFC 6455 section
	// 7.4.1 and the IANA registry). Section 3.7 names the held ones this way,
	// because its frozen text gives a wire meaning only to codes a peer can
	// send, and 1005 and 1006 are reported locally.
	const NAMED = {
		'normal closure': 1000, 'going away': 1001, 'protocol error': 1002, 'unsupported data': 1003,
		'no status received': 1005, 'abnormal closure': 1006, 'invalid frame payload data': 1007,
		'policy violation': 1008, 'message too big': 1009, 'mandatory extension': 1010, 'internal error': 1011,
		'service restart': 1012, 'try again later': 1013, 'bad gateway': 1014, 'tls handshake': 1015
	};

	it('names exactly the held codes, and every code it says ends the state does', () => {
		const protocol = readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8').replace(/\r\n/g, '\n');
		const section = protocol.slice(protocol.indexOf('### 3.7 '), protocol.indexOf('### 3.8 '));
		const paragraph = section.split('\n\n').find((p) => p.startsWith('The reference server holds per-user state'));
		expect(paragraph, 'the held-state paragraph of section 3.7').toBeTruthy();
		const flat = paragraph.replace(/\s+/g, ' ');
		const list = /the WebSocket close codes named (.+?), and never after the client's `4410`/.exec(flat);
		expect(list, 'the list of held close codes').not.toBeNull();
		const names = list[1].split(/, (?:and )?| and /);
		const codes = names.map((name) => NAMED[name]);
		expect(codes.includes(undefined), 'an unknown close code name in: ' + names.join(' | ')).toBe(false);
		expect([...codes].sort((a, b) => a - b)).toEqual(HELD);
		for (const [name, code] of Object.entries(NAMED)) {
			expect(connection.mayHoldAfterClose({ code }), name).toBe(codes.includes(code));
		}
		const ending = flat.slice(flat.indexOf('Every other close ends that state at once'));
		expect(ending).toContain('try again later');
		const numbered = [...ending.matchAll(/`(\d{4})`/g)].map((m) => Number(m[1]));
		expect(numbered).toEqual([1008, 4401, 4403, 4429, 4403]);
		for (const code of numbered) expect(connection.mayHoldAfterClose({ code }), String(code)).toBe(false);
	});
});

describe('the presence plugin decides grace by the exported rule', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('holds exactly the closes mayHoldAfterClose accepts, over every code and leave shape', () => {
		const presence = createPresence({ heartbeat: 0, grace: 60_000, select: (u) => ({ id: u.id }) });
		const platform = mockPlatform();
		let n = 0;
		const held = (code, leave) => {
			const ws = mockWs({ id: 'u' + n++ });
			presence.hooks.subscribe(ws, 'room', { platform });
			presence.hooks.close(ws, { platform, code, leave });
			const kept = presence.count('room') === 1;
			presence.clear();
			return kept;
		};
		const { count, sample } = disagreements(held);
		expect(count, 'closes presence decides differently: ' + sample).toBe(0);
		expect(n).toBe(CODES.length * LEAVES.length);
	});
});

/** @param {string} dir @returns {string[]} repository-relative paths of every .js file */
function sources(dir) {
	return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const rel = dir + '/' + entry.name;
		return entry.isDirectory() ? sources(rel) : entry.name.endsWith('.js') ? [rel] : [];
	});
}

/** @param {string} rel */
function ast(rel) {
	return parse(readFileSync(path.join(root, rel), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
}

/** Visit every node of a tree. @param {any} node @param {(node: any) => void} visit */
function walk(node, visit) {
	if (!node || typeof node.type !== 'string') return;
	visit(node);
	for (const key of Object.keys(node)) {
		const value = node[key];
		if (Array.isArray(value)) for (const child of value) walk(child, visit);
		else if (value && typeof value.type === 'string') walk(value, visit);
	}
}

/** The names a module imports from the close contract, by source file. @param {string} rel */
function contractImports(rel) {
	const names = [];
	for (const node of ast(rel).body) {
		if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration') continue;
		if (!node.source) continue;
		const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), node.source.value));
		if (target !== DEFINITION) continue;
		for (const spec of node.specifiers) names.push(spec.local?.name ?? spec.exported?.name);
	}
	return names.sort();
}

describe('one definition for every surface', () => {
	const files = sources('src');

	it('spells 4410 and 4403 as numbers only in the definition', () => {
		const offenders = [];
		for (const rel of files) {
			if (rel === DEFINITION) continue;
			walk(ast(rel), (node) => {
				if (node.type === 'Literal' && (node.value === 4410 || node.value === 4403)) offenders.push(rel + ':' + node.start + ' ' + node.value);
			});
		}
		expect(offenders).toEqual([]);
	});

	it('decides by a held close code nowhere but the definition', () => {
		// A table, a switch or a comparison on a code the rule holds is how a
		// surface would decide hold-or-leave on its own. A file that reads such
		// a code for another purpose is named here with that purpose.
		const OTHER_PURPOSE = {
			'src/runtime/transport-metrics.js': 'labels the connection-duration metric clean or abnormal; holds no per-user state'
		};
		const isHeld = (node) => node?.type === 'Literal' && HELD.includes(node.value);
		const hits = new Map();
		for (const rel of files) {
			if (rel === DEFINITION) continue;
			walk(ast(rel), (node) => {
				const found =
					(node.type === 'ArrayExpression' && node.elements.some(isHeld)) ||
					(node.type === 'SwitchStatement' && node.cases.some((c) => isHeld(c.test))) ||
					(node.type === 'BinaryExpression' && /^[!=]==?$/.test(node.operator) && (isHeld(node.left) || isHeld(node.right)));
				if (found) hits.set(rel, [...(hits.get(rel) ?? []), node.type + '@' + node.start]);
			});
		}
		const offenders = [...hits].filter(([rel]) => !Object.hasOwn(OTHER_PURPOSE, rel)).map(([rel, at]) => rel + ' ' + at.join(','));
		expect(offenders).toEqual([]);
		// An exemption for a file that no longer reads a held code is dropped.
		for (const rel of Object.keys(OTHER_PURPOSE)) expect(hits.has(rel), rel).toBe(true);
	});

	it('has the runtime, createTestServer and the Vite dev plugin report leave from the shared code', () => {
		for (const rel of ['src/runtime/handler.js', 'src/testing.js', 'src/vite.js']) {
			expect(contractImports(rel), rel).toEqual(['LEAVE_CLOSE_CODE']);
			const leaves = [];
			walk(ast(rel), (node) => {
				if (node.type !== 'Property' || node.key?.name !== 'leave') return;
				const v = node.value;
				leaves.push(v.type === 'BinaryExpression' && v.operator === '===' && v.left.name === 'code' && v.right.name === 'LEAVE_CLOSE_CODE');
			});
			// The close context is built twice on each surface: with and without
			// the per-connection stats.
			expect(leaves, rel).toEqual([true, true]);
		}
	});

	it('has the client and the warning read the codes from the definition', () => {
		expect(contractImports('src/client-connection.js')).toEqual(['LEAVE_CLOSE_CODE', 'REVOCATION_CLOSE_CODE']);
		expect(contractImports('src/runtime/utils/revocation-reason.js')).toEqual(['REVOCATION_CLOSE_CODE', 'REVOCATION_REASONS']);
		expect(contractImports('src/connection.js')).toEqual(['LEAVE_CLOSE_CODE', 'REVOCATION_CLOSE_CODE', 'REVOCATION_REASONS', 'mayHoldAfterClose']);
	});

	it('has the presence close hook hand its whole context to the exported rule', () => {
		const rel = 'src/plugins/presence/server.js';
		expect(contractImports(rel)).toEqual(['mayHoldAfterClose']);
		const source = readFileSync(path.join(root, rel), 'utf8');
		const start = source.indexOf('\t\t\tclose(ws, ctx) {');
		expect(start, 'the presence close hook').toBeGreaterThan(-1);
		const hook = source.slice(start, source.indexOf("}, ['subscribe'])", start));
		expectStatement(hook, 'leaveAll(ws, ctx.platform, mayHoldAfterClose(ctx));', 'presence holds by the exported rule');
	});

	it('keeps the definition free of imports, so the connection subpath stays one module deep', () => {
		const body = ast(DEFINITION).body;
		expect(body.filter((node) => node.type === 'ImportDeclaration' || node.source)).toEqual([]);
	});
});
