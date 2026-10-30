export function coalescedBadValue(kind) {
	if (kind === 'function') return () => {};
	if (kind === 'symbol') return Symbol('data');
	if (kind === 'bigint' || kind === undefined) return { n: 1n };
	return {
		toJSON() {
			if (kind === 'string') throw 'invalid JSON';
			if (kind === 'revoked') { const proxy = Proxy.revocable({}, {}); proxy.revoke(); throw proxy.proxy; }
			if (kind === 'prototype') throw new Proxy({}, { getPrototypeOf() { throw new Error('prototype failed'); } });
			if (kind === 'null') throw null;
			if (kind === 'undefined') throw undefined;
			if (kind === 'false') throw false;
			if (kind === 'number') throw 42;
			throw new TypeError('serialization failed');
		}
	};
}

export function coalescedNameProbe(ws, platform, msg) {
	if (msg.stall) {
		const chunk = new Uint8Array(1024 * 1024);
		for (let i = 0; i < 64 && ws.getBufferedAmount() <= 1024 * 1024; i++) ws.send(chunk, true);
	}
	platform.sendCoalesced(ws, { key: 'keep', topic: 'probe', event: 'coalesced-keep', data: 'original' });
	let threw = false;
	try {
		platform.sendCoalesced(ws, { key: 'keep', topic: 'probe', event: 'invalid', data: 'replacement', [msg.field]: msg.name });
	} catch { threw = true; }
	platform.sendCoalesced(ws, { key: 'report', topic: 'probe', event: 'coalesced-name-report', data: { threw, buffered: ws.getBufferedAmount() } });
}

// Behind backpressure, overwrite one key `count` times, then queue a report
// whose serialization reads how many times the overwritten values were
// serialized by then. The report drains after the latest overwrite.
export function coalescedOverwriteProbe(ws, platform, msg) {
	const chunk = new Uint8Array(1024 * 1024);
	for (let i = 0; i < 64 && ws.getBufferedAmount() <= 1024 * 1024; i++) ws.send(chunk, true);
	let serializations = 0;
	for (let n = 0; n < msg.count; n++) {
		platform.sendCoalesced(ws, { key: 'tick', topic: 'probe', event: 'coalesced-tick', data: { toJSON() { serializations++; return { n }; } } });
	}
	platform.sendCoalesced(ws, { key: 'overwrite-report', topic: 'probe', event: 'coalesced-overwrite-report', data: { toJSON() { return { serializations }; } } });
}

// Serializations of the most recent reentrant probe value, readable after the
// probe's own report frame has gone out.
let reentrantCalls = 0;

export function coalescedReentrantCalls(ws, platform) {
	platform.send(ws, 'probe', 'coalesced-reentrant-calls', { calls: reentrantCalls });
}

export function coalescedReentrantProbe(ws, platform, msg) {
	if (msg.stall) {
		const chunk = new Uint8Array(1024 * 1024);
		for (let i = 0; i < 64 && ws.getBufferedAmount() <= 1024 * 1024; i++) ws.send(chunk, true);
		platform.sendCoalesced(ws, { key: 'barrier', topic: 'probe', event: 'coalesced-barrier', data: 0 });
	}
	let calls = 0;
	reentrantCalls = 0;
	const value = {
		toJSON() {
			calls++;
			reentrantCalls = calls;
			platform.sendCoalesced(ws, { key: msg.repeat === 'new' ? 'chain:' + calls : msg.sameKey || msg.repeat ? 'value' : 'other', topic: 'probe', event: 'coalesced-latest', data: msg.repeat ? value : 2 });
			if (msg.fail) throw new Error('superseded serialization');
			return 1;
		}
	};
	platform.sendCoalesced(ws, { key: 'value', topic: 'probe', event: 'coalesced-older', data: value });
	platform.sendCoalesced(ws, { key: 'report', topic: 'probe', event: 'coalesced-reentrant-report', data: { toJSON() { return { calls }; } } });
}
