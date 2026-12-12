// Cluster worker relay spill overflow and teardown invariants.
//
// A cluster worker holds uWS's untracked libuv socket handles, so calling bare
// process.exit(1) inside RingWriter's onOverflow callback aborts the entire
// Node.js process (`uv_loop_close() while having open handles`). Routing through
// exitWorkerClean(1) closes the App first and exits on the next turn.
//
// Likewise, closing both the worker's inbound RingReader and outbound RingWriter
// during graceful shutdown and exitWorkerClean wakes any Atomics.waitAsync
// promises parked on either SharedArrayBuffer so nothing outlives the thread.

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import * as acorn from 'acorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRelayRingBuffer, RingReader, RingWriter } from '../src/runtime/relay-ring.js';
import {
	batchRelay,
	closeRelayRingWriter,
	relayBatched,
	setRelayRingWriter
} from '../src/runtime/handler/relay.js';

const INDEX_PATH = fileURLToPath(new URL('../src/runtime/index.js', import.meta.url));
const INDEX_SOURCE = readFileSync(INDEX_PATH, 'utf8');
const RELAY_RING_URL = pathToFileURL(fileURLToPath(new URL('../src/runtime/relay-ring.js', import.meta.url))).href;
const RELAY_HANDLER_URL = pathToFileURL(fileURLToPath(new URL('../src/runtime/handler/relay.js', import.meta.url))).href;

/**
 * Walk an Acorn AST and invoke `visit(node, ancestors)` for every node.
 * @param {any} root
 * @param {(node: any, ancestors: any[]) => void} visit
 */
function walkAst(root, visit) {
	/** @param {any} node @param {any[]} ancestors */
	const step = (node, ancestors) => {
		if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
		visit(node, ancestors);
		ancestors.push(node);
		for (const key of Object.keys(node)) {
			if (key === 'start' || key === 'end' || key === 'type') continue;
			const child = node[key];
			if (Array.isArray(child)) {
				for (const item of child) step(item, ancestors);
			} else {
				step(child, ancestors);
			}
		}
		ancestors.pop();
	};
	step(root, []);
}

/** @param {any} node */
function isProcessExitCall(node) {
	return (
		node.type === 'CallExpression' &&
		node.callee.type === 'MemberExpression' &&
		!node.callee.computed &&
		node.callee.object.type === 'Identifier' &&
		node.callee.object.name === 'process' &&
		node.callee.property.type === 'Identifier' &&
		node.callee.property.name === 'exit'
	);
}

/** @param {any} node @param {string} name */
function isNamedCall(node, name) {
	return (
		node.type === 'CallExpression' &&
		node.callee.type === 'Identifier' &&
		node.callee.name === name
	);
}

