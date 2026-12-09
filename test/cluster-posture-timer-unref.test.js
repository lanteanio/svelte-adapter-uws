// Verify that the cluster primary's posture export cadence timer (`postureCadence`
// in `src/runtime/index.js`) is unref'd so it never keeps the event loop alive
// during clean process exit, while still clearing cleanly on shutdown.

import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import {
	setIntervalTimer,
	clearIntervalTimer,
	setRuntimeEnv,
	resetRuntimeEnv
} from '../src/runtime/runtime.js';

const runtimeIndexPath = fileURLToPath(new URL('../src/runtime/index.js', import.meta.url));
const runtimeModuleUrl = new URL('../src/runtime/runtime.js', import.meta.url).href;
const runtimeIndexSource = readFileSync(runtimeIndexPath, 'utf8');
const runtimeIndexAst = acorn.parse(runtimeIndexSource, {
	ecmaVersion: 'latest',
	sourceType: 'module'
});

/**
 * Walk every AST node in `root`, passing `(node, parent)` to `visitor`.
 * @param {any} root
 * @param {(node: any, parent: any) => void} visitor
 */
function walkAst(root, visitor) {
	const stack = [{ node: root, parent: null }];
	while (stack.length > 0) {
		const { node, parent } = stack.pop();
		if (!node || typeof node !== 'object') continue;
		if (typeof node.type === 'string') visitor(node, parent);
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) {
				for (let i = value.length - 1; i >= 0; i--) {
					if (value[i] && typeof value[i].type === 'string') {
						stack.push({ node: value[i], parent: node });
					}
				}
			} else if (value && typeof value.type === 'string') {
				stack.push({ node: value, parent: node });
			}
		}
	}
}

/**
 * Find a `VariableDeclarator` by identifier name.
 * @param {string} name
 */
function findDeclarator(name) {
	let found = null;
	walkAst(runtimeIndexAst, (node) => {
		if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === name) {
			found = node;
		}
	});
	return found;
}

/**
 * True when `stmt` invokes `<identifier>.unref()` either directly or guarded.
 * @param {any} stmt
 * @param {string} identifier
 */
function statementUnrefsIdentifier(stmt, identifier) {
	if (!stmt) return false;
	let callsUnref = false;
	walkAst(stmt, (node) => {
		if (
			node.type === 'CallExpression' &&
			node.callee?.type === 'MemberExpression' &&
			!node.callee.computed &&
			node.callee.property?.type === 'Identifier' &&
			node.callee.property.name === 'unref' &&
			node.callee.object?.type === 'Identifier' &&
			node.callee.object.name === identifier
		) {
			callsUnref = true;
		}
	});
	return callsUnref;
}

/**
 * Instantiate the exact `bindPostureExport` and `closePostureExport` functions
 * from `src/runtime/index.js` against caller-supplied runtime dependencies.
 * @param {{
 *   startPostureExport: (path: string, getLine: () => any) => { broadcast: () => void, close: () => void, clientCount: () => number },
 *   postureAggregate: { line: () => any },
 *   setIntervalTimer: typeof setIntervalTimer,
 *   clearIntervalTimer: typeof clearIntervalTimer,
 *   shuttingDown?: boolean
 * }} deps
 */
function compilePostureLifecycleFromSource(deps) {
	const bindDecl = findDeclarator('bindPostureExport');
	const closeDecl = findDeclarator('closePostureExport');
	expect(bindDecl, 'bindPostureExport declaration must exist in src/runtime/index.js').toBeTruthy();
	expect(closeDecl, 'closePostureExport declaration must exist in src/runtime/index.js').toBeTruthy();

	const bindSource = runtimeIndexSource.slice(bindDecl.init.start, bindDecl.init.end);
	const closeSource = runtimeIndexSource.slice(closeDecl.init.start, closeDecl.init.end);

	const factory = new Function(
		'startPostureExport',
		'postureAggregate',
		'setIntervalTimer',
		'clearIntervalTimer',
		'shutting_down',
		`
		let postureExporter = null;
		let postureCadence = null;
		const bindPostureExport = ${bindSource};
		const closePostureExport = ${closeSource};
		return {
			bindPostureExport,
			closePostureExport,
			getCadence: () => postureCadence,
			getExporter: () => postureExporter
		};
		`
	);
	return factory(
		deps.startPostureExport,
		deps.postureAggregate,
		deps.setIntervalTimer,
		deps.clearIntervalTimer,
		deps.shuttingDown ?? false
	);
}

