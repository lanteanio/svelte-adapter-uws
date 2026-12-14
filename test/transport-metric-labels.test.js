// Drive the instrumented terminal paths and validate their emitted labels
// against the public manifest; declaration tables alone cannot pin emit sites.
//
// Each driven module receives exactly the instruments the production call site
// in handler.js passes, bound to the metric that call site registers. Reading
// any other instrument key, or any instrument member other than the emit
// methods, is recorded as a violation, so a new labelled emit in these modules
// cannot pass by reading an instrument this file does not supply.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { createTransportMetricHooks, TRANSPORT_LABEL_VALUES } from '../src/runtime/transport-metrics.js';
import { computePressureReason, applyCapacityReason } from '../src/runtime/utils/pressure.js';
import { emitPressureMetricTelemetry } from '../src/runtime/utils/os-pressure.js';
import { SIGNALS_BY_NAME } from '../src/runtime/observability-manifest.js';
import { structuralResourceProbes, createResourceGrowthAuditor } from '../src/runtime/leak-probes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FACTORIES = new Set(['counter', 'gauge', 'histogram']);
const EMIT_METHODS = new Set(['inc', 'dec', 'set', 'observe']);

function walk(root) {
	const out = [];
	const visit = (node) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) { for (const item of node) visit(item); return; }
		if (typeof node.type !== 'string') return;
		out.push(node);
		for (const [key, value] of Object.entries(node)) if (key !== 'type') visit(value);
	};
	visit(root);
	return out;
}

const handlerTree = walk(parse(readFileSync(path.join(ROOT, 'src/runtime/handler.js'), 'utf8'),
	{ ecmaVersion: 'latest', sourceType: 'module' }));

/** Metric name registered by the declaration of `identifier` in handler.js. */
function registeredMetric(identifier) {
	const declarations = handlerTree.filter(node => node.type === 'VariableDeclarator' && node.id.name === identifier);
	expect(declarations, identifier).toHaveLength(1);
	const findFactory = (rootNode) => walk(rootNode).find(node => node.type === 'CallExpression' &&
		node.callee.type === 'MemberExpression' && FACTORIES.has(node.callee.property.name));
	let factory = declarations[0].init ? findFactory(declarations[0].init) : undefined;
	if (!factory) {
		const factories = handlerTree
			.filter(node => node.type === 'AssignmentExpression' && node.left?.type === 'Identifier' && node.left.name === identifier)
			.map(node => findFactory(node.right))
			.filter(Boolean);
		expect(factories, `${identifier} registers once`).toHaveLength(1);
		factory = factories[0];
	}
	expect(factory?.arguments[0]?.type, `${identifier} registers a literal metric name`).toBe('Literal');
	return factory.arguments[0].value;
}

/** The instruments object a handler.js call to `callee` passes, as key -> metric name. */
function productionInstruments(callee, index) {
	const calls = handlerTree.filter(node => node.type === 'CallExpression' && node.callee.name === callee);
	expect(calls, callee).toHaveLength(1);
	const argument = calls[0].arguments[index];
	expect(argument.type).toBe('ObjectExpression');
	return Object.fromEntries(argument.properties.map(property => {
		expect(property.type, `${callee} instruments are plain properties`).toBe('Property');
		expect(property.computed).toBe(false);
		expect(property.value.type, `${callee}.${property.key.name} is an instrument binding`).toBe('Identifier');
		return [property.key.name, registeredMetric(property.value.name)];
	}));
}

/** The option value a handler.js call to `callee` passes under `key`, as a metric name. */
function productionOption(callee, key) {
	const calls = handlerTree.filter(node => node.type === 'CallExpression' && node.callee.name === callee);
	expect(calls, callee).toHaveLength(1);
	const property = calls[0].arguments[0].properties.find(entry => entry.key?.name === key);
	expect(property?.value.type, `${callee}.${key} is an instrument binding`).toBe('Identifier');
	return registeredMetric(property.value.name);
}

function strict(target, label, violations) {
	return new Proxy(target, {
		get(object, key, receiver) {
			if (typeof key === 'string' && !Object.hasOwn(object, key)) {
				violations.push(`${label}.${key}`);
				throw new Error(`${label} has no ${key}`);
			}
			return Reflect.get(object, key, receiver);
		}
	});
}

function instrument(name, recorded, violations) {
	const calls = [];
	recorded.set(name, calls);
	const record = (labels) => { calls.push(labels !== null && typeof labels === 'object' ? { ...labels } : {}); };
	const methods = {};
	for (const method of EMIT_METHODS) methods[method] = record;
	return strict(methods, name, violations);
}

function instrumentsFor(keys, recorded, violations) {
	return strict(Object.fromEntries(Object.entries(keys)
		.map(([key, name]) => [key, instrument(name, recorded, violations)])), 'instruments', violations);
}

function assertManifestCoverage(recorded) {
	for (const [name, calls] of recorded) {
		const signal = SIGNALS_BY_NAME.get(name);
		expect(signal, name).toBeTruthy();
		expect(calls.length, name).toBeGreaterThan(0);
		for (const labels of calls) {
			expect(Object.keys(labels).sort(), name).toEqual([...signal.labels].sort());
			for (const [key, value] of Object.entries(labels)) {
				expect(signal.labelDomains[key].values, `${name}.${key}`).toContain(value);
			}
		}
		for (const key of signal.labels) {
			expect([...new Set(calls.map(labels => labels[key]))].sort(), `${name}.${key} coverage`)
				.toEqual([...signal.labelDomains[key].values].sort());
		}
	}
}

function response() {
	return {
		writeStatus() { return this; }, end() {}, endWithoutBody() {},
		close() {}, upgrade() {}, onAborted(callback) { this.abort = callback; }
	};
}

