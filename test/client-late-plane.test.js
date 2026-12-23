// A connection can exist before client-topics.js loads - a plugin reaches the
// singleton through the package-internal accessor, and a bundler is free to
// evaluate the topic plane's module later. The plane then attaches to an open
// connection. It must start from the state the connection's earlier frames
// established, exactly as a plane attached at creation would have kept it:
// binary topic-ids, the flow-control window, per-topic seqs and epochs, and
// the latest event.
//
// Each order runs in a fresh process, so module state starts clean, and both
// drive the same frames through a fake socket. The late order must report
// exactly what the early order reports.
//
// The sequence rules exist twice: the plane runs them inline on its hot path
// and the frame state keeps its own copy for the frames before a plane
// attaches. A shared function costs a call on every dispatched event, so the
// second half of this file compares the two copies' source instead.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

const SCENARIO = String.raw`
const order = process.argv[1];
const src = process.argv[2];
const url = (file) => new URL(file, src).href;
const sockets = [];
globalThis.WebSocket = class FakeSocket {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	constructor(target) { this.url = target; this.readyState = 0; this.sent = []; sockets.push(this); }
	send(data) { this.sent.push(typeof data === 'string' ? data : Array.from(data)); }
	close() { this.readyState = 3; }
};
const listeners = { addEventListener() {}, removeEventListener() {} };
globalThis.window = { ...listeners, location: { protocol: 'http:', host: 'app.test', origin: 'http://app.test' } };
globalThis.document = { ...listeners, hidden: false };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const open = (sock) => { sock.readyState = 1; sock.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); };
const frame = (sock, value) => sock.onmessage({ data: JSON.stringify(value) });
const { buildBinaryGenerationFrame } = await import(url('runtime/wire.js'));
const { encodeValue } = await import(url('runtime/wire-value.js'));
const binary = (sock, id, seq, value) => {
	const bytes = buildBinaryGenerationFrame(1, id, seq, 7, encodeValue(value));
	sock.onmessage({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
};
const sent = (sock) => sock.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m));

if (order === 'early') await import(url('client.js'));
const { clientConnection } = await import(url('client-connection.js'));
clientConnection.get();
const sock = sockets[0];
open(sock);
// Frames that arrive before the plane exists in the late order.
frame(sock, { type: 'lease-ok' });
frame(sock, { type: 'lease', count: 2, ttlMs: 60000 });
frame(sock, { type: 'wire-id', topic: 'room', id: 4 });
binary(sock, 4, 1, ['message', 'early-binary']);
frame(sock, { topic: 'room', event: 'message', data: 'early-json', seq: 2, epoch: 7 });
frame(sock, { topic: 'room', event: 'message', data: 'missing-generation', seq: 55 });
frame(sock, { topic: 'room', event: 'message', data: 'different-generation', seq: 60, epoch: 8 });
frame(sock, { topic: '__replay:other', event: 'rehydrate', data: { epoch: 9 } });
// Every way a replay window drops an offset, and one that keeps it.
for (const [topic, seq, event, data] of [
	['a', 7, 'truncated', {}], ['b', 3, 'gap', {}], ['c', 2, 'denied', {}],
	['d', 4, 'end', { truncated: true }], ['e', 6, 'end', { truncated: false }]
]) {
	frame(sock, { topic, event: 'x', data: 0, seq, epoch: 3 });
	frame(sock, { topic: '__replay:' + topic, event, data });
}
frame(sock, { type: 'batch', events: [{ topic: 'other', event: 'item', data: 1, seq: 5, epoch: 9, t: 1234, j: 50 }] });
await tick();

const client = await import(url('client.js'));
const connection = client.connect();
let latest;
connection.events.subscribe((value) => { if (latest === undefined) latest = value; })();
const events = [];
client.on('room').subscribe((value) => { if (value) events.push(value.data); });
await tick();
for (const topic of ['t1', 't2', 't3']) { client.on(topic).subscribe(() => {}); await tick(); }
let degraded = null;
connection._onLeaseDegraded((value) => { degraded = value; })();
binary(sock, 4, 3, ['message', 'late-binary']);
frame(sock, { topic: 'room', event: 'message', data: 'late-json', seq: 4, epoch: 7 });
for (const topic of ['other', 'a', 'b', 'c', 'd', 'e']) client.on(topic).subscribe(() => {});
await tick();
const subscribes = sent(sock).filter((m) => m.type === 'subscribe' || m.type === 'subscribe-batch').map((m) => m.topic ?? m.topics);

// Reconnect: the resubscribe carries the recovery offsets the connection kept.
connection.simulateOffline();
connection.resumeOnline();
const next = sockets[1];
open(next);
const resubscribe = sent(next).filter((m) => m.type === 'subscribe-batch');

// Topic-ids belong to one socket: an id announced only on the previous one
// resolves nothing here until the server announces it again.
const beforeIds = events.length;
binary(next, 4, 10, ['message', 'stale-id']);
frame(next, { type: 'wire-id', topic: 'room', id: 4 });
binary(next, 4, 11, ['message', 'fresh-id']);
const afterReconnect = events.slice(beforeIds);
console.log(JSON.stringify({ latest, events: events.slice(0, beforeIds), subscribes, degraded, resubscribe, afterReconnect }));
process.exit(0);
`;

