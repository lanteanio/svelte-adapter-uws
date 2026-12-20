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
 * 2. The subscriber's raw document matches a fresh replica loaded from `diff()`.
 * 3. Any refused frame leaves the authority snapshot byte-identical.
 * @param {string[]} hexFrames
 */
async function verifyEquivalenceSequence(hexFrames) {
	const auth = createCrdtAuthority({ maxUpdateBytes: 1 << 20, maxDocumentBytes: 1 << 22 });
	await auth.acquire('t');
	const sub = new Y.Doc();
	const codes = [];
	try {
		let lastDiff = auth.diff('t');
		for (const frameHex of hexFrames) {
			const res = auth.admitUpdate('t', hex(frameHex));
			codes.push(res.applied ? 'applied' : res.code);
			if (!res.applied) {
				expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(lastDiff))).toBe(0);
				continue;
			}
			expect(() => Y.applyUpdate(sub, res.bytes)).not.toThrow();
			const rebuilt = new Y.Doc();
			try {
				Y.applyUpdate(rebuilt, auth.diff('t'));
				expect(rawView(sub)).toBe(rawView(rebuilt));
			} finally {
				rebuilt.destroy();
			}
			lastDiff = auth.diff('t');
		}
		return codes;
	} finally {
		auth.destroy();
		sub.destroy();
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
		expect(codes.some((c) => c === 'MALFORMED_UPDATE')).toBe(true);
	});

	it('refuses all six cross-parent and non-container frames both direct and parked while admitting valid frames', async () => {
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

		const invalidCases = [
			{ left: [1], right: [2] }, // anchors in two roots
			{ left: [1], right: [8] }, // anchors in root and nested map
			{ left: [4], right: [5] }, // anchors under two keys of one map
			{ left: [8], right: [9] }, // anchors in two nested maps, same key
			{ parent: 4, sub: 'z' },   // parent is a map value, not a container
			{ parent: 0, sub: 'z' }    // parent is a text character
		];
		const validCases = [
			{ parent: 6, sub: 'z' },
			{ root: 'm', sub: 'z' },
			{ left: [0], right: [1] }
		];

		for (const clock of [0, 1]) {
			for (const c of invalidCases) {
				const auth = createCrdtAuthority({ persist: { load: () => state } });
				await auth.acquire('t');
				try {
					expect(auth.admitUpdate('t', buildFrame(clock, c))).toMatchObject({ ok: false, applied: false, code: 'MALFORMED_UPDATE' });
					expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(state))).toBe(0);
				} finally {
					auth.destroy();
				}
			}
			for (const c of validCases) {
				const auth = createCrdtAuthority({ persist: { load: () => state } });
				await auth.acquire('t');
				try {
					expect(auth.admitUpdate('t', buildFrame(clock, c))).toMatchObject({ ok: true, applied: true });
				} finally {
					auth.destroy();
				}
			}
		}
	});

	it('rejects crafted anchored text inserts with inverted or skipping YATA anchors on the fast path', async () => {
		const seed = new Y.Doc();
		seed.clientID = 1;
		seed.getText('text').insert(0, 'a');
		seed.getText('text').insert(1, 'b'); // 1:1 has origin 1:0
		const state = Y.encodeStateAsUpdate(seed);
		seed.destroy();

		// Single-item ContentString from client 2 with origin=null, rightOrigin=1:1 (skips 1:0)
		const skipping = enc.createEncoder();
		enc.writeVarUint(skipping, 1); enc.writeVarUint(skipping, 1);
		enc.writeVarUint(skipping, 2); enc.writeVarUint(skipping, 0);
		enc.writeUint8(skipping, 4 | 64); // ContentString + rightOrigin only
		enc.writeVarUint(skipping, 1); enc.writeVarUint(skipping, 1);
		enc.writeVarString(skipping, 'x');
		enc.writeVarUint(skipping, 0);

		// Single-item ContentString from client 2 with inverted origin=1:1, rightOrigin=1:0
		const inverted = enc.createEncoder();
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 1);
		enc.writeVarUint(inverted, 2); enc.writeVarUint(inverted, 0);
		enc.writeUint8(inverted, 4 | 128 | 64);
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 1);
		enc.writeVarUint(inverted, 1); enc.writeVarUint(inverted, 0);
		enc.writeVarString(inverted, 'y');
		enc.writeVarUint(inverted, 0);

		const auth = createCrdtAuthority({ persist: { load: () => state } });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', enc.toUint8Array(skipping))).toMatchObject({ ok: false, code: 'MALFORMED_UPDATE' });
			expect(auth.admitUpdate('t', enc.toUint8Array(inverted))).toMatchObject({ ok: false, code: 'MALFORMED_UPDATE' });
		} finally {
			auth.destroy();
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
			let refused = 0;
			for (let it = 0; it < 300; it++) {
				const cand = genUpdate(subscriber);
				const res = auth.admitUpdate('t', cand);
				if (!res.applied) { refused++; continue; }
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
			expect(applied).toBeGreaterThan(10);
			expect(refused).toBeGreaterThan(10);
		} finally {
			auth.destroy();
			subscriber.destroy();
			seedDoc.destroy();
		}
	});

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

	it('rejects crafted mid-item leftClock skipping rItem.origin inside the same merged item', async () => {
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
			const res = auth.admitUpdate('t', crafted);
			expect(res).toMatchObject({ ok: false, applied: false, code: 'MALFORMED_UPDATE' });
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

	it('drops the mark in front of bold text that another editor deleted, as every viewer does', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const editors = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		const viewer = new Y.Doc();
		const text = (doc) => doc.getMap('m').get('text');
		editors[0].getMap('m').set('text', new Y.Text('some bold words'));
		const start = Y.encodeStateAsUpdate(editors[0]);
		Y.applyUpdate(editors[1], start);
		Y.applyUpdate(viewer, auth.admitUpdate('t', start).bytes);
		for (const editor of editors) {
			const before = Y.encodeStateVector(editor);
			if (editor === editors[0]) text(editor).format(5, 4, { bold: true });
			else text(editor).delete(5, 4);
			Y.applyUpdate(viewer, auth.admitUpdate('t', Y.encodeStateAsUpdate(editor, before)).bytes);
		}
		const stored = new Y.Doc();
		Y.applyUpdate(stored, auth.diff('t'));
		for (const doc of [viewer, stored]) expect(rawType(text(doc)).list.filter((c) => c.fmt)).toEqual([{ fmt: ['bold', null] }]);
		for (const doc of [...editors, viewer, stored]) doc.destroy();
		auth.destroy();
	});
});

