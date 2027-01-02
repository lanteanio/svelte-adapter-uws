import { readFileSync } from 'node:fs';
import * as acorn from 'acorn';
import { describe, expect, it } from 'vitest';
import {
	recordBackpressureDrop,
	takeBackpressureDropWindow
} from '../src/runtime/utils/backpressure.js';
import { SIGNALS_BY_NAME } from '../src/observability.js';

function walk(node, visit) {
	if (node === null || typeof node !== 'object') return;
	visit(node);
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const child of value) walk(child, visit);
		} else {
			walk(value, visit);
		}
	}
}

function propertyName(property) {
	if (property.type !== 'Property') return null;
	if (property.computed) return null;
	if (property.key.type === 'Identifier') return property.key.name;
	if (property.key.type === 'Literal') return property.key.value;
	return null;
}

const statements = (source, block) => block.body.map(({ start, end }) => source.slice(start, end));

describe('exact native backpressure drop telemetry', () => {
	it('counts every callback and payload byte, then resets the window atomically', () => {
		const window = { droppedFramesWindow: 0, droppedBytesWindow: 0 };
		recordBackpressureDrop(window, new ArrayBuffer(7));
		recordBackpressureDrop(window, new ArrayBuffer(19));
		recordBackpressureDrop(window, new ArrayBuffer(0));

		expect(takeBackpressureDropWindow(window)).toEqual({
			droppedFrames: 3,
			droppedBytes: 26
		});
		expect(window).toEqual({ droppedFramesWindow: 0, droppedBytesWindow: 0 });
		expect(takeBackpressureDropWindow(window)).toEqual({
			droppedFrames: 0,
			droppedBytes: 0
		});
	});

	it('counts a frame that carried several events as that many', () => {
		const window = { droppedFramesWindow: 0, droppedBytesWindow: 0 };
		recordBackpressureDrop(window, { byteLength: 300, events: 12 });
		recordBackpressureDrop(window, { byteLength: 7 });
		expect(takeBackpressureDropWindow(window)).toEqual({ droppedFrames: 13, droppedBytes: 307 });
	});

	it('wires the uWS behavior callback directly to the exact counter', () => {
		const source = readFileSync(new URL('../src/runtime/handler.js', import.meta.url), 'utf8');
		const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
		const behaviorObjects = [];
		walk(ast, (node) => {
			if (node.type !== 'ObjectExpression') return;
			const names = new Set(node.properties.map(propertyName));
			if (names.has('open') && names.has('message') && names.has('drain') && names.has('close')) {
				behaviorObjects.push(node);
			}
		});
		expect(behaviorObjects).toHaveLength(1);
		const dropped = behaviorObjects[0].properties.find((property) => propertyName(property) === 'dropped');
		expect(dropped).toBeDefined();
		expect(dropped.value.type).toBe('ArrowFunctionExpression');
		expect(dropped.value.params.map((param) => param.name)).toEqual(['ws', 'message']);

		// Only a call that IS a statement of the callback counts, and only one
		// the callback reaches: the arrow's expression body, or an expression
		// statement in its block before the first return or throw, or the
		// returned expression itself. A walk that collected every
		// CallExpression would still find the call inside
		// `false && recordBackpressureDrop(counters, message)`, where it is the
		// right operand of a logical expression and never runs, and a walk over
		// every statement would still find it after `return;` - the same
		// blindness a substring pin has, in a place where this file is the only
		// guard.
		const body = dropped.value.body;
		const calls = [];
		if (body.type === 'BlockStatement') {
			for (const statement of body.body) {
				if (statement.type === 'ExpressionStatement') calls.push(statement.expression);
				else if (statement.type === 'ReturnStatement') { if (statement.argument) calls.push(statement.argument); break; }
				else if (statement.type === 'ThrowStatement') break;
			}
		} else {
			calls.push(body);
		}
		expect(calls.some((call) =>
			call.type === 'CallExpression' &&
			call.callee.type === 'Identifier' &&
			call.callee.name === 'recordBackpressureDrop' &&
			call.arguments[0]?.type === 'Identifier' && call.arguments[0].name === 'counters' &&
			source.slice(call.arguments[1]?.start, call.arguments[1]?.end) === 'turnPublishes.dropped(message)'
		)).toBe(true);

		// uWebSockets.js calls this in the middle of a publish. Any call on a
		// socket or the app from here can lose or repeat what others get, so the
		// callback has these statements and no others.
		expect(statements(source, body)).toEqual(['recordBackpressureDrop(counters, turnPublishes.dropped(message));', 'skippedEvents.lost(ws, openUserData(ws));']);
		const turns = readFileSync(new URL('../src/runtime/utils/turn-publishes.js', import.meta.url), 'utf8');
		const counted = [];
		walk(acorn.parse(turns, { ecmaVersion: 'latest', sourceType: 'module' }), (node) => {
			if (propertyName(node) !== 'dropped' || node.value.type !== 'FunctionExpression') return;
			walk(node.value, (part) => { if (part.type === 'CallExpression') counted.push(turns.slice(part.callee.start, part.callee.end)); });
		});
		expect([...new Set(counted)].sort()).toEqual(['Buffer.byteLength', 'sending.events.reduce']);
		const testing = readFileSync(new URL('../src/testing.js', import.meta.url), 'utf8');
		const mirrored = [];
		walk(acorn.parse(testing, { ecmaVersion: 'latest', sourceType: 'module' }), (node) => {
			if (propertyName(node) === 'dropped' && node.value.type === 'FunctionExpression') mirrored.push(statements(testing, node.value.body));
		});
		expect(mirrored).toEqual([['skippedEvents.lost(ws, openUserData(ws));']]);

		const sampler = readFileSync(new URL('../src/runtime/handler/pressure-metrics.js', import.meta.url), 'utf8');
		expect(sampler).toContain('takeBackpressureDropWindow(counters)');
		expect(sampler).toContain('pressureSnapshot.droppedFrames = droppedFrames');
		expect(sampler).toContain('pressureSnapshot.droppedBytes = droppedBytes');
		expect(source).toContain('mDroppedFrames?.inc({}, counters.lastDroppedFrames)');
		expect(source).toContain('mDroppedBytes?.inc({}, counters.lastDroppedBytes)');
	});

	it('declares cumulative worker-summed frame and byte counters', () => {
		expect(SIGNALS_BY_NAME.get('ws_dropped_frames_total')).toMatchObject({
			type: 'counter', labels: [], unit: null, scope: 'worker', aggregate: 'sum'
		});
		expect(SIGNALS_BY_NAME.get('ws_dropped_bytes_total')).toMatchObject({
			type: 'counter', labels: [], unit: 'bytes', scope: 'worker', aggregate: 'sum'
		});
	});
});