describe('resource growth labels from the auditor', () => {
	it('emits each declared resource name without changing the label key or value', () => {
		const recorded = new Map();
		const violations = [];
		let size = 0;
		const metric = productionOption('createResourceGrowthAuditor', 'metrics');
		const names = SIGNALS_BY_NAME.get(metric).labelDomains.resource.values;
		const sources = Object.fromEntries(names.map(name => [name, () => size]));
		const auditor = createResourceGrowthAuditor({
			probes: structuralResourceProbes(sources),
			metrics: instrument(metric, recorded, violations),
			window: 20
		});
		for (let tick = 0; tick < 20; tick++) { size += 100; auditor.runOnce(); }
		expect(violations).toEqual([]);
		assertManifestCoverage(recorded);
	});
});

const terminal = {
	body: reply => reply.writeStatus('200 OK').end(),
	bodyless: reply => reply.writeStatus('204 No Content').endWithoutBody(),
	clientError: reply => reply.writeStatus('404 Not Found').end(),
	serverError: reply => reply.writeStatus('503 Unavailable').end(),
	closed: reply => reply.close(),
	aborted: reply => { reply.onAborted(() => {}); reply.abort(); },
	thrown: () => { throw new Error('handler failed'); }
};

describe('transport metric labels from instrumented handlers', () => {
	it('covers HTTP methods and every terminal outcome, plus all WebSocket instruments', async () => {
		const recorded = new Map();
		const violations = [];
		let tick = 0;
		const keys = productionInstruments('createTransportMetricHooks', 0);
		const hooks = createTransportMetricHooks(instrumentsFor(keys, recorded, violations), () => ++tick);
		for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'BREW']) {
			for (const [name, action] of Object.entries(terminal)) {
				const handler = hooks.instrumentHttp(action, 'any');
				if (name === 'thrown') expect(() => handler(response(), { getMethod: () => method })).toThrow('handler failed');
				else handler(response(), { getMethod: () => method });
			}
		}
		expect(recorded.get('http_requests_total')).toHaveLength(56);
		expect(recorded.get('http_request_duration_seconds')).toHaveLength(56);
		for (const action of [reply => reply.upgrade(), reply => reply.end(), terminal.closed, terminal.aborted]) {
			hooks.instrumentWebSocket({ upgrade: action }).upgrade(response());
		}
		expect(() => hooks.instrumentWebSocket({ upgrade: terminal.thrown }).upgrade(response())).toThrow('handler failed');
		expect(recorded.get('upgrade_duration_seconds')).toHaveLength(5);
		for (const binary of [false, true]) {
			await hooks.instrumentWebSocket({ message: async () => {} }).message({}, '', binary);
			await expect(hooks.instrumentWebSocket({ message: async () => { throw new Error('message failed'); } })
				.message({}, '', binary)).rejects.toThrow('message failed');
		}
		const behavior = hooks.instrumentWebSocket({ open() {}, close() {} });
		for (const code of [1000, 1001, 1006]) {
			const socket = {};
			behavior.open(socket);
			behavior.close(socket, code);
		}
		hooks.publishOutcome(true);
		hooks.publishOutcome(false);
		expect(recorded.get('ws_messages_total')).toHaveLength(4);
		expect(recorded.get('ws_message_duration_seconds')).toHaveLength(4);
		expect(recorded.get('ws_connection_duration_seconds')).toHaveLength(3);
		expect(recorded.get('ws_publish_outcomes_total')).toHaveLength(2);
		expect(violations).toEqual([]);
		assertManifestCoverage(recorded);
		// The exported value table is exactly what the emit sites produced.
		expect(Object.keys(TRANSPORT_LABEL_VALUES).sort()).toEqual([...recorded.keys()].sort());
		for (const [name, domains] of Object.entries(TRANSPORT_LABEL_VALUES)) {
			for (const [key, values] of Object.entries(domains)) {
				expect([...new Set(recorded.get(name).map(labels => labels[key]))].sort(), `${name}.${key}`)
					.toEqual([...values].sort());
			}
		}
	});
});

describe('pressure transition labels from pressure decisions', () => {
	it('emits actual reason outputs, including the capacity overlay, within the manifest domains', () => {
		const thresholds = {
			memoryHeapUsedRatio: 0.85, publishRatePerSec: 100, subscriberRatio: 10,
			cpuThrottledRatio: 0.25, psiCpuSome: 60, psiMemoryFull: 15, psiIoFull: 50
		};
		const normal = { heapUsedRatio: 0, publishRate: 0, subscriberRatio: 0 };
		const samples = [normal, { heapUsedRatio: 1 }, { publishRate: 100 }, { subscriberRatio: 10 },
			{ cpuThrottledRatio: 0.25 }, { psiCpuSome10: 60 }, { psiMemoryFull10: 15 }, { psiIoFull10: 50 }];
		const reasons = new Set();
		for (const sample of samples) {
			const reason = computePressureReason({ ...normal, ...sample }, thresholds);
			for (const posture of ['normal', 'elevated', 'siege']) reasons.add(applyCapacityReason(reason, posture));
		}
		const recorded = new Map();
		const violations = [];
		const instruments = instrumentsFor(productionInstruments('emitPressureMetricTelemetry', 1), recorded, violations);
		const readings = [
			{ psi: null, cpuThrottle: null },
			{ psi: { cpuSome10: 1, memoryFull10: 2, ioFull10: 3 }, cpuThrottle: { throttledRatio: 0.5 } }
		];
		for (const from of reasons) for (const to of reasons) {
			for (const os of readings) emitPressureMetricTelemetry({ transition: { from, to }, os }, instruments);
		}
		expect(recorded.get('pressure_reason_transitions_total')).toHaveLength(98);
		expect(violations).toEqual([]);
		assertManifestCoverage(recorded);
	});
});
