import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as enc from 'lib0/encoding';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';

/** @param {string} h */
function hex(h) {
	return Uint8Array.from(Buffer.from(h, 'hex'));
}

/**
 * Walk raw Yjs item lists and maps without instantiating `Y.Text` (avoiding
 * local formatting cleanup side effects) so incremental subscribers and
 * `diff()` replicas are compared structurally.
 * @param {any} item
 */
function rawContent(item) {
	const c = item.content;
	const name = c.constructor.name;
	if (name === 'ContentType') return { type: rawType(c.type) };
	if (name === 'ContentFormat') return { fmt: [c.key, c.value] };
	if (name === 'ContentDeleted') return null;
	return c.getContent();
}

/** @param {any} t */
function rawType(t) {
	const list = [];
	for (let n = t._start; n !== null; n = n.right) if (!n.deleted) list.push(rawContent(n));
	/** @type {Record<string, any>} */
	const map = {};
	for (const [k, n] of [...t._map.entries()].sort()) if (!n.deleted) map[k] = rawContent(n);
	return { list, map };
}

/** @param {Y.Doc} doc */
function rawView(doc) {
	/** @type {Record<string, any>} */
	const out = {};
	for (const k of [...doc.share.keys()].sort()) {
		const r = rawType(doc.share.get(k));
		if (r.list.length || Object.keys(r.map).length) out[k] = r;
	}
	return JSON.stringify(out);
}

/**
 * Replay a sequence of hex-encoded Yjs v1 frames through the authority and
 * verify that after EVERY accepted frame:
 * 1. An incremental subscriber applying the fan-out bytes never throws.
 * 2. The subscriber's raw document matches a fresh replica loaded from `diff()`,
 *    and so do subscribers that joined from an earlier `diff()`.
 * 3. An authority that loads `diff()` as its stored state shows the same.
 * 4. Any refused frame leaves the authority snapshot byte-identical.
 * @param {string[]} hexFrames
 */
async function verifyEquivalenceSequence(hexFrames, sources = []) {
	const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: 1 << 22 });
	await auth.acquire('t');
	const subscribers = [new Y.Doc()];
	const codes = [];
	try {
		let lastDiff = auth.diff('t');
		for (const [i, frameHex] of hexFrames.entries()) {
			const res = auth.admitUpdate('t', hex(frameHex), { source: sources[i] ?? 'client' });
			codes.push(res.applied ? 'applied' : res.code);
			if (!res.applied) {
				expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(lastDiff))).toBe(0);
				continue;
			}
			for (const sub of subscribers) expect(() => Y.applyUpdate(sub, res.bytes)).not.toThrow();
			lastDiff = auth.diff('t');
			const rebuilt = new Y.Doc();
			Y.applyUpdate(rebuilt, lastDiff);
			for (const sub of subscribers) expect(rawView(sub)).toBe(rawView(rebuilt));
			const stored = lastDiff;
			const reopened = createCrdtAuthority({ maxDocumentBytes: 1 << 22, persist: { load: () => stored } });
			const reloaded = new Y.Doc();
			try {
				await reopened.acquire('t');
				Y.applyUpdate(reloaded, reopened.diff('t'));
				expect(rawView(reloaded)).toBe(rawView(rebuilt));
			} finally {
				reopened.destroy();
				reloaded.destroy();
			}
			if (subscribers.length < 4) subscribers.push(rebuilt);
			else rebuilt.destroy();
		}
		return codes;
	} finally {
		auth.destroy();
		for (const sub of subscribers) sub.destroy();
	}
}

const PINNED_SEQUENCES = {
	crossParentFourFrame: [
		'0110819fe7cd0400210104726f6f74016101280104726f6f74016201770178270104726f6f74066e6573746564012800819fe7cd0402017a017d010101036172720188819fe7cd0404037d027d03770171c7819fe7cd0404819fe7cd0405000800819fe7cd04080277027331770273320401047465787402686581819fe7cd040c0384819fe7cd040f0620776f726c6446819fe7cd040b04626f6c640474727565c6819fe7cd040f819fe7cd041004626f6c64046e756c6c2701026d32016b020400819fe7cd041805696e6e6572a8819fe7cd0400017d0201819fe7cd0403000104010d03',
		'01028108002701026d3201610448819fe7cd04160175017d07018108010003',
		'0101810802c8819fe7cd0408819fe7cd0403027875017d0701819fe7cd040202030702',
		'0102819fe7cd041f0100819fe7cd0403022101027a7a01620101819fe7cd04021d032101'
	],
	nonContainerParentSevenFrame: [
		'0110ddac8ca50700210104726f6f74016101280104726f6f74016201770178270104726f6f74066e6573746564012800ddac8ca50702017a017d010101036172720188ddac8ca50704037d027d03770171c7ddac8ca50704ddac8ca50705000800ddac8ca507080277027331770273320401047465787402686581ddac8ca5070c0384ddac8ca5070f0620776f726c6446ddac8ca5070b04626f6c640474727565c6ddac8ca5070fddac8ca5071004626f6c64046e756c6c2701026d32016b020400ddac8ca5071805696e6e6572a8ddac8ca50700017d0201ddac8ca50703000104010d03',
		'0103ddac8ca5071f82ddac8ca50708010131c1ddac8ca50711ddac8ca507070387ddac8ca507040600',
		'0203ddac8ca5072981ddac8ca5071f0182ddac8ca5072301013148ddac8ca507020175017d0702840800c6ddac8ca50705ddac8ca5071b04626f6c64047472756581ddac8ca507030100',
		'02018b08000801026d32027dc3067703763231048408022700ddac8ca50718016b062100ddac8ca50718036e657703c2ddac8ca50725ddac8ca507200101318284080101013100',
		'0101ea07000401027a7a03616263018408010201',
		'0203880800060104726f6f7404626f6c6404747275650201026d320101312800ddac8ca50723016b017dcd0203900800c1ddac8ca50721ddac8ca507070188ddac8ca50723027601016b7e7d8b07c8ddac8ca50727ddac8ca50703017601016b7e01fd07010001',
		'0201840808c8ddac8ca50701ddac8ca50704017601016b7e048b080286ea070004626f6c640474727565020090080001013181ddac8ca5070603c2ddac8ca5071884080401013102ea07020101040290080203020603',
		'0201fc070087ea07000001ddac8ca5072c48ddac8ca507080175017d0702fc070200020403ddac8ca507010b03'
	],
	coveredMissingOriginPending: [
		'011090b082c80c00210104726f6f74016101280104726f6f74016201770178270104726f6f74066e657374656401280090b082c80c02017a017d01010103617272018890b082c80c04037d027d03770171c790b082c80c0490b082c80c0500080090b082c80c08027702733177027332040104746578740268658190b082c80c0c038490b082c80c0f0620776f726c644690b082c80c0b04626f6c640474727565c690b082c80c0f90b082c80c1004626f6c64046e756c6c2701026d32016b02040090b082c80c1805696e6e6572a890b082c80c00017d020190b082c80c03000104010d03',
		'0201f207038490b082c80c0a02797a0390b082c80c1c87f1070100c490b082c80c0b90b082c80c1601784490b082c80c130361626300'
	],
	yataAnchorOrderDivergence: [
		'0110e0befb870d00210104726f6f74016101280104726f6f74016201770178270104726f6f74066e6573746564012800e0befb870d02017a017d010101036172720188e0befb870d04037d027d03770171c7e0befb870d04e0befb870d05000800e0befb870d080277027331770273320401047465787402686581e0befb870d0c0384e0befb870d0f0620776f726c6446e0befb870d0b04626f6c640474727565c6e0befb870d0fe0befb870d1004626f6c64046e756c6c2701026d32016b020400e0befb870d1805696e6e6572a8e0befb870d00017d0201e0befb870d03000104010d03',
		'0204e0befb870d2182e0befb870d03010131c2e0befb870d00e0befb870d1601013146e0befb870d1604626f6c64047472756582e0befb870d02010131038c0803c8e0befb870d18e0befb870d07017601016b7e87e0befb870d170146e0befb870d1e04626f6c64047472756501e0befb870d020e011001',
		'01018d080041e0befb870d010100',
		'01048d0803020104726f6f740101312401026d32016b03616263c6e0befb870d04e0befb870d1704626f6c64046e756c6cc88d0803e0befb870d020175017d0701e0befb870d0209020d01',
		'0203880800060104726f6f7404626f6c6404747275650201026d320101312400e0befb870d10016b017804e0befb870d1f08010474657874017da402c4880800880800015148e0befb870d10027dde06780801026d32017df205018d080200010101',
		'020389080088e0befb870d0d02787df801c4e0befb870d0ee0befb870d220361626384e0befb870d030151018a080081e0befb870d1f01018a080200020302',
		'01038a08010401036172720361626381e0befb870d1202c4e0befb870d0ee0befb870d10017800',
		'0103f20700888a0806017702763024010474657874036e6577015182e0befb870d2001013100',
		'0103ea070024008a0801066e65737465640361626348890805017888e0befb870d110178018d080200010103',
		'0101f00700818908020200',
		'010299080086e0befb870d2404626f6c64046e756c6cc2890805f20701010131018d080200030503',
		'0102f0070286f0070004626f6c64046e756c6c48e0befb870d12027601016b7e7800',
		'02029908020400e0befb870d000178428d080001013103f807008499080103616263c7e0befb870d1189080201c2ea0704f0070301013100',
		'020189080687e0befb870d1206028a0807c7e0befb870d06890805060200e0befb870d09010131028d0802000303028908010403',
		'0103890807c7f007028908060484e0befb870d1602797ac8990802f00704027601016b7e7601016b7e00',
		'0104f5070044ea07040178888a08070278780101027a7a02220104726f6f74066e6573746564010131018a080201010301',
		'010299080484e0befb870d1903616263c789080389080600019908010002',
		'0102910800c7e0befb870d17f507000284e0befb870d0c02797a00',
		'0103910803848908050178c6880802e0befb870d1f04626f6c64047472756548880801027601016b7e780191080200010302',
		'0103910807828908060101314791080400428a080201013100',
		'010289080c868a080204626f6c64047472756506010361727204626f6c64047472756500',
		'0102ea070541e0befb870d23012101026d3201610300',
		'0104ea0709c4e0befb870d079108090151070104726f6f7406c28a08028a08030101310801026d32017d8a0702f207010002ea07010303',
		'02029108108488080502797a88910809017d29029908088191080603c8e0befb870d03910806017800',
		'010499080c02010361727201013144ea070b02797a48f0070002787842860800010131019108010901'
	],
	pendingGcEquivocationCrash: [
		'0110f685d3e40500210104726f6f74016101280104726f6f74016201770178270104726f6f74066e6573746564012800f685d3e40502017a017d010101036172720188f685d3e40504037d027d03770171c7f685d3e40504f685d3e40505000800f685d3e405080277027331770273320401047465787402686581f685d3e4050c0384f685d3e4050f0620776f726c6446f685d3e4050b04626f6c640474727565c6f685d3e4050ff685d3e4051004626f6c64046e756c6c2701026d32016b020400f685d3e4051805696e6e6572a8f685d3e40500017d0201f685d3e40503000104010d03',
		'0102f685d3e4051f87f685d3e40503042801036172720162017601016b7e01f685d3e4050214011603',
		'0204f685d3e4052184f685d3e4051801510100f685d3e4051401270103617272016b062800f685d3e405170162017703763132018c0800c6f685d3e40518f685d3e4052204626f6c64047472756501f685d3e4050200030501',
		'01038c080146f685d3e4051304626f6c6404747275652800f685d3e405020161017df102080104746578740275017d077800',
		'02038c0805888c08010177027636c68c08008c080404626f6c640474727565878c08010102f685d3e405250601026d3204626f6c640474727565c4f685d3e4050e8c080402797a01f685d3e4050217021a02',
		'0102930800c18c0805f685d3e405170144f685d3e4051a02797a01f685d3e405011201',
		'02028c080886f685d3e4051804626f6c64047472756584f685d3e40516017804f685d3e4052b0800f685d3e4050f0275017d0778210104726f6f74036e657702c1f685d3e4050bf685d3e405000184f685d3e4052f0361626300',
		'01039308030401047465787402797a260104726f6f74016b04626f6c64047472756587f685d3e4050b01028c080204020703f685d3e4050226012903',
		'01048c080a0701026d320481f685d3e405010387f685d3e4052501448c0808017800',
		'0102930807020104726f6f7401013106008c080904626f6c64046e756c6c0193080206020902',
		'02018508002400f685d3e4051b0162017802830800868c080504626f6c6404747275650201026d3201013102930802060309038508010001',
		'0104f40700c88c0803f685d3e40517027601016b7e78488308000175017d078693080504626f6c64046e756c6c2800f685d3e4050e036e657702770276387702763001f407010001',
		'010485080107008c080e0047f685d3e4051b01c7f4070393080804448c0808017800',
		'0102f4070646f685d3e4052704626f6c6404747275650700f685d3e405160202f407010501f685d3e4050204010501',
		'020193080f878c08120002900800c88c080df407070178020104746578740101310198080200030502',
		'010391080087f685d3e405000148f807050277037634347df001429308050101310298080101018e080202010302',
		'010486080084f685d3e4050c0151489108000175017d0748f685d3e405200175017d0782f685d3e40516010131018608010001',
		'0101ef07000801026d32027875017d07018308010202',
		'02039008050400f4070102797a0601026d3204626f6c640474727565040104726f6f7401510286080488f685d3e40512017def05c49008088608030361626300',
		'0101860805c2850803f685d3e4050b01013100',
		'0202e80703848e0801015147930824060280080888960803017601016b7ec1f685d3e40513f4070003028e0802010304019808010201',
		'0204850810c28c08028f080001013186f4070604626f6c64047472756582f4070601013182ef07070101310490080286ef070004626f6c640474727565818c08050342f685d3e40517010131889308160275017d077601016b7e029008010002f7070202020501'
	]
};