describe('cluster primary postureCadence timer unref', () => {
	afterEach(() => {
		resetRuntimeEnv();
	});

	it('AST: bindPostureExport unrefs postureCadence immediately after creating it', () => {
		const bindDecl = findDeclarator('bindPostureExport');
		expect(bindDecl).toBeTruthy();
		const body = bindDecl.init.body.body;

		const assignIdx = body.findIndex(
			(stmt) =>
				stmt.type === 'ExpressionStatement' &&
				stmt.expression?.type === 'AssignmentExpression' &&
				stmt.expression.left?.type === 'Identifier' &&
				stmt.expression.left.name === 'postureCadence' &&
				stmt.expression.right?.type === 'CallExpression' &&
				stmt.expression.right.callee?.type === 'Identifier' &&
				stmt.expression.right.callee.name === 'setIntervalTimer'
		);
		expect(assignIdx, 'expected postureCadence = setIntervalTimer(...) in bindPostureExport').toBeGreaterThanOrEqual(0);

		const nextStmt = body[assignIdx + 1];
		expect(
			statementUnrefsIdentifier(nextStmt, 'postureCadence'),
			'expected postureCadence.unref() immediately after setIntervalTimer(...) assignment'
		).toBe(true);
	});

	it('AST: closePostureExport still clears postureCadence on shutdown', () => {
		const closeDecl = findDeclarator('closePostureExport');
		expect(closeDecl).toBeTruthy();

		let clearsCadence = false;
		let resetsCadenceNull = false;
		walkAst(closeDecl.init, (node) => {
			if (
				node.type === 'CallExpression' &&
				node.callee?.type === 'Identifier' &&
				node.callee.name === 'clearIntervalTimer' &&
				node.arguments[0]?.type === 'Identifier' &&
				node.arguments[0].name === 'postureCadence'
			) {
				clearsCadence = true;
			}
			if (
				node.type === 'AssignmentExpression' &&
				node.left?.type === 'Identifier' &&
				node.left.name === 'postureCadence' &&
				node.right?.type === 'Literal' &&
				node.right.value === null
			) {
				resetsCadenceNull = true;
			}
		});
		expect(clearsCadence).toBe(true);
		expect(resetsCadenceNull).toBe(true);
	});

	it('AST: every setIntervalTimer call in src/runtime/index.js is unrefd', () => {
		/** @type {Array<{ node: any, parent: any }>} */
		const intervalCalls = [];
		walkAst(runtimeIndexAst, (node, parent) => {
			if (
				node.type === 'CallExpression' &&
				node.callee?.type === 'Identifier' &&
				node.callee.name === 'setIntervalTimer'
			) {
				intervalCalls.push({ node, parent });
			}
		});
		expect(intervalCalls.length).toBeGreaterThanOrEqual(3);

		for (const { node, parent } of intervalCalls) {
			// Either chained `.unref()` directly on the call expression...
			const isChainedUnref =
				parent?.type === 'MemberExpression' &&
				!parent.computed &&
				parent.object === node &&
				parent.property?.type === 'Identifier' &&
				parent.property.name === 'unref';
			if (isChainedUnref) continue;

			// ...or assigned to an identifier whose next statement calls `<id>.unref()`.
			expect(
				parent?.type === 'AssignmentExpression' && parent.left?.type === 'Identifier',
				`setIntervalTimer at offset ${node.start} is neither chained with .unref() nor assigned to an identifier`
			).toBe(true);
			const idName = parent.left.name;

			let block = null;
			walkAst(runtimeIndexAst, (candidate) => {
				if (candidate.type === 'BlockStatement' && Array.isArray(candidate.body)) {
					for (const stmt of candidate.body) {
						if (stmt.type === 'ExpressionStatement' && stmt.expression === parent) {
							block = candidate;
						}
					}
				}
			});
			expect(block, `could not locate enclosing block for ${idName} = setIntervalTimer(...)`).toBeTruthy();
			const stmtIdx = block.body.findIndex((s) => s.type === 'ExpressionStatement' && s.expression === parent);
			expect(
				statementUnrefsIdentifier(block.body[stmtIdx + 1], idName),
				`${idName} = setIntervalTimer(...) must be unref'd immediately after creation`
			).toBe(true);
		}
	});

	it('runtime: real setIntervalTimer handle is unrefd and closePostureExport clears it', () => {
		let closedCount = 0;
		const lifecycle = compilePostureLifecycleFromSource({
			startPostureExport: () => ({
				broadcast() {},
				close() { closedCount++; },
				clientCount: () => 0
			}),
			postureAggregate: { line: () => ({ v: 1, posture: 'normal' }) },
			setIntervalTimer,
			clearIntervalTimer
		});

		lifecycle.bindPostureExport('/tmp/posture-unref-test.sock');
		const handle = lifecycle.getCadence();
		expect(handle).toBeTruthy();
		expect(typeof handle.hasRef).toBe('function');
		expect(handle.hasRef()).toBe(false);

		lifecycle.closePostureExport();
		expect(lifecycle.getCadence()).toBeNull();
		expect(lifecycle.getExporter()).toBeNull();
		expect(closedCount).toBe(1);
	});

	it('runtime: tolerates a virtual timer handle without unref and still clears it on close', () => {
		const fakeHandle = { id: 42 };
		/** @type {any[]} */
		const cleared = [];
		let intervalCallback = null;
		let intervalMs = null;

		setRuntimeEnv({
			timers: {
				setInterval(cb, ms) {
					intervalCallback = cb;
					intervalMs = ms;
					return fakeHandle;
				},
				clearInterval(h) {
					cleared.push(h);
				}
			}
		});

		let broadcasts = 0;
		const lifecycle = compilePostureLifecycleFromSource({
			startPostureExport: () => ({
				broadcast() { broadcasts++; },
				close() {},
				clientCount: () => 1
			}),
			postureAggregate: { line: () => ({ v: 1, posture: 'normal' }) },
			setIntervalTimer,
			clearIntervalTimer
		});

		expect(() => lifecycle.bindPostureExport('/tmp/posture-virtual.sock')).not.toThrow();
		expect(intervalMs).toBe(1000);
		expect(typeof intervalCallback).toBe('function');

		intervalCallback();
		expect(broadcasts).toBe(1);

		lifecycle.closePostureExport();
		expect(cleared).toEqual([fakeHandle]);
		expect(lifecycle.getCadence()).toBeNull();
	});

	it('runtime: an unclosed postureCadence interval does not delay clean Node process exit', () => {
		const bindDecl = findDeclarator('bindPostureExport');
		const bindSource = runtimeIndexSource.slice(bindDecl.init.start, bindDecl.init.end);

		const script = [
			`import { setIntervalTimer } from ${JSON.stringify(runtimeModuleUrl)};`,
			'let postureExporter = null;',
			'let postureCadence = null;',
			'const shutting_down = false;',
			'const postureAggregate = { line: () => ({ v: 1, posture: "normal" }) };',
			'const startPostureExport = () => ({ broadcast() {}, close() {}, clientCount: () => 0 });',
			`const bindPostureExport = ${bindSource};`,
			'bindPostureExport("/tmp/posture-exit-probe.sock");',
			'if (!postureCadence || typeof postureCadence.hasRef !== "function" || postureCadence.hasRef()) {',
			'  process.exitCode = 2;',
			'}'
		].join('\n');

		// Without .unref(), the 1000ms interval would keep the child alive forever
		// until this timeout kills it. With .unref(), Node exits cleanly at once.
		const startedAt = Date.now();
		execFileSync(process.execPath, ['--input-type=module', '-e', script], {
			stdio: 'pipe',
			timeout: 5000
		});
		expect(Date.now() - startedAt).toBeLessThan(4000);
	});
});