/** @param {Uint8Array} update */
function sameAnchorItems(update) {
	return Y.decodeUpdate(update).structs.filter((s) =>
		s instanceof Y.Item && s.origin !== null && s.rightOrigin !== null &&
		s.origin.client === s.rightOrigin.client && s.origin.clock === s.rightOrigin.clock);
}

/**
 * Encode client sections of ContentAny items as one Yjs v1 update. Each entry
 * of `items` is `{ any, o?, r?, parent? }` with `o` / `r` as `[client, clock]`,
 * `{ gc: length }` or `{ skip: length }`.
 * @param {Array<[number, number, any[]]>} sections
 */
function anyFrame(sections) {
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
			enc.writeUint8(e, 8 | (it.o ? 128 : 0) | (it.r ? 64 : 0));
			if (it.o) { enc.writeVarUint(e, it.o[0]); enc.writeVarUint(e, it.o[1]); }
			if (it.r) { enc.writeVarUint(e, it.r[0]); enc.writeVarUint(e, it.r[1]); }
			if (!it.o && !it.r) { enc.writeVarUint(e, 1); enc.writeVarString(e, it.parent ?? 'arr'); }
			enc.writeVarUint(e, it.any.length);
			for (const v of it.any) enc.writeAny(e, v);
		}
	}
	enc.writeVarUint(e, 0);
	return enc.toUint8Array(e);
}