describe('CRDT authority subscriber-vs-diff equivalence', () => {
	it.each(Object.entries(PINNED_SEQUENCES))('maintains subscriber === diff() across pinned crafted sequence %s', async (_name, frames) => {
		const codes = await verifyEquivalenceSequence(frames);
		// One update of this sequence holds nothing but an item between two lists.
		if (_name === 'pendingGcEquivocationCrash') expect(codes.splice(19, 1)).toEqual(['MALFORMED_UPDATE']);
		expect(codes).not.toContain('MALFORMED_UPDATE');
	});

	it('puts an item between two lists into the same one whether the other list is deleted before or after it', async () => {
		const [H, X, Z] = [500, 100, 300];
		const waiting = anyFrame([[X, 0, [{ str: '.', o: [Z, 0] }, { str: 'between', o: [H, 0], r: [H, 3] }]]]);
		const release = anyFrame([[Z, 0, [{ str: '!', parent: 'x' }]]]);
		const remove = anyFrame([], [[H, [[2, 1]]]]);
		const nested = new Y.Doc();
		nested.clientID = H;
		nested.getText('x').insert(0, 'ab');
		nested.getMap('m').set('k', new Y.Array());
		nested.getMap('m').get('k').insert(0, [1, 2]);
		const texts = [];
		for (const order of [[release, remove], [remove, release]]) {
			const auth = createCrdtAuthority();
			const viewer = new Y.Doc();
			const replica = new Y.Doc();
			try {
				await auth.acquire('t');
				for (const update of [Y.encodeStateAsUpdate(nested), waiting, ...order]) {
					const res = auth.admitUpdate('t', update);
					expect(res.applied).toBe(true);
					Y.applyUpdate(viewer, res.bytes);
				}
				Y.applyUpdate(replica, auth.diff('t'));
				expect(rawView(viewer)).toBe(rawView(replica));
				texts.push(replica.getText('x').toString());
			} finally {
				auth.destroy();
				viewer.destroy();
				replica.destroy();
			}
		}
		nested.destroy();
		expect(texts[0]).toContain('between');
		expect(texts[1]).toBe(texts[0]);
	});

	it.each([0, 1])('puts an item between two lists beside its origin and drops one whose parent is no container (clock %i)', async (clock) => {
		// Alone at clock 0 nothing of the update fits and it is refused. With
		// another client's work it is not, and at clock 1 it waits behind a gap first.
		const seed = new Y.Doc();
		seed.clientID = 1;
		seed.getText('notes').insert(0, 'ab'); // 1:0-1
		seed.getText('title').insert(0, 'cd'); // 1:2-3
		const m = seed.getMap('m');
		m.set('k', 'v'); // 1:4
		m.set('j', 'w'); // 1:5
		m.set('n', new Y.Map()); // 1:6
		m.set('o', new Y.Map()); // 1:7
		m.get('n').set('x', 1); // 1:8
		m.get('o').set('x', 2); // 1:9
		const state = Y.encodeStateAsUpdate(seed);
		seed.destroy();

		const vu = (o, n) => { while (n > 127) { o.push((n & 127) | 128); n >>= 7; } o.push(n); };
		const str = (o, s) => { const b = Buffer.from(s); vu(o, b.length); o.push(...b); };
		function buildFrame(clock, { left, right, parent, root, sub }) {
			const o = [];
			vu(o, 1); vu(o, 1); vu(o, 2); vu(o, clock);
			let info = 8;
			if (left) info |= 128;
			if (right) info |= 64;
			if (sub) info |= 32;
			o.push(info);
			if (left) { vu(o, 1); vu(o, left[0]); }
			if (right) { vu(o, 1); vu(o, right[0]); }
			if (!left && !right) {
				if (root) { vu(o, 1); str(o, root); }
				else { vu(o, 0); vu(o, 1); vu(o, parent); }
				if (sub) str(o, sub);
			}
			vu(o, 1); o.push(125, 0); vu(o, 0);
			return Uint8Array.from(o);
		}

		const beside = (clock) => ({ origin: [1, clock], rightOrigin: null });
		const cases = [
			[{ left: [1], right: [2] }, beside(1)], // anchors in two roots
			[{ left: [1], right: [8] }, beside(1)], // anchors in root and nested map
			[{ left: [4], right: [5] }, beside(4)], // anchors under two keys of one map
			[{ left: [8], right: [9] }, beside(8)], // anchors in two nested maps, same key
			[{ parent: 4, sub: 'z' }, 'dropped'], // parent is a map value, not a container
			[{ parent: 0, sub: 'z' }, 'dropped'], // parent is a text character
			[{ parent: 6, sub: 'z' }, 'unchanged'],
			[{ root: 'm', sub: 'z' }, 'unchanged'],
			[{ left: [0], right: [1] }, 'unchanged']
		];
		const other = anyFrame([[clock === 1 ? 2 : 3, 0, [{ any: ['first'] }]]]);
		for (const [item, expected] of cases) {
			const auth = createCrdtAuthority({ persist: { load: () => state } });
			await auth.acquire('t');
			const sub = new Y.Doc();
			const replica = new Y.Doc();
			try {
				Y.applyUpdate(sub, state);
				if (clock === 0 && expected !== 'unchanged') {
					expect(auth.admitUpdate('t', buildFrame(clock, item)), JSON.stringify(item)).toMatchObject({ ok: false, applied: false, code: 'MALFORMED_UPDATE' });
					expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(state))).toBe(0);
				}
				let bytes = null;
				for (const frame of clock === 1 ? [buildFrame(clock, item), other] : [Y.mergeUpdates([other, buildFrame(clock, item)])]) {
					const res = auth.admitUpdate('t', frame);
					expect(res, JSON.stringify(item)).toMatchObject({ ok: true, applied: true });
					Y.applyUpdate(sub, bytes = res.bytes);
				}
				Y.applyUpdate(replica, auth.diff('t'));
				expect(rawView(sub), JSON.stringify(item)).toBe(rawView(replica));
				const written = Y.decodeUpdate(bytes).structs.find((s) => s.id.client === 2 && s.id.clock + s.length > clock);
				if (expected === 'dropped') expect(written).toBeInstanceOf(Y.GC);
				else expect(anchorsOf(bytes, 2, clock)).toEqual(expected === 'unchanged'
					? { origin: item.left ? [1, item.left[0]] : null, rightOrigin: item.right ? [1, item.right[0]] : null }
					: expected);
			} finally {
				auth.destroy();
				sub.destroy();
				replica.destroy();
			}
		}
	});

	it('gives text inserts with inverted or skipping anchors the place Yjs puts them', async () => {
		const seed = new Y.Doc();
		seed.clientID = 1;
		seed.getText('text').insert(0, 'a');
		seed.getText('text').insert(1, 'b'); // 1:1 has origin 1:0
		const state = Y.encodeStateAsUpdate(seed);
		const other = new Y.Doc();
		other.clientID = 3;
		Y.applyUpdate(other, state);
		other.getText('text').insert(2, 'c');
		const mixed = Y.encodeStateAsUpdate(other);
		for (const doc of [seed, other]) doc.destroy();

		// One ContentString from client 2 without an origin, whose right anchor is not the first character.
		const skipping = (rightOrigin) => Uint8Array.from([1, 1, 2, 0, 4 | 64, ...rightOrigin, 1, 'x'.charCodeAt(0), 0]);

		// Single-item ContentString from client 2 with inverted origin=1:1, rightOrigin=1:0
		const inverted = enc.createEncoder();
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 1);
		enc.writeVarUint(inverted, 2); enc.writeVarUint(inverted, 0);
		enc.writeUint8(inverted, 4 | 128 | 64);
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 1);
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 0);
		enc.writeVarString(inverted, 'y');
		enc.writeVarUint(inverted, 0);

		for (const [stored, frame, anchors] of [
			[state, skipping([1, 1]), { origin: [1, 0], rightOrigin: [1, 1] }],
			[mixed, skipping([3, 0]), { origin: [1, 1], rightOrigin: [3, 0] }],
			[state, enc.toUint8Array(inverted), { origin: [1, 1], rightOrigin: null }]
		]) {
			const yjs = new Y.Doc();
			Y.applyUpdate(yjs, stored);
			Y.applyUpdate(yjs, frame);
			const auth = createCrdtAuthority({ persist: { load: () => stored } });
			await auth.acquire('t');
			try {
				const { bytes } = auth.admitUpdate('t', frame);
				expect(anchorsOf(bytes, 2, 0)).toEqual(anchors);
				const replica = new Y.Doc();
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.getText('text').toString()).toBe(yjs.getText('text').toString());
				replica.destroy();
			} finally {
				auth.destroy();
				yjs.destroy();
			}
		}
	});

	it('keeps subscribers equal to diff() when anchors are out of order inside one frame', async () => {
		const sequences = [
			[
				'01010f00080103617272017d0000',
				'01030f01c80f000f00017d01c80f010f01017d02c80f020f01027d037d0400'
			],
			[
				'01010a00080103617272017d0000',
				'01020d00880a00017d01880d00027d027d0300',
				'01010b00880d02017d0400',
				'01040a01c80d010d02027d057d06c80a020a02017d07c80d010d01027d087d09c80a030a02017d0a00'
			],
			[
				'01040e00080103617272027d007d01c80e010e00027d027d03c80e030e03027d047d05480e00017d0600',
				'01040c00c80e050e03017d07c80c000c00027d087d09880c02027d0a7d0bc80c040c02017d0c00'
			]
		];
		for (const frames of sequences) {
			expect(await verifyEquivalenceSequence(frames)).toEqual(frames.map(() => 'applied'));
		}
	});

	it.each([1, 2, 3, 4])('keeps subscribers equal to diff() for frames that anchor on their own items in any order (seed %i)', async (first) => {
		for (let doc = 0; doc < 60; doc++) {
			const next = seededInts(first * 1000 + doc);
			/** @type {Map<number, number>} */
			const clocks = new Map();
			const frames = [];
			for (let f = 0; f < 6; f++) {
				const client = 10 + next(5);
				const start = clocks.get(client) ?? 0;
				const known = [...clocks].flatMap(([c, n]) => Array.from({ length: n }, (_, k) => [c, k]));
				const own = [];
				const items = Array.from({ length: 1 + next(4) }, () => {
					const pool = own.length > 0 && next(5) > 0 ? own.slice() : known.concat(own);
					const unit = () => (pool.length > 0 && next(5) > 0 ? pool[next(pool.length)] : undefined);
					const item = { o: unit(), r: unit(), any: Array.from({ length: 1 + next(2) }, () => next(1000)) };
					for (const _ of item.any) own.push([client, start + own.length]);
					return item;
				});
				clocks.set(client, start + own.length);
				frames.push(toHex(anyFrame([[client, start, items]])));
			}
			expect(await verifyEquivalenceSequence(frames)).toEqual(frames.map(() => 'applied'));
		}
	});

	it.each([1450, 1617, 2383, 2487, 3283, 3922, 3964])('refuses no undo of editors that only talk through the authority (seed %i)', async (seed) => {
		const next = seededInts(seed);
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const remote = {};
		/** @type {Uint8Array[][]} */
		const sent = [[], [], []];
		/** @type {Uint8Array[][]} */
		const inbox = [[], [], []];
		const refused = [];
		const editors = sent.map((queue, i) => {
			const doc = new Y.Doc();
			doc.clientID = 101 + i;
			doc.on('update', (u, origin) => { if (origin !== remote) queue.push(u); });
			return doc;
		});
		const undos = editors.map((doc) => new Y.UndoManager(doc.getArray('arr'), { captureTimeout: 0 }));
		const send = (i) => {
			const update = sent[i].shift();
			if (update === undefined) return;
			const res = auth.admitUpdate('t', update);
			if (!res.ok) refused.push(res.code);
			if (res.applied) inbox.forEach((queue, j) => { if (j !== i) queue.push(res.bytes); });
		};
		const receive = (i) => {
			const update = inbox[i].shift();
			if (update !== undefined) Y.applyUpdate(editors[i], update, remote);
		};
		const settle = () => {
			for (let i = 0; i < 3; i++) while (sent[i].length > 0) send(i);
			for (let i = 0; i < 3; i++) while (inbox[i].length > 0) receive(i);
		};
		try {
			for (let step = 0; step < 200; step++) {
				const i = next(3);
				const arr = editors[i].getArray('arr');
				const op = next(14);
				if (op < 2) { if (arr.length < 4) arr.insert(next(arr.length + 1), [new Y.Array()]); }
				else if (op < 4) { if (arr.length > 0) arr.delete(next(arr.length), 1); }
				else if (op < 7) {
					if (arr.length > 0) {
						const list = arr.get(next(arr.length));
						list.insert(next(list.length + 1), [step]);
					}
				} else if (op < 10) undos[i].undo();
				else if (op < 12) undos[i].redo();
				else if (op === 12) send(next(3));
				else receive(next(3));
				if (step % 20 === 19) settle();
			}
			settle();
			expect(refused).toEqual([]);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.store.pendingStructs).toBeNull();
			for (const doc of editors) expect(doc.getArray('arr').toJSON()).toEqual(replica.getArray('arr').toJSON());
			replica.destroy();
		} finally {
			auth.destroy();
			for (const doc of editors) doc.destroy();
		}
	});

	it('lets a writer type past an item another client parked on clocks to come', async () => {
		const A = 101;
		const X = 999;
		const FAR = 998;
		const far = anyFrame([[FAR, 0, Array.from({ length: 300 }, (_, i) => (i === 0 ? { any: [0], parent: 'far' } : { o: [FAR, 0], any: [i] }))]]);
		for (const parked of [
			[{ o: [A, 8], r: [A, 7] }],
			[{ o: [A, 8], r: [A, 8] }],
			[{ r: [A, 8] }],
			[{ o: [A, 8] }],
			// Neighbours in two lists can never be.
			[{ o: [A, 8], r: [FAR, 2] }],
			// The second item would be the 301st behind one origin.
			[{ o: [A, 8] }, { o: [FAR, 0] }]
		]) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const sub = new Y.Doc();
			const writer = new Y.Doc();
			writer.clientID = A;
			const codes = [];
			const admit = (u) => {
				const res = auth.admitUpdate('t', u);
				codes.push(res.applied ? 'applied' : res.code);
				if (res.applied) Y.applyUpdate(sub, res.bytes);
			};
			writer.on('update', admit);
			try {
				const arr = writer.getArray('arr');
				arr.insert(0, ['a', 'b']);
				const filled = auth.admitUpdate('t', far, { source: 'cluster' });
				Y.applyUpdate(sub, filled.bytes);
				admit(anyFrame([[X, 0, parked.map((item) => ({ ...item, any: ['x'] }))]]));
				for (let i = 0; i < 12; i++) arr.insert(arr.length - (i % 2), [i]);
				expect(codes).toEqual(codes.map(() => 'applied'));
				const replica = new Y.Doc();
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.store.pendingStructs).toBeNull();
				expect(rawView(sub)).toBe(rawView(replica));
				expect(replica.getArray('arr').toArray().filter((v) => v !== 'x')).toEqual(arr.toArray());
				replica.destroy();
			} finally {
				auth.destroy();
				sub.destroy();
				writer.destroy();
			}
		}
	});

	it('keeps the anchors of parked cluster history that shares one position', async () => {
		const seed = anyFrame([[1, 0, [{ any: ['seed'] }]]]);
		const history = anyFrame([4, 3, 2].map((client) => [client, 0, [{ o: [1, 0], any: [client] }]]));
		const auth = createCrdtAuthority({ maxSamePositionInserts: 2 });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', history, { source: 'cluster' }).applied).toBe(true);
			const unblocking = auth.admitUpdate('t', seed);
			expect(toHex(unblocking.bytes)).toBe(toHex(Y.mergeUpdates([seed, history])));
			expect(toHex(auth.diff('t'))).toBe(toHex(unblocking.bytes));
		} finally {
			auth.destroy();
		}
	});

	it('refuses no typing and no peer for a parked struct that can never integrate and still waits', async () => {
		const A = 101;
		const X = 999;
		for (const waiting of [{ any: ['x'], parentId: [A, 1] }, { o: [A, 1], r: [X, 0], any: ['x'] }, { str: 'xy', parent: 'map', key: 'k' }]) {
			const auth = createCrdtAuthority();
			const peer = createCrdtAuthority();
			await auth.acquire('t');
			await peer.acquire('t');
			const writer = new Y.Doc();
			writer.clientID = A;
			const codes = [];
			const admit = (u) => {
				const res = auth.admitUpdate('t', u);
				codes.push(res.applied ? 'applied' : res.code);
			};
			writer.on('update', admit);
			try {
				const arr = writer.getArray('arr');
				arr.insert(0, [0]);
				admit(anyFrame([[X, 0, [{ any: ['other'], parent: 'other' }]]]));
				// Clock 1 of X never arrives. The second client waits for the
				// writer, so every update tries the parked structs again.
				admit(anyFrame([[X, 2, [waiting]]]));
				admit(anyFrame([[998, 0, [{ o: [A, 1000], any: ['y'] }]]]));
				for (let i = 1; i < 6; i++) arr.insert(i, [i]);
				expect(codes).toEqual(codes.map(() => 'applied'));
				expect(peer.admitUpdate('t', auth.diff('t'), { source: 'cluster' }).applied).toBe(true);
				const replica = new Y.Doc();
				Y.applyUpdate(replica, peer.diff('t'));
				expect(replica.getArray('arr').toJSON()).toEqual([0, 1, 2, 3, 4, 5]);
				replica.destroy();
			} finally {
				auth.destroy();
				peer.destroy();
				writer.destroy();
			}
		}
	});

	it('keeps what a writer typed beside a parked item whose neighbours are in two lists', async () => {
		const A = 101;
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const writer = new Y.Doc();
		writer.clientID = A;
		const sent = {};
		const admit = (u, own) => {
			const res = auth.admitUpdate('t', u);
			expect(res.applied).toBe(true);
			if (!own) Y.applyUpdate(writer, res.bytes, sent);
		};
		writer.on('update', (u, origin) => { if (origin !== sent) admit(u, true); });
		try {
			const arr = writer.getArray('arr');
			admit(anyFrame([[999, 0, [{ o: [A, 0], r: [A, 1], any: ['x'] }]]]), false);
			writer.transact(() => {
				arr.insert(0, ['a']);
				writer.getArray('other').insert(0, ['b']);
			});
			// The next update makes the writer's Yjs take the item up as it was sent.
			admit(anyFrame([[102, 0, [{ any: ['c'], parent: 'third' }]]]), false);
			expect(arr.toJSON()).toEqual(['a', 'x']);
			arr.insert(2, ['typed']);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('arr').toJSON()).toEqual(['a', 'x', 'typed']);
			replica.destroy();
		} finally {
			auth.destroy();
			writer.destroy();
		}
	});

	it('sends with an update only those parked structs that fit by now', async () => {
		const A = 101;
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const writer = new Y.Doc();
		writer.clientID = A;
		const sizes = [];
		writer.on('update', (u) => {
			const res = auth.admitUpdate('t', u);
			expect(res.applied).toBe(true);
			sizes.push(res.bytes.length);
		});
		try {
			const arr = writer.getArray('arr');
			arr.insert(0, ['a']);
			// Waits for good, with 20 KB of content and a gap in its section.
			expect(auth.admitUpdate('t', anyFrame([[998, 1, [{ o: [998, 0], any: ['x'.repeat(20_000)] }]]])).applied).toBe(true);
			for (let i = 0; i < 10; i++) {
				expect(auth.admitUpdate('t', anyFrame([[1000 + i, 0, [{ o: [A, 1 + i], r: [A, i], any: ['x'] }, { skip: 1 }, { any: ['y'], o: [998, 0] }]]])).applied).toBe(true);
			}
			for (let i = 0; i < 10; i++) arr.insert(arr.length, ['b']);
			expect(Math.max(...sizes)).toBeLessThan(100);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('arr').toArray().filter((v) => v === 'x')).toHaveLength(10);
			replica.destroy();
		} finally {
			auth.destroy();
			writer.destroy();
		}
	});

	it('keeps a parked item when the budget is spent before its place is known', async () => {
		const A = 101;
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const admit = (sections) => expect(auth.admitUpdate('t', anyFrame(sections)).applied).toBe(true);
		try {
			admit([[A, 0, [{ any: ['a'] }]]]);
			// Two items insert at one place of what A is about to send, and the third between those two.
			admit([[103, 0, [{ o: [A, 3], r: [A, 4], any: ['one'] }]]]);
			admit([[102, 0, [{ o: [A, 3], r: [A, 4], any: ['two'] }]]]);
			admit([[20, 0, [{ o: [102, 0], r: [103, 0], any: ['between'] }]]]);
			// Each of the second 200 passes the others on its way in.
			for (let i = 0; i < 200; i++) {
				admit([[5000 + i, 0, [{ o: [A, 1], any: [i] }]]]);
				admit([[900 + i, 0, [{ o: [A, 1], r: [5000 + i, 0], any: [i] }]]]);
			}
			admit([[A, 1, [{ o: [A, 0], any: ['b', 'c', 'd', 'e'] }]]]);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			const values = replica.getArray('arr').toArray().filter((v) => typeof v === 'string');
			expect(values).toEqual(['a', 'b', 'c', 'd', 'two', 'between', 'one', 'e']);
			replica.destroy();
		} finally {
			auth.destroy();
		}
	});

	it('shows a viewer who joined while updates were parked what they release', async () => {
		// 13:0 waits for 11, 11 for 12 and 12 for 13, so the copy a viewer loads
		// names only 13 as missing. The third update ends the wait for 11 and 12.
		const codes = await verifyEquivalenceSequence([
			'01010d00880b01037d8a047db2137d9a2300',
			'02020c00830d010113c10b010b0102010b00c80c020c02017d900400',
			'02010b00c80c000c00027d9c047d8414010c00000100',
			'02010d00080103617272017d9304010b00c40c010c000372737400'
		]);
		expect(codes).toEqual(['applied', 'applied', 'applied', 'applied']);
	});

	it('stores a released struct as it was sent out, not as it was parked', async () => {
		// Yjs keeps the parked originals of 12:0 and 12:1 although both fit by now.
		const sequences = [
			['01010d0004010361727202636400', '01020c00410b0101c40c000c00016600', '02030b00c70d020d00000a0301010361727201010d02c40d000d01036e6f7000', '01010d06c80b020d04017dab0200', '01010b01480d04017dae0200'],
			['01020c00c40d010b0103797a61c80c000c02017d950900', '01010b00440c01016300', '01020d00040103617272016c880d00027da2097d8a1900', '01010c00c80d010d01017da30900', '01010c01c70c000d020000']
		];
		expect(await verifyEquivalenceSequence(sequences[0])).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
		// 12:0 to 12:2 and 11:0 wait for each other. The second 12:0 ends that, so 12:1 is taken.
		expect(await verifyEquivalenceSequence(sequences[1])).toEqual(['applied', 'applied', 'applied', 'applied', 'DUPLICATE']);
	});

	it('deletes no formatting marks of its own, and does not walk the formats of each item', async () => {
		const [first, second] = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		const textOf = (doc) => doc.getMap('m').get('text');
		const auth = createCrdtAuthority();
		const { forEach } = Map.prototype;
		let copied = 0;
		try {
			await auth.acquire('t');
			first.getMap('m').set('text', new Y.Text('ab'));
			Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
			auth.admitUpdate('t', Y.encodeStateAsUpdate(first));
			// Both make the text bold, so one pair of marks has no effect. Nobody has deleted anything.
			for (const doc of [first, second]) doc.once('update', (update) => expect(auth.admitUpdate('t', update).applied).toBe(true));
			for (const doc of [first, second]) textOf(doc).format(0, 2, { bold: true });
			expect(Y.decodeUpdate(auth.diff('t')).ds.clients.size).toBe(0);
			const many = first.getMap('m').set('many', new Y.Text());
			first.transact(() => {
				for (let i = 0; i < 300; i++) many.insertEmbed(i, new Y.Map(), { ['f' + i]: 1 });
			});
			Map.prototype.forEach = function (...args) { copied += this.size; return forEach.apply(this, args); };
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(first)).applied).toBe(true);
			expect(copied).toBeLessThan(10_000);
		} finally {
			Map.prototype.forEach = forEach;
			auth.destroy();
		}
	});

	it('admits an undo that restores two values of one map key as one item', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const [a, b] = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		const codes = [];
		const inbox = new Map([[a, []], [b, []]]);
		for (const editor of [a, b]) {
			editor.on('update', (update, origin) => {
				if (origin === 'remote') return;
				const res = auth.admitUpdate('t', update);
				codes.push(res.applied ? 'applied' : res.code);
				if (res.applied) inbox.get(editor === a ? b : a).push(res.bytes);
			});
		}
		const receive = (editor) => { for (const u of inbox.get(editor).splice(0)) Y.applyUpdate(editor, u, 'remote'); };
		const undo = new Y.UndoManager(a.getMap('m'), { captureTimeout: 1e9 });
		try {
			b.getMap('m').set('k', 'first');
			receive(a);
			a.getMap('m').delete('k');
			b.getMap('m').set('k', 'second');
			receive(a);
			a.getMap('m').set('k', 'mine');
			undo.undo();
			a.getMap('m').set('other', 'typed after the undo');
			expect(codes).toEqual(codes.map(() => 'applied'));
			receive(a);
			receive(b);
			const stored = new Y.Doc();
			Y.applyUpdate(stored, auth.diff('t'));
			expect(a.getMap('m').toJSON()).toEqual({ k: 'second', other: 'typed after the undo' });
			for (const doc of [b, stored]) expect(doc.getMap('m').toJSON()).toEqual(a.getMap('m').toJSON());
			stored.destroy();
		} finally {
			auth.destroy();
			undo.destroy();
			a.destroy();
			b.destroy();
		}
	});

	it.each([false, true])('keeps the editor working whose undo restored two values of a key, once the map is deleted (insert between them: %s)', async (between) => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const [a, b] = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		for (const editor of [a, b]) {
			editor.on('update', (update, origin) => {
				if (origin === 'remote') return;
				const res = auth.admitUpdate('t', update);
				expect(res.applied).toBe(true);
				Y.applyUpdate(editor === a ? b : a, res.bytes, 'remote');
			});
		}
		const card = (editor) => editor.getMap('cards').get('one');
		b.getMap('cards').set('one', new Y.Map());
		const undo = new Y.UndoManager(a.getMap('cards'), { captureTimeout: 1e9 });
		card(b).set('title', 'first');
		card(a).delete('title');
		card(b).set('title', 'second');
		card(a).set('title', 'mine');
		undo.undo();
		// The undo manager lets go of what it kept.
		a.getMap('cards').set('two', 1);
		if (between) {
			const restored = a.store.clients.get(1).find((st) => st.length === 2 && st.parentSub === 'title');
			const res = auth.admitUpdate('t', anyFrame([[999, 0, [{ o: [1, restored.id.clock], any: ['x'] }]]]));
			expect(res.applied).toBe(true);
			for (const editor of [a, b]) Y.applyUpdate(editor, res.bytes, 'remote');
		} else {
			card(b).delete('title');
		}
		b.getMap('cards').delete('one');
		a.getText('notes').insert(0, 'typed later');
		const stored = new Y.Doc();
		Y.applyUpdate(stored, auth.diff('t'));
		expect(stored.getText('notes').toString()).toBe('typed later');
		expect(stored.getMap('cards').toJSON()).toEqual({ two: 1 });
		for (const doc of [a, b, stored]) doc.destroy();
		undo.destroy();
		auth.destroy();
	});

	it('sends only the last of several values of a map key undeleted', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const values = { any: ['one', 'two', 'three'], parent: 'm', key: 'k' };
		const res = auth.admitUpdate('t', anyFrame([[1, 0, [values]]]));
		expect(Y.decodeUpdate(res.bytes).structs.map((st) => [st.id.clock, st.length, st.content.constructor.name])).toEqual([[0, 2, 'ContentDeleted'], [2, 1, 'ContentAny']]);
		expect(anchorsOf(res.bytes, 1, 2)).toEqual({ origin: [1, 1], rightOrigin: null });
		// Nothing to change where the update deletes them all, here as two ranges.
		const deleted = anyFrame([[2, 0, [{ ...values, key: 'other' }]]], [[2, [[0, 1], [1, 2]]]]);
		expect(auth.admitUpdate('t', deleted).bytes).toEqual(deleted);
		auth.destroy();
	});

	it('admits values of one map key past the budget and shows the one that came last', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		await auth.acquire('t');
		const viewer = new Y.Doc();
		const set = (client, ...any) => [client, 0, [{ any, parent: 'm', key: 'k' }]];
		const shown = [];
		for (const sections of [Array.from({ length: 100 }, (_, i) => set(199 - i, i)), [set(50, 'late')], [set(40, 'two', 'values')]]) {
			const res = auth.admitUpdate('t', anyFrame(sections));
			expect(res.applied).toBe(true);
			Y.applyUpdate(viewer, res.bytes);
			const stored = new Y.Doc();
			Y.applyUpdate(stored, auth.diff('t'));
			for (const doc of [viewer, stored]) shown.push(doc.getMap('m').get('k'));
			stored.destroy();
		}
		expect(shown).toEqual([99, 99, 'late', 'late', 'values', 'values']);
		viewer.destroy();
		auth.destroy();
	});

	it('refuses no typing when another client parked something under the same ids', async () => {
		for (const waiting of [{ o: [999, 500], any: ['x'] }, { r: [999, 500], any: ['x'] }, { parentId: [999, 500], any: ['x'] }]) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const writer = new Y.Doc();
			const codes = [];
			writer.on('update', (u) => codes.push(auth.admitUpdate('t', u).code));
			const list = writer.getArray('arr');
			list.insert(0, ['a', 'b']);
			expect(auth.admitUpdate('t', anyFrame([[writer.clientID, 2, [waiting]]])).applied).toBe(true);
			for (let i = 0; i < 4; i++) list.insert(1, [i]);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(codes).toEqual(codes.map(() => null));
			expect(replica.getArray('arr').toJSON()).toEqual(list.toJSON());
			for (const doc of [writer, replica]) doc.destroy();
			auth.destroy();
		}
	});

	it('drops the mark in front of bold text that another editor deleted once a viewer sends that', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const editors = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		const viewer = new Y.Doc();
		viewer.on('update', (update, origin) => { if (origin !== 'server') expect(auth.admitUpdate('t', update).applied).toBe(true); });
		const text = (doc) => doc.getMap('m').get('text');
		editors[0].getMap('m').set('text', new Y.Text('some bold words'));
		const start = Y.encodeStateAsUpdate(editors[0]);
		Y.applyUpdate(editors[1], start);
		Y.applyUpdate(viewer, auth.admitUpdate('t', start).bytes, 'server');
		for (const editor of editors) {
			const before = Y.encodeStateVector(editor);
			if (editor === editors[0]) text(editor).format(5, 4, { bold: true });
			else text(editor).delete(5, 4);
			Y.applyUpdate(viewer, auth.admitUpdate('t', Y.encodeStateAsUpdate(editor, before)).bytes, 'server');
		}
		const stored = new Y.Doc();
		Y.applyUpdate(stored, auth.diff('t'));
		for (const doc of [viewer, stored]) expect(rawType(text(doc)).list.filter((c) => c.fmt)).toEqual([{ fmt: ['bold', null] }]);
		for (const doc of [...editors, viewer, stored]) doc.destroy();
		auth.destroy();
	});

	it('keeps every struct of an update that also deletes a map value, in whatever order its clients come', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		for (const [i, v] of ['old', 'new'].entries()) auth.admitUpdate('t', anyFrame([[50, i, [i ? { o: [50, 0], any: [v] } : { any: [v], parent: 'm', key: 'k' }]]]));
		expect(auth.admitUpdate('t', anyFrame([[10, 0, [{ any: ['ten'] }]], [20, 0, [{ any: ['twenty'] }]]], [[50, [[1, 1]]]])).applied).toBe(true);
		const replica = new Y.Doc();
		Y.applyUpdate(replica, auth.diff('t'));
		expect(replica.getArray('arr').toJSON()).toEqual(['ten', 'twenty']);
		expect(replica.getMap('m').toJSON()).toEqual({});
		replica.destroy();
		auth.destroy();
	});

	it('repairs an item of an update although the parked one with its id is dropped', async () => {
		const codes = await verifyEquivalenceSequence([
			anyFrame([[50, 0, [{ any: ['a', 'b', 'c'] }]]]),
			anyFrame([[11, 0, [{ o: [12, 5], any: ['parked'] }]]]),
			anyFrame([[11, 0, [{ o: [50, 2], r: [50, 0], any: ['sent'] }]]])
		].map(toHex));
		expect(codes).toEqual(['applied', 'applied', 'applied']);
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		auth.admitUpdate('t', anyFrame([[50, 0, [{ any: ['a', 'b', 'c'] }]]]));
		auth.admitUpdate('t', anyFrame([[11, 0, [{ o: [12, 5], any: ['parked'] }]]]));
		const { bytes } = auth.admitUpdate('t', anyFrame([[11, 0, [{ o: [50, 2], r: [50, 0], any: ['sent'] }]]]));
		expect(anchorsOf(bytes, 11, 0)).toEqual({ origin: [50, 2], rightOrigin: null });
		auth.destroy();
	});

	it('tries parked structs again when an update of another instance replaced the one they waited behind', async () => {
		const frames = ['01020b00870c0100880b00037d9a0e7d821e7daa2d00', '01010d00480b01017d9e0e00', '01010c00830d0001b100', '01010c00230103617272016c01b800', '01010c01c10c000c000100'];
		expect(await verifyEquivalenceSequence(frames, [, , , 'cluster'])).toEqual(frames.map(() => 'applied'));
	});

	it('answers updates that contradict a parked struct, however often they need new anchors', async () => {
		const sequences = [
			['01010d000701036172720000', '01010b01080103617272037db20e7d9a1e7d822e00', '01020b00c30d000d0001d8480b00017d870f00'],
			['01020d00840c00017a0401036172720361626300', '01010d00080103617272037dbe047da6147d8e2400'],
			['01020b00810c01010401036172720364656600', '01020b0001010361727201c80b000b00017dbf0d00'],
			['01020d00840b0101760401036172720377787900', '02010c00040103617272026364010d00c40c010c010362636400'],
			// The update and a parked struct name the same id, and the parked one needs a repair.
			['01010d01c80d000d00037dbf027da7127d8f2200', '01010c00240103617272016b016c00', '01020c01080103617272017d8603c10c000c000100', '01020d00c70c000c0200c40c000c02016400'],
			['01010c01870c000000', '01020b00230103617272016c0102c30b000c01010300', '01020c00c40b000b000171c80b000b00037d830c7dab1b7d932b00'],
			[
				'01020c000001240103617272016b016d00',
				'01040d00810c0101880c01017d8c05c70c010c0100880c01017d8e0500',
				'01010d06c80c010c01027d93057dbb1400',
				'01010c02c80d010d00017d950500',
				'01030d02280103617272016b037d9e057d86157dae24080103617272017d9f05480c02017da00500'
			]
		];
		for (const frames of sequences) {
			const codes = await verifyEquivalenceSequence(frames);
			expect(codes.slice(0, -1)).toEqual(frames.slice(1).map(() => 'applied'));
		}
	});

	/**
	 * One editor adds `rows` rows between 'a' and 'b'. The others insert there
	 * offline, `edit` by `edit`, and come back one after the other.
	 * @param {Array<[number, (list: Y.Array<string>) => void]>} offline
	 * @param {number} rows @param {object} [options]
	 */
	async function afterOffline(offline, rows, options) {
		const auth = createCrdtAuthority(options);
		await auth.acquire('t');
		const base = new Y.Doc();
		base.clientID = 50;
		base.getArray('arr').insert(0, ['a', 'b']);
		const start = Y.encodeStateAsUpdate(base);
		expect(auth.admitUpdate('t', start).applied).toBe(true);
		const online = Object.assign(new Y.Doc(), { clientID: 101 });
		Y.applyUpdate(online, start);
		online.transact(() => { for (let i = 0; i < rows; i++) online.getArray('arr').insert(1, ['row']); });
		const editors = offline.map(([clientID, edit]) => {
			const doc = Object.assign(new Y.Doc(), { clientID });
			Y.applyUpdate(doc, start);
			edit(doc.getArray('arr'));
			return doc;
		});
		const all = [online, ...editors];
		for (const doc of all) {
			const missing = auth.stateVector('t');
			Y.applyUpdate(doc, auth.diff('t', Y.encodeStateVector(doc)));
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(doc, missing)).applied).toBe(true);
		}
		const replica = new Y.Doc();
		Y.applyUpdate(replica, auth.diff('t'));
		const stored = replica.getArray('arr').toArray().filter((v) => v !== 'row').join(' ');
		const seen = all.map((doc) => {
			Y.applyUpdate(doc, auth.diff('t', Y.encodeStateVector(doc)));
			return doc.getArray('arr').toArray().filter((v) => v !== 'row').join(' ');
		});
		auth.destroy();
		for (const doc of [base, replica, ...all]) doc.destroy();
		return { stored, seen };
	}

	it('keeps the order in which an offline editor put its rows, also past the budget', async () => {
		const twice = (list) => { list.insert(1, ['first']); list.insert(1, ['second']); };
		for (const options of [undefined, { maxSamePositionInserts: 1 }]) {
			const { stored, seen } = await afterOffline([[103, twice]], 300, options);
			expect(stored).toBe('a second first b');
			expect(seen).toEqual([stored, stored]);
		}
	});

	it('shows every editor the same when several come back to hundreds of new rows', async () => {
		const { stored, seen } = await afterOffline([
			[102, (list) => list.insert(0, ['102'])],
			[104, (list) => { list.insert(1, ['104 in the rows']); list.insert(0, ['104']); }],
			[103, (list) => list.insert(0, ['103'])]
		], 300);
		expect(seen).toEqual(seen.map(() => stored));
	});

	it('keeps the anchors an editor gave its text when only parked items cost too much', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const base = new Y.Doc();
		base.clientID = 50;
		base.getText('text').insert(0, 'ab');
		const start = Y.encodeStateAsUpdate(base);
		auth.admitUpdate('t', start);
		const editors = [101, 102, 103].map((clientID) => {
			const doc = Object.assign(new Y.Doc(), { clientID });
			Y.applyUpdate(doc, start);
			const before = Y.encodeStateVector(doc);
			doc.getText('text').insert(1, String(clientID % 10));
			return { doc, typed: Y.encodeStateAsUpdate(doc, before) };
		});
		for (let i = 0; i < 200; i++) {
			auth.admitUpdate('t', anyFrame([[5000 + i, 0, [{ o: [103, 0], any: [1] }]]]));
			auth.admitUpdate('t', anyFrame([[900 + i, 0, [{ o: [103, 0], r: [5000 + i, 0], any: [2] }]]]));
		}
		for (const i of [0, 2, 1]) {
			const res = auth.admitUpdate('t', editors[i].typed);
			expect(res.applied).toBe(true);
			for (const { doc } of editors) if (doc !== editors[i].doc) Y.applyUpdate(doc, res.bytes);
		}
		const replica = new Y.Doc();
		Y.applyUpdate(replica, auth.diff('t'));
		for (const { doc } of editors) {
			Y.applyUpdate(doc, auth.diff('t', Y.encodeStateVector(doc)));
			expect(doc.getText('text').toString()).toBe(replica.getText('text').toString());
			doc.destroy();
		}
		auth.destroy();
		base.destroy();
		replica.destroy();
	});

	it('repairs an item of an update that had to wait for a parked one', async () => {
		const waits = anyFrame([[11, 0, [{ o: [10, 0], any: ['p'] }]]]);
		for (const item of [{ o: [11, 0], r: [11, 0] }, { o: [11, 0], r: [10, 0] }]) {
			const codes = await verifyEquivalenceSequence([waits, anyFrame([[10, 0, [{ any: ['z'] }, { ...item, any: ['s'] }]]])].map(toHex));
			expect(codes).toEqual(['applied', 'applied']);
		}
	});

	it('admits the rest of an item past the budget while a parked one waits for it', async () => {
		const at = { o: [1, 0], r: [1, 1] };
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		await auth.acquire('t');
		const sub = new Y.Doc();
		const admit = (sections) => {
			const res = auth.admitUpdate('t', anyFrame(sections));
			expect(res.applied).toBe(true);
			Y.applyUpdate(sub, res.bytes);
		};
		admit([[1, 0, [{ any: ['a', 'b'] }]]]);
		admit([[10, 0, [{ any: ['p'], ...at }]]]);
		// Client 2000 comes first in an update, and waits there for client 10.
		admit([[2000, 0, [{ any: ['w'], o: [10, 1] }]]]);
		admit([[900, 0, Array.from({ length: 64 }, () => ({ any: ['x'], ...at }))], [10, 0, [{ any: ['p', 'q'], ...at }]]]);
		const replica = new Y.Doc();
		Y.applyUpdate(replica, auth.diff('t'));
		expect(sub.getArray('arr').toJSON()).toEqual(replica.getArray('arr').toJSON());
		expect(replica.getArray('arr').toArray().filter((v) => v !== 'x')).toEqual(['a', 'p', 'q', 'w', 'b']);
		for (const doc of [sub, replica]) doc.destroy();
		auth.destroy();
	});

	it('syncs two instances that got different structs under one id from a client', async () => {
		const waiting = (clock) => anyFrame([[999, 0, [{ o: [101, clock], any: ['x' + clock] }]]]);
		for (const [first, second] of [[anyFrame([[999, 0, [{ any: ['x'] }]]]), waiting(5000)], [waiting(6000), waiting(5000)]]) {
			const a = createCrdtAuthority();
			const b = createCrdtAuthority();
			await a.acquire('t');
			await b.acquire('t');
			a.admitUpdate('t', first);
			b.admitUpdate('t', second);
			a.admitUpdate('t', anyFrame([[101, 0, [{ any: ['typed on a'] }]]]));
			b.admitUpdate('t', anyFrame([[102, 0, [{ any: ['typed on b'] }]]]));
			expect(b.admitUpdate('t', a.diff('t'), { source: 'cluster' }).ok).toBe(true);
			expect(a.admitUpdate('t', b.diff('t'), { source: 'cluster' }).ok).toBe(true);
			for (const auth of [a, b]) {
				const replica = new Y.Doc();
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.getArray('arr').toArray().filter((v) => v !== 'x').sort()).toEqual(['typed on a', 'typed on b']);
				replica.destroy();
				auth.destroy();
			}
		}
	});

	it('orders an ill-ordered item alike on two instances that hold different neighbours', async () => {
		const D = 50;
		const base = anyFrame([[D, 0, [{ any: [1, 2, 3] }]]]);
		const gap = (g, value) => ({ any: [value], ...(g > 0 && { o: [D, g - 1] }), ...(g < 3 && { r: [D, g] }) });
		const units = [undefined, [D, 0], [D, 1], [D, 2]];
		for (const [s, left, right] of [[10, 20, 30], [20, 30, 10], [30, 10, 20]]) {
			for (const o of units) for (const r of units) {
				if ((!o && !r) || (r ? r[1] : 3) === (o ? o[1] : -1) + 1) continue;
				const raw = anyFrame([[s, 0, [{ any: ['S'], o, r }]]]);
				for (let ga = 0; ga < 4; ga++) for (let gb = 0; gb < 4; gb++) {
					const instances = [createCrdtAuthority(), createCrdtAuthority()];
					const held = [anyFrame([[left, 0, [gap(ga, 'a')]]]), anyFrame([[right, 0, [gap(gb, 'b')]]])];
					const sent = [];
					for (const [i, auth] of instances.entries()) {
						await auth.acquire('t');
						sent.push([base, held[i], raw].map((u) => auth.admitUpdate('t', u).bytes));
					}
					const views = instances.map((auth, i) => {
						for (const u of sent[1 - i]) auth.admitUpdate('t', u, { source: 'cluster' });
						const replica = new Y.Doc();
						Y.applyUpdate(replica, auth.diff('t'));
						const view = replica.getArray('arr').toJSON();
						replica.destroy();
						auth.destroy();
						return view;
					});
					expect(views[1]).toEqual(views[0]);
				}
			}
		}
	});

	it('opens a stored document again whatever was parked in it', async () => {
		const A = 101;
		const X = 999;
		for (const parked of [{ any: ['x'], parentId: [A, 3] }, { o: [A, 3], r: [X, 0], any: ['x'] }]) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const send = (u) => expect(auth.admitUpdate('t', u).applied).toBe(true);
			const typed = [];
			const doc = new Y.Doc();
			doc.clientID = A;
			doc.on('update', (u) => typed.push(u));
			for (let i = 0; i < 6; i++) doc.getArray('arr').insert(i, [i]);
			send(typed[0]);
			send(anyFrame([[X, 0, [{ any: ['other'], parent: 'other' }]]]));
			// Clock 1 never arrives, so the item waits behind it for good.
			send(anyFrame([[X, 2, [parked]]]));
			for (const u of typed.slice(1)) send(u);
			const reopened = createCrdtAuthority({ persist: { load: () => auth.diff('t') } });
			await reopened.acquire('t');
			const replica = new Y.Doc();
			Y.applyUpdate(replica, reopened.diff('t'));
			expect(replica.getArray('arr').toJSON()).toEqual([0, 1, 2, 3, 4, 5]);
			for (const d of [doc, replica]) d.destroy();
			auth.destroy();
			reopened.destroy();
		}
	});

	it.each([
		// They name the next two units of the editor, which end up in two lists.
		['between units of an editor that are still to come', [[2, 0, [{ o: [4, 9], any: ['x'] }, { o: [6, 0], r: [6, 1], any: ['x'] }]]]],
		['behind the next unit of an editor and before one that is there', [[2, 0, [{ o: [6, 0], r: [1, 0], any: ['x'] }]]]],
		['for each other in a circle', [
			[16, 0, [{ o: [15, 1], r: [15, 1], any: ['x'] }, { o: [16, 0], any: ['x'] }]],
			[15, 0, [{ o: [12, 0], any: ['x'] }, { gc: 1 }]],
			[12, 0, [{ o: [16, 0], r: [16, 0], any: ['x'] }]]
		]]
	])('keeps an editor working, viewers in sync and the document open when items wait %s', async (_name, waiting) => {
		let stored = anyFrame([[1, 0, [{ any: [0] }]]]);
		const persist = { load: () => stored, store: (_topic, bytes) => { stored = bytes; } };
		const auth = createCrdtAuthority({ persist });
		const reopened = createCrdtAuthority({ persist });
		await auth.acquire('t');
		const docs = Array.from({ length: 4 }, () => new Y.Doc());
		const [editor, before, after, replica] = docs;
		editor.clientID = 6;
		const send = (u) => {
			const res = auth.admitUpdate('t', u);
			expect(res.applied).toBe(true);
			Y.applyUpdate(before, res.bytes);
		};
		const own = (doc) => ['arr', 'other'].map((name) => doc.getArray(name).toJSON().filter((v) => v !== 'x'));
		try {
			for (const doc of [editor, before]) Y.applyUpdate(doc, stored);
			editor.on('update', send);
			send(anyFrame(waiting));
			Y.applyUpdate(after, auth.diff('t'));
			editor.transact(() => {
				editor.getArray('arr').push(['a']);
				editor.getArray('other').push(['b']);
			});
			editor.getArray('arr').push(['c']);
			Y.applyUpdate(after, auth.diff('t', Y.encodeStateVector(after)));
			// What a viewer sends when it comes back holds the waiting items too.
			for (const viewer of [before, after]) {
				viewer.getArray('other').push(['v']);
				expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(viewer))).toMatchObject({ ok: true, applied: true });
			}
			expect(await auth.persistNow('t')).toMatchObject({ ok: true });
			await reopened.acquire('t');
			Y.applyUpdate(replica, reopened.diff('t'));
			expect(own(replica)).toEqual([[0, 'a', 'c'], ['b', 'v', 'v']]);
		} finally {
			auth.destroy();
			reopened.destroy();
			for (const doc of docs) doc.destroy();
		}
	});

	it.each([
		['on the next one of the same client', 'MALFORMED_UPDATE', [[7, 0, Array.from({ length: 4096 }, (_, i) => {
			const next = [7, (i + 1) % 4096];
			return { o: next, r: next, str: 'x' };
		})]]],
		['on one of the next client', 'applied', Array.from({ length: 4096 }, (_, i) => {
			const next = [4095 - i, 0];
			return [4096 - i, 0, [i === 4095 ? { any: [1] } : { o: next, r: next, any: [1] }]];
		})]
	])('answers thousands of items that each anchor %s, in a new process', (_name, answer, sections) => {
		// Compiled code needs less stack, so only the first call of a process shows it.
		const run = (call) => execFileSync(process.execPath, ['--input-type=module', '-e', `
			import { readFileSync } from 'node:fs';
			import { createCrdtAuthority } from ${JSON.stringify(new URL('../src/plugins/crdt/replica.js', import.meta.url).href)};
			const bytes = new Uint8Array(readFileSync(0));
			const answer = await (${call})().catch((err) => err.code ?? err.message);
			process.stdout.write(answer);
		`], { input: anyFrame(sections), encoding: 'utf8' });
		expect(run(`async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			return auth.admitUpdate('t', bytes).code ?? 'applied';
		}`)).toBe(answer);
		expect(run(`async () => {
			await createCrdtAuthority({ persist: { load: () => bytes } }).acquire('t');
			return 'applied';
		}`)).toBe(answer);
	});

	it('admits and loads an update whose items each anchor on the next one in it, however long the chain', async () => {
		const chain = (length) => anyFrame(Array.from({ length }, (_, i) => {
			const client = length - i;
			return [client, 0, [client === 1 ? { any: [1] } : { o: [client - 1, 0], r: [client - 1, 0], any: [client] }]];
		}));
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const stored = createCrdtAuthority({ persist: { load: () => chain(8000) } });
		try {
			expect(auth.admitUpdate('t', chain(4000)).applied).toBe(true);
			await stored.acquire('t');
			const replica = new Y.Doc();
			Y.applyUpdate(replica, stored.diff('t'));
			expect(replica.getArray('arr').length).toBe(8000);
			replica.destroy();
		} finally {
			auth.destroy();
			stored.destroy();
		}
	});

	it.each([
		['struct', 1],
		['struct', 2],
		['wild', 9],
		['wild', 10]
	])('holds incremental === diff() across 300 seeded crafted frames (%s seed %d)', async (mode, seedNum) => {
		let seed = seedNum * 1009 + (mode === 'wild' ? 777 : 0);
		const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
		const ri = (n) => Math.floor(rnd() * n);
		const pick = (a) => a[ri(a.length)];

		const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: 1 << 22 });
		await auth.acquire('t');
		const subscriber = new Y.Doc();
		const seedDoc = new Y.Doc();
		seedDoc.clientID = 500 + seedNum;
		try {
			seedDoc.transact(() => {
				const m = seedDoc.getMap('root'); m.set('a', 1); m.set('b', 'x'); const n = new Y.Map(); n.set('z', 1); m.set('nested', n);
				const a = seedDoc.getArray('arr'); a.insert(0, [1, 2, 3, 'q']); const s = new Y.Array(); s.insert(0, ['s1', 's2']); a.insert(1, [s]);
				const t = seedDoc.getText('text'); t.insert(0, 'hello world'); t.format(0, 5, { bold: true });
				seedDoc.getMap('m2').set('k', new Y.Text('inner'));
			});
			seedDoc.transact(() => {
				seedDoc.getArray('arr').delete(0, 1);
				seedDoc.getMap('root').set('a', 2);
				seedDoc.getText('text').delete(2, 3);
			});
			const r0 = auth.admitUpdate('t', Y.encodeStateAsUpdate(seedDoc));
			expect(r0.applied).toBe(true);
			Y.applyUpdate(subscriber, r0.bytes);

			const allIds = (doc) => {
				const ids = [];
				for (const [client, structs] of doc.store.clients) for (const st of structs) ids.push({ client, clock: st.id.clock, len: st.length });
				return ids;
			};
			const writeAny = (e) => {
				const k = ri(5);
				if (k === 0) { enc.writeUint8(e, 125); enc.writeVarInt(e, ri(1000) - 500); }
				else if (k === 1) { enc.writeUint8(e, 119); enc.writeVarString(e, 'v' + ri(99)); }
				else if (k === 2) { enc.writeUint8(e, 120); }
				else if (k === 3) { enc.writeUint8(e, 117); enc.writeVarUint(e, 1); enc.writeUint8(e, 125); enc.writeVarInt(e, 7); }
				else { enc.writeUint8(e, 118); enc.writeVarUint(e, 1); enc.writeVarString(e, 'k'); enc.writeUint8(e, 126); }
			};
			const refFrom = (pool, sv) => {
				if (mode === 'wild' && rnd() < 0.15) {
					const clients = [...sv.keys()];
					const client = clients.length && rnd() < 0.7 ? pick(clients) : 1000 + ri(60);
					return { client, clock: (sv.get(client) || 0) + ri(4) };
				}
				const r = pick(pool);
				return { client: r.client, clock: r.clock + ri(r.len) };
			};
			const genUpdate = (doc) => {
				const ids = allIds(doc);
				const sv = Y.decodeStateVector(Y.encodeStateVector(doc));
				const e = enc.createEncoder();
				const nClients = 1 + ri(2);
				enc.writeVarUint(e, nClients);
				const used = new Set();
				const own = [];
				for (let c = 0; c < nClients; c++) {
					let client;
					const existing = [...sv.keys()];
					do { client = rnd() < 0.5 && existing.length ? pick(existing) : 1000 + ri(50); } while (used.has(client) && !(mode === 'wild' && rnd() < 0.05));
					used.add(client);
					const state = sv.get(client) || 0;
					let clock = rnd() < 0.85 ? state : (rnd() < 0.5 ? Math.max(0, state - 1 - ri(3)) : state + 1 + ri(3));
					const n = 1 + ri(4);
					enc.writeVarUint(e, n); enc.writeVarUint(e, client); enc.writeVarUint(e, clock);
					for (let i = 0; i < n; i++) {
						const contentRef = pick([8, 8, 4, 4, 7, 1, 6, 2]);
						const refPool = ids.concat(own);
						const hasO = rnd() < 0.55 && refPool.length;
						const hasR = rnd() < 0.4 && refPool.length;
						const parentSub = !hasO && !hasR && rnd() < 0.4;
						enc.writeUint8(e, contentRef | (hasO ? 128 : 0) | (hasR ? 64 : 0) | (parentSub ? 32 : 0));
						if (hasO) { const r = refFrom(refPool, sv); enc.writeVarUint(e, r.client); enc.writeVarUint(e, r.clock); }
						if (hasR) { const r = refFrom(refPool, sv); enc.writeVarUint(e, r.client); enc.writeVarUint(e, r.clock); }
						if (!hasO && !hasR) {
							if (rnd() < 0.6 || refPool.length === 0) { enc.writeVarUint(e, 1); enc.writeVarString(e, pick(['root', 'arr', 'text', 'm2', 'zz'])); }
							else { const r = refFrom(refPool, sv); enc.writeVarUint(e, 0); enc.writeVarUint(e, r.client); enc.writeVarUint(e, r.clock); }
							if (parentSub) enc.writeVarString(e, pick(['a', 'b', 'nested', 'k', 'new']));
						}
						let len = 1;
						if (contentRef === 8) { len = 1 + ri(2); enc.writeVarUint(e, len); for (let j = 0; j < len; j++) writeAny(e); }
						else if (contentRef === 4) { const s = pick(['x', 'yz', 'abc', 'Q']); len = s.length; enc.writeVarString(e, s); }
						else if (contentRef === 7) { enc.writeVarUint(e, pick([0, 1, 2, 4, 6])); }
						else if (contentRef === 1) { len = 1 + ri(3); enc.writeVarUint(e, len); }
						else if (contentRef === 6) { enc.writeVarString(e, 'bold'); enc.writeVarString(e, pick(['true', 'null'])); }
						else if (contentRef === 2) { len = 1; enc.writeVarUint(e, 1); enc.writeVarString(e, '1'); }
						own.push({ client, clock, len });
						clock += len;
					}
				}
				const dsClients = rnd() < 0.5 ? 0 : 1 + ri(2);
				const dsUsed = new Set();
				const dsEntries = [];
				for (let c = 0; c < dsClients; c++) {
					let client = rnd() < 0.7 && sv.size ? pick([...sv.keys()]) : pick([...used]);
					if (mode === 'wild' && rnd() < 0.2) client = 2000 + ri(10);
					if (dsUsed.has(client)) continue; dsUsed.add(client);
					const state = Math.max(sv.get(client) || 0, 1);
					const k = 1 + ri(2); const ranges = []; let at = ri(state + (mode === 'wild' ? 4 : 0));
					for (let j = 0; j < k; j++) { const l = 1 + ri(3); ranges.push([at, l]); at += l + ri(3); }
					dsEntries.push([client, ranges]);
				}
				enc.writeVarUint(e, dsEntries.length);
				for (const [client, ranges] of dsEntries) {
					enc.writeVarUint(e, client);
					enc.writeVarUint(e, ranges.length);
					for (const [a, l] of ranges) { enc.writeVarUint(e, a); enc.writeVarUint(e, l); }
				}
				return enc.toUint8Array(e);
			};

			let applied = 0;
			for (let it = 0; it < 300; it++) {
				const cand = genUpdate(subscriber);
				const res = auth.admitUpdate('t', cand);
				if (!res.applied) continue;
				applied++;
				expect(() => Y.applyUpdate(subscriber, res.bytes)).not.toThrow();
				const rebuilt = new Y.Doc();
				try {
					Y.applyUpdate(rebuilt, auth.diff('t'));
					expect(rawView(subscriber)).toBe(rawView(rebuilt));
				} finally {
					rebuilt.destroy();
				}
			}
			expect(applied).toBeGreaterThan(200);
		} finally {
			auth.destroy();
			subscriber.destroy();
			seedDoc.destroy();
		}
	}, 30_000);

	it('admits honest shuffled multi-editor updates (text, formatting, arrays, nested maps, undo/redo) with zero false refusals', async () => {
		for (const s of [1, 4, 8]) {
			let seed = s * 7919;
			const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
			const ri = (n) => Math.floor(rnd() * n);
			const docs = [1, 2, 3].map((id) => { const d = new Y.Doc(); d.clientID = id + s * 10; return d; });
			const undos = docs.map((d) => new Y.UndoManager([d.getText('text'), d.getArray('arr'), d.getMap('root')]));
			const queue = [];
			for (let step = 0; step < 90; step++) {
				const idx = ri(docs.length);
				const d = docs[idx];
				const updates = [];
				const onU = (u) => updates.push(u);
				d.on('update', onU);
				const op = ri(9);
				if (op === 0) { const t = d.getText('text'); t.insert(ri(t.length + 1), ['a', 'bc', 'xyz', ' '][ri(4)]); }
				else if (op === 1) { const t = d.getText('text'); if (t.length > 0) { const pos = ri(t.length); t.delete(pos, 1 + ri(Math.min(3, t.length - pos))); } }
				else if (op === 2) { const t = d.getText('text'); if (t.length > 0) { const pos = ri(t.length); t.format(pos, 1 + ri(Math.min(4, t.length - pos)), { bold: ri(2) === 0 ? true : null }); } }
				else if (op === 3) { const a = d.getArray('arr'); a.insert(ri(a.length + 1), [ri(100), 's' + ri(20)]); }
				else if (op === 4) { const a = d.getArray('arr'); if (a.length > 0) a.delete(ri(a.length), 1); }
				else if (op === 5) { const m = d.getMap('root'); m.set('k' + ri(5), ri(3) === 0 ? new Y.Map() : ri(50)); }
				else if (op === 6) { const m = d.getMap('root'); const k = 'k' + ri(5); const v = m.get(k); if (v instanceof Y.Map) v.set('n' + ri(3), ri(10)); else m.delete(k); }
				else if (op === 7) { undos[idx].undo(); }
				else { undos[idx].redo(); }
				d.off('update', onU);
				for (const u of updates) queue.push(u);
				if (step % 4 === 0 && queue.length > 0) Y.applyUpdate(docs[ri(docs.length)], queue[ri(queue.length)]);
			}
			for (let i = queue.length - 1; i > 0; i--) {
				const j = ri(i + 1);
				[queue[i], queue[j]] = [queue[j], queue[i]];
			}
			const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: 1 << 22 });
			await auth.acquire('t');
			const sub = new Y.Doc();
			try {
				for (const u of queue) {
					const res = auth.admitUpdate('t', u);
					expect(res.ok).toBe(true);
					if (!res.applied) continue;
					Y.applyUpdate(sub, res.bytes);
					const rebuilt = new Y.Doc();
					try {
						Y.applyUpdate(rebuilt, auth.diff('t'));
						expect(rawView(sub)).toBe(rawView(rebuilt));
					} finally {
						rebuilt.destroy();
					}
				}
			} finally {
				auth.destroy();
				sub.destroy();
				for (const d of docs) d.destroy();
			}
		}
	});

	it('admits honest 3-client offline-reconnect updates with tail- and head-anchored virtual items', async () => {
		// Case A (L in doc, R virtual with rDoc === null):
		// Server has [1:0('a'), 1:1('b', origin=1:0, rightOrigin=3:0), 3:0('c')].
		// Offline client 2 inserts 'x' (2:0), syncs server, inserts 'y' (2:1, origin=1:1, rightOrigin=2:0),
		// and uploads [2:0, 2:1] in one update.
		{
			const d1 = new Y.Doc(); d1.clientID = 1;
			const d2 = new Y.Doc(); d2.clientID = 2;
			const d3 = new Y.Doc(); d3.clientID = 3;
			d1.getText('t').insert(0, 'a');
			d3.getText('t').insert(0, 'c');
			Y.applyUpdate(d1, Y.encodeStateAsUpdate(d3));
			d1.getText('t').insert(1, 'b'); // 'abc' -> 1:1 has origin=1:0, rightOrigin=3:0
			const serverState = Y.encodeStateAsUpdate(d1);

			d2.getText('t').insert(0, 'x'); // 2:0 origin=null, rightOrigin=null
			Y.applyUpdate(d2, serverState); // [1:0 'a', 1:1 'b', 2:0 'x', 3:0 'c']
			expect(d2.getText('t').toString()).toBe('abxc');
			const svServer = Y.encodeStateVector(d1);
			d2.getText('t').insert(2, 'y'); // 2:1 origin=1:1, rightOrigin=2:0
			const diff2 = Y.encodeStateAsUpdate(d2, svServer);

			const auth = createCrdtAuthority({ maxDocumentBytes: 1 << 20 });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', serverState).ok).toBe(true);
				const res = auth.admitUpdate('t', diff2);
				expect(res).toMatchObject({ ok: true, applied: true });
				const check = new Y.Doc();
				Y.applyUpdate(check, auth.diff('t'));
				expect(check.getText('t').toString()).toBe(d2.getText('t').toString());
				check.destroy();
			} finally {
				auth.destroy();
				d1.destroy(); d2.destroy(); d3.destroy();
			}
		}

		// Case B (symmetric: L virtual with lDoc === null, R in doc):
		// Server has [1:0('a'), 1:1('b'), 3:0('c')]. Offline client 0 inserts 'x' (0:0),
		// syncs server (['x', 'a', 'b', 'c']), inserts 'y' between 'x' and 'a'
		// (0:1, origin=0:0, rightOrigin=1:0), and uploads [0:0, 0:1] in one update.
		{
			const d0 = new Y.Doc(); d0.clientID = 0;
			const d1 = new Y.Doc(); d1.clientID = 1;
			const d3 = new Y.Doc(); d3.clientID = 3;
			d1.getText('t').insert(0, 'a');
			d3.getText('t').insert(0, 'c');
			Y.applyUpdate(d1, Y.encodeStateAsUpdate(d3));
			d1.getText('t').insert(1, 'b'); // 'abc'
			const serverState = Y.encodeStateAsUpdate(d1);

			d0.getText('t').insert(0, 'x'); // 0:0 origin=null, rightOrigin=null
			Y.applyUpdate(d0, serverState); // 'xabc'
			expect(d0.getText('t').toString()).toBe('xabc');
			const svServer = Y.encodeStateVector(d1);
			d0.getText('t').insert(1, 'y'); // 0:1 origin=0:0, rightOrigin=1:0
			const diff0 = Y.encodeStateAsUpdate(d0, svServer);

			const auth = createCrdtAuthority({ maxDocumentBytes: 1 << 20 });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', serverState).ok).toBe(true);
				const res = auth.admitUpdate('t', diff0);
				expect(res).toMatchObject({ ok: true, applied: true });
				const check = new Y.Doc();
				Y.applyUpdate(check, auth.diff('t'));
				expect(check.getText('t').toString()).toBe(d0.getText('t').toString());
				check.destroy();
			} finally {
				auth.destroy();
				d0.destroy(); d1.destroy(); d3.destroy();
			}
		}
	});

	it('admits legitimate offline edits exceeding 1,024 chained non-merging items', async () => {
		const d1 = new Y.Doc(); d1.clientID = 1;
		const d2 = new Y.Doc(); d2.clientID = 2;
		const d3 = new Y.Doc(); d3.clientID = 3;
		d1.getArray('a').insert(0, [new Uint8Array([1])]);
		Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1));
		d2.getArray('a').insert(1, [new Uint8Array([2])]); // 2:0 has origin=1:0
		const serverState = Y.encodeStateAsUpdate(d2);
		const svServer = Y.encodeStateVector(d2);

		Y.applyUpdate(d3, serverState);
		// Insert 1,050 non-merging ContentBinary items sequentially between 1:0 and 2:0,
		// plus a prepended chain of 1,050 items before 2:0.
		d3.transact(() => {
			const arr = d3.getArray('a');
			for (let i = 0; i < 1050; i++) arr.insert(1 + i, [new Uint8Array([i & 255])]);
		});
		const forwardUpdate = Y.encodeStateAsUpdate(d3, svServer);

		const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: 1 << 21 });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', serverState).ok).toBe(true);
			const res = auth.admitUpdate('t', forwardUpdate);
			expect(res).toMatchObject({ ok: true, applied: true });
			const check = new Y.Doc();
			Y.applyUpdate(check, auth.diff('t'));
			expect(check.getArray('a').length).toBe(1052);
			check.destroy();
		} finally {
			auth.destroy();
			d1.destroy(); d2.destroy(); d3.destroy();
		}
	});

	it('does not falsely refuse exact-cap updates that merge mid-document strings, ContentAny, or overwrite new nested map keys', async () => {
		// (a) Mid-document ContentString merge: doc has 1:0 ('z') and 1:1 ('a', rightOrigin=1:0);
		// inserting 'b' at index 1 merges into 1:1 with +1 byte total growth.
		{
			const d = new Y.Doc(); d.clientID = 1;
			d.getText('t').insert(0, 'z');
			d.getText('t').insert(0, 'a');
			const baseSnap = Y.encodeStateAsUpdate(d);
			let insertB = null;
			d.once('update', (u) => { insertB = u; });
			d.getText('t').insert(1, 'b');
			const exactAfter = Y.encodeStateAsUpdate(d).byteLength;
			expect(exactAfter).toBe(baseSnap.byteLength + 1);

			const auth = createCrdtAuthority({ maxDocumentBytes: exactAfter });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', baseSnap).ok).toBe(true);
				const res = auth.admitUpdate('t', /** @type {Uint8Array} */ (insertB));
				expect(res).toMatchObject({ ok: true, applied: true });
			} finally {
				auth.destroy();
				d.destroy();
			}
		}

		// (b) ContentAny merge: doc has [true] at 1:0; pushing [true] merges with +1 byte growth.
		{
			const d = new Y.Doc(); d.clientID = 1;
			d.getArray('a').insert(0, [true]);
			const baseSnap = Y.encodeStateAsUpdate(d);
			let pushNext = null;
			d.once('update', (u) => { pushNext = u; });
			d.getArray('a').insert(1, [true]);
			const exactAfter = Y.encodeStateAsUpdate(d).byteLength;
			expect(exactAfter).toBe(baseSnap.byteLength + 1);

			const auth = createCrdtAuthority({ maxDocumentBytes: exactAfter });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', baseSnap).ok).toBe(true);
				const res = auth.admitUpdate('t', /** @type {Uint8Array} */ (pushNext));
				expect(res).toMatchObject({ ok: true, applied: true });
			} finally {
				auth.destroy();
				d.destroy();
			}
		}

		// (c) Same-update map key overwrite on newly created nested Y.Map (gc: true):
		// 90-byte binary value is overwritten and GC'd in the same update, so final doc
		// fits under the 150-byte cap even though baseDoc (80 B) + 90 B > 150 B.
		{
			const seed = new Y.Doc({ gc: true }); seed.clientID = 1;
			seed.getText('pad').insert(0, 'x'.repeat(70));
			const seedSnap = Y.encodeStateAsUpdate(seed);

			const d5 = new Y.Doc({ gc: true }); d5.clientID = 5;
			const d6 = new Y.Doc({ gc: true }); d6.clientID = 6;
			const nested = new Y.Map();
			d5.getMap('m').set('sub', nested);
			const createSub = Y.encodeStateAsUpdate(d5);
			Y.applyUpdate(d6, createSub);
			nested.set('k', new Uint8Array(90));
			/** @type {Y.Map<any>} */ (d6.getMap('m').get('sub')).set('k', 1);
			const combined = Y.mergeUpdates([Y.encodeStateAsUpdate(d5), Y.encodeStateAsUpdate(d6)]);
			const verify = new Y.Doc({ gc: true });
			Y.applyUpdate(verify, seedSnap);
			Y.applyUpdate(verify, combined);
			const finalBytes = Y.encodeStateAsUpdate(verify).byteLength;
			const ceiling = 150;
			expect(combined.byteLength).toBeLessThanOrEqual(ceiling);
			expect(seedSnap.byteLength + 90).toBeGreaterThan(ceiling);
			expect(finalBytes).toBeLessThanOrEqual(ceiling);

			const auth = createCrdtAuthority({ maxDocumentBytes: ceiling, gc: true });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', seedSnap).ok).toBe(true);
				const res = auth.admitUpdate('t', combined);
				expect(res).toMatchObject({ ok: true, applied: true });
			} finally {
				auth.destroy();
				verify.destroy();
				seed.destroy();
				d5.destroy(); d6.destroy();
			}
		}
	});

	it('strictly enforces maxDocumentBytes during exact staging with pending buffers and never partially mutates rec.doc', async () => {
		const d1 = new Y.Doc(); d1.clientID = 1;
		const d2 = new Y.Doc(); d2.clientID = 2;
		const u1a = (() => { let out; d1.once('update', (u) => { out = u; }); d1.getText('t').insert(0, 'seed'); return out; })();
		// Create an out-of-order parked update for client 2 (skip clock 0..3, send clock 4..23).
		d2.getText('t').insert(0, 'abcd');
		let parked2 = null;
		d2.once('update', (u) => { parked2 = u; });
		d2.getText('t').insert(4, 'X'.repeat(20));

		// Measure exact doc+pending size after u1a + parked2, and set ceiling right below what an extra 40-byte update needs.
		const ref = new Y.Doc();
		Y.applyUpdate(ref, u1a);
		Y.applyUpdate(ref, /** @type {Uint8Array} */ (parked2));
		const baseTotal = Y.encodeStateAsUpdate(ref).byteLength + (ref.store.pendingStructs?.update.byteLength ?? 0);
		const ceiling = baseTotal + 10;

		const auth = createCrdtAuthority({ maxDocumentBytes: ceiling });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', u1a).ok).toBe(true);
			expect(auth.admitUpdate('t', /** @type {Uint8Array} */ (parked2)).ok).toBe(true);
			const beforeDiff = auth.diff('t');

			// Attempt an update that pushes exact integrated + pending bytes over ceiling.
			const d3 = new Y.Doc(); d3.clientID = 3;
			let big3 = null;
			d3.once('update', (u) => { big3 = u; });
			d3.getText('t').insert(0, 'Z'.repeat(40));
			const refused = auth.admitUpdate('t', /** @type {Uint8Array} */ (big3));
			expect(refused).toMatchObject({ ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE', limit: ceiling });
			expect(refused.actual).toBeGreaterThan(ceiling);
			// Authority state must be byte-identical to before the refusal.
			expect(Buffer.from(auth.diff('t'))).toEqual(Buffer.from(beforeDiff));
			d3.destroy();
		} finally {
			auth.destroy();
			ref.destroy();
			d1.destroy(); d2.destroy();
		}
	});

	it('gives an item whose right anchor skips the rest of its left one a place every replica agrees on', async () => {
		// Build doc with merged item 4:0..1 ('ab') followed by 2:0 ('c', origin=4:1, rightOrigin=null).
		const d4 = new Y.Doc(); d4.clientID = 4;
		d4.getText('t').insert(0, 'ab'); // 4:0..1
		const d2 = new Y.Doc(); d2.clientID = 2;
		Y.applyUpdate(d2, Y.encodeStateAsUpdate(d4));
		d2.getText('t').insert(2, 'c'); // 2:0 has origin=4:1
		const serverState = Y.encodeStateAsUpdate(d2);

		// Craft update from client 9: item 9:0 ('x') with origin=4:0 and rightOrigin=2:0
		// (skips 4:1, which is 2:0's own origin inside the merged 4:0..1 item!).
		const e = enc.createEncoder();
		enc.writeVarUint(e, 1); // 1 client
		enc.writeVarUint(e, 1); // 1 struct
		enc.writeVarUint(e, 9); // client 9
		enc.writeVarUint(e, 0); // clock 0
		enc.writeUint8(e, 4 | 128 | 64); // ContentString + hasOrigin + hasRightOrigin
		enc.writeVarUint(e, 4); enc.writeVarUint(e, 0); // origin = 4:0
		enc.writeVarUint(e, 2); enc.writeVarUint(e, 0); // rightOrigin = 2:0
		enc.writeVarString(e, 'x');
		enc.writeVarUint(e, 0); // empty DeleteSet
		const crafted = enc.toUint8Array(e);

		const auth = createCrdtAuthority({ maxDocumentBytes: 1 << 20 });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', serverState).ok).toBe(true);
			const { bytes } = auth.admitUpdate('t', crafted);
			expect(anchorsOf(bytes, 9, 0)).toEqual({ origin: [4, 0], rightOrigin: null });
			Y.applyUpdate(d2, bytes);
			expect(d2.getText('t').toString()).toBe('abcx');
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getText('t').toString()).toBe('abcx');
			replica.destroy();
		} finally {
			auth.destroy();
			d4.destroy(); d2.destroy();
		}
	});

	it('handles wide-span anchor checks without quadratic O(K * N) blowup', async () => {
		const base = new Y.Doc(); base.clientID = 1;
		// Create 2,500 distinct non-merging items in one Y.Array.
		base.transact(() => {
			const arr = base.getArray('a');
			for (let i = 0; i < 2500; i++) arr.insert(i, [new Uint8Array([i & 255])]);
		});
		const snap = Y.encodeStateAsUpdate(base);

		// Craft a frame with 1,500 items each spanning from item 0 to item 2499.
		const e = enc.createEncoder();
		enc.writeVarUint(e, 1);
		enc.writeVarUint(e, 1500);
		enc.writeVarUint(e, 77);
		enc.writeVarUint(e, 0);
		for (let i = 0; i < 1500; i++) {
			enc.writeUint8(e, 4 | 128 | 64);
			enc.writeVarUint(e, 1); enc.writeVarUint(e, 0);
			enc.writeVarUint(e, 1); enc.writeVarUint(e, 2499);
			enc.writeVarString(e, 'a');
		}
		enc.writeVarUint(e, 0);
		const wideFrame = enc.toUint8Array(e);

		const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: snap.byteLength + 16 });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', snap).ok).toBe(true);
			const t0 = performance.now();
			for (let r = 0; r < 5; r++) {
				const res = auth.admitUpdate('t', wideFrame);
				expect(res.ok).toBe(false);
			}
			const elapsed = performance.now() - t0;
			// Without lazy rank caching this would do 5 * 1500 * 2500 = 18.75M linked-list hops.
			expect(elapsed).toBeLessThan(1500);
		} finally {
			auth.destroy();
			base.destroy();
		}
	});
});

