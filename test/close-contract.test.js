// The close contract has one definition (src/runtime/utils/close-contract.js),
// published through `svelte-adapter-uws/connection`. These tests pin its
// values, the hold-or-leave rule, and that every surface reads that one
// definition: the runtime, createTestServer, the Vite dev plugin and the client
// take the codes from it, and the presence plugin takes its grace decision from
// the exported predicate rather than a table of its own.

import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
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

	it('holds only after a drop, a navigation, a server fault or a restart, and never after a leave', () => {
		const { count, sample } = disagreements((code, leave) => connection.mayHoldAfterClose({ code, leave }));
		expect(count, 'cases that disagree with the rule: ' + sample).toBe(0);
		for (const code of HELD) expect(connection.mayHoldAfterClose({ code }), String(code)).toBe(true);
		for (const code of [4410, 4403, 4401, 1008, 1013, 4429, 4000, 1002, 1003, 1015]) {
			expect(connection.mayHoldAfterClose({ code, leave: false }), String(code)).toBe(false);
		}
		expect(connection.mayHoldAfterClose({ code: 1006, leave: true })).toBe(false);
	});

	it('holds a 1013 only for a server-marked recovery without leave intent', () => {
		expect(connection.mayHoldAfterClose({ code: 1013, recovery: true })).toBe(true);
		expect(connection.mayHoldAfterClose({ code: 1013, recovery: true, leave: true })).toBe(false);
		expect(connection.mayHoldAfterClose({ code: 1013, recovery: false })).toBe(false);
		expect(connection.mayHoldAfterClose({ code: 4403, recovery: true })).toBe(false);
	});

	it('ends the state for a context that carries no code, or no context at all', () => {
		for (const close of [undefined, null, {}, { leave: false }, 1006, '1006', [1006]]) {
			expect(connection.mayHoldAfterClose(/** @type {any} */ (close)), JSON.stringify(close) ?? String(close)).toBe(false);
		}
	});
});

