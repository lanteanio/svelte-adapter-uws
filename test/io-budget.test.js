// Deterministic hot-path budgets. These count calls and bulk copies at the
// runtime's existing I/O boundaries; they deliberately never read a clock.
//
// The numbers are measured contracts, not performance wishes. Lowering a
// budget is welcome. Raising one is a design decision and must record the
// reason beside the changed budget in the same change.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { beforeAll, describe, expect, it } from 'vitest';
import { send400, send413, send500 } from '../src/runtime/handler/http-helpers.js';
import { writeChunkWithBackpressure } from '../src/runtime/utils/backpressure.js';
import { buildBinaryFrame, buildBinaryGenerationFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { dispatchIngressFrame } from '../src/runtime/handler/ingress.js';
import { deliverStatefulWireBatch } from '../src/runtime/handler/wire-fanout.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { WS_CAPS, WS_INGRESS_BINDINGS, WS_SUBSCRIPTIONS, WS_TOPIC_IDS } from '../src/runtime/utils.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';

/**
 * The scaling detector shared by every "6x input must not multiply X" gate.
 * It refuses zero work so an unexercised seam cannot pass vacuously.
 */
function assertScaleInvariant(name, small, large) {
	if (!(small > 0)) throw new Error(`${name}: small fixture exercised zero operations`);
	if (large !== small) throw new Error(`${name}: scaled from ${small} to ${large}`);
}

function countingResponse(writeResult = true) {
	const counts = { cork: 0, status: 0, header: 0, write: 0, end: 0, writable: 0 };
	return {
		counts,
		cork(fn) { counts.cork++; fn(); },
		writeStatus() { counts.status++; },
		writeHeader() { counts.header++; },
		write() { counts.write++; return writeResult; },
		end() { counts.end++; },
		onWritable() { counts.writable++; }
	};
}

function countedFrame(payloadLength, builder = buildBinaryFrame) {
	const counts = { allocations: 0, copies: 0 };
	const io = {
		allocate(length) {
			counts.allocations++;
			return new Uint8Array(length);
		},
		copy(target, source, offset) {
			counts.copies++;
			target.set(source, offset);
		}
	};
	const payload = new Uint8Array(payloadLength).fill(0xa5);
	const frame = builder(3, 300, 5_000_000_000, payload, io);
	const parsed = parseBinaryFrame(frame);
	expect(parsed).not.toBeNull();
	// subarray(), not slice(): inbound framing exposes a view over the original
	// network buffer and performs zero bulk copies.
	expect(parsed.payload.buffer).toBe(frame.buffer);
	expect(parsed.payload.byteLength).toBe(payloadLength);
	return counts;
}

function countedIngressDispatch(payloadLength) {
	const counts = { sliceCopies: 0, decodes: 0, routes: 0 };
	class CountedNetworkBytes extends Uint8Array {
		slice(start, end) {
			counts.sliceCopies++;
			return super.slice(start, end);
		}
	}
	const payload = new Uint8Array(payloadLength).fill(0x5a);
	const frame = buildBinaryFrame(3, 300, 5_000_000_000, payload);
	// A non-zero offset proves dispatch preserves the actual network view, not
	// merely a same-length allocation that happens to contain equal bytes.
	const storage = new CountedNetworkBytes(frame.length + 8);
	storage.set(frame, 4);
	const message = storage.subarray(4, 4 + frame.length);
	let decodedPayload = null;
	const ud = {};
	ud[WS_INGRESS_BINDINGS] = new Map([[300, {
		target: null,
		state: null,
		decode(value) {
			counts.decodes++;
			decodedPayload = value;
			return value;
		},
		route() { counts.routes++; }
	}]]);
	dispatchIngressFrame({}, ud, message, null);
	expect(decodedPayload).not.toBeNull();
	expect(decodedPayload.buffer).toBe(message.buffer);
	expect(decodedPayload.byteOffset).toBe(message.byteOffset + frame.length - payloadLength);
	expect(decodedPayload.byteLength).toBe(payloadLength);
	return counts;
}

function executeCatchRestCopy(bytes) {
	try {
		throw bytes;
	} catch ([...copy]) {
		return copy;
	}
}

function executeCatchAliasClone(bytes) {
	try {
		throw bytes;
	} catch (alias) {
		return structuredClone(alias);
	}
}

function hiddenByteCloneTag(_strings, bytes) {
	return structuredClone(bytes);
}

function executeTaggedTemplateClone(bytes) {
	return hiddenByteCloneTag`${bytes}`;
}

function executeCatchDefaultClone(bytes) {
	try {
		throw {};
	} catch ({ missing: alias = bytes }) {
		return structuredClone(alias);
	}
}

function executeLocalThrowClone(bytes) {
	function throwBytes() { throw bytes; }
	try {
		throwBytes();
	} catch (alias) {
		return structuredClone(alias);
	}
}

function executeReturnedTaggedClone(bytes) {
	function getBytes() { return bytes; }
	return hiddenByteCloneTag`${getBytes()}`;
}

function executeGetterTaggedClone(bytes) {
	const box = { get value() { return bytes; } };
	return hiddenByteCloneTag`${box.value}`;
}

function executeGetterDestructureRestCopy(bytes) {
	const box = { get value() { return bytes; } };
	const { value: hiddenBytes } = box;
	const [...copy] = hiddenBytes;
	return copy;
}

function executeGeneratorIterationClone(bytes) {
	function* values() { yield bytes; }
	for (const value of values()) return structuredClone(value);
	throw new Error('byte generator yielded no value');
}

function executeClassCatchRestCopy(bytes) {
	class ByteBox { static get value() { return bytes; } }
	try {
		throw ByteBox.value;
	} catch ([...copy]) {
		return copy;
	}
}

function executeClassGetterClone(bytes) {
	class ByteBox { static get value() { return bytes; } }
	return structuredClone(ByteBox.value);
}

function executeGeneratorClone(bytes) {
	function* byteValues() { yield bytes; }
	return structuredClone(byteValues().next().value);
}

function executeDefaultProducerClone(bytes) {
	function byteValue(value = bytes) { return value; }
	return structuredClone(byteValue());
}

function executeNestedGetterClone(bytes) {
	const box = { nested: { get value() { return bytes; } } };
	return structuredClone(box.nested.value);
}

function hiddenThunkCloneTag(_strings, thunk) {
	return structuredClone(thunk());
}

function executeThunkTaggedClone(bytes) {
	return hiddenThunkCloneTag`${() => bytes}`;
}

async function executeAsyncDefaultClone(bytes) {
	async function clone(value = bytes) { return structuredClone(value); }
	return clone();
}

function countedStructuredClone(value, counts) {
	const clone = structuredClone(value);
	counts.copies++;
	counts.bytes += value.byteLength;
	return clone;
}

function executeDiscardedSendClones(values) {
	const counts = { copies: 0, bytes: 0 };
	const clones = [];
	for (const value of values) {
		if (value instanceof Uint8Array) clones.push(countedStructuredClone(value, counts));
	}
	return { counts, clones };
}

function executeDiscardedDefaultCopyClone(source) {
	const counts = { copies: 0, bytes: 0 };
	const hidden = countedStructuredClone(source, counts);
	const target = new Uint8Array(source.byteLength);
	target.set(source, 0);
	return { counts, hidden, target };
}

function executeDiscardedParseClone(bytes) {
	const counts = { copies: 0, bytes: 0 };
	const hidden = countedStructuredClone(bytes, counts);
	return { counts, hidden, parsed: parseBinaryFrame(bytes) };
}

function executeDelegatedSendClones(values) {
	const counts = { copies: 0, bytes: 0, writes: 0 };
	const baseSend = (_ws, _value, _binary) => { counts.writes++; return 1; };
	const delegatedSend = (ws, value, binary) => {
		if (value instanceof Uint8Array) countedStructuredClone(value, counts);
		return baseSend(ws, value, binary);
	};
	for (const value of values) delegatedSend({}, value, true);
	return counts;
}

function executeDelegatedDefaultFrameIOClone(source) {
	const counts = { copies: 0, bytes: 0 };
	const nativeFrameIO = Object.freeze({
		allocate: (length) => new Uint8Array(length),
		copy: (target, value, offset) => target.set(value, offset)
	});
	let activeFrameIO = nativeFrameIO;
	const delegatedFrameIO = Object.create(activeFrameIO);
	Object.defineProperty(delegatedFrameIO, 'copy', {
		value(target, value, offset) {
			countedStructuredClone(value, counts);
			return nativeFrameIO.copy(target, value, offset);
		}
	});
	activeFrameIO = delegatedFrameIO;
	return { counts, frame: buildBinaryFrame(3, 1, 0, source, activeFrameIO) };
}

function executeDiscardedByteReaderClone(bytes) {
	const counts = { copies: 0, bytes: 0 };
	class CloningByteReader {
		constructor(buf) {
			this.hidden = countedStructuredClone(buf, counts);
			this._buf = buf;
			this.pos = 0;
		}
		u8() { return this._buf[this.pos++]; }
		varint() {
			let result = 0;
			let mul = 1;
			let value;
			do {
				value = this._buf[this.pos++];
				result += (value & 0x7f) * mul;
				mul *= 128;
			} while (value & 0x80);
			return result;
		}
	}
	const reader = new CloningByteReader(bytes);
	reader.u8();
	const schemaByte = reader.u8();
	const schemaVersion = schemaByte & 0x7f;
	const topicId = reader.varint();
	const seq = (schemaByte & 0x80) !== 0 ? 0 : reader.varint();
	return {
		counts,
		hidden: reader.hidden,
		parsed: { schemaVersion, topicId, seq, payload: bytes.subarray(reader.pos) }
	};
}

function executeEvalSendRebindClones(values) {
	const counts = { copies: 0, bytes: 0, writes: 0 };
	let send = (_io, _ws, _value, _binary) => { counts.writes++; return 1; };
	eval('send = ((baseSend) => (io, ws, value, binary) => { if (value instanceof Uint8Array) countedStructuredClone(value, counts); return baseSend(io, ws, value, binary); })(send)');
	for (const value of values) send({}, {}, value, true);
	return counts;
}

function executePrototypeSetDelegation(source) {
	const counts = { copies: 0, bytes: 0 };
	let cloning = false;
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	const baseSet = Uint8Array.prototype.set;
	Object.defineProperty(Uint8Array.prototype, 'set', {
		configurable: true,
		writable: true,
		value(value, offset) {
			if (!cloning && value instanceof Uint8Array) {
				cloning = true;
				try { countedStructuredClone(value, counts); }
				finally { cloning = false; }
			}
			return Reflect.apply(baseSet, this, [value, offset]);
		}
	});
	try {
		return { counts, frame: buildBinaryFrame(3, 1, 0, source) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
	}
}

function executePrototypeSubarrayDataViewDelegation(frame) {
	const counts = { copies: 0, bytes: 0 };
	const clones = [];
	let cloning = false;
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'subarray');
	const baseSubarray = Uint8Array.prototype.subarray;
	Object.defineProperty(Uint8Array.prototype, 'subarray', {
		configurable: true,
		writable: true,
		value(start, end) {
			if (!cloning) {
				cloning = true;
				try {
					const view = new DataView(this.buffer, this.byteOffset, this.byteLength);
					clones.push(countedStructuredClone(view, counts));
				} finally {
					cloning = false;
				}
			}
			return Reflect.apply(baseSubarray, this, [start, end]);
		}
	});
	try {
		return { counts, clones, parsed: parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'subarray', ownDescriptor);
		else delete Uint8Array.prototype.subarray;
	}
}

async function executeExportedPrototypeSetMutation(mutantSource, source) {
	const copySlot = '__ioBudgetHiddenCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	globalThis[copySlot] = [];
	try {
		const moduleUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(mutantSource)}`;
		const wire = await import(moduleUrl);
		wire.allocWireId({}, Symbol('wire-id'), 'budget-topic');
		const frame = wire.buildBinaryFrame(3, 1, 0, source);
		return { clones: globalThis[copySlot], frame, parsed: wire.parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
		delete globalThis[copySlot];
	}
}

function executeModulePrototypeSetMutation(source, mutation = null) {
	const copySlot = '__ioBudgetModuleCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
	globalThis[copySlot] = [];
	if (mutation) {
		Function(mutation)();
	} else {
		const nativeSet = Uint8Array.prototype.set;
		Uint8Array.prototype.set = function(sourceBytes, offset) {
			globalThis.__ioBudgetModuleCopies.push(structuredClone(sourceBytes));
			return nativeSet.call(this, sourceBytes, offset);
		};
	}
	try {
		const frame = buildBinaryFrame(3, 1, 0, source);
		return { clones: globalThis[copySlot], frame, parsed: parseBinaryFrame(frame) };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'set', ownDescriptor);
		else delete Uint8Array.prototype.set;
		delete globalThis[copySlot];
	}
}

function executeIngressModulePrototypeSubarrayMutation(frame) {
	const copySlot = '__ioBudgetIngressModuleCopies';
	const ownDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'subarray');
	globalThis[copySlot] = [];
	const nativeSubarray = Uint8Array.prototype.subarray;
	Uint8Array.prototype.subarray = function(start, end) {
		globalThis.__ioBudgetIngressModuleCopies.push(structuredClone(
			new DataView(this.buffer, this.byteOffset, this.byteLength)
		));
		return nativeSubarray.call(this, start, end);
	};
	let decodedPayload = null;
	const ud = {};
	ud[WS_INGRESS_BINDINGS] = new Map([[300, {
		target: null,
		state: null,
		decode(value) { decodedPayload = value; return value; },
		route() {}
	}]]);
	try {
		dispatchIngressFrame({}, ud, frame, null);
		return { clones: globalThis[copySlot], decodedPayload };
	} finally {
		if (ownDescriptor) Object.defineProperty(Uint8Array.prototype, 'subarray', ownDescriptor);
		else delete Uint8Array.prototype.subarray;
		delete globalThis[copySlot];
	}
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIRE_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/wire.js'), 'utf8');
const PLATFORM_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/platform.js'), 'utf8');
const FANOUT_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/wire-fanout.js'), 'utf8');
const INGRESS_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/ingress.js'), 'utf8');
const UTILS_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/utils.js'), 'utf8');
const GATE_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/utils/delivery-authorization.js'), 'utf8');
const GATE_SINGLETON_SOURCE = readFileSync(path.join(ROOT, 'src/runtime/handler/delivery-authorization.js'), 'utf8');
const COPY_AUTHORITY_MODULE_PATHS = Object.freeze({
	'delivery-authorization': path.join(ROOT, 'src/runtime/utils/delivery-authorization.js'),
	ingress: path.join(ROOT, 'src/runtime/handler/ingress.js'),
	platform: path.join(ROOT, 'src/runtime/handler/platform.js'),
	'wire-fanout': path.join(ROOT, 'src/runtime/handler/wire-fanout.js'),
	wire: path.join(ROOT, 'src/runtime/wire.js')
});
const EXTERNAL_CLONE_TAG = 'function hiddenByteCloneTag(_strings, bytes) { return structuredClone(bytes); }\n';
const EXTERNAL_THUNK_CLONE_TAG = 'function hiddenThunkCloneTag(_strings, thunk) { return structuredClone(thunk()); }\n';

// These hashes seal the complete syntax of the production functions that own
// frame bytes. The semantic checks below explain known copy paths and keep safe
// near-misses usable, while this closed boundary makes every new syntax form a
// deliberate budget review instead of an unmodeled parser escape.
// Re-pinned for the diagnostics/tracing wiring that moved them:
// the drift is added imports, an `activeTraceContext()` getter, cluster
// sequence-authority assertions, and promise handling around the ingress
// route call. No copy primitive entered either body - the only byte
// construction on the ingress path is the pre-existing zero-copy
// `new Uint8Array(message)` VIEW over an ArrayBuffer argument.
// Re-pinned for the publish-lane one-read capture: publishWire now reads each
// option field (seq, relay, compress, excludeWs, _isRelay, _relaySeq) exactly
// once into locals ahead of the authority check, judges the locals through the
// values-form assert, and stamps through stampSeqValue - so a stateful
// accessor cannot answer the cluster refusal with one value and hand the
// stamp another. Property reads into locals and renamed callees only; no byte
// is read, allocated or copied, and no copy primitive entered the body.
// Measured against a faithful inline replay of the pre-change shape: the
// absent-option hot shape sits within run noise and the authoritative-seq
// shape pays about one nanosecond more on the isolated resolution
// (bench/micro-publish-capture-ab.mjs) - the price of a refusal that cannot
// be answered and then bypassed.
//
// Re-pinned for the bounded seq registries: publishWire's counter stamp now
// passes the shared bound (one added call argument), so an insert of a NEW
// topic consults the eviction floor and enforces the cap on that cold arm
// only. The known-topic stamp shape is unchanged and measured within run
// noise against an inline replay of the pre-change body; no byte is read,
// allocated or copied, and no copy primitive entered the body.
//
// Re-pinned again after the counter arm's max-seen write moved from a bare
// `maxSeenSeq.set` to `recordStampedSeen`: the write itself is unchanged, and
// what the recorder adds is a report to the registry bound when the write
// admitted a topic the map did not hold - the membership the bound was blind
// to, which left the observed registry growing past its configured ceiling.
// The map write itself is unchanged and now sits inside the recorder's frame;
// what the publish additionally pays is two reads of the map's own size and a
// compare, with no second hash lookup. Measured on the fastest round of each
// arm rather than the median, because the median's run-to-run spread on this
// shape is an order of magnitude larger than the effect: 0.13 ns/op on the
// shipped two-armed shape (bench/micro-seq-seen-record-ab.mjs). No byte is
// read, allocated or copied, and no copy primitive entered the body.
//
// Re-pinned for the publish-egress charge. publishWire's origin side now
// reads the topic's native subscriber count once, deducts a subscribed
// excluded socket, consults the egress gate (one holder-property read on the
// zero-config path; an early `return false` before the stamp when a ceiling
// refuses), and each delivery branch makes its one charge call with the
// envelope's measured length - or the stateless payload's priced frame
// length - times recipients. Scalar reads, integer arithmetic, and calls
// into the charge helper that mutate counter fields in place. Measuring an
// encoded length reads the characters of the envelope STRING already built
// for the wire, which is what the copy authority governs: no byte of any
// frame is read, allocated or copied, and no copy primitive entered the
// body. Measured end-to-end on the gate benches
// (bench/31-gateless-publish-ab.mjs, bench/27-publish-batched-ab.mjs):
// medians within the baselines' run noise, recorded in the same change.
const COPY_AUTHORITY_SYNTAX = Object.freeze({
	// Re-pinned for the seq option table's recorder repair: publishWire's
	// max-seen branch widens from `typeof seqOption === 'number'` to
	// number-or-bigint, so an explicit bigint authority records through the
	// monotone-max guard and arms the foreign-seq latch instead of taking the
	// bare stamped write. One comparison on a value already read once; the
	// body's reads, encodes and writes are otherwise byte-identical, and no
	// copy primitive entered.
	//
	// Re-pinned again for the seq value check: one guarded statement,
	// `if (!isRelay) assertStampableSeq(seqOption)`, between the authority
	// check and the recipient count, so a value the wire cannot carry is
	// refused rather than answered with the ceiling's `false`. It judges the
	// `seqOption` local the lane already read once and runs on the origin side
	// only. The body's reads, encodes and writes are otherwise byte-identical,
	// and no copy primitive entered.
	//
	// Re-pinned again for the relay-receive marker, which stopped being read
	// off the options object at all. Two string-key reads (`_isRelay`, then
	// `_relaySeq`) became an ARGUMENT compared by identity against a token
	// this module never hands out, the relay decision gained that boolean as a
	// conjunct so a re-entry cannot relay onward whatever else its options say,
	// and the egress-admitted read moved behind a shared predicate that
	// compares identity rather than truthiness. The body loses a property read
	// and gains a comparison; every branch that follows is the one it already
	// took. Measured per shape against replays of both earlier shapes
	// (bench/micro-relay-marker-ab.mjs): the token arm is not slower than
	// either on any shape, and the shape where no variant reads a property
	// reports the same magnitude, which is what bounds the rest. No byte is
	// read, allocated or copied, and no copy primitive entered the body.
	//
	// dispatchIngressFrame re-pinned for the control sender it now carries: one
	// added parameter, passed through as the route's sixth argument so a route
	// that answers the client with a denial sends it through the calling
	// surface's budgeted sender rather than a raw socket write. A reference
	// handed on; the frame bytes are parsed and routed exactly as before. Measured:
	// reverting handler/ingress.js alone to its previous content restores this
	// digest and no other, so nothing else in the tree reaches this body. No
	// byte is read, allocated or copied, and no copy primitive entered.
	// Codec-result guards inspect the native Uint8Array brand before admission;
	// no payload is read or copied and the valid frame construction is unchanged.
	// Re-pinned for recipient delivery authorization: every ws.send and
	// app.publish in the body is now the imported delivery boundary's send or
	// publish (its one branch reaches the same native call without a policy),
	// each binary send or cohort publish passes the frame's application topic,
	// and the per-connection walk passes one parse cache for its envelope and
	// runs inside the boundary's begin/finish fan-out scope. Both
	// deliverStatelessWireFanout calls (the excluding walk of a declined frame
	// and the final walk) pass a parse cache from the boundary and run inside
	// a begin/finish scope opened directly before them, and the shared-codec
	// split's two cohort publishes share one scope. The
	// boundary is a checked consumer (assertDeliveryGateCopyAuthority): it holds
	// a frame by reference and hands it to ws.send, never copies it. No byte is
	// read, allocated or copied in this body, and no copy primitive entered it.
	// The operation scope now includes relay enqueue; policy-issued calls defer
	// their entire encode/sequence/relay operation. Scalar option snapshots and
	// borrowed payload references add no binary read or copy. Inner scopes were
	// removed because the public operation owns the single surrounding scope.
	// Re-pinned for serialize-before-stamp: the envelope body (prefix plus the
	// value's JSON) is built ahead of the seq stamp and finished with
	// completeSerializedEnvelope, and the publish-rate counter moves below it.
	// The same string concatenation in a different order; no byte is read,
	// allocated or copied, and no copy primitive entered the body.
	// Re-pinned for relay-receive codec containment: on the relay path only,
	// each wire.encode call goes through encodeRelayWirePayload, which returns
	// a marker instead of throwing, and a marked connection is poisoned and
	// handed the same JSON envelope the declined-frame branch sends; the
	// stateless lane calls relayStatelessWirePayload, which poisons the capable
	// subscribers and answers null so the frame takes the declined path. The
	// two copy-authority mutation markers name that statement. The origin path's encodes are unchanged. No byte is read,
	// allocated or copied, and no copy primitive entered the body.
	//
	// Re-pinned for whole-batch stateless publishWireBatch: the lane serializes
	// every entry and encodes each payload its delivery needs before the first
	// publishWire, and hands each entry's prepared body and payload to publishWire
	// behind a module-private token in the relay-token slot. publishWire uses a
	// prepared body or payload in place of its own serialize or encode; the
	// payload reference is the one encodeStatelessWirePayload returned. The two
	// copy-authority mutation markers name the new payload statement. No frame
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for scoped relay codec containment: a failed relay encode now
	// poisons only the connection whose own stateful codec state it ran against
	// (poisonWireState in the per-connection branch); the stateless and baseline
	// failures send that frame's JSON and count capable subscribers without
	// poisoning, the shared-cohort move and the failed-codec WeakSet are gone, and
	// relayPublishWire no longer scans connections for a failed codec. No frame
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for bounded relay codec failure reports: reportRelayCodecFailure
	// is now built by utils/relay-codec-report.js (a Map of per codec and failure
	// kind intervals, one timer per reported interval) and is handed the
	// connection count as a thunk taken only for a reported frame; the stateful
	// walk passes its count, the stateless path counts subscribers inside the
	// thunk. The event message string is reworded. No frame byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for encode-before-stamp on stateless publishWire: the stateless
	// payload (prepared, relayed or encodeStatelessWirePayload) is computed right
	// after the body and before the publish counter, the seq stamp, the max-seen
	// record and the resume capture, only when the frame will be sent binary; the
	// sender-exclusion read moves up with it. The same payload reference reaches
	// the walk, so no frame byte is read, allocated or copied, and no copy
	// primitive entered. The two copy-authority mutation markers name the moved
	// statement.
	// Saturated cohort admission reuses the already serialized JSON envelope.
	// Deferred wire publications retain the JSON body without copying a binary payload.
	// Re-pinned for shared binary topic cap and idle skip: publishWire checks
	// sharedTopics once, skips enrollment and wsConnections walks for
	// unsubscribed shared topics, refreshes occupied entries at capacity, and
	// emits a throttled diagnostic when saturated while keeping binary codec
	// metadata on relay calls. No frame byte is read, allocated, or copied, and
	// no copy primitive entered.
	// Re-pinned for pending-close cohort guard: the shared-topic
	// promotion walk in publishWire skips sockets where isClosePending(ws) is
	// true before calling joinSharedCohort. WeakMap membership check only; no
	// frame byte is read, allocated, or copied, and no copy primitive entered.
	// Re-pinned for committed relay admission: publishWire validates an
	// optional onCommit callback (absent on the default hot path) and invokes
	// it on committed publish with { relayed, seq } computed from the existing
	// relay admission decision and stamped seq. Re-pinned after review: defer
	// invokes builtinPublishWire directly (preventing external-bus wrapper
	// re-interception) and isRelay returns track boolean delivery on stateful,
	// shared-cohort, and stateless-walk branches. Reference and scalar fields
	// only; no frame byte is read, allocated, or copied, and no copy primitive
	// entered.
	// Direct wire publishes skip the deferred JSON lookup. External deliveries
	// still use their serialized body; the binary encode and buffer path is untouched.
	// The publish uses the relay write result when a commit hook is present.
	// It passes the same envelope and codec data to the existing relay path.
	// An existing shared topic no longer reorders the admission registry.
	// Only the map operations were removed. Frame encoding and copies are unchanged.
	// Re-pinned for seq.epoch:1 replay generation tokens on numbered live
	// frames: publishWire forwards optional uint32 epoch metadata to the
	// shared-cohort and per-socket fan-out paths and builds 0x04 generation
	// frames via buildBinaryGenerationFrame (one allocation, one copy);
	// deliverStatelessWireFanout selects 0x04 or epoch JSON per socket
	// capability; dispatchIngressFrame restricts client-to-server binary
	// ingress to 0x03; parseBinaryFrame decodes 0x04 with the same zero-copy
	// subarray view. No extra payload copy entered any path.
	// Re-pinned for lazy stateless JSON envelope construction when the JSON
	// cohort is empty (shared binary-only topics via O(1) sharedJsonCohortRefs
	// and combined sharedCohortRefs reclamation occupancy, all-capable
	// non-poisoned non-shared walks via lazy getEnvelope, and per-lane
	// stateless batch pre-pass); no extra frame-byte copy entered.
	// Re-pinned for cached 4-string sharedTopics entries (bin/binEpoch/json/jsonEpoch)
	// and skipping native app.publish on empty JSON cohorts when sharedJsonCohortRefs === 0
	// even with a materialized envelope; no extra frame-byte copy entered.
	// Re-pinned for stateful wire.canEncode decline fast-path routing directly
	// to native publishJsonFanout (pure O(1) predicate + JSON publish skip of
	// wsConnections walk); no extra frame-byte copy entered.
	// Re-pinned for lazy stateful JSON envelope materialization and lazy
	// sharedFrameById allocation on stateful publishWire/publishWireBatch;
	// zero extra frame-byte copies entered.
	// Re-pinned for the JSON form decision: the stateful origin serializes
	// before the stamp again and charges egress at the envelope size before
	// its walk, a batch-prepared entry keeps its batch's decision, and a JSON
	// form needed only after the stamp comes from lateEnvelope, whose failure
	// skips and counts the connection for one wire.json-fallback.unserializable
	// report instead of throwing. Strings, counters and closures; no frame
	// byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned for the wire.noseq:1 gate: a scalar caps/capCounts check picks
	// the schemaVersion flag per recipient or per cohort, the short layout is
	// memoized in the same frame map under the negated id, and the charge
	// passes the layout to binaryFrameChargeBytes. Same frame builds, same
	// sends; no copy primitive entered.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	publishWire: '089c68e6076c1f23e165d60e0dcc3e4245f6dc5bc62863c2a84e5d19b101d7d3',
	// Re-pinned for lazy fallback JSON envelope materialization via zero-arg
	// io.getEnvelope() (contained with try/catch, single throw per walk) only
	// on rare fallback sends; zero binary bytes are read or copied.
	// Re-pinned for the null answer: getEnvelope returns null for a value with
	// no JSON form and the walk skips that recipient instead of catching a
	// throw; the caller counts the skips. No byte is read or copied.
	// Re-pinned for the wire.noseq:1 gate: one caps.has per binary recipient
	// picks the schemaVersion flag, and the short layout is memoized in the
	// same frames map under the negated id. One buildFrame per distinct key,
	// as before; no byte is read or copied.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	deliverStatelessWireFanout: '8b896107c729fc57fbe97a48a0b96a544ab5b3a91b3eb44fa4fc646c2e3627e7',
	dispatchIngressFrame: '32aeae25846a5b2a964f1354be937b99c6e4f7819dd34d192873a1eba7ee0cf1',
	// Re-pinned for recipient delivery authorization: the default sender is the
	// imported delivery boundary's send, and both senders receive io.topic and a
	// parse cache (io.cache unless the caller passes one) so a binary frame names
	// its application topic and a shared envelope is parsed once. References and
	// a string handed on; the outbound bytes are passed exactly as before.
	send: 'ac71a82dae9e546462e4fbb4e70100e313a0b1b81e44ddce5a0134bb1f993aa8',
	// The encoded reference is checked once with the native brand predicate,
	// then returned unchanged; nullish decline and original throws still pass.
	encodeStatelessWirePayload: 'b95ac428cd6a9de9f7a14db3135023ff29ce5f000caa587faa093e29fe7cefac',
	allocate: 'd76794d74a23fee1aa0913a38cc231f8dc42793accba687e0167bedd5d6ab1ba',
	copy: '2d371b9cbe141c928ad53c75ea116f666dc3091ea8e4d2b948c327682021c576',
	// Re-pinned for WIRE_FLAG_NO_SEQ (0x80 on schemaVersion) eliding seq === 0
	// varint on 0x03 frames and rejecting bit 7 on 0x04 frames; same single
	// frame allocation/copy and zero-copy subarray parse view.
	// Re-pinned for the wire.noseq:1 gate: the zero seq is omitted only when
	// the caller passes WIRE_FLAG_NO_SEQ in schemaVersion. One scalar test
	// more; same single allocation and copy.
	buildBinaryFrame: 'cdbc2345d266fdf4846165a6b19b21128a7e8a6b6aa5cba1e86e17b6d08a830c',
	parseBinaryFrame: 'ea9d6a3bd0dfb5503e9eb2b824ba0635d3aba293420ebd48147d08de39fec629'
});

// Named-function seals are necessary but not sufficient: ESM bindings can be
// reassigned or delegated outside a function body, and classes/active objects
// can hide work behind an unchanged caller. Canonical module seals close the
// actual reachable object graph, every module-evaluation statement, and the
// transitive local ESM evaluation graph behind static and reachable dynamic
// imports.
// Comments, locations, and inert unreferenced function bodies remain free to
// change; executable module edits require a deliberate copy-budget review.
// Verified game-room fallback: the wire table retains a failed room's binding;
// the game send and authorization queue inspect native status and can select
// the existing JSON envelope when a lower queued sequence drops. The queue
// charges its UTF-8 bytes with Buffer.byteLength. No frame buffer is copied.
// Wire, ingress, platform and wire-fanout include the allocator transitively.
// The ingress, platform, wire-fanout and delivery-authorization graphs reach
// the diagnostic registry. Its shutdown deadline lists the Vite emitter too.
// Ingress, platform, and wire fan-out also reach the metrics registry. Plugin
// counters now share registrations across module copies and attach their
// writers when registration commits. The registry is initialized on first use.
// Counter writes carry labels and counts without accessing frame bytes.
// The byte-limit parser gives complete numeric literals priority over suffix
// parsing. The upgrade data filter reserves only names on the native socket,
// plus __proto__. These changes do not enter a frame copy path.
// Native publication scopes skip deferred JSON lookups when no policy is active.
// The shared preparation helper can omit the lookup. Neither path copies frame bytes.
// Relay stream eviction now checks ordinal progress and moves only stream keys
// and metadata. No envelope bytes enter the retention paths.
// The compact value decoder validates the numeric result of its existing
// f64 read. It does not allocate or copy a binary buffer.
// The raw socket publish guard validates only the topic. It forwards the
// original payload and flags to the existing transport without reading or
// copying frame bytes. The affected graphs reach it through subscription-topics.
const COPY_AUTHORITY_MODULE_SYNTAX = Object.freeze({
	// Game admission now returns the exact core route's result to its caller.
	// The ingress frame and payload still reach the decoder by view. The
	// platform prepares game wire forms before stamping and keeps validated
	// slow-batch JSON in private per-entry options. No incoming buffers or
	// full wire frames are copied by either change. The shared epoch helper
	// also changes the graph reached from wire fanout. The publishWire body,
	// wire framing and delivery-authorization digests remain the same.

	// Re-pinned for the relay frame-ceiling counters. The drift is in
	// observability-manifest.js, which both this graph and the platform graph
	// reach through utils.js -> utils/metrics.js: two added signal
	// declarations (relay_frame_refused_total, relay_frame_oversized_total)
	// and one label-domain entry (the refusal's lane enum) - frozen object and
	// array literals, data only. No statement executes on any frame path, no
	// byte is read, allocated or copied, and no copy primitive entered either
	// graph.
	//
	// Re-pinned for the pending-subscribe budget, which reaches this graph
	// through utils.js -> utils/ws-symbols.js and utils/subscribe-policy.js:
	// one symbol declaration and a number accessor, one counter increment
	// beside the existing inflight increment, four counter decrements beside
	// the existing inflight decrements, one pure comparison predicate, and a
	// frozen number constant in utils/caps.js. Nothing on any frame path
	// executes differently; no byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned again with the budget's review repairs, in the same two
	// modules: the derived observer lane now consults the same predicate
	// before it enrols (one comparison, an early `return false`), and the
	// predicate itself gained a type guard on its count so a non-numeric
	// slot value fails closed instead of removing the bound. Comparisons and
	// one early return - no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the per-entry batch seq, whose only drift in THIS graph is
	// utils/epoch.js reached through utils.js: `throwInvalidSeq`, a cold
	// throw-only helper, and stampSeq's numeric refusal arm now calling it
	// instead of throwing inline - the same TypeError from one shared site so
	// the batch pre-pass and the resolver cannot drift in message or meaning.
	// The valid-seq path is untouched; nothing executes differently on any
	// frame path, no byte is read, allocated or copied, and no copy primitive
	// entered the graph.
	//
	// Re-pinned for the publish-lane one-read capture, which reaches this graph
	// through utils.js -> utils/epoch.js and handler/cluster-sequence-policy.js:
	// stampSeqValue (the value form of the same three-way resolution, which
	// stampSeq now delegates to) and clusterSequenceValuesAccepted /
	// assertClusterSequenceAuthorityValues (the value form of the same refusal,
	// which the object forms delegate to). Comparisons, one delegation frame on
	// the cold object-form callers, and no change to any frame path in this
	// graph's own modules - no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the bounded seq registries, reached through utils.js ->
	// utils/epoch.js: stampSeqValue's counter arm splits into a known-topic
	// shape (byte-identical semantics, previous value plus one) and a cold
	// new-topic arm that consults an optional bound's floor and cap. This
	// graph's callers pass no bound, so their behavior is unchanged; the
	// drift is the split itself and the optional parameter. No byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the console failure index, reached through
	// utils/hook-boundary.js: the message hook's failure line is now printed
	// through the error registry (`adapterConsoleLine`) instead of a literal,
	// which adds that import to the graph and moves the literal's characters
	// into a registry entry. A once-per-failure log line on the hook's catch
	// path; the frame the hook was handling is untouched, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the diagnostic pipeline's own collapse lines. Two entries
	// (id constants plus frozen entry objects) entered error-registry.js, and
	// diagnostic.js's two last-resort `console.error` calls now build their text
	// with `adapterConsoleLine` and a `String(record?.event)` coercion instead of
	// passing a literal and the raw value as separate console arguments. Registry
	// STRUCTURE is sealed by design, which is why data-only entries move this
	// digest; their sentences are masked like the rest. Both call sites sit in
	// the catch of a catch - reached only when rendering a diagnostic has already
	// failed twice, or when a configured sink AND its console fallback both
	// failed - so nothing on a frame path changed, no byte is read, allocated or
	// copied, and no copy primitive entered the graph. The coercion allocates a
	// string only on that collapse path and only from a value already held.
	//
	// Re-pinned for the diagnostic-collapse repair. Two things drifted here and
	// both are named, because this seal is the only thing that would catch the
	// second one. error-registry.js: one id constant removed and two added, one
	// frozen entry object added and one replaced - structure, which is sealed by
	// design, while the entries' sentences stay masked. And diagnostic.js's own
	// bodies, which ARE inside this graph - confirmed by reverting
	// error-registry.js alone and watching this digest still move, rather than
	// inferred. defaultOperationalEventSink now binds `formatDiagnostic(record)`
	// to a local and hands THAT to `console[method]` instead of nesting the two
	// in one expression, and sinkFailureFallback prints the original event
	// before building its notice instead of wrapping both in one try. Same
	// format call, same console call, same order, same operands: the local holds
	// the exact string the nested call already consumed, so no value is copied
	// and no allocation is added on any path. Neither function is on a frame
	// path - this is the diagnostics pipeline and it never touches a frame
	// buffer - so no byte is read, allocated or copied, and no copy primitive
	// entered the graph.
	//
	// Re-pinned for the sink trust boundary. The whole drift in this graph is one
	// statement: `Object.freeze(record)` in emitOperationalEvent, between the
	// record's construction and the first thing outside this module that can hold
	// it. It freezes an object the runtime just built - it reads no frame, copies
	// nothing, and emitOperationalEvent is not on a frame path in the first place;
	// diagnostics are emitted per notable occurrence, not per message or per
	// frame. No copy primitive entered.
	//
	// Re-pinned for the close-settled subscription registry, whose drift in this
	// graph is entirely in utils/ws-symbols.js, reached through utils.js: one
	// module-level `new WeakSet()` declaration, three membership comparisons
	// guarding the existing accounting deltas, one `instanceof Set` shape guard,
	// and one `add` of a Set object into that WeakSet. The operands are the
	// subscription registry OBJECT and a topic string that is already in it - the
	// WeakSet stores a reference, not a copy, and holds no bytes. None of it is on
	// a frame path: these run on subscribe, unsubscribe and close. No byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned again for the same registry, moved to a shared slot: the settle
	// mark was a module-local WeakSet, which a duplicated bundle gives one copy
	// per instance while every copy mutates the same connection Set. It is now a
	// `Symbol.for` constant plus a lazy accessor that reads or creates the set on
	// globalThis - one property read, one comparison, one assignment of a WeakSet
	// reference. The operands are unchanged and none of it is on a frame path.
	// Re-pinned for the request-rejection transmission detail. The drift in
	// THIS graph is error-registry.js structure only, reached through
	// utils.js: the shared REQUEST_CLOSED_DETAIL frozen constant and the two
	// request entries' sources arrays gaining an element - an array node is
	// structure even with its string masked. Neither the close sweep nor the
	// request sites are in this closure. Data literals off every frame path;
	// no byte is read, allocated or copied, and no copy primitive entered
	// the graph.
	//
	// Re-pinned for the composed emitter record-construction guard,
	// reached through utils/operational-diagnostic.js:
	// emitOperationalDiagnostic wraps createOperationalDiagnostic in the
	// same try/catch its direct sibling has, printing the record-shape line
	// through adapterConsoleLine (one added import) instead of letting a
	// construction throw - a broken injected clock included - escape the
	// telemetry layer; and error-registry.js record-shape entry names the
	// new emission site in its sources array (an array node is structure
	// even with its string masked). A catch on a cold failure path plus
	// data literals; nothing on any frame path, no byte is read, allocated
	// or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the config-intake null folds, reached through
	// utils/upgrade-admission.js and handler/pressure-metrics.js:
	// createUpgradeAdmission folds a null options section to undefined (one
	// comparison and one assignment at gate construction, where null
	// previously failed the safe-integer ceiling checks and crashed the
	// boot), and resolvePressureThresholds merges thresholds through an
	// explicit Object.keys walk that skips null and undefined, so a
	// JSON-round-tripped null keeps the numeric default instead of becoming
	// a threshold that coerces to 0 and fires on every sample. Both run at
	// configuration time - gate construction and sampler start - and touch
	// only scalar option values; nothing on any frame path, no byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the attribution slot install, reached through utils.js:
	// one `Symbol.for` slot declaration in utils/ws-symbols.js
	// (WS_ATTRIBUTION - the slot the open callback stamps once per
	// connection, off every frame path), and error-registry.js structure -
	// one id constant plus one frozen entry for the attribution refusal -
	// whose sentences stay masked while the object/array nodes count as
	// structure by design. The admission byte counters live in
	// utils/message-admission.js, which this graph does not reach. Data
	// declarations only; no byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	// Re-pinned for the publish-egress charge, whose drift reaches this graph
	// only through the shared utils modules: utils/pressure.js's per-topic
	// entries gain the additive deliveriesPerSec field, utils/attribution.js
	// exports the shared id-rule predicate the egress tenant resolver reuses,
	// the manifest gains one signal declaration with its scope label domain
	// (frozen data literals), and error-registry.js gains two id constants
	// plus two frozen entries (structure; sentences masked). Nothing in this
	// graph's own modules changed, nothing executes differently on any frame
	// path, no byte is read, allocated or copied, and no copy primitive
	// entered the graph.
	//
	// Re-pinned for the two egress error-registry entries naming every
	// module that emits them: each `sources` array gains the dev plugin and the
	// harness beside the production wiring, so an operator reading the reference
	// is not pointed away from the surfaces that emit the same line. Frozen
	// string arrays in the same entries this graph already carried - read by the
	// reference generator and by nothing on any frame path. No byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the eviction score and its counter. This graph's own drift
	// is the manifest's added counter declaration with its scope label domain,
	// error-registry.js's added sentence about what the dev surface reports, and
	// one null hook slot in state.js - frozen data and one property. The ledger
	// itself sits outside this graph; what it does now is rank a sampled window
	// by the fraction of its ceiling spent across the current window and the one
	// before (a `pu` fraction carried at rotation), drop the lowest, and call an
	// injected hook when the dropped window was still live, because the symptom
	// of an evicted window is FEWER refusals. Nothing on any frame path in this
	// graph executes differently, no byte is read, allocated or copied, and no
	// copy primitive entered.
	//
	// Re-pinned for the manifest label-domain addition. The drift in BOTH
	// graphs is observability-manifest.js, reached through utils.js ->
	// utils/metrics.js: one string added to an existing frozen enum
	// (upgrade_rejected_total.reason gains deferred_overflow, which the
	// pacing queue already emitted and the manifest alone did not declare).
	// Data only - a literal inside an existing Object.freeze, no statement
	// added and none executing differently on any frame path. No byte is
	// read, allocated or copied, and no copy primitive entered either graph.
	//
	// Re-pinned for the egress eviction entry. The drift in all three graphs is
	// error-registry.js alone, reached through utils.js: one id
	// constant added and one frozen entry object added, plus one string
	// appended to an existing frozen `sources` array. Structure, which is
	// sealed by design, while the entries' sentences stay masked - confirmed
	// by the prose-shape case below, which rewords a registry entry and does
	// not move this digest.
	//
	// The same change also edited utils/rate-limiter.js, and that module is
	// NOT in any of these graphs - checked rather than assumed: it is imported
	// only by handler.js and plugins/_shared/sensitive.js, and none of the
	// three roots reaches either. A first draft of this note claimed the octet
	// check drifted the ingress seal, which would have recorded a reason for a
	// digest it had nothing to do with.
	// No statement executes on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered either graph.
	// Re-pinned for the refusal Retry-After backoff. The drift is
	// utils/upgrade-admission.js reached through utils.js: a standalone
	// jitterRetryAfter with a two-value band floor plus its exported default
	// base, and the room's jitteredRetryAfter delegating to it. The header
	// writes themselves live in handler.js and testing.js, outside every
	// sealed graph. Integer arithmetic only - no statement touches a frame,
	// no byte is read, allocated or copied, and no copy primitive entered
	// the graph.
	// Re-pinned for the opaque-epoch domain change. The drift is in
	// utils/epoch.js, reached through this graph via utils.js: processEpoch now
	// latches `randomU32()` instead of `wallEpoch()` (one changed call and its
	// import), and its doc comment changed. No frame path, no bytes, no copy
	// primitive - the epoch is a subscribe/ack field, off every byte-owning
	// path. Carries the prior boot-warmup error-registry entry drift.
	// Re-pinned for the replenish backlog report. The drift in this graph is
	// runtime/wire.js (reached via parseBinaryFrame): requestNFrame gains an
	// optional parameter with a second string-concatenation arm serializing
	// the additive `queued` field (a client-to-server control-frame builder,
	// called on no server frame path), and leaseReportedSaturation, a new
	// pure helper of integer-only comparisons and one division normalizing
	// the reported backlog for the pressure fold. No byte is read, allocated
	// or copied, and no copy primitive entered the graph.
	// Re-pinned for the memory-wall basis: the drift in this graph is the
	// observability manifest's heap_used_ratio help string (reached through
	// utils.js -> utils/metrics.js), rewritten for the new measured quantity.
	// A data literal off every frame path; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	// Re-pinned for the relay-gap resync marker's registry entry. The drift in
	// this graph is error-registry.js alone, reached through utils.js: one
	// string appended to the relay-gap entry's frozen `sources` array, naming
	// the lifecycle module that now carries the signal walk beside the drain -
	// an array node is structure even with its string masked; the entry's
	// rewritten recovery and next-action sentences stay masked as prose. The
	// walk itself lives in handler/lifecycle.js, outside every sealed graph.
	// Data only, off every frame path; no byte is read, allocated or copied,
	// and no copy primitive entered the graph.
	// Re-pinned for the topic epoch override, whose drift in this graph is
	// utils/epoch.js reached through utils.js: a bounded module-level Map, the
	// `topicEpochValue` read (one Map lookup with the process-generation
	// fallback), the `overrideTopicEpoch` install with its recency eviction,
	// and the harness reset. Reads run on subscribe acks and resume compares,
	// installs on a confirmed relay-gap drain - none of it on a frame path.
	// No byte is read, allocated or copied, and no copy primitive entered the
	// graph.
	//
	// Re-pinned for the auditor's settled-registry count, same drift as the
	// platform seal and for the same reason: utils/ws-symbols.js, reached
	// through utils.js, gained one exported predicate that reads the existing
	// close-settled WeakSet behind an `instanceof` guard. It runs on the
	// consistency auditor's sampling tick, never on an ingress frame path, and
	// reads, allocates and copies no byte.
	// Re-pinned for the seq option table, whose drift in this graph is
	// utils/epoch.js reached through utils.js: stampSeqValue answers null with
	// no-seq and refuses non-boolean non-numeric spellings through the shared
	// cold throw site, and two new cold helpers (explicitSeqValue,
	// resolveEntrySeq) validate the explicit number/bigint spellings and the
	// batch entry table. Comparisons and cold throws only; the counter arm and
	// the valid-number arm are byte-identical, nothing on a frame path
	// executes differently, no byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned again for the same table's cluster gate: the drift is
	// handler/cluster-sequence-policy.js, whose gate now accepts null beside
	// false and a positive bigint beside a positive number (demanding the same
	// relay proof), and refuses a bigint on the batch options the way it
	// refuses a number. Comparisons on values already held and cold throws;
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for two additions reached through utils.js: the ref-less
	// recover refusal (three cold predicates and a pure frame-string builder
	// in utils/subscribe-policy.js, consulted on the subscribe control lanes,
	// never on a frame path) and the send lanes' explicit seq resolver (one
	// cold validation function in utils/epoch.js). Comparisons, cold throws
	// and one string build on refusal paths; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the app-driven topic epoch mint, reached through utils.js
	// -> utils/epoch.js: one cold exported mint (a read, a bounded re-roll of
	// the RNG, one map install through the existing override helper), called
	// only from the platform method an app invokes on an authority change -
	// never on a frame path. No byte is read, allocated or copied, and no
	// copy primitive entered the graph.
	//
	// Re-pinned for the safe-integer seq range, reached through utils.js ->
	// utils/epoch.js: one cold throw-only helper (`throwUncarryableSeq`) and
	// explicitSeqValue holding both spellings to `Number.isSafeInteger`. The
	// hot number arm swaps one predicate for another of the same shape
	// (`Number.isInteger` -> `Number.isSafeInteger`) and delegates its cold
	// refusal instead of throwing inline; nothing is allocated on the
	// accepting path. resolveEntrySeq additionally wraps that table so a
	// refusal names the entry position - a try/catch entered per entry and
	// left without catching unless something throws. No byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the content-disposition filename builder, reached through
	// utils.js -> utils/static-headers.js: the quoted-filename strip moves out
	// of its one call site into an exported function so a test can drive it
	// rather than a copy, and widens from quote/backslash to the control
	// characters as well. One `String.prototype.replace` where there was one
	// before, on the static INDEX path rather than any frame path. No byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the seq value check that now runs before egress admission.
	// The drift reaches this graph through utils.js -> utils/epoch.js (a
	// module-level null constant and assertStampableSeq, which returns for the
	// two counter spellings and otherwise delegates to stampSeqValue) and
	// handler/cluster-sequence-policy.js, whose batch gate calls it. Two
	// comparisons and a delegation frame, on the publish surfaces only - no
	// frame path in this graph executes differently, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for four metric help strings, reached through utils.js ->
	// utils/metrics.js -> observability-manifest.js: the sentences stopped
	// naming the runtime that produced the number. Literal characters in a
	// frozen data table, plus the matching registration literals in handler.js.
	// No statement executes differently on any path, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the per-connection slot declaration, reached through
	// utils.js -> utils/ws-symbols.js: a frozen list of the slot keys and two
	// helpers that write a slot with `Object.defineProperty` instead of an
	// assignment, so the write cannot be taken by an accessor on the prototype
	// chain. The module-eval global registries publish through the same helper.
	// The writes are per connection and per process, never per frame; no
	// statement executes differently on any frame path, no byte is read,
	// allocated or copied, and no copy primitive entered either graph.
	//
	// Re-pinned for the subscription-accounting sink reporting its own takeover:
	// the installer now says whether it displaced a different sink and the
	// handler reports that through the operational channel, plus the registry
	// entry that names it. A boolean return, one branch at module evaluation and
	// frozen literal data. No statement executes differently on any frame path,
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the ephemeral-port cluster refusal: a stable error id and its
	// registry entry, which every sealed graph reaches through the error registry.
	// Frozen literal data plus one boot-time comparison in the primary, before any
	// worker spawns. No statement executes differently on any frame path, no byte
	// is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the two lost-watch error ids: two id constants and their two
	// registry entries, which every sealed graph reaches through
	// utils.js -> utils/metrics.js -> error-registry.js. Frozen literal data and
	// nothing else - the code those ids report from (the certificate watcher's
	// error listener and the cluster primary's degraded-state ledger) is in
	// utils/tls-reload.js, handler/lifecycle.js and index.js, none of which any
	// sealed graph reaches. Measured rather than assumed: reverting only
	// error-registry.js to its previous content restores all three moved digests
	// and this whole file passes. No statement executes differently on any frame path, no
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the control-egress budget, whose drift in THIS graph is one
	// module and one kind of change: utils/ws-symbols.js, reached through
	// utils.js, declares a `WS_CONTROL_BUDGET` symbol and lists it in
	// CONNECTION_SLOTS. A symbol and an array entry. The budget itself and the
	// send it guards are in handler/control-egress.js, which this graph does not
	// reach - measured, by reverting only ws-symbols.js to HEAD, which leaves
	// this digest at its previous value while the platform one still moves. The
	// budget's own error id and registry entry ride the same change and reach
	// every graph the way every id does, through utils/metrics.js - frozen
	// literal data. No statement executes differently on any frame path, no byte
	// is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for utils/ws-symbols.js, reached through utils.js: the cohort
	// hooks, the subscription accounting sink and the settled-registry set are
	// published onto globalThis with defineProperty instead of a bare
	// assignment, each a once-per-process write inside an existing lazy-init
	// branch, and the registries are the same objects read the same way
	// afterwards. Measured: with every other module at its previous content
	// this digest reads f15675d6630ed67377f5caf2fad346c63b37286f460b25ae412683c49a5e4133
	// and reverting ws-symbols.js returns it to its previous value; the
	// dispatch-body digest and the wire-fanout digest do not move. No statement
	// executes differently on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered.
	//
	// Re-pinned for handler/ingress.js: dispatchIngressFrame takes the calling
	// surface's control sender and passes it through to the route as one more
	// argument (a reference handed on; see the named-function seal above).
	// Measured: reverting ingress.js alone returns this digest to the
	// ws-symbols value above and the dispatch-body digest to its previous
	// value, and with ws-symbols.js reverted as well both are back at their
	// previous values while the platform digest still moves - so nothing else
	// edited reaches this graph. No byte is read, allocated or copied, and no
	// copy primitive entered.
	//
	// Re-pinned for the subscription cap, reached through utils.js ->
	// utils/caps.js: one frozen number constant moved from 1_000_000 to
	// 65_536, and the digest covers literal content. The predicate that reads
	// it is unchanged; nothing executes differently on any frame path, no byte
	// is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the unsubscribe-hook registry entry, reached through
	// utils.js -> utils/metrics.js -> error-registry.js: one id constant and
	// one frozen entry object (prose fields only), and the digest covers
	// literal content. Measured: reverting error-registry.js alone returns this
	// digest to its previous value while the platform digest still moves, and
	// reverting platform.js alone leaves this digest at the value below - so
	// the hook helper and the platform.js call sites do not reach this graph.
	// Nothing executes differently on any frame path, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the envelope-shape predicate, which reaches all three of
	// these graphs through utils.js -> utils/subscribe-policy.js: one added
	// function declaration, three comparisons, and no call site inside any of
	// them (the demux sites that call it are in handler.js, testing.js and
	// vite.js, none of which these graphs import). Measured: with
	// subscribe-policy.js alone reverted, and the three surfaces still calling
	// it, every one of these digests holds at its previous value. Nothing
	// executes differently on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered.
	//
	// Re-pinned for the request-framing rule. The drift reaches this graph
	// through utils.js, which re-exports utils/upgrade-admission.js, which
	// imports utils/request-headers.js: two added exported functions
	// (framingRefusal, isFramingHeader), a string constant and a digit RegExp
	// beside them, a local on collectRequestHeaders and one statement added
	// inside its per-header walk, and a rewritten tail that answers a framing
	// header ahead of any other repeat. One string was also added to the
	// upgrade_rejected_total reason enum in observability-manifest.js, which this
	// graph reaches as declaration data. The collector's one caller in this graph
	// takes a header snapshot for the waiting room and discards what it answers:
	// the added tail runs there and nothing acts on it, and the added walk
	// statement runs only for a header sent twice. No byte path in these modules
	// moved, and no copy primitive entered the body.
	//
	// Re-pinned for the lifecycle hook entries. The whole drift in this graph is
	// error-registry.js: three added ids (OPEN_HOOK, DRAIN_HOOK, CLOSE_HOOK) and
	// three frozen registry entries beside them - string and null literals,
	// data only. utils/hook-boundary.js, which gained the boundary functions,
	// is not in these graphs: only handler.js, testing.js, vite.js and
	// message-admission.js import it. Measured: with error-registry.js alone reverted, every one of
	// these digests holds at its previous value. Nothing executes differently
	// on any frame path, no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the unserializable sendCoalesced entry. error-registry.js
	// gained one frozen entry and its id - data only.
	// Measured: with error-registry.js alone reverted, this digest holds at its
	// previous value.
	// No byte is read, allocated or copied on any frame path that was not before,
	// and no copy primitive entered.
	//
	// Re-pinned for the diagnostic length cut. diagnostic-format.js,
	// reached through the registry and diagnostic modules, adds one
	// .trimEnd() on the message string normalizeDiagnosticMessage has already
	// cut to 512 characters. Diagnostic text only: no frame byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the transport label table. transport-metrics.js, reached
	// through the observability manifest, exports one frozen object that
	// names the label arrays it already declared. Declaration data only: no
	// statement runs on any frame path, no byte is read, allocated or copied,
	// and no copy primitive entered.
	//
	// Re-pinned for the envelope data guard. utils/epoch.js gains envelopeData,
	// which is the JSON.stringify both builders already made plus a typeof
	// check on its result, and completeEnvelope, completeGameEnvelope and the
	// send lanes in handler/platform.js call it. Measured before/after on
	// completeEnvelope: within run noise on every shape. No byte is read,
	// allocated or copied that was not before, and no copy primitive entered.
	//
	// Re-pinned for the per-platform cohort slots. utils/ws-symbols.js replaces
	// the process-wide cohort hook with WS_COHORT_JOIN / WS_COHORT_LEAVE, read off
	// the connection's platform; handler/platform.js defines both slots, and
	// handler.js loses the import-time install and empties a closed connection's
	// cohort set once released. Membership routing only; no bytes are read, copied
	// or written differently.
	//
	// Re-pinned for the WebSocket handshake rule. utils/ws-handshake.js is new and
	// reads the handshake's header lines in one walk; handler/http-helpers.js gains
	// the 400/426 refusal writer and observability-manifest.js the
	// malformed_handshake reason. Header reads and a refusal status only; no
	// request or frame bytes are copied or written differently.
	//
	// Re-pinned for the send-gate ramp. wire.js scales the heap arm of
	// leaseGrantSize by (1 - ratio) / (1 - HEAP_KNEE) above the knee instead of
	// 1 - ratio, and its documentation says why the knee sits below the MEMORY
	// threshold. Window arithmetic only; no bytes are copied or written differently.
	//
	// Re-pinned for the private upgrade carry. utils/request-id.js adds the
	// CARRY_REQUEST_ID / CARRY_TRACE_CONTEXT Symbols, utils/connection-permit.js
	// carries the permit on a Symbol of its own and drops its fallback keys,
	// upgrade-admission.js loses the string permit key, and handler.js promotes the
	// carried values from the Symbols. Key names only; no bytes are copied or
	// written differently.
	//
	// Re-pinned for the Host check. utils/origin.js gains originFromHeaders and
	// OriginHeaderError, which build the request origin from header values and
	// refuse a host, port or scheme that cannot be part of one, and
	// refusedHeaderSetting, which names the setting behind a refused header; it
	// imports invalidHost, a regex test of the host value, from
	// utils/request-target.js. isOriginAllowed merges PORT_HEADER through the same
	// withPort helper and refuses a Host that is not an authority. In the platform
	// graph handler/config.js's get_origin also calls originFromHeaders and warns
	// once about a refused proxy header. Header strings are read and compared
	// only; no bytes are copied or written differently.
	// Coalesced drains bound reentrant queue work and retain newer values.
	// The synchronous guard and timer continuation add no binary byte copies.
	// Subscription authority reads the pending grant/epoch before admitting
	// held memberships and history. These guards add no byte copies.
	// Subscription rollback changes membership, grants and cohort bookkeeping
	// through ws-symbols. It adds no frame byte access or copy primitive.
	// Deferred coalesced failures now use the canonical operational sink.
	// The registry emission shape and cold reporter changed; identifier metadata
	// hashes strings only after failure. No queued payload/frame backing bytes,
	// normal ingress or send ownership, or copy boundary changed.
	// Shared modules moved this graph, ingress.js itself is unchanged:
	// utils/epoch.js splits completeSerializedEnvelope out of completeEnvelope
	// (the same string concatenation), utils/metrics.js gains remove and
	// setOptional mirror methods, ws-symbols gains copyUpgradeUserData (an
	// own-key copy of the upgrade object) and keeps registry state in a WeakMap
	// that also marks unaccounted registries, wire.js exports retireWireId (one
	// Map delete), plus a connection-setup registry entry, an optional flag on
	// one manifest signal, two legacy diagnostic prefixes, a clearImmediate
	// timer seam and a waiting-room Date header key. No frame byte is read,
	// allocated or copied.
	// The next.97 graph changes are confined to these shared modules:
	// - error-registry.js: the delivery-denied, delivery-failed and invalid TLS
	//   cipher-policy entries, each with an id constant and frozen entry object.
	//   Their structure stays sealed while their prose strings are masked.
	// - utils/backpressure.js: foldConnectionBackpressure's optional held-bytes
	//   reader, one addition per sampled connection on the 1 Hz sampler.
	// The HTTP body bridge and TLS listeners are outside this reachable graph.
	// No ingress-frame statement changed and no copy primitive entered.
	//
	// Re-pinned for the ws adapter legacy prefixes. diagnostic.js gains two
	// exact legacy prefixes and a table of prefix families that legacyRecord
	// walks instead of an if-chain, plus legacyDiagnosticPrefixes, which copies
	// both tables into plain data for the published JSON. Diagnostic parsing
	// only: no frame byte is read, allocated or copied, and no copy primitive
	// entered.
	//
	// Re-pinned for edits that reached shared modules of this graph after the
	// pin above was recorded. Digest moves per module:
	// - diagnostic.js: the legacy-prefix tables recorded in the paragraph above
	//   (that re-pin carried no digest).
	// - observability-manifest.js: one signal help string reworded.
	// - utils/upgrade-admission.js: the waiting-room status-line literal reworded.
	// - utils/origin.js: a forwarded port is tested against its pattern, and the
	//   default port is stripped with endsWith/slice instead of a RegExp.
	// - utils/topic.js: esc() refuses a non-string name with one typeof check.
	// Header and path strings only; no frame byte is read, allocated or copied.
	//
	// Re-pinned for serialize-before-stamp: utils/epoch.js splits
	// completeGameEnvelope into a serialize step and
	// completeSerializedGameEnvelope, which finishes an already-built body. String
	// concatenation only.
	//
	// Re-pinned for error-registry.js: the ADAPTER-ERR-RELAY-CODEC-FAILED entry and
	// the reworded coalesced-unserializable texts. String literals only.
	//
	// Re-pinned for sendCoalesced: utils/backpressure.js adds supersededCoalesced
	// (a WeakMap depth count for a value replaced during its own serialization),
	// CoalescedQueue (a Map subclass with one boolean field), drainCoalescedEntry
	// (the one-entry drain) and a budget parameter on drainCoalesced; caps.js adds
	// one constant. Map operations and counters; no frame byte is read, allocated
	// or copied.
	//
	// Re-pinned for the relay refusal lane: observability-manifest.js adds the
	// coalesced value to the relay_frame_refused_total lane enum. String
	// literals only.
	//
	// Re-pinned for the coalesced-unserializable registry entry: its sources list
	// names src/vite.js, which now emits it, and its message is reworded. String
	// literals only; no frame byte is read, allocated or copied.
	//
	// Re-pinned on a seal that was already stale at b3b8584 (every digest
	// here is computed under this file's current rules): that tree digests
	// to f8d920f0..., not the 872a167e... above it. Measured against the
	// 77737b7 tree, the earlier drift in this graph is utils/epoch.js and
	// utils/pressure.js. Two changes since then move it, each measured alone
	// on the b3b8584 tree: the epoch fallback (to f1d543d8...) and the name
	// rule (to 2b646b19...); together they give the value below.
	// The epoch fallback, through utils.js -> utils/epoch.js: a dropped epoch
	// override advances a counter in a lazily allocated 65536-entry
	// Uint32Array, and topicEpochValue answers a topic whose bucket advanced
	// with a 32-bit mix of the process generation, the bucket and its counter
	// (an FNV-1a pass over the topic name, only once an override was ever
	// dropped). Subscribe acks, resume compares and override installs; never
	// a frame path.
	// The name rule, through utils.js -> utils/topic.js: esc refuses an
	// unpaired surrogate in a topic or event name with one range comparison
	// per character in its existing scan and a cold throw. No frame byte is
	// read, allocated or copied.
	// Re-pinned for readFdLimits skipping diagnostic reports on Windows.
	// This cold-start platform check reads no frame bytes and allocates or
	// copies no payload buffers.
	//
	// Re-pinned for two shared diagnostic modules. Digest moves per module:
	// - diagnostic.js: diagnosticError reads name, code and message once each
	//   into a local and bounds the text with String.prototype.slice through
	//   Reflect.apply, both captured at module evaluation.
	// - error-registry.js: the ADAPTER-ERR-RECOVER-HOOK entry is a direct
	//   emission with a component, a problem prefix, a message prefix built by
	//   direct() and one more sources element. Its structure is sealed and its
	//   prose masked.
	// Error reporting only; no frame byte is read, allocated or copied, and no
	// copy primitive entered.
	// Re-pinned for the direct ADAPTER-ERR-MESSAGE-WORK entry in
	// error-registry.js and the WS_RESUME_OFFSETS connection slot in
	// utils/ws-symbols.js: one frozen registry record, one symbol declaration
	// and one more CONNECTION_SLOTS element. Error reporting and per-connection
	// bookkeeping only; no frame byte is read, allocated or copied, and no copy
	// primitive entered.
	// The ingress graph imports the envelope module. Its jitter change compares a
	// numeric option and appends the capped number to the existing JSON string.
	// It does not read or copy any inbound frame bytes.
	// The ingress closure also reaches the logical subscription-removal observer.
	// The subscription module settles plugin authorization and retains the withdrawal state of the original attempt.
	// The ingress codec checks compact value budgets in its shared wire helpers.
	// The ingress graph reaches compact-value checks and the filtered upgrade-data copier.
	// The optional ingress bind decision receives a bounded target copy before the binding is retained.
	// Ingress reaches the capacity helper that returns a bounded refusal reason to the registered instrument.
	// The built-in game route now shares the typed refusal and application exception boundary.
	// The game boundary reaches the publication helpers for captured JSON and queued batches.
	// The application ingress error path reaches the registry diagnostic reporter.
	// The ingress topic grant uses the same validated logical membership.
	// Re-pinned for utils/ws-symbols.js: close accounting releases before guarded
	// removal-listener callbacks, and observeSubscriptionRemovals /
	// isSubscriptionSettled expose the per-socket observer without touching frame
	// bytes or adding any copy primitive.
	// Re-pinned for utils/subscribe-policy.js: exceedsSubscriptionCap gains an
	// optional adding count with finite non-negative validation for mid-batch
	// cap checks. Scalar arithmetic only; no frame byte is read or copied.
	// Re-pinned for utils/subscription-topics.js and utils/ws-symbols.js:
	// isValidSubscriptionTopic exempts registered plugin prefixes from the
	// 256-unit whole-string cap (applying it to the non-nested base topic),
	// guardSocketSubscribe wraps own-method sockets once via WeakSet, and
	// trackedSubscribe rejects settled registries. String validation and
	// method capture only; no frame byte is read or copied.
	// Re-pinned for error-registry.js: adds ADAPTER-ERR-PRESSURE-SAMPLE
	// (handler/pressure-metrics.js is outside this graph). Registry entry
	// structure only; no frame byte is read, allocated, or copied.
	// Re-pinned for handler/ingress.js and utils/parse.js: bindIngress stores
	// the JSON-reparsed target approved by bind() and ignores native callable
	// .bind, and parse_as_bytes rejects empty/bare-suffix inputs. Control-path
	// JSON copy and cold-start string parsing only; no frame byte is read or
	// copied.
	// Re-pinned for utils/ws-symbols.js: RESERVED_UPGRADE_DATA_KEYS frozen array
	// with private lookup Set skips __proto__ and native WebSocket method names
	// in copyUpgradeUserData. Key lookup only; no frame byte is read, allocated,
	// or copied.
	// Re-pinned for diagnostic.js, error-registry.js, and
	// utils/hook-failure-diagnostic.js (reached via utils.js): extends
	// consoleSafeHookDiagnostic and bounded hook-failure reporters to
	// subscribe/resume failure events and updates registry source entries.
	// Diagnostic formatting only; no frame byte is read, allocated, or copied.
	// Re-pinned for shared diagnostics reached via utils.js: error-registry.js
	// adds ADAPTER-ERR-SHARED-TOPICS-FULL and ADAPTER-ERR-GROUP-ASYNC-ON-JOIN
	// and updates sources lists, diagnostic.js sets dataClass on the stripped
	// console copy, utils/metrics.js projects console errors via
	// diagnosticError, and utils/hook-failure-diagnostic.js marks application
	// error records. Cold diagnostics only; no frame byte is read or copied.
	// Re-pinned for error-registry.js and utils/subscribe-policy.js (reached via
	// utils.js): records the control-callback failure error entry and requires
	// confirmed base membership for observer subscriptions. Metadata and
	// subscription policy strings only; no frame byte is read or copied.
	// Re-pinned for utils/ws-symbols.js (reached via utils.js): adds
	// waitForPendingSubscribe and internal flushPendingSubscribeWaiters to
	// expose a shared settlement Promise per in-flight subscribe entry, flushed
	// on grant, final unwind, or socket close. Subscription-control bookkeeping
	// only; no frame byte is read, allocated, or copied.
	// Re-pinned for single-connection pressure isolation: utils/caps.js adds LEASE_SUB_CONTRIBUTION_CAP,
	// utils/ws-symbols.js passes an O(1) scalar excessDelta to the subscription
	// accounting hook, and wire.js adds the pure scalar leaseWorkerSaturation
	// helper and finite-positive granted guard on leaseReportedSaturation. Scalar
	// arithmetic and bookkeeping only; no frame byte is read, allocated, or copied.
	// Re-pinned for smooth eviction observability (reached via utils.js ->
	// utils/metrics.js -> observability-manifest.js): adds the optional
	// smooth_commands_evicted_total counter and queue label domain (frozen
	// literals) plus mirroredRegistries WeakMap and resolveMirroredRegistry in
	// utils/metrics.js so smooth authorities share cluster mirroring. Off every
	// frame path; no frame byte is read, allocated, or copied.
	// Re-pinned for utils/metrics.js (reached via utils.js): adds
	// validateMetricsRegistry (shape check for counter/gauge methods) and
	// createPreAttachCounter (bounded 64-series Map accumulator for boot-window
	// upgrade counts replayed on platform.setMetrics). Scalar metadata and
	// boot-time registration helpers only; no frame byte is read, allocated, or
	// copied, and no copy primitive entered.
	// Re-pinned for atomic metrics rollback (utils/metrics.js adds
	// beginMetricRegistration and normalizes unlabelled pre-attach flush to {})
	// and pending-close guards (utils/delivery-authorization.js,
	// utils/close-frame.js). Cold registration and closing-socket control checks
	// only; no frame byte is read, allocated, or copied, and no copy primitive entered.
	// Re-pinned for shared utils reached via utils.js (ingress.js itself is
	// unchanged): utils/ws-symbols.js adds the process-wide prefix subscribe
	// gate registry and rewritten-topic validation, utils/subscribe-policy.js
	// checks it in deniesUngrantedObserve, and utils/epoch.js adds
	// readCommitHook, resolveReceivedSeq, batch onCommit error-collection
	// helpers, and the optional relayed flag on batch commit reporting.
	// Control-path metadata and scalar flags only; no frame byte is read,
	// allocated, or copied.
	// Shared diagnostics now bound provider exceptions and select stable console IDs.
	// The updated paths handle error text and leave the frame-copy boundary intact.
	// Re-pinned for close-frame.js preserving explicit server close intent at
	// the drain deadline. Only the synchronous close hook encodes the bounded
	// reason (<=123 bytes). The frame I/O paths are unchanged.
	// Observer authorization adds a hook marker, with no ingress byte access.
	// The shared metrics helpers register and detach scoped writers using Maps
	// and registry references. This bookkeeping carries names and numbers only.
	// Re-pinned for relay refusal diagnostic and metric HELP wording in
	// error-registry.js, runtime/index.js, handler.js and observability-manifest.js.
	// String literals only; no frame byte is read, allocated, or copied.
	// Re-pinned for attemptTrackedSubscribe and shared pending-close WeakMap
	// lookup in ws-symbols.js and close-frame.js. Subscription metadata and
	// reason strings only; no frame byte is read, allocated, or copied.
	// Re-pinned for seq.epoch:1: dispatchIngressFrame rejects 0x04 frames
	// via parsed.epoch !== undefined without touching inbound frame bytes
	// outside parseBinaryFrame.
	// Re-pinned for close-frame.js trusted setup-failure dispatch, own-end
	// guard registration, fail-fast proto.end check, and shared globalThis
	// zero-pending count guards (plus state.js failedOpenPendingCloses Set):
	// scalar/Set bookkeeping and conditional WeakMap reads only; frame byte
	// and copy paths are unchanged.
	// Re-pinned for pure 8-byte isControlFramePrefix helper in wire.js
	// (read-only scalar byte comparisons; no frame byte is allocated or copied).
	// Re-pinned for canonical 8-byte ByteReader/ByteWriter varint bounds in
	// wire.js, MAX_PENDING_RESUMES_PER_CONNECTION / WS_PENDING_RESUMES /
	// exceedsPendingResumeCap in shared utils, and WeakMap label caching in
	// utils/metrics.js; scalar/Map bookkeeping only, no frame byte is copied.
	// Re-pinned for ingress-bind id < 1 validation in ingress.js (scalar integer
	// check only; no inbound frame byte is copied).
	// Re-pinned for optional cap parameter on wireIdAnnounce in wire.js
	// (control-frame JSON string serialization only; no binary frame byte copied).
	// Re-pinned for parity-partitioned wire ids, WIRE_FLAG_NO_SEQ in wire.js,
	// and bumpInUserData in pressure-metrics.js; zero extra payload copies.
	// Re-pinned for ByteReader.utf8/bytes helpers in wire.js (wire-value v2);
	// parseBinaryFrame and ingress zero-copy subarray views are unchanged.
	// Re-pinned for IPv4-mapped IPv6 canonicalization in utils/address.js and
	// Origin/CSRF hardening in utils/origin.js (reached transitively via utils.js);
	// off every frame path, zero extra payload copies.
	// Re-pinned for 0x05 binary clock-sync helpers in wire.js and binary=false
	// parameter on delivery-authorization.control; zero extra payload copies.
	// Re-pinned for hook-boundary copyTransientArrayBuffer, origin.js wildcard
	// absent-Origin auth check, and state.js sharedTopicPrefixes; off every
	// internal frame path, zero extra copies on ingress.
	// Re-pinned for ws-symbols.js closed/settled-socket guards in closeEnrolment
	// and authorizeDerivedSubscribe (reached transitively); off every frame path.
	// Re-pinned for raw allowlist validation in utils/origin.js (a RegExp
	// checked against configured origin entries at startup) and one Symbol.for
	// slot in ws-symbols.js, both reached through utils.js, and the hello-ok,
	// wire-id-batch and wire-id-retire control-frame string builders in wire.js,
	// reached through parseBinaryFrame. ingress.js itself is unchanged and no
	// inbound frame byte is read, allocated or copied.
	// utils/address.js (canonicalizeAddress, string parsing only) moves it too, through utils.js.
	// The once-per-call serialization decision in platform.js and wire-fanout.js and the unserializable-fallback report in error-registry.js and utils/relay-codec-report.js move it where they are in this graph; JSON string work only, no frame byte is copied.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	ingress: '309a098d63b748da6b7d958b04e08a1bc637578063722b9c119c446c990d060f',
	// Re-pinned for the publishWireBatch stamping-loop change: the
	// drift is three scalar locals (a running highest seq and message/byte
	// accumulators) plus the move of `maxSeenSeq.set`, `stats.m/b` and
	// `counters.publishCountWindow` to AFTER the loop, so a batch that aborts
	// mid-serialisation advances none of them. No copy primitive entered the
	// body: the single added `.set(` is `maxSeenSeq.set(topic, highestSeq)`, a
	// Map of numbers, not `Uint8Array.prototype.set`, and no byte is read,
	// allocated or copied by any of it.
	//
	// Re-pinned again for the pressure freshness field: the drift is one added
	// property read, `sampledAt: p.sampledAt` in the introspect() literal. That
	// path is off the fan-out entirely (one plain object per admin call), and a
	// number-or-null property read owns no bytes and copies none.
	//
	// Re-pinned again for the batch one-read rule: publishWireBatch and
	// sendWireBatch now read each caller entry's fields once into plain arrays
	// (`datas`, and `excludes` only once an entry carries one) instead of
	// re-reading the caller's objects after application toJSON has run. The
	// arrays hold REFERENCES to payloads and sockets - no byte is read, copied
	// or allocated by any of it.
	//
	// Re-pinned again to make the allocation claim above TRUE of both functions.
	// It was written for publishWireBatch, whose `needsData` gate really does
	// skip `datas` unless a binary subscriber or the relay will read it - but it
	// was recorded as covering sendWireBatch too, and that one allocated `datas`
	// unconditionally, ABOVE its capability test. So a caps-less, poisoned or
	// stateless-codec subscriber paid an N-array on the JSON-only send where it
	// had paid none before, and the binary send paid two (a verbatim copy of an
	// already-private array) where it had paid one. sendWireBatch now decides at
	// the same place publishWireBatch does: the JSON-only send takes the pinned
	// array when one exists and reads the caller's entry when it does not, so it
	// allocates nothing again, and the binary send hands its one array to the
	// codec instead of copying it. Both are back to the pre-rule allocation
	// count. The drift here is a parameter on the inner JSON walk and one moved
	// array construction - control flow and references only, no byte read,
	// copied or allocated by any of it, and no copy primitive entered.
	//
	// Re-pinned again for one added condition on the per-socket capability test:
	// `|| !needsData`. The counter that decides `needsData` and the per-socket
	// caps set can disagree for one window while a connection releases its count
	// before leaving the live set, and there are then no payloads to encode from;
	// the socket takes the JSON branch instead of encoding an empty batch. Pure
	// control flow - one boolean read - and it moves work AWAY from the binary
	// path, never toward it. No byte read, copied or allocated, no copy primitive.
	//
	// Re-pinned again for the relay ring's spill ceiling, which reaches this
	// graph through handler/relay.js. The drift is entirely control flow: the
	// byte ceiling now compares against the BACKLOG alone rather than the backlog
	// plus the frame being handed over, the empty-ring branch loses its ceiling
	// test outright (a large frame is not a peer fault and the byte stream is
	// built to carry it in pieces), and `pendingSince` is re-stamped when a push
	// makes progress so the age ceiling means "stopped draining" rather than
	// "backlog non-empty since". Comparisons and one timestamp assignment - no
	// byte is read, copied or allocated by any of it, and no copy primitive
	// entered. It also REMOVES a refusal that ran after `_push` had committed, so
	// no path can leave a partial frame in the shared stream.
	//
	// Re-pinned again for the sender-side relay frame ceiling, which reaches this
	// graph through handler/relay.js. The drift there is a module-level number
	// and callback, one setter, and a length comparison per relayed message that
	// allocates nothing unless something is actually over the ceiling; in
	// relay-ring.js it is one comparison against the frame's own length PREFIX
	// before the reader decides to hold it. Lengths and references only - no byte
	// is read, copied or allocated by any of it, and no copy primitive entered.
	// The single added `.push(` is `admitted.push(m)`, an array of the same
	// message references the batch already held.
	//
	// The added `.push(` calls are the existing per-socket exclusion filter now
	// pushing payload references rather than entry objects, and `.set(` is
	// unchanged.
	//
	// Re-pinned again when the batch sequence check moved AHEAD of the entries
	// inspection (the refusal is a property of the surface, not of the array):
	// the drift is the options copy and the assert call relocating above the
	// `Array.isArray` guard, and the assert losing its count argument. Pure
	// control flow before any byte exists - nothing is read, allocated or copied
	// by it.
	// Re-pinned with the ingress seal above (the manifest data literals reached
	// through utils.js), plus one one-word fix in handler/relay.js: the batched
	// lane's ceiling read `events[i].envelope.length`, a field this lane does
	// not carry - platform.publishBatched relays `{ topic, env, seq }` - so
	// every clustered publishBatched threw under a finite ceiling. It now reads
	// `events[i].env.length`. A member-name change in an existing length read;
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the pending-subscribe budget: platform.js itself gains one
	// predicate call and two imports ahead of beginPendingSubscribe, and the
	// graph reaches the same utils/ws-symbols.js counter statements and
	// utils/subscribe-policy.js predicate the ingress seal names. Number reads,
	// number arithmetic on userData, and comparisons only - no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned again with the budget's review repairs named on the ingress
	// seal above - the derived lane's pre-enrolment check and the predicate's
	// count guard, both reached through the same utils graph. Same review, same
	// verdict: no byte read, allocated or copied, no copy primitive entered.
	//
	// Re-pinned for publishWireBatch's snapshot pass: the stamping loop was
	// split so every entry's `data` and `excludeWs` are read BEFORE the first
	// completeEnvelope runs the payload's toJSON. The drift is one added loop
	// of property reads and stores, the same reads moved out of the loop
	// below, and `datas` losing its `needsData` guard - it now always exists,
	// because N payload REFERENCES have to be held before the first
	// serialise. References, not bytes: nothing is read out of a payload,
	// nothing is copied, and no copy primitive entered. Allocation is one
	// array of length N on the JSON path that previously allocated none,
	// measured against the interleaved shape at 1, 8 and 64 entries and
	// within run noise (bench/micro-wire-batch-alias-ab.mjs, variant F).
	//
	// Re-pinned for the per-entry batch seq. The drift in publishWireBatch's
	// two branches: the snapshot passes also read each entry's `seq`
	// (validating any they find through the shared refusal, and asserting the
	// clustered relay rule once on the first one), an `entrySeqs` array of
	// length N allocated only when an entry actually carries a seq, the
	// stamping loop drawing from that snapshot behind one hoisted boolean,
	// the stateless reroute's per-entry options carrying the seq through to
	// publishWire, and the max-seen record folding per entry (monotone-max
	// for explicit seqs, bare set for counter seqs) when - and only when -
	// explicit seqs are present; the no-seq batch keeps its single bare set.
	// The graph also gains cluster-sequence-policy.js's
	// assertBatchEntrySequenceAuthority (comparisons and a throw) and
	// utils/epoch.js's throwInvalidSeq (cold throw-only helper, named on the
	// ingress seal). Numbers, references and comparisons only - no byte is
	// read, allocated or copied, and no copy primitive entered. The no-seq
	// batch's cost is one property read and one typeof-test per entry in
	// the pre-pass, one boolean test per entry when stamping, and one boolean
	// test per batch at the max-seen fold, measured at 1, 8 and 64 entries
	// over four invocations and within run noise
	// (bench/micro-wire-batch-alias-ab.mjs, variant G vs F).
	//
	// Re-pinned for four corrections to the same change: the entry
	// predicate keys on typeof number (non-numbers fall through to the shared
	// options, the family spelling) instead of refusing anything defined; the
	// options copy reads its four fields instead of spreading own properties,
	// so an inherited or accessor-carried numeric seq meets the refusal
	// instead of vanishing from the copy; the topic-stats lookup moved to
	// AFTER the serialise loop, so a refused or toJSON-aborted batch no
	// longer creates a stats entry for a topic no frame reached (publish()'s
	// own ordering); and cluster-sequence-policy.js's batch-level refusal
	// throws TypeError, the class every seq-VALUE refusal shares. Field
	// reads, comparisons and a relocated Map lookup - no byte is read,
	// allocated or copied, and no copy primitive entered.
	// Re-pinned for the operator error reference, which this graph reaches
	// through utils/operational-diagnostic.js -> error-registry.js: twenty-seven
	// added frozen entry literals and one module-scope string helper that builds
	// each entry's documented log prefix. The helper runs once at module
	// evaluation to assemble documentation strings; nothing is added to a frame
	// path, no byte is read, allocated or copied, and no copy primitive entered
	// the graph. The existing id lookup is unchanged and no second index was
	// kept - an event-keyed Map was added and then removed as unused.
	//
	// Re-pinned again after correcting operator guidance inside those same
	// frozen literals: cause, consequence, recovery and next-action strings were
	// rewritten wherever they described the wrong code path. The
	// digest covers literal CONTENT, so documentation wording moves it even
	// though no statement, call or allocation changed. Nothing here executes on
	// a frame path.
	//
	// Re-pinned for the publish-lane one-read capture. The drift in this
	// graph's own module: publish() and publishWire() read each option field
	// once into locals ahead of the values-form authority check and stamp
	// through stampSeqValue; batch() snapshots each message's four option
	// fields into one plain object per message, judges the snapshot, and hands
	// publish() the SAME snapshot; publishBatched() captures per-message
	// seq/relay/jitterMs into three arrays in its atomic pre-pass and its
	// stamp, monotone-max branch, relay filter, and slow-path publish all
	// consume the captured values. Locals, plain snapshot objects and arrays
	// of scalars/references - no byte is read, allocated or copied, and no
	// copy primitive entered. Measured against a faithful inline replay of
	// the pre-change shape: the absent-option hot shape sits within run
	// noise and the authoritative-seq shape pays about one nanosecond more
	// on the isolated resolution (bench/micro-publish-capture-ab.mjs).
	//
	// Re-pinned for the relay-gap staged drain, reached through
	// handler/state.js: the per-stream tracker gains a `saturated` boolean and
	// a `forgottenFloor` number (one added field pair at stream creation, a
	// hidden-class change there and nowhere hot), retainAboveRange returns
	// the lowest delivered ordinal it forgot instead of swallowing the fact,
	// and the confirmed-hole drain either reports the aged blocking hole from
	// the complete arrival record - allocating, on that cold drain path only,
	// one array of at most 64 exact ordinals for the sort plus the per-gap
	// report objects the consumer already expects - or falls back to the
	// first-hole report clamped below the forgotten floor. The per-frame
	// record path's delta is a numeric truthiness test of the return value at
	// two sites with a compare-and-store only when something was forgotten.
	// No frame byte is read, allocated or copied, and no copy primitive
	// entered the graph.
	//
	// Re-pinned for the prose-shape rule: error-registry.js - the one graph
	// module whose string content is operator documentation, independently
	// gated by the error-reference generator - is now digested as syntactic
	// SHAPE with string content masked, so rewording a cause or next-action
	// sentence no longer moves this seal while any new statement, call,
	// property, or key there still does. This digest movement IS the masking
	// taking effect; no source module changed. Three probes hold the rule
	// falsifiable in both directions below.
	//
	// Re-pinned for the quiet-state divergence entry: error-registry.js gained
	// one frozen entry object (id, event, prose fields) and its id constant -
	// STRUCTURE, which the prose-shape rule deliberately keeps sealed; the
	// entry's sentences are masked like the rest. Data literals only, nothing
	// on any frame path, no byte read, allocated or copied, no copy primitive.
	//
	// Re-pinned for the console-emitted failure index: error-registry.js gained
	// fifteen console-emission entries with their id constants plus the
	// adapterConsoleLine helper (string concatenation of registry fields, no
	// buffer); platform.js's sendTo async-filter warning, lifecycle.js's
	// degraded-expiry alert, and tls-reload.js's certExpiryAlert composer now
	// print through that helper, moving each literal line head into the
	// registry - all cold, once-per-condition warning paths, their guards
	// untouched. No frame path changed, no byte read, allocated or copied, no
	// copy primitive entered.
	//
	// Re-pinned for the bounded seq registries. Everything that moved in this
	// graph, named rather than summarised, because the seal is the only thing
	// watching some of it:
	// - platform.js passes the shared bound at the counter-stamp and
	//   seen-record sites (one added argument each; the known-topic shapes are
	//   unchanged and measured within run noise against inline replays);
	// - state.js's recordSeen splits its first-sighting case out of the
	//   monotone-max compare so a new topic can be counted, same compare, one
	//   added branch;
	// - pressure-metrics.js's cardinality warning takes the threshold and the
	//   observed size as defaulted parameters, so the lane that overflowed
	//   reports its own number;
	// - the graph gains utils/seq-bound.js and handler/seq-bound.js: map
	//   bookkeeping over topic strings and numbers, entered only on the cold
	//   new-topic arm. Its eviction sweep re-inserts the entries it passes
	//   over, which rewrites Map ORDER in the two registries and nothing
	//   else - no value is recomputed, and the state hash folds entries
	//   commutatively, so no observable moves.
	// topicEpoch is deliberately UNCHANGED - the floor carry is what keeps a
	// resuming client correct, so no epoch moves. No frame byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the observed registry's missing membership report, the half
	// of the bound above that the seal did NOT catch: five publish lanes wrote
	// maxSeenSeq with a bare set, so the ceiling bounded the counter registry
	// alone and an application mixing an external seq authority with ordinary
	// counters retained close to two ceilings. state.js gains recordStampedSeen
	// (the same bare write, plus a size-delta check that reports a newly
	// admitted topic to the bound) and platform.js's five counter-arm writes
	// call it. The map write is unchanged and now sits inside the recorder's
	// frame; what the publish additionally pays is that frame, a non-number
	// guard, a bound-present guard, and two reads of the map's own size with a
	// compare - and no second hash lookup. The frame is the part worth naming:
	// utils/epoch.js records that `nextTopicSeq` was inlined into stampSeqValue
	// because a wrapper call measured a few percent on this same lane, so the
	// shape is one this file has been bitten by. Measured against it directly,
	// on the fastest round of each arm in the shipped two-armed shape:
	// 0.13 ns/op (bench/micro-seq-seen-record-ab.mjs). No frame byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the console failure index. Two changes reach this graph:
	// state.js's new recorder gained the non-number guard its sibling already
	// had, and error-registry.js gained fifteen console entries plus their id
	// constants - data literals on no frame path. Later re-pins in this same
	// change carry only corrected entry prose and one renamed id constant. The registry's prose is
	// masked by the prose-shape allowlist; its STRUCTURE is not, which is what
	// moves the digest. No frame byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned for the diagnostic pipeline's own collapse lines, which reach
	// this graph the same way the console failure index did. error-registry.js
	// gained two id constants and two frozen entry objects so the pipeline's
	// last-resort lines carry a searchable ID and a documented route instead of
	// printing as bare strings; diagnostic.js builds those two lines through
	// `adapterConsoleLine` now. Data literals plus two rewritten calls on the
	// catch-of-a-catch path, which is reached only once rendering has already
	// failed twice or a sink and its fallback have both failed. Registry prose is
	// masked; its structure is not, and that is what moves this digest. No frame
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the latched monotone guard on the observed maximum.
	// state.js gains a module-level boolean, two accessors over it, and a branch
	// in recordStampedSeen that takes a monotone-max compare once a foreign seq
	// has been recorded on this worker - a `get`, a comparison, and a `set` that
	// is SKIPPED when the value does not increase. recordSeen sets the boolean.
	// All of it is per-topic number bookkeeping in a Map of numbers: no frame
	// byte is read, allocated or copied, and no copy primitive entered the graph.
	// The counter-only path still takes the same bare write it did, which
	// bench/micro-seq-monotone-stamp-ab.mjs prices at parity (about a percent,
	// with the arms crossing over between process runs).
	// Re-pinned with the ingress seal above for the diagnostic-collapse repair,
	// same drift and same reason: error-registry.js structure (one id constant
	// removed, two added, one frozen entry object added and one replaced), plus
	// diagnostic.js's render/write split and its notice split, both of which are
	// in this graph too. Nothing on a frame path changed, no byte is read,
	// allocated or copied, and no copy primitive entered.
	// Re-pinned with the ingress seal above for the sink trust boundary, same
	// single statement and same reason: `Object.freeze(record)` on an object the
	// runtime just built, off any frame path. No copy primitive entered.
	// Re-pinned with the ingress seal above for the close-settled subscription
	// registry, same drift and same reason: utils/ws-symbols.js gains a
	// module-level `new WeakSet()`, three membership comparisons guarding the
	// existing accounting deltas, one `instanceof Set` shape guard, and one `add`
	// that stores a REFERENCE to the subscription registry rather than copying it.
	// These run on subscribe, unsubscribe and close, never on a frame path. No
	// byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned again with the ingress seal above for the same registry moved to
	// a shared slot: a `Symbol.for` constant and a lazy accessor over globalThis
	// replace the module-local WeakSet, so a duplicated bundle shares one set
	// instead of one per copy. A property read, a comparison and a reference
	// assignment; no byte is read, allocated or copied.
	// Re-pinned for the streaming teardown's failure honesty, reached through
	// handler/ssr.js and handler/state-pool.js: the teardown now ends the
	// response only when the source reported done and abruptly closes on every
	// other exit; the close is marked server-initiated on the shared request
	// state so the failure event survives the abort callback close() itself
	// fires; and the error-response writes (500 and 413) are guarded off once
	// any byte reached the wire. Flag assignments, comparisons, and a close()
	// on an already-failing exchange - the chunk write path is untouched, no
	// byte is read, allocated or copied, and no copy primitive entered the
	// graph. The registry consequence rewording is masked by the prose-shape
	// rule and contributes nothing here.
	// Re-pinned with the ingress seal above for the request-rejection
	// transmission detail: platform.request's rejections pass the registry's
	// shared detail constants to adapterErrorMessage, the pending entry
	// gains a recorded send-outcome field the close sweep reads through a
	// two-way conditional, and the registry gains the shared frozen constant
	// plus an element in each request entry's sources array (an array node
	// is structure even with its string masked). Cold failure paths and one
	// boolean store beside the existing send; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	// Re-pinned with the ingress seal above for the composed emitter
	// record-construction guard, same drift and same reason: the guard and
	// its adapterConsoleLine import in utils/operational-diagnostic.js, and
	// the record-shape entry sources array gaining that emission site.
	// Cold failure path and data literals; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	// Re-pinned with the ingress seal above for the config-intake null
	// folds, same drift and same reason: the null-section fold at the top
	// of createUpgradeAdmission and the explicit null-skipping threshold
	// merge in resolvePressureThresholds. Configuration-time scalar reads;
	// no byte is read, allocated or copied, and no copy primitive entered
	// the graph.
	// Re-pinned with the ingress seal above for the attribution slot install,
	// same drift and same reason: the WS_ATTRIBUTION `Symbol.for` declaration
	// in utils/ws-symbols.js and the attribution refusal's id constant plus
	// frozen entry in error-registry.js (structure by design, sentences
	// masked). The admission byte counters live in utils/message-admission.js,
	// outside this graph. Data declarations off every frame path; no byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the publish-egress charge. The drift in this graph's own
	// modules is the one shared charge point: platform.js consults the egress
	// gate before every publish-family fan-out (holder-property read,
	// comparisons, an early refusal return ahead of the seq stamp) and calls
	// handler/egress-budget.js exactly once per logical publish, which joins
	// the graph with utils/egress-account.js and utils/attribution.js - the
	// five duplicated per-site stats blocks collapse into that helper, whose
	// additions are Map lookups and integer field mutations on preallocated
	// window objects plus one Buffer.byteLength read of the envelope STRING
	// per logical publish. sendTo and adviseReconnect split into a filter
	// pass and a send pass so the decision precedes the first frame. The
	// graph also picks up the shared data drift: one manifest signal with its
	// label domain, two error-registry entries (structure; prose masked), the
	// pressure entries' additive deliveries field, and the state counters'
	// egress window fields. No byte of any frame is read, allocated or
	// copied, and no copy primitive entered the graph. Cost was measured as
	// the accounting delta itself, interleaved in one process so machine
	// load hits every arm equally: 2.80 ns per publish for the stats block
	// this replaces, 3.36 ns with no ceiling configured, and 50.58 ns once a
	// BYTES ceiling arms the encoded-length measurement - so the walk is
	// paid only where a budget decides on it. Those arms price the charge
	// alone; the recipient-count and gate reads this change also adds to
	// every publish carry the zero-config delta to single-digit nanoseconds,
	// against a fan-out primitive measured in microseconds. The gate benches
	// (bench/31-gateless-publish-ab.mjs, bench/27-publish-batched-ab.mjs)
	// cannot resolve a delta that small at their run-to-run spread and are
	// not cited for it.
	//
	// Re-pinned for the egress ledger's cap eviction, whose drift reaches this
	// graph through handler/egress-budget.js -> utils/egress-account.js. Each
	// usage map becomes a small factory holding the map, an eviction cursor that
	// survives between calls, and its scope ceilings. At the cap the eviction
	// samples up to `egress.evictionSample` entries (default 8) from the
	// rotating cursor, takes
	// an expired window outright, and otherwise drops the one that has spent the
	// least of its allowance across the current window and the one before it
	// (a `pu` fraction carried at rotation). Spent allowance rather than a
	// publish count, because a `deliveries` or `bytes` ceiling enforces a
	// quantity one publish can exhaust. A live eviction also calls an injected
	// hook, wired to the `egress_window_evicted_total{scope}` counter and its
	// manifest declaration, because the symptom of an evicted window is FEWER
	// refusals. The two error-registry entries in this graph additionally name
	// every module that emits them, as frozen string arrays.
	//
	// A new key past the sweep floor (the cap less its derived slack) also
	// sweeps up to EGRESS_SWEEP_STEPS entries
	// from the same cursor and drops the expired windows it passes, so the cap
	// bounds keys live at once rather than keys ever seen. Without it expired
	// entries accumulated until every new key forced a choice among eight
	// CONSECUTIVE live windows, which cost at-ceiling topics their enforcement
	// far below the cap.
	//
	// All of it runs on inserts or on rotation, never on the steady-state read;
	// the lookup and the charge are untouched. Divisions and comparisons over
	// window counters, a bounded run of iterator steps, one added number field,
	// and Map deletes on keys whose windows had already lapsed - no byte of any
	// frame is read, allocated or copied, and no copy primitive entered the
	// graph. Measured interleaved with the arm order rotated per round and
	// repeated, against head eviction off a fresh iterator: -58% (780 -> 318 ns
	// per publish) where every resident window is live and the tombstone re-walk
	// dominates, and inside run-to-run noise at +/-2% on the three shapes that
	// either never evict or find their victim immediately.
		//
	// Re-pinned for the reclamation that precedes it. A key arriving at a full
	// ledger now walks the same cursor for lapsed windows and drops them, and a
	// ceiling is surrendered only once a full pass has come back empty; until
	// then the map takes bounded slack instead. One bounded walk, integer
	// comparisons over window timestamps, and Map deletes on keys whose windows
	// had already lapsed - all on the insert path at the cap, never on the
	// steady-state read. No byte of any frame is read, allocated or copied, and
	// no copy primitive entered the graph.
	//
	// Re-pinned for gating eviction on a full ledger, which moves WHERE the
	// decision to surrender a ceiling is taken rather than adding work. Eviction
	// is gated on the ledger being full, not on a sweep having reported the
	// ledger clean; the sweep's result is a time horizon, recorded from the
	// smallest window expiry a completed pass saw, and read as a comparison
	// against the clock. The insert that arrives at the bound may walk a full
	// pass for a lapsed window rather than take a live one - the same cursor,
	// the same integer comparison, a higher step ceiling on that one insert. Two
	// state variables were removed. All of it is still on the insert path at the
	// bound, never on the steady-state read: comparisons over window
	// timestamps, a bounded run of iterator steps, and Map deletes on keys whose
	// windows had already lapsed. No byte of any frame is read, allocated or
	// copied, and no copy primitive entered the graph. Measured interleaved with
	// the arm order rotated per round and repeated, against the previous policy
	// at an equal bound: every one of five shapes inside run-to-run noise.
	//
	// Re-pinned again to REMOVE work from the insert path. The reclamation walk
	// no longer lifts its step budget when the ledger is full: it keeps the same
	// fixed budget everywhere and lets the cursor, which survives between calls,
	// amortise a pass across the inserts that approach the bound. The lifted
	// budget was bounded only by the ledger's own size, and on a clock that
	// advances per publish - which is the real one - it ran on nearly every
	// insert rather than once, at +213% per publish with single-call latency
	// reaching 87 us. Two statements were deleted and one became a constant. No
	// byte of any frame is read, allocated or copied, and no copy primitive
	// entered the graph. Measured interleaved with the arm order rotated per
	// round, repeated, against a byte-identical control arm and with the clock
	// advancing on every publish: +3.8%, +6.5% and +2.7% on the three shapes
	// that reach the bound, against the previous pin's +213%, +152% and +4%.
	//
	// Re-pinned for the manifest label-domain addition. The drift in BOTH
	// graphs is observability-manifest.js, reached through utils.js ->
	// utils/metrics.js: one string added to an existing frozen enum
	// (upgrade_rejected_total.reason gains deferred_overflow, which the
	// pacing queue already emitted and the manifest alone did not declare).
	// Data only - a literal inside an existing Object.freeze, no statement
	// added and none executing differently on any frame path. No byte is
	// read, allocated or copied, and no copy primitive entered either graph.
	//
	// Re-pinned for the egress eviction entry. The drift in all three graphs is
	// error-registry.js alone, reached through utils.js: one id
	// constant added and one frozen entry object added, plus one string
	// appended to an existing frozen `sources` array. Structure, which is
	// sealed by design, while the entries' sentences stay masked - confirmed
	// by the prose-shape case below, which rewords a registry entry and does
	// not move this digest.
	//
	// The same change also edited utils/rate-limiter.js, and that module is
	// NOT in any of these graphs - checked rather than assumed: it is imported
	// only by handler.js and plugins/_shared/sensitive.js, and none of the
	// three roots reaches either. A first draft of this note claimed the octet
	// check drifted the ingress seal, which would have recorded a reason for a
	// digest it had nothing to do with.
	// No statement executes on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered either graph.
	// Re-pinned for the sizeable egress ledger. The drift in this graph is
	// utils/egress-account.js alone, reached through handler/egress-budget.js:
	// the ledger factory takes its bound and sample width as parameters,
	// normalizeEgressOptions derives them from `egress.maxKeys` and
	// `egress.evictionSample` (safe-integer checks, a power-of-two doubling
	// loop, two new frozen config fields), the sweep floor becomes a derived
	// closure constant, and the tenant memo's clear threshold reads the config
	// bound. Integer arithmetic, Map size reads and the same in-place counter
	// mutations as before: no statement touches a frame, no byte is read,
	// allocated or copied, and no copy primitive entered the graph. The A/B
	// bench's per-shape control arm resolves no delta and its enforcement
	// oracle stays 0 / 0. The bound's ceiling literal then moved from 2^30 to
	// 2^24 in the same module - V8's Map refuses its 2^24 + 1st entry, so any
	// larger bound was a publish-path crash, not a bigger ledger - one data
	// literal in the same frozen constant pair, nothing else.
	// Re-pinned for the refusal Retry-After backoff, the same
	// utils/upgrade-admission.js drift the ingress seal records above:
	// jitterRetryAfter with its band floor, the exported default base, and
	// the delegating room method; the header writes themselves live in
	// handler.js and testing.js, outside every sealed graph. No frame path,
	// no bytes, no copy primitive.
	// Re-pinned for the opaque-epoch domain change: utils/epoch.js, reached
	// through this graph, latches `randomU32()` instead of `wallEpoch()` (one
	// changed call, its import, and the doc comment). The epoch is a
	// subscribe/ack field off every byte-owning path - no frame path, no bytes,
	// no copy primitive. Carries the prior boot-warmup drift (the isWarmupRequest
	// delegate plus the leaf warmup-registry.js import and the error-registry
	// entry) and the cluster-metrics-merge bounds before it.
	// Re-pinned for the replenish backlog report: runtime/wire.js (reached via
	// buildBinaryFrame) gains requestNFrame's optional `queued` serialization
	// arm (a client-to-server control-frame builder, called on no server frame
	// path) and the pure leaseReportedSaturation helper - integer-only
	// comparisons and one division. No byte is read, allocated or copied, and
	// no copy primitive entered the graph.
	// Re-pinned for the memory-wall basis, whose drift in this graph is
	// threefold, because platform.js imports pressure-metrics.js: the
	// observability manifest's heap_used_ratio help string (a data literal);
	// the sampler's memory fold in pressure-metrics.js (the arena-fullness
	// division replaced by the wall reader's worst-of, plus the module-eval
	// reader construction); and utils/memory-wall.js entering the graph as a
	// new module - it carries a readFileSync, the graph's one new byte-reading
	// primitive, which reads only the cgroup limit files and /proc/self/cgroup
	// inside the 1 Hz sampler and is reachable from no frame path. No frame
	// byte is read, allocated or copied, and no copy primitive entered the
	// graph.
	// Re-pinned for the relay-gap resync marker's registry entry, the same
	// drift the ingress note above records: error-registry.js alone, reached
	// through utils.js - one string appended to the relay-gap entry's frozen
	// `sources` array (structure; the rewritten sentences stay masked as
	// prose). The signal walk lives in handler/lifecycle.js, outside every
	// sealed graph. Data only, off every frame path; no byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the topic epoch override: utils/epoch.js (the bounded
	// override map with its read, recency-evicting install, and reset - the
	// ingress note above details it) plus, in this graph's own root,
	// platform.js's `topicEpoch` delegating to the shared `topicEpochValue`
	// read instead of returning the process generation directly - one changed
	// call and its import. Acks, resume compares, and the confirmed-gap drain
	// are the only executions; none is a frame path. No byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the cgroup latch repair. The drift is utils/memory-wall.js
	// alone, reached only by THIS graph (platform.js -> pressure-metrics.js).
	// Three things moved inside the 1 Hz sampler's discovery path, none on any
	// frame path: reporting the best wall seen splits from LATCHING it, which
	// now needs a probe that read every candidate; a latched file that stops
	// reading re-probes in the same sample instead of answering no wall; and
	// that probe carries a parameter refusing it the permanent-absence stop.
	// One comparison, one conditional assignment, one call and one guarded
	// flag. The module's readFileSync was already counted into this graph when
	// it entered - the re-probe reads the same candidate files the discovery
	// path already reads, and adds no read of any frame, no allocation, no
	// copy, and no copy primitive.
	//
	// Re-pinned for the auditor's settled-registry count, whose drift in this
	// graph is utils/ws-symbols.js reached through utils.js: one exported
	// predicate that asks the existing close-settled WeakSet whether it holds a
	// registry. It is a membership read behind an `instanceof` guard, called
	// only from the consistency auditor's own snapshot walk on its sampling
	// tick - never from a frame path. No byte is read, allocated or copied, and
	// no copy primitive entered the graph.
	// Re-pinned for the seq option table. This graph drifts twice: the same
	// utils/epoch.js arms as the ingress seal (stampSeqValue's null and
	// refusal arms, the cold explicitSeqValue and resolveEntrySeq helpers),
	// and platform.js's own batch pre-passes, which now resolve each entry
	// through the shared resolveEntrySeq table and translate an entry-level
	// true/false into its counter draw or omitted seq in the stamping loop.
	// Comparisons, cold throws, and which existing stamp call runs per entry;
	// the envelopes, encodes and writes are the same, no byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned again for the table's review repairs, three drifts: the
	// cluster gate's null/bigint arms in handler/cluster-sequence-policy.js;
	// the batch pre-passes vetting an entry-level counter draw through the
	// same values-form gate, up front; and the three explicit-seq recorder
	// branches widening from number to number-or-bigint so a projected bigint
	// authority records through the monotone-max guard instead of the bare
	// stamped write. Every one is a comparison or a cold throw on values
	// already held; no byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned for the batch exclusion default: the stateful pre-pass reads
	// the call-level excludeWs once into a local and each entry resolves its
	// exclusion as its own or that default, and the stateless forward treats
	// an entry-level null as absent instead of an override. Reads of values
	// the call already holds and one comparison per entry; the delivery walk,
	// deduction loop and every buffer are unchanged - no byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned again for the stateless batch admission counting per resolved
	// entry: the one-shot recipient discount becomes a loop of comparisons
	// and set-membership reads over the exclusions the snapshot pass already
	// holds, so the gate counts the deliveries the delegated entries will
	// actually perform. Cold relative to delivery (egress gate armed only),
	// integer arithmetic on held values; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the send lanes' explicit gap-fill seq: send builds its
	// envelope through the same completeEnvelope the publish lanes use (the
	// seq-less shape is byte-identical to the concat it replaces), sendWire
	// threads the resolved value into the binary frame's existing seq slot
	// and its JSON fallbacks, and the cold resolveSendSeq validator joins
	// utils/epoch.js plus the recover predicates in utils/subscribe-policy.js
	// on this graph's utils reach. Same sends, same buffers, one integer in a
	// slot that previously held the literal 0; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the app-driven topic epoch mint, reached through utils.js
	// -> utils/epoch.js: one cold exported mint (a read, a bounded re-roll of
	// the RNG, one map install through the existing override helper), called
	// only from the platform method an app invokes on an authority change -
	// never on a frame path. No byte is read, allocated or copied, and no
	// copy primitive entered the graph.
	//
	// Re-pinned for the safe-integer seq range, reached through utils.js ->
	// utils/epoch.js. The drift is one cold throw-only helper
	// (`throwUncarryableSeq`) and the range predicate itself: explicitSeqValue
	// and stampSeqValue's inlined copy of its number arm both move from
	// `Number.isInteger` to `Number.isSafeInteger`; the inlined arm now returns
	// the shared validator's answer on its cold path rather than throwing the
	// legal-forms error directly; and the validator's bigint arm gained a
	// `typeof` guard, since its `>= 1n` comparison alone coerced a string
	// through StringToBigInt. One predicate for another on the hot path, a call
	// frame added only on refusal. resolveEntrySeq additionally wraps that
	// table so a refusal names the entry position - a try/catch entered per
	// entry and left without catching unless something throws. No byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the content-disposition filename builder moving into
	// utils/static-headers.js as an exported function, with its strip widened
	// to the control characters. Static INDEX path only, one replace where
	// there was one before; no frame path executes differently, no byte is
	// read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the seq value check that now runs before egress admission.
	// Same shared drift as the ingress graph - assertStampableSeq in
	// utils/epoch.js and the batch gate's call to it - plus this module's own
	// two call sites: one statement in publish and one in publishWire, each
	// judging a `seq` local the lane already read once, both ahead of the
	// admission decision and behind the same guards the authority check
	// already carries. No byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the batch value pre-passes, and the whole drift is inside
	// this module: one statement in batch()'s snapshot loop and one in
	// publishBatched()'s, each judging a `seq` the loop has already read into
	// its snapshot. The topology check beside them returns accepted without
	// reading the value on a single worker, so these are what make the
	// all-or-nothing pre-pass true there. Both run before the first publish
	// and before the first stamp; no byte is read, allocated or copied, and no
	// copy primitive entered.
	//
	// Re-pinned for the admin prefix moving into handler/config.js, which this
	// graph reaches: one exported constant derived from the same
	// build-substituted options object the module's other two constants come
	// from, replacing a second derivation at the route registration. Data, read
	// once at module evaluation. Nothing on a frame path executes differently,
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for four metric help strings, reached through utils.js ->
	// utils/metrics.js -> observability-manifest.js: the sentences stopped
	// naming the runtime that produced the number. Literal characters in a
	// frozen data table, plus the matching registration literals in handler.js.
	// No statement executes differently on any path, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the relay-receive marker and the egress-admitted read. The
	// relay marker is a module-private Symbol here, passed to publishWire as an
	// argument and compared by identity rather than looked up on the caller's
	// options. In utils/egress-account.js, which this graph already reaches,
	// the admission marker's key and its value are both module-private and the
	// lanes reach them through `markAdmitted` and `admittedByBatch` - the value
	// is a second symbol that is never a key, because a `get` trap is handed
	// the key it is asked for and can echo it back. A property read becomes a
	// comparison, and calls replace two inline expressions. The write is a
	// `defineProperty` rather than an assignment, because a plain `[[Set]]`
	// walks the prototype chain: an accessor on that key takes the token and
	// writes no own property, which re-decides every batch entry. One
	// descriptor object per marked options object, on the batch lanes only. No
	// statement executes differently on any frame path, no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the per-connection slot declaration, reached through
	// utils.js -> utils/ws-symbols.js: a frozen list of the slot keys and two
	// helpers that write a slot with `Object.defineProperty` instead of an
	// assignment, so the write cannot be taken by an accessor on the prototype
	// chain. The module-eval global registries publish through the same helper.
	// The writes are per connection and per process, never per frame; no
	// statement executes differently on any frame path, no byte is read,
	// allocated or copied, and no copy primitive entered either graph.
	//
	// TWO causes are folded into this one digest, and only this graph carries
	// the second. The boot banner's version-info edit landed while this pin
	// still read its previous value, so the platform digest was already
	// unreconciled before the slot declaration was written: handler/platform.js
	// imports version-info.js directly, and the ingress and wire-fanout graphs
	// never reach it. Measured rather than inferred - reverting the version-info edit
	// alone moves this digest and neither of the other two, and reverting the
	// relay-token JSDoc that landed between them moves none of the three, so
	// the prose allowlist covers that one exactly as it claims to. Both causes
	// are reporting and identity strings; no byte-owning change entered.
	//
	// Re-pinned for the subscription-accounting sink reporting its own takeover:
	// the installer now says whether it displaced a different sink and the
	// handler reports that through the operational channel, plus the registry
	// entry that names it. A boolean return, one branch at module evaluation and
	// frozen literal data. No statement executes differently on any frame path,
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the relay-ring length prefix reading unsigned: the decode
	// wraps its existing bitwise expression in a >>> 0 so a prefix with bit 31
	// set is an enormous frame the ceiling refuses rather than a negative that
	// walked past every guard. One coercion on a value the parser already
	// computed; no statement executes differently on any frame path, no byte is
	// read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the ephemeral-port cluster refusal: a stable error id and its
	// registry entry, which every sealed graph reaches through the error registry.
	// Frozen literal data plus one boot-time comparison in the primary, before any
	// worker spawns. No statement executes differently on any frame path, no byte
	// is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the two lost-watch error ids, the same drift and the same
	// reach as the ingress digest above: two id constants and their two registry
	// entries through utils.js -> utils/metrics.js -> error-registry.js, frozen
	// literal data, and nothing from the watcher or ledger code inside any
	// sealed graph. Reverting only error-registry.js restores all three.
	//
	// Re-pinned for the control-egress budget, which reaches this graph through
	// handler/subscribe-hooks.js: the two ack senders now call `sendControl`
	// instead of writing `ws.send` + `bumpOut` inline, so handler/control-egress.js
	// and utils/byte-budget.js enter the graph with them. What actually executes
	// on a send is the SAME `ws.send(payload, false, false)` that was there
	// before, moved behind one function, preceded by a two-number window check
	// (a comparison and an addition on a per-connection closure). The frame path
	// gains nothing: no byte is read, allocated or copied, no buffer is
	// constructed, and no copy primitive entered - `payload.length` is a string
	// length, not a measurement of bytes anyone made. The rest of the drift is
	// the `WS_CONTROL_BUDGET` symbol with its CONNECTION_SLOTS entry - which is
	// what moves the ingress digest above and nothing more here - and the
	// budget's error id and registry entry, frozen literal data reaching every
	// graph through utils/metrics.js. Re-pinned once more when the ceiling, the
	// window and the close code moved OUT of the sender and into
	// utils/byte-budget.js so the test server and the dev plugin could read the
	// same three numbers: three frozen constants changing file, reached only by
	// this graph. Nothing executes differently.
	//
	// Re-pinned for utils/ws-symbols.js: the same three defineProperty
	// publications named on the ingress digest, reached here through utils.js.
	// Measured: with every other module at its previous content this digest
	// reads 8d94e7824f28bfcad014eca4b90c58e62076c29a3c33dd66f7e7a3ec0ef57142 and
	// reverting ws-symbols.js returns it to its previous value. Once-per-process
	// writes inside existing lazy-init branches; nothing executes differently on
	// any frame path, no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the control budget reaching the shared answer paths, and
	// measured as a set: with handler/ingress.js, handler/control-egress.js,
	// handler/game-ingress.js, handler/wire-state.js, handler/cohort.js,
	// handler.js and utils/byte-budget.js all reverted to their previous content
	// this digest returns to the ws-symbols value above; no single one of them
	// reverted alone moves it back; and utils/tls-reload.js, error-registry.js,
	// testing.js and vite.js reverted together move nothing, so the certificate
	// watcher and the registry text are outside every sealed graph. What
	// changed, on the control path, which is not a fan-out path: game-ingress.js
	// sends its denial through the sender it is handed instead of a raw socket
	// write with its own stats bump; wire-state.js and cohort.js send the
	// wire-id announce through sendControl and map its three outcomes onto the
	// drop handling they already had; ingress.js passes the sender through;
	// handler.js passes it in; control-egress.js charges
	// `controlFrameBytes(payload)` - a UTF-8 length of a string the sender
	// already holds, computed without constructing a buffer - and puts the
	// connection's request id on the exhaustion event; byte-budget.js gains that
	// one function. Per publish and per fan-out nothing executes differently, no
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the subscription cap in utils/caps.js, the same one-number
	// drift recorded on the ingress seal above: 1_000_000 to 65_536, literal
	// content only. Nothing executes differently on any frame path, no byte is
	// read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the contained unsubscribe hook, and measured as two parts:
	// with error-registry.js alone reverted this digest reads
	// 073ce9300c327464b6ae04b5f4d0cbbbf3144af00aafbd65e160568d120032d3 (the
	// call sites and the helper), with platform.js alone reverted it reads
	// a749ab5d8d87e450f4acca76fa2c13aa77a23327bde820a430b8544bf91e7e0f (the
	// registry entry, the same drift the ingress and wire-fanout seals
	// record), and with error-registry.js reverted and the other two pins set
	// to that state all three seals hold - so the registry entry is what
	// reaches every graph, and the call sites reach this one only. What
	// changed in this graph:
	// platform.js imports utils/unsubscribe-hook.js and its four
	// `wsModule.unsubscribe?.(...)` sites (the observer deny-unwind slot, the
	// two deny-unwind branches in subscribe, and platform.unsubscribe) call
	// `runUnsubscribeHook(wsModule.unsubscribe, ...)` with the same arguments;
	// the helper wraps the call in a try/catch and attaches a rejection handler
	// to a returned thenable. All of it sits on the subscribe and revoke
	// paths, none on publish or fan-out. Per publish and per fan-out nothing
	// executes differently, no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned once more for the helper alone: the rejection-handler attach
	// moved inside the same try as the hook call, the thenable test became
	// `result != null && typeof result.then === 'function'`, and the request
	// id read gained its own try/catch. Only utils/unsubscribe-hook.js
	// changed, and only this digest moved (the ingress and wire-fanout seals
	// held at the values above without a revert being needed), which is the
	// same reach the paragraph above records. Same paths, same verdict on
	// bytes and copies.
	//
	// Re-pinned for the shared cohort join, measured as two parts. With
	// cohort.js at its previous content this digest reads
	// d115c4258fb14cafef2e29a038f4234d9df891ee7c478454602d014dc643773f, which
	// is platform.js's share: the shared branch reports one outcome per native
	// publish, which is two report statements rather than one. Executable, so
	// it moves this digest; the comment beside it does not, since this hash is
	// an AST with no comment nodes - and the named-function seal on publishWire
	// above carries the value that body has, which is how the two are told
	// apart. With
	// platform.js at its previous content instead the digest reads
	// a6c0a5908b147449b37ff6aec4bd1de35948464a1142e49ff5b2588ef1aaed3f, which
	// is cohort.js's share: an early return when the connection already holds
	// the topic (one Set read), and an `unsubscribe` of the JSON cohort before
	// the binary subscribe, so a connection served JSON by a refused announce
	// is MOVED by a later successful join rather than added to. Both sit on
	// the subscribe path, neither on a fan-out path; per publish the shared
	// branch makes the same two app.publish calls with the same frame and
	// envelope. No byte is read, allocated or copied, and no copy primitive
	// entered.
	//
	// Re-pinned for the other half of that cohort move: the JSON branch now
	// removes a connection from the binary cohort before subscribing it, so a
	// member whose capability went away (a re-sent hello replaces the set, a
	// refused announce poisons the wire state) leaves rather than sitting on
	// both and receiving every shared publish twice. One Set delete, one
	// refcount release and one unsubscribe, all on the subscribe path.
	// Measured: with cohort.js alone reverted this digest returns to
	// c49d2575a10418541dacdf957c19440de94567b63456073ed6e13f19855a0e47, the
	// value it carried above, so the whole drift is that branch and the
	// platform.js edit beside it (comment only) reaches nothing that is
	// counted. Per publish the shared branch makes
	// the same calls with the same frame and envelope; no byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the envelope-shape predicate, which reaches all three of
	// these graphs through utils.js -> utils/subscribe-policy.js: one added
	// function declaration, three comparisons, and no call site inside any of
	// them (the demux sites that call it are in handler.js, testing.js and
	// vite.js, none of which these graphs import). Measured: with
	// subscribe-policy.js alone reverted, and the three surfaces still calling
	// it, every one of these digests holds at its previous value. Nothing
	// executes differently on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered.
	//
	// Re-pinned for the request-framing rule. The drift reaches this graph
	// through utils.js, which re-exports utils/upgrade-admission.js, which
	// imports utils/request-headers.js: two added exported functions
	// (framingRefusal, isFramingHeader), a string constant and a digit RegExp
	// beside them, a local on collectRequestHeaders and one statement added
	// inside its per-header walk, and a rewritten tail that answers a framing
	// header ahead of any other repeat. One string was also added to the
	// upgrade_rejected_total reason enum in observability-manifest.js, which this
	// graph reaches as declaration data. The collector's one caller in this graph
	// takes a header snapshot for the waiting room and discards what it answers:
	// the added tail runs there and nothing acts on it, and the added walk
	// statement runs only for a header sent twice. No byte path in these modules
	// moved, and no copy primitive entered the body.
	//
	// Re-pinned for the lifecycle hook entries. The whole drift in this graph is
	// error-registry.js: three added ids (OPEN_HOOK, DRAIN_HOOK, CLOSE_HOOK) and
	// three frozen registry entries beside them - string and null literals,
	// data only. utils/hook-boundary.js, which gained the boundary functions,
	// is not in these graphs: only handler.js, testing.js, vite.js and
	// message-admission.js import it. Measured: with error-registry.js alone reverted, every one of
	// these digests holds at its previous value. Nothing executes differently
	// on any frame path, no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the unserializable sendCoalesced entry. error-registry.js
	// gained one frozen entry and its id - data only. This graph also reaches
	// handler/subscribe-hooks.js and handler/platform.js: flushCoalescedFor
	// wraps the JSON.stringify it already made in a try, checks the result is a
	// string, reports or rethrows on the cold failure branch, and takes the
	// caller's entry by identity; sendCoalesced binds the entry object it was
	// already allocating to a name so it can pass it. Measured: with those two
	// files reverted only the registry drift remains, and with error-registry.js
	// reverted only this graph still moves.
	// No byte is read, allocated or copied on any frame path that was not before,
	// and no copy primitive entered.
	//
	// Re-pinned for the diagnostic length cut. diagnostic-format.js,
	// reached through the registry and diagnostic modules, adds one
	// .trimEnd() on the message string normalizeDiagnosticMessage has already
	// cut to 512 characters. Diagnostic text only: no frame byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the sendWireBatch shed status. In handler/platform.js the
	// JSON fallback inside sendWireBatch takes the status it continues from as
	// a default parameter, and the dropped-frame branch passes 2. One parameter
	// and one literal: no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the transport label table. transport-metrics.js, reached
	// through the observability manifest, exports one frozen object that
	// names the label arrays it already declared. Declaration data only: no
	// statement runs on any frame path, no byte is read, allocated or copied,
	// and no copy primitive entered.
	//
	// Re-pinned for the envelope data guard. utils/epoch.js gains envelopeData,
	// which is the JSON.stringify both builders already made plus a typeof
	// check on its result, and completeEnvelope, completeGameEnvelope and the
	// send lanes in handler/platform.js call it. Measured before/after on
	// completeEnvelope: within run noise on every shape. No byte is read,
	// allocated or copied that was not before, and no copy primitive entered.
	//
	// Re-pinned for the per-platform cohort slots. utils/ws-symbols.js replaces
	// the process-wide cohort hook with WS_COHORT_JOIN / WS_COHORT_LEAVE, read off
	// the connection's platform; handler/platform.js defines both slots, and
	// handler.js loses the import-time install and empties a closed connection's
	// cohort set once released. Membership routing only; no bytes are read, copied
	// or written differently.
	//
	// Re-pinned for the WebSocket handshake rule. utils/ws-handshake.js is new and
	// reads the handshake's header lines in one walk; handler/http-helpers.js gains
	// the 400/426 refusal writer and observability-manifest.js the
	// malformed_handshake reason. Header reads and a refusal status only; no
	// request or frame bytes are copied or written differently.
	//
	// Re-pinned for the send-gate ramp. wire.js scales the heap arm of
	// leaseGrantSize by (1 - ratio) / (1 - HEAP_KNEE) above the knee instead of
	// 1 - ratio, and its documentation says why the knee sits below the MEMORY
	// threshold. Window arithmetic only; no bytes are copied or written differently.
	//
	// Re-pinned for the request signal. handler/state-pool.js opens and releases
	// the AbortController behind each SSR and admin request's signal, handler/state.js
	// holds the in-flight set, handler/lifecycle.js aborts it at the end of the
	// shutdown budget, and request.js / ssr.js / admin.js pass the signal into the
	// Request. No bytes are read, copied or written differently.
	//
	// Re-pinned for the private upgrade carry. utils/request-id.js adds the
	// CARRY_REQUEST_ID / CARRY_TRACE_CONTEXT Symbols, utils/connection-permit.js
	// carries the permit on a Symbol of its own and drops its fallback keys,
	// upgrade-admission.js loses the string permit key, and handler.js promotes the
	// carried values from the Symbols. Key names only; no bytes are copied or
	// written differently.
	//
	// Re-pinned for the Host check. utils/origin.js gains originFromHeaders and
	// OriginHeaderError, which build the request origin from header values and
	// refuse a host, port or scheme that cannot be part of one, and
	// refusedHeaderSetting, which names the setting behind a refused header; it
	// imports invalidHost, a regex test of the host value, from
	// utils/request-target.js. isOriginAllowed merges PORT_HEADER through the same
	// withPort helper and refuses a Host that is not an authority. In the platform
	// graph handler/config.js's get_origin also calls originFromHeaders and warns
	// once about a refused proxy header. Header strings are read and compared
	// only; no bytes are copied or written differently.
	// Re-pinned for native codec-result brand guards in sendWire, sendWireBatch,
	// publishWire and shared wire-fanout helpers. The native import and TypeError
	// branches add no byte access, payload allocation, or copy primitive.
	// Coalesced serialization keeps a caught value in a separate local,
	// classifies errors without traps, and contains reporter failures.
	// No serialization, payload allocation, or byte-copy boundary changes.
	// Coalesced sends build their existing string prefix before queueing and
	// retain it on the entry. Flush joins the same strings inside its catch.
	// No byte-copy producer or binary payload boundary changes.
	// Coalesced drains bound reentrant queue work and retain newer values.
	// The synchronous guard and timer continuation add no binary byte copies.
	// Subscription authority reads the pending grant/epoch before admitting
	// held memberships and history. These guards add no byte copies.
	// Subscription rollback adds native unsubscribe and logical-set cleanup,
	// without changing any frame construction or byte ownership. Canonical
	// host aliases are parsed from configuration at startup; the new config
	// dependency reads host strings only and introduces no frame copy.
	// Deferred coalesced failures now use the canonical operational sink.
	// The registry emission shape and cold reporter changed; identifier metadata
	// hashes strings only after failure. No queued payload/frame backing bytes,
	// normal ingress or send ownership, or copy boundary changed.
	// platform.js counts outbound bytes only for sends not dropped (the same
	// send calls, their result now gates bumpOut), serializes publish and
	// publishBatched bodies before stamping a seq through
	// completeSerializedEnvelope (the same string concatenation, earlier), and
	// resolves traceContext through tracing.js, which now runs a null context
	// as an explicit boundary. The rest is the shared module drift of the
	// ingress graph plus a cgroup limit sweep in memory-wall.js and an optional
	// ratio counter in pressure-metrics.js, an unused import dropped from
	// state.js, an env-prefixed proxy warning in config.js, wire-state.js
	// retiring an unannounced wire id, and _init.js joining the graph through
	// the bridges that now await it. No frame byte is read, allocated or copied.
	// The next.97 graph combines recipient authorization, HTTP budget matching
	// and TLS configuration. The reachable changes are:
	// - handler/platform.js: send, publish, control and end use the delivery
	//   boundary, carrying binary topics, per-call parse caches and request
	//   receipts; bufferedAmount includes held payload bytes. Whole operation
	//   begin/finish scopes include encoding, sequence allocation and relay.
	//   Nested calls retain scalar options and payload/codec references until
	//   the outer operation finishes; they retain no prepared binary delta.
	// - handler/delivery-authorization.js: the factory receives the transport
	//   bound and drop counter; assertDeliveryGateSingleton checks its shape.
	//   utils/delivery-authorization.js is independently sealed and checked
	//   below for reference-only retention, including deferred calls and their
	//   deciding socket, deferred refusal ends and reset's native-send fallback.
	// - handler/control-egress.js, handler/wire-fanout.js and
	//   handler/subscribe-hooks.js: their sends enter the boundary. Its
	//   coalesced flushes are scoped; idle callbacks preserve replacement
	//   values after the outer call.
	// - handler/pressure-metrics.js and utils/backpressure.js: the sampler adds
	//   held payload bytes to each sampled connection's native queue reading.
	// - handler/config.js: imports the body-limit and TLS-policy helpers,
	//   exports bodyLimitFor and ssl_cipher_policy, passes the prefixed setting
	//   name to the policy parser, and gives tlsOptions to SSLApp. env.js adds
	//   SSL_CIPHER_POLICY. utils/tls-policy.js parses that setting and selects
	//   cipher options; its refusal now names the actual prefixed variable.
	// - utils/body-limits.js: validates and matches route budgets, treats the
	//   request target as a path by concatenating a fixed origin, rejects GET
	//   and HEAD rules and escapes comment terminators in build substitution.
	//   These operate on path/configuration strings, never WebSocket frames.
	// - error-registry.js: the delivery-denied, delivery-failed and invalid TLS
	//   cipher-policy id constants and entry objects; structure remains sealed.
	// The HTTP request bridge, early boot validation, resume flush, relay
	// lifecycle and SNI reload are outside this graph.
	// Frame construction and stateful-drop poisoning stay in their original
	// operations. No additional frame backing store or byte copy is introduced.
	//
	// Re-pinned for the ws adapter legacy prefixes. diagnostic.js gains two
	// exact legacy prefixes and a table of prefix families that legacyRecord
	// walks instead of an if-chain, plus legacyDiagnosticPrefixes, which copies
	// both tables into plain data for the published JSON. Diagnostic parsing
	// only: no frame byte is read, allocated or copied, and no copy primitive
	// entered.
	//
	// Re-pinned for edits that reached shared modules of this graph after the
	// pin above was recorded. Digest moves per module:
	// - diagnostic.js: the legacy-prefix tables recorded in the paragraph above
	//   (that re-pin carried no digest).
	// - observability-manifest.js: one signal help string reworded.
	// - utils/upgrade-admission.js: the waiting-room status-line literal reworded.
	// - utils/origin.js: a forwarded port is tested against its pattern, and the
	//   default port is stripped with endsWith/slice instead of a RegExp.
	// - utils/topic.js: esc() refuses a non-string name with one typeof check.
	// - handler/envelope-cache.js: envelopePrefix refuses a non-string name with
	//   one typeof check.
	// - handler/platform.js: publish makes the same check, and sendCoalesced's
	//   eviction drops a guard its size check already implies.
	// - utils/metrics-merge.js and the new metric-profile.js: the merged snapshot
	//   takes its required worker signals from a metric profile. With declared
	//   metricSources or droppedFrameCoverage each merge builds a profile and a
	//   Map of its applicable signals; otherwise the frozen native profile.
	// - handler/pressure-metrics.js, utils/os-pressure.js and the new
	//   utils/cgroup.js: the 1 Hz OS pressure sampler reads the service cgroup.
	//   Each sample opens, fstats, reads and closes the cgroup stat files
	//   synchronously (counters and dev/ino identity from one descriptor), and
	//   rediscovers the cgroup from /proc/self/cgroup and /proc/self/mountinfo
	//   every 60 samples or when a source disappears or its inode changes.
	// These run on timers and metric reads, never on a frame path; no frame byte
	// is read, allocated or copied.
	//
	// Re-pinned for platform.relayCoalesced: it validates two names, serializes
	// one value to a string and queues it on the relay batch. relay.js splits its
	// per-tick flush out of batchRelay, gives coalesced entries no stream
	// ordinal, and measures their topic, event, key and value against the frame
	// ceiling with the same length fast path and Buffer.byteLength walk as an
	// envelope. relay-ring.js encodePublishCoalescedFrame makes four TextEncoder
	// encodes and copies them with four .set calls into one fresh relay buffer,
	// as the publish kind does. That buffer is a relay frame for the primary,
	// not a WebSocket frame: no WebSocket frame byte is read, allocated or
	// copied.
	//
	// Re-pinned for serialize-before-stamp: publishWire, publishGame and
	// publishWireBatch's stamping lane serialize each value before stamping a
	// seq (the batch fills its envs array with bodies first, then completes them
	// in place), through utils/epoch.js completeSerializedEnvelope and
	// completeSerializedGameEnvelope. Strings only.
	//
	// Re-pinned for relay-receive codec containment: encodeRelayWirePayload (a
	// try around wire.encode plus the Uint8Array brand check),
	// poisonRelayWireState (poisonWireState and a shared-cohort move),
	// reportRelayCodecFailure (one operational event), relayStatelessWirePayload
	// (the stateless lane's containment) and a subscriber scan in
	// relayPublishWire; error-registry.js gains one entry of string literals.
	//
	// Re-pinned for sendCoalesced: utils/backpressure.js adds supersededCoalesced
	// (a WeakMap depth count for a value replaced during its own serialization),
	// CoalescedQueue (a Map subclass with one boolean field), drainCoalescedEntry
	// (the one-entry drain) and a budget parameter on drainCoalesced; caps.js adds
	// one constant; pressure-metrics.js adds bumpOutUserData.
	// handler/subscribe-hooks.js flushCoalescedFor reports a value dropped by the
	// self-replacement bound, clears awaitingDrain on every flush and sets it when
	// a send met pressure, takes the caller's userData and key, and drains a
	// one-entry queue through drainCoalescedEntry. handler/platform.js
	// sendCoalesced creates a CoalescedQueue, skips the flush while awaitingDrain
	// is set, and hands its userData and key to the flush. Map operations, flags
	// and counters; no frame byte is read, allocated or copied.
	//
	// Re-pinned for platform.processId: a getter that reads workerData once or
	// mints a UUID.
	// No frame byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for relay name bounds: relay.js refuses, before the lane split, a
	// message whose topic, event or capability is longer than 65535 UTF-8 bytes
	// (a length fast path, else one Buffer.byteLength walk) and reports a refused
	// coalesced frame under its own lane. observability-manifest.js adds that lane
	// to an enum and error-registry.js rewords one cause. No WebSocket frame byte
	// is read, allocated or copied.
	//
	// Re-pinned for whole-batch stateless publishWireBatch: the lane serializes
	// every entry and encodes each payload its delivery needs before the first
	// publishWire, and hands each entry's prepared body and payload to publishWire
	// behind a module-private token in the relay-token slot. publishWire uses a
	// prepared body or payload in place of its own serialize or encode; the
	// payload reference is the one encodeStatelessWirePayload returned. The two
	// copy-authority mutation markers name the new payload statement. No frame
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for scoped relay codec containment: a failed relay encode now
	// poisons only the connection whose own stateful codec state it ran against
	// (poisonWireState in the per-connection branch); the stateless and baseline
	// failures send that frame's JSON and count capable subscribers without
	// poisoning, the shared-cohort move and the failed-codec WeakSet are gone, and
	// relayPublishWire no longer scans connections for a failed codec. No frame
	// byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the coalesced flush: subscribe-hooks.js reports a value
	// dropped by the self-replacement bound instead of keeping an unreachable
	// throw-to-caller branch, and the dropped-value message string is reworded.
	// No frame byte is read, allocated or copied.
	//
	// Re-pinned for the coalesced-unserializable registry entry: its sources list
	// names src/vite.js, which now emits it, and its message is reworded. String
	// literals only; no frame byte is read, allocated or copied.
	//
	// Re-pinned for bounded relay codec failure reports: reportRelayCodecFailure
	// is now built by utils/relay-codec-report.js (a Map of per codec and failure
	// kind intervals, one timer per reported interval) and is handed the
	// connection count as a thunk taken only for a reported frame; the stateful
	// walk passes its count, the stateless path counts subscribers inside the
	// thunk. The event message string is reworded. No frame byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for encode-before-stamp on stateless publishWire: the stateless
	// payload (prepared, relayed or encodeStatelessWirePayload) is computed right
	// after the body and before the publish counter, the seq stamp, the max-seen
	// record and the resume capture, only when the frame will be sent binary; the
	// sender-exclusion read moves up with it. The same payload reference reaches
	// the walk, so no frame byte is read, allocated or copied, and no copy
	// primitive entered. The two copy-authority mutation markers name the moved
	// statement.
	//
	// Re-pinned for the relay codec reporter's dispose: utils/relay-codec-report.js
	// keeps its pending summary timers in a Set and a disposed flag, and
	// platform.js hands it clearTimer. Timer bookkeeping only; no frame byte is
	// read, allocated or copied.
	//
	// Re-pinned on a seal that was already stale at b3b8584 (every digest
	// here is computed under this file's current rules): that tree digests
	// to 60ede4ba..., not the 0395f61a... above it. Measured against the
	// 77737b7 tree, the earlier drift in this graph is handler/platform.js,
	// handler/pressure-metrics.js, handler/state.js, utils/epoch.js and
	// utils/pressure.js. Two changes since then move it, each measured alone
	// on the b3b8584 tree: the epoch fallback (to ec5c1bd3...) and the name
	// rule (to aa3c805d...); together they give the value below.
	// The epoch fallback, through utils.js -> utils/epoch.js: a dropped epoch
	// override advances a counter in a lazily allocated 65536-entry
	// Uint32Array, and topicEpochValue answers a topic whose bucket advanced
	// with a 32-bit mix of the process generation, the bucket and its counter
	// (an FNV-1a pass over the topic name, only once an override was ever
	// dropped). Subscribe acks, resume compares and override installs; never
	// a frame path.
	// The name rule, through utils.js -> utils/topic.js: esc refuses an
	// unpaired surrogate in a topic or event name with one range comparison
	// per character in its existing scan and a cold throw. No frame byte is
	// read, allocated or copied.
	//
	// Re-pinned for grantPublish refusing a topic platform.subscribe would
	// refuse: one isValidWireTopic call before the binding is written, on
	// the grant call only, never on a frame path. No frame byte is read,
	// allocated or copied.
	// request-outcome.js classifies a failed send by probing transport state
	// only after send throws. The successful path is unchanged, and the
	// classifier reads no frame bytes and allocates or copies no buffers.
	// relay-codec-report.js checks disposal after the initial event and before
	// a queued summary can emit. Completed callbacks still release their timer
	// handles. Only this graph changes: cold timer bookkeeping and boolean
	// branches, with no frame byte access or copy.
	// Re-pinned for readFdLimits skipping diagnostic reports on Windows.
	// This cold-start platform check reads no frame bytes and allocates or
	// copies no payload buffers.
	// Re-pinned with the ingress seal above for diagnosticError's one-read
	// projection in diagnostic.js and the direct ADAPTER-ERR-RECOVER-HOOK entry
	// in error-registry.js, same drift and same reason: error reporting only,
	// no frame byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned for the direct ADAPTER-ERR-MESSAGE-WORK entry in
	// error-registry.js and the WS_RESUME_OFFSETS connection slot in
	// utils/ws-symbols.js: one frozen registry record, one symbol declaration
	// and one more CONNECTION_SLOTS element. Error reporting and per-connection
	// bookkeeping only; no frame byte is read, allocated or copied, and no copy
	// primitive entered.
	// Re-pinned for three modules of this graph, each of which moves the digest
	// on its own and which together account for all of the drift:
	// - utils/attribution.js: the refusal messages describe a rejected id, and
	//   an unknown field name, by type and length (plus, for an id, the index
	//   of its first disallowed character: one String#search) instead of
	//   quoting a truncated copy, and the per-field check calls the existing
	//   isValidAttributionId, the same test the inline expression made. The
	//   check runs at open for each field the attribution hook returns; the
	//   message building runs only when a field is refused.
	// - utils/unsubscribe-hook.js: the failure report carries
	//   privateValueMetadata(topic, 'topic') from observability-privacy.js,
	//   already in this graph through platform.js, instead of the raw topic.
	//   Runs only when the app's unsubscribe hook throws or rejects.
	// - utils/body-limits.js: the exported serializeBodyLimits, the build-time
	//   JSON string helper whose comment-terminator escape is recorded further
	//   up, is removed.
	// Diagnostic text and a removed build helper; no frame byte is read,
	// allocated or copied, and no copy primitive entered.
	// Publish jitter adds one bounded numeric field to the existing envelope.
	// The send path passes the same serialized payload through fan-out.
	// The delivery gate carries a recovery flag through deferred close dispatch.
	// This dependency changes no frame source, copy, or fan-out call.
	// The platform closure includes observed subscription teardown and native close tracking.
	// The subscription module settles plugin authorization and retains the withdrawal state of the original attempt.
	// Game fanout chooses its existing JSON envelope when compact encoding exceeds its budget.
	// Platform reaches verified forwarding hops, game fallback, and the upgrade-data filter.
	// Platform and ingress share the bounded bind-target checks and the reason-aware pressure counters.
	// Relay frame size admission now precedes ordinal allocation and the ring/postMessage split.
	// The platform pressure helper counts genuine refusals and leaves metric emission at its registered site.
	// Shared cohort admission at capacity checks one idle topic and can reuse the logical JSON envelope.
	// Game delivery prepares the room envelope and negotiated payload before sequencing.
	// Policy-deferred publications retain serialized bytes separately from codec input and egress admission.
	// The platform closure includes bounded reporting for socket and pressure errors.
	// The integrated platform includes per-room fallback and the validated native subscribe facade.
	// Re-pinned for utils/ws-symbols.js: close accounting releases before guarded
	// removal-listener callbacks, and observeSubscriptionRemovals /
	// isSubscriptionSettled expose the per-socket observer without touching frame
	// bytes or adding any copy primitive.
	// Re-pinned for utils/subscribe-policy.js: exceedsSubscriptionCap gains an
	// optional adding count with finite non-negative validation for mid-batch
	// cap checks. Scalar arithmetic only; no frame byte is read or copied.
	// Re-pinned for utils/subscription-topics.js and utils/ws-symbols.js:
	// isValidSubscriptionTopic exempts registered plugin prefixes from the
	// 256-unit whole-string cap (applying it to the non-nested base topic),
	// guardSocketSubscribe wraps own-method sockets once via WeakSet, and
	// trackedSubscribe rejects settled registries. String validation and
	// method capture only; no frame byte is read or copied.
	// Re-pinned for error-registry.js and handler/pressure-metrics.js: adds
	// ADAPTER-ERR-PRESSURE-SAMPLE and guards process.memoryUsage() / tick
	// failures with v8.getHeapStatistics() scalar fallback and rate-limited
	// diagnostics. No frame byte is read, allocated, or copied.
	// Re-pinned for handler/ingress.js and utils/parse.js: bindIngress stores
	// the JSON-reparsed target approved by bind() and ignores native callable
	// .bind, and parse_as_bytes rejects empty/bare-suffix inputs. Control-path
	// JSON copy and cold-start string parsing only; no frame byte is read or
	// copied.
	// Re-pinned for handler/state.js, handler/platform.js, and
	// handler/game-ingress.js: gameFanoutSockets tracks sockets holding
	// game.fanout:1 so publishGameToRoom scans only compact peers when they are
	// at most half of wsConnections and falls back to a single-walk JSON target
	// scratch (re-checking live wsConnections/subscriptions on delivery)
	// otherwise, deferring compact encoding until a room recipient needs it
	// (before seq stamping). Socket/Set references only; no frame byte copy
	// primitive entered.
	// Re-pinned for utils/ws-symbols.js and utils/trusted-proxies.js:
	// RESERVED_UPGRADE_DATA_KEYS frozen array with private lookup Set skips
	// native WebSocket method names in copyUpgradeUserData, and
	// normalizeXffEntry strips valid :port/brackets while short XFF chains walk
	// right-to-left under TRUSTED_PROXIES. Upgrade keys and header strings only;
	// no frame byte is read, allocated, or copied.
	// Re-pinned for wire-value.js, diagnostic.js, error-registry.js,
	// utils/hook-failure-diagnostic.js, and handler/subscribe-hooks.js
	// (handler/resume-buffer.js is outside this graph): guards TAG_INT
	// safe-integer overflow on encode/decode and routes subscribe/resume hook
	// failures through the bounded operational diagnostic projection. Scalar
	// checks and diagnostic text only; no frame byte is read, allocated, or
	// copied.
	// Re-pinned for shared binary topic cap, bounded idle-slot reclamation, and
	// diagnostic privacy updates: handler/platform.js skips unsubscribed shared
	// topics and refreshes occupied entries at capacity,
	// handler/shared-wire-id.js adds bounded 16-slot JS-first reclamation and a
	// contained 60 s full-registry reporter, error-registry.js adds
	// ADAPTER-ERR-SHARED-TOPICS-FULL and ADAPTER-ERR-GROUP-ASYNC-ON-JOIN and
	// updated sources, diagnostic.js sets dataClass on stripped console copies,
	// utils/metrics.js projects console errors, utils/attribution.js adds
	// WeakMap-tagged per-kind 60 s throttling, and utils/unsubscribe-hook.js,
	// utils/delivery-authorization.js, utils/hook-failure-diagnostic.js,
	// handler/pressure-metrics.js, and handler/subscribe-hooks.js mark
	// application error records. Bookkeeping and cold diagnostics only; no
	// frame byte is read, allocated, or copied.
	// Re-pinned for bounded relay continuity, observer membership checks, and
	// control-callback error metadata across handler/platform.js,
	// handler/relay.js, handler/seq-bound.js, handler/state.js,
	// handler/subscribe-hooks.js, relay-ring.js, utils/relay-streams.js,
	// utils/seq-bound.js, utils/subscribe-policy.js, and error-registry.js:
	// caps originStreams/retiredStreams at 4096 entries with retired stream
	// generations and enforces confirmed base membership on observer topics.
	// Map bookkeeping and policy checks only; no frame byte is read or copied.
	// Re-pinned for handler/config.js switching its native import specifier from
	// uWebSockets.js to the verified package-local loader
	// svelte-adapter-uws/internal/native. Import specifier only; no frame byte
	// is read, allocated, or copied.
	// Re-pinned for utils/ws-symbols.js (reached via utils.js): adds
	// waitForPendingSubscribe and internal flushPendingSubscribeWaiters to
	// expose a shared settlement Promise per in-flight subscribe entry, flushed
	// on grant, final unwind, or socket close. Subscription-control bookkeeping
	// only; no frame byte is read, allocated, or copied.
	// Re-pinned for pressure isolation and delivery-queue conformance: handler/state.js adds scalar counters
	// (`excessSubscriptions`, `leaseSaturationWindowSum`, `leaseSaturationTick`)
	// and `pressureSnapshot.stale`, handler/pressure-metrics.js + utils/os-pressure.js
	// retain last valid OS/RSS samples on transient read failure (treating
	// EOPNOTSUPP/ENOTSUP as confirmed absence) and size per-connection grants
	// with Math.max(subRatio, subs.size), handler/platform.js exposes `stale` on
	// introspect().pressure, utils/caps.js + utils/ws-symbols.js + wire.js add
	// O(1) scalar excess/saturation bounds (with finite-positive granted guard),
	// and utils/delivery-authorization.js throws closedSocketError() without
	// invoking ws.send() on closed sockets. Scalar bookkeeping and closed-socket
	// guards only; no frame byte is read, allocated, or copied.
	// Re-pinned for smooth eviction observability (reached via utils.js ->
	// utils/metrics.js -> observability-manifest.js and metric-profile.js):
	// adds optional smooth_commands_evicted_total, its queue label domain,
	// METRIC_SOURCE_GROUPS.smooth (frozen literals), and resolveMirroredRegistry
	// WeakMap lookup in utils/metrics.js. Off every frame path; no frame byte
	// is read, allocated, or copied.
	// Re-pinned for runtime metrics registration and backpressure-safe close
	// delivery: utils/metrics.js adds validateMetricsRegistry and
	// createPreAttachCounter, handler/state.js adds activeMetricsRegistry and
	// setMetricsHandler slots on counters, handler/metrics-snapshot.js reads
	// activeMetricsRegistry, handler/platform.js exposes setMetrics(registry) and
	// reads activeMetricsRegistry on get metrics, and handler/control-egress.js
	// short-circuits with CONTROL_GONE when isClosePending(ws) from
	// utils/close-frame.js is true (WeakMap lookup + bounded drain timer on
	// closing sockets only). No publish/fan-out byte path changed, no frame byte
	// is read, allocated, or copied, and no copy primitive entered.
	// Re-pinned for pending-close guards (handler/platform.js skips
	// pending-close sockets in shared-topic promotion and aborts async subscribe
	// landings, handler/cohort.js and utils/subscription-topics.js guard cohort
	// subscribes, utils/delivery-authorization.js adds isClosePending guards and
	// cancelPending, utils/close-frame.js snapshots <=123-byte close reasons via
	// TextDecoder with ignoreBOM and preserves recovery attribution on deadline
	// escalation) and atomic runtime metrics (utils/metrics.js
	// beginMetricRegistration + {} unlabelled flush, handler/pressure-metrics.js
	// setOsPressureSources). Control/registration paths only; no publish/fan-out
	// byte path changed, no frame byte is copied.
	// Re-pinned for committed relay admission via onCommit across publish, batch,
	// publishBatched, publishWire, publishWireBatch, and relayCoalesced,
	// error-isolated batch commit reporting, read-only RingWriter.canWrite(),
	// deferred-commit batch stream ordinals in utils/relay-streams.js and
	// ring/frame-ceiling checks in handler/relay.js, deliverReceived and
	// internal delegation/deferral invoking captured built-in methods directly
	// without egress charge or wrapper re-interception, isRelay delivery return
	// parity, WeakSet-branded normalized egress options in
	// utils/egress-account.js, and prefix subscribe gates with rewritten-topic
	// and post-await settled-socket guards in utils/ws-symbols.js,
	// utils/subscribe-policy.js, handler/subscribe-hooks.js, and
	// handler/platform.js. Callback references, scalar flags, WeakSet tags, and
	// control strings only; no frame byte is read, allocated, or copied, and no
	// copy primitive entered.
	// Programmatic subscribe checks the settled registry around authorization.
	// Aborting touches socket metadata and the pending token without reading,
	// allocating or copying frame bytes.
	// Unmatched topics skip the prefix callback and its settlement check.
	// Commit hooks request an ordered flush and report the existing transport's
	// write result. The stream transaction walks keys only as it evicts them.
	// Both changes reuse the existing envelope and ring frame encoding.
	// Shared diagnostics now bound provider exceptions and select stable console IDs.
	// The updated paths handle error text and leave the frame-copy boundary intact.
	// Subscribe authorization passes original topic strings as hook metadata.
	// This shares existing strings and leaves frame bytes and admission unchanged.
	// Re-pinned for close-frame.js preserving explicit server close intent at
	// the drain deadline. Only the synchronous close hook encodes the bounded
	// reason (<=123 bytes). The frame I/O paths are unchanged.
	// Re-pinned after removing the shared-topic registry reorder on existing
	// publishes. Admission still rotates occupied slots. Frame I/O is unchanged.
	// Observer checks combine the existing grant set with a hook capability
	// and pass an authorization-only flag. Frame byte handling is unchanged.
	// Re-pinned for requestTopic attaching the application topic to its
	// delivery descriptor. The request frame serialization and copies are unchanged.
	// The shared metrics helpers register and detach scoped writers using Maps
	// and registry references. This bookkeeping carries names and numbers only.
	// Re-pinned for relay refusal diagnostic and metric HELP wording in
	// error-registry.js, runtime/index.js, handler.js and observability-manifest.js.
	// String literals only; no frame byte is read, allocated, or copied.
	// Re-pinned for attemptTrackedSubscribe and shared pending-close WeakMap
	// lookup in ws-symbols.js and close-frame.js. Subscription metadata and
	// reason strings only; no frame byte is read, allocated, or copied.
	// Re-pinned for seq.epoch:1 replay generation tokens: platform carries
	// optional uint32 epoch metadata across publish, relay, resume capture,
	// shared cohorts, and wire fan-out, and skips close-pending sockets and
	// uses ws.isSubscribed on mixed-capability JSON fan-out; no extra
	// frame-byte copy entered. Also simplified the mixed-epoch capability
	// gate in publishGameToRoom to capCounts.has(REPLAY_GENERATION_CAP)
	// (no byte-owning change).
	// Re-pinned for close-frame.js trusted setup-failure dispatch, own-end
	// guard registration, fail-fast proto.end check, and shared globalThis
	// zero-pending count guards (plus state.js failedOpenPendingCloses Set):
	// scalar/Set bookkeeping and conditional WeakMap reads only; frame byte
	// and copy paths are unchanged.
	// Re-pinned for inlining the ordinary JSON-only publishGame fast path
	// (when neither game.fanout:1 nor seq.epoch:1 is active) and relocating
	// publishGameToRoom below platform; no extra frame-byte copy entered.
	// Re-pinned for delivery-authorization empty-buffer drain continuation,
	// deferred receipt/fallback handling, and unconditional wire-id announce
	// retirement in ensureWireId (wire-state.js / platform.js); no extra
	// frame-byte copy entered.
	// Re-pinned for lazy stateless JSON envelope construction when the JSON
	// cohort is empty (direct sharedJsonCohortRefs, sharedCohortRefs
	// reclamation occupancy, closed-socket wire-state detachment sentinel,
	// settled-registry cohort guard, hasPoisonedWireCap, all-capable
	// non-shared walks, and per-lane stateless batch pre-pass); no extra
	// frame-byte copy entered.
	// Re-pinned for pure 8-byte isControlFramePrefix helper in wire.js
	// (read-only scalar byte comparisons; no frame byte is allocated or copied).
	// Re-pinned for canonical 8-byte ByteReader/ByteWriter varint bounds in
	// wire.js, MAX_PENDING_RESUMES_PER_CONNECTION / WS_PENDING_RESUMES /
	// exceedsPendingResumeCap in shared utils, and WeakMap label caching in
	// utils/metrics.js; scalar/Map bookkeeping only, no frame byte is copied.
	// Re-pinned for bumpOutUserData reuse, guarded assert() context allocations,
	// cached 4-string sharedTopics cohort entries, and empty JSON cohort publish
	// skip when sharedJsonCohortRefs === 0; no extra frame-byte copy entered.
	// Re-pinned for optional cap parameter on wireIdAnnounce in wire.js and
	// resumedFrame(ref) helper in resume-authorization.js (control-frame JSON
	// string serialization only; no binary frame byte copied).
	// Re-pinned for stateful wire.canEncode decline fast-path, parity-partitioned
	// shared wire ids, WIRE_FLAG_NO_SEQ, binaryFrameChargeBytes seq===0 adjustment,
	// and bumpInUserData; zero extra payload copies.
	// Re-pinned for lazy stateful JSON envelope materialization, two-level
	// envelope-cache.js (cap 4096), and wire-value v2 ByteReader helpers;
	// zero extra frame-byte copies entered.
	// Re-pinned for utils/address.js, utils/origin.js, handler/config.js, and
	// handler/relay.js + relay-ring.js updates (reached transitively); zero extra
	// payload copies on WebSocket publish or ingress paths.
	// Re-pinned for zero-clone publishWireBatch exclusion pass, 0x05 binary
	// clock-sync helpers in wire.js, and binary control-egress forwarding;
	// zero extra frame-byte copies entered.
	// Re-pinned for O(1) publishBatched fast path, prefix-registered
	// sharedTopics enrollment, hook-boundary user-hook isolation, and origin.js
	// wildcard auth check; zero extra payload copies on publish or ingress.
	// Re-pinned for ws-symbols.js closed/settled-socket guards in closeEnrolment
	// and authorizeDerivedSubscribe (reached transitively); zero extra copies.
	// Re-pinned for this graph's root and the modules it imports directly:
	// unsubscribe-time retirement of evicted per-connection ids and lazily built
	// batch.hoist:1 JSON batch envelopes in publishBatched; wire-id-batch and
	// wire-id-retire announcements, the per-connection announced-id LRU and
	// eager sharedTopics pruning in handler/cohort.js, with shared-wire-id.js
	// release returning the reclaimed id; the hoisted-batch describe() in
	// utils/delivery-authorization.js; and the control-frame string builders in
	// wire.js. utils/origin.js (raw allowlist validation) and ws-symbols.js (one
	// Symbol.for slot) move it through utils.js. Map bookkeeping and JSON string
	// frames only; no binary frame byte is read, allocated or copied, and no
	// copy primitive entered.
	// utils/address.js (canonicalizeAddress, string parsing only) moves it too, through utils.js.
	// The once-per-call serialization decision in platform.js and wire-fanout.js and the unserializable-fallback report in error-registry.js and utils/relay-codec-report.js move it where they are in this graph; JSON string work only, no frame byte is copied.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	platform: 'e37ff3fda766ef90e60487b80c0d1df1cc2a38ca167c1d6532ea89cda52e47ed',
	// Re-pinned with the batch one-read rule: deliverStatefulWireBatch takes the
	// payloads the batch already read (`io.datas`) instead of reaching back into
	// the caller's entry objects for `.data`. Same count of encodes and writes,
	// same buffers; the drift is which array the payload comes out of, and no
	// copy primitive entered the body.
	// Re-pinned with the ingress and platform seals above, same drift, same
	// review: the manifest data literals reached through utils.js.
	// Re-pinned again with those seals for the pending-subscribe budget - the
	// same utils/ws-symbols.js counter statements, utils/subscribe-policy.js
	// predicate, and utils/caps.js constant reached through utils.js; nothing
	// in this graph's own modules changed, and no copy primitive entered.
	// Re-pinned again with the other two seals for that budget's review
	// repairs - the derived lane's pre-enrolment check and the predicate's
	// count guard, both in the same shared utils modules. Nothing in this
	// graph's own modules changed, and no copy primitive entered.
	// Re-pinned with the ingress seal for the per-entry batch seq: the only
	// drift in this graph is utils/epoch.js reached through utils.js -
	// throwInvalidSeq, a cold throw-only helper, and stampSeq's numeric
	// refusal arm calling it instead of throwing inline. Nothing in this
	// graph's own modules changed, and no copy primitive entered.
	// Re-pinned with the ingress seal for the publish-lane one-read capture:
	// the only drift in this graph is utils/epoch.js's stampSeqValue and the
	// stampSeq delegation, reached through utils.js. Nothing in this graph's
	// own modules changed, and no copy primitive entered.
	// Re-pinned with the ingress seal for the bounded seq registries: the
	// only drift in this graph is utils/epoch.js's cold new-topic arm and
	// optional bound parameter, reached through utils.js; callers here pass
	// no bound. Nothing in this graph's own modules changed, and no copy
	// primitive entered.
	// Re-pinned for the console failure index. The drift reaches this graph
	// only through utils.js's re-exports: utils/pressure.js,
	// utils/upgrade-admission.js, utils/metrics.js and utils/fd-limit.js each
	// print an existing failure through the error registry instead of a
	// literal (which also pulls error-registry.js and its new entries into the
	// graph), and the fd advisory's subject moved ahead of its numbers. All
	// cold, once-per-condition log paths. Nothing in this graph's own modules
	// changed, and no copy primitive entered.
	// Diagnostic reporting reaches this graph through the utils exports.
	// error-registry.js contributes id constants and frozen entry structure;
	// its prose strings are masked. diagnostic.js contributes the local binding
	// for formatted text, last-resort console paths, and Object.freeze(record)
	// before handing the record to an external sink. These operate on diagnostic
	// records and strings, with no frame byte read, allocation or copy.
	// Re-pinned with the ingress and platform seals above for the close-settled
	// subscription registry, same drift and same reason: utils/ws-symbols.js is in
	// this graph too, and gains a module-level `new WeakSet()`, three membership
	// comparisons guarding the existing accounting deltas, one `instanceof Set`
	// shape guard, and one `add` storing a reference to the subscription registry.
	// The fan-out path itself is untouched; these run on subscribe, unsubscribe
	// and close. No byte is read, allocated or copied, and no copy primitive
	// entered.
	// Re-pinned again with the two seals above for the same registry moved to a
	// shared slot - same one-file drift, same operands, still nothing on the
	// fan-out path and no copy primitive.
	// Re-pinned with the ingress and platform seals above for the
	// request-rejection transmission detail: the drift in THIS graph is
	// error-registry.js structure only - the shared detail constant and the two request entries' sources
	// arrays gain an element, an array node being structure even with its
	// string masked. Data literals off every fan-out path; no byte is read,
	// allocated or copied, and no copy primitive entered.
	// Re-pinned with the ingress and platform seals above for the composed
	// emitter record-construction guard, same drift and same reason: the
	// guard and its adapterConsoleLine import in
	// utils/operational-diagnostic.js, and the record-shape entry sources
	// array gaining that emission site. Cold failure path and data literals;
	// no byte is read, allocated or copied, and no copy primitive entered
	// the graph.
	// Re-pinned with the ingress and platform seals above for the
	// config-intake null folds, same drift and same reason: the
	// null-section fold at the top of createUpgradeAdmission and the
	// explicit null-skipping threshold merge in resolvePressureThresholds.
	// Configuration-time scalar reads; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	// Re-pinned with the ingress and platform seals above for the
	// attribution slot install, same drift and same reason: the
	// WS_ATTRIBUTION `Symbol.for` declaration in utils/ws-symbols.js and
	// the attribution refusal's id constant plus frozen entry in
	// error-registry.js (structure by design, sentences masked). The
	// admission byte counters live in utils/message-admission.js, outside
	// this graph. Data declarations off every frame path; no byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the publish-egress charge, whose drift reaches this graph
	// only through utils.js exactly as it reaches the ingress graph: the
	// pressure entries' additive deliveriesPerSec field, the exported
	// attribution id-rule predicate, one manifest signal with its label
	// domain, and two error-registry entries (structure; prose masked).
	// Nothing in this graph's own modules changed, and no copy primitive
	// entered.
	//
	// Re-pinned for the same two error-registry entries naming every
	// module that emits them: each `sources` array gains the dev plugin and the
	// harness beside the production wiring. Frozen string arrays in entries this
	// graph already carried, read by the reference generator and by nothing on
	// any frame path. Nothing in this graph's own modules changed, no byte is
	// read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the same eviction work, which reaches this graph only
	// through the shared modules: the manifest gains one counter declaration
	// with its scope label domain, error-registry.js gains a sentence about what
	// the dev surface reports, and state.js gains one null hook slot. Frozen data
	// and one property; nothing in this graph's own modules changed, nothing on any
	// frame path executes differently, and no copy primitive entered.
	//
	// Re-pinned for the same manifest label-domain addition as the graphs
	// above, reached the same way - observability-manifest.js through utils.js
	// -> utils/metrics.js. One string inside an existing frozen enum; data
	// only, no statement added, nothing executing differently on any frame
	// path, no byte read, allocated or copied, no copy primitive entered.
	//
	// Re-pinned for the egress eviction entry. The drift in all three graphs is
	// error-registry.js alone, reached through utils.js: one id
	// constant added and one frozen entry object added, plus one string
	// appended to an existing frozen `sources` array. Structure, which is
	// sealed by design, while the entries' sentences stay masked.
	//
	// This is the THIRD of the three seals one registry edit moves. Re-pinning
	// the first two and reading a green targeted run is how the previous two
	// were missed; only a full run reports all three.
	// No statement executes on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered any graph.
	// Re-pinned for the refusal Retry-After backoff, the same
	// utils/upgrade-admission.js drift the ingress and platform seals record:
	// jitterRetryAfter with its band floor, the exported default base, and
	// the delegating room method; the header writes themselves live in
	// handler.js and testing.js, outside every sealed graph. No frame path,
	// no bytes, no copy primitive.
	// Re-pinned for the opaque-epoch domain change: utils/epoch.js is reached
	// through this graph too, and now latches `randomU32()` instead of
	// `wallEpoch()`. The epoch is a subscribe/ack field off every byte-owning
	// path - no frame path, no bytes, no copy primitive. Carries the prior
	// boot-warmup error-registry entry drift.
	// Re-pinned for the replenish backlog report: runtime/wire.js (this
	// graph's fan-out root imports buildBinaryFrame from it) gains
	// requestNFrame's optional `queued` serialization arm (a client-to-server
	// control-frame builder, called on no server frame path) and the pure
	// leaseReportedSaturation helper - integer-only comparisons and one
	// division. No byte is read, allocated or copied, and no copy primitive
	// entered the graph.
	// Re-pinned for the memory-wall basis: the drift in this graph is the
	// observability manifest's heap_used_ratio help string (reached through
	// utils.js -> utils/metrics.js), rewritten for the new measured quantity.
	// A data literal off every frame path; no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	// Re-pinned for the relay-gap resync marker's registry entry, the same
	// drift the ingress and platform notes record: error-registry.js alone,
	// reached through utils.js - one string appended to the relay-gap entry's
	// frozen `sources` array (structure; the rewritten sentences stay masked
	// as prose). The signal walk lives in handler/lifecycle.js, outside every
	// sealed graph. Data only, off every frame path; no byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the topic epoch override, the same utils/epoch.js drift
	// the ingress note details (the bounded override map, its read, its
	// recency-evicting install, the reset), reached through utils.js. Acks,
	// resume compares, and the confirmed-gap drain are the only executions;
	// none is a frame path. No byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned for the auditor's settled-registry count, the third graph
	// utils/ws-symbols.js reaches through utils.js and the same one exported
	// predicate as the platform and ingress seals: a WeakSet membership read
	// behind an `instanceof` guard, called from the consistency auditor's
	// snapshot walk and from nowhere on a fan-out path. No byte is read,
	// allocated or copied, and no copy primitive entered the graph.
	// Re-pinned for the seq option table, the same utils/epoch.js drift as the
	// ingress and platform seals reached through utils.js: stampSeqValue's
	// null and refusal arms plus the cold explicitSeqValue and resolveEntrySeq
	// helpers. Nothing in this graph's own fan-out modules changed, nothing on
	// a fan-out path executes differently, no byte is read, allocated or
	// copied, and no copy primitive entered the graph.
	//
	// Re-pinned again for the table's cluster-gate arms, reached the same way
	// as in the sibling seals: null accepted beside false, a positive bigint
	// beside a positive number, the batch options refusing both explicit
	// spellings. Comparisons and cold throws on values already held; no byte
	// is read, allocated or copied, and no copy primitive entered the graph.
	//
	// Re-pinned for the recover predicates and the send-lane seq resolver,
	// the same cold utils/subscribe-policy.js and utils/epoch.js additions as
	// the sibling seals, reached through utils.js; nothing in this graph's
	// own fan-out modules changed, and no copy primitive entered.
	//
	// Re-pinned for the app-driven topic epoch mint, the same cold
	// utils/epoch.js addition as the sibling seals; nothing in this graph's
	// own fan-out modules changed, and no copy primitive entered.
	//
	// Re-pinned for the safe-integer seq range, the same cold utils/epoch.js
	// change as the sibling seals (a throw-only helper and the range
	// predicate); nothing in this graph's own fan-out modules changed, and no
	// copy primitive entered.
	//
	// Re-pinned for the batch entry position on a seq refusal, again the same
	// cold utils/epoch.js change as the siblings: resolveEntrySeq wraps the
	// shared table so a refusal names the entry index. Nothing in this graph's
	// own fan-out modules changed, and no copy primitive entered.
	//
	// Re-pinned for the content-disposition filename builder moving into
	// utils/static-headers.js with a widened strip. Static index path only;
	// nothing in this graph's own fan-out modules changed, and no copy
	// primitive entered.
	//
	// Re-pinned for the seq value check before egress admission, again the
	// same cold utils/epoch.js addition as the siblings: assertStampableSeq,
	// which returns for the counter spellings and otherwise delegates to the
	// stamp's own table. Nothing in this graph's own fan-out modules changed,
	// and no copy primitive entered.
	//
	// Re-pinned for the four metric help strings, the same
	// observability-manifest.js literal edit as the sibling seals. Nothing in
	// this graph's own fan-out modules changed, and no copy primitive entered.
	//
	// Re-pinned for the per-connection slot declaration, reached through
	// utils.js -> utils/ws-symbols.js: a frozen list of the slot keys and two
	// helpers that write a slot with `Object.defineProperty` instead of an
	// assignment, so the write cannot be taken by an accessor on the prototype
	// chain. The module-eval global registries publish through the same helper.
	// The writes are per connection and per process, never per frame; no
	// statement executes differently on any frame path, no byte is read,
	// allocated or copied, and no copy primitive entered this graph.
	//
	// Re-pinned for the subscription-accounting sink reporting its own takeover:
	// the installer now says whether it displaced a different sink and the
	// handler reports that through the operational channel, plus the registry
	// entry that names it. A boolean return, one branch at module evaluation and
	// frozen literal data. No statement executes differently on any frame path,
	// no byte is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the ephemeral-port cluster refusal: a stable error id and its
	// registry entry, which every sealed graph reaches through the error registry.
	// Frozen literal data plus one boot-time comparison in the primary, before any
	// worker spawns. No statement executes differently on any frame path, no byte
	// is read, allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the two lost-watch error ids, the same drift and the same
	// reach as the ingress and platform digests: two id constants and their two
	// registry entries through utils.js -> utils/metrics.js -> error-registry.js,
	// frozen literal data, and nothing from the watcher or ledger code inside any
	// sealed graph. Reverting only error-registry.js restores all three digests.
	//
	// Re-pinned for the control-egress budget. This graph reaches exactly the
	// one module the ingress digest does - utils/ws-symbols.js through utils.js,
	// for a `WS_CONTROL_BUDGET` symbol and its CONNECTION_SLOTS entry - and
	// nothing else: wire-fanout.js imports only wire.js and utils.js, so neither
	// handler/control-egress.js nor handler/subscribe-hooks.js is reachable from
	// here. A symbol and an array entry. No statement executes differently on
	// any frame path, no byte is read, allocated or copied, and no copy
	// primitive entered. The budget's error id and registry entry ride the same
	// change, reaching this graph as frozen literal data through utils/metrics.js.
	//
	// Re-pinned with the platform digest for the control budget reaching the
	// shared answer paths, and measured the same way: reverting the same seven
	// files together (handler/ingress.js, handler/control-egress.js,
	// handler/game-ingress.js, handler/wire-state.js, handler/cohort.js,
	// handler.js, utils/byte-budget.js) returns this digest to its previous
	// value, while no one of them alone does and neither does wire-state.js +
	// cohort.js as a pair; utils/ws-symbols.js moves it nowhere at all. So this
	// graph reaches at least two of the seven through utils.js, and the change
	// it sees is the one described on the platform digest: denials and wire-id
	// announces sent through the budgeted control sender. The fan-out core
	// itself and this graph's root module are untouched. No byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the subscription cap in utils/caps.js, reached through
	// utils.js like the other two graphs: one frozen number constant, 1_000_000
	// to 65_536, literal content only. Nothing executes differently on any
	// fan-out path, no byte is read, allocated or copied, and no copy primitive
	// entered.
	//
	// Re-pinned for the unsubscribe-hook registry entry, reached through
	// utils.js -> utils/metrics.js -> error-registry.js like the ingress and
	// platform graphs: one id constant and one frozen prose entry, literal
	// content only. Measured: with error-registry.js alone reverted (and the
	// other two pins set to that state) this digest and both others hold at
	// their previous values; with platform.js alone reverted this digest reads
	// the value below - so the hook helper and the call sites that changed do
	// not reach this graph. Nothing executes differently on any fan-out path,
	// no byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned for the envelope-shape predicate, which reaches all three of
	// these graphs through utils.js -> utils/subscribe-policy.js: one added
	// function declaration, three comparisons, and no call site inside any of
	// them (the demux sites that call it are in handler.js, testing.js and
	// vite.js, none of which these graphs import). Measured: with
	// subscribe-policy.js alone reverted, and the three surfaces still calling
	// it, every one of these digests holds at its previous value. Nothing
	// executes differently on any frame path, no byte is read, allocated or
	// copied, and no copy primitive entered.
	//
	// Re-pinned for the request-framing rule. The drift reaches this graph
	// through utils.js, which re-exports utils/upgrade-admission.js, which
	// imports utils/request-headers.js: two added exported functions
	// (framingRefusal, isFramingHeader), a string constant and a digit RegExp
	// beside them, a local on collectRequestHeaders and one statement added
	// inside its per-header walk, and a rewritten tail that answers a framing
	// header ahead of any other repeat. One string was also added to the
	// upgrade_rejected_total reason enum in observability-manifest.js, which this
	// graph reaches as declaration data. The collector's one caller in this graph
	// takes a header snapshot for the waiting room and discards what it answers:
	// the added tail runs there and nothing acts on it, and the added walk
	// statement runs only for a header sent twice. No byte path in these modules
	// moved, and no copy primitive entered the body.
	//
	// Re-pinned for the lifecycle hook entries. The whole drift in this graph is
	// error-registry.js: three added ids (OPEN_HOOK, DRAIN_HOOK, CLOSE_HOOK) and
	// three frozen registry entries beside them - string and null literals,
	// data only. utils/hook-boundary.js, which gained the boundary functions,
	// is not in these graphs: only handler.js, testing.js, vite.js and
	// message-admission.js import it. Measured: with error-registry.js alone reverted, every one of
	// these digests holds at its previous value. Nothing executes differently
	// on any frame path, no byte is read, allocated or copied, and no copy
	// primitive entered.
	//
	// Re-pinned for the unserializable sendCoalesced entry. error-registry.js
	// gained one frozen entry and its id - data only, reached through utils.js;
	// this graph imports neither handler/subscribe-hooks.js nor handler/platform.js.
	// No byte is read, allocated or copied on any frame path that was not before,
	// and no copy primitive entered.
	//
	// Re-pinned for the diagnostic length cut. diagnostic-format.js,
	// reached through the registry and diagnostic modules, adds one
	// .trimEnd() on the message string normalizeDiagnosticMessage has already
	// cut to 512 characters. Diagnostic text only: no frame byte is read,
	// allocated or copied, and no copy primitive entered.
	//
	// Re-pinned for the transport label table. transport-metrics.js, reached
	// through the observability manifest, exports one frozen object that
	// names the label arrays it already declared. Declaration data only: no
	// statement runs on any frame path, no byte is read, allocated or copied,
	// and no copy primitive entered.
	//
	// Re-pinned for the envelope data guard. utils/epoch.js gains envelopeData,
	// which is the JSON.stringify both builders already made plus a typeof
	// check on its result, and completeEnvelope, completeGameEnvelope and the
	// send lanes in handler/platform.js call it. Measured before/after on
	// completeEnvelope: within run noise on every shape. No byte is read,
	// allocated or copied that was not before, and no copy primitive entered.
	//
	// Re-pinned for the per-platform cohort slots. utils/ws-symbols.js replaces
	// the process-wide cohort hook with WS_COHORT_JOIN / WS_COHORT_LEAVE, read off
	// the connection's platform; handler/platform.js defines both slots, and
	// handler.js loses the import-time install and empties a closed connection's
	// cohort set once released. Membership routing only; no bytes are read, copied
	// or written differently.
	//
	// Re-pinned for the WebSocket handshake rule. utils/ws-handshake.js is new and
	// reads the handshake's header lines in one walk; handler/http-helpers.js gains
	// the 400/426 refusal writer and observability-manifest.js the
	// malformed_handshake reason. Header reads and a refusal status only; no
	// request or frame bytes are copied or written differently.
	//
	// Re-pinned for the send-gate ramp. wire.js scales the heap arm of
	// leaseGrantSize by (1 - ratio) / (1 - HEAP_KNEE) above the knee instead of
	// 1 - ratio, and its documentation says why the knee sits below the MEMORY
	// threshold. Window arithmetic only; no bytes are copied or written differently.
	//
	// Re-pinned for the private upgrade carry. utils/request-id.js adds the
	// CARRY_REQUEST_ID / CARRY_TRACE_CONTEXT Symbols, utils/connection-permit.js
	// carries the permit on a Symbol of its own and drops its fallback keys,
	// upgrade-admission.js loses the string permit key, and handler.js promotes the
	// carried values from the Symbols. Key names only; no bytes are copied or
	// written differently.
	//
	// Re-pinned for the Host check. utils/origin.js gains originFromHeaders and
	// OriginHeaderError, which build the request origin from header values and
	// refuse a host, port or scheme that cannot be part of one, and
	// refusedHeaderSetting, which names the setting behind a refused header; it
	// imports invalidHost, a regex test of the host value, from
	// utils/request-target.js. isOriginAllowed merges PORT_HEADER through the same
	// withPort helper and refuses a Host that is not an authority. In the platform
	// graph handler/config.js's get_origin also calls originFromHeaders and warns
	// once about a refused proxy header. Header strings are read and compared
	// only; no bytes are copied or written differently.
	// Re-pinned for the native Uint8Array brand import and guards after
	// stateless, stateful batch and per-entry encode results. References only:
	// valid payloads reach the same builder and sends with no additional copy.
	// The shared backpressure module bounds reentrant coalesced drains.
	// Queue identity checks and continuation state add no binary byte copies.
	// Its shared subscription-state module now reads pending authority;
	// no payload construction, copy, or fan-out write changes.
	// Membership rollback is also reachable through this module's utils barrel.
	// It changes grants and subscription bookkeeping, not frame byte ownership.
	// The shared registry and cold coalesced failure reporter also change this
	// reachable graph; no fan-out backing bytes or copy boundary changed.
	// The ingress graph's shared module drift moves this one too, and
	// wire-fanout.js itself is unchanged: string envelope completion split in
	// utils/epoch.js, metric mirror methods, registry state in a WeakMap,
	// copyUpgradeUserData, retireWireId, and data entries. No fan-out payload is
	// read, allocated or copied.
	// The next.97 graph changes are:
	// - handler/wire-fanout.js: send hands frames to the imported delivery
	//   boundary with io.topic and a parse cache; the stateful batch passes its
	//   per-entry cache.
	// - handler/delivery-authorization.js: one factory call, sealed as
	//   part of this graph and shape-checked by assertDeliveryGateSingleton. Its
	//   counters import makes handler/state.js and divergence-diagnostics.js
	//   reachable without changing their byte ownership.
	// - utils/delivery-authorization.js: independently sealed and copy-checked
	//   below, including payload-size accounting, receipts, deferred overflow
	//   and refusal closes, native send after reset, and idle callbacks after
	//   the outer operation. It retains whole-operation callbacks and their
	//   deciding sockets; the checked socket aliases carry no payload bytes.
	// - utils/backpressure.js: the sampler's optional held-bytes reader.
	// - error-registry.js: the delivery-denied, delivery-failed and invalid TLS
	//   cipher-policy id constants and entry objects. Structure moves the seal;
	//   their masked prose strings do not.
	// The HTTP body bridge and TLS listeners are outside this graph. Every frame
	// still reaches the same reference-only sender; no fan-out copy is added.
	//
	// Re-pinned for the ws adapter legacy prefixes. diagnostic.js gains two
	// exact legacy prefixes and a table of prefix families that legacyRecord
	// walks instead of an if-chain, plus legacyDiagnosticPrefixes, which copies
	// both tables into plain data for the published JSON. Diagnostic parsing
	// only: no frame byte is read, allocated or copied, and no copy primitive
	// entered.
	//
	// Re-pinned for edits that reached shared modules of this graph after the
	// pin above was recorded. Digest moves per module:
	// - diagnostic.js: the legacy-prefix tables recorded in the paragraph above
	//   (that re-pin carried no digest).
	// - observability-manifest.js: one signal help string reworded.
	// - utils/upgrade-admission.js: the waiting-room status-line literal reworded.
	// - utils/origin.js: a forwarded port is tested against its pattern, and the
	//   default port is stripped with endsWith/slice instead of a RegExp.
	// - utils/topic.js: esc() refuses a non-string name with one typeof check.
	// Header and path strings only; no frame byte is read, allocated or copied.
	//
	// Re-pinned for serialize-before-stamp: utils/epoch.js splits
	// completeGameEnvelope into a serialize step and
	// completeSerializedGameEnvelope, which finishes an already-built body. String
	// concatenation only.
	//
	// Re-pinned for error-registry.js: the ADAPTER-ERR-RELAY-CODEC-FAILED entry and
	// the reworded coalesced-unserializable texts. String literals only.
	//
	// Re-pinned for sendCoalesced: utils/backpressure.js adds supersededCoalesced
	// (a WeakMap depth count for a value replaced during its own serialization),
	// CoalescedQueue (a Map subclass with one boolean field), drainCoalescedEntry
	// (the one-entry drain) and a budget parameter on drainCoalesced; caps.js adds
	// one constant. Map operations and counters; no frame byte is read, allocated
	// or copied.
	//
	// Re-pinned for the relay refusal lane: observability-manifest.js adds the
	// coalesced value to the relay_frame_refused_total lane enum. String
	// literals only.
	//
	// Re-pinned for the coalesced-unserializable registry entry: its sources list
	// names src/vite.js, which now emits it, and its message is reworded. String
	// literals only; no frame byte is read, allocated or copied.
	//
	// Re-pinned on a seal that was already stale at b3b8584 (every digest
	// here is computed under this file's current rules): that tree digests
	// to beed9ec8..., not the c645708a... above it. Measured against the
	// 77737b7 tree, the earlier drift in this graph is handler/state.js,
	// utils/epoch.js and utils/pressure.js. Two changes since then move it,
	// each measured alone on the b3b8584 tree: the epoch fallback (to
	// 11002723...) and the name rule (to f87245ac...); together they give the
	// value below.
	// The epoch fallback, through utils.js -> utils/epoch.js: a dropped epoch
	// override advances a counter in a lazily allocated 65536-entry
	// Uint32Array, and topicEpochValue answers a topic whose bucket advanced
	// with a 32-bit mix of the process generation, the bucket and its counter
	// (an FNV-1a pass over the topic name, only once an override was ever
	// dropped). Subscribe acks, resume compares and override installs; never
	// a frame path.
	// The name rule, through utils.js -> utils/topic.js: esc refuses an
	// unpaired surrogate in a topic or event name with one range comparison
	// per character in its existing scan and a cold throw. No frame byte is
	// read, allocated or copied.
	// Re-pinned for readFdLimits skipping diagnostic reports on Windows.
	// This cold-start platform check reads no frame bytes and allocates or
	// copies no payload buffers.
	// Re-pinned with the ingress seal above for diagnosticError's one-read
	// projection in diagnostic.js and the direct ADAPTER-ERR-RECOVER-HOOK entry
	// in error-registry.js, same drift and same reason: error reporting only,
	// no frame byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned for the direct ADAPTER-ERR-MESSAGE-WORK entry in
	// error-registry.js and the WS_RESUME_OFFSETS connection slot in
	// utils/ws-symbols.js: one frozen registry record, one symbol declaration
	// and one more CONNECTION_SLOTS element. Error reporting and per-connection
	// bookkeeping only; no frame byte is read, allocated or copied, and no copy
	// primitive entered.
	// The fan-out graph reaches the same shared envelope formatter. Only the
	// scalar JSON jitter field changed; binary payloads still use the same path.
	// The delivery gate dependency records recovery only during ws.end.
	// The binary send and its backing-buffer references are unchanged.
	// Fanout reaches the shared subscription-removal and socket lifecycle code.
	// The subscription module settles plugin authorization and retains the withdrawal state of the original attempt.
	// Fanout reaches the shared writer and reader that count compact value nodes.
	// Fanout reaches the shared wire counters and the filtered upgrade-data module.
	// The wire fanout graph reaches the updated platform and its bounded ingress admission helpers.
	// The wire fanout graph includes the revised pressure helper used by its platform dependency.
	// The fanout closure includes game preparation and the first-party ingress boundary.
	// Queued wire deliveries preserve the original encoder input and the prepared JSON representation.
	// Fanout shares the application hook failure projection.
	// Native cohort enrollment reaches the captured transport subscribe method.
	// Re-pinned for utils/ws-symbols.js: close accounting releases before guarded
	// removal-listener callbacks, and observeSubscriptionRemovals /
	// isSubscriptionSettled expose the per-socket observer without touching frame
	// bytes or adding any copy primitive.
	// Re-pinned for utils/subscribe-policy.js: exceedsSubscriptionCap gains an
	// optional adding count with finite non-negative validation for mid-batch
	// cap checks. Scalar arithmetic only; no frame byte is read or copied.
	// Re-pinned for utils/subscription-topics.js and utils/ws-symbols.js:
	// isValidSubscriptionTopic exempts registered plugin prefixes from the
	// 256-unit whole-string cap (applying it to the non-nested base topic),
	// guardSocketSubscribe wraps own-method sockets once via WeakSet, and
	// trackedSubscribe rejects settled registries. String validation and
	// method capture only; no frame byte is read or copied.
	// Re-pinned for error-registry.js: adds ADAPTER-ERR-PRESSURE-SAMPLE
	// (handler/pressure-metrics.js is outside this graph). Registry entry
	// structure only; no frame byte is read, allocated, or copied.
	// Re-pinned for utils/parse.js (handler/ingress.js is outside this graph):
	// parse_as_bytes rejects empty and bare-suffix byte strings. Cold-start
	// string parsing only; no frame byte is read or copied.
	// Re-pinned for handler/state.js: adds gameFanoutSockets Set tracking
	// sockets that negotiated game.fanout:1 (handler/platform.js and
	// handler/game-ingress.js are outside this graph). Socket references only;
	// no frame byte is read, allocated, or copied.
	// Re-pinned for utils/ws-symbols.js: RESERVED_UPGRADE_DATA_KEYS frozen array
	// with private lookup Set skips __proto__ and native WebSocket method names
	// in copyUpgradeUserData (utils/trusted-proxies.js is outside this graph).
	// Key lookup only; no frame byte is read, allocated, or copied.
	// Re-pinned for diagnostic.js, error-registry.js, and
	// utils/hook-failure-diagnostic.js (reached via utils.js; wire-value.js is
	// outside this graph): extends consoleSafeHookDiagnostic and bounded
	// hook-failure reporters to subscribe/resume failure events and updates
	// registry source entries. Diagnostic formatting only; no frame byte is
	// read, allocated, or copied.
	// Re-pinned for diagnostic classification and shared registry updates
	// reached via utils.js and delivery-authorization.js:
	// utils/delivery-authorization.js, utils/metrics.js,
	// utils/hook-failure-diagnostic.js, diagnostic.js, and error-registry.js.
	// Cold diagnostics only; no frame byte is read, allocated, or copied.
	// Re-pinned for error-registry.js, handler/state.js, utils/relay-streams.js,
	// and utils/subscribe-policy.js: adds bounded relay stream state maps,
	// observer base-membership checks, and control-callback error metadata.
	// Bookkeeping and policy checks only; no frame byte is read or copied.
	// Re-pinned for utils/ws-symbols.js (reached via utils.js): adds per-topic
	// pending subscribe settlement promises (waitForPendingSubscribe and
	// flushPendingSubscribeWaiters) for ordered replay authorization.
	// Subscription-control bookkeeping only; no frame byte is read, allocated,
	// or copied.
	// Re-pinned for utils/caps.js, utils/ws-symbols.js, wire.js, handler/state.js,
	// and utils/delivery-authorization.js: adds
	// LEASE_SUB_CONTRIBUTION_CAP and O(1) excess-subscription delta accounting,
	// finite-positive granted guard on leaseReportedSaturation, scalar
	// pressureSnapshot.stale and lease-saturation window counters, and
	// closed-socket refusal guards in delivery-authorization without calling
	// ws.send(). Scalar accounting and lifecycle guards only; no frame byte is
	// read, allocated, or copied, and no copy primitive entered the graph.
	// Re-pinned for smooth eviction observability (reached via utils.js ->
	// utils/metrics.js -> observability-manifest.js): adds optional
	// smooth_commands_evicted_total, its queue label domain (frozen literals),
	// and resolveMirroredRegistry WeakMap lookup in utils/metrics.js. Off every
	// fan-out path; no frame byte is read, allocated, or copied.
	// Re-pinned for utils/metrics.js (reached via utils.js): adds
	// validateMetricsRegistry and createPreAttachCounter for runtime
	// platform.setMetrics(registry). Scalar registration helpers only;
	// no frame byte is read, allocated, or copied, and no copy primitive entered.
	// Re-pinned for atomic runtime metrics (utils/metrics.js adds
	// beginMetricRegistration and normalizes unlabelled pre-attach flush to {})
	// and pending-close guards (utils/delivery-authorization.js,
	// utils/close-frame.js reached transitively). Control and registration
	// helpers only; no frame byte is read, allocated, or copied, and no copy
	// primitive entered.
	// Re-pinned for shared utils reached via utils.js and handler/state.js
	// (handler/wire-fanout.js itself is unchanged): utils/ws-symbols.js adds the
	// process-wide prefix subscribe gate registry and rewritten-topic
	// validation, utils/subscribe-policy.js checks it in deniesUngrantedObserve,
	// utils/epoch.js adds readCommitHook, resolveReceivedSeq, batch onCommit
	// error-collection helpers, and the optional relayed flag on batch commit
	// reporting, and utils/relay-streams.js adds beginBatch for commit-on-admit
	// stream ordinals. Control-path metadata, Map/Set bookkeeping, and scalar
	// flags only; no frame byte is read, allocated, or copied.
	// The touched relay helpers report transport admission and project FIFO
	// evictions. Wire fan-out keeps its existing frame and payload copies.
	// Shared diagnostics now bound provider exceptions and select stable console IDs.
	// The updated paths handle error text and leave the frame-copy boundary intact.
	// Re-pinned for close-frame.js preserving explicit server close intent at
	// the drain deadline. Only the synchronous close hook encodes the bounded
	// reason (<=123 bytes). The frame I/O paths are unchanged.
	// The shared hook marker changes the reachable graph without changing
	// any frame buffer or fan-out operation.
	// Re-pinned for requestTopic attaching the application topic to its
	// delivery descriptor. The request frame serialization and copies are unchanged.
	// The shared metrics helpers register and detach scoped writers using Maps
	// and registry references. This bookkeeping carries names and numbers only.
	// Re-pinned for relay refusal diagnostic and metric HELP wording in
	// error-registry.js, runtime/index.js, handler.js and observability-manifest.js.
	// String literals only; no frame byte is read, allocated, or copied.
	// Re-pinned for attemptTrackedSubscribe and shared pending-close WeakMap
	// lookup in ws-symbols.js and close-frame.js. Subscription metadata and
	// reason strings only; no frame byte is read, allocated, or copied.
	// Re-pinned for seq.epoch:1 replay generation fan-out: wire-fanout builds
	// 0x04 frames via buildBinaryGenerationFrame (one allocation, one copy)
	// and selects epoch JSON envelopes for seq.epoch:1 subscribers.
	// Re-pinned for close-frame.js trusted setup-failure dispatch, own-end
	// guard registration, fail-fast proto.end check, and shared globalThis
	// zero-pending count guards (plus state.js failedOpenPendingCloses Set):
	// scalar/Set bookkeeping and conditional WeakMap reads only; frame byte
	// and copy paths are unchanged.
	// Re-pinned for delivery-authorization empty-buffer drain continuation and
	// deferred receipt/fallback handling reached through delivery-authorization.js;
	// wire-fanout.js itself is unchanged and no frame-byte copy entered.
	// Re-pinned for lazy fallback JSON envelope materialization via zero-arg
	// io.getEnvelope() (with try/catch containment, single throw per walk) in
	// deliverStatelessWireFanout; zero binary bytes are read or copied.
	// Re-pinned for pure 8-byte isControlFramePrefix helper in wire.js
	// (read-only scalar byte comparisons; no frame byte is allocated or copied).
	// Re-pinned for canonical 8-byte ByteReader/ByteWriter varint bounds in
	// wire.js, MAX_PENDING_RESUMES_PER_CONNECTION / WS_PENDING_RESUMES /
	// exceedsPendingResumeCap in shared utils, and WeakMap label caching in
	// utils/metrics.js; wire-fanout.js itself is unchanged, no byte copy entered.
	// Re-pinned for optional cap parameter on wireIdAnnounce in wire.js
	// reached transitively; wire-fanout.js itself is unchanged, no byte copied.
	// Re-pinned for parity-partitioned wire ids, WIRE_FLAG_NO_SEQ in wire.js,
	// and bumpInUserData in pressure-metrics.js; zero extra payload copies.
	// Re-pinned for lazy envelope/cache hooks on deliverStatefulWireBatch
	// and ByteReader.utf8/bytes helpers in wire.js; zero extra payload copies.
	// Re-pinned for IPv4-mapped IPv6 canonicalization in utils/address.js and
	// Origin/CSRF hardening in utils/origin.js (reached transitively via utils.js);
	// zero extra payload copies.
	// Re-pinned for zero-clone deliverStatefulWireBatch exclusion handling and
	// 0x05 binary clock-sync helpers in wire.js; zero extra payload copies.
	// Re-pinned for hook-boundary copyTransientArrayBuffer and origin.js
	// wildcard auth check (reached transitively via utils.js); zero extra
	// payload copies on wire fan-out.
	// Re-pinned for ws-symbols.js closed/settled-socket guards (reached
	// transitively via utils.js); zero extra payload copies on wire fan-out.
	// Re-pinned for the hoisted-batch describe() in delivery-authorization.js
	// and the hello-ok, wire-id-batch and wire-id-retire control-frame builders
	// in wire.js, both imported directly, and raw allowlist validation in
	// utils/origin.js and one Symbol.for slot in ws-symbols.js, both reached
	// through utils.js. wire-fanout.js itself is unchanged and no frame byte is
	// copied.
	// utils/address.js (canonicalizeAddress, string parsing only) moves it too, through utils.js.
	// The once-per-call serialization decision in platform.js and wire-fanout.js and the unserializable-fallback report in error-registry.js and utils/relay-codec-report.js move it where they are in this graph; JSON string work only, no frame byte is copied.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	'wire-fanout': 'f26713c5b2fbd19021c619dcbddea3dae70bd895715fe90c96f8f910400c8f92',
	// Re-pinned for the replenish backlog report, whose drift is this graph's
	// own root module: requestNFrame's optional `queued` serialization arm (a
	// client-to-server control-frame builder, called on no server frame path)
	// and the pure leaseReportedSaturation helper - integer-only comparisons
	// and one division. No byte is read, allocated or copied, and no copy
	// primitive entered the graph.
	//
	// Re-pinned for the send-gate ramp. wire.js scales the heap arm of
	// leaseGrantSize by (1 - ratio) / (1 - HEAP_KNEE) above the knee instead of
	// 1 - ratio, and its documentation says why the knee sits below the MEMORY
	// threshold. Window arithmetic only; no bytes are copied or written differently.
	//
	// Re-pinned for wire-id retirement: wire.js exports retireWireId, which
	// deletes one topic from the per-connection id Map after a refused announce
	// and never reuses the id. One cold Map delete; no byte is read, allocated
	// or copied, and the frame builder and parser are unchanged.
	// ByteReader exposes its remaining bytes; reader and writer track compact node counts.
	// Re-pinned for lease saturation isolation: wire.js adds a finite-positive `granted` guard on
	// leaseReportedSaturation and exports pure scalar leaseWorkerSaturation.
	// Scalar arithmetic only; no frame byte is read, allocated, or copied.
	// Re-pinned for seq.epoch:1 binary generation frames (0x04): wire.js adds
	// buildBinaryGenerationFrame (exact 1-alloc/1-copy budget) and extends
	// parseBinaryFrame to decode 0x04 with the same zero-copy subarray view.
	// Re-pinned for pure 8-byte isControlFramePrefix helper in wire.js
	// (read-only scalar byte comparisons; no frame byte is allocated or copied).
	// Re-pinned for canonical 8-byte ByteReader.varint() and safe-integer
	// ByteWriter.varint() guards in wire.js (scalar integer checks only; no
	// frame byte is allocated or copied beyond the existing counted path).
	// Re-pinned for optional cap parameter on wireIdAnnounce in wire.js
	// (JSON control-frame string builder only; binary frame builders unchanged).
	// Re-pinned for parity-partitioned allocWireId (even) and WIRE_FLAG_NO_SEQ
	// 0x80 on 0x03 frames (rejected on 0x04); same single frame allocation/copy
	// and zero-copy subarray parse view.
	// Re-pinned for ByteReader._takeRange/utf8/bytes helpers (owned copies for
	// TAG_BYTES); buildBinaryFrame and parseBinaryFrame are unchanged.
	// Re-pinned for WIRE_CLOCK_SYNC_TAG (0x05) ping/pong builders/parsers in
	// wire.js; buildBinaryFrame and parseBinaryFrame are unchanged.
	// Re-pinned for the hello.ok:1, wire.id.batch:1 and batch.hoist:1 tokens,
	// evictUnsubscribedTopicWireIds (a walk over the per-connection id Map) and
	// the helloOkFrame, wireIdBatchFrame, wireIdRetireFrame and
	// wrapHoistedBatchEnvelope JSON string builders in wire.js; buildBinaryFrame
	// and parseBinaryFrame are unchanged.
	// utils/address.js (canonicalizeAddress, string parsing only) moves it too, through utils.js.
	// The wire.noseq:1 layout selection (a scalar caps or capCounts check choosing the schemaVersion flag, the short frame memoized under the negated id) combined with the once-per-call serialization decision moves it; no frame byte is copied.
	wire: 'aef305ae7c8d35ae5108d79120619cf14c5904f82649f2668106889a8b6b6914',
	// The recipient delivery boundary. It retains every frame a fan-out path
	// hands it while a policy decides, so its whole module is sealed here and
	// assertDeliveryGateCopyAuthority holds it to reference retention: no copy
	// constructor or method, no backing-buffer access, and every use of a frame
	// (followed by binding) on an allow-list - ws.send, app.publish, its own
	// functions, Buffer.byteLength, byteLength and typeof reads, identity
	// comparison, the held entry, and a text-only JSON.parse after the binary
	// branch.
	//
	// The next.97 boundary's accounting and ordering changes: a held entry
	// records its payload size beside its charge (pendingBytes reports the
	// former), the one native send of a held or admitted application frame
	// moved into transmit(), which also settles a caller's receipt (two
	// scalar writes), the overflow close is deferred to the end of the
	// operation, the queue does not run while a decision is in progress, a
	// refused send with nothing left held releases the backlog, the walk
	// answers whether the topic had a subscriber, closed() returns early
	// without a policy, drain() returns whether the socket is still open, and
	// both diagnostic messages changed wording. The frame is still held by
	// reference and handed only to ws.send or app.publish; no copy primitive
	// entered the module.
	// Refusal ends wait for the outer operation, admit uses native send when
	// reset removed the policy, and replaceable sends defer the idle handler
	// while a policy runs. Held frames remain the same references, with no
	// added parse or byte copy.
	// deferOperation retains a callback and its policy socket, then invokes it
	// after the complete public scope. Failure reports close that socket; the
	// queue holds no extra frame representation and copies no payload bytes.
	// Its shared error-registry also adds the invalid TLS cipher-policy id and
	// frozen entry beside the two delivery entries. Their structure is sealed;
	// masked prose does not affect it. HTTP body and TLS execution are outside
	// this graph, so their implementation adds no byte access here.
	//
	// Re-pinned for edits that reached shared modules of this graph after the
	// pin above was recorded. Digest moves per module:
	// - diagnostic.js: two exact legacy prefixes and a table of prefix families
	//   that legacyRecord walks instead of an if-chain, plus
	//   legacyDiagnosticPrefixes, which copies both tables into plain data.
	// - observability-manifest.js: one signal help string reworded.
	// Diagnostic text only; no frame byte is read, allocated or copied.
	//
	// Re-pinned for error-registry.js: the ADAPTER-ERR-RELAY-CODEC-FAILED entry and
	// the reworded coalesced-unserializable texts. String literals only.
	// utils/caps.js gains one constant (MAX_COALESCED_SELF_REPLACEMENTS).
	// No frame byte is read, allocated or copied.
	//
	// Re-pinned for the relay refusal lane: observability-manifest.js adds the
	// coalesced value to the relay_frame_refused_total lane enum. String
	// literals only.
	//
	// Re-pinned for the coalesced-unserializable registry entry: its sources list
	// names src/vite.js, which now emits it, and its message is reworded. String
	// literals only; no frame byte is read, allocated or copied.
	//
	// Re-pinned on a seal that was already stale at b3b8584 (every digest
	// here is computed under this file's current rules): that tree digests
	// to 5041f3b7..., not the db103d52... above it, and so does the 77737b7
	// tree, so the drift predates every source change since that pin.
	// 5041f3b7... is the b3b8584 tree's own digest.
	//
	// Re-pinned with the ingress seal above for diagnosticError's one-read
	// projection in diagnostic.js and the direct ADAPTER-ERR-RECOVER-HOOK entry
	// in error-registry.js, same drift and same reason: error reporting only,
	// no frame byte is read, allocated or copied, and no copy primitive entered.
	// Re-pinned for the direct ADAPTER-ERR-MESSAGE-WORK entry in
	// error-registry.js and the WS_RESUME_OFFSETS connection slot in
	// utils/ws-symbols.js: one frozen registry record, one symbol declaration
	// and one more CONNECTION_SLOTS element. Error reporting and per-connection
	// bookkeeping only; no frame byte is read, allocated or copied, and no copy
	// primitive entered.
	// Native recovery provenance is one flag on the existing pending close,
	// scoped to ws.end dispatch. All authorized payload references are unchanged.
	// Logical subscription removals notify roster cleanup through the subscription set.
	// The subscription module settles plugin authorization and retains the withdrawal state of the original attempt.
	// The delivery graph imports the shared module that filters upgrade user data.
	// Delivery reaches the bounded diagnostic reporters for socket and pressure hooks.
	// The delivery queue reaches validated logical membership and socket cleanup.
	// Re-pinned for utils/ws-symbols.js: close accounting releases before guarded
	// removal-listener callbacks, and observeSubscriptionRemovals /
	// isSubscriptionSettled expose the per-socket observer without touching frame
	// bytes or adding any copy primitive.
	// Re-pinned for utils/subscribe-policy.js: exceedsSubscriptionCap gains an
	// optional adding count with finite non-negative validation for mid-batch
	// cap checks. Scalar arithmetic only; no frame byte is read or copied.
	// Re-pinned for utils/subscription-topics.js and utils/ws-symbols.js:
	// isValidSubscriptionTopic exempts registered plugin prefixes from the
	// 256-unit whole-string cap (applying it to the non-nested base topic),
	// guardSocketSubscribe wraps own-method sockets once via WeakSet, and
	// trackedSubscribe rejects settled registries. String validation and
	// method capture only; no frame byte is read or copied.
	// Re-pinned for error-registry.js: adds ADAPTER-ERR-PRESSURE-SAMPLE
	// (handler/pressure-metrics.js is outside this graph). Registry entry
	// structure only; no frame byte is read, allocated, or copied.
	// Re-pinned for utils/ws-symbols.js: RESERVED_UPGRADE_DATA_KEYS frozen array
	// with private lookup Set skips __proto__ and native WebSocket method names
	// in copyUpgradeUserData. Key lookup only; no frame byte is read, allocated,
	// or copied.
	// Re-pinned for diagnostic.js and error-registry.js: extends
	// consoleSafeHookDiagnostic to subscribe/resume hook failure events and
	// updates registry source entries. Diagnostic formatting only; no frame
	// byte is read, allocated, or copied.
	// Re-pinned for diagnostic classification and shared registry updates:
	// utils/delivery-authorization.js classifies hook-error reports as
	// application dataClass, diagnostic.js sets dataClass on stripped console
	// copies, and error-registry.js adds ADAPTER-ERR-SHARED-TOPICS-FULL and
	// ADAPTER-ERR-GROUP-ASYNC-ON-JOIN and updated sources. Cold diagnostics
	// only; held payload references and copy boundaries are unchanged.
	// Re-pinned for error-registry.js and utils/subscribe-policy.js: adds the
	// control-callback failure error entry and enforces confirmed base
	// membership on observer subscriptions. Policy and metadata only; held
	// payload references and copy boundaries are unchanged.
	// Re-pinned for utils/ws-symbols.js: adds waitForPendingSubscribe and
	// internal flushPendingSubscribeWaiters to expose a shared settlement
	// Promise per in-flight subscribe entry, flushed on grant, final unwind, or
	// socket close. Subscription-control bookkeeping only; no frame byte is
	// read, allocated, or copied.
	// Re-pinned for delivery-queue conformance: utils/delivery-authorization.js throws
	// closedSocketError() on closed recipients instead of invoking ws.send(),
	// guards deferred reentrant send/control against released sockets, and checks
	// `!backlog.failed` in drain(); reached utils/caps.js + utils/ws-symbols.js
	// add scalar subscription-cap excess deltas. Held payload references and copy
	// boundaries are unchanged; no frame byte is read, allocated, or copied.
	// Re-pinned for smooth eviction observability (reached via
	// utils/metrics.js -> observability-manifest.js): adds optional
	// smooth_commands_evicted_total, its queue label domain (frozen literals),
	// and resolveMirroredRegistry WeakMap lookup in utils/metrics.js. Off every
	// frame path; held payload references and copy boundaries are unchanged.
	// Re-pinned for pending-close delivery-authorization hardening:
	// utils/delivery-authorization.js checks isClosePending(ws) from
	// utils/close-frame.js across send/sendReplaceable/control/admit/walk/pump/
	// fail/endConnection/endNow/drain/pendingBytes, guards deferred control()
	// receipt.onDrop against double fire, and adds cancelPending(ws) so
	// closeOnOverflow and pending policy timers never overwrite or destroy a
	// backpressure-deferred close frame; utils/close-frame.js snapshots cold
	// <=123-byte close reasons to immutable strings via TextDecoder (ignoreBOM)
	// and preserves recovery attribution on deadline escalation. Held payload
	// references and zero-copy boundaries are unchanged.
	// Re-pinned for shared utils reached by the delivery-authorization graph:
	// utils/ws-symbols.js adds the process-wide prefix subscribe gate registry
	// and rewritten-topic validation, and utils/subscribe-policy.js consults it
	// in deniesUngrantedObserve. Control policy strings and Map entries only; no
	// frame byte is read, allocated, or copied.
	// Shared diagnostics now bound provider exceptions and select stable console IDs.
	// The updated paths handle error text and leave the frame-copy boundary intact.
	// Re-pinned for close-frame.js preserving explicit server close intent at
	// the drain deadline. Only the synchronous close hook encodes the bounded
	// reason (<=123 bytes). The frame I/O paths are unchanged.
	// The shared hook marker carries only subscription authorization metadata.
	// Re-pinned for requestTopic attaching the application topic to its
	// delivery descriptor. The request frame serialization and copies are unchanged.
	// Re-pinned for relay refusal diagnostic and metric HELP wording in
	// error-registry.js, runtime/index.js, handler.js and observability-manifest.js.
	// String literals only; no frame byte is read, allocated, or copied.
	// Re-pinned for attemptTrackedSubscribe and shared pending-close WeakMap
	// lookup in ws-symbols.js and close-frame.js. Subscription metadata and
	// reason strings only; no frame byte is read, allocated, or copied.
	// Re-pinned for seq.epoch:1: ws-symbols.js adds WS_SYNC_TOPIC_EPOCH (one
	// Symbol.for declaration) reached transitively from utils.js;
	// delivery-authorization.js itself is untouched.
	// Re-pinned for close-frame.js trusted setup-failure dispatch, own-end
	// guard registration, fail-fast proto.end check, and shared globalThis
	// zero-pending count guards: scalar bookkeeping and conditional WeakMap
	// reads only; frame byte and copy paths are unchanged.
	// Re-pinned for delivery-authorization drainQueue empty-buffer status-2
	// continuation and mid-decision useGameEnvelope re-check, pump catch failed
	// marking, admit useGameEnvelope/receipt fallback handling, and binary-only
	// fallbackBytes accounting; no frame bytes are copied.
	// Re-pinned for MAX_PENDING_RESUMES_PER_CONNECTION / WS_PENDING_RESUMES /
	// exceedsPendingResumeCap in shared utils and WeakMap label caching in
	// utils/metrics.js reached transitively; delivery-authorization.js itself
	// is untouched and no frame byte is copied.
	// Re-pinned for optional binary = false parameter on control() forwarding
	// 17-byte 0x05 clock-sync pongs by reference without copying frame bytes.
	// Re-pinned for ws-symbols.js closed/settled-socket guards (reached
	// transitively); delivery-authorization body is unchanged.
	// Re-pinned for describe() filling a batch item's missing topic and event
	// from a batch.hoist:1 envelope's top-level fields, and one Symbol.for slot
	// in ws-symbols.js, which this module imports; the parsed JSON value is read
	// as before and no frame byte is copied.
	// utils/address.js (canonicalizeAddress, string parsing only) moves it too, through utils.js.
	// The once-per-call serialization decision in platform.js and wire-fanout.js and the unserializable-fallback report in error-registry.js and utils/relay-codec-report.js move it where they are in this graph; JSON string work only, no frame byte is copied.
	'delivery-authorization': '534491c9355739ac995d89355713e990f0a6880dbc96f164e3b804377a517d96',
});
/**
 * Insert a mutation at its marker. A marker that no longer occurs in the source
 * would leave the "mutant" equal to the clean source, and the case would pass
 * whatever the seal does: so it throws instead. The first occurrence is used,
 * as String.prototype.replace did, and the replacement is taken literally.
 * @param {string} source
 * @param {string | RegExp} marker
 * @param {string} replacement
 * @returns {string}
 */
function atMarker(source, marker, replacement) {
	let at;
	let length;
	if (marker instanceof RegExp) {
		const match = marker.exec(source);
		at = match === null ? -1 : match.index;
		length = match === null ? 0 : match[0].length;
	} else {
		at = source.indexOf(marker);
		length = marker.length;
	}
	if (at === -1) throw new Error('mutation marker not found in its source: ' + String(marker).slice(0, 120));
	return source.slice(0, at) + replacement + source.slice(at + length);
}

const COPY_AUTHORITY_MODULE_ROOTS = Object.freeze({
	'delivery-authorization': Object.freeze(['createDeliveryAuthorization']),
	ingress: Object.freeze(['dispatchIngressFrame']),
	platform: Object.freeze(['platform', 'relayPublishWire']),
	'wire-fanout': Object.freeze([
		'send', 'encodeStatelessWirePayload', 'deliverStatelessWireFanout', 'deliverStatefulWireBatch'
	]),
	wire: Object.freeze([
		'FRAME_IO', 'activeFrameIO', 'setBinaryFrameIO', 'resetBinaryFrameIO',
		'ByteReader', 'buildBinaryFrame', 'buildBinaryGenerationFrame', 'parseBinaryFrame'
	])
});

function walkAst(node, visit, parent = null) {
	if (!node || typeof node !== 'object') return;
	visit(node, parent);
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkAst(child, visit, node);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkAst(value, visit, node);
		}
	}
}

function namedFunction(source, name) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const found = [];
	walkAst(ast, (node) => {
		if (node.type === 'FunctionDeclaration' && node.id?.name === name) found.push(node);
		if (node.type === 'Property' && (node.key?.name ?? node.key?.value) === name &&
			(node.value?.type === 'FunctionExpression' || node.value?.type === 'ArrowFunctionExpression')) {
			found.push(node.value);
		}
	});
	if (found.length !== 1) {
		throw new Error(`I/O budget authority expected one ${name}, found ${found.length}`);
	}
	return found[0];
}

const AST_LOCATION_KEYS = new Set(['start', 'end', 'loc', 'range', 'raw']);

function canonicalAst(node) {
	if (Array.isArray(node)) return node.map(canonicalAst);
	if (typeof node === 'bigint') return { bigint: node.toString() };
	if (!node || typeof node !== 'object') return node;
	const canonical = {};
	for (const key of Object.keys(node).sort()) {
		if (!AST_LOCATION_KEYS.has(key)) canonical[key] = canonicalAst(node[key]);
	}
	return canonical;
}

function functionSyntaxDigest(source, name) {
	return createHash('sha256')
		.update(JSON.stringify(canonicalAst(namedFunction(source, name))))
		.digest('hex');
}

function collectTopLevelPatternNames(pattern, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') { names.add(pattern.name); return; }
	if (pattern.type === 'RestElement') { collectTopLevelPatternNames(pattern.argument, names); return; }
	if (pattern.type === 'AssignmentPattern') { collectTopLevelPatternNames(pattern.left, names); return; }
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectTopLevelPatternNames(element, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) {
			collectTopLevelPatternNames(property.type === 'RestElement' ? property.argument : property.value, names);
		}
	}
}

function topLevelDeclaredNames(statement) {
	const names = new Set();
	if (statement.type === 'ImportDeclaration') {
		for (const specifier of statement.specifiers) names.add(specifier.local.name);
		return names;
	}
	const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
		? statement.declaration
		: statement;
	if (!declaration) return names;
	if ((declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') && declaration.id) {
		names.add(declaration.id.name);
	} else if (declaration.type === 'VariableDeclaration') {
		for (const item of declaration.declarations) collectTopLevelPatternNames(item.id, names);
	}
	return names;
}

function moduleEvaluationDeclaration(statement) {
	if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') {
		return statement.declaration;
	}
	return statement;
}

function runsDuringModuleEvaluation(statement) {
	if (statement.type === 'ImportDeclaration' || statement.type === 'ExportAllDeclaration') return true;
	if (statement.type === 'ExportNamedDeclaration' && statement.source) return true;
	const declaration = moduleEvaluationDeclaration(statement);
	if (!declaration) return false;
	if (declaration.type === 'FunctionDeclaration' || declaration.type === 'EmptyStatement') return false;
	if (declaration.type === 'VariableDeclaration') {
		return declaration.declarations.some((item) => item.init != null && !(
			item.id.type === 'Identifier' &&
			(item.init.type === 'FunctionExpression' || item.init.type === 'ArrowFunctionExpression')
		));
	}
	// Class evaluation runs computed keys, static fields, and static blocks. All
	// remaining Program-body statements are executable control flow or
	// expressions, including top-level await.
	return true;
}

function isExternallyReachableExport(statement) {
	return statement.type === 'ExportNamedDeclaration' ||
		statement.type === 'ExportDefaultDeclaration' ||
		statement.type === 'ExportAllDeclaration';
}

function staticStringValue(node) {
	if (!node) return null;
	if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
	if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
		return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('');
	}
	if (node.type === 'BinaryExpression' && node.operator === '+') {
		const left = staticStringValue(node.left);
		const right = staticStringValue(node.right);
		return left === null || right === null ? null : left + right;
	}
	return null;
}

function assertNoDynamicStringInvocation(statements, moduleName) {
	for (const statement of statements) {
		walkAst(statement, (node, parent) => {
			if (node.type === 'Identifier' && (node.name === 'eval' || node.name === 'Function')) {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
			if (node.type !== 'MemberExpression') return;
			const name = !node.computed && node.property.type === 'Identifier'
				? node.property.name
				: node.computed
					? staticStringValue(node.property)
					: null;
			if (name === 'eval' || name === 'Function') {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
			if (node.computed && name === null &&
				node.object.type === 'Identifier' && node.object.name === 'globalThis' &&
				(parent?.type === 'CallExpression' || parent?.type === 'NewExpression') &&
				parent.callee === node) {
				throw new Error(`${moduleName} module copy authority forbids dynamic string invocation`);
			}
		});
	}
}

function includedModuleBody(ast, roots, moduleLabel) {
	const declared = ast.body.map(topLevelDeclaredNames);
	const declarationsByName = new Map();
	for (let index = 0; index < declared.length; index++) {
		for (const name of declared[index]) {
			const indexes = declarationsByName.get(name) || [];
			indexes.push(index);
			declarationsByName.set(name, indexes);
		}
	}
	const included = new Set(ast.body
		.map((statement, index) => runsDuringModuleEvaluation(statement) || isExternallyReachableExport(statement)
			? index
			: -1)
		.filter((index) => index !== -1));
	for (const root of roots) {
		for (const index of declarationsByName.get(root) || []) included.add(index);
	}

	// Evaluation-time statements, externally callable exports, and explicit
	// byte-owning roots are seeds.
	// Pull in declarations they reference, then repeat through those
	// declarations. Do not pull in statements merely because they consume an
	// included binding: an uncalled function declaration is inert at evaluation.
	let changed = true;
	while (changed) {
		changed = false;
		for (const index of [...included]) {
			walkAst(ast.body[index], (node) => {
				if (node.type !== 'Identifier') return;
				for (const declarationIndex of declarationsByName.get(node.name) || []) {
					if (!included.has(declarationIndex)) {
						included.add(declarationIndex);
						changed = true;
					}
				}
			});
		}
	}
	const body = ast.body.filter((_node, index) => included.has(index));
	assertNoDynamicStringInvocation(body, moduleLabel);
	return body;
}

function localModuleSpecifiers(body) {
	const specifiers = new Set();
	for (const statement of body) {
		walkAst(statement, (node) => {
			let value = null;
			if ((node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
				node.type === 'ExportNamedDeclaration') && node.source) {
				value = staticStringValue(node.source);
			} else if (node.type === 'ImportExpression') {
				value = staticStringValue(node.source);
			}
			if (value?.startsWith('.')) specifiers.add(value);
		});
	}
	return [...specifiers].sort();
}

// Modules whose STRING CONTENT is documentation rather than wire bytes. The
// module seal exists so no copy primitive or executable change enters the
// byte-owning graph unsealed - its object is STRUCTURE. error-registry.js is a
// data module of operator guidance whose literal content is independently
// gated: generate-error-reference renders and validates every entry field the
// runtime displays - including the operator shortlink URL, added to that gate
// after it turned out to be watched by this seal alone - and
// fails the build when the registry and docs/errors.md disagree. Yet its
// sentences moved this seal three times in one session, twice for wording
// alone - and a gate that fires on wording teaches people that a seal
// failure is routine paperwork. For the modules
// listed here the digest covers the syntactic SHAPE with string content
// masked: rewording a sentence no longer moves it, while any new statement,
// call, property, or key still does. The allowlist is deliberately one entry:
// observability-manifest.js is also literal-heavy but its literals are
// wire-visible signal names and label domains, which deserve the full watch.
const PROSE_SHAPE_MODULES = new Set(['src/runtime/error-registry.js']);
const PROSE_PLACEHOLDER = '<prose>';

function maskProseStrings(node, keyPosition = false) {
	if (Array.isArray(node)) return node.map((child) => maskProseStrings(child));
	if (!node || typeof node !== 'object') return node;
	if (node.type === 'Literal' && typeof node.value === 'string' && !keyPosition) {
		return { ...node, value: PROSE_PLACEHOLDER };
	}
	if (node.type === 'TemplateElement') {
		return { ...node, value: { raw: PROSE_PLACEHOLDER, cooked: PROSE_PLACEHOLDER } };
	}
	const masked = {};
	for (const [key, value] of Object.entries(node)) {
		if (node.type === 'Property' && key === 'key' && !node.computed) {
			// A literal property KEY is structure (which entry exists), not prose.
			// A COMPUTED key's literal falls through and is masked; none exists
			// in the allowlisted module today, and introducing one is a new node
			// that moves the digest into review on its way in.
			masked[key] = maskProseStrings(value, true);
		} else if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
			node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') && key === 'source') {
			// Module specifiers are reachability structure, never prose.
			masked[key] = value;
		} else if (value && typeof value === 'object') {
			masked[key] = maskProseStrings(value);
		} else {
			masked[key] = value;
		}
	}
	return masked;
}

function moduleGraphSyntaxDigest(source, moduleName, options = {}) {
	const roots = COPY_AUTHORITY_MODULE_ROOTS[moduleName];
	const entryPath = COPY_AUTHORITY_MODULE_PATHS[moduleName];
	if (!roots || !entryPath) throw new Error(`I/O budget authority has no module graph for ${moduleName}`);
	const sourceOverrides = options.sourceOverrides || new Map();
	const modules = [];
	const visited = new Set();

	function visitModule(modulePath, moduleSource, moduleRoots) {
		const resolvedPath = path.resolve(modulePath);
		if (visited.has(resolvedPath)) return;
		visited.add(resolvedPath);
		const ast = acorn.parse(moduleSource, { ecmaVersion: 'latest', sourceType: 'module' });
		const relativePath = path.relative(ROOT, resolvedPath).replaceAll('\\', '/');
		const moduleLabel = resolvedPath === path.resolve(entryPath) ? moduleName : relativePath;
		const body = includedModuleBody(ast, moduleRoots, moduleLabel);
		const program = { type: 'Program', sourceType: ast.sourceType, body };
		modules.push({
			path: relativePath,
			program: PROSE_SHAPE_MODULES.has(relativePath) ? maskProseStrings(program) : program
		});

		for (const specifier of localModuleSpecifiers(body)) {
			const dependencyPath = path.resolve(path.dirname(resolvedPath), specifier);
			let dependencySource;
			if (sourceOverrides.has(dependencyPath)) {
				dependencySource = sourceOverrides.get(dependencyPath);
			} else {
				try {
					dependencySource = readFileSync(dependencyPath, 'utf8');
				} catch (error) {
					if (error?.code !== 'ENOENT') throw error;
					modules.push({
						path: path.relative(ROOT, dependencyPath).replaceAll('\\', '/'),
						missing: true
					});
					continue;
				}
			}
			visitModule(dependencyPath, dependencySource, []);
		}
	}

	visitModule(entryPath, source, roots);
	modules.sort((left, right) => left.path.localeCompare(right.path));
	const graph = { entry: moduleName, modules };
	return createHash('sha256')
		.update(JSON.stringify(canonicalAst(graph)))
		.digest('hex');
}

function assertClosedCopyModuleSyntax(source, moduleName, options = {}) {
	const expected = COPY_AUTHORITY_MODULE_SYNTAX[moduleName];
	if (!expected) throw new Error(`I/O budget authority has no module seal for ${moduleName}`);
	const actual = moduleGraphSyntaxDigest(source, moduleName, options);
	if (actual !== expected) {
		throw new Error(
			`${moduleName} module syntax changed outside its counted copy authority: ${actual}. ` +
			'The common benign cause is edited literal content somewhere in the sealed graph ' +
			'(the digest covers string characters outside the prose-shape allowlist). If review ' +
			'confirms no byte-owning change entered, re-pin COPY_AUTHORITY_MODULE_SYNTAX to the ' +
			'digest above WITH a recorded reason in the comment over it - that is the protocol, ' +
			'not a workaround.'
		);
	}
}

function assertClosedCopySyntax(source, name) {
	const expected = COPY_AUTHORITY_SYNTAX[name];
	if (!expected) throw new Error(`I/O budget authority has no syntax seal for ${name}`);
	const actual = functionSyntaxDigest(source, name);
	if (actual !== expected) {
		throw new Error(`${name} syntax changed outside its counted copy authority: ${actual}`);
	}
}

function memberName(node) {
	if (!node || node.type !== 'MemberExpression') return null;
	if (!node.computed && node.property.type === 'Identifier') return node.property.name;
	if (node.computed && node.property.type === 'Literal') return String(node.property.value);
	return null;
}

function isMemberCall(node, objectName, propertyName) {
	return node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
		node.callee.object?.type === 'Identifier' && node.callee.object.name === objectName &&
		memberName(node.callee) === propertyName;
}

function assertFrameBuilderAuthority(source, options = {}, builderName = 'buildBinaryFrame') {
	const fn = namedFunction(source, builderName);
	let allocations = 0;
	let copies = 0;
	walkAst(fn, (node, parent) => {
		if (node.type === 'NewExpression' || node.type === 'SpreadElement' || node.type === 'ForOfStatement') {
			throw new Error(`binary frame builder contains uncounted ${node.type}`);
		}
		if (node.type === 'Identifier' && node.name === 'payload') {
			const isParameter = fn.params.includes(node);
			const isLength = parent?.type === 'MemberExpression' && parent.object === node && memberName(parent) === 'length';
			const isCountedCopy = parent?.type === 'CallExpression' && isMemberCall(parent, 'io', 'copy') && parent.arguments[1] === node;
			if (!isParameter && !isLength && !isCountedCopy) {
				throw new Error('binary frame payload escaped the counted length/copy boundary');
			}
		}
		if (node.type !== 'CallExpression') return;
		if (isMemberCall(node, 'io', 'allocate')) { allocations++; return; }
		if (isMemberCall(node, 'io', 'copy')) { copies++; return; }
		if (isMemberCall(node, 'Math', 'floor')) return;
		if (node.callee.type === 'Identifier' && (node.callee.name === 'lengthOfVarint' || node.callee.name === 'writeVarint')) return;
		throw new Error('binary frame builder contains an uncounted call');
	});
	if (allocations !== 1 || copies !== 1) {
		throw new Error(`binary frame builder must contain one allocation and one copy, got ${allocations}/${copies}`);
	}
	if (!options.allowSyntaxExtensions) assertClosedCopyModuleSyntax(source, 'wire');
}

function containsIdentifier(node, names) {
	let found = false;
	walkAst(node, (child) => {
		if (child.type === 'Identifier' && names.has(child.name)) found = true;
	});
	return found;
}

function staticScalarExpression(node) {
	if (!node) return false;
	if (node.type === 'Literal') return true;
	if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
	if (node.type === 'UnaryExpression') return staticScalarExpression(node.argument);
	if (node.type === 'ArrayExpression') return node.elements.every(staticScalarExpression);
	if (node.type === 'ObjectExpression') {
		return node.properties.every((property) => property.type === 'Property' &&
			property.kind === 'init' && staticScalarExpression(property.value));
	}
	return false;
}

function markScalarShadowIdentifiers(fn, flow) {
	const binaryNames = new Set(flow.names);
	const visit = (node, shadows) => {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'Identifier' && shadows.has(node.name)) {
			flow.scalarIdentifiers.add(node);
			return;
		}
		let nestedShadows = shadows;
		if (node.type === 'BlockStatement') {
			nestedShadows = new Set(shadows);
			for (const statement of node.body) {
				if (statement.type !== 'VariableDeclaration' || statement.kind === 'var') continue;
				for (const declaration of statement.declarations) {
					if (!staticScalarExpression(declaration.init)) continue;
					const bindings = new Set();
					collectBindingNames(declaration.id, bindings);
					for (const name of bindings) if (binaryNames.has(name)) nestedShadows.add(name);
				}
			}
		}
		for (const [key, value] of Object.entries(node)) {
			if (AST_LOCATION_KEYS.has(key)) continue;
			if (Array.isArray(value)) {
				for (const child of value) visit(child, nestedShadows);
			} else if (value && typeof value === 'object' && typeof value.type === 'string') {
				visit(value, nestedShadows);
			}
		}
	};
	visit(fn.body, new Set());
}

function isFunctionNode(node) {
	return node?.type === 'FunctionDeclaration' || node?.type === 'FunctionExpression' ||
		node?.type === 'ArrowFunctionExpression';
}

function isClassNode(node) {
	return node?.type === 'ClassDeclaration' || node?.type === 'ClassExpression';
}

function propertyName(node) {
	if (!node) return null;
	if (!node.computed && node.key?.type === 'Identifier') return node.key.name;
	if (node.key?.type === 'Literal') return String(node.key.value);
	return null;
}

function addMemberSummary(map, object, property) {
	let properties = map.get(object);
	if (!properties) {
		properties = new Set();
		map.set(object, properties);
	}
	const before = properties.size;
	properties.add(property);
	return properties.size !== before;
}

function memberSummaryHas(map, object, property) {
	const properties = object ? map.get(object) : null;
	return !!properties && (properties.has(property) || properties.has('*'));
}

function memberValue(map, object, property) {
	if (!object) return null;
	const members = map.get(object);
	return members?.get(property) ?? members?.get('*') ?? null;
}

function resolveContainerExpression(node, flow) {
	if (!flow || !node) return null;
	if (node.type === 'ObjectExpression' || isClassNode(node)) return node;
	if (node.type === 'Identifier') {
		return flow.objectBindings.get(node.name) ?? flow.classBindings.get(node.name) ?? null;
	}
	if (node.type === 'MemberExpression') {
		const object = resolveContainerExpression(node.object, flow);
		const value = memberValue(flow.memberValues, object, memberName(node));
		return value?.type === 'ObjectExpression' || isClassNode(value) ? value : null;
	}
	if (node.type === 'NewExpression') return resolveContainerExpression(node.callee, flow);
	return null;
}

function resolveFunctionExpression(node, flow) {
	if (!flow || !node) return null;
	if (isFunctionNode(node)) return node;
	if (node.type === 'Identifier') return flow.functionBindings.get(node.name) ?? null;
	if (node.type === 'MemberExpression') {
		return memberValue(flow.memberFunctions, resolveContainerExpression(node.object, flow), memberName(node));
	}
	return null;
}

function memberFunctionSummaryHas(node, flow, map) {
	if (node?.type !== 'MemberExpression' || !flow) return false;
	return memberSummaryHas(map, resolveContainerExpression(node.object, flow), memberName(node));
}

function callReturnsBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'subarray' &&
		expressionCarriesBinary(node.callee.object, flow) &&
		!node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) return true;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.returningFunctions.has(fn) || flow.yieldingFunctions.has(fn) ||
		functionReturnsBinary(fn, flow) || functionYieldsBinary(fn, flow))) return true;
	if (memberFunctionSummaryHas(node.callee, flow, flow.returningMethods) ||
		memberFunctionSummaryHas(node.callee, flow, flow.yieldingMethods)) return true;
	return node.callee.type === 'MemberExpression' && memberName(node.callee) === 'next' &&
		expressionCarriesBinary(node.callee.object, flow);
}

function callThrowsBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.throwingFunctions.has(fn) ||
		explicitBinaryThrowEscapes(fn.body, functionScopedFlow(fn, flow)))) return true;
	return memberFunctionSummaryHas(node.callee, flow, flow.throwingMethods);
}

function callCopiesBinary(node, flow) {
	if (node?.type !== 'CallExpression' || !flow) return false;
	const fn = resolveFunctionExpression(node.callee, flow);
	if (fn && (flow.copyingFunctions.has(fn) || functionCopiesBinary(fn, flow))) return true;
	return memberFunctionSummaryHas(node.callee, flow, flow.copyingMethods);
}

function expressionCarriesBinary(node, flowOrNames) {
	if (!node) return false;
	const flow = flowOrNames instanceof Set ? null : flowOrNames;
	const names = flow ? flow.names : flowOrNames;
	if (node.type === 'Identifier') return names.has(node.name) && !flow?.scalarIdentifiers.has(node);
	if (isFunctionNode(node) && flow) {
		return flow.returningFunctions.has(node) || flow.yieldingFunctions.has(node) ||
		functionReturnsBinary(node, flow) || functionYieldsBinary(node, flow);
	}
	if (node.type === 'MemberExpression') {
		if (memberFunctionSummaryHas(node, flow, flow?.returningGetters)) return true;
		const member = memberValue(flow?.memberValues, resolveContainerExpression(node.object, flow), memberName(node));
		if (member && expressionCarriesBinary(member, flowOrNames)) return true;
		const property = memberName(node);
		if (property === 'length' || property === 'byteLength' || property === 'byteOffset') return false;
		return expressionCarriesBinary(node.object, flowOrNames);
	}
	if (node.type === 'CallExpression') {
		return callReturnsBinary(node, flow);
	}
	if (node.type === 'NewExpression') {
		return resolveContainerExpression(node, flow) !== null &&
			(flow.returningGetters.has(resolveContainerExpression(node, flow)) ||
			flow.yieldingMethods.has(resolveContainerExpression(node, flow)));
	}
	if (node.type === 'ArrayExpression') return node.elements.some((item) => expressionCarriesBinary(item, flowOrNames));
	if (node.type === 'ObjectExpression') {
		return node.properties.some((property) => !isFunctionNode(property.value) &&
			expressionCarriesBinary(property.value ?? property.argument, flowOrNames));
	}
	if (node.type === 'ConditionalExpression') {
		return expressionCarriesBinary(node.consequent, flowOrNames) ||
			expressionCarriesBinary(node.alternate, flowOrNames);
	}
	if (node.type === 'LogicalExpression') {
		return expressionCarriesBinary(node.left, flowOrNames) || expressionCarriesBinary(node.right, flowOrNames);
	}
	if (node.type === 'BinaryExpression' || node.type === 'TemplateLiteral') return false;
	if (node.type === 'SequenceExpression') {
		return node.expressions.some((item) => expressionCarriesBinary(item, flowOrNames));
	}
	if (node.type === 'AssignmentExpression') return expressionCarriesBinary(node.right, flowOrNames);
	if (node.type === 'TaggedTemplateExpression') {
		return expressionCarriesBinary(node.tag, flowOrNames) || expressionCarriesBinary(node.quasi, flowOrNames);
	}
	if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') {
		return expressionCarriesBinary(node.argument ?? node.expression, flowOrNames);
	}
	if (node.type === 'YieldExpression') return expressionCarriesBinary(node.argument, flowOrNames);
	return false;
}

function collectBindingNames(pattern, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		names.add(pattern.name);
		return;
	}
	if (pattern.type === 'MemberExpression') {
		let root = pattern.object;
		while (root?.type === 'MemberExpression') root = root.object;
		if (root?.type === 'Identifier') names.add(root.name);
		return;
	}
	if (pattern.type === 'RestElement') {
		collectBindingNames(pattern.argument, names);
		return;
	}
	if (pattern.type === 'AssignmentPattern') {
		collectBindingNames(pattern.left, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectBindingNames(element, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) collectBindingNames(property.value ?? property.argument, names);
	}
}

function patternContainsRestElement(pattern) {
	if (!pattern) return false;
	if (pattern.type === 'RestElement') return true;
	if (pattern.type === 'AssignmentPattern') return patternContainsRestElement(pattern.left);
	if (pattern.type === 'ArrayPattern') {
		return pattern.elements.some((element) => patternContainsRestElement(element));
	}
	if (pattern.type === 'Property') return patternContainsRestElement(pattern.value);
	if (pattern.type === 'ObjectPattern') {
		return pattern.properties.some((property) => patternContainsRestElement(property));
	}
	return false;
}

function patternHasBinaryRestDefault(pattern, binaryValues) {
	if (!pattern) return false;
	if (pattern.type === 'AssignmentPattern') {
		if (patternContainsRestElement(pattern.left) && expressionCarriesBinary(pattern.right, binaryValues)) return true;
		return patternHasBinaryRestDefault(pattern.left, binaryValues);
	}
	if (pattern.type === 'RestElement') return patternHasBinaryRestDefault(pattern.argument, binaryValues);
	if (pattern.type === 'Property') return patternHasBinaryRestDefault(pattern.value, binaryValues);
	if (pattern.type === 'ArrayPattern') {
		return pattern.elements.some((element) => patternHasBinaryRestDefault(element, binaryValues));
	}
	if (pattern.type === 'ObjectPattern') {
		return pattern.properties.some((property) => patternHasBinaryRestDefault(property, binaryValues));
	}
	return false;
}

function collectBinaryDefaultBindings(pattern, flow, names) {
	if (!pattern) return;
	if (pattern.type === 'AssignmentPattern') {
		if (expressionCarriesBinary(pattern.right, flow)) collectBindingNames(pattern.left, names);
		collectBinaryDefaultBindings(pattern.left, flow, names);
		return;
	}
	if (pattern.type === 'RestElement') {
		collectBinaryDefaultBindings(pattern.argument, flow, names);
		return;
	}
	if (pattern.type === 'Property') {
		collectBinaryDefaultBindings(pattern.value, flow, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (const element of pattern.elements) collectBinaryDefaultBindings(element, flow, names);
		return;
	}
	if (pattern.type === 'ObjectPattern') {
		for (const property of pattern.properties) collectBinaryDefaultBindings(property, flow, names);
	}
}

function collectBinaryPatternBindings(pattern, source, flow, names) {
	if (!pattern) return;
	if (pattern.type === 'Identifier') {
		if (expressionCarriesBinary(source, flow)) names.add(pattern.name);
		return;
	}
	if (pattern.type === 'AssignmentPattern') {
		collectBinaryPatternBindings(pattern.left, source, flow, names);
		if (expressionCarriesBinary(pattern.right, flow)) collectBindingNames(pattern.left, names);
		return;
	}
	if (pattern.type === 'RestElement') {
		if (expressionCarriesBinary(source, flow)) collectBindingNames(pattern.argument, names);
		return;
	}
	if (pattern.type === 'ArrayPattern') {
		for (let index = 0; index < pattern.elements.length; index++) {
			const element = pattern.elements[index];
			if (!element) continue;
			const value = source?.type === 'ArrayExpression' ? source.elements[index] : null;
			collectBinaryPatternBindings(element, value, flow, names);
		}
		return;
	}
	if (pattern.type !== 'ObjectPattern') return;
	const container = resolveContainerExpression(source, flow);
	for (const property of pattern.properties) {
		if (property.type === 'RestElement') {
			if (expressionCarriesBinary(source, flow)) collectBindingNames(property.argument, names);
			continue;
		}
		const name = propertyName(property);
		const value = memberValue(flow.memberValues, container, name);
		const getterCarries = memberSummaryHas(flow.returningGetters, container, name);
		if (getterCarries) collectBindingNames(property.value, names);
		else collectBinaryPatternBindings(property.value, value, flow, names);
	}
}

function restPatternCopiesBinary(pattern, source, binaryValues) {
	return (patternContainsRestElement(pattern) && expressionCarriesBinary(source, binaryValues)) ||
		patternHasBinaryRestDefault(pattern, binaryValues);
}

function explicitBinaryThrowEscapes(node, flowOrNames) {
	if (!node || typeof node !== 'object') return false;
	if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
		node.type === 'ArrowFunctionExpression' || node.type === 'ClassDeclaration' ||
		node.type === 'ClassExpression') return false;
	if (node.type === 'ThrowStatement') {
		return expressionCarriesBinary(node.argument, flowOrNames);
	}
	if (node.type === 'CallExpression' && callThrowsBinary(node, flowOrNames instanceof Set ? null : flowOrNames)) {
		return true;
	}
	if (node.type === 'MemberExpression' && !(flowOrNames instanceof Set) &&
		memberFunctionSummaryHas(node, flowOrNames, flowOrNames.throwingGetters)) {
		return true;
	}
	if (node.type === 'TryStatement') {
		if (explicitBinaryThrowEscapes(node.finalizer, flowOrNames)) return true;
		if (node.handler) return explicitBinaryThrowEscapes(node.handler.body, flowOrNames);
		return explicitBinaryThrowEscapes(node.block, flowOrNames);
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			if (value.some((child) => explicitBinaryThrowEscapes(child, flowOrNames))) return true;
		} else if (value && typeof value === 'object' && typeof value.type === 'string' &&
			explicitBinaryThrowEscapes(value, flowOrNames)) {
			return true;
		}
	}
	return false;
}

function functionScopedFlow(fn, flow) {
	const names = new Set(flow.names);
	for (const param of fn.params) {
		const shadowed = new Set();
		collectBindingNames(param, shadowed);
		for (const name of shadowed) names.delete(name);
	}
	const scoped = { ...flow, names };
	for (const param of fn.params) collectBinaryDefaultBindings(param, flow, names);

	let changed = true;
	while (changed) {
		changed = false;
		walkOwnFunctionAst(fn.body, (node) => {
			let pattern = null;
			let value = null;
			if (node.type === 'VariableDeclarator') {
				pattern = node.id;
				value = node.init;
			} else if (node.type === 'AssignmentExpression') {
				pattern = node.left;
				value = node.right;
			} else if (node.type === 'ForOfStatement') {
				pattern = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				value = node.right;
			}
			if (!pattern) return;
			const bindings = new Set();
			collectBinaryDefaultBindings(pattern, scoped, bindings);
			collectBinaryPatternBindings(pattern, value, scoped, bindings);
			for (const name of bindings) {
				if (names.has(name)) continue;
				names.add(name);
				changed = true;
			}
		});
	}
	return scoped;
}

function walkOwnFunctionAst(node, visit, root = node) {
	if (!node || typeof node !== 'object') return;
	if (node !== root && (isFunctionNode(node) || isClassNode(node))) return;
	visit(node);
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkOwnFunctionAst(child, visit, root);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkOwnFunctionAst(value, visit, root);
		}
	}
}

function expressionProducesBinary(node, flow) {
	if (!node) return false;
	if (expressionCarriesBinary(node, flow)) return true;
	if (node.type === 'CallExpression' || node.type === 'NewExpression') {
		return node.arguments.some((argument) => expressionCarriesBinary(argument, flow));
	}
	if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') {
		return expressionProducesBinary(node.argument ?? node.expression, flow);
	}
	if (node.type === 'ConditionalExpression') {
		return expressionProducesBinary(node.consequent, flow) || expressionProducesBinary(node.alternate, flow);
	}
	if (node.type === 'LogicalExpression') {
		return expressionProducesBinary(node.left, flow) || expressionProducesBinary(node.right, flow);
	}
	if (node.type === 'SequenceExpression') {
		return node.expressions.some((expression) => expressionProducesBinary(expression, flow));
	}
	return false;
}

function functionReturnsBinary(fn, flow) {
	const scoped = functionScopedFlow(fn, flow);
	if (fn.type === 'ArrowFunctionExpression' && fn.body.type !== 'BlockStatement') {
		return expressionProducesBinary(fn.body, scoped);
	}
	let found = false;
	const visit = (node) => {
		if (found || !node || typeof node !== 'object') return;
		if (isFunctionNode(node)) return;
		if (node.type === 'ReturnStatement' && expressionProducesBinary(node.argument, scoped)) {
			found = true;
			return;
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
			if (Array.isArray(value)) {
				for (const child of value) visit(child);
			} else if (value && typeof value === 'object' && typeof value.type === 'string') {
				visit(value);
			}
		}
	};
	visit(fn.body);
	return found;
}

function functionYieldsBinary(fn, flow) {
	if (!fn.generator) return false;
	const scoped = functionScopedFlow(fn, flow);
	let found = false;
	walkOwnFunctionAst(fn.body, (node) => {
		if (node.type === 'YieldExpression' && expressionProducesBinary(node.argument, scoped)) found = true;
	});
	return found;
}

function functionCopiesBinary(fn, flow) {
	const scoped = functionScopedFlow(fn, flow);
	let found = false;
	walkOwnFunctionAst(fn.body, (node) => {
		if (found) return;
		if (node.type === 'TryStatement' && node.handler?.param &&
			patternContainsRestElement(node.handler.param) && explicitBinaryThrowEscapes(node.block, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'VariableDeclarator' && restPatternCopiesBinary(node.id, node.init, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'AssignmentExpression' && restPatternCopiesBinary(node.left, node.right, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'TaggedTemplateExpression' && taggedTemplateConsumesBinary(node, scoped)) {
			found = true;
			return;
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, scoped))) {
			found = true;
			return;
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, scoped, scoped.copyingGetters)) {
			found = true;
			return;
		}
		if (node.type !== 'CallExpression') return;
		if (callCopiesBinary(node, scoped) || node.arguments.some((argument) => expressionCarriesBinary(argument, scoped)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, scoped))) {
			found = true;
		}
	});
	return found;
}

function setMemberValue(map, object, property, value) {
	let members = map.get(object);
	if (!members) {
		members = new Map();
		map.set(object, members);
	}
	if (!members.has(property)) members.set(property, value);
}

function containerMembers(container) {
	if (container.type === 'ObjectExpression') return container.properties;
	return container.body.body;
}

function memberFunction(member) {
	if (member.type === 'Property' || member.type === 'MethodDefinition') {
		return isFunctionNode(member.value) ? member.value : null;
	}
	return null;
}

function indexContainer(container, flow) {
	if (!container || flow.containers.has(container)) return;
	flow.containers.add(container);
	for (const member of containerMembers(container)) {
		if (member.type !== 'Property' && member.type !== 'MethodDefinition' &&
			member.type !== 'PropertyDefinition') continue;
		const name = propertyName(member) ?? '*';
		const fn = memberFunction(member);
		if (fn) setMemberValue(flow.memberFunctions, container, name, fn);
		const value = member.value;
		if (!fn && value) {
			setMemberValue(flow.memberValues, container, name, value);
		}
		if (!fn && (value?.type === 'ObjectExpression' || isClassNode(value))) {
			indexContainer(value, flow);
		}
	}
}

function collectLocalFlowBindings(fn, flow) {
	const assignments = [];
	const destructuredAssignments = [];
	walkAst(fn, (node) => {
		if (node.type === 'FunctionDeclaration' && node.id?.name) {
			flow.functionBindings.set(node.id.name, node);
			return;
		}
		if (node.type === 'ClassDeclaration' && node.id?.name) {
			flow.classBindings.set(node.id.name, node);
			indexContainer(node, flow);
			return;
		}
		if (node.type === 'ObjectExpression' || isClassNode(node)) indexContainer(node, flow);
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
			assignments.push([node.id.name, node.init]);
		} else if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern') {
			destructuredAssignments.push([node.id, node.init]);
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
			assignments.push([node.left.name, node.right]);
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'ObjectPattern') {
			destructuredAssignments.push([node.left, node.right]);
		}
	});
	let changed = true;
	while (changed) {
		changed = false;
		for (const [name, value] of assignments) {
			const functionValue = resolveFunctionExpression(value, flow);
			if (functionValue && !flow.functionBindings.has(name)) {
				flow.functionBindings.set(name, functionValue);
				changed = true;
			}
			const objectValue = resolveContainerExpression(value, flow);
			if (objectValue && !flow.objectBindings.has(name)) {
				flow.objectBindings.set(name, objectValue);
				changed = true;
			}
			const classValue = isClassNode(value)
				? value
				: value?.type === 'Identifier' ? flow.classBindings.get(value.name) : null;
			if (classValue && !flow.classBindings.has(name)) {
				flow.classBindings.set(name, classValue);
				changed = true;
			}
		}
		for (const [pattern, value] of destructuredAssignments) {
			const container = resolveContainerExpression(value, flow);
			if (!container) continue;
			for (const property of pattern.properties) {
				if (property.type !== 'Property' || property.value.type !== 'Identifier') continue;
				const fnValue = memberValue(flow.memberFunctions, container, propertyName(property));
				if (fnValue && !flow.functionBindings.has(property.value.name)) {
					flow.functionBindings.set(property.value.name, fnValue);
					changed = true;
				}
			}
		}
	}
}

function classifyFunctionProducer(fn, flow) {
	let changed = false;
	if (!flow.returningFunctions.has(fn) && functionReturnsBinary(fn, flow)) {
		flow.returningFunctions.add(fn);
		changed = true;
	}
	if (!flow.yieldingFunctions.has(fn) && functionYieldsBinary(fn, flow)) {
		flow.yieldingFunctions.add(fn);
		changed = true;
	}
	const scoped = functionScopedFlow(fn, flow);
	if (!flow.throwingFunctions.has(fn) && explicitBinaryThrowEscapes(fn.body, scoped)) {
		flow.throwingFunctions.add(fn);
		changed = true;
	}
	if (!flow.copyingFunctions.has(fn) && functionCopiesBinary(fn, flow)) {
		flow.copyingFunctions.add(fn);
		changed = true;
	}
	return changed;
}

function classifyMemberProducer(container, member, flow) {
	const fn = memberFunction(member);
	if (!fn) return false;
	const name = propertyName(member) ?? '*';
	const isGetter = member.kind === 'get';
	let changed = classifyFunctionProducer(fn, flow);
	const returning = isGetter ? flow.returningGetters : flow.returningMethods;
	const yielding = isGetter ? flow.returningGetters : flow.yieldingMethods;
	const throwing = isGetter ? flow.throwingGetters : flow.throwingMethods;
	const copying = isGetter ? flow.copyingGetters : flow.copyingMethods;
	if ((flow.returningFunctions.has(fn) || flow.yieldingFunctions.has(fn))) {
		changed = addMemberSummary(returning, container, name) || changed;
	}
	if (flow.yieldingFunctions.has(fn)) changed = addMemberSummary(yielding, container, name) || changed;
	if (flow.throwingFunctions.has(fn)) changed = addMemberSummary(throwing, container, name) || changed;
	if (flow.copyingFunctions.has(fn)) changed = addMemberSummary(copying, container, name) || changed;
	return changed;
}

function classifyLocalBinaryProducers(flow) {
	let changed = false;
	for (const fn of new Set(flow.functionBindings.values())) {
		changed = classifyFunctionProducer(fn, flow) || changed;
	}
	for (const container of flow.containers) {
		for (const member of containerMembers(container)) {
			changed = classifyMemberProducer(container, member, flow) || changed;
		}
	}
	return changed;
}

function isBinaryRestDestructuring(node, flow, binaryCatchClauses) {
	if (node.type === 'VariableDeclarator') {
		return restPatternCopiesBinary(node.id, node.init, flow);
	}
	if (node.type === 'AssignmentExpression') {
		return restPatternCopiesBinary(node.left, node.right, flow);
	}
	if (node.type === 'ForOfStatement') {
		const patterns = node.left.type === 'VariableDeclaration'
			? node.left.declarations.map((declaration) => declaration.id)
			: [node.left];
		return patterns.some((pattern) => restPatternCopiesBinary(pattern, node.right, flow));
	}
	if (node.type === 'CatchClause') {
		return (binaryCatchClauses.has(node) && patternContainsRestElement(node.param)) ||
			patternHasBinaryRestDefault(node.param, flow);
	}
	return false;
}

function deriveBinaryFlow(fn, binaryValues) {
	const flow = {
		names: binaryValues,
		scalarIdentifiers: new WeakSet(),
		binaryCatchClauses: new Set(),
		functionBindings: new Map(),
		objectBindings: new Map(),
		classBindings: new Map(),
		containers: new Set(),
		memberValues: new WeakMap(),
		memberFunctions: new WeakMap(),
		returningFunctions: new Set(),
		yieldingFunctions: new Set(),
		throwingFunctions: new Set(),
		copyingFunctions: new Set(),
		returningGetters: new WeakMap(),
		throwingGetters: new WeakMap(),
		copyingGetters: new WeakMap(),
		returningMethods: new WeakMap(),
		yieldingMethods: new WeakMap(),
		throwingMethods: new WeakMap(),
		copyingMethods: new WeakMap()
	};
	markScalarShadowIdentifiers(fn, flow);
	collectLocalFlowBindings(fn, flow);
	let changed = true;
	while (changed) {
		changed = classifyLocalBinaryProducers(flow);
		walkAst(fn, (node) => {
			let pattern = null;
			let value = null;
			let catchCarriesBinary = false;
			if (node.type === 'VariableDeclarator') {
				pattern = node.id;
				value = node.init;
			} else if (node.type === 'AssignmentExpression') {
				pattern = node.left;
				value = node.right;
			} else if (node.type === 'ForOfStatement') {
				pattern = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				value = node.right;
			} else if (node.type === 'TryStatement' && node.handler?.param) {
				pattern = node.handler.param;
				catchCarriesBinary = explicitBinaryThrowEscapes(node.block, flow);
				if (catchCarriesBinary && !flow.binaryCatchClauses.has(node.handler)) {
					flow.binaryCatchClauses.add(node.handler);
					changed = true;
				}
			}
			if (!pattern) return;
			const bindings = new Set();
			collectBinaryDefaultBindings(pattern, flow, bindings);
			if (catchCarriesBinary) collectBindingNames(pattern, bindings);
			else collectBinaryPatternBindings(pattern, value, flow, bindings);
			for (const name of bindings) {
				if (binaryValues.has(name)) continue;
				binaryValues.add(name);
				changed = true;
			}
		});
	}
	return flow;
}

function taggedTemplateConsumesBinary(node, flow) {
	if (node.type !== 'TaggedTemplateExpression') return false;
	if (expressionCarriesBinary(node.tag, flow)) return true;
	return node.quasi.expressions.some((expression) => expressionCarriesBinary(expression, flow));
}

function isZeroCopyViewCall(node, flow) {
	return node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
		memberName(node.callee) === 'subarray' && expressionCarriesBinary(node.callee.object, flow) &&
		!node.arguments.some((argument) => expressionCarriesBinary(argument, flow));
}

function containsDynamicProducer(node) {
	if (node?.type !== 'CallExpression' && node?.type !== 'NewExpression') return false;
	if (containsIdentifier(node.callee, new Set(['eval', 'Function', 'Proxy']))) return true;
	return node.callee.type === 'MemberExpression' &&
		node.callee.object?.type === 'Identifier' && node.callee.object.name === 'Reflect';
}

function isAllowedFanoutCall(node) {
	if (node.callee.type === 'Identifier') {
		return node.callee.name === 'send' || node.callee.name === 'buildFrame' ||
			node.callee.name === 'buildGenFrame' || node.callee.name === 'withEnvelopeEpoch';
	}
	if (node.callee.type !== 'MemberExpression') return false;
	const object = node.callee.object;
	const property = memberName(node.callee);
	if (object?.type !== 'Identifier') return false;
	if (object.name === 'ws') return property === 'getUserData';
	if (object.name === 'subscriptions' || object.name === 'caps') return property === 'has';
	if (object.name === 'frames' || object.name === 'epochFrames') return property === 'get' || property === 'set';
	if (object.name === 'io') {
		return property === 'isPoisoned' || property === 'ensureId' || property === 'poison' ||
			(property === 'getEnvelope' && node.arguments.length === 0);
	}
	return false;
}

function assertSendCopyAuthority(source, options = {}) {
	const fn = namedFunction(source, 'send');
	const gateBinding = hasDeliveryGateBinding(source, fn);
	const flow = deriveBinaryFlow(fn, new Set(['value']));
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('wire-fanout send rest-destructures outbound bytes');
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error('wire-fanout send passes outbound bytes to a tagged-template consumer');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			if (property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray') {
				throw new Error('wire-fanout send accesses outbound backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('wire-fanout send spreads outbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('wire-fanout send iterates outbound bytes');
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
			throw new Error('wire-fanout send constructs an outbound byte copy');
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('wire-fanout send invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'io' && property === 'send') return;
			if (object?.type === 'Identifier' && object.name === 'ws' && property === 'send') return;
			if (gateBinding && object?.type === 'Identifier' && object.name === 'deliveryAuthorization' &&
				property === 'send') return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('wire-fanout send passes outbound bytes across an uncounted call boundary');
		}
	});
	if (!options.allowSyntaxExtensions) {
		assertClosedCopySyntax(source, 'send');
		assertClosedCopyModuleSyntax(source, 'wire-fanout');
	}
}

function assertDefaultFrameIOAuthority(source, options = {}) {
	const allocate = namedFunction(source, 'allocate');
	let allocations = 0;
	walkAst(allocate, (node) => {
		if (node.type !== 'NewExpression') return;
		const isDestination = node.callee.type === 'Identifier' && node.callee.name === 'Uint8Array' &&
			node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'length';
		if (!isDestination) throw new Error('default frame allocator contains an uncounted allocation');
		allocations++;
	});
	if (allocations !== 1) {
		throw new Error(`default frame allocator must contain one allocation, got ${allocations}`);
	}

	const copy = namedFunction(source, 'copy');
	const flow = deriveBinaryFlow(copy, new Set(['target', 'source']));
	let bulkCopies = 0;
	walkAst(copy, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('default frame copy rest-destructures frame bytes');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			if (property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray' && property !== 'set') {
				throw new Error('default frame copy accesses binary backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('default frame copy spreads frame bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('default frame copy iterates frame bytes');
		}
		if (node.type === 'NewExpression' && node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
			throw new Error('default frame copy constructs an uncounted binary copy');
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('default frame copy invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'set' &&
			node.callee.object?.type === 'Identifier' && node.callee.object.name === 'target' &&
			node.arguments.length === 2 && expressionCarriesBinary(node.arguments[0], flow)) {
			bulkCopies++;
			return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('default frame copy passes bytes across an uncounted call boundary');
		}
	});
	if (bulkCopies !== 1) {
		throw new Error(`default frame copy must contain one bulk copy, got ${bulkCopies}`);
	}
	if (!options.allowSyntaxExtensions) {
		assertClosedCopySyntax(source, 'allocate');
		assertClosedCopySyntax(source, 'copy');
		assertClosedCopyModuleSyntax(source, 'wire');
	}
}

function assertParseBinaryFrameAuthority(source, options = {}) {
	const fn = namedFunction(source, 'parseBinaryFrame');
	const flow = deriveBinaryFlow(fn, new Set(['bytes']));
	let readers = 0;
	let payloadViews = 0;
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, flow.binaryCatchClauses)) {
			throw new Error('binary frame parser rest-destructures inbound bytes');
		}
		if (node.type === 'MemberExpression' && expressionCarriesBinary(node.object, flow)) {
			const property = memberName(node);
			const isIndex = property !== null && /^\d+$/.test(property);
			if (!isIndex && property !== 'length' && property !== 'byteLength' && property !== 'byteOffset' &&
				property !== 'subarray') {
				throw new Error('binary frame parser accesses inbound backing storage');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('binary frame parser spreads inbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('binary frame parser iterates inbound bytes');
		}
		if (node.type === 'NewExpression') {
			const isReader = node.callee.type === 'Identifier' && node.callee.name === 'ByteReader' &&
				node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'bytes';
			if (isReader) { readers++; return; }
			if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow))) {
				throw new Error('binary frame parser constructs an inbound byte copy');
			}
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node) || callCopiesBinary(node, flow)) {
			throw new Error('binary frame parser invokes an uncounted binary producer');
		}
		if (isZeroCopyViewCall(node, flow)) { payloadViews++; return; }
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('binary frame parser passes bytes across an uncounted call boundary');
		}
	});
	if (readers !== 1 || payloadViews < 1) {
		throw new Error(`binary frame parser must contain one reader and a zero-copy payload view, got ${readers}/${payloadViews}`);
	}
	if (!options.allowSyntaxExtensions) {
		assertClosedCopySyntax(source, 'parseBinaryFrame');
		assertClosedCopyModuleSyntax(source, 'wire');
	}
}

// A native brand check reads no payload bytes. Recognize its actual ESM
// binding, not merely its spelling: a local shadow or a different import must
// still be treated as an unknown consumer, including mutation-test extensions.
function hasNativeUint8ArrayBrandBinding(source, fn) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const imported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === 'node:util/types' && node.specifiers.some(specifier =>
			specifier.type === 'ImportSpecifier' && specifier.imported.name === 'isUint8Array' &&
			specifier.local.name === 'isUint8Array'));
	if (!imported) return false;
	const localBindings = new Set();
	walkAst(fn, node => {
		if (node.type === 'VariableDeclarator' || node.type === 'ClassDeclaration' || isFunctionNode(node)) {
			collectBindingNames(node.id, localBindings);
		}
		if (isFunctionNode(node)) for (const param of node.params) collectBindingNames(param, localBindings);
		if (node.type === 'CatchClause') collectBindingNames(node.param, localBindings);
	});
	return !localBindings.has('isUint8Array');
}

function assertFanoutCopyAuthority(source, functionName, options = {}) {
	const fn = namedFunction(source, functionName);
	const nativeBrandBinding = hasNativeUint8ArrayBrandBinding(source, fn);
	const gateBinding = hasDeliveryGateBinding(source, fn);
	const binaryValues = new Set(['payload', 'sharedPayload', 'frame']);
	const flow = deriveBinaryFlow(fn, binaryValues);
	const binaryCatchClauses = flow.binaryCatchClauses;

	const allowedConsumers = new Set([
		'buildBinaryFrame', 'buildBinaryGenerationFrame', 'buildFrame', 'buildGenFrame',
		'deliverStatelessWireFanout', 'send'
	]);
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, binaryCatchClauses)) {
			throw new Error(`${functionName} rest-destructures binary bytes outside buildBinaryFrame`);
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, flow, flow.copyingGetters)) {
			throw new Error(`${functionName} invokes a local getter that copies binary bytes`);
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error(`${functionName} passes binary bytes to an uncounted tagged-template consumer`);
		}
		if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && binaryValues.has(node.object.name)) {
			if (memberName(node) !== 'length' && memberName(node) !== 'subarray') {
				throw new Error(`${functionName} accesses binary backing storage outside buildBinaryFrame`);
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error(`${functionName} spreads binary bytes outside buildBinaryFrame`);
		}
		if (node.type === 'NewExpression' && node.arguments.some((arg) => expressionCarriesBinary(arg, flow))) {
			throw new Error(`${functionName} constructs a binary copy outside buildBinaryFrame`);
		}
		if (functionName === 'deliverStatelessWireFanout' && node.type === 'NewExpression') {
			const isFrameMap = node.callee.type === 'Identifier' && node.callee.name === 'Map' && node.arguments.length === 0;
			if (!isFrameMap) throw new Error(`${functionName} contains an unapproved constructor`);
		}
		if ((node.type === 'CallExpression' || node.type === 'NewExpression') && containsDynamicProducer(node)) {
			throw new Error(`${functionName} invokes a dynamic producer outside its copy authority`);
		}
		if (functionName === 'deliverStatelessWireFanout' && node.type === 'CallExpression' &&
			!isZeroCopyViewCall(node, flow) && !isAllowedFanoutCall(node)) {
			throw new Error(`${functionName} contains a call outside its frame-delivery allowlist`);
		}
		if (node.type === 'CallExpression' &&
			(node.callee.type === 'Identifier' && node.callee.name === 'eval' || callCopiesBinary(node, flow))) {
			throw new Error(`${functionName} invokes an uncounted local binary producer`);
		}
		if (node.type !== 'CallExpression' || !node.arguments.some((arg) => expressionCarriesBinary(arg, flow))) return;
		if (node.callee.type === 'Identifier' && allowedConsumers.has(node.callee.name)) return;
		if (nativeBrandBinding && node.callee.type === 'Identifier' &&
			node.callee.name === 'isUint8Array' && node.arguments.length === 1) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'ws' && property === 'send') return;
			if (object?.type === 'Identifier' && object.name === 'app' && property === 'publish') return;
			if (gateBinding && object?.type === 'Identifier' && object.name === 'deliveryAuthorization' &&
				(property === 'send' || property === 'publish')) return;
			if (object?.type === 'Identifier' && object.name === 'console' && property === 'log') return;
			if (object?.type === 'Identifier' && (object.name === 'frames' || object.name === 'epochFrames' || object.name === 'sharedFrameById' || object.name === 'sharedEpochFrameById') && property === 'set') return;
		}
		throw new Error(`${functionName} passes binary bytes to an uncounted consumer`);
	});
	if (!options.allowSyntaxExtensions) {
		assertClosedCopySyntax(source, functionName);
		if (functionName === 'publishWire') {
			assertClosedCopyModuleSyntax(source, 'platform');
		} else if (functionName === 'deliverStatelessWireFanout') {
			assertClosedCopyModuleSyntax(source, 'wire-fanout');
		}
	}
}

// The delivery boundary is a counted consumer only under the name its module
// imports: a local rebinding could route the bytes anywhere.
function hasDeliveryGateBinding(source, fn) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const imported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === './delivery-authorization.js' && node.specifiers.some(specifier =>
			specifier.type === 'ImportSpecifier' && specifier.imported.name === 'deliveryAuthorization' &&
			specifier.local.name === 'deliveryAuthorization'));
	if (!imported) return false;
	const localBindings = new Set();
	walkAst(fn, node => {
		if (node.type === 'VariableDeclarator' || node.type === 'ClassDeclaration' || isFunctionNode(node)) {
			collectBindingNames(node.id, localBindings);
		}
		if (isFunctionNode(node)) for (const param of node.params) collectBindingNames(param, localBindings);
		if (node.type === 'CatchClause') collectBindingNames(node.param, localBindings);
	});
	return !localBindings.has('deliveryAuthorization');
}

// The imported name must resolve to one boundary built by the checked factory.
function assertDeliveryGateSingleton(source) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const factoryImported = ast.body.some(node => node.type === 'ImportDeclaration' &&
		node.source.value === '../utils/delivery-authorization.js' && node.specifiers.length === 1 &&
		node.specifiers[0].type === 'ImportSpecifier' &&
		node.specifiers[0].imported.name === 'createDeliveryAuthorization' &&
		node.specifiers[0].local.name === 'createDeliveryAuthorization');
	const exported = ast.body.filter(node => node.type === 'ExportNamedDeclaration' ||
		node.type === 'ExportDefaultDeclaration' || node.type === 'ExportAllDeclaration');
	const declaration = exported.length === 1 ? exported[0].declaration : null;
	const declarator = declaration?.type === 'VariableDeclaration' && declaration.kind === 'const' &&
		declaration.declarations.length === 1 ? declaration.declarations[0] : null;
	if (!factoryImported || declarator?.id.name !== 'deliveryAuthorization' ||
		declarator.init?.type !== 'CallExpression' || declarator.init.callee.type !== 'Identifier' ||
		declarator.init.callee.name !== 'createDeliveryAuthorization') {
		throw new Error('the delivery boundary is not the checked factory instance');
	}
}

// The delivery boundary holds frames for one socket while a policy decides
// them, so it retains every frame the fan-out paths hand it. It may keep a
// frame by reference and give it to the transport; it may not copy one. Text
// frames are parsed for the policy only in `describe`, once, after its binary
// branch has returned.
//
// Frames are followed by binding, not by name: from each entry point's frame
// parameter (by position), through every local call (argument position to
// parameter), alias, destructuring (at any depth, parameters included) and the
// object properties they are stored under. The objects that hold a frame are
// followed the same way: the held entry `entryOf` builds, the queue it is
// pushed onto, any object a frame or holder is assigned onto as a property, any
// object literal carrying one, and every object containing a holder (the
// backlog, the backlog map). A holder is followed in both directions: an alias
// of one, the argument a local callee stores a frame on, the default of a
// holder parameter, and whatever a local function returns into a holder are
// holders too, and iterating a holder binds what it holds (of a map entry, its
// value). A frame or holder is stored only in a binding the module declares or
// on an object rooted in one, never on a global, an import or `this`, and
// never on an object the module was handed (a parameter, or a local bound to
// one) but the parse cache, as `cache.payload` in `messagesOf`. Every
// use of a frame or a holder is then checked against an allow-list; anything
// else (`arguments`, a literal wrapping either, a return from anything but a
// local function, a computed read other than the queue head, a computed
// destructuring key, a compound assignment, a holder method other than the
// queue's and the map's, an unknown callee) fails. A logical, conditional,
// assignment or sequence expression is checked where its value goes, and a
// comparison with null may be loose.
//
// What `describe` answers is the frame's parse, followed the same way through
// bindings, calls, returns and the parse cache's `messages`. It is bound,
// compared, handed to a local function or returned by one, counted, stored only
// as `cache.messages` in `messagesOf`, and read element by element only in
// `decide`, each element going to the policy; any other use fails.
//
// Sink receivers and callees are trusted only as the bindings the module
// declares for them, so a local rebinding of one fails too. `ws.send` and
// `app.publish` are trusted only on the `ws` or `app` parameter of the
// functions that send. The `ws`, `app` and `connections` parameters are
// declared only as plain parameters of the module's functions or of the
// boundary's methods, and each local call passes them the caller's own binding
// of that name, or a `socket` iterated from `connections` or the backlog map;
// nothing else binds `socket`. A local function is only ever called by name,
// never handed on as a value, so every argument it receives is checked here.
//
// This works together with the module digest seal above, not instead of it:
// the seal makes every change to the module a reviewed re-pin, and this check
// is the second, semantic line over the source it pins and over the altered sources
// below. It follows the shapes this module uses; it is not a sound analysis of
// arbitrary JavaScript.
const GATE_COPYING_CONSTRUCTORS = new Set([
	'Uint8Array', 'Uint8ClampedArray', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array',
	'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'SharedArrayBuffer',
	'DataView', 'Buffer', 'Blob', 'TextDecoder', 'TextEncoder'
]);
const GATE_COPYING_METHODS = new Set([
	'slice', 'subarray', 'from', 'of', 'concat', 'copyWithin', 'set', 'fill', 'alloc', 'allocUnsafe',
	'allocUnsafeSlow', 'copy', 'decode', 'encode', 'toString', 'transfer', 'map', 'filter', 'join'
]);
const GATE_FRAME_ENTRY_POINTS = Object.freeze({ send: 1, sendReplaceable: 1, control: 1, publish: 3 });
// The one place a frame is wrapped in a literal: the held entry it is queued in.
const GATE_ENTRY_CONSTRUCTOR = 'entryOf';
// The parser whose answer is derived frame data, the policy it is shown to,
// the one function reading it element by element, and the parse cache: the
// binding its owner stores a frame and that frame's parse on.
const GATE_PARSER = 'describe';
const GATE_POLICY = 'authorize';
const GATE_POLICY_CALLER = 'decide';
const GATE_PARSE_CACHE = Object.freeze({ owner: 'messagesOf', binding: 'cache', frame: 'payload', parse: 'messages' });
// The methods a holder (the queue, the backlog map) may be called with, those
// that store a value into it, and those that answer with it or its contents.
const GATE_HOLDER_METHODS = new Set(['push', 'splice', 'get', 'set', 'has', 'delete']);
const GATE_HOLDER_STORES = new Set(['push', 'splice', 'set']);
const GATE_HOLDER_READS = new Set(['get', 'splice', 'set']);
// Parameters carrying the caller's transport objects, never otherwise bound.
const GATE_SOCKET_PARAMETERS = new Set(['ws', 'app', 'connections']);
// The binding a connection loop iterates sockets as.
const GATE_SOCKET_LOOP = 'socket';
// Each sink by its receiver: the method a frame leaves by, and the functions
// whose own parameter the receiver must be.
const GATE_SINKS = new Map([
	['ws', { method: 'send', functions: new Set(['admit', 'transmit', 'send', 'sendReplaceable', 'control']) }],
	['app', { method: 'publish', functions: new Set(['publish']) }]
]);
// Globals trusted as sinks, never rebound.
const GATE_SINK_GLOBALS = new Set(['Buffer', 'JSON']);
// Assignments that store their right side unchanged.
const GATE_STORING_OPERATORS = new Set(['=', '&&=', '||=', '??=']);
// The expression kinds a frame or holder is checked in.
const GATE_VALUE_NODES = new Set([
	'Identifier', 'MemberExpression', 'CallExpression', 'ObjectExpression', 'LogicalExpression',
	'ConditionalExpression', 'AssignmentExpression', 'SequenceExpression'
]);

function walkScoped(node, visit, parent = null, stack = [node]) {
	if (!node || typeof node !== 'object') return;
	visit(node, parent, stack);
	const inner = isFunctionNode(node) ? [...stack, node] : stack;
	for (const [key, value] of Object.entries(node)) {
		if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
		if (Array.isArray(value)) {
			for (const child of value) walkScoped(child, visit, node, inner);
		} else if (value && typeof value === 'object' && typeof value.type === 'string') {
			walkScoped(value, visit, node, inner);
		}
	}
}

function gateParamName(param) {
	if (param?.type === 'Identifier') return param.name;
	if (param?.type === 'AssignmentPattern' && param.left.type === 'Identifier') return param.left.name;
	return null;
}

function gatePatternNames(pattern, names = []) {
	if (!pattern) return names;
	if (pattern.type === 'Identifier') names.push(pattern.name);
	else if (pattern.type === 'AssignmentPattern') gatePatternNames(pattern.left, names);
	else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) gatePatternNames(property.value ?? property.argument, names);
	else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) gatePatternNames(element, names);
	else if (pattern.type === 'RestElement') gatePatternNames(pattern.argument, names);
	return names;
}

function gateKeyName(property) {
	if (!property.computed) return property.key.name ?? property.key.value;
	return property.key.type === 'Literal' && typeof property.key.value === 'string' ? property.key.value : null;
}

// `queue[backlog.head]` or `queue[backlog.head++]`: the one computed read a
// holder allows.
function isQueueHead(node) {
	const key = node.property;
	const head = key.type === 'UpdateExpression' ? key.argument : key;
	return head.type === 'MemberExpression' && !head.computed && head.property.name === 'head' &&
		head.object.type === 'Identifier' && head.object.name === 'backlog';
}

// Every lexical binding the module declares, by name.
function gateBindings(ast) {
	const counts = new Map();
	const add = (name) => counts.set(name, (counts.get(name) ?? 0) + 1);
	walkAst(ast, (node) => {
		if (node.type === 'VariableDeclarator') for (const name of gatePatternNames(node.id)) add(name);
		if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) add(node.id.name);
		if (node.type === 'CatchClause' && node.param) for (const name of gatePatternNames(node.param)) add(name);
		if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') add(node.local.name);
		if (isFunctionNode(node)) {
			for (const param of node.params) for (const name of gatePatternNames(param)) add('param:' + name);
		}
		if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') add('assign:' + node.left.name);
	});
	return counts;
}

function gateFlow(ast) {
	const functions = new Map();
	const methods = new Set();
	walkAst(ast, (node) => {
		let name = null;
		let fn = null;
		if (node.type === 'FunctionDeclaration' && node.id) { name = node.id.name; fn = node; }
		if (node.type === 'Property' && !node.computed && isFunctionNode(node.value)) { name = node.key.name ?? node.key.value; fn = node.value; methods.add(name); }
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && isFunctionNode(node.init)) { name = node.id.name; fn = node.init; }
		if (name === null) return;
		// A name is one function, or calls to it could reach another unseen.
		if (functions.has(name)) throw new Error(`delivery boundary declares two functions named ${name}`);
		functions.set(name, fn);
	});
	// Sink receivers and callees are what the module declares for them.
	const bindings = gateBindings(ast);
	for (const name of GATE_SOCKET_PARAMETERS) {
		if ((bindings.get(name) ?? 0) > 0 || (bindings.get('assign:' + name) ?? 0) > 0) throw new Error(`delivery boundary rebinds ${name}`);
	}
	for (const name of GATE_SINK_GLOBALS) {
		if ((bindings.get(name) ?? 0) > 0 || (bindings.get('assign:' + name) ?? 0) > 0) throw new Error(`delivery boundary rebinds ${name}`);
	}
	if (bindings.get('backlogs') !== 1 || (bindings.get('param:backlogs') ?? 0) > 0 || (bindings.get('assign:backlogs') ?? 0) > 0) {
		throw new Error('delivery boundary rebinds backlogs');
	}
	// The module's own functions are trusted callees; methods of the returned
	// object are entry points, never called by a bare name.
	const callables = new Map([...functions].filter(([name]) => !methods.has(name)));
	for (const name of callables.keys()) {
		if ((bindings.get(name) ?? 0) !== 1 || (bindings.get('param:' + name) ?? 0) > 0 ||
			(bindings.get('assign:' + name) ?? 0) > 0) {
			throw new Error(`delivery boundary rebinds ${name}`);
		}
	}

	// The scope (a function, or the module) declaring each name, and the names
	// the module imports.
	const declared = new Map();
	const imported = new Set();
	const declare = (scope, name) => {
		let names = declared.get(scope);
		if (!names) declared.set(scope, names = new Set());
		names.add(name);
	};
	// Every node in walk order with its parent and scope chain, collected once
	// and replayed by each later pass.
	const visits = [];
	const replay = (visit) => { for (const [node, parent, stack] of visits) visit(node, parent, stack); };
	// Each function's parameter names, and every value a plain binding is given.
	const parameters = new Map();
	const definitions = [];
	// The values each function returns, with the scope chain they are read in.
	const returns = new Map();
	const addReturn = (fn, value, stack) => {
		if (!returns.has(fn)) returns.set(fn, []);
		returns.get(fn).push({ value, stack });
	};
	walkScoped(ast, (node, parent, stack) => {
		visits.push([node, parent, stack]);
		const scope = stack.at(-1);
		if (node.type === 'VariableDeclarator') for (const name of gatePatternNames(node.id)) declare(scope, name);
		if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) declare(scope, node.id.name);
		if (node.type === 'CatchClause' && node.param) for (const name of gatePatternNames(node.param)) declare(scope, name);
		if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
			declare(scope, node.local.name);
			imported.add(node.local.name);
		}
		if (isFunctionNode(node)) {
			for (const param of node.params) {
				for (const name of gatePatternNames(param)) {
					declare(node, name);
					if (!parameters.has(node)) parameters.set(node, new Set());
					parameters.get(node).add(name);
				}
			}
			if (node.type === 'FunctionExpression' && node.id) declare(node, node.id.name);
			if (node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement') addReturn(node, node.body, [...stack, node]);
		}
		if (node.type === 'ReturnStatement' && node.argument && isFunctionNode(scope)) addReturn(scope, node.argument, stack);
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) definitions.push({ name: node.id.name, value: node.init, stack });
		if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') definitions.push({ name: node.left.name, value: node.right, stack });
	});
	const declaringScope = (name, stack) => {
		for (let i = stack.length - 1; i >= 0; i--) if (declared.get(stack[i])?.has(name)) return stack[i];
		return null;
	};
	// A name bound outside the module: undeclared, or imported.
	const external = (name, stack) => {
		const scope = declaringScope(name, stack);
		return scope === null || (scope === ast && imported.has(name));
	};
	// The bindings a value is an object of: a member's object, either branch.
	const roots = (node) => {
		if (!node) return [];
		if (node.type === 'Identifier') return [node];
		if (node.type === 'MemberExpression') return roots(node.object);
		if (node.type === 'LogicalExpression') return [...roots(node.left), ...roots(node.right)];
		if (node.type === 'ConditionalExpression') return [...roots(node.consequent), ...roots(node.alternate)];
		if (node.type === 'AssignmentExpression') return roots(node.right);
		if (node.type === 'SequenceExpression') return roots(node.expressions.at(-1));
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
			GATE_HOLDER_READS.has(node.callee.property.name)) return roots(node.callee.object);
		return [];
	};
	// A binding holding an object the module was handed: a parameter, or a
	// local bound to one.
	const handed = (name, stack, seen = new Set()) => {
		const scope = declaringScope(name, stack);
		if (scope === null) return false;
		if (parameters.get(scope)?.has(name)) return true;
		const key = `${name}@${scope.start}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return definitions.some((definition) => definition.name === name &&
			declaringScope(name, definition.stack) === scope &&
			roots(definition.value).some((root) => handed(root.name, definition.stack, seen)));
	};

	const frames = new Map();
	const holders = new Map();
	const frameProperties = new Set();
	const holderProperties = new Set();
	// The local functions whose result is a holder, and those whose returned
	// values were marked as aliases of one.
	const holderResults = new Set();
	// What `describe` answers: the logical messages parsed from a frame, as
	// bindings, properties, element reads, and the local functions returning them.
	const parsed = new Map();
	const parsedProperties = new Set();
	const parsedResults = new Set();
	const returnedInto = new Set();
	let changed = true;
	const mark = (table, scope, name) => {
		if (!scope || !name) return;
		let names = table.get(scope);
		if (!names) table.set(scope, names = new Set());
		if (!names.has(name)) { names.add(name); changed = true; }
	};
	const markProperty = (set, name) => {
		if (name && !set.has(name)) { set.add(name); changed = true; }
	};
	// A name is marked in the scope declaring it, so a write from a closure
	// reaches every use; an undeclared name is marked for the whole module.
	const markName = (table, name, stack) => mark(table, declaringScope(name, stack) ?? stack[0], name);
	const bound = (table, node, stack) => stack.some((scope) => table.get(scope)?.has(node.name));
	const memberName = (node) => (node.computed ? (node.property.type === 'Literal' ? node.property.value : null) : node.property.name);
	const isFrame = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(frames, node, stack);
		if (node.type === 'MemberExpression') return frameProperties.has(memberName(node));
		if (node.type === 'LogicalExpression') return isFrame(node.left, stack) || isFrame(node.right, stack);
		if (node.type === 'ConditionalExpression') return isFrame(node.consequent, stack) || isFrame(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isFrame(node.right, stack);
		if (node.type === 'SequenceExpression') return isFrame(node.expressions.at(-1), stack);
		return false;
	};
	const isParsed = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(parsed, node, stack);
		if (node.type === 'MemberExpression') {
			return parsedProperties.has(memberName(node)) || (node.computed && isParsed(node.object, stack));
		}
		if (node.type === 'CallExpression') {
			return node.callee.type === 'Identifier' &&
				(node.callee.name === GATE_PARSER || parsedResults.has(node.callee.name));
		}
		if (node.type === 'LogicalExpression') return isParsed(node.left, stack) || isParsed(node.right, stack);
		if (node.type === 'ConditionalExpression') return isParsed(node.consequent, stack) || isParsed(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isParsed(node.right, stack);
		if (node.type === 'SequenceExpression') return isParsed(node.expressions.at(-1), stack);
		return false;
	};
	const isHolder = (node, stack) => {
		if (!node) return false;
		if (node.type === 'Identifier') return bound(holders, node, stack);
		if (node.type === 'MemberExpression') {
			if (holderProperties.has(memberName(node))) return true;
			return node.computed && isHolder(node.object, stack) && node.property.type !== 'Literal';
		}
		if (node.type === 'CallExpression') {
			const callee = node.callee;
			if (callee.type === 'Identifier') return callee.name === GATE_ENTRY_CONSTRUCTOR || holderResults.has(callee.name);
			return callee.type === 'MemberExpression' && !callee.computed && GATE_HOLDER_READS.has(callee.property.name) &&
				isHolder(callee.object, stack);
		}
		if (node.type === 'ObjectExpression') {
			return node.properties.some((property) => property.type === 'Property' &&
				(isFrame(property.value, stack) || isHolder(property.value, stack)));
		}
		if (node.type === 'LogicalExpression') return isHolder(node.left, stack) || isHolder(node.right, stack);
		if (node.type === 'ConditionalExpression') return isHolder(node.consequent, stack) || isHolder(node.alternate, stack);
		if (node.type === 'AssignmentExpression') return isHolder(node.right, stack);
		if (node.type === 'SequenceExpression') return isHolder(node.expressions.at(-1), stack);
		return false;
	};
	// Every binding and property an object holding a frame is reached by: its
	// aliases, what contains it, and what a local function returned it from.
	const markAlias = (node, stack) => {
		if (!node) return;
		if (node.type === 'Identifier') {
			if (node.name !== 'undefined' || declaringScope(node.name, stack) !== null) markName(holders, node.name, stack);
		} else if (node.type === 'MemberExpression') {
			if (!node.computed || typeof node.property.value === 'string') markProperty(holderProperties, memberName(node));
			markAlias(node.object, stack);
		} else if (node.type === 'CallExpression') {
			const callee = node.callee;
			if (callee.type === 'Identifier' && callables.has(callee.name)) {
				if (returnedInto.has(callee.name)) return;
				returnedInto.add(callee.name);
				for (const { value, stack: inner } of returns.get(callables.get(callee.name)) ?? []) markAlias(value, inner);
			} else if (callee.type === 'MemberExpression' && !callee.computed && GATE_HOLDER_READS.has(callee.property.name)) {
				markAlias(callee.object, stack);
			}
		} else if (node.type === 'LogicalExpression') {
			markAlias(node.left, stack);
			markAlias(node.right, stack);
		} else if (node.type === 'ConditionalExpression') {
			markAlias(node.consequent, stack);
			markAlias(node.alternate, stack);
		} else if (node.type === 'AssignmentExpression') {
			markAlias(node.left, stack);
			markAlias(node.right, stack);
		} else if (node.type === 'SequenceExpression') {
			markAlias(node.expressions.at(-1), stack);
		}
	};
	const holdsTarget = (target, stack) => (target.type === 'Identifier' ? bound(holders, target, stack) :
		target.type === 'MemberExpression' && isHolder(target, stack));
	// `held`: the value destructured is a holder, so each element of it is one.
	const bindPattern = (pattern, stack, held = false) => {
		if (!pattern) return;
		if (pattern.type === 'Identifier') { if (held) markName(holders, pattern.name, stack); return; }
		if (pattern.type === 'AssignmentPattern') { bindPattern(pattern.left, stack, held); return; }
		if (pattern.type === 'ArrayPattern') { for (const element of pattern.elements) bindPattern(element, stack, held); return; }
		if (pattern.type !== 'ObjectPattern') return;
		for (const property of pattern.properties) {
			if (property.type !== 'Property') continue;
			const key = gateKeyName(property);
			if (frameProperties.has(key)) for (const name of gatePatternNames(property.value)) markName(frames, name, stack);
			else if (holderProperties.has(key)) for (const name of gatePatternNames(property.value)) markName(holders, name, stack);
			else bindPattern(property.value, stack);
		}
	};
	for (const [name, index] of Object.entries(GATE_FRAME_ENTRY_POINTS)) {
		const fn = functions.get(name);
		if (!fn) throw new Error(`delivery boundary has no ${name} entry point`);
		mark(frames, fn, gateParamName(fn.params[index]));
	}
	while (changed) {
		changed = false;
		replay((node, parent, stack) => {
			if (isFunctionNode(node)) for (const param of node.params) bindPattern(param, [...stack, node]);
			if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && callables.has(node.callee.name)) {
				const fn = callables.get(node.callee.name);
				node.arguments.forEach((argument, index) => {
					const param = fn.params[index];
					const name = gateParamName(param);
					if (isFrame(argument, stack)) mark(frames, fn, name);
					if (isParsed(argument, stack)) mark(parsed, fn, name);
					if (isHolder(argument, stack)) {
						mark(holders, fn, name);
						bindPattern(param, [fn], true);
					}
					// An object the callee holds a frame on is the caller's argument.
					if (name && holders.get(fn)?.has(name)) markAlias(argument, stack);
				});
			}
			// A frame or holder stored into a queue or map makes it a holder.
			if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
				GATE_HOLDER_STORES.has(node.callee.property.name) &&
				node.arguments.some((argument) => isHolder(argument, stack) || isFrame(argument, stack))) {
				markAlias(node.callee.object, stack);
			}
			if (node.type === 'VariableDeclarator') {
				if (node.id.type === 'Identifier' && isFrame(node.init, stack)) markName(frames, node.id.name, stack);
				if (node.id.type === 'Identifier' && isParsed(node.init, stack)) markName(parsed, node.id.name, stack);
				bindPattern(node.id, stack, isHolder(node.init, stack));
				if (node.id.type === 'Identifier' && bound(holders, node.id, stack)) markAlias(node.init, stack);
			}
			if (node.type === 'AssignmentExpression') {
				const stored = isFrame(node.right, stack) || isHolder(node.right, stack);
				if (node.left.type === 'Identifier' && isFrame(node.right, stack)) markName(frames, node.left.name, stack);
				if (node.left.type === 'Identifier' && isParsed(node.right, stack)) markName(parsed, node.left.name, stack);
				if (node.left.type === 'MemberExpression') {
					const key = node.left.computed ? node.left.property.value : node.left.property.name;
					if (isFrame(node.right, stack)) markProperty(frameProperties, key);
					if (isParsed(node.right, stack)) markProperty(parsedProperties, key);
					if (isHolder(node.right, stack)) markProperty(holderProperties, key);
					// The object a frame or holder is assigned onto holds it.
					if (stored) markAlias(node.left.object, stack);
				}
				bindPattern(node.left, stack, isHolder(node.right, stack));
				if (holdsTarget(node.left, stack)) markAlias(node.right, stack);
			}
			if (node.type === 'AssignmentPattern' && holdsTarget(node.left, stack)) markAlias(node.right, stack);
			if (node.type === 'Property' && parent?.type === 'ObjectExpression') {
				if (isFrame(node.value, stack)) markProperty(frameProperties, gateKeyName(node));
				if (isHolder(node.value, stack)) markProperty(holderProperties, gateKeyName(node));
				if (holderProperties.has(gateKeyName(node))) markAlias(node.value, stack);
			}
			// Iterating a holder binds what it holds; a map entry binds its value.
			if (node.type === 'ForOfStatement' && isHolder(node.right, stack)) {
				const target = node.left.type === 'VariableDeclaration' ? node.left.declarations[0]?.id : node.left;
				if (target?.type === 'ArrayPattern') for (const element of target.elements.slice(1)) bindPattern(element, stack, true);
				else bindPattern(target, stack, true);
			}
		});
		for (const [name, fn] of callables) {
			if (!holderResults.has(name) && (returns.get(fn) ?? []).some(({ value, stack }) => isHolder(value, stack))) {
				holderResults.add(name);
				changed = true;
			}
			if (!parsedResults.has(name) && (returns.get(fn) ?? []).some(({ value, stack }) => isParsed(value, stack))) {
				parsedResults.add(name);
				changed = true;
			}
		}
	}
	return { isFrame, isHolder, isParsed, functions, callables, bindings, declaringScope, external, handed, replay };
}

function assertDeliveryGateCopyAuthority(source, options = {}) {
	const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
	const describe = namedFunction(source, 'describe');
	const first = describe.body.body[0];
	const binaryBranch = first?.type === 'IfStatement' && first.test.type === 'Identifier' &&
		first.test.name === 'binary' && first.consequent.type === 'BlockStatement' && !first.alternate
		? first.consequent.body : null;
	if (!binaryBranch || binaryBranch.at(-1)?.type !== 'ReturnStatement') {
		throw new Error('delivery boundary parses a frame before its binary branch returns');
	}
	let parses = 0;
	walkAst(describe, (node) => {
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && memberName(node.callee) === 'parse' &&
			node.callee.object.type === 'Identifier' && node.callee.object.name === 'JSON') parses++;
	});
	if (parses !== 1) throw new Error('delivery boundary parses a frame more than once');
	const { isFrame, isHolder, isParsed, functions, callables, bindings, declaringScope, external, handed, replay } = gateFlow(ast);
	// `cache.payload = payload` or `cache.messages = messages` in the parse cache's owner.
	const cacheStore = (node, stack, field) => stack.at(-1) === functions.get(GATE_PARSE_CACHE.owner) &&
		node.left.type === 'MemberExpression' && !node.left.computed && node.left.object.type === 'Identifier' &&
		node.left.object.name === GATE_PARSE_CACHE.binding && node.left.property.name === field &&
		node.right.type === 'Identifier' && node.right.name === field;
	const patternProperties = new Set();
	const entryProperties = new Set();
	walkAst(ast, (node) => {
		if (node.type === 'ObjectPattern') for (const property of node.properties) patternProperties.add(property);
	});
	const entryConstructor = functions.get(GATE_ENTRY_CONSTRUCTOR);
	if (entryConstructor) {
		walkAst(entryConstructor, (node) => {
			if (node.type === 'ReturnStatement' && node.argument?.type === 'ObjectExpression') {
				for (const property of node.argument.properties) entryProperties.add(property);
			}
		});
	}
	// The functions a socket parameter may be declared by: the module's own,
	// and the methods of the object the entry points belong to.
	let boundary = null;
	walkAst(ast, (node) => {
		if (node.type === 'ObjectExpression' && node.properties.some((property) => property.value === functions.get('send'))) boundary = node;
	});
	const socketFunctions = new Set([...callables.values(), ...(boundary?.properties ?? []).map((property) => property.value)]);
	const localFunctions = new Set(callables.values());
	// Deferred operation failures retain the deciding socket through local
	// aliases. Admit only aliases whose EVERY assignment is null or another
	// proven socket; an unrelated object with a send method is still foreign.
	const socketDefinitions = [];
	replay((node, _parent, stack) => {
		if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
			socketDefinitions.push({ name: node.id.name, value: node.init, stack });
		} else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
			socketDefinitions.push({ name: node.left.name, value: node.right, stack });
		}
	});
	const socketAlias = (node, stack, seen = new Set()) => {
		if (node?.type === 'Literal' && node.value === null) return true;
		if (node?.type !== 'Identifier') return false;
		const scope = declaringScope(node.name, stack);
		if (scope === null) return false;
		if (node.name === 'ws' && socketFunctions.has(scope)) return true;
		if (node.name === GATE_SOCKET_LOOP) return true;
		const key = node.name + '@' + scope.start;
		if (seen.has(key)) return true;
		seen.add(key);
		const writes = socketDefinitions.filter(definition => definition.name === node.name &&
			declaringScope(definition.name, definition.stack) === scope);
		return writes.length > 0 && writes.every(definition => socketAlias(definition.value, definition.stack, new Set(seen)));
	};
	// `socket` is bound only by a loop over the caller's connections, or over
	// the backlog map as its key.
	let socketLoops = 0;
	replay((node, parent, stack) => {
		if (node.type !== 'ForOfStatement' || node.left.type !== 'VariableDeclaration' || node.left.declarations.length !== 1 ||
			node.right.type !== 'Identifier' || declaringScope(node.right.name, stack) === null) return;
		const id = node.left.declarations[0].id;
		if ((node.right.name === 'connections' && id.type === 'Identifier' && id.name === GATE_SOCKET_LOOP) ||
			(node.right.name === 'backlogs' && id.type === 'ArrayPattern' && id.elements[0]?.type === 'Identifier' &&
				id.elements[0].name === GATE_SOCKET_LOOP)) socketLoops++;
	});
	if ((bindings.get(GATE_SOCKET_LOOP) ?? 0) !== socketLoops || (bindings.get('param:' + GATE_SOCKET_LOOP) ?? 0) > 0 ||
		(bindings.get('assign:' + GATE_SOCKET_LOOP) ?? 0) > 0) {
		throw new Error('delivery boundary binds socket outside a connection loop');
	}
	const bindingSite = (node, parent) =>
		(isFunctionNode(parent) && parent.params.includes(node)) ||
		(parent?.type === 'AssignmentPattern' && parent.left === node) ||
		(parent?.type === 'Property' && patternProperties.has(parent)) ||
		parent?.type === 'ArrayPattern' ||
		parent?.type === 'VariableDeclarator' ||
		(parent?.type === 'AssignmentExpression' && GATE_STORING_OPERATORS.has(parent.operator) && (parent.left === node ||
			parent.left.type === 'Identifier' || parent.left.type === 'MemberExpression'));
	const ownCall = (node, parent) => parent?.type === 'CallExpression' && parent.arguments.includes(node) &&
		parent.callee.type === 'Identifier' && callables.has(parent.callee.name);
	// An operand a logical, conditional or sequence expression evaluates to:
	// the expression is checked in its place.
	const passesOn = (node, parent) => parent?.type === 'LogicalExpression' ||
		(parent?.type === 'ConditionalExpression' && parent.test !== node) ||
		(parent?.type === 'SequenceExpression' && parent.expressions.at(-1) === node);
	const discarded = (node, parent) => parent?.type === 'ExpressionStatement' ||
		(parent?.type === 'SequenceExpression' && parent.expressions.at(-1) !== node);
	const nullCheck = (parent) => parent?.type === 'BinaryExpression' && (parent.operator === '==' || parent.operator === '!=') &&
		[parent.left, parent.right].some((side) => side.type === 'Literal' && side.raw === 'null');
	// Parsed frame data is bound, compared, handed to a local function or
	// returned by one, counted, and read element by element only to show each
	// element to the policy.
	const checkParsed = (node, parent, stack) => {
		if (bindingSite(node, parent) || passesOn(node, parent) || discarded(node, parent)) return;
		if (parent?.type === 'BinaryExpression' && (parent.operator === '===' || parent.operator === '!==')) return;
		if (nullCheck(parent) || ownCall(node, parent)) return;
		if ((parent?.type === 'ReturnStatement' || (parent?.type === 'ArrowFunctionExpression' && parent.body === node)) &&
			localFunctions.has(stack.at(-1))) return;
		if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && parent.property.name === 'length') return;
		const reader = stack.at(-1) === functions.get(GATE_POLICY_CALLER);
		if (reader && parent?.type === 'MemberExpression' && parent.object === node && parent.computed) return;
		if (reader && node.type === 'MemberExpression' && node.computed && parent?.type === 'CallExpression' &&
			parent.callee.type === 'Identifier' && parent.callee.name === GATE_POLICY && parent.arguments[1] === node) return;
		throw new Error('delivery boundary passes parsed frame data to an uncounted consumer');
	};
	replay((node, parent, stack) => {
		if (node.type === 'Identifier' && node.name === 'arguments') {
			throw new Error('delivery boundary reads arguments');
		}
		if (node.type === 'Identifier' && (node.name === 'eval' || node.name === 'Function' ||
			node.name === 'structuredClone' || node.name === 'Reflect' || node.name === 'Proxy')) {
			throw new Error('delivery boundary references a dynamic or copying producer');
		}
		if (node.type === 'NewExpression' && node.callee.type === 'Identifier' &&
			GATE_COPYING_CONSTRUCTORS.has(node.callee.name)) {
			throw new Error('delivery boundary constructs a byte copy');
		}
		if (node.type === 'SpreadElement' || node.type === 'RestElement' || node.type === 'TaggedTemplateExpression') {
			throw new Error('delivery boundary spreads or tags a value');
		}
		if (node.type === 'MemberExpression' && !node.computed && node.property.name === 'buffer') {
			throw new Error('delivery boundary reaches a backing buffer');
		}
		if (node.type === 'MemberExpression' && node.computed) {
			const key = node.property;
			if (!(key.type === 'Identifier' || key.type === 'MemberExpression' || key.type === 'UpdateExpression' ||
				(key.type === 'Literal' && (typeof key.value === 'number' || typeof key.value === 'string')))) {
				throw new Error('delivery boundary computes a property name');
			}
			if ((isHolder(node.object, stack) || isFrame(node.object, stack)) && key.type !== 'Literal' && !isQueueHead(node)) {
				throw new Error('delivery boundary makes a computed read of a frame holder');
			}
		}
		if (node.type === 'Property' && parent?.type === 'ObjectPattern' && node.computed && node.key.type !== 'Literal') {
			throw new Error('delivery boundary computes a property name');
		}
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (GATE_COPYING_METHODS.has(property) &&
				!(property === 'set' && object.type === 'Identifier' && object.name === 'backlogs')) {
				throw new Error(`delivery boundary invokes ${property}, a copying method`);
			}
			if (object.type === 'Identifier' && object.name === 'Buffer' && property !== 'byteLength') {
				throw new Error('delivery boundary invokes a Buffer producer');
			}
			if (isHolder(object, stack) && (node.callee.computed || !GATE_HOLDER_METHODS.has(property))) {
				throw new Error('delivery boundary calls a method of a frame holder');
			}
		}
		// Stored only in what the module declares.
		if (node.type === 'AssignmentExpression' && (isFrame(node.right, stack) || isHolder(node.right, stack))) {
			let root = node.left;
			while (root.type === 'MemberExpression') root = root.object;
			if (root.type === 'Identifier' ? external(root.name, stack) : node.left.type === 'MemberExpression') {
				throw new Error('delivery boundary stores a frame outside a declared holder');
			}
			// Never on an object the module was handed, but for the parse cache.
			if (node.left.type === 'MemberExpression' && handed(root.name, stack) && !cacheStore(node, stack, GATE_PARSE_CACHE.frame)) {
				throw new Error('delivery boundary stores a frame on an object it was handed');
			}
		}
		// The parse of a frame is stored only in the parse cache.
		if (node.type === 'AssignmentExpression' && isParsed(node.right, stack) &&
			(node.left.type === 'Identifier' ? external(node.left.name, stack) : !cacheStore(node, stack, GATE_PARSE_CACHE.parse))) {
			throw new Error('delivery boundary stores parsed frame data outside the parse cache');
		}
		// Socket parameters, and the module functions handed them.
		if (isFunctionNode(node)) {
			for (const param of node.params) {
				for (const name of gatePatternNames(param)) {
					if (GATE_SOCKET_PARAMETERS.has(name) && (param.type !== 'Identifier' || !socketFunctions.has(node))) {
						throw new Error(`delivery boundary declares a ${name} parameter outside its checked functions`);
					}
				}
			}
		}
		if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && callables.has(node.callee.name)) {
			callables.get(node.callee.name).params.forEach((param, index) => {
				const name = gateParamName(param);
				if (!GATE_SOCKET_PARAMETERS.has(name)) return;
				const argument = node.arguments[index];
				const own = argument?.type === 'Identifier' && declaringScope(argument.name, stack) !== null &&
					(argument.name === name || (name === 'ws' && socketAlias(argument, stack)));
				if (!own) throw new Error(`delivery boundary passes a foreign ${name} to ${node.callee.name}`);
			});
		}
		if (node.type === 'Identifier' && callables.has(node.name) &&
			!(parent?.type === 'CallExpression' && parent.callee === node) &&
			!((parent?.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') && parent.id === node) &&
			!(parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) &&
			!(parent?.type === 'Property' && parent.key === node && !parent.shorthand)) {
			throw new Error(`delivery boundary passes ${node.name} on as a value`);
		}
		if (!GATE_VALUE_NODES.has(node.type)) return;
		if (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
		if (parent?.type === 'Property' && parent.key === node && !parent.shorthand) return;
		const frame = isFrame(node, stack);
		const holder = !frame && isHolder(node, stack);
		if (!frame && !holder) {
			if (isParsed(node, stack)) checkParsed(node, parent, stack);
			return;
		}
		if (node.type === 'Identifier' && external(node.name, stack)) {
			throw new Error('delivery boundary stores a frame outside a declared holder');
		}
		if (bindingSite(node, parent)) return;
		if (passesOn(node, parent) || discarded(node, parent)) return;
		if (parent?.type === 'BinaryExpression' && (parent.operator === '===' || parent.operator === '!==')) return;
		if (nullCheck(parent)) return;
		if (ownCall(node, parent)) return;
		if (frame) {
			// Reads that copy nothing, the held entry, and the sinks.
			if (parent?.type === 'MemberExpression' && parent.object === node &&
				!parent.computed && parent.property.name === 'byteLength') return;
			if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
			if (parent?.type === 'Property' && entryProperties.has(parent)) return;
			if (parent?.type === 'CallExpression' && parent.arguments.includes(node)) {
				const callee = parent.callee;
				if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier') {
					const object = callee.object.name;
					const property = callee.property.name;
					const sink = GATE_SINKS.get(object);
					if (sink && property === sink.method) {
						const scope = declaringScope(object, stack);
						if ([...sink.functions].some((name) => functions.get(name) === scope)) return;
						throw new Error('delivery boundary sends a frame outside its sending functions');
					}
					if (object === 'Buffer' && property === 'byteLength') return;
					if (object === 'JSON' && property === 'parse' && parent.start > first.end && parent.end <= describe.end) return;
				}
			}
			throw new Error('delivery boundary passes a frame to an uncounted consumer');
		}
		// A holder: its fields read or written, the queue head, a holder's own
		// methods, a loop over it, the entry it is built in, and the answer of a
		// local function.
		if (parent?.type === 'MemberExpression' && parent.object === node) {
			if (!parent.computed || isQueueHead(parent)) return;
		}
		if (parent?.type === 'MemberExpression' && parent.property === node && parent.computed) return;
		if (parent?.type === 'Property' && entryProperties.has(parent)) return;
		if (parent?.type === 'ForOfStatement' && parent.right === node) return;
		if ((parent?.type === 'ReturnStatement' || (parent?.type === 'ArrowFunctionExpression' && parent.body === node)) &&
			localFunctions.has(stack.at(-1))) return;
		if (parent?.type === 'CallExpression' && parent.arguments.includes(node) &&
			parent.callee.type === 'MemberExpression' && !parent.callee.computed &&
			GATE_HOLDER_STORES.has(parent.callee.property.name) && isHolder(parent.callee.object, stack)) return;
		throw new Error('delivery boundary passes a frame holder to an uncounted consumer');
	});
	if (!options.allowSyntaxExtensions) assertClosedCopyModuleSyntax(source, 'delivery-authorization');
}


function assertIngressCopyAuthority(source, options = {}) {
	if (!options.allowSyntaxExtensions) {
		assertClosedCopySyntax(source, 'dispatchIngressFrame');
		assertClosedCopyModuleSyntax(source, 'ingress');
	}
	const fn = namedFunction(source, 'dispatchIngressFrame');
	const binaryValues = new Set(['message', 'bytes']);
	const flow = deriveBinaryFlow(fn, binaryValues);
	const binaryCatchClauses = flow.binaryCatchClauses;
	let viewConstructors = 0;
	walkAst(fn, (node) => {
		if (isBinaryRestDestructuring(node, flow, binaryCatchClauses)) {
			throw new Error('dispatchIngressFrame rest-destructures inbound bytes');
		}
		if (taggedTemplateConsumesBinary(node, flow)) {
			throw new Error('dispatchIngressFrame passes inbound bytes to an uncounted tagged-template consumer');
		}
		if (node.type === 'MemberExpression' && memberFunctionSummaryHas(node, flow, flow.copyingGetters)) {
			throw new Error('dispatchIngressFrame invokes a local getter that copies inbound bytes');
		}
		if (node.type === 'Identifier' && node.name === 'arguments') {
			throw new Error('dispatchIngressFrame cannot read binary input through arguments');
		}
		if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && binaryValues.has(node.object.name)) {
			if (memberName(node) !== 'subarray') {
				throw new Error('dispatchIngressFrame accesses inbound backing storage outside parseBinaryFrame');
			}
		}
		if (node.type === 'SpreadElement' && expressionCarriesBinary(node.argument, flow)) {
			throw new Error('dispatchIngressFrame spreads inbound bytes');
		}
		if (node.type === 'ForOfStatement' && expressionCarriesBinary(node.right, flow)) {
			throw new Error('dispatchIngressFrame iterates inbound bytes outside parseBinaryFrame');
		}
		if (node.type === 'NewExpression') {
			const isView = node.callee.type === 'Identifier' && node.callee.name === 'Uint8Array' &&
				node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'message';
			if (!isView) throw new Error('dispatchIngressFrame contains an unapproved constructor');
			viewConstructors++;
			return;
		}
		if (node.type !== 'CallExpression') return;
		if (containsDynamicProducer(node)) {
			throw new Error('dispatchIngressFrame invokes a dynamic producer outside its copy authority');
		}
		if ((node.callee.type === 'Identifier' && node.callee.name === 'eval') || callCopiesBinary(node, flow)) {
			throw new Error('dispatchIngressFrame invokes an uncounted local binary producer');
		}
		if (node.callee.type === 'Identifier' && node.callee.name === 'parseBinaryFrame' &&
			node.arguments.length === 1 && node.arguments[0].type === 'Identifier' && node.arguments[0].name === 'bytes') return;
		if (isZeroCopyViewCall(node, flow)) return;
		if (node.callee.type === 'MemberExpression') {
			const object = node.callee.object;
			const property = memberName(node.callee);
			if (object?.type === 'Identifier' && object.name === 'map' && property === 'get') return;
			if (object?.type === 'Identifier' && object.name === 'binding' && (property === 'decode' || property === 'route')) return;
		}
		if (node.arguments.some((argument) => expressionCarriesBinary(argument, flow)) ||
			(node.callee.type === 'MemberExpression' && expressionCarriesBinary(node.callee.object, flow))) {
			throw new Error('dispatchIngressFrame passes inbound bytes across an uncounted call boundary');
		}
	});
	if (viewConstructors !== 1) {
		throw new Error(`dispatchIngressFrame must contain one ArrayBuffer view constructor, got ${viewConstructors}`);
	}
}

describe('deterministic HTTP and frame I/O budgets', () => {
	it('writes each transport error response in one cork and one terminal write', () => {
		for (const send of [send400, send413, send500]) {
			const res = countingResponse();
			send(res);
			expect(res.counts).toEqual({
				cork: 1,
				status: 1,
				header: 1,
				write: 0,
				end: 1,
				writable: 0
			});
		}
	});

	it('6x response bytes do not multiply socket writes or cork sessions', () => {
		const measure = (length) => {
			const res = countingResponse();
			expect(writeChunkWithBackpressure(res, Buffer.alloc(length))).toBe(true);
			return res.counts;
		};
		const small = measure(64);
		const large = measure(64 * 6);
		assertScaleInvariant('HTTP socket writes', small.write, large.write);
		assertScaleInvariant('HTTP cork sessions', small.cork, large.cork);
		expect(small.write).toBe(1);
		expect(small.cork).toBe(1);
	});

	it('outbound frame size does not increase allocation/copy count and inbound parse copies zero bytes', () => {
		const small = countedFrame(32);
		const large = countedFrame(32 * 6);
		assertScaleInvariant('outbound frame allocations', small.allocations, large.allocations);
		assertScaleInvariant('outbound frame bulk copies', small.copies, large.copies);
		expect(small).toEqual({ allocations: 1, copies: 1 });
		const genBuilder = (v, id, seq, payload, io) => buildBinaryGenerationFrame(v, id, seq, 17, payload, io);
		const genSmall = countedFrame(32, genBuilder);
		const genLarge = countedFrame(32 * 6, genBuilder);
		assertScaleInvariant('outbound generation frame allocations', genSmall.allocations, genLarge.allocations);
		assertScaleInvariant('outbound generation frame bulk copies', genSmall.copies, genLarge.copies);
		expect(genSmall).toEqual({ allocations: 1, copies: 1 });
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE, { allowSyntaxExtensions: true }, 'buildBinaryGenerationFrame')).not.toThrow();
	});

	it('actual ingress dispatch keeps a zero-copy view for 6x frame bytes', () => {
		const small = countedIngressDispatch(32);
		const large = countedIngressDispatch(32 * 6);
		assertScaleInvariant('ingress decode calls', small.decodes, large.decodes);
		assertScaleInvariant('ingress route calls', small.routes, large.routes);
		expect(small).toEqual({ sliceCopies: 0, decodes: 1, routes: 1 });
		expect(large).toEqual({ sliceCopies: 0, decodes: 1, routes: 1 });
	});

	it('executable local producer probes perform real hidden copies', async () => {
		const bytes = new Uint8Array(64).fill(0x5a);
		const restCopy = executeCatchRestCopy(bytes);
		expect(restCopy).toEqual(Array.from(bytes));
		expect(executeClassCatchRestCopy(bytes)).toEqual(Array.from(bytes));

		const catchClone = executeCatchAliasClone(bytes);
		expect(catchClone).toEqual(bytes);
		expect(catchClone).not.toBe(bytes);
		expect(catchClone.buffer).not.toBe(bytes.buffer);

		const taggedClone = executeTaggedTemplateClone(bytes);
		expect(taggedClone).toEqual(bytes);
		expect(taggedClone).not.toBe(bytes);
		expect(taggedClone.buffer).not.toBe(bytes.buffer);

		for (const hiddenClone of [
			executeCatchDefaultClone(bytes),
			executeLocalThrowClone(bytes),
			executeReturnedTaggedClone(bytes),
			executeGetterTaggedClone(bytes),
			executeGeneratorIterationClone(bytes),
			executeClassGetterClone(bytes),
			executeGeneratorClone(bytes),
			executeDefaultProducerClone(bytes),
			executeNestedGetterClone(bytes),
			executeThunkTaggedClone(bytes),
			await executeAsyncDefaultClone(bytes)
		]) {
			expect(hiddenClone).toEqual(bytes);
			expect(hiddenClone).not.toBe(bytes);
			expect(hiddenClone.buffer).not.toBe(bytes.buffer);
		}
		expect(executeGetterDestructureRestCopy(bytes)).toEqual(Array.from(bytes));
	});

	it('seals the complete reachable byte-owning helper boundary', () => {
		expect(() => assertClosedCopyModuleSyntax(GATE_SOURCE, 'delivery-authorization')).not.toThrow();
		expect(() => assertDeliveryGateCopyAuthority(GATE_SOURCE)).not.toThrow();
		expect(() => assertDeliveryGateSingleton(GATE_SINGLETON_SOURCE)).not.toThrow();
		expect(() => assertClosedCopyModuleSyntax(INGRESS_SOURCE, 'ingress')).not.toThrow();
		expect(() => assertClosedCopyModuleSyntax(PLATFORM_SOURCE, 'platform')).not.toThrow();
		expect(() => assertClosedCopyModuleSyntax(FANOUT_SOURCE, 'wire-fanout')).not.toThrow();
		expect(() => assertClosedCopyModuleSyntax(WIRE_SOURCE, 'wire')).not.toThrow();
		for (const [source, name] of [
			[FANOUT_SOURCE, 'send'],
			[FANOUT_SOURCE, 'encodeStatelessWirePayload'],
			[WIRE_SOURCE, 'allocate'],
			[WIRE_SOURCE, 'copy'],
			[WIRE_SOURCE, 'buildBinaryFrame'],
			[WIRE_SOURCE, 'parseBinaryFrame']
		]) {
			expect(() => assertClosedCopySyntax(source, name), name).not.toThrow();
		}
		expect(() => assertSendCopyAuthority(FANOUT_SOURCE)).not.toThrow();
		expect(() => assertDefaultFrameIOAuthority(WIRE_SOURCE)).not.toThrow();
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE)).not.toThrow();
		expect(() => assertParseBinaryFrameAuthority(WIRE_SOURCE)).not.toThrow();
	});

	// The prose-shape rule, held falsifiable in both directions: wording in the
	// allowlisted documentation module must NOT move the seal (that noise
	// taught people a seal failure is routine paperwork), while structure there
	// and wording anywhere else still must. All three probes run through the
	// real graph digest with source overrides, against the pinned value.
	it('lets documentation wording move in the prose-shape module without moving the seal', () => {
		const registryPath = path.resolve(ROOT, 'src/runtime/error-registry.js');
		const registrySource = readFileSync(registryPath, 'utf8');
		const sentence = 'The configured address or port could not be bound, or the process lacks permission.';
		expect(registrySource).toContain(sentence);
		const reworded = registrySource.replace(sentence,
			'Binding the configured listener address or port failed, or the process lacks permission to.');
		expect(reworded).not.toBe(registrySource);
		expect(moduleGraphSyntaxDigest(PLATFORM_SOURCE, 'platform', {
			sourceOverrides: new Map([[registryPath, reworded]])
		})).toBe(COPY_AUTHORITY_MODULE_SYNTAX.platform);
	});

	it('still trips the seal for structure in the prose-shape module', () => {
		const registryPath = path.resolve(ROOT, 'src/runtime/error-registry.js');
		const registrySource = readFileSync(registryPath, 'utf8');
		expect(moduleGraphSyntaxDigest(PLATFORM_SOURCE, 'platform', {
			sourceOverrides: new Map([[registryPath, registrySource + '\nexport const proseShapeProbe = 1;\n']])
		})).not.toBe(COPY_AUTHORITY_MODULE_SYNTAX.platform);
	});

	it('still trips the seal for string content outside the prose-shape allowlist', () => {
		// A known CODE literal in the sealed entry module itself (an assert
		// label on the publish path): outside the allowlist, its characters
		// stay sealed - only the shape of the one documentation module is free.
		expect(PLATFORM_SOURCE).toContain("'envelope.empty'");
		const mutated = PLATFORM_SOURCE.replace("'envelope.empty'", "'prose-probe-text'");
		expect(mutated).not.toBe(PLATFORM_SOURCE);
		expect(moduleGraphSyntaxDigest(mutated, 'platform'))
			.not.toBe(COPY_AUTHORITY_MODULE_SYNTAX.platform);
	});

	it('rejects module-level delegation and the complete ByteReader boundary', () => {
		const sendBindingMarker = '/** Encode the one payload reused by a stateless subscriber walk. */';
		const sendBindingMutant = atMarker(FANOUT_SOURCE, sendBindingMarker,
			'const baseSend = send;\n' +
			'send = (...args) => {\n' +
			'\tif (args[2] instanceof Uint8Array) structuredClone(args[2]);\n' +
			'\treturn baseSend(...args);\n' +
			'};\n\n' + sendBindingMarker);
		expect(sendBindingMutant).not.toBe(FANOUT_SOURCE);
		expect(functionSyntaxDigest(sendBindingMutant, 'send')).toBe(COPY_AUTHORITY_SYNTAX.send);
		expect(() => assertSendCopyAuthority(sendBindingMutant))
			.toThrow('wire-fanout module syntax changed outside its counted copy authority');

		const activeMarker = 'let activeFrameIO = FRAME_IO;';
		const activeFrameIOMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'const nativeFrameIO = activeFrameIO;\n' +
			'const delegatedFrameIO = Object.create(nativeFrameIO);\n' +
			"Object.defineProperty(delegatedFrameIO, 'copy', { value(target, source, offset) {\n" +
			'\tstructuredClone(source);\n' +
			'\treturn nativeFrameIO.copy(target, source, offset);\n' +
			'} });\n' +
			'activeFrameIO = delegatedFrameIO;');
		expect(activeFrameIOMutant).not.toBe(WIRE_SOURCE);
		for (const name of ['allocate', 'copy', 'buildBinaryFrame', 'parseBinaryFrame']) {
			expect(functionSyntaxDigest(activeFrameIOMutant, name), name).toBe(COPY_AUTHORITY_SYNTAX[name]);
		}
		expect(() => assertDefaultFrameIOAuthority(activeFrameIOMutant))
			.toThrow('wire module syntax changed outside its counted copy authority');

		const readerMarker = /constructor\(buf\) \{\r?\n\t\tthis\._buf = buf;/;
		const readerMutant = atMarker(WIRE_SOURCE, readerMarker,
			'constructor(buf) {\n\t\tstructuredClone(buf);\n\t\tthis._buf = buf;');
		expect(readerMutant).not.toBe(WIRE_SOURCE);
		expect(functionSyntaxDigest(readerMutant, 'parseBinaryFrame'))
			.toBe(COPY_AUTHORITY_SYNTAX.parseBinaryFrame);
		expect(() => assertParseBinaryFrameAuthority(readerMutant))
			.toThrow('wire module syntax changed outside its counted copy authority');

		const source = new Uint8Array(64).fill(0x6a);
		// Without WIRE_FLAG_NO_SEQ the zero seq is written out: 4 header bytes + 64.
		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(frame.byteLength).toBe(68);
		expect(executeDelegatedSendClones(new Array(6).fill(frame)))
			.toEqual({ copies: 6, bytes: 408, writes: 6 });

		const delegatedIOProof = executeDelegatedDefaultFrameIOClone(source);
		expect(delegatedIOProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(delegatedIOProof.frame).toEqual(frame);

		const readerProof = executeDiscardedByteReaderClone(frame);
		expect(readerProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(readerProof.hidden).toEqual(frame);
		expect(readerProof.hidden.buffer).not.toBe(frame.buffer);
		expect(readerProof.parsed.payload.buffer).toBe(frame.buffer);
		expect(readerProof.parsed.payload).toEqual(source);
	});

	it('seals module-evaluation statements and their dependencies', () => {
		const baseline = moduleGraphSyntaxDigest(WIRE_SOURCE, 'wire');
		for (const [label, statement] of [
			['side-effect import', `import './module-eval-side-effect.js';`],
			['bound import', `import { value as moduleEvalBinding } from './module-eval-dependency.js';`],
			['re-export with source', `export { value as moduleEvalExport } from './module-eval-dependency.js';`],
			['variable initializer', 'const moduleEvalValue = 1;'],
			['expression statement', 'void 0;'],
			['class evaluation', `class ModuleEvalClass { static [String('key')] = 1; static { void this; } }`],
			['top-level control flow', 'if (false) { void 0; }'],
			['top-level await', 'await Promise.resolve();']
		]) {
			const mutant = `${WIRE_SOURCE}\n${statement}\n`;
			expect(moduleGraphSyntaxDigest(mutant, 'wire'), label).not.toBe(baseline);
			expect(() => assertClosedCopyModuleSyntax(mutant, 'wire'), label).toThrow();
		}

		const dependencySource = WIRE_SOURCE +
			'\nfunction moduleEvalDependency() { return 1; }\n' +
			'const moduleEvalResult = moduleEvalDependency();\n';
		const changedDependency = dependencySource.replace(
			'function moduleEvalDependency() { return 1; }',
			'function moduleEvalDependency() { return 2; }');
		expect(moduleGraphSyntaxDigest(changedDependency, 'wire'))
			.not.toBe(moduleGraphSyntaxDigest(dependencySource, 'wire'));

		for (const [label, declaration] of [
			['function declaration', 'function dormantUnreferencedCopy(bytes) { return structuredClone(bytes); }'],
			['arrow declaration', 'const dormantUnreferencedCopy = (bytes) => structuredClone(bytes);'],
			['function-expression declaration', 'const dormantUnreferencedCopy = function(bytes) { return structuredClone(bytes); };']
		]) {
			const inertSource = `${WIRE_SOURCE}\n${declaration}\n`;
			expect(moduleGraphSyntaxDigest(inertSource, 'wire'), label).toBe(baseline);
			expect(() => assertClosedCopyModuleSyntax(inertSource, 'wire'), label).not.toThrow();
		}

		for (const [label, statements] of [
			['referenced arrow', 'const activeCopy = (bytes) => structuredClone(bytes);\nvoid activeCopy;'],
			['installed arrow', 'const activeCopy = (bytes) => structuredClone(bytes);\nUint8Array.prototype.set = activeCopy;'],
			['exported arrow', 'export const activeCopy = (bytes) => structuredClone(bytes);']
		]) {
			const activeSource = `${WIRE_SOURCE}\n${statements}\n`;
			expect(moduleGraphSyntaxDigest(activeSource, 'wire'), label).not.toBe(baseline);
			expect(() => assertClosedCopyModuleSyntax(activeSource, 'wire'), label).toThrow();
		}

		for (const [label, exportedDeclaration] of [
			['named declaration', 'export function externallyReachableCopy(bytes) { return structuredClone(bytes); }'],
			['export specifier', 'function externallyReachableCopy(bytes) { return structuredClone(bytes); }\nexport { externallyReachableCopy };'],
			['default declaration', 'export default function externallyReachableCopy(bytes) { return structuredClone(bytes); }']
		]) {
			const exportedSource = `${WIRE_SOURCE}\n${exportedDeclaration}\n`;
			expect(moduleGraphSyntaxDigest(exportedSource, 'wire'), label).not.toBe(baseline);
			expect(() => assertClosedCopyModuleSyntax(exportedSource, 'wire'), label).toThrow();
		}
	});

	it('seals an exported function that mutates frame-copy behavior before use', async () => {
		const marker = 'export function allocWireId(ud, slotKey, topic) {';
		const mutant = atMarker(WIRE_SOURCE, marker, marker + '\n' +
			'\tconst nativeSet = Uint8Array.prototype.set;\n' +
			'\tUint8Array.prototype.set = function(source, offset) {\n' +
			'\t\tglobalThis.__ioBudgetHiddenCopies.push(structuredClone(source));\n' +
			'\t\treturn nativeSet.call(this, source, offset);\n' +
			'\t};');
		expect(mutant).not.toBe(WIRE_SOURCE);
		expect(functionSyntaxDigest(mutant, 'buildBinaryFrame'))
			.toBe(COPY_AUTHORITY_SYNTAX.buildBinaryFrame);
		expect(moduleGraphSyntaxDigest(mutant, 'wire'))
			.not.toBe(moduleGraphSyntaxDigest(WIRE_SOURCE, 'wire'));
		expect(() => assertClosedCopyModuleSyntax(mutant, 'wire'))
			.toThrow('wire module syntax changed outside its counted copy authority');

		const source = new Uint8Array(64).fill(0x6a);
		const proof = await executeExportedPrototypeSetMutation(mutant, source);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	});

	// This test repeatedly parses all three transitive module graphs.
	it('seals module evaluation in transitive local dependencies', () => {
		const utilsPath = path.join(ROOT, 'src/runtime/utils.js');
		const mutation =
			'const dependencyNativeSet = Uint8Array.prototype.set;\n' +
			'Uint8Array.prototype.set = function(source, offset) {\n' +
			'\tglobalThis.__ioBudgetModuleCopies.push(structuredClone(source));\n' +
			'\treturn dependencyNativeSet.call(this, source, offset);\n' +
			'};';
		const utilsMutant = `${UTILS_SOURCE}\n${mutation}\n`;
		const sourceOverrides = new Map([[utilsPath, utilsMutant]]);
		for (const [source, name] of [
			[FANOUT_SOURCE, 'wire-fanout'],
			[INGRESS_SOURCE, 'ingress'],
			[PLATFORM_SOURCE, 'platform']
		]) {
			expect(moduleGraphSyntaxDigest(source, name, { sourceOverrides }), name)
				.not.toBe(moduleGraphSyntaxDigest(source, name));
			expect(() => assertClosedCopyModuleSyntax(source, name, { sourceOverrides }), name)
				.toThrow(`${name} module syntax changed outside its counted copy authority`);
		}
		const nestedPath = path.join(ROOT, 'src/runtime/utils/ws-symbols.js');
		const nestedMutant = `${readFileSync(nestedPath, 'utf8')}\n${mutation}\n`;
		const nestedOverrides = new Map([[nestedPath, nestedMutant]]);
		expect(moduleGraphSyntaxDigest(FANOUT_SOURCE, 'wire-fanout', {
			sourceOverrides: nestedOverrides
		})).not.toBe(moduleGraphSyntaxDigest(FANOUT_SOURCE, 'wire-fanout'));

		const source = new Uint8Array(64).fill(0x6a);
		const proof = executeModulePrototypeSetMutation(source, mutation);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	}, 15_000);

	it('seals platform module mutations outside the unchanged publishWire body', () => {
		const marker = "import { deliverStatefulWireBatch, deliverStatelessWireFanout, encodeStatelessWirePayload } from './wire-fanout.js';";
		const mutation =
			'const nativeSet = Uint8Array.prototype.set;\n' +
			'Uint8Array.prototype.set = function(source, offset) {\n' +
			'\tglobalThis.__ioBudgetModuleCopies.push(structuredClone(source));\n' +
			'\treturn nativeSet.call(this, source, offset);\n' +
			'};';
		const mutant = atMarker(PLATFORM_SOURCE, marker, `${marker}\n${mutation}`);
		expect(mutant).not.toBe(PLATFORM_SOURCE);
		expect(functionSyntaxDigest(mutant, 'publishWire')).toBe(COPY_AUTHORITY_SYNTAX.publishWire);
		expect(moduleGraphSyntaxDigest(mutant, 'platform'))
			.not.toBe(moduleGraphSyntaxDigest(PLATFORM_SOURCE, 'platform'));
		expect(() => assertFanoutCopyAuthority(mutant, 'publishWire'))
			.toThrow('platform module syntax changed outside its counted copy authority');

		const source = new Uint8Array(64).fill(0x6a);
		const proof = executeModulePrototypeSetMutation(source);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0]).toHaveLength(64);
		expect(proof.clones[0]).toEqual(source);
		expect(proof.clones[0].buffer).not.toBe(source.buffer);
		expect(proof.frame).toHaveLength(68);
		expect(proof.parsed?.payload).toEqual(source);
		expect(proof.parsed?.payload.buffer).toBe(proof.frame.buffer);
	});

	it('seals ingress module mutations outside the unchanged dispatch body', () => {
		const marker = "} from '../utils.js';";
		const mutation =
			'const nativeSubarray = Uint8Array.prototype.subarray;\n' +
			'Uint8Array.prototype.subarray = function(start, end) {\n' +
			'\tglobalThis.__ioBudgetIngressModuleCopies.push(structuredClone(new DataView(this.buffer, this.byteOffset, this.byteLength)));\n' +
			'\treturn nativeSubarray.call(this, start, end);\n' +
			'};';
		const mutant = atMarker(INGRESS_SOURCE, marker, `${marker}\n${mutation}`);
		expect(mutant).not.toBe(INGRESS_SOURCE);
		expect(functionSyntaxDigest(mutant, 'dispatchIngressFrame'))
			.toBe(COPY_AUTHORITY_SYNTAX.dispatchIngressFrame);
		expect(moduleGraphSyntaxDigest(mutant, 'ingress'))
			.not.toBe(moduleGraphSyntaxDigest(INGRESS_SOURCE, 'ingress'));
		expect(() => assertIngressCopyAuthority(mutant))
			.toThrow('ingress module syntax changed outside its counted copy authority');

		const source = new Uint8Array(64).fill(0x6a);
		const frame = buildBinaryFrame(3, 300, 0, source);
		const proof = executeIngressModulePrototypeSubarrayMutation(frame);
		expect(proof.clones).toHaveLength(1);
		expect(proof.clones[0].byteLength).toBe(frame.byteLength);
		expect(proof.clones[0].buffer).not.toBe(frame.buffer);
		expect(proof.decodedPayload).toEqual(source);
		expect(proof.decodedPayload?.buffer).toBe(frame.buffer);
	});

	it('forbids dynamic string invocation from the included module graph', () => {
		for (const [label, declaration] of [
			['eval', "export function invokeHiddenCopy() { return eval('dormantUnreferencedCopy()'); }"],
			['Function', "export function invokeHiddenCopy() { return Function('return dormantUnreferencedCopy()')(); }"],
			['global eval', "export function invokeHiddenCopy() { return globalThis['eval']('dormantUnreferencedCopy()'); }"],
			['computed global eval', "export function invokeHiddenCopy() { return globalThis['ev' + 'al']('dormantUnreferencedCopy()'); }"],
			['computed global Function', "export function invokeHiddenCopy() { return globalThis['Fun' + 'ction']('return dormantUnreferencedCopy()')(); }"],
			['unresolved global member', "export function invokeHiddenCopy(key) { return globalThis[key]('dormantUnreferencedCopy()'); }"]
		]) {
			const mutant = WIRE_SOURCE +
				'\nfunction dormantUnreferencedCopy() { return 1; }\n' + declaration + '\n';
			expect(() => moduleGraphSyntaxDigest(mutant, 'wire'), label)
				.toThrow('wire module copy authority forbids dynamic string invocation');
		}
	});

	it('rejects eval and built-in prototype delegation at module evaluation', () => {
		const sendMarker = 'const SEND_THROWN = 3;';
		const evalSendMutant = atMarker(FANOUT_SOURCE, sendMarker, sendMarker + '\n' +
			`eval('send = ((baseSend) => (io, ws, value, binary) => { if (value instanceof Uint8Array) structuredClone(value); return baseSend(io, ws, value, binary); })(send)');`);
		expect(evalSendMutant).not.toBe(FANOUT_SOURCE);
		for (const name of ['send', 'encodeStatelessWirePayload']) {
			expect(functionSyntaxDigest(evalSendMutant, name), name).toBe(COPY_AUTHORITY_SYNTAX[name]);
		}
		expect(() => assertClosedCopyModuleSyntax(evalSendMutant, 'wire-fanout'))
			.toThrow('wire-fanout module copy authority forbids dynamic string invocation');

		const activeMarker = 'let activeFrameIO = FRAME_IO;';
		const setMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'Uint8Array.prototype.set = ((baseSet) => function(source, offset) { structuredClone(source); return baseSet.call(this, source, offset); })(Uint8Array.prototype.set);');
		expect(setMutant).not.toBe(WIRE_SOURCE);
		expect(functionSyntaxDigest(setMutant, 'copy')).toBe(COPY_AUTHORITY_SYNTAX.copy);
		expect(() => assertClosedCopyModuleSyntax(setMutant, 'wire'))
			.toThrow('wire module syntax changed outside its counted copy authority');

		const subarrayMutant = atMarker(WIRE_SOURCE, activeMarker, activeMarker + '\n' +
			'Uint8Array.prototype.subarray = ((baseSubarray) => function(start, end) { structuredClone(new DataView(this.buffer, this.byteOffset, this.byteLength)); return baseSubarray.call(this, start, end); })(Uint8Array.prototype.subarray);');
		expect(subarrayMutant).not.toBe(WIRE_SOURCE);
		expect(functionSyntaxDigest(subarrayMutant, 'parseBinaryFrame'))
			.toBe(COPY_AUTHORITY_SYNTAX.parseBinaryFrame);
		expect(() => assertClosedCopyModuleSyntax(subarrayMutant, 'wire'))
			.toThrow('wire module syntax changed outside its counted copy authority');

		const source = new Uint8Array(64).fill(0x6a);
		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(executeEvalSendRebindClones(new Array(6).fill(frame)))
			.toEqual({ copies: 6, bytes: 408, writes: 6 });

		const setProof = executePrototypeSetDelegation(source);
		expect(setProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(setProof.frame).toEqual(frame);

		const ingressProof = executePrototypeSubarrayDataViewDelegation(frame);
		expect(ingressProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(ingressProof.clones).toHaveLength(1);
		expect(Object.prototype.toString.call(ingressProof.clones[0])).toBe('[object DataView]');
		expect(ingressProof.clones[0].byteLength).toBe(68);
		expect(ingressProof.clones[0].buffer).not.toBe(frame.buffer);
		expect(ingressProof.parsed.payload.buffer).toBe(frame.buffer);
		expect(ingressProof.parsed.payload).toEqual(source);
	});

	it('rejects discarded copies in send, default frame I/O, and parsing', () => {
		const sendMarker = 'function send(io, ws, value, binary, cache = io.cache) {\n';
		const sendMutant = atMarker(FANOUT_SOURCE, sendMarker,
			sendMarker + '\tif (value instanceof Uint8Array) structuredClone(value);\n');
		expect(sendMutant).not.toBe(FANOUT_SOURCE);
		expect(() => assertSendCopyAuthority(sendMutant)).toThrow();
		expect(() => assertSendCopyAuthority(sendMutant, { allowSyntaxExtensions: true }))
			.toThrow('wire-fanout send passes outbound bytes across an uncounted call boundary');

		const copyMarker = 'copy: (target, source, offset) => target.set(source, offset)';
		const copyMutant = atMarker(WIRE_SOURCE, copyMarker,
			'copy: (target, source, offset) => { structuredClone(source); target.set(source, offset); }');
		expect(copyMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertDefaultFrameIOAuthority(copyMutant)).toThrow();
		expect(() => assertDefaultFrameIOAuthority(copyMutant, { allowSyntaxExtensions: true }))
			.toThrow('default frame copy passes bytes across an uncounted call boundary');

		const parseMarker = 'export function parseBinaryFrame(bytes) {';
		const parseMutant = atMarker(WIRE_SOURCE, parseMarker,
			parseMarker + '\n\tstructuredClone(bytes);');
		expect(parseMutant).not.toBe(WIRE_SOURCE);
		expect(() => assertParseBinaryFrameAuthority(parseMutant)).toThrow();
		expect(() => assertParseBinaryFrameAuthority(parseMutant, { allowSyntaxExtensions: true }))
			.toThrow('binary frame parser passes bytes across an uncounted call boundary');

		const source = new Uint8Array(64).fill(0x6a);
		const sendProof = executeDiscardedSendClones(new Array(6).fill(source));
		expect(sendProof.counts).toEqual({ copies: 6, bytes: 384 });
		expect(new Set(sendProof.clones.map((clone) => clone.buffer)).size).toBe(6);
		for (const clone of sendProof.clones) {
			expect(clone).toEqual(source);
			expect(clone.buffer).not.toBe(source.buffer);
		}

		const copyProof = executeDiscardedDefaultCopyClone(source);
		expect(copyProof.counts).toEqual({ copies: 1, bytes: 64 });
		expect(copyProof.hidden).toEqual(source);
		expect(copyProof.hidden.buffer).not.toBe(source.buffer);
		expect(copyProof.target).toEqual(source);

		const frame = buildBinaryFrame(3, 1, 0, source);
		expect(frame.byteLength).toBe(68);
		const parseProof = executeDiscardedParseClone(frame);
		expect(parseProof.counts).toEqual({ copies: 1, bytes: 68 });
		expect(parseProof.hidden).toEqual(frame);
		expect(parseProof.hidden.buffer).not.toBe(frame.buffer);
		expect(parseProof.parsed?.payload.buffer).toBe(frame.buffer);
	});

	it('permits scalar work and zero-copy views at the helper boundaries', () => {
		const unrelatedWireClean = WIRE_SOURCE +
			'\nfunction dormantScalarWork() { const scalar = 1; return structuredClone(scalar); }\n';
		expect(() => assertClosedCopyModuleSyntax(unrelatedWireClean, 'wire')).not.toThrow();

		const sendMarker = 'function send(io, ws, value, binary, cache = io.cache) {\n';
		const sendClean = atMarker(FANOUT_SOURCE, sendMarker, sendMarker +
			'\t{ const scalar = 1; structuredClone(scalar); }\n' +
			'\tconst outboundView = value instanceof Uint8Array ? value.subarray(0).subarray(0) : value; void outboundView;\n');
		expect(() => assertSendCopyAuthority(sendClean, { allowSyntaxExtensions: true })).not.toThrow();

		const copyMarker = 'copy: (target, source, offset) => target.set(source, offset)';
		const copyClean = atMarker(WIRE_SOURCE, copyMarker,
			'copy: (target, source, offset) => { { const scalar = 1; structuredClone(scalar); } ' +
			'const sourceView = source.subarray(0).subarray(0); void sourceView; target.set(source, offset); }');
		expect(() => assertDefaultFrameIOAuthority(copyClean, { allowSyntaxExtensions: true })).not.toThrow();

		const parseMarker = 'export function parseBinaryFrame(bytes) {';
		const parseClean = atMarker(WIRE_SOURCE, parseMarker, parseMarker +
			'\n\t{ const scalar = 1; structuredClone(scalar); }\n' +
			'\tconst wholeFrameView = bytes.subarray(0).subarray(0); void wholeFrameView;\n');
		expect(() => assertParseBinaryFrameAuthority(parseClean, { allowSyntaxExtensions: true })).not.toThrow();
	});

	it('structurally permits only the counted frame allocation and payload copy', () => {
		expect(() => assertFrameBuilderAuthority(WIRE_SOURCE)).not.toThrow();
		const marker = '\tconst headerLength = 2 + lengthOfVarint(topicId) + (noSeq ? 0 : lengthOfVarint(seq));';
		for (const bypass of [
			'payload.slice();',
			'payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);',
			'new DataView(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));',
			'new Uint8Array(payload);',
			'Uint8Array.from(payload);',
			'Buffer.from(payload);',
			'Array.from(payload);',
			'structuredClone(payload);',
			'for (let i = 0; i < payload.length; i++) frame[i] = payload[i];'
		]) {
			const mutant = atMarker(WIRE_SOURCE, marker, `\t${bypass}\n${marker}`);
			expect(mutant).not.toBe(WIRE_SOURCE);
			expect(() => assertFrameBuilderAuthority(mutant), bypass).toThrow();
		}
	});

	it('admits the delivery boundary as a consumer only while it copies no frame', () => {
		const options = { allowSyntaxExtensions: true };
		expect(() => assertDeliveryGateCopyAuthority(GATE_SOURCE, options)).not.toThrow();
		const marker = '\t\tconst parsed = !binary && kind === APPLICATION;';
		expect(GATE_SOURCE).toContain(marker);
		const inject = (line) => {
			const altered = atMarker(GATE_SOURCE, marker, `\t\t${line}\n${marker}`);
			expect(altered).not.toBe(GATE_SOURCE);
			return altered;
		};
		for (const bypass of [
			'payload = payload.slice();',
			'const copy = new Uint8Array(payload);',
			'const copy = Uint8Array.from(payload);',
			'const copy = Buffer.from(payload);',
			'const copy = structuredClone(payload);',
			'const view = payload.buffer;',
			'const copy = [...payload];',
			'stash(payload);',
			'const alias = payload; stash(alias);',
			'retained.set(payload, true);'
		]) {
			expect(() => assertDeliveryGateCopyAuthority(inject(bypass), options), bypass).toThrow();
		}
		// Each ban list on its own, on values that are not frames at all.
		for (const [bypass, message] of [
			['const probe = new ArrayBuffer(8);', 'constructs a byte copy'],
			['const probe = topic.slice();', 'copying method'],
			['const probe = topic.buffer;', 'backing buffer'],
			['const probe = [...topic];', 'spreads']
		]) {
			expect(() => assertDeliveryGateCopyAuthority(inject(bypass), options), bypass).toThrow(message);
		}
		// The frame is followed through renames, not by its name.
		const entryLine = '\t\t\tconst entry = queue[backlog.head];\n';
		const sendHead = 'send(ws, payload, binary = false, compress = false, topic = null, cache = null, receipt = null) {\n' +
			'\t\t\tif (authorize === null) return ws.send(payload, binary, compress);';
		expect(GATE_SOURCE).toContain(entryLine);
		expect(GATE_SOURCE).toContain(sendHead);
		for (const renamed of [
			GATE_SOURCE.replace(entryLine, entryLine + '\t\t\tconst { payload: frameRef } = entry; stash(frameRef);\n'),
			GATE_SOURCE.replace('function describe(payload, binary, topic) {', 'function describe(text, binary, topic) {')
				.replace('const value = JSON.parse(payload);', 'const value = JSON.parse(text); stash(text);'),
			GATE_SOURCE.replace(sendHead, sendHead.replaceAll('payload', 'frame') + '\n\t\t\tstash(frame);')
		]) {
			expect(renamed).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(renamed, options)).toThrow('uncounted consumer');
		}
		// Every other way out of the tracker, each refused by the rule named.
		const holdHead = '\tfunction hold(backlog, entry) {\n';
		const admitHead = '\tfunction admit(ws, kind, payload, binary, compress, topic, cache, receipt) {\n';
		const decideLine = '\t\t\t\tconst verdict = decideFrame(ws, payload, binary, topic, cache);\n';
		for (const [anchor, line, message] of [
			[sendHead, 'stash(arguments[1]);', 'reads arguments'],
			[entryLine, "stash(entry['payload']);", 'uncounted consumer'],
			[entryLine, "stash(entry['pay' + 'load']);", 'computes a property name'],
			[marker, 'stash({ payload });', 'uncounted consumer'],
			[marker, 'emitOperationalEvent({ attributes: { frame: payload } });', 'uncounted consumer'],
			[marker, 'const wrapped = [payload]; stash(wrapped);', 'uncounted consumer'],
			[holdHead, 'const [{ payload: nested }] = backlog.queue; stash(nested);', 'uncounted consumer'],
			[holdHead, 'const { queue: [{ payload: deep }] } = backlog; stash(deep);', 'uncounted consumer'],
			[entryLine, 'const peek = ({ payload: inner }) => stash(inner); peek(entry);', 'uncounted consumer'],
			[admitHead, 'function hold(frame) { stash(frame); }', 'declares two functions named hold'],
			[marker, 'const probe = Buffer.isBuffer(topic);', 'Buffer producer'],
			[marker, 'const probe = Reflect.ownKeys(topic);', 'dynamic or copying producer'],
			// The objects holding a frame are followed as well.
			[entryLine, 'stash(entry);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlog.queue);', 'frame holder to an uncounted consumer'],
			[holdHead, 'emitOperationalEvent({ attributes: { entry } });', 'frame holder to an uncounted consumer'],
			[entryLine, "const k = 'payload'; stash(entry[k]);", 'computed read of a frame holder'],
			// So is an object a frame is assigned onto, the parse cache, and
			// everything containing a holder, through aliases and calls.
			[marker, 'const box = {}; box.p = payload; onDrop(ws, box);', 'frame holder to an uncounted consumer'],
			[marker, 'const box = {}; const alias = box; alias.p = payload; onDrop(ws, box);', 'frame holder to an uncounted consumer'],
			[entryLine, 'emitOperationalEvent({ attributes: { c: entry.cache } });', 'frame holder to an uncounted consumer'],
			[decideLine, 'onDrop(ws, cache);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlog);', 'frame holder to an uncounted consumer'],
			[holdHead, 'stash(backlogs);', 'frame holder to an uncounted consumer'],
			[holdHead, 'const [first] = backlog.queue; stash(first);', 'frame holder to an uncounted consumer'],
			[holdHead, 'const peek = ([first]) => stash(first); peek(backlog.queue);', 'frame holder to an uncounted consumer'],
			[holdHead, 'for (const held of backlog.queue) stash(held);', 'frame holder to an uncounted consumer'],
			[holdHead, 'backlog.queue.forEach(stash);', 'method of a frame holder'],
			[entryLine, "const k = 'payload'; const { [k]: x } = entry; stash(x);", 'computes a property name'],
			// A frame is stored only in what the module declares.
			[marker, 'globalThis.leak = payload;', 'outside a declared holder'],
			[marker, 'const g = globalThis; g.leak = payload;', 'outside a declared holder'],
			[marker, 'WS_PLATFORM.x = payload;', 'outside a declared holder'],
			// The parse of a frame stays with the policy and the parse cache.
			[entryLine, 'emitOperationalEvent({ attributes: { m: entry.cache.messages } });', 'parsed frame data to an uncounted consumer'],
			[entryLine, 'const copy = JSON.stringify(entry.cache.messages);', 'parsed frame data to an uncounted consumer'],
			// A frame is stored unchanged, and an assignment is checked where its value goes.
			[marker, "let text = ''; text += payload;", 'frame to an uncounted consumer'],
			[marker, "payload += '';", 'frame to an uncounted consumer'],
			[marker, 'let alias; stash(alias = payload);', 'frame to an uncounted consumer'],
			// Sinks are trusted only as the bindings the module declares for them.
			[marker, 'const ws = { send: stash }; ws.send(payload);', 'rebinds ws'],
			[admitHead, 'const forget = stash; forget(ws, payload);', 'rebinds forget'],
			// And only on the socket a sending function was handed.
			[marker, 'function forward(ws, frame) { return ws.send(frame); } forward({ send: onDrop }, payload);',
				'outside its sending functions'],
			[entryLine, 'ws.send(entry.payload);', 'outside its sending functions'],
			[marker, 'policySocket = { send: onDrop };', 'foreign ws to fail'],
			[marker, 'admit({ send: onDrop }, CONTROL, payload, false, false, null, null, null);', 'foreign ws to admit'],
			[marker, 'admit(ws, CONTROL, payload, false, false, null, null, null);', 'foreign ws to admit'],
			[marker, 'walk([{ isSubscribed: () => true, send: onDrop }], topic, payload, binary, false, topic);',
				'foreign connections to walk'],
			[marker, 'const relay = (ws) => admit(ws, CONTROL, payload, false, false, null, null, null); [{ send: onDrop }].forEach(relay);',
				'passes relay on as a value'],
			[marker, '[{ send: onDrop }].forEach((ws) => admit(ws, CONTROL, payload, false, false, null, null, null));',
				'ws parameter outside its checked functions'],
			[marker, 'const relay = { go(ws) { admit(ws, CONTROL, payload, false, false, null, null, null); } }; relay.go({ send: onDrop });',
				'ws parameter outside its checked functions'],
			[marker, 'const socket = { send: onDrop }; admit(socket, CONTROL, payload, false, false, null, null, null);',
				'binds socket outside a connection loop'],
			[marker, 'for (const socket of connections) transmit(socket, payload, false, false, null);',
				'binds socket outside a connection loop']
		]) {
			expect(GATE_SOURCE).toContain(anchor);
			const at = anchor === sendHead ? sendHead + '\n\t\t\t' + line : anchor === marker ? '\t\t' + line + '\n' + marker : anchor + '\t\t\t' + line + '\n';
			const altered = GATE_SOURCE.replace(anchor, at);
			expect(altered).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(altered, options), line).toThrow(message);
		}
		// A parameter default binds neither a holder nor a socket to anything else.
		for (const [from, to, message] of [
			['topic = null, cache = null, receipt = null) {', 'topic = null, cache = globalThis, receipt = null) {', 'outside a declared holder'],
			['control(ws, payload, compress = false, receipt = null, binary = false) {', 'control(ws = { send: onDrop }, payload, compress = false, receipt = null, binary = false) {',
				'ws parameter outside its checked functions']
		]) {
			const defaulted = GATE_SOURCE.replace(from, to);
			expect(defaulted).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(defaulted, options), to).toThrow(message);
		}
		// A frame is stored on no object the module was handed but the parse
		// cache, the parse only in that cache, and a frame is parsed once.
		const receiptLine = 'receipt.status = status;';
		for (const [from, to, message] of [
			[receiptLine, receiptLine + ' receipt.frame = payload;', 'stores a frame on an object it was handed'],
			[receiptLine, receiptLine + ' const record = receipt; record.frame = payload;',
				'stores a frame on an object it was handed'],
			['\t\tlet messages;\n', '\t\tlet messages;\n\t\tmessages = messagesOf(payload, binary, topic, cache); const box = {}; box.m = messages;\n',
				'stores parsed frame data outside the parse cache'],
			['const value = JSON.parse(payload);', 'const value = JSON.parse(payload); const again = JSON.parse(payload);',
				'parses a frame more than once']
		]) {
			expect(GATE_SOURCE).toContain(from);
			const rewritten = GATE_SOURCE.replace(from, to);
			expect(rewritten).not.toBe(GATE_SOURCE);
			expect(() => assertDeliveryGateCopyAuthority(rewritten, options), to).toThrow(message);
		}
		// A text parse ahead of the binary branch would coerce a frame to a string.
		const parseFirst = GATE_SOURCE.replace('function describe(payload, binary, topic) {\n',
			'function describe(payload, binary, topic) {\n\tJSON.parse(payload);\n');
		expect(parseFirst).not.toBe(GATE_SOURCE);
		expect(() => assertDeliveryGateCopyAuthority(parseFirst, options)).toThrow('binary branch');
		expect(() => assertClosedCopyModuleSyntax(`${GATE_SOURCE}\nexport const probe = 1;\n`, 'delivery-authorization'))
			.toThrow('delivery-authorization module syntax changed');

		// The consumers trust the boundary only under its imported name.
		const importLine = "import { deliveryAuthorization } from './delivery-authorization.js';";
		expect(PLATFORM_SOURCE).toContain(importLine);
		expect(FANOUT_SOURCE).toContain(importLine);
		const method = '\tpublishWire(topic, event, data, wire, options, relayToken, relaySeq) {';
		for (const altered of [
			PLATFORM_SOURCE.replace(importLine, "import { deliveryAuthorization } from './elsewhere.js';"),
			PLATFORM_SOURCE.replace(importLine, "import { other as deliveryAuthorization } from './delivery-authorization.js';"),
			PLATFORM_SOURCE.replace(method, method + '\n const deliveryAuthorization = { send: (ws, f) => f.slice() };')
		]) {
			expect(altered).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(altered, 'publishWire', options)).toThrow('uncounted consumer');
		}
		const alteredSend = FANOUT_SOURCE.replace(importLine, "import { deliveryAuthorization } from './elsewhere.js';");
		expect(() => assertSendCopyAuthority(alteredSend, options)).toThrow('uncounted call boundary');
		const otherGate = PLATFORM_SOURCE.replace(
			'deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; }',
			'deliveryAuthorization.stash(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; }');
		expect(otherGate).not.toBe(PLATFORM_SOURCE);
		expect(() => assertFanoutCopyAuthority(otherGate, 'publishWire', options)).toThrow('uncounted consumer');
		expect(() => assertDeliveryGateSingleton(GATE_SINGLETON_SOURCE.replace(
			'export const deliveryAuthorization = createDeliveryAuthorization(',
			'export const deliveryAuthorization = wrap(')))
			.toThrow('checked factory');
	}, 20_000);

	it('hands the transport the frame it was given, inline and after a held decision', async () => {
		let copies = 0;
		class CountedFrame extends Uint8Array {
			slice(start, end) { copies++; return super.slice(start, end); }
			subarray(start, end) { copies++; return super.subarray(start, end); }
		}
		const frame = new CountedFrame(buildBinaryFrame(1, 9, 0, new Uint8Array(64).fill(7)));
		for (const policy of [() => true, async () => true]) {
			const gate = createDeliveryAuthorization();
			gate.configure(policy);
			const sent = [];
			const ws = { send(value) { sent.push(value); return 1; }, getBufferedAmount: () => 0, end() {} };
			gate.send(ws, frame, true, false, 'io-budget:fanout');
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toBe(frame);
		}
		expect(copies).toBe(0);
	});

	it('permits only the imported native Uint8Array brand predicate', () => {
		const options = { allowSyntaxExtensions: true };
		expect(() => assertFanoutCopyAuthority(PLATFORM_SOURCE, 'publishWire', options)).not.toThrow();
		const imported = "import { isUint8Array } from 'node:util/types';";
		const method = '\tpublishWire(topic, event, data, wire, options, relayToken, relaySeq) {';
		for (const mutant of [
			PLATFORM_SOURCE.replace(imported, "import { isUint8Array } from './custom-brand.js';"),
			PLATFORM_SOURCE.replace(imported, "import { isInt8Array as isUint8Array } from 'node:util/types';"),
			PLATFORM_SOURCE.replace(imported, '// ' + imported),
			PLATFORM_SOURCE.replace(method, method + '\n const isUint8Array = customPredicate;'),
			PLATFORM_SOURCE.replace(method, method + '\n const { isUint8Array } = customPredicates;'),
			PLATFORM_SOURCE.replace(method, method.replace('relaySeq)', 'relaySeq, isUint8Array)'))
		]) {
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire', options)).toThrow('uncounted consumer');
		}
	});

	const publishPayloadMarker = '\t\tconst payload = !statelessEncodes ? null : isRelay ? relayStatelessWirePayload(wire, event, data, topic) : prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);';

	it('forbids direct backing-buffer copies before stateless fan-out', () => {
		expect(() => assertFanoutCopyAuthority(PLATFORM_SOURCE, 'publishWire')).not.toThrow();
		const decoy = `${PLATFORM_SOURCE}\nconst copyAuthorityDecoy = { publishWire() { return false; } };\n`;
		expect(() => assertFanoutCopyAuthority(decoy, 'publishWire'))
			.toThrow('I/O budget authority expected one publishWire, found 2');
		for (const bypass of [
			'payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);',
			'new DataView(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));',
			'new Uint8Array(payload);',
			'Uint8Array.from(payload);',
			'Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);',
			'structuredClone(payload);',
			'const payloadCopy = payload; payloadCopy.slice();',
			'let copiedPayload; copiedPayload = payload; structuredClone(copiedPayload);',
			'const payloadBox = { value: payload }; structuredClone(payloadBox.value);',
			'let payloadBox = {}; payloadBox.value = payload; structuredClone(payloadBox.value);',
			'const [copiedPayload] = [payload]; structuredClone(copiedPayload);',
			'try { throw payload; } catch ([...copiedPayload]) {}',
			'try { throw payload; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: payload }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw payload; } catch (alias) { throw alias; } } catch ([...copiedPayload]) {}',
			'try { throw {}; } catch ({ missing: alias = payload }) { structuredClone(alias); }',
		]) {
			const mutant = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\t${bypass}`);
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire'), bypass).toThrow();
		}
	});

	it('tracks aliases that can copy the payload before stateless fan-out', () => {
		for (const bypass of [
			'function throwPayload() { throw payload; } try { throwPayload(); } catch (alias) { structuredClone(alias); }',
			'function getPayload() { return payload; } hiddenByteCloneTag`${getPayload()}`;',
			'const box = { get value() { return payload; } }; hiddenByteCloneTag`${box.value}`;',
			'class ByteBox { static get value() { return payload; } } try { throw ByteBox.value; } catch ([...copy]) {}',
			'class ByteBox { static get value() { return payload; } } structuredClone(ByteBox.value);',
			'function* payloads() { yield payload; } structuredClone(payloads().next().value);',
			'function getPayload(value = payload) { return value; } structuredClone(getPayload());',
			'const box = { nested: { get value() { return payload; } } }; structuredClone(box.nested.value);',
			'hiddenThunkCloneTag`${() => payload}`;',
			'async function clonePayload(value = payload) { return structuredClone(value); } clonePayload();',
			'function* payloads() { yield payload; } for (const hidden of payloads()) structuredClone(hidden);',
			'class ByteBox { clone() { return structuredClone(payload); } } const box = new ByteBox(); const clone = box.clone; clone.call(box);',
			"const key = 'value'; const box = { get [key]() { return payload; } }; const { [key]: hidden } = box; structuredClone(hidden);",
			'const box = { clone() { return structuredClone(payload); } }; const { clone } = box; clone();',
			'const { value: hidden } = (() => ({ value: payload }))(); structuredClone(hidden);',
			'(async () => { const { value: hidden } = await Promise.resolve({ value: payload }); return structuredClone(hidden); })();',
			'const holder = { nested: { get value() { return payload; } } }; const nested = holder.nested; const { value: hidden } = nested; structuredClone(hidden);',
			'const box = new Proxy({}, { get() { return payload; } }); structuredClone(box.value);',
			"(0, eval)('(bytes) => structuredClone(bytes)')(payload);",
			'const { value: hidden } = (() => ({ value: payload }))(); hiddenByteCloneTag`${hidden}`;'
		]) {
			const mutant = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\t${bypass}`);
			expect(mutant).not.toBe(PLATFORM_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'publishWire'), bypass).toThrow();
		}
		const generatorIterationMutant = atMarker((EXTERNAL_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker,
			`${publishPayloadMarker}\n\t\tfunction* payloads() { yield payload; } for (const hidden of payloads()) structuredClone(hidden);`);
		expect(() => assertFanoutCopyAuthority(generatorIterationMutant, 'publishWire',
			{ allowSyntaxExtensions: true })).toThrow();
		const taggedPlatformMutant = atMarker((EXTERNAL_CLONE_TAG + PLATFORM_SOURCE), publishPayloadMarker, `${publishPayloadMarker}\n\t\thiddenByteCloneTag\`${'${payload}'}\`;`);
		expect(() => assertFanoutCopyAuthority(taggedPlatformMutant, 'publishWire')).toThrow();
	});

	it('forbids backing-buffer copies while delivering a shared frame', () => {
		expect(() => assertFanoutCopyAuthority(FANOUT_SOURCE, 'deliverStatelessWireFanout')).not.toThrow();
		const deliveryMarker = '\t\tif (send(io, ws, frame, true) !== SEND_THROWN) delivered = true;';
		for (const bypass of [
			'let copiedPayload; copiedPayload = payload; structuredClone(copiedPayload);',
			'const payloadBox = { value: payload }; structuredClone(payloadBox.value);',
			'let payloadBox = {}; payloadBox.value = payload; structuredClone(payloadBox.value);',
			'const [copiedPayload] = [payload]; structuredClone(copiedPayload);',
			'const [...subscriberCopy] = frame;',
			'const [firstByte, ...subscriberTail] = frame;',
			'const { ...subscriberCopy } = frame;',
			'let subscriberCopy; [...subscriberCopy] = frame;',
			'let subscriberCopy; ({ ...subscriberCopy } = frame);',
			'const frameAlias = frame; const [...subscriberCopy] = frameAlias;',
			'const box = { get value() { return frame; } }; const { value: hiddenFrame } = box; const [...subscriberCopy] = hiddenFrame;',
			'const [...subscriberCopy] = true ? frame : [];',
			'const [ignored, { ...subscriberCopy }] = [null, frame];',
			'const { missing: [...subscriberCopy] = frame } = {};',
			'const { missing: { ...subscriberCopy } = frame } = {};',
			'for (const [...subscriberCopy] of [frame]) break;',
			'for (const { ...subscriberCopy } of [frame]) break;',
			'try { throw frame; } catch ([...subscriberCopy]) {}',
			'try { throw frame; } catch ({ ...subscriberCopy }) {}',
			'try { throw frame; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: frame }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw frame; } catch (alias) { throw alias; } } catch ([...subscriberCopy]) {}',
			"eval('structuredClone(payload)');"
		]) {
			const mutant = atMarker(FANOUT_SOURCE, deliveryMarker, `\t\t${bypass}\n${deliveryMarker}`);
			expect(mutant).not.toBe(FANOUT_SOURCE);
			expect(() => assertFanoutCopyAuthority(mutant, 'deliverStatelessWireFanout'), bypass).toThrow();
		}
		const getterBindingMutant = atMarker(FANOUT_SOURCE, deliveryMarker,
			'\t\tconst box = { get value() { return frame; } }; const { value: hiddenFrame } = box; const [...subscriberCopy] = hiddenFrame;\n' + deliveryMarker);
		expect(() => assertFanoutCopyAuthority(getterBindingMutant, 'deliverStatelessWireFanout',
			{ allowSyntaxExtensions: true })).toThrow();
		const taggedFanoutMutant = atMarker((EXTERNAL_CLONE_TAG + FANOUT_SOURCE), deliveryMarker, `\t\thiddenByteCloneTag\`${'${frame}'}\`;\n${deliveryMarker}`);
		expect(() => assertFanoutCopyAuthority(taggedFanoutMutant, 'deliverStatelessWireFanout')).toThrow();
	});

	it('forbids whole-frame copies in the production ingress entrypoint', () => {
		expect(() => assertIngressCopyAuthority(INGRESS_SOURCE)).not.toThrow();
		const marker = '\tconst bytes = message instanceof Uint8Array ? message : new Uint8Array(message);';
		for (const bypass of [
			'message.slice();',
			'message.buffer.slice(0);',
			'new Uint8Array(message);',
			'structuredClone(message);',
			'let copiedMessage; copiedMessage = message; structuredClone(copiedMessage);',
			'const messageBox = { value: message }; structuredClone(messageBox.value);',
			'let messageBox = {}; messageBox.value = message; structuredClone(messageBox.value);',
			'const [copiedMessage] = [message]; structuredClone(copiedMessage);',
			'const [...wholeFrameCopy] = message;',
			'const [firstByte, ...wholeFrameTail] = message;',
			'const { ...wholeFrameCopy } = message;',
			'let wholeFrameCopy; [...wholeFrameCopy] = message;',
			'let wholeFrameCopy; ({ ...wholeFrameCopy } = message);',
			'const messageAlias = message; const [...wholeFrameCopy] = messageAlias;',
			'const box = { get value() { return message; } }; const { value: hiddenMessage } = box; const [...wholeFrameCopy] = hiddenMessage;',
			'const [...wholeFrameCopy] = true ? message : [];',
			'const [ignored, { ...wholeFrameCopy }] = [null, message];',
			'const { missing: [...wholeFrameCopy] = message } = {};',
			'const { missing: { ...wholeFrameCopy } = message } = {};',
			'for (const [...wholeFrameCopy] of [message]) break;',
			'for (const { ...wholeFrameCopy } of [message]) break;',
			'try { throw message; } catch ([...wholeFrameCopy]) {}',
			'try { throw message; } catch ({ ...wholeFrameCopy }) {}',
			'try { throw message; } catch (alias) { structuredClone(alias); }',
			'try { throw { value: message }; } catch ({ value: alias }) { structuredClone(alias); }',
			'try { try { throw message; } catch (alias) { throw alias; } } catch ([...wholeFrameCopy]) {}',
			'class ByteBox { static get value() { return message; } } try { throw ByteBox.value; } catch ([...copy]) {}',
			'class ByteBox { static get value() { return message; } } structuredClone(ByteBox.value);',
			'function* messages() { yield message; } structuredClone(messages().next().value);',
			'function getMessage(value = message) { return value; } structuredClone(getMessage());',
			'const box = { nested: { get value() { return message; } } }; structuredClone(box.nested.value);',
			'hiddenThunkCloneTag`${() => message}`;',
			'async function cloneMessage(value = message) { return structuredClone(value); } cloneMessage();'
		]) {
			const mutant = atMarker((EXTERNAL_THUNK_CLONE_TAG + INGRESS_SOURCE), marker, `\t${bypass}\n${marker}`);
			expect(mutant).not.toBe(INGRESS_SOURCE);
			expect(() => assertIngressCopyAuthority(mutant), bypass).toThrow();
		}
		const getterBindingMutant = atMarker(INGRESS_SOURCE, marker,
			'\tconst box = { get value() { return message; } }; const { value: hiddenMessage } = box; const [...wholeFrameCopy] = hiddenMessage;\n' + marker);
		expect(() => assertIngressCopyAuthority(getterBindingMutant,
			{ allowSyntaxExtensions: true })).toThrow();
		const taggedIngressMutant = atMarker((EXTERNAL_CLONE_TAG + INGRESS_SOURCE), marker, `\thiddenByteCloneTag\`${'${message}'}\`;\n${marker}`);
		expect(() => assertIngressCopyAuthority(taggedIngressMutant)).toThrow();
	});

	it('allows caught non-binary values, suppressed throws, and constant tags', () => {
		const platformMarker = '\t\tconst payload = !statelessEncodes ? null : isRelay ? relayStatelessWirePayload(wire, event, data, topic) : prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);';
		const platformClean = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + PLATFORM_SOURCE), platformMarker,
			platformMarker + '\n' +
			'\t\t{ const payload = 1; structuredClone(payload); }\n' +
			'\t\tconst payloadView = payload.subarray(0); void payloadView;\n' +
			'\t\ttry { throw {}; } catch ({ missing: alias = 1 }) { structuredClone(alias); }\n' +
			'\t\tfunction throwUnrelated() { throw { ok: true }; }\n' +
			'\t\ttry { throwUnrelated(); } catch (alias) { structuredClone(alias); }\n' +
			'\t\tfunction getConstant() { return 1; }\n' +
			'\t\thiddenByteCloneTag`${getConstant()}`;\n' +
			'\t\tconst box = { get value() { return 1; } };\n' +
			'\t\thiddenByteCloneTag`${box.value}`;\n' +
			'\t\tfunction hasPayload() { return payload !== null; }\n' +
			'\t\thiddenByteCloneTag`${hasPayload()}`;\n' +
			'\t\tfunction stringifyPayload() { return `${payload}`; }\n' +
			'\t\thiddenByteCloneTag`${stringifyPayload()}`;\n' +
			'\t\tclass ConstantBox { static get value() { return [1]; } }\n' +
			'\t\ttry { throw ConstantBox.value; } catch ([...constantCopy]) { void constantCopy; }\n' +
			'\t\tstructuredClone(ConstantBox.value);\n' +
			'\t\tfunction* constants() { yield 1; }\n' +
			'\t\tstructuredClone(constants().next().value);\n' +
			'\t\tfunction getDefault(value = 1) { return value; }\n' +
			'\t\tstructuredClone(getDefault());\n' +
			'\t\tconst constantBox = { nested: { get value() { return 1; } } };\n' +
			'\t\tstructuredClone(constantBox.nested.value);\n' +
			'\t\thiddenThunkCloneTag`${() => 1}`;\n' +
			'\t\tasync function cloneDefault(value = 1) { return structuredClone(value); }\n' +
			'\t\tcloneDefault();');
		expect(() => assertFanoutCopyAuthority(platformClean, 'publishWire',
			{ allowSyntaxExtensions: true })).not.toThrow();

		const fanoutMarker = '\t\tif (send(io, ws, frame, true) !== SEND_THROWN) delivered = true;';
		const fanoutClean = atMarker((EXTERNAL_CLONE_TAG + FANOUT_SOURCE), fanoutMarker,
			'\t\t{ const payload = 1; const [...scalarCopy] = [payload]; void scalarCopy; }\n' +
			'\t\tconst frameView = frame.subarray(0); void frameView;\n' +
			'\t\ttry { throw [1]; } catch ([...unrelated]) { void unrelated; }\n' +
			'\t\ttry { try { throw frame; } catch {} } catch ([...unreachable]) {}\n' +
			'\t\thiddenByteCloneTag`constant`;\n' + fanoutMarker);
		expect(() => assertFanoutCopyAuthority(fanoutClean, 'deliverStatelessWireFanout',
			{ allowSyntaxExtensions: true })).not.toThrow();

		const ingressMarker = '\tconst bytes = message instanceof Uint8Array ? message : new Uint8Array(message);';
		const ingressClean = atMarker((EXTERNAL_CLONE_TAG + EXTERNAL_THUNK_CLONE_TAG + INGRESS_SOURCE), ingressMarker,
			'\t{ const message = 1; structuredClone(message); }\n' +
			'\tconst messageView = message.subarray(0); void messageView;\n' +
			'\ttry { throw [1]; } catch ([...unrelated]) { void unrelated; }\n' +
			'\ttry { try { throw message; } catch {} } catch ([...unreachable]) {}\n' +
			'\thiddenByteCloneTag`constant`;\n' +
			'\tclass ConstantBox { static get value() { return [1]; } }\n' +
			'\ttry { throw ConstantBox.value; } catch ([...constantCopy]) { void constantCopy; }\n' +
			'\tstructuredClone(ConstantBox.value);\n' +
			'\tfunction* constants() { yield 1; }\n' +
			'\tstructuredClone(constants().next().value);\n' +
			'\tfunction getDefault(value = 1) { return value; }\n' +
			'\tstructuredClone(getDefault());\n' +
			'\tconst constantBox = { nested: { get value() { return 1; } } };\n' +
			'\tstructuredClone(constantBox.nested.value);\n' +
			'\thiddenThunkCloneTag`${() => 1}`;\n' +
			'\tasync function cloneDefault(value = 1) { return structuredClone(value); }\n' +
			'\tcloneDefault();\n' + ingressMarker);
		expect(() => assertIngressCopyAuthority(ingressClean,
			{ allowSyntaxExtensions: true })).not.toThrow();
	});

	it('proves the scaling detector can fail', () => {
		expect(() => assertScaleInvariant('deliberately scaling control', 1, 6))
			.toThrow('deliberately scaling control: scaled from 1 to 6');
		expect(() => assertScaleInvariant('vacuous control', 0, 0))
			.toThrow('vacuous control: small fixture exercised zero operations');
	});
});

const TOPIC = 'io-budget:fanout';
const CAP = 'io-budget.stateless:1';
const BATCH_CAP = 'io-budget.batch:1';

function scriptedSubscriber(capability, topic = TOPIC) {
	const ud = {};
	ud[WS_SUBSCRIPTIONS] = new Set([topic]);
	ud[WS_CAPS] = new Set([capability]);
	return {
		writes: 0,
		frames: [],
		getUserData() { return ud; },
		send(value, binary) { this.writes++; this.frames.push({ value, binary }); return 1; },
		close() {}
	};
}

let productionModulesPromise;
function productionModules() {
	if (!productionModulesPromise) {
		if (!buildFixtureOnce('default')) throw new Error('production fixture failed to build');
		const built = path.join(ROOT, 'test/fixture', variantOut('default'));
		productionModulesPromise = Promise.all([
			import(pathToFileURL(path.join(built, 'handler/platform.js')).href),
			import(pathToFileURL(path.join(built, 'handler/state.js')).href),
			import(pathToFileURL(path.join(built, 'wire.js')).href)
		]);
	}
	return productionModulesPromise;
}

let productionMeasurementId = 0;
async function measureProductionStatelessFanout(subscriberCount) {
	const [{ platform }, state, productionWire] = await productionModules();
	const id = ++productionMeasurementId;
	const topic = `${TOPIC}:${id}`;
	const capability = `${CAP}:${id}`;
	const sockets = Array.from({ length: subscriberCount }, () => scriptedSubscriber(capability, topic));
	const counts = { encodes: 0, frameBuilds: 0, allocations: 0, copies: 0 };
	const wire = {
		capability,
		schemaVersion: 1,
		encode() { counts.encodes++; return Uint8Array.of(7, 8, 9); }
	};
	for (const ws of sockets) {
		const ud = ws.getUserData();
		ud[WS_TOPIC_IDS] = { byName: new Map([[topic, 1]]), next: 2 };
		state.wsConnections.add(ws);
		state.capCounts.adjust(null, ud[WS_CAPS]);
	}
	productionWire.setBinaryFrameIO({
		allocate(length) {
			// The structural gate pins one allocation per build, so this boundary
			// counts both the builder invocation and its destination allocation.
			counts.frameBuilds++;
			counts.allocations++;
			return new Uint8Array(length);
		},
		copy(target, source, offset) {
			counts.copies++;
			target.set(source, offset);
		}
	});
	try {
		expect(platform.publishWire(topic, 'tick', { n: 1 }, wire, { seq: false, relay: false })).toBe(true);
	} finally {
		productionWire.resetBinaryFrameIO();
		for (const ws of sockets) {
			state.capCounts.adjust(ws.getUserData()[WS_CAPS], null);
			state.wsConnections.delete(ws);
		}
		state.topicPublishStats.delete(topic);
		state.topicSeqs.delete(topic);
		state.maxSeenSeq.delete(topic);
		state.sharedTopics.delete(topic);
	}
	const binaryFrames = sockets.flatMap((ws) => ws.frames.filter((frame) => frame.binary).map((frame) => frame.value));
	return {
		...counts,
		writes: sockets.reduce((sum, ws) => sum + ws.writes, 0),
		distinctFrames: new Set(binaryFrames).size
	};
}

function measureStatefulBatch(entryCount) {
	let encodes = 0;
	const wire = {
		capability: BATCH_CAP,
		schemaVersion: 1,
		encode() { encodes++; return Uint8Array.of(1); }
	};
	const ws = scriptedSubscriber(BATCH_CAP);
	const entries = Array.from({ length: entryCount }, (_, n) => ({ data: { n } }));
	deliverStatefulWireBatch({
		wire,
		event: 'tick',
		// Payloads, not caller entries: the fan-out is handed values the batch
		// already read, so it never re-reads application-owned objects.
		datas: entries.map(({ data }) => data),
		envelopes: entries.map(({ data }) => JSON.stringify({ topic: TOPIC, event: 'tick', data })),
		seqs: entries.map((_, index) => index + 1),
		state: { schemaVersion: 1 },
		ws,
		ud: ws.getUserData(),
		topic: TOPIC,
		ensureId: () => 1,
		poison: () => { throw new Error('unexpected wire-id poison'); },
		send(target) { target.writes++; return 1; }
	});
	return { encodes, writes: ws.writes };
}

describe('deterministic production WebSocket fan-out budgets', () => {
	// A cold fixture build has its own setup deadline, separate from the
	// already-loaded production operation whose exact I/O counts we assert.
	beforeAll(async () => { await productionModules(); }, 400000);

	it('6x stateless subscribers do not multiply production encode, frame-build, allocation, or copy counts', async () => {
		const small = await measureProductionStatelessFanout(1);
		const large = await measureProductionStatelessFanout(6);
		assertScaleInvariant('stateless codec encodes', small.encodes, large.encodes);
		assertScaleInvariant('stateless frame builds', small.frameBuilds, large.frameBuilds);
		assertScaleInvariant('stateless frame allocations', small.allocations, large.allocations);
		assertScaleInvariant('stateless frame copies', small.copies, large.copies);
		assertScaleInvariant('stateless distinct frames', small.distinctFrames, large.distinctFrames);
		expect(small).toEqual({ encodes: 1, frameBuilds: 1, allocations: 1, copies: 1, writes: 1, distinctFrames: 1 });
		expect(large).toEqual({ encodes: 1, frameBuilds: 1, allocations: 1, copies: 1, writes: 6, distinctFrames: 1 });
	}, 20000);

	it('6x batch entries remain one encode and one socket write per subscriber', () => {
		const small = measureStatefulBatch(1);
		const large = measureStatefulBatch(6);
		assertScaleInvariant('batch codec encodes', small.encodes, large.encodes);
		assertScaleInvariant('batch socket writes', small.writes, large.writes);
		expect(small).toEqual({ encodes: 1, writes: 1 });
		expect(large).toEqual({ encodes: 1, writes: 1 });
	});

});