/** @param {number} seed @returns {(n: number) => number} */
function seededInts(seed) {
	let state = seed;
	return (n) => {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		return Math.floor((state / 0x80000000) * n);
	};
}

/** @param {Uint8Array} update @param {number} client @param {number} clock */
function anchorsOf(update, client, clock) {
	const st = Y.decodeUpdate(update).structs.find((s) => s.id.client === client && s.id.clock === clock);
	const pair = (id) => (id === null ? null : [id.client, id.clock]);
	return { origin: pair(st.origin), rightOrigin: pair(st.rightOrigin) };
}

/** @param {Uint8Array} update */
function sameAnchorItems(update) {
	return Y.decodeUpdate(update).structs.filter((s) =>
		s instanceof Y.Item && s.origin !== null && s.rightOrigin !== null &&
		s.origin.client === s.rightOrigin.client && s.origin.clock === s.rightOrigin.clock);
}

/**
 * Encode client sections of ContentAny items as one Yjs v1 update. Each entry
 * of `items` is `{ any | str, o?, r?, parent?, parentId?, key? }` with `o`,
 * `r` and `parentId` as `[client, clock]`, `{ gc: length }` or
 * `{ skip: length }`. Deletes are `[client, [[clock, length], ...]]`.
 * @param {Array<[number, number, any[]]>} sections
 * @param {Array<[number, Array<[number, number]>]>} [deletes]
 */