/** @param {'early' | 'late'} order */
function run(order) {
	const out = execFileSync(process.execPath, ['--input-type=module', '-e', SCENARIO, order, pathToFileURL(src).href], {
		encoding: 'utf8',
		timeout: 20000
	});
	return JSON.parse(out.trim().split('\n').pop());
}

describe('a topic plane that attaches to an open connection', () => {
	const early = run('early');
	const late = run('late');

	it('reports what a plane attached at creation reports', () => {
		expect(late).toEqual(early);
	});

	it('keeps the topic-ids, the window, the offsets, the epochs and the latest event', () => {
		// The binary frame after attach resolves through the topic-id the server
		// announced before it.
		expect(late.events).toEqual(['late-binary', 'late-json']);
		// The two-permit window granted before attach paces the subscribes.
		expect(late.subscribes).toEqual(['room', 't1']);
		expect(late.degraded).toBe(true);
		// Offsets include the frames before attach; the epoch came from a replay
		// rehydrate before attach.
		// A replay window that was truncated, gapped, denied or ended truncated
		// dropped its topic's offset; one that ended whole kept it.
		expect(late.resubscribe).toEqual([{
			type: 'subscribe-batch',
			topics: ['room', 't1', 't2', 't3', 'other', 'a', 'b', 'c', 'd', 'e'],
			ref: 3,
			recover: { room: { offset: 4, epoch: 7 }, other: { offset: 5, epoch: 9 }, e: { offset: 6, epoch: 3 } }
		}]);
		expect(late.latest).toEqual({ topic: 'other', event: 'item', data: 1, seq: 5, epoch: 9, t: 1234, j: 50 });
	});

	it('drops a binary frame whose topic-id only the previous socket announced', () => {
		for (const result of [early, late]) expect(result.afterReconnect).toEqual(['fresh-id']);
	});
});

/** @param {any} node @param {(node: any) => boolean} match @returns {any} */
function find(node, match) {
	if (!node || typeof node !== 'object') return null;
	if (typeof node.type === 'string' && match(node)) return node;
	for (const value of Object.values(node)) {
		const children = Array.isArray(value) ? value : [value];
		for (const child of children) {
			const hit = child && typeof child === 'object' ? find(child, match) : null;
			if (hit) return hit;
		}
	}
	return null;
}

// Statements about pending recoveries exist only in the plane: a recovery is
// pending only once a plane has subscribed something. Exactly these are set
// aside, as normalised source; anything else that mentions a pending recovery
// stays in and fails the comparison.
const PENDING_ONLY = new Set([
	'constpending=pendingRecoveries.size===0?undefined:pendingRecoveries.get(msg.topic);',
	'constpending=pendingRecoveries.get(baseTopic);',
	'if(pending){pending.highest=undefined;pending.lost=true;}'
]);
// The plane's seq rule splits on a pending recovery; its `else` is the rule
// the frame state keeps, and its `if` may do exactly this.
const PENDING_SEQ = '{if(pending.highest===undefined||msg.seq>pending.highest){pending.highest=msg.seq;pending.highestEpoch=frameEpoch;}}';

/**
 * One copy of the sequence rules, as normalised source: the statements that
 * build the envelope, the seq rule, the replay rule and whatever else-branch
 * follows it, and the statements after the rule. Map names are normalised,
 * the plane's two-character prefilter on the topic is dropped (a fast path for
 * the startsWith both copies keep), and so are exactly the plane's
 * pending-recovery statements.
 * @param {string} file
 * @param {(ast: any) => any} locate - returns the function holding the rules
 */