describe('PROTOCOL.md section 3.7 states the same rule', () => {
	// The WebSocket close codes by their registered names (RFC 6455 section
	// 7.4.1 and the IANA registry). Section 3.7 names the held ones this way
	// rather than by number: the frozen sections' numbered close codes are
	// sealed as the ones the protocol itself gives a wire meaning, and this
	// paragraph describes what the reference server does after codes whose
	// meaning RFC 6455 already fixes, 1005 and 1006 among them, which are only
	// ever reported locally. This test is what ties the names to the code.
	const NAMED = {
		'normal closure': 1000, 'going away': 1001, 'protocol error': 1002, 'unsupported data': 1003,
		'no status received': 1005, 'abnormal closure': 1006, 'invalid frame payload data': 1007,
		'policy violation': 1008, 'message too big': 1009, 'mandatory extension': 1010, 'internal error': 1011,
		'service restart': 1012, 'try again later': 1013, 'bad gateway': 1014, 'tls handshake': 1015
	};

	it('names exactly the held codes, and every code it says ends the entry does', () => {
		const protocol = readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8').replace(/\r\n/g, '\n');
		const section = protocol.slice(protocol.indexOf('### 3.7 '), protocol.indexOf('### 3.8 '));
		const paragraph = section.split('\n\n').find((p) => p.startsWith("The reference server's presence plugin, when given a grace window"));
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
		// The sentence that lists the closes ending the entry: a held code there,
		// by number, by registered name or by a cause the paragraph gives for a
		// held close, contradicts the rule.
		const from = flat.indexOf('Every other close ends the entry at once');
		const to = flat.indexOf('an application chose.', from);
		expect(from, 'the sentence listing the closes that end the entry').toBeGreaterThan(-1);
		expect(to, 'the end of that sentence').toBeGreaterThan(from);
		const ending = flat.slice(from, to).toLowerCase().replace(/-/g, ' ');
		const listed = [
			...[...ending.matchAll(/\b(\d{4})\b/g)].map((m) => Number(m[1])),
			...Object.keys(NAMED).filter((name) => ending.includes(name)).map((name) => NAMED[name])
		];
		expect(listed, 'the refusal, revocation and throttling codes the sentence lists').toEqual(expect.arrayContaining([1008, 4401, 4403, 4429, 1013]));
		expect(listed.filter((code) => connection.mayHoldAfterClose({ code })), 'held codes listed as ending the entry').toEqual([]);
		// Causes are matched by the start of a word in the list after the colon,
		// using each cause's last word (reload, navigation, drop, fault,
		// restart), so "a drop", "a restart" or "network drops" count as well.
		const kind = /the kind (.+?) produces:/.exec(flat);
		expect(kind, 'the causes the paragraph gives for a held close').not.toBeNull();
		const causes = kind[1].toLowerCase().replace(/-/g, ' ').split(/,? (?:and|or) |, /).map((cause) => cause.trim().split(' ').pop());
		expect(causes, 'one word per cause').toEqual(expect.arrayContaining(['reload', 'navigation', 'drop', 'fault', 'restart']));
		const words = ending.slice(ending.indexOf(':') + 1).split(/[^a-z]+/);
		expect(causes.filter((cause) => words.some((word) => word.startsWith(cause))), 'a cause of a held close listed as ending the entry').toEqual([]);
		expect(flat).toContain("A revoked user's entry ends with the `4403` that revokes it");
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
	for (const key in node) {
		if (!Object.hasOwn(node, key)) continue;
		const value = node[key];
		if (Array.isArray(value)) for (const child of value) walk(child, visit);
		else if (value && typeof value.type === 'string') walk(value, visit);
	}
}

function findCloseUses(rel, text) {
	const duplicateCodes = [];
	const heldReads = [];
	const isHeld = (node) => node?.type === 'Literal' && HELD.includes(node.value);
	walk(parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }), (node) => {
		if (node.type === 'Literal' && (node.value === 4410 || node.value === 4403)) {
			duplicateCodes.push(rel + ':' + node.start + ' ' + node.value);
		}
		const readsHeld =
			(node.type === 'ArrayExpression' && node.elements.some(isHeld)) ||
			(node.type === 'SwitchStatement' && node.cases.some((entry) => isHeld(entry.test))) ||
			(node.type === 'BinaryExpression' && /^[!=]==?$/.test(node.operator) && (isHeld(node.left) || isHeld(node.right)));
		if (readsHeld) heldReads.push(text.slice(node.start, node.end).slice(0, 80));
	});
	return { duplicateCodes, heldReads };
}

async function scanCloseUses(files) {
	const duplicateCodes = [];
	const heldReads = new Map();
	const batchSize = 16;
	for (let start = 0; start < files.length; start += batchSize) {
		const batch = files.slice(start, start + batchSize);
		const texts = await Promise.all(batch.map((rel) => readFile(path.join(root, rel), 'utf8')));
		for (const [index, rel] of batch.entries()) {
			const uses = findCloseUses(rel, texts[index]);
			duplicateCodes.push(...uses.duplicateCodes);
			if (uses.heldReads.length) heldReads.set(rel, uses.heldReads);
		}
	}
	return { duplicateCodes, heldReads };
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
	const files = sources('src').filter((file) => file !== DEFINITION);
	let scanned;
	const closeUses = () => scanned ??= scanCloseUses(files);

	it('spells 4410 and 4403 as numbers only in the definition', async () => {
		const { duplicateCodes } = await closeUses();
		expect(duplicateCodes).toEqual([]);
	});

	it('decides by a held close code nowhere but the definition', async () => {
		// A table, a switch or a comparison on a code the rule holds is how a
		// surface would decide hold-or-leave on its own. A file that reads such
		// a code for another purpose is named here with that purpose and the
		// source text of each such read, so one added, removed or changed fails.
		// Object tables, ranges, named constants, Object.is and a held code
		// compared as a string are not recognised here; the presence equivalence
		// test above covers the one surface that holds.
		const OTHER_PURPOSE = {
			'src/runtime/transport-metrics.js': [['code === 1000', 'code === 1001'], 'labels the connection-duration metric clean or abnormal; holds no per-user state'],
			'src/client-webtransport-socket.js': [['code === 1005'], 'echoes an empty peer CLOSE record without encoding a reserved close code']
		};
		const { heldReads: hits } = await closeUses();
		const offenders = [...hits].filter(([rel]) => !Object.hasOwn(OTHER_PURPOSE, rel)).map(([rel, at]) => rel + ': ' + at.join(' | '));
		expect(offenders).toEqual([]);
		// An exemption covers exactly the reads it names; one that no longer
		// matches is updated or dropped.
		for (const [rel, [reads]] of Object.entries(OTHER_PURPOSE)) expect(hits.get(rel), rel).toEqual(reads);
	});

	it('reports alternate numeric spellings and ignores code numbers in strings', () => {
		const rel = 'src/example.js';
		const text = 'const leave = 4_410, revoke = 0x1133, note = "4410"; if (close === 1000) hold();';
		expect(findCloseUses(rel, text)).toEqual({
			duplicateCodes: [rel + ':' + text.indexOf('4_410') + ' 4410', rel + ':' + text.indexOf('0x1133') + ' 4403'],
			heldReads: ['close === 1000']
		});
	});

	it('has the runtime, createTestServer and the Vite dev plugin report leave from the shared code', () => {
		for (const rel of ['src/runtime/handler.js', 'src/testing.js', 'src/vite.js']) {
			expect(contractImports(rel), rel).toEqual(['LEAVE_CLOSE_CODE']);
			const code = rel === 'src/vite.js' ? 'code' : 'closeCode';
			const leaves = [];
			walk(ast(rel), (node) => {
				if (node.type !== 'Property' || node.key?.name !== 'leave') return;
				const v = node.value;
				leaves.push(v.type === 'BinaryExpression' && v.operator === '===' && v.left.name === code && v.right.name === 'LEAVE_CLOSE_CODE');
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
		const end = source.indexOf("}, ['subscribe']", start);
		expect(end, 'the end of the presence hooks').toBeGreaterThan(start);
		const hook = source.slice(start, end);
		expectStatement(hook, 'leaveAll(ws, ctx.platform, mayHoldAfterClose(ctx));', 'presence holds by the exported rule');
	});

	it('keeps the definition free of imports, so the connection subpath stays one module deep', () => {
		const body = ast(DEFINITION).body;
		expect(body.filter((node) => node.type === 'ImportDeclaration' || node.source)).toEqual([]);
	});
});