function anyFrame(sections, deletes = []) {
	const e = enc.createEncoder();
	enc.writeVarUint(e, sections.length);
	for (const [client, clock, items] of sections) {
		enc.writeVarUint(e, items.length);
		enc.writeVarUint(e, client);
		enc.writeVarUint(e, clock);
		for (const it of items) {
			if (it.gc || it.skip) {
				enc.writeUint8(e, it.gc ? 0 : 10);
				enc.writeVarUint(e, it.gc || it.skip);
				continue;
			}
			enc.writeUint8(e, (it.str ? 4 : 8) | (it.o ? 128 : 0) | (it.r ? 64 : 0) | (it.key ? 32 : 0));
			if (it.o) { enc.writeVarUint(e, it.o[0]); enc.writeVarUint(e, it.o[1]); }
			if (it.r) { enc.writeVarUint(e, it.r[0]); enc.writeVarUint(e, it.r[1]); }
			if (!it.o && !it.r) {
				enc.writeVarUint(e, it.parentId ? 0 : 1);
				if (it.parentId) { enc.writeVarUint(e, it.parentId[0]); enc.writeVarUint(e, it.parentId[1]); } else enc.writeVarString(e, it.parent ?? 'arr');
				if (it.key) enc.writeVarString(e, it.key);
			}
			if (it.str) {
				enc.writeVarString(e, it.str);
				continue;
			}
			enc.writeVarUint(e, it.any.length);
			for (const v of it.any) enc.writeAny(e, v);
		}
	}
	enc.writeVarUint(e, deletes.length);
	for (const [client, ranges] of deletes) {
		for (const n of [client, ranges.length, ...ranges.flat()]) enc.writeVarUint(e, n);
	}
	return enc.toUint8Array(e);
}