function sequenceRules(file, locate) {
	const text = readFileSync(new URL(file, new URL('../', import.meta.url)), 'utf8');
	const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
	const fn = locate(ast);
	expect(fn?.body?.body, file).toBeTruthy();
	const body = fn.body.body;
	const source = (node) => text.slice(node.start, node.end)
		.replace(/frames\.seqs|lastSeenSeqs/g, 'SEQS')
		.replace(/frames\.epochs|lastSeenEpochs/g, 'EPOCHS')
		.replace(/\s+/g, '');
	const tracking = body.findIndex((node) => node.type === 'IfStatement' &&
		source(node.test) === "typeofmsg.seq==='number'" && node.alternate?.type === 'IfStatement');
	expect(tracking, file + ': the seq / replay rule').toBeGreaterThan(0);
	const rule = body[tracking];
	const stripPending = (nodes) => {
		const out = [];
		for (const node of nodes) {
			if (PENDING_ONLY.has(source(node))) continue;
			if (node.type === 'IfStatement' && source(node.test) === 'pending' &&
				source(node.consequent) === PENDING_SEQ && node.alternate?.type === 'BlockStatement') {
				out.push(...node.alternate.body.map(source));
				continue;
			}
			if (node.type === 'IfStatement' && node.consequent?.type === 'BlockStatement' && node.alternate === null) {
				const inner = stripPending(node.consequent.body);
				out.push(`if(${source(node.test)}){${inner.join('')}}`);
				continue;
			}
			out.push(source(node));
		}
		return out;
	};
	const seq = stripPending(rule.consequent.body);
	const replay = [];
	for (const node of rule.alternate.consequent.body) {
		if (PENDING_ONLY.has(source(node))) continue;
		if (node.type === 'IfStatement' && node.consequent?.type === 'BlockStatement' && node.alternate === null) {
			const kept = node.consequent.body.map(source).filter((s) => !PENDING_ONLY.has(s));
			replay.push(kept.length === 1 ? `if(${source(node.test)})${kept[0]}` : `if(${source(node.test)}){${kept.join('')}}`);
			continue;
		}
		replay.push(source(node));
	}
	return {
		envelope: body.slice(0, tracking).map(source),
		seq,
		replayCondition: source(rule.alternate.test).replace('msg.topic.charCodeAt(0)===95&&msg.topic.charCodeAt(1)===95&&', ''),
		replay,
		// The rule for replayed messages reads nothing but pending recoveries.
		afterReplay: rule.alternate.alternate === null || source(rule.alternate.alternate.test).includes('pendingRecoveries.size>0')
			? rule.alternate.alternate?.alternate ?? null : source(rule.alternate.alternate),
		tail: body.slice(tracking + 1).map(source)
	};
}

describe('the two copies of the sequence rules', () => {
	const named = (name) => (node) => node.type === 'FunctionDeclaration' && node.id?.name === name;
	const plane = () => sequenceRules('src/client-topics.js', (ast) => find(ast, named('dispatchEvent')));
	const frameState = () => sequenceRules('src/client-connection.js', (ast) =>
		find(find(ast, named('createFrameState')), (node) => node.type === 'Property' && node.key?.name === 'event')?.value);

	it('finds both copies', () => {
		const rules = plane();
		expect(rules.envelope.length).toBeGreaterThanOrEqual(5);
		expect(rules.replay.length).toBeGreaterThanOrEqual(3);
		expect(rules.replayCondition).toContain("'__replay:'");
	});

	it('build the same envelope, keep the same seq, and drop the same offsets', () => {
		const { tail: planeTail, ...planeRules } = plane();
		const { tail: frameTail, ...frameRules } = frameState();
		expect(frameRules).toEqual(planeRules);
	});

	it('end in their own sinks and nothing else', () => {
		// After the rule the copies differ only in where the event goes: the
		// plane's stores, the frame state's latest event. Anything more - a
		// late envelope field, another sequence rule - belongs above, in both.
		expect(plane().tail).toEqual([
			'latestEvent=wsEvent;',
			'if(eventsSubscribed)eventsStore.set(wsEvent);',
			'consttStore=topicStores.get(msg.topic);',
			'if(tStore)tStore.set(wsEvent);',
			'if(eventStores.size>0){consteStore=eventStores.get(`${msg.topic}\\0${msg.event}`);if(eStore)eStore.set(wsEvent.sourceGap===true?{data:msg.data,sourceGap:true}:{data:msg.data});}'
		]);
		expect(frameState().tail).toEqual(['frames.latest=wsEvent;']);
	});
});
