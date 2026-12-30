// Every adapter call that hands more than one frame to the delivery boundary
// opens one fan-out scope for the whole call, on all three surfaces, so an
// operation a policy issues while deciding the first frame runs after the
// last. The audit itself is test/helpers/delivery-scope-audit.js; this file
// runs it over the sources and proves it rejects each shape it exists for.

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { auditDeliveryScopes } from './helpers/delivery-scope-audit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
	'src/runtime/handler.js',
	'src/testing.js',
	'src/vite.js',
	...readdirSync(path.join(ROOT, 'src/runtime/handler')).filter((name) => name.endsWith('.js')).map((name) => 'src/runtime/handler/' + name)
];
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
const sources = () => FILES.map((file) => ({ file, source: read(file) }));

// Sites exempt from the rule, as `file:function:kind` with the reason. A
// control() or end() sequence needs no entry: neither asks the policy, so the
// audit does not count them (see the helper).
const EXEMPT = new Map([
	['src/runtime/handler.js:<module> -> setIdleHandler:callback',
		'the boundary stores its idle handler and runs it once per drained socket, inside its own operation'],
	['src/runtime/handler/platform.js:<module> -> createTopicHelperCache:callback',
		'the helper cache stores the callback; each scoped-topic call is one publish'],
	['src/testing.js:createTestServer -> createTopicHelperCache:callback',
		'the helper cache stores the callback; each scoped-topic call is one publish']
]);

const key = (site) => site.file + ':' + site.fn + ':' + site.kind;
const audit = (modules) => auditDeliveryScopes(modules).unscoped.map(key).sort();
const one = (body, file = 'src/fixture.js') => audit([{ file, source: 'const deliveryAuthorization = createDeliveryAuthorization();\n' + body }]);