/** @param {Uint8Array} bytes */
const toHex = (bytes) => Buffer.from(bytes).toString('hex');

/**
 * Two editors, Y.UndoManager on the second with captureTimeout 0: delete a
 * nested array, undo the delete, then edit inside the restored array. Every
 * update either editor emits goes to `deliver` in emission order.
 * @param {(update: Uint8Array) => void} deliver
 * @returns {Y.Doc} the editor that holds every edit; the caller destroys it
 */
function undoRestoresNestedArray(deliver) {
	const e0 = new Y.Doc(); e0.clientID = 101;
	const e2 = new Y.Doc(); e2.clientID = 103;
	const um2 = new Y.UndoManager([e2.getText('text'), e2.getArray('arr'), e2.getMap('root')], { captureTimeout: 0 });
	/** @type {Uint8Array[]} */
	const queue = [];
	for (const d of [e0, e2]) d.on('update', (u) => queue.push(u));
	const flush = () => { for (const u of queue.splice(0)) deliver(u); };
	e2.getArray('arr').insert(0, [new Y.Array()]); flush();
	e2.getArray('arr').get(0).insert(0, [6]); flush();
	um2.undo(); flush();
	um2.redo(); flush();
	Y.applyUpdate(e0, Y.encodeStateAsUpdate(e2, Y.encodeStateVector(e0))); flush();
	e0.getArray('arr').get(0).insert(1, [7]); flush();
	Y.applyUpdate(e2, Y.encodeStateAsUpdate(e0, Y.encodeStateVector(e2))); flush();
	e2.getArray('arr').delete(0, 1); flush();
	um2.undo(); flush();
	Y.applyUpdate(e0, Y.encodeStateAsUpdate(e2, Y.encodeStateVector(e0))); flush();
	e0.getArray('arr').get(0).insert(0, ['after']); flush();
	um2.destroy();
	e2.destroy();
	return e0;
}