/** @param {Uint8Array} bytes */
const toHex = (bytes) => Buffer.from(bytes).toString('hex');

/** @param {Uint8Array} update @param {number} client @param {number} clock */
function rightOriginOf(update, client, clock) {
	const st = Y.decodeUpdate(update).structs.find((s) => s.id.client === client && s.id.clock === clock);
	return st.rightOrigin === null ? null : [st.rightOrigin.client, st.rightOrigin.clock];
}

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

	it('loads a stored snapshot that holds the shape and places the item after its origin', async () => {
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

	it('takes the rightOrigin of the holding item from the frame or the document', async () => {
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
			expect(rightOriginOf(r2.bytes, B, 1)).toEqual([A, 1]);
			expect(rightOriginOf(r2.bytes, B, 0)).toEqual([A, 1]);
			const r3 = auth.admitUpdate('t', f3);
			expect(rightOriginOf(r3.bytes, C, 0)).toEqual([A, 1]);
			expect(auth.admitUpdate('t', f4).applied).toBe(true);
			const r5 = auth.admitUpdate('t', f5);
			expect(rightOriginOf(r5.bytes, D, 0)).toBe(null);
			expect(rightOriginOf(r5.bytes, D, 1)).toBe(null);
			// The rewritten frame is what the duplicate check remembers and matches.
			expect(auth.admitUpdate('t', f5).code).toBe('DUPLICATE');
			expect(auth.admitUpdate('t', r5.bytes).code).toBe('DUPLICATE');
		} finally {
			auth.destroy();
		}
	});

	it('refuses a same-anchor item whose origin unit is in neither the frame nor the document', async () => {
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
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', f1).applied).toBe(true);
			const before = auth.diff('t');
			for (const frame of Object.values(cases)) {
				expect(auth.admitUpdate('t', frame).code).toBe('MALFORMED_UPDATE');
				expect(Buffer.compare(Buffer.from(auth.diff('t')), Buffer.from(before))).toBe(0);
			}
			// Nothing was parked, so the holder's own frame integrates and the
			// refused frame is admitted, rewritten, once it is sent again.
			expect(auth.admitUpdate('t', anyFrame([[A, 1, [{ any: [2, 3, 4, 5], o: [A, 0] }]]])).applied).toBe(true);
			const resent = auth.admitUpdate('t', cases.pastTheClock);
			expect(resent.applied).toBe(true);
			expect(rightOriginOf(resent.bytes, E, 0)).toBe(null);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.store.pendingStructs).toBeNull();
			expect(replica.getArray('arr').toJSON()).toEqual([1, 2, 3, 4, 5, 'E']);
			replica.destroy();
		} finally {
			auth.destroy();
		}
	});
});

describe('CRDT authority covered structs that wait on a dependency', () => {
	it('admits one whose dependency comes later in the same frame and stays equal to diff()', async () => {
		// Yjs takes the higher client first: A:1-2 overlaps the integrated A:1
		// and names B:0, sent after it, as origin. Yjs integrates B:0, then
		// skips A:1 and appends A:2 after it, exactly as the dry run does.
		const A = 12; const B = 11;
		const frames = [
			anyFrame([[A, 0, [{ any: [1, 2] }]]]),
			anyFrame([[A, 1, [{ any: [2, 3], o: [B, 0] }]], [B, 0, [{ any: [9], o: [A, 0] }]]])
		];
		expect(await verifyEquivalenceSequence(frames.map(toHex))).toEqual(['applied', 'applied']);
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		try {
			for (const f of frames) expect(auth.admitUpdate('t', f).applied).toBe(true);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.store.pendingStructs).toBeNull();
			expect(replica.getArray('arr').toJSON()).toEqual([1, 9, 2, 3]);
			replica.destroy();
		} finally {
			auth.destroy();
		}
	});
});