describe('delivery authorization fan-out scopes', () => {
	it('scopes every multi-frame call on the production, test-server and dev surfaces', () => {
		const { unscoped, scopes, decidingCalls } = auditDeliveryScopes(sources());
		const open = unscoped.filter((site) => !EXEMPT.has(key(site)));
		expect(open.map((site) => key(site) + ' line ' + site.line)).toEqual([]);
		for (const exempt of EXEMPT.keys()) expect(unscoped.map(key), exempt + ' is no longer reported').toContain(exempt);
		for (const file of ['src/runtime/handler/platform.js', 'src/testing.js', 'src/vite.js', 'src/runtime/handler/lifecycle.js']) {
			expect(decidingCalls.get(file), file).toBeGreaterThan(0);
			expect(scopes.get(file), file).toBeGreaterThan(0);
		}
	});

	it('recognizes only the boundary-owned deferred operation callback', () => {
		expect(one('export function nested(ws, frame) { deliveryAuthorization.deferOperation(() => deliveryAuthorization.send(ws, frame)); }')).toEqual([]);
		expect(one('export function nested(ws, frame) { other.deferOperation(() => deliveryAuthorization.send(ws, frame)); }'))
			.toEqual(['src/fixture.js:nested -> deferOperation:callback']);
	});

	it('checks the bound publication method across sends and aliases', () => {
		expect(one(`
			const batchDelivery = deliveryAuthorization.batchDelivery({});
			function unsafe(events) { batchDelivery.publish(events); }
			function renamed() { const other = deliveryAuthorization.batchDelivery({}); }
			function detached() { return batchDelivery.publish; }
		`)).toEqual(['src/fixture.js:detached:alias', 'src/fixture.js:renamed:alias', 'src/fixture.js:unsafe:sequence']);
	});

	it('reports a loop, a callback and a sequence of deciding calls outside a scope', () => {
		const file = 'src/fixture.js';
		expect(one(`
			export function loop(sockets, frame) {
				for (const ws of sockets) deliveryAuthorization.send(ws, frame);
			}
			export function callback(sockets, frame) {
				return sockets.map((ws) => deliveryAuthorization.sendReplaceable(ws, frame));
			}
			export function sequence(app, sockets, frame) {
				deliveryAuthorization.publish(app, sockets, 'a', frame);
				if (frame) deliveryAuthorization.publish(app, sockets, 'b', frame);
			}
		`)).toEqual([file + ':callback -> map:callback', file + ':loop:loop', file + ':sequence:sequence'].sort());
	});

	it('counts scopes with the deciding calls beside them, one unit each', () => {
		const file = 'src/fixture.js';
		const scope = (inner) => `{ const s = deliveryAuthorization.begin(); try { ${inner} } finally { deliveryAuthorization.finish(s); } }`;
		// Two cohorts in two scopes: the first cohort's nested publish runs before the second.
		expect(one(`export function cohorts(app, c, f1, f2) {
			${scope('deliveryAuthorization.publish(app, c, "bin", f1);')}
			${scope('deliveryAuthorization.publish(app, c, "json", f2);')}
		}`)).toEqual([file + ':cohorts:sequence']);
		// A scope per iteration is no scope for the call.
		expect(one(`export const platform = {
			publish(t, f) { return deliveryAuthorization.publish(null, [], t, f); },
			many(messages) { for (const m of messages) ${scope('platform.publish(m.topic, m.data);')} }
		};`)).toEqual([file + ':platform.many:loop']);
		// A scope followed by a deciding call outside it.
		expect(one(`export function tail(app, c, a, b) {
			${scope('deliveryAuthorization.publish(app, c, "t", a);')}
			deliveryAuthorization.publish(app, c, "t", b);
		}`)).toEqual([file + ':tail:sequence']);
		// Exclusive branches that each return after one scope are one unit.
		expect(one(`export function branches(app, c, a, b) {
			if (a) { ${scope('deliveryAuthorization.publish(app, c, "x", a); return true;')} }
			${scope('deliveryAuthorization.publish(app, c, "y", b);')}
		}`)).toEqual([]);
	});

	it('follows named callbacks, call and apply, and switch cases that fall through', () => {
		const file = 'src/fixture.js';
		expect(one(`function each(ws) { deliveryAuthorization.send(ws, 'f'); }
			export function named(sockets) { sockets.forEach(each); }`)).toEqual([file + ':named -> forEach:callback']);
		expect(one(`function sendOne(ws) { deliveryAuthorization.send(ws, 'f'); }
			export function called(sockets) { for (const ws of sockets) sendOne.call(null, ws); }
			export function applied(sockets) { for (const ws of sockets) sendOne.apply(null, [ws]); }`))
			.toEqual([file + ':applied:loop', file + ':called:loop']);
		expect(one(`export function fall(k, ws) {
			switch (k) { case 1: deliveryAuthorization.send(ws, 'a'); case 2: deliveryAuthorization.send(ws, 'b'); }
		}`)).toEqual([file + ':fall:sequence']);
		expect(one(`export function broken(k, ws) {
			switch (k) { case 1: deliveryAuthorization.send(ws, 'a'); break; case 2: deliveryAuthorization.send(ws, 'b'); }
		}`)).toEqual([]);
	});

	it('does not count a factory that only defines a platform, and still counts one that calls into it', () => {
		const file = 'src/fixture.js';
		const factory = (body) => `function make() {
			const platform = { publish(t, f) { return deliveryAuthorization.publish(null, [], t, f); } };
			${body}
			return platform;
		}
		export function twice() { make(); make(); }`;
		expect(one(factory(''))).toEqual([]);
		expect(one(factory("platform.publish('t', 1);"))).toEqual([file + ':twice:sequence']);
		// The defined methods are still audited as functions of their own.
		expect(one(`function make(sockets) {
			const platform = { all() { for (const ws of sockets) deliveryAuthorization.send(ws, 'f'); } };
			return platform;
		}`)).toEqual([file + ':platform.all:loop']);
	});

	it('follows private helpers from execution, including a named synchronous callback', () => {
		const file = 'src/fixture.js';
		const factory = (body) => `function make(ws) {
			function emit() { deliveryAuthorization.send(ws, 'f'); }
			const sendOne = () => emit();
			${body}
			return { sendOne };
		}
		export function twice(ws) { make(ws); make(ws); }`;
		expect(one(factory(''))).toEqual([]);
		expect(one(factory('emit();'))).toEqual([file + ':twice:sequence']);
		expect(one(factory('sendOne();'))).toEqual([file + ':twice:sequence']);
		expect(one(factory('ws.cork(sendOne);'))).toEqual([file + ':twice:sequence']);
		expect(one(factory('setTimer(sendOne, 0);'))).toEqual([]);
	});

	it('counts synchronous cork callbacks in the operation that invokes them', () => {
		const file = 'src/fixture.js';
		const auditCorks = (body) => one(`export function sendUpdates(ws, rows) {
			function emit() { deliveryAuthorization.send(ws, 'f'); }
			${body}
		}`);
		expect(auditCorks('ws.cork(emit);')).toEqual([]);
		expect(auditCorks('ws.cork(emit); ws.cork(emit);')).toEqual([file + ':sendUpdates:sequence']);
		expect(auditCorks('ws.cork(() => emit()); ws.cork(emit);')).toEqual([file + ':sendUpdates:sequence']);
		expect(auditCorks('for (const row of rows) ws.cork(emit);')).toEqual([file + ':sendUpdates:loop']);
		expect(auditCorks('for (const row of rows) setTimer(emit, 0);')).toEqual([]);
	});

	it('refuses the gate under another name and its methods read without a call', () => {
		const file = 'src/fixture.js';
		expect(one(`export function aliased(s) { const gate = deliveryAuthorization; for (const ws of s) gate.send(ws, 'f'); }`))
			.toEqual([file + ':aliased:alias']);
		expect(one(`export function destructured(s) { const { send } = deliveryAuthorization; for (const ws of s) send(ws, 'f'); }`))
			.toEqual([file + ':destructured:alias']);
		expect(one(`export function extracted(s) { const send = deliveryAuthorization.send; for (const ws of s) send(ws, 'f'); }`))
			.toEqual([file + ':extracted:alias']);
		// Reads that are not methods, and the factory and import bindings, are the gate's own.
		expect(audit([{ file, source: `import { deliveryAuthorization } from './delivery-authorization.js';
			export const armed = () => deliveryAuthorization.armed;` }])).toEqual([]);
	});

	it('exempts deferred and once-only callees only in their member positions', () => {
		const file = 'src/fixture.js';
		// A local helper named like an exempt method runs its callback repeatedly.
		expect(one(`function run(list, fn) { for (const x of list) fn(x); }
			export function helper(sockets) { run(sockets, (ws) => deliveryAuthorization.send(ws, 'f')); }`))
			.toEqual([file + ':helper -> run:callback']);
		expect(one(`function setTimer(list, fn) { for (const x of list) fn(x); }
			export function shadowed(sockets) { setTimer(sockets, (ws) => deliveryAuthorization.send(ws, 'f')); }`))
			.toEqual([file + ':shadowed -> setTimer:callback']);
		// The callbacks themselves are not reported; the loop inside the promise
		// callback still is.
		expect(one(`export function exempt(ws, sockets, promise) {
			ws.cork(() => deliveryAuthorization.send(ws, 'f'));
			promise.then(() => { for (const s of sockets) deliveryAuthorization.send(s, 'f'); });
			for (const s of sockets) setTimeout(() => deliveryAuthorization.send(s, 'f'), 10);
		}`)).toEqual([file + ':exempt:loop']);
	});

	it('keeps a callback factory separate from callbacks it may repeat', () => {
		const file = 'src/fixture.js';
		const wrapper = (body) => `function withStartupCleanup(configure) {
			return async function configureServer(server) { ${body} };
		}`;
		const registration = `export function register() {
			return withStartupCleanup(async function (server) {
				const scope = deliveryAuthorization.begin();
				try { deliveryAuthorization.send(server, 'frame'); }
				finally { deliveryAuthorization.finish(scope); }
			});
		}`;
		// One invocation in the returned wrapper is a distinct startup operation.
		expect(one(wrapper('return await configure.call(this, server);') + registration)).toEqual([]);
		// A second invocation in that same wrapper still makes the callback repeated.
		expect(one(wrapper('configure.call(this, server); configure.call(this, server);') + registration))
			.toEqual([file + ':register -> withStartupCleanup:callback']);
		// A nested declaration is audited on its own and is not folded into its parent.
		expect(one(`export function parent(ws) {
			function nested() {
				deliveryAuthorization.send(ws, 'a');
				deliveryAuthorization.send(ws, 'b');
			}
		}`)).toEqual([file + ':nested:sequence']);
	});

	it('treats only the final function argument of a stream send or write as a later callback', () => {
		const file = 'src/fixture.js';
		const drain = 'function drain(ws) { const s = deliveryAuthorization.begin(); try { deliveryAuthorization.send(ws, "a"); deliveryAuthorization.send(ws, "b"); } finally { deliveryAuthorization.finish(s); } }\n';
		// The dev transport's shape: each raw write's callback drains later.
		expect(one(drain + `export function raw(sockets, msg) {
			for (const ws of sockets) ws.send(msg, () => drain(ws));
			sockets[0].write(msg, 'utf8', () => drain(sockets[0]));
		}`)).toEqual([]);
		// A deciding call beside the write callback still makes it a loop.
		expect(one(drain + `export function beside(sockets, msg) {
			for (const ws of sockets) { ws.send(msg, () => drain(ws)); deliveryAuthorization.send(ws, msg); }
		}`)).toEqual([file + ':beside:loop']);
		// Not in the last position, a named function, or the gate's own send.
		expect(one(drain + `export function first(ws, list) { list.send((x) => drain(x), 1); }
			export function named(ws, list) { list.send(1, drain); }
			export function gate(sockets) { for (const ws of sockets) deliveryAuthorization.send(ws, () => drain(ws)); }`))
			.toEqual([file + ':first -> send:callback', file + ':gate -> send:callback', file + ':gate:loop', file + ':named -> send:callback'].sort());
	});

	it('takes the control lane only from the outbound kind parameter', () => {
		const file = 'src/fixture.js';
		const outbound = `const OUTBOUND_CONTROL = 1;
			function outbound(ws, frame, kind) { return kind === OUTBOUND_CONTROL ? deliveryAuthorization.control(ws, frame) : deliveryAuthorization.send(ws, frame); }
			function other(ws, flag, frame) { return deliveryAuthorization.send(ws, frame); }\n`;
		expect(one(outbound + `export function advise(sockets, frame) {
			for (const ws of sockets) {
				deliveryAuthorization.control(ws, frame);
				deliveryAuthorization.end(ws, 1001, 'Server draining');
				outbound(ws, frame, OUTBOUND_CONTROL);
			}
		}`)).toEqual([]);
		// The lane constant in any other position is no control send.
		expect(one(outbound + `export function misplaced(sockets, frame) {
			for (const ws of sockets) other(ws, OUTBOUND_CONTROL, frame);
		}`)).toEqual([file + ':misplaced:loop']);
	});

	it('accepts only the exact scope shape around the whole call', () => {
		const file = 'src/fixture.js';
		const scoped = (open, between = '') => `
			export function walk(sockets, frame) {
				${open}${between}
				try {
					for (const ws of sockets) deliveryAuthorization.send(ws, frame);
				} finally {
					deliveryAuthorization.finish(fanout);
				}
			}
		`;
		expect(one(scoped('const fanout = deliveryAuthorization.begin();'))).toEqual([]);
		expect(one(scoped('const fanout = false;'))).toEqual([file + ':walk:loop']);
		expect(one(scoped('const fanout = deliveryAuthorization.begin();', ' let other;'))).toEqual([file + ':walk:loop']);
		expect(one(scoped('const fanout = deliveryAuthorization.begin(); const other = fanout;').replace('finish(fanout)', 'finish(other)')))
			.toEqual([file + ':walk:loop']);
	});

	it('follows local helpers, platform methods and imports between the audited files', () => {
		const helper = 'src/runtime/handler/helper.js';
		const caller = 'src/runtime/handler/caller.js';
		const helperSource = `
			import { deliveryAuthorization } from './delivery-authorization.js';
			export function fanOut(sockets, frame) {
				for (const ws of sockets) deliveryAuthorization.send(ws, frame);
			}
		`;
		const callerSource = (body) => `
			import { deliveryAuthorization } from './delivery-authorization.js';
			import { fanOut } from './helper.js';
			export const platform = {
				publish(topic, frame) { return deliveryAuthorization.publish(null, [], topic, frame); },
				many(topics, frame) { ${body} }
			};
		`;
		const scopedCall = `const fanout = deliveryAuthorization.begin(); try { fanOut([], frame); } finally { deliveryAuthorization.finish(fanout); }`;
		expect(audit([{ file: helper, source: helperSource }, { file: caller, source: callerSource(scopedCall) }])).toEqual([]);
		expect(audit([{ file: helper, source: helperSource }, { file: caller, source: callerSource(scopedCall + ' fanOut([], frame);') }]))
			.toEqual([caller + ':platform.many:sequence', helper + ':fanOut:loop'].sort());
		expect(audit([{ file: helper, source: helperSource }, { file: caller, source: callerSource('for (const t of topics) platform.publish(t, frame);') }]))
			.toEqual([caller + ':platform.many:loop', helper + ':fanOut:loop'].sort());
	});

	it('follows imported recursive calls only when the cycle reaches a deciding call', () => {
		const relay = 'src/relay.js';
		const listener = 'src/listener.js';
		const modules = (tail) => [{
			file: relay,
			source: `import { forward } from './listener.js';
				export function deliver(ws, again) { return forward(ws, again); }
				export function broadcast(sockets) {
					for (const ws of sockets) deliver(ws, true);
				}`
		}, {
			file: listener,
			source: `import { deliver } from './relay.js';
				import { deliveryAuthorization } from './delivery-authorization.js';
				export function forward(ws, again) {
					if (again) return deliver(ws, false);
					${tail}
				}`
		}];
		expect(audit(modules('return deliveryAuthorization.send(ws, "frame");'))).toEqual([relay + ':broadcast:loop']);
		expect(audit(modules('return ws;'))).toEqual([]);
	});

	it('reports a production fan-out whose scope is removed', () => {
		const platform = 'src/runtime/handler/platform.js';
		const source = read(platform);
		const batch = source.indexOf('\tbatch(messages, options) {');
		const open = source.indexOf('const fanout = deliveryAuthorization.begin();', batch);
		expect(batch).toBeGreaterThan(0);
		expect(open).toBeGreaterThan(batch);
		const unscopedSource = source.slice(0, open) + 'const fanout = false;' + source.slice(open + 'const fanout = deliveryAuthorization.begin();'.length);
		const modules = sources().map((entry) => (entry.file === platform ? { file: platform, source: unscopedSource } : entry));
		expect(audit(modules)).toContain(platform + ':platform.batch:loop');
	});
});