describe('CRDT authority items whose origin equals their rightOrigin', () => {
	it('admits Y.UndoManager restoring a deleted nested array and ends equal to the editors', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const sub = new Y.Doc();
		const codes = [];
		let shaped = 0;
		let editor = null;
		try {
			editor = undoRestoresNestedArray((u) => {
				if (sameAnchorItems(u).length > 0) shaped++;
				const res = auth.admitUpdate('t', u);
				codes.push(res.applied ? 'applied' : res.code);
				if (!res.applied) return;
				expect(sameAnchorItems(res.bytes)).toEqual([]);
				Y.applyUpdate(sub, res.bytes);
				const rebuilt = new Y.Doc();
				Y.applyUpdate(rebuilt, auth.diff('t'));
				expect(rawView(sub)).toBe(rawView(rebuilt));
				rebuilt.destroy();
			});
			expect(shaped).toBeGreaterThan(0);
			expect(codes.filter((c) => c !== 'applied' && c !== 'DUPLICATE')).toEqual([]);
			const authority = new Y.Doc();
			Y.applyUpdate(authority, auth.diff('t'));
			expect(authority.store.pendingStructs).toBeNull();
			expect(authority.getArray('arr').toJSON()).toEqual([['after', 6, 7]]);
			expect(authority.getArray('arr').toJSON()).toEqual(editor.getArray('arr').toJSON());
			authority.destroy();
		} finally {
			auth.destroy();
			sub.destroy();
			editor?.destroy();
		}
	});

	it('loads a stored snapshot that holds the shape with the content it showed', async () => {
		// A replica that applied these updates unchanged stores the shape.
		const stored = new Y.Doc();
		undoRestoresNestedArray((u) => Y.applyUpdate(stored, u)).destroy();
		const snapshot = Y.encodeStateAsUpdate(stored);
		stored.destroy();
		expect(sameAnchorItems(snapshot).length).toBeGreaterThan(0);

		const auth = createCrdtAuthority({ persist: { load: async () => snapshot } });
		try {
			await auth.acquire('t');
			const loaded = new Y.Doc();
			Y.applyUpdate(loaded, auth.diff('t'));
			expect(sameAnchorItems(auth.diff('t'))).toEqual([]);
			expect(loaded.getArray('arr').toJSON()).toEqual([['after', 6, 7]]);
			loaded.destroy();
		} finally {
			auth.destroy();
		}
	});

	it('keeps subscribers equal to diff() when the origin is the last unit of a two-unit item', async () => {
		// Accepted unchanged, frame 4 leaves a live subscriber at [78][hello][s2]
		// and a replica rebuilt from diff() at [78,s2][hello].
		const codes = await verifyEquivalenceSequence([
			'01019901000701036172720000',
			'01039801000001080103617272027d8e01770273320101036172720200',
			'01029901010001c79901019901010000',
			'01029901010a02c49801029801020568656c6c6f00'
		]);
		expect(codes).toEqual(['applied', 'applied', 'applied', 'applied']);
	});

	it('takes the right anchor of the item holding its left one, from the frame or the document', async () => {
		const A = 11; const B = 12; const C = 13; const D = 14;
		const f1 = anyFrame([[A, 0, [{ any: [1] }, { any: [3], o: [A, 0] }]]]);
		// B:0 sits between A:0 and A:1, and B:1 names B:0 as both anchors.
		const f2 = anyFrame([[B, 0, [{ any: [2], o: [A, 0], r: [A, 1] }, { any: [9], o: [B, 0], r: [B, 0] }]]]);
		// The holding item B:0 is integrated by now.
		const f3 = anyFrame([[C, 0, [{ any: [7], o: [B, 0], r: [B, 0] }]]]);
		// D:0 anchors inside the two-unit A:2-3 and D:1 holds D:0's unit, itself rewritten.
		const f4 = anyFrame([[A, 2, [{ any: [4, 5], o: [A, 1] }]]]);
		const f5 = anyFrame([[D, 0, [{ any: [8], o: [A, 2], r: [A, 2] }, { any: [0], o: [D, 0], r: [D, 0] }]]]);
		const codes = await verifyEquivalenceSequence([f1, f2, f3, f4, f5].map(toHex));
		expect(codes).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);

		const auth = createCrdtAuthority();
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', f1).applied).toBe(true);
			const r2 = auth.admitUpdate('t', f2);
			expect(anchorsOf(r2.bytes, B, 0)).toEqual({ origin: [A, 0], rightOrigin: [A, 1] });
			expect(anchorsOf(r2.bytes, B, 1)).toEqual({ origin: [B, 0], rightOrigin: [A, 1] });
			const r3 = auth.admitUpdate('t', f3);
			expect(anchorsOf(r3.bytes, C, 0)).toEqual({ origin: [B, 0], rightOrigin: [A, 1] });
			expect(auth.admitUpdate('t', f4).applied).toBe(true);
			const r5 = auth.admitUpdate('t', f5);
			expect(anchorsOf(r5.bytes, D, 0)).toEqual({ origin: [A, 2], rightOrigin: null });
			expect(anchorsOf(r5.bytes, D, 1)).toEqual({ origin: [D, 0], rightOrigin: null });
			// Sent again, the frame and what was made of it are both covered.
			expect(auth.admitUpdate('t', f5).code).toBe('DUPLICATE');
			expect(auth.admitUpdate('t', r5.bytes).code).toBe('DUPLICATE');
		} finally {
			auth.destroy();
		}
	});

	it('parks an item whose anchor unit is missing and places it once the unit arrives', async () => {
		const A = 11; const E = 15; const F = 16;
		const f1 = anyFrame([[A, 0, [{ any: [1] }]]]);
		const cases = {
			unknownClient: anyFrame([[E, 0, [{ any: [5], o: [99, 0], r: [99, 0] }]]]),
			pastTheClock: anyFrame([[E, 0, [{ any: ['E'], o: [A, 4], r: [A, 4] }]]]),
			skippedUnit: anyFrame([[A, 1, [{ skip: 2 }, { any: [5], o: [A, 2], r: [A, 2] }]]]),
			originCycle: anyFrame([
				[F, 0, [{ any: [6], o: [E, 0], r: [E, 0] }]],
				[E, 0, [{ any: [5], o: [F, 0], r: [F, 0] }]]
			])
		};
		const rest = anyFrame([[A, 1, [{ any: [2, 3, 4, 5], o: [A, 0] }]]]);
		for (const [name, frame] of Object.entries(cases)) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const sub = new Y.Doc();
			try {
				for (const update of [f1, frame, rest]) {
					const res = auth.admitUpdate('t', update);
					expect(res.applied, name).toBe(true);
					Y.applyUpdate(sub, res.bytes);
				}
				const replica = new Y.Doc();
				Y.applyUpdate(replica, auth.diff('t'));
				expect(rawView(sub)).toBe(rawView(replica));
				const values = replica.getArray('arr').toJSON();
				expect(values.slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
				if (name === 'pastTheClock') expect(values).toEqual([1, 2, 3, 4, 5, 'E']);
				replica.destroy();
			} finally {
				auth.destroy();
				sub.destroy();
			}
		}
	});
});