describe('cluster worker relay overflow exit and ring teardown', () => {
	afterEach(() => {
		closeRelayRingWriter();
		setRelayRingWriter(null);
	});

	it('routes RingWriter onOverflow through exitWorkerClean(1) and forbids bare process.exit in worker paths', () => {
		const ast = acorn.parse(INDEX_SOURCE, {
			ecmaVersion: 'latest',
			sourceType: 'module'
		});

		const primaryBranch = ast.body.find(
			(stmt) =>
				stmt.type === 'IfStatement' &&
				stmt.test.type === 'Identifier' &&
				stmt.test.name === 'is_primary'
		);
		expect(primaryBranch?.alternate, 'worker/single-process else branch must exist').toBeTruthy();

		// Every process.exit(...) in the worker/single-process branch must live
		// inside exitWorkerClean (single-process direct exit or next-turn timer).
		const bareExits = [];
		walkAst(primaryBranch.alternate, (node, ancestors) => {
			if (!isProcessExitCall(node)) return;
			const insideCleanExit = ancestors.some(
				(a) => a.type === 'FunctionDeclaration' && a.id?.name === 'exitWorkerClean'
			);
			if (!insideCleanExit) bareExits.push(INDEX_SOURCE.slice(node.start, node.end));
		});
		expect(bareExits, 'no worker path outside exitWorkerClean may call process.exit').toEqual([]);

		// Find the worker's RingWriter onOverflow property specifically.
		let overflowHandler = null;
		walkAst(primaryBranch.alternate, (node) => {
			if (
				node.type === 'Property' &&
				node.key.type === 'Identifier' &&
				node.key.name === 'onOverflow'
			) {
				overflowHandler = node.value;
			}
		});
		expect(overflowHandler, 'worker RingWriter must declare an onOverflow handler').toBeTruthy();

		let cleanExitCalls = 0;
		let rawExitCalls = 0;
		walkAst(overflowHandler, (node) => {
			if (
				isNamedCall(node, 'exitWorkerClean') &&
				node.arguments.length === 1 &&
				node.arguments[0].type === 'Literal' &&
				node.arguments[0].value === 1
			) {
				cleanExitCalls++;
			}
			if (isProcessExitCall(node)) rawExitCalls++;
		});
		expect(cleanExitCalls, 'onOverflow must invoke exitWorkerClean(1)').toBe(1);
		expect(rawExitCalls, 'onOverflow must not invoke raw process.exit').toBe(0);
	});

	it('closes worker relay rings in both graceful_shutdown and exitWorkerClean and guards late startup', () => {
		const ast = acorn.parse(INDEX_SOURCE, {
			ecmaVersion: 'latest',
			sourceType: 'module'
		});

		const primaryBranch = ast.body.find(
			(stmt) =>
				stmt.type === 'IfStatement' &&
				stmt.test.type === 'Identifier' &&
				stmt.test.name === 'is_primary'
		);
		expect(primaryBranch?.alternate).toBeTruthy();

		let exitWorkerCleanFn = null;
		let gracefulShutdownFn = null;
		let closeWorkerRelayFn = null;
		walkAst(primaryBranch.alternate, (node) => {
			if (node.type !== 'FunctionDeclaration' || !node.id) return;
			if (node.id.name === 'exitWorkerClean') exitWorkerCleanFn = node;
			if (node.id.name === 'graceful_shutdown') gracefulShutdownFn = node;
			if (node.id.name === 'closeWorkerRelay') closeWorkerRelayFn = node;
		});

		expect(exitWorkerCleanFn, 'exitWorkerClean must exist').toBeTruthy();
		expect(gracefulShutdownFn, 'graceful_shutdown must exist').toBeTruthy();
		expect(closeWorkerRelayFn, 'closeWorkerRelay helper must exist').toBeTruthy();

		const countCalls = (fnNode, name) => {
			let n = 0;
			walkAst(fnNode, (node) => {
				if (isNamedCall(node, name)) n++;
			});
			return n;
		};

		expect(countCalls(exitWorkerCleanFn, 'closeWorkerRelay'), 'exitWorkerClean must close relay rings').toBeGreaterThanOrEqual(1);
		expect(countCalls(gracefulShutdownFn, 'closeWorkerRelay'), 'graceful_shutdown must close relay rings').toBeGreaterThanOrEqual(1);
		expect(countCalls(closeWorkerRelayFn, 'closeRelayRingWriter'), 'closeWorkerRelay must close outbound ringWriter').toBe(1);

		// Relay ring startup must be skipped when teardown already started during boot.
		expect(INDEX_SOURCE).toContain('if (workerData?.relayRing && !workerExiting && !shutting_down)');
	});

	it('closeRelayRingWriter is safe before init, idempotent on double-close, and swallows close errors', () => {
		// Before init (ringWriter === null) -> no throw.
		setRelayRingWriter(null);
		expect(() => closeRelayRingWriter()).not.toThrow();

		// Stub without .close method -> no throw.
		setRelayRingWriter({ write: () => true, notify: () => {} });
		expect(() => closeRelayRingWriter()).not.toThrow();

		// Spy with .close method -> invoked exactly once across repeated calls.
		const spy = { write: vi.fn(() => true), notify: vi.fn(), close: vi.fn() };
		setRelayRingWriter(spy);
		closeRelayRingWriter();
		closeRelayRingWriter();
		expect(spy.close).toHaveBeenCalledTimes(1);

		// Throwing .close() is contained and never aborts teardown.
		const throwingWriter = {
			write: () => true,
			notify: () => {},
			close: vi.fn(() => { throw new Error('boom'); })
		};
		setRelayRingWriter(throwingWriter);
		expect(() => closeRelayRingWriter()).not.toThrow();
		expect(() => closeRelayRingWriter()).not.toThrow();
		expect(throwingWriter.close).toHaveBeenCalledTimes(1);
	});

	it('closeRelayRingWriter drops queued per-tick batches and stops subsequent writes without postMessage fallback', async () => {
		const spy = { write: vi.fn(() => true), notify: vi.fn(), close: vi.fn() };
		setRelayRingWriter(spy);

		// Queue an async per-tick batch, then close before the tick timer fires.
		batchRelay('room:1', '{"topic":"room:1","event":"ping","data":1}', false, 1);
		closeRelayRingWriter();
		await new Promise((resolve) => setTimeout(resolve, 15));

		expect(spy.close).toHaveBeenCalledTimes(1);
		expect(spy.write).not.toHaveBeenCalled();
		expect(spy.notify).not.toHaveBeenCalled();

		// Subsequent synchronous commit and batched relays refuse cleanly.
		expect(batchRelay('room:1', '{"topic":"room:1","event":"ping","data":2}', false, 2, undefined, undefined, undefined, true)).toBe(false);
		expect(relayBatched([{ topic: 'room:1', env: '{"topic":"room:1","event":"e","data":1}', seq: 3 }], false)).toBe(false);
		expect(spy.write).not.toHaveBeenCalled();
	});

	it('unblocks parked Atomics.waitAsync promises on both RingReader and RingWriter on teardown', async () => {
		const upSab = createRelayRingBuffer(1024);
		const downSab = createRelayRingBuffer(1024);

		const writer = new RingWriter(upSab, {
			maxPendingBytes: 8192,
			maxPendingAgeMs: 60000
		});
		const reader = new RingReader(downSab, () => {});
		reader.start();
		setRelayRingWriter(writer);

		// Fill the up ring past capacity so RingWriter arms its Atomics.waitAsync
		// flush wait and age timer.
		const payload = new Uint8Array(1500);
		expect(writer.write(payload)).toBe(true);
		expect(writer.flushArmed).toBe(true);
		expect(writer.ageTimer).not.toBeNull();
		expect(reader.waiting).toBe(true);

		// Teardown closes both halves; calling twice must stay idempotent.
		reader.close();
		reader.close();
		closeRelayRingWriter();
		closeRelayRingWriter();

		// Let microtasks / macrotasks settle so both waitAsync continuations run.
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(reader.closed).toBe(true);
		expect(reader.waiting).toBe(false);
		expect(writer.closed).toBe(true);
		expect(writer.flushArmed).toBe(false);
		expect(writer.ageTimer).toBeNull();
		expect(writer.pendingBytes).toBe(0);
	});

	it('the runtime closeWorkerRelay settles both rings in a worker with a simulated overflow exit', async () => {
		// Run the actual teardown body against live ring objects. Only the surrounding
		// exit callback is simulated, so we can inspect both rings before exit.
		let teardown;
		walkAst(acorn.parse(INDEX_SOURCE, { ecmaVersion: 'latest', sourceType: 'module' }), node => {
			if (node.type === 'FunctionDeclaration' && node.id?.name === 'closeWorkerRelay') {
				teardown = INDEX_SOURCE.slice(node.start, node.end);
			}
		});
		expect(teardown).toBeDefined();
		const upSab = createRelayRingBuffer(1024);
		const downSab = createRelayRingBuffer(1024);

		const workerCode = `
			import { parentPort, workerData } from 'node:worker_threads';
			import { RingReader, RingWriter } from ${JSON.stringify(RELAY_RING_URL)};
			import { batchRelay, closeRelayRingWriter, setRelayRingWriter } from ${JSON.stringify(RELAY_HANDLER_URL)};

			let relayReader = null;
			let workerExiting = false;
			let overflowCount = 0;

			${teardown}

			function exitWorkerClean(code) {
				if (workerExiting) return;
				workerExiting = true;
				closeWorkerRelay();
				setTimeout(() => {
					parentPort.postMessage({
						type: 'pre-exit-state',
						overflowCount,
						writerClosed: writer.closed,
						writerFlushArmed: writer.flushArmed,
						readerClosed: readerRef.closed,
						readerWaiting: readerRef.waiting
					});
					process.exit(code);
				}, 20);
			}

			const writer = new RingWriter(workerData.up, {
				maxPendingBytes: 1024,
				maxPendingAgeMs: 60000,
				onOverflow: (event) => {
					overflowCount++;
					parentPort.postMessage({ type: 'overflow', reason: event.reason });
					exitWorkerClean(1);
				}
			});
			setRelayRingWriter(writer);

			const readerRef = new RingReader(workerData.down, () => {});
			relayReader = readerRef;
			relayReader.start();

			// Pump commits into the undrained up ring until spill exceeds maxPendingBytes.
			const big = 'x'.repeat(900);
			for (let i = 0; i < 6; i++) {
				batchRelay('room:overflow', JSON.stringify({ topic: 'room:overflow', event: 'm', data: big }), false, i + 1, undefined, undefined, undefined, true);
			}
		`;

		const messages = [];
		const worker = new Worker(workerCode, {
			eval: true,
			workerData: { up: upSab, down: downSab }
		});
		worker.on('message', (msg) => messages.push(msg));

		const exitCode = await new Promise((resolve, reject) => {
			worker.on('error', reject);
			worker.on('exit', resolve);
		});

		expect(exitCode).toBe(1);
		const overflowMsgs = messages.filter((m) => m.type === 'overflow');
		expect(overflowMsgs).toEqual([{ type: 'overflow', reason: 'bytes' }]);
		const preExit = messages.find((m) => m.type === 'pre-exit-state');
		expect(preExit).toEqual({
			type: 'pre-exit-state',
			overflowCount: 1,
			writerClosed: true,
			writerFlushArmed: false,
			readerClosed: true,
			readerWaiting: false
		});
	}, 15000);
});