describe('CRDT authority structs the document holds already', () => {
	it('keeps what an editor types under ids another client parked something for, once the editor gets the changed bytes', async () => {
		const [E, X] = [500, 100];
		for (const [clock, anchors] of [[5, { o: [9, 9] }], [6, { o: [E, 4] }], [5, { o: [E, 4], r: [9, 9] }]]) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const editor = new Y.Doc();
			editor.clientID = E;
			const replica = new Y.Doc();
			editor.on('update', (update, origin) => {
				if (origin === 'remote') return;
				const { bytes } = auth.admitUpdate('t', update);
				if (bytes !== null && toHex(bytes) !== toHex(update)) Y.applyUpdate(editor, bytes, 'remote');
			});
			try {
				const text = editor.getText('x');
				text.insert(0, 'hello');
				expect(auth.admitUpdate('t', anyFrame([[E, clock, [{ str: 'taken'.repeat(20), ...anchors }]], [X, 0, [{ any: [0] }]]])).applied).toBe(true);
				for (const char of ' world') text.insert(text.length, char);
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.getText('x').toString()).toBe(text.toString());
				expect(text.toString().replaceAll('taken', '')).toBe('hello world');
			} finally {
				auth.destroy();
				editor.destroy();
				replica.destroy();
			}
		}
	});

	it.each([
		['with other text', { str: 'other', parent: 'x' }],
		['that waits', { str: 'other', o: [77, 0] }]
	])('does not pass on a second one %s, which a viewer that is behind would take', async (_name, second) => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const viewer = new Y.Doc();
		const replica = new Y.Doc();
		try {
			auth.admitUpdate('t', anyFrame([[50, 0, [{ str: 'hello', parent: 'x' }]]]));
			const res = auth.admitUpdate('t', anyFrame([[50, 0, [second]], [10, 0, [{ any: ['new'] }]]]));
			expect(res.applied).toBe(true);
			expect(Y.decodeUpdate(res.bytes).structs.map((s) => s.id.client)).toEqual([10]);
			// It missed the text and hears this before the answer to its sync.
			Y.applyUpdate(viewer, res.bytes);
			Y.applyUpdate(viewer, auth.diff('t'));
			expect(viewer.getText('x').toString()).toBe('hello');
			// What it uploads must not delete the text for everybody either.
			auth.admitUpdate('t', Y.encodeStateAsUpdate(viewer, auth.stateVector('t')));
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getText('x').toString()).toBe('hello');
			expect(replica.getArray('arr').toJSON()).toEqual(['new']);
		} finally {
			auth.destroy();
			viewer.destroy();
			replica.destroy();
		}
	});

	it.each(['client', 'cluster'])('takes the rest of a %s update when an item in it continues units the document has in another order', async (source) => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const viewer = new Y.Doc();
		const replica = new Y.Doc();
		try {
			const typed = anyFrame([[50, 0, [{ str: 'b', parent: 'x' }, { str: 'a', r: [50, 0] }]]]);
			Y.applyUpdate(viewer, auth.admitUpdate('t', typed).bytes);
			// To the right of the last unit the document holds is the first one of
			// the same item.
			const res = auth.admitUpdate('t', anyFrame([[50, 0, [{ str: 'bac', parent: 'x' }]], [10, 0, [{ str: 'hello', parent: 'y' }]]]), { source });
			expect(res).toMatchObject({ ok: true, applied: true });
			Y.applyUpdate(viewer, res.bytes);
			Y.applyUpdate(replica, auth.diff('t'));
			for (const doc of [viewer, replica]) {
				expect(doc.getText('x').toString()).toBe('acb');
				expect(doc.getText('y').toString()).toBe('hello');
			}
		} finally {
			auth.destroy();
			viewer.destroy();
			replica.destroy();
		}
	});

	it('passes on the new part of an update that starts with what the document holds', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const editor = new Y.Doc();
		const viewer = new Y.Doc();
		try {
			editor.getText('x').insert(0, 'hel');
			Y.applyUpdate(viewer, auth.admitUpdate('t', Y.encodeStateAsUpdate(editor)).bytes);
			editor.getText('x').insert(3, 'lo');
			const res = auth.admitUpdate('t', Y.encodeStateAsUpdate(editor));
			expect(Y.decodeUpdate(res.bytes).structs.map((s) => [s.id.clock, s.length])).toEqual([[3, 2]]);
			Y.applyUpdate(viewer, res.bytes);
			expect(viewer.getText('x').toString()).toBe('hello');
		} finally {
			auth.destroy();
			editor.destroy();
			viewer.destroy();
		}
	});
});

describe('CRDT authority covered structs that wait on a dependency', () => {
	it('leaves out a second struct under held clocks that waits, in an update of its own', async () => {
		// A:1-2 overlaps the integrated A:1 and names B:0, sent after it, as origin.
		const A = 12; const B = 11;
		const codes = await verifyEquivalenceSequence([
			anyFrame([[A, 0, [{ any: [1, 2] }]]]),
			anyFrame([[A, 1, [{ any: [2, 3], o: [B, 0] }]], [B, 0, [{ any: [9], o: [A, 0] }]]])
		].map(toHex));
		expect(codes).toEqual(['applied', 'applied']);
	});

	it('leaves the clocks that such a struct claims on top to the client whose they are', async () => {
		const [V, E] = [101, 202];
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const replica = new Y.Doc();
		try {
			auth.admitUpdate('t', anyFrame([[V, 0, [{ any: ['a', 'b'] }]]]));
			for (const second of [{ any: ['x', 'y'], o: [77, 0] }, { any: ['x', 'y'], parent: 'elsewhere' }]) {
				const E0 = Y.decodeStateVector(auth.stateVector('t')).get(E) ?? 0;
				const res = auth.admitUpdate('t', anyFrame([[E, E0, [{ any: ['mine'], parent: 'own' }]], [V, 1, [second]]]));
				expect(res.applied).toBe(true);
				expect(Y.decodeUpdate(res.bytes).structs.map((s) => s.id.client)).toEqual([E]);
			}
			expect(auth.admitUpdate('t', anyFrame([[V, 2, [{ any: ['c'], o: [V, 1] }]]])).applied).toBe(true);
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('arr').toJSON()).toEqual(['a', 'b', 'c']);
			expect(replica.getArray('own').toJSON()).toEqual(['mine', 'mine']);
		} finally {
			auth.destroy();
			replica.destroy();
		}
	});

	it('admits a GC struct over the start of a parked item and drops the rest of the item', async () => {
		for (const frames of [
			[
				[[10, 0, [{ any: ['kept'] }]]],
				[[2, 1, [{ any: ['parked', 'too'], o: [10, 0] }]]],
				[[10, 1, [{ any: ['typed'], o: [10, 0] }]], [2, 0, [{ gc: 2 }]]]
			],
			// The rest waits in the update as well.
			[
				[[2, 0, [{ any: ['parked', 'too'], o: [10, 0], r: [11, 0] }]]],
				[[2, 0, [{ gc: 1 }, { any: ['too'], o: [2, 0], r: [11, 0] }]]]
			]
		]) {
			const codes = await verifyEquivalenceSequence(frames.map((frame) => toHex(anyFrame(frame))));
			expect(codes).toEqual(frames.map(() => 'applied'));
		}
	});

	it('drops the new units of an item that lost its list while its first units kept theirs', async () => {
		const codes = await verifyEquivalenceSequence([
			'02020c01880b03037d007d017d02880b01027d007d01020a010001c80c030a00037d007d017d0200',
			'02020c0008010161017d00880c00027d007d01020a00880c01027d007d0108010161027d007d0100'
		]);
		expect(codes).toEqual(['applied', 'applied']);
	});

	it('sends a parked struct along that fits by now although Yjs would not try it again yet', async () => {
		// The GC struct fills what 12:0 waits for, but Yjs waits for client 12.
		const codes = await verifyEquivalenceSequence([
			'02010c00c10b020b0201010b0007000c000000',
			'01010b00000300',
			'01010d00040103617272017a00',
			'01010c00c70d000d000000'
		]);
		expect(codes).toEqual(['applied', 'applied', 'applied', 'DUPLICATE']);
	});

	it('drops one that was parked, so subscribers that joined meanwhile stay equal to diff()', async () => {
		// The last frame of each sequence lets a parked struct come back over
		// clocks that another struct with the same id has taken meanwhile.
		// The third frame of the first one contradicts a parked struct, which stays.
		for (const [frames, third] of [
			[[
				'02010d00840c0003797a61010b0024000d04016b017a00',
				'01010c00810b000100',
				'01020d02480d00037d8f0f7db71e7d9f2e080103617272037d900f7db81e7da02e00',
				'01020d000002840d00017500'
			], 'DUPLICATE'],
			[[
				'01010b00830d0101d400',
				'01030d00440b000177c30d000d0001d7c30d010d0101d800',
				'01020d00080103617272017d9f070701036172720000'
			], 'applied']
		]) {
			const codes = await verifyEquivalenceSequence(frames);
			expect(codes).toEqual(frames.map((_, i) => (i === 2 ? third : 'applied')));
		}
	});
});

describe('CRDT authority values under a map key', () => {
	it('keeps what an editor sets after it saw a multi-unit item there', async () => {
		const [W, E, Z] = [900, 100, 3];
		for (const item of [{ str: 'abc' }, { any: [1, 2, 3] }]) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const editor = new Y.Doc();
			const replica = new Y.Doc();
			const send = (update) => {
				const res = auth.admitUpdate('t', update);
				expect(res.applied).toBe(true);
				return res.bytes;
			};
			try {
				Y.applyUpdate(editor, send(anyFrame([[1, 0, [{ any: ['old'], parent: 'm', key: 'k' }]]])), 'remote');
				editor.clientID = E;
				editor.on('update', (update, origin) => { if (origin !== 'remote') send(update); });
				// Waits for the first unit of the editor, whose Yjs only tries it again with the next update it receives.
				Y.applyUpdate(editor, send(anyFrame([[W, 0, [{ any: [0], o: [E, 0] }, { ...item, o: [1, 0] }]]])), 'remote');
				editor.getArray('arr').insert(0, ['first']);
				Y.applyUpdate(editor, send(anyFrame([[Z, 0, [{ any: [0], parent: 'other' }]]])), 'remote');
				expect(editor.getMap('m').get('k')).toBe(item.str ? 'c' : 3);
				editor.getMap('m').set('k', 'mine');
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.getMap('m').toJSON()).toEqual({ k: 'mine' });
				expect(replica.getArray('arr').toJSON()).toEqual(editor.getArray('arr').toJSON());
			} finally {
				auth.destroy();
				editor.destroy();
				replica.destroy();
			}
		}
	});
});

describe('CRDT authority delete-only updates', () => {
	it('refuses the same malformed delete sets as any other update', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', anyFrame([[5, 0, [{ any: [1, 2, 3, 4, 5, 6] }]]])).applied).toBe(true);
			const before = auth.diff('t');
			const malformed = {
				trailingByte: '00010501000100',
				truncated: '0001050100',
				overlappingRanges: '0001050200030102',
				descendingRanges: '0001050203010001',
				repeatedClient: '00020501000105010201',
				zeroLength: '000105010000'
			};
			for (const [name, bytes] of Object.entries(malformed)) {
				expect([name, auth.admitUpdate('t', hex(bytes)).code]).toEqual([name, 'MALFORMED_UPDATE']);
				expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);
			}
			expect(auth.admitUpdate('t', hex('0001050200010202')).applied).toBe(true);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('arr').toJSON()).toEqual([2, 5, 6]);
			replica.destroy();
		} finally {
			auth.destroy();
		}
	});
});

describe('CRDT authority parked-struct resilience and map delete overtaking', () => {
	it('admits typing under a higher client id when another writer parked a struct under its next clock referencing a gap', async () => {
		for (const [V, W] of [[101, 900], [900, 101]]) {
			for (const refKind of ['o', 'r', 'parentId']) {
				for (const source of /** @type {const} */ (['client', 'cluster'])) {
					const auth = createCrdtAuthority();
					await auth.acquire('t');
					const typist = new Y.Doc();
					typist.clientID = V;
					const sub = new Y.Doc();
					const codes = [];
					const send = (frame, src) => {
						const res = auth.admitUpdate('t', frame, { source: src });
						if (res.applied) Y.applyUpdate(sub, res.bytes);
						return res.applied ? 'ok' : res.code;
					};
					try {
						typist.on('update', (u) => codes.push(send(u, source)));
						const text = typist.getText('x');
						text.insert(0, 'h');
						text.insert(1, 'e');
						const parked = anyFrame([
							[V, 2, [{ any: ['p'], [refKind]: [W, 1] }]],
							[W, 1, [{ any: ['w'] }]]
						].sort((x, y) => y[0] - x[0]));
						expect(send(parked, 'client')).toBe('ok');
						text.insert(2, 'l');
						text.insert(3, 'l');
						text.insert(4, 'o');
						expect(codes).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);

						const rebuilt = new Y.Doc();
						Y.applyUpdate(rebuilt, auth.diff('t'));
						expect(rebuilt.getText('x').toString()).toBe('hello');
						expect(sub.getText('x').toString()).toBe('hello');

						// Fill W's gap and verify live subscriber, diff(), and reloaded snapshot converge.
						expect(send(anyFrame([[W, 0, [{ any: ['w0'] }]]]), 'client')).toBe('ok');
						const finalDiff = auth.diff('t');
						const after = new Y.Doc();
						Y.applyUpdate(after, finalDiff);
						expect(after.getText('x').toString()).toBe('hello');
						expect(rawView(sub)).toBe(rawView(after));

						const reopened = createCrdtAuthority({ persist: { load: () => finalDiff } });
						const reloaded = new Y.Doc();
						try {
							await reopened.acquire('t');
							Y.applyUpdate(reloaded, reopened.diff('t'));
							expect(rawView(reloaded)).toBe(rawView(after));
						} finally {
							reopened.destroy();
							reloaded.destroy();
						}
						rebuilt.destroy();
						after.destroy();
					} finally {
						auth.destroy();
						typist.destroy();
						sub.destroy();
					}
				}
			}
		}
	});

	it('admits an offline editor upload carrying a parked struct that raced or contradicted another instance', async () => {
		const remote = {};
		for (const [V, E] of [[101, 202], [202, 101]]) {
			for (const kind of ['race', 'two instances']) {
				const a = createCrdtAuthority();
				const b = createCrdtAuthority();
				await a.acquire('t');
				await b.acquire('t');
				const v = new Y.Doc();
				v.clientID = V;
				const e = new Y.Doc();
				e.clientID = E;
				const sub = new Y.Doc();
				try {
					v.getText('x').insert(0, 'hello');
					const start = Y.encodeStateAsUpdate(v);
					for (const auth of [a, b]) auth.admitUpdate('t', start);
					Y.applyUpdate(e, start, remote);
					Y.applyUpdate(sub, start, remote);

					const p = a.admitUpdate('t', anyFrame([[V, 5, [{ any: ['x'], o: [9, 9] }]]]));
					expect(p.applied).toBe(true);
					Y.applyUpdate(e, p.bytes, remote);
					if (kind === 'race') {
						Y.applyUpdate(sub, p.bytes, remote);
					} else {
						const pb = b.admitUpdate('t', anyFrame([[V, 5, [{ any: ['x'], o: [8, 8] }]]]));
						expect(pb.applied).toBe(true);
						Y.applyUpdate(sub, pb.bytes, remote);
					}

					e.getText('x').insert(5, ' written offline');
					const target = kind === 'race' ? a : b;
					Y.applyUpdate(e, target.diff('t', Y.encodeStateVector(e)), remote);
					const upload = Y.encodeStateAsUpdate(e, target.stateVector('t'));
					if (kind === 'race') {
						const before = Y.encodeStateVector(v);
						v.getText('x').insert(0, '.');
						const vr = a.admitUpdate('t', Y.encodeStateAsUpdate(v, before));
						expect(vr.applied).toBe(true);
						Y.applyUpdate(sub, vr.bytes, remote);
					}

					const res = target.admitUpdate('t', upload);
					expect(res.ok).toBe(true);
					expect(res.applied).toBe(true);
					Y.applyUpdate(sub, res.bytes, remote);

					const rebuilt = new Y.Doc();
					Y.applyUpdate(rebuilt, target.diff('t'));
					expect(rebuilt.getText('x').toString()).toBe(kind === 'race' ? '.hello written offline' : 'hello written offline');
					expect(rawView(sub)).toBe(rawView(rebuilt));

					if (kind !== 'race') {
						Y.applyUpdate(e, target.diff('t', Y.encodeStateVector(e)), remote);
						const again = target.admitUpdate('t', Y.encodeStateAsUpdate(e, target.stateVector('t')));
						expect(again.ok).toBe(true);
						expect(again.applied).toBe(false);
						expect(again.code).toBe('DUPLICATE');
					}
					rebuilt.destroy();
				} finally {
					a.destroy();
					b.destroy();
					v.destroy();
					e.destroy();
					sub.destroy();
				}
			}
		}
	});

	it('admits an offline upload carrying a multi-unit parked struct without turning the other writer next clock into GC', async () => {
		const remote = {};
		const a = createCrdtAuthority();
		const b = createCrdtAuthority();
		await a.acquire('t');
		await b.acquire('t');
		const v = new Y.Doc();
		v.clientID = 101;
		const e = new Y.Doc();
		e.clientID = 202;
		try {
			v.getText('x').insert(0, 'hello');
			const start = Y.encodeStateAsUpdate(v);
			a.admitUpdate('t', start);
			b.admitUpdate('t', start);
			Y.applyUpdate(e, start, remote);

			// Instance A parks a 2-unit struct under V:5..6; instance B never sees it.
			const p = a.admitUpdate('t', anyFrame([[101, 5, [{ any: ['p', 'q'], o: [9, 9] }]]]));
			expect(p.applied).toBe(true);
			Y.applyUpdate(e, p.bytes, remote);

			// E edits offline and prepares its upload before V's edit reaches instance B (race).
			e.getText('x').insert(5, ' world');
			const upload = Y.encodeStateAsUpdate(e, b.stateVector('t'));

			// V types 1 char on instance B (clock 5), leaving clock 6 free.
			const svV = Y.encodeStateVector(v);
			v.getText('x').insert(5, '!');
			expect(b.admitUpdate('t', Y.encodeStateAsUpdate(v, svV)).applied).toBe(true);

			// E's upload arrives carrying V:5..6; cutting V:5..6 keeps clock 6 free for V.
			expect(b.admitUpdate('t', upload).applied).toBe(true);

			// V can still type at clock 6 on instance B.
			const svV2 = Y.encodeStateVector(v);
			v.getText('x').insert(6, '?');
			expect(b.admitUpdate('t', Y.encodeStateAsUpdate(v, svV2)).applied).toBe(true);

			const rebuilt = new Y.Doc();
			Y.applyUpdate(rebuilt, b.diff('t'));
			expect(rebuilt.getText('x').toString()).toContain('!');
			expect(rebuilt.getText('x').toString()).toContain('?');
			expect(rebuilt.getText('x').toString()).toContain('world');
			rebuilt.destroy();
		} finally {
			a.destroy();
			b.destroy();
			v.destroy();
			e.destroy();
		}
	});

	it('admits offline uploads carrying parked structs whose anchors became cross-list or non-container', async () => {
		const remote = {};
		for (const [V, E, W] of [[101, 202, 900], [202, 101, 50]]) {
			for (const kind of ['gap', 'lists', 'parent']) {
				const auth = createCrdtAuthority();
				await auth.acquire('t');
				const v = new Y.Doc();
				v.clientID = V;
				const e = new Y.Doc();
				e.clientID = E;
				const sub = new Y.Doc();
				const applyAll = (frame) => {
					const res = auth.admitUpdate('t', frame);
					expect(res.ok, `${V}/${E}/${W}/${kind}`).toBe(true);
					if (res.applied) {
						for (const d of [v, e, sub]) Y.applyUpdate(d, res.bytes, remote);
					}
					return res;
				};
				try {
					v.getText('x').insert(0, 'hello');
					v.getArray('l').insert(0, [1]);
					const start = Y.encodeStateAsUpdate(v);
					expect(auth.admitUpdate('t', start).applied).toBe(true);
					Y.applyUpdate(e, start, remote);
					Y.applyUpdate(sub, start, remote);

					if (kind === 'gap') {
						applyAll(anyFrame([[V, 7, [{ any: ['x'], o: [W, 0], r: [W, 1] }]]]));
						applyAll(anyFrame([[W, 0, [{ any: ['w'], parent: 'l' }, { any: ['w'], parent: 'other' }]]]));
					} else if (kind === 'lists') {
						applyAll(anyFrame([[W, 0, [{ any: ['w'], o: [E, 0], r: [V, 5] }]]]));
					} else {
						applyAll(anyFrame([[W, 0, [{ any: ['w'], parentId: [E, 0] }]]]));
					}

					e.getText('x').insert(5, ' offline');
					v.getText('x').insert(0, '.');
					expect(applyAll(Y.encodeStateAsUpdate(v, auth.stateVector('t'))).applied).toBe(true);

					const sync = () => {
						Y.applyUpdate(e, auth.diff('t', Y.encodeStateVector(e)), remote);
						const up = Y.encodeStateAsUpdate(e, auth.stateVector('t'));
						const res = auth.admitUpdate('t', up);
						expect(res.ok, `${V}/${E}/${W}/${kind}`).toBe(true);
						if (res.applied) Y.applyUpdate(sub, res.bytes, remote);
						return res;
					};
					expect(sync().applied).toBe(true);
					e.getText('x').insert(0, '2 ');
					expect(sync().applied).toBe(true);

					const rebuilt = new Y.Doc();
					Y.applyUpdate(rebuilt, auth.diff('t'));
					expect(rebuilt.getText('x').toString()).toBe('2 .hello offline');
					expect(e.getText('x').toString()).toBe('2 .hello offline');
					expect(rawView(sub)).toBe(rawView(rebuilt));

					const snap = auth.diff('t');
					const reopened = createCrdtAuthority({ persist: { load: () => snap } });
					const reloaded = new Y.Doc();
					try {
						await reopened.acquire('t');
						Y.applyUpdate(reloaded, reopened.diff('t'));
						expect(rawView(reloaded)).toBe(rawView(rebuilt));
					} finally {
						reopened.destroy();
						reloaded.destroy();
					}
					rebuilt.destroy();
				} finally {
					auth.destroy();
					v.destroy();
					e.destroy();
					sub.destroy();
				}
			}
		}
	});

	it('treats a fresh viewer re-uploading an ill-anchored parked struct as a duplicate rather than malformed', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const v = new Y.Doc();
		v.clientID = 101;
		try {
			v.getText('x').insert(0, 'hello');
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(v)).applied).toBe(true);
			expect(auth.admitUpdate('t', anyFrame([[101, 7, [{ any: ['x'], o: [900, 0], r: [900, 1] }]]])).applied).toBe(true);
			expect(auth.admitUpdate('t', anyFrame([[900, 0, [{ any: ['w'], parent: 'l' }, { any: ['w'], parent: 'other' }]]])).applied).toBe(true);

			const before = auth.diff('t');
			for (let i = 0; i < 4; i++) {
				const viewer = new Y.Doc();
				try {
					Y.applyUpdate(viewer, auth.diff('t'));
					const up = Y.encodeStateAsUpdate(viewer, auth.stateVector('t'));
					const res = auth.admitUpdate('t', up);
					expect(res).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
					expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);
				} finally {
					viewer.destroy();
				}
			}
		} finally {
			auth.destroy();
			v.destroy();
		}
	});

	it('changes nothing for a covered struct that waits, and drops a waiting item without a container once its gap closes', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const sub = new Y.Doc();
		const replica = new Y.Doc();
		try {
			expect(auth.admitUpdate('t', anyFrame([[10, 0, [{ str: 'abcd', parent: 'x' }]]])).applied).toBe(true);
			// Park an unrelated struct so doc.store.pendingStructs is non-null.
			expect(auth.admitUpdate('t', anyFrame([[99, 5, [{ any: ['p'] }]]])).applied).toBe(true);
			const before = auth.diff('t');

			const coveredMisfit = anyFrame([[10, 1, [{ any: ['x'], o: [77, 0] }]]]);
			expect(auth.admitUpdate('t', coveredMisfit)).toMatchObject({ ok: true, applied: false, bytes: null, code: 'DUPLICATE' });
			expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);

			Y.applyUpdate(sub, before);
			for (const frame of [
				anyFrame([[20, 0, [{ any: ['ok'] }]], [30, 1, [{ any: ['bad'], parentId: [10, 0] }]]]),
				anyFrame([[30, 0, [{ any: ['first'] }]]]),
				anyFrame([[30, 2, [{ any: ['next'], o: [30, 0] }]]])
			]) {
				const res = auth.admitUpdate('t', frame);
				expect(res).toMatchObject({ ok: true, applied: true });
				Y.applyUpdate(sub, res.bytes);
			}
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('arr').toJSON()).toEqual(['ok', 'first', 'next']);
			expect(rawView(sub)).toBe(rawView(replica));
		} finally {
			auth.destroy();
			sub.destroy();
			replica.destroy();
		}
	});

	it('keeps an editor whose undo restored two values of a map key working when a later overwrite waits behind a refused update', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const remote = {};
		const [A, B, C] = [1, 2, 3].map((id) => {
			const d = new Y.Doc();
			d.clientID = id;
			return d;
		});
		const sub = new Y.Doc();
		const editors = [A, B, C];
		const codes = [];
		let sentByA = 0;
		try {
			for (const d of editors) {
				d.on('update', (u, origin) => {
					if (origin === remote) return;
					if (d === A) sentByA++;
					const res = auth.admitUpdate('t', u);
					codes.push(res.applied ? 'ok' : res.code);
					if (res.applied) {
						expect(() => Y.applyUpdate(sub, res.bytes, remote)).not.toThrow();
						for (const peer of editors) {
							if (peer !== d) expect(() => Y.applyUpdate(peer, res.bytes, remote)).not.toThrow();
						}
					}
				});
			}

			B.getMap('cards').set('one', new Y.Map());
			const card = (d) => d.getMap('cards').get('one');
			const undo = new Y.UndoManager(A.getMap('cards'), { captureTimeout: 1e9 });
			card(B).set('title', 'first');
			card(A).delete('title');
			card(B).set('title', 'second');
			card(A).set('title', 'mine');
			undo.undo();
			A.getMap('cards').set('two', 1);

			// Oversized insert is refused, leaving B's next key write parked while its delete overtakes it.
			B.getText('notes').insert(0, 'x'.repeat(300000));
			expect(codes).toContain('UPDATE_TOO_LARGE');
			card(B).set('title', 'third');

			// Deleting the map must not throw on A, and A must keep emitting updates.
			C.getMap('cards').delete('one');
			const before = sentByA;
			A.getText('log').insert(0, 'typed later');
			expect(sentByA - before).toBe(1);

			const rebuilt = new Y.Doc();
			Y.applyUpdate(rebuilt, auth.diff('t'));
			expect(rebuilt.getText('log').toString()).toBe('typed later');
			expect(sub.getText('log').toString()).toBe('typed later');
			expect(rawView(sub)).toBe(rawView(rebuilt));

			const snap = auth.diff('t');
			const reopened = createCrdtAuthority({ persist: { load: () => snap } });
			const reloaded = new Y.Doc();
			try {
				await reopened.acquire('t');
				Y.applyUpdate(reloaded, reopened.diff('t'));
				expect(rawView(reloaded)).toBe(rawView(rebuilt));
			} finally {
				reopened.destroy();
				reloaded.destroy();
			}
			rebuilt.destroy();
		} finally {
			auth.destroy();
			sub.destroy();
			for (const d of editors) d.destroy();
		}
	});

	it('widens a delete range that deletes a restored map value and reaches past the known clock', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const remote = {};
		const [A, B, C] = [1, 2, 3].map((id) => {
			const d = new Y.Doc();
			d.clientID = id;
			return d;
		});
		const editors = [A, B, C];
		try {
			for (const d of editors) {
				d.on('update', (u, origin) => {
					if (origin === remote) return;
					const res = auth.admitUpdate('t', u);
					if (res.applied) {
						for (const peer of editors) {
							if (peer !== d) expect(() => Y.applyUpdate(peer, res.bytes, remote)).not.toThrow();
						}
					}
				});
			}

			B.getMap('cards').set('one', new Y.Map());
			const card = (d) => d.getMap('cards').get('one');
			const undo = new Y.UndoManager(A.getMap('cards'), { captureTimeout: 1e9 });
			card(B).set('title', 'first');
			card(A).delete('title');
			card(B).set('title', 'second');
			card(A).set('title', 'mine');
			undo.undo();
			A.getMap('cards').set('two', 1);

			const head = card(A)._map.get('title');
			const liveClock = head.id.clock + head.length - 1;
			// Delete the live unit plus clocks past A's current clock (end > afterClock).
			const wideDel = anyFrame([], [[A.clientID, [[liveClock, 5]]]]);
			const res = auth.admitUpdate('t', wideDel);
			expect(res.applied).toBe(true);
			for (const peer of editors) expect(() => Y.applyUpdate(peer, res.bytes, remote)).not.toThrow();
			for (let n = card(A)._map.get('title'); n !== null; n = n.left) {
				expect(n.deleted).toBe(true);
			}

			C.getMap('cards').delete('one');
			A.getText('log').insert(0, 'xxxstill alive');
			const rebuilt = new Y.Doc();
			Y.applyUpdate(rebuilt, auth.diff('t'));
			expect(rebuilt.getText('log').toString()).toBe('still alive');
			expect(B.getText('log').toString()).toBe('still alive');
			rebuilt.destroy();
		} finally {
			auth.destroy();
			for (const d of editors) d.destroy();
		}
	});

	it('keeps a parked struct when others with its anchors but another content are sent', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const sub = new Y.Doc();
		const V = 101;
		const E = 202;
		const W = 900;
		const W2 = 902;
		try {
			const v = new Y.Doc();
			v.clientID = V;
			v.getText('x').insert(0, 'h');
			v.getArray('l').insert(0, [1]);
			const start = Y.encodeStateAsUpdate(v);
			v.destroy();
			expect(auth.admitUpdate('t', start).applied).toBe(true);
			Y.applyUpdate(sub, start);

			// Park W:1 (behind gap W:0) with ContentAny(['s','a','f','e']) cross-list once E:0 exists.
			const p1 = auth.admitUpdate('t', anyFrame([[W, 1, [{ any: ['s', 'a', 'f', 'e'], o: [E, 0], r: [V, 1] }]]]));
			expect(p1.applied).toBe(true);
			Y.applyUpdate(sub, p1.bytes);

			// Also park two contiguous mergeable structs under W2:1..2 behind gap W2:0.
			const p2 = auth.admitUpdate('t', anyFrame([[W2, 1, [
				{ any: ['ok1'], o: [E, 0], r: [V, 1] },
				{ any: ['ok2'], o: [W2, 1], r: [V, 1] }
			]]]));
			expect(p2.applied).toBe(true);
			Y.applyUpdate(sub, p2.bytes);

			// Integrate E:0 so W:1 and W2:1..2 are now cross-list while still waiting behind clock 0.
			const e0 = auth.admitUpdate('t', anyFrame([[E, 0, [{ str: 'e', parent: 'x' }]]]));
			expect(e0.applied).toBe(true);
			Y.applyUpdate(sub, e0.bytes);

			const before = auth.diff('t');
			for (const [client, item] of [
				[W, { str: 'EVIL' }], // another content type
				[W, { any: ['E', 'V', 'I', 'L'] }], // other values
				[W2, { any: ['ok1', 'EVIL'] }], // other values in what the two parked ones merge to
				[W, { any: ['s', 'a', 'f', 'e'] }],
				[W2, { any: ['ok1', 'ok2'] }]
			]) {
				const again = anyFrame([[client, 1, [{ ...item, o: [E, 0], r: [V, 1] }]]]);
				expect(auth.admitUpdate('t', again), JSON.stringify(item)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
				expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);
			}

			for (const client of [W, W2]) {
				const res = auth.admitUpdate('t', anyFrame([[client, 0, [{ any: ['gap'], parent: 'l' }]]]));
				expect(res.applied).toBe(true);
				Y.applyUpdate(sub, res.bytes);
			}
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getArray('x').toJSON().join('')).toBe('hesafeok1ok2');
			expect(rawView(sub)).toBe(rawView(replica));
			replica.destroy();
		} finally {
			auth.destroy();
			sub.destroy();
		}
	});

	it('does not poison the duplicate cache when a contradicted parked upload strips to a no-op', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const V = 101;
		const W = 202;
		try {
			// Counterexample A1: multi-unit struct suffix [V:5..6] stripped by parked V:5 must
			// still apply V:6 once V:4..5 arrive (not stay suppressed by rememberDuplicate).
			const seed = anyFrame([[V, 0, [{ any: [0, 1, 2, 3], parent: 'arr' }]]]); // V:0..3
			expect(auth.admitUpdate('t', seed).applied).toBe(true);
			expect(auth.admitUpdate('t', anyFrame([[V, 5, [{ any: ['p'], o: [8, 8] }]]])).applied).toBe(true);
			const before = auth.diff('t');

			const multiUnit = anyFrame([[V, 5, [{ any: ['a', 'b'], parent: 'arr' }]]]); // V:5..6
			expect(auth.admitUpdate('t', multiUnit)).toMatchObject({ ok: true, applied: false, bytes: null, code: 'DUPLICATE' });
			expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);

			// Advance V through 4 and 5 so parked V:5 is dropped and V:6 becomes newly integrable.
			expect(auth.admitUpdate('t', anyFrame([[V, 4, [{ any: ['four', 'five'], parent: 'arr' }]]])).applied).toBe(true);
			expect(auth.admitUpdate('t', multiUnit)).toMatchObject({ ok: true, applied: true, code: null });
			const checkA1 = new Y.Doc();
			Y.applyUpdate(checkA1, auth.diff('t'));
			expect(checkA1.getArray('arr').toJSON()).toContain('b');
			checkA1.destroy();

			// Counterexample A2: valid prefix W:5 before contradicted W:6 must still apply once W:4 arrives.
			expect(auth.admitUpdate('t', anyFrame([[W, 0, [{ any: [0, 1, 2, 3], parent: 'arr2' }]]])).applied).toBe(true);
			expect(auth.admitUpdate('t', anyFrame([[W, 6, [{ any: ['p6'], o: [8, 8] }]]])).applied).toBe(true);
			const prefixAndContra = anyFrame([[W, 5, [
				{ any: ['LEGIT_5'], parent: 'arr2' },
				{ any: ['v6'], parent: 'arr2' }
			]]]);
			expect(auth.admitUpdate('t', prefixAndContra)).toMatchObject({ ok: true, applied: false, bytes: null, code: 'DUPLICATE' });
			expect(auth.admitUpdate('t', anyFrame([[W, 4, [{ any: ['w4'], parent: 'arr2' }]]])).applied).toBe(true);
			expect(auth.admitUpdate('t', prefixAndContra)).toMatchObject({ ok: true, applied: true, code: null });
			const checkA2 = new Y.Doc();
			Y.applyUpdate(checkA2, auth.diff('t'));
			expect(checkA2.getArray('arr2').toJSON()).toContain('LEGIT_5');
			checkA2.destroy();
		} finally {
			auth.destroy();
		}
	});
});
