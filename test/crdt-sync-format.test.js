// The update format of a sync answer: Yjs v2 for a client that reads it, v1
// for every other one, with the same document either way.

import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { connectionAcceptsCrdtV2, createCrdtWireCodec, CRDT_TOPIC_PREFIX } from '../src/plugins/crdt/server.js';
import { applySyncAnswer } from '../src/plugins/crdt/sync.js';

/** What Yjs compares while this is counting: it puts every item it passes into two sets. */
const add = Set.prototype.add;
const itemsOf = [Y.Item];
let compared = 0;
function count(on) {
	Set.prototype.add = on ? function (value) { if (itemsOf.some((Item) => value instanceof Item)) compared++; return add.call(this, value); } : add;
}

/** A replica of `bytes`, with the waiting structs and deletes of its store. */
function read(bytes, apply, start = undefined) {
	const doc = new Y.Doc();
	if (start) Y.applyUpdate(doc, start);
	apply(doc, bytes);
	return Buffer.from(Y.encodeStateAsUpdate(doc));
}

/** The answer to a first load is what `diff` gives. */
function expectV1(authority) {
	const { format, diff } = authority.answerSync('doc', [0], true);
	expect(format).toBe(1);
	expect(Buffer.from(diff).equals(authority.diff('doc', [0]))).toBe(true);
}

/**
 * A guestbook: 3,000 visitors, each with an entry in front of the first one it
 * sees, and four in ten do not see the last one or two. As one update Yjs
 * compares more than a million items for it.
 */
function guestbook() {
	const book = new Y.Doc({ gc: false });
	let seed = 4242;
	const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
	const heads = [null];
	book.transact(() => {
		for (let visitor = 0; visitor < 3000; visitor++) {
			const head = heads[Math.max(0, heads.length - 1 - (rnd(100) < 43 ? 1 + rnd(2) : 0))];
			const out = [];
			const v = (n) => { for (; n > 127; n = Math.floor(n / 128)) out.push(128 | n % 128); out.push(n); };
			[1, 1, 1000 + visitor * 7919 % 100003, 0].forEach(v);
			if (head === null) out.push(8, 1, 1, 97);
			else { out.push(8 | 64); v(head.client); v(head.clock); }
			out.push(1, 125, 7, 0);
			Y.applyUpdate(book, Uint8Array.from(out));
			heads.push(book.getArray('a')._start.id);
		}
	});
	return book;
}

async function authorityWith(bytes, options) {
	const authority = createCrdtAuthority({ ...options, persist: { load: () => bytes } });
	await authority.acquire('doc');
	return authority;
}

it.each(serverSurfaces)('answers each client in a format it reads on %s', async (_surface, boot) => {
	const server = await boot({ subscribe() {} });
	const { platform } = server;
	const book = new Y.Doc();
	book.getMap('root').set('price', 5);
	book.getText('text').insert(0, 'grey \u{1f600} straße');
	book.getText('text').format(0, 4, { bold: true });
	for (let i = 0; i < 50; i++) book.getMap('root').set('n', i);
	const authority = await authorityWith(Y.encodeStateAsUpdate(book));
	const topic = CRDT_TOPIC_PREFIX + 'doc', codec = createCrdtWireCodec();
	let connection, channel, old, write = true;
	try {
		vi.resetModules();
		const client = await import('../src/client.js');
		const { createCrdtChannel } = await import('../src/plugins/crdt/channel.js');
		connection = client.connect({ url: server.wsUrl });
		client.on('rpc').subscribe(() => {});
		let socket;
		await vi.waitFor(() => { platform.forEachSubscriber('rpc', ws => { socket = ws; }); expect(socket).toBeDefined(); }, 4000);
		const formats = [], replies = new Map();
		client.on('answer').subscribe(event => { if (event) replies.get(event.data.id)?.(event.data.reply); });
		let id = 0;
		const answer = (ws, sv) => {
			const { format, diff } = authority.answerSync('doc', sv, connectionAcceptsCrdtV2(ws));
			return { topic: 'doc', access: { read: true, write }, format, diff: [...diff], sv: [...authority.stateVector('doc')] };
		};
		channel = createCrdtChannel({ reconcileIntervalMs: 0, transport: {
			sendUpdate: bytes => authority.applyUpdate('doc', bytes),
			async sync(sv) {
				const reply = Promise.withResolvers(), n = ++id;
				// Stands for the request: it follows the hello on the same socket.
				client.on('request-' + n).subscribe(() => {});
				await vi.waitFor(() => expect(platform.subscribers('request-' + n)).toBe(1), 4000);
				await platform.subscribe(socket, topic);
				replies.set(n, reply.resolve);
				platform.send(socket, 'answer', 'reply', { id: n, reply: answer(socket, sv) });
				formats.push((await reply.promise).format);
				return reply.promise;
			}
		} });
		const root = channel.map('root'), text = channel.text('text');
		await vi.waitFor(() => expect(channel.synced).toBe(true), 4000);
		expect(root.get('price')).toBe(5);
		expect(text.toString()).toBe('grey \u{1f600} straße');

		// Live edits stay v1, and the client uploads v1.
		const edit = Promise.withResolvers();
		book.once('update', edit.resolve);
		book.getMap('root').set('price', 6);
		platform.publishWire(topic, 'crdt', { op: 'update', bytes: [...authority.applyUpdate('doc', await edit.promise)] }, codec, { seq: false });
		await vi.waitFor(() => expect(root.get('price')).toBe(6), 4000);
		root.set('mine', 1);
		await vi.waitFor(() => expect(read(authority.diff('doc'), Y.applyUpdate).includes('mine')).toBe(true), 4000);

		// A rejected edit is taken back with a complete v2 answer.
		write = false;
		root.set('rejected', 1);
		channel.resync();
		await vi.waitFor(() => { expect(channel.readOnly && channel.synced).toBe(true); expect(root.get('price')).toBe(6); expect(root.get('mine')).toBe(1); }, 4000);
		// First load, exchange with an open document, complete answer.
		expect(formats).toEqual([2, 1, 2]);

		old = await connectRealClient(server.wsUrl);
		old.send({ type: 'hello', caps: ['crdt.protocol:1'] });
		old.send({ type: 'subscribe', topic: 'old', ref: 1 });
		expect(await old.waitFor(frame => frame?.type === 'subscribed' && frame.ref === 1, 4000)).not.toBeNull();
		platform.forEachSubscriber('old', ws => { platform.send(ws, 'answer', 'reply', answer(ws, [0])); });
		const { parsed } = await old.waitFor(frame => frame?.topic === 'answer', 4000);
		expect(parsed.data.format).toBe(1);
		expect(read(Uint8Array.from(parsed.data.diff), Y.applyUpdate)).toEqual(Buffer.from(authority.diff('doc')));
	} finally {
		channel?.destroy();
		connection?.close();
		old?.close();
		authority.destroy();
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 20_000);

/** A document of `steps` random edits by several clients. */
function randomDocument(seed, steps) {
	let state = seed;
	const random = (n) => { state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return ((state ^ (state >>> 13)) >>> 0) % n; };
	const doc = new Y.Doc(), text = doc.getText('text'), map = doc.getMap('map'), list = doc.getArray('list'), page = doc.getXmlFragment('page');
	const values = [1, -0, 1.5, 'a\u{1f600}ü', true, null, { a: [1, { b: 2 }] }, new Uint8Array([1, 2])];
	const vectors = [];
	for (let i = 0; i < steps; i++) {
		doc.clientID = 1 + random(4) * 1_000_000_007;
		const at = random(text.length + 1), span = Math.min(1 + random(4), text.length - at);
		switch (random(11)) {
			case 0: case 1: case 2: text.insert(at, ['x', 'word ', '\u{1f600}', 'ß'][random(4)]); break;
			case 3: if (span > 0) text.delete(at, span); break;
			case 4: if (span > 0) text.format(at, span, { [['b', 'i'][random(2)]]: [true, null, { c: 1 }][random(3)] }); break;
			case 5: text.insertEmbed(at, { src: 'a', n: [1.5, null, -7, 2 ** 40] }); break;
			case 6: map.set('k' + random(5), values[random(values.length)]); break;
			case 7: map.set('k' + random(5), random(2) ? new Y.Map([['n', 1]]) : new Y.Doc({ guid: 'sub' + i, meta: { i } })); break;
			case 8: list.insert(random(list.length + 1), [values[random(values.length)], random(9)]); break;
			case 9: if (list.length) list.delete(random(list.length), 1); break;
			default: { const node = new Y.XmlElement('p'); node.setAttribute('id', 'n' + i); node.insert(0, [new Y.XmlText('text')]); page.insert(random(page.length + 1), [node]); }
		}
		if (random(4) === 0) vectors.push(Y.encodeStateVector(doc));
	}
	return { bytes: Y.encodeStateAsUpdate(doc), vectors };
}

it('holds the same document in both formats, for any state vector', async () => {
	let shorter = 0;
	for (let seed = 1; seed <= 150; seed++) {
		const { bytes, vectors } = randomDocument(seed, 60);
		const authority = await authorityWith(bytes);
		for (const vector of [[0], Uint8Array.of(0), null, undefined, [255], [], ...vectors.slice(-4)]) {
			const v1 = authority.diff('doc', vector);
			const { format, diff } = authority.answerSync('doc', vector, true);
			if (format === 1) expect(Buffer.from(diff).equals(v1)).toBe(true);
			else {
				expect([...vector]).toEqual([0]);
				expect(diff.length).toBeLessThan(v1.length);
				expect(read(diff, Y.applyUpdateV2).equals(read(v1, Y.applyUpdate)), 'seed ' + seed).toBe(true);
				shorter++;
			}
		}
		authority.destroy();
	}
	expect(shorter).toBeGreaterThan(200);
});

const proto = JSON.parse('{"__proto__":{"href":"x"},"a":1}');
const half = 'Kevin \u{1f600}'.slice(0, 7);
it.each([
	['a __proto__ key in an embed', (text) => text.insertEmbed(0, { list: [proto] })],
	['a __proto__ key in a format', (text) => text.format(0, 2, { link: proto })],
	['half a surrogate pair in an embed', (text) => text.insertEmbed(0, { title: half })],
	['half a surrogate pair in a key of a format', (text) => text.format(0, 2, { note: { [half]: 1 } })],
	// Yjs writes null for it, so the bytes are changed on the way.
	['a number out of range', (text) => text.insertEmbed(0, [false]), (update) => new Uint8Array(Buffer.from(Buffer.from(update).toString('latin1').replace('[false]', '[9e999]'), 'latin1'))],
	['many decimals', (text) => text.insertEmbed(0, Array.from({ length: 5000 }, (_, i) => (i % 9 + 1) / 10))]
])('answers in v1 for a document with %s', async (_name, change, rewrite = (update) => update) => {
	const doc = new Y.Doc();
	const text = doc.getText('text');
	for (let i = 0; i < 200; i++) text.insert(i % 7, 'xy');
	const authority = await authorityWith(Y.encodeStateAsUpdate(doc));
	expect(authority.answerSync('doc', [0], true).format).toBe(2);
	doc.once('update', (update) => expect(authority.admitUpdate('doc', rewrite(update)).ok).toBe(true));
	change(text);
	expectV1(authority);
	expectV1(authority);
	authority.destroy();
});

it('tries v2 again only once the document has doubled', async () => {
	const doc = new Y.Doc();
	doc.getText('text').insertEmbed(0, { word: 'word' });
	const authority = await authorityWith(Y.encodeStateAsUpdate(doc));
	// Only an attempt looks at the strings of an embed.
	const looked = vi.spyOn(String.prototype, 'isWellFormed');
	try {
		expect(authority.answerSync('doc', [0], true).format).toBe(1);
		expect(looked).toHaveBeenCalled();
		looked.mockClear();
		expect(authority.answerSync('doc', [0], true).format).toBe(1);
		expect(looked).not.toHaveBeenCalled();
	} finally { looked.mockRestore(); }
	for (let i = 0; i < 200; i++) doc.getText('text').insert(i % 5, 'xy');
	authority.applyUpdate('doc', Y.encodeStateAsUpdate(doc));
	expect(authority.answerSync('doc', [0], true).format).toBe(2);
	authority.destroy();
});

it('never answers with more than the byte limit of the document', async () => {
	const doc = new Y.Doc();
	doc.getMap('root').set('a', 1);
	const short = Y.encodeStateAsUpdate(doc);
	expect(Y.encodeStateAsUpdateV2(doc).length).toBeGreaterThan(short.length);
	doc.getText('text').insertEmbed(0, Array.from({ length: 5000 }, () => 0.1));
	for (const bytes of [short, Y.encodeStateAsUpdate(doc)]) {
		const authority = await authorityWith(bytes, { maxDocumentBytes: bytes.length });
		expectV1(authority);
		expect(authority.answerSync('doc', [0], true).diff.length).toBe(bytes.length);
		authority.destroy();
	}
});

it('answers in v1 while something waits, and for a document it does not hold', async () => {
	const source = new Y.Doc();
	for (let i = 0; i < 300; i++) source.getText('text').insert(i % 7, 'xy');
	const whole = Y.encodeStateAsUpdate(source), vector = Y.encodeStateVector(source);
	source.getText('text').insert(0, 'first');
	const later = Y.encodeStateVector(source);
	source.getText('text').insert(0, 'second');
	const authority = await authorityWith(whole);
	expect(authority.answerSync('doc', [0], true).format).toBe(2);
	expect(authority.admitUpdate('doc', Y.encodeStateAsUpdate(source, later)).ok).toBe(true);
	expectV1(authority);
	authority.applyUpdate('doc', Y.encodeStateAsUpdate(source, vector));
	expect(authority.answerSync('doc', [0], true).format).toBe(2);
	expect(authority.answerSync('other', [0], true)).toEqual({ format: 1, diff: null });
	// Only a client asks with [0]. A copy made without a state vector stays v1.
	expect(authority.answerSync('doc', null, true)).toEqual({ format: 1, diff: authority.diff('doc') });
	authority.destroy();
	for (const ws of [undefined, null, {}, { getUserData: () => ({}) }]) expect(connectionAcceptsCrdtV2(ws)).toBe(false);
});

it('says nothing about pieces while something waits', async () => {
	const book = guestbook();
	const authority = await authorityWith(Y.encodeStateAsUpdate(book));
	const vectors = [[0], null, undefined];
	for (const vector of vectors) expect(authority.answerSync('doc', vector, true)).toMatchObject({ format: 1, pieces: Y.encodeStateVector(book) });
	const vector = Y.encodeStateVector(book);
	book.getText('text').insert(0, 'first');
	const later = Y.encodeStateVector(book);
	book.getText('text').insert(0, 'second');
	expect(authority.admitUpdate('doc', Y.encodeStateAsUpdate(book, later)).ok).toBe(true);
	expectV1(authority);
	for (const vector of vectors) expect(authority.answerSync('doc', vector, true)).not.toHaveProperty('pieces');
	expect(authority.answerSync('doc', null, true).diff).toEqual(authority.diff('doc'));
	authority.applyUpdate('doc', Y.encodeStateAsUpdate(book, vector));
	expect(authority.answerSync('doc', [0], true)).toMatchObject({ format: 1, pieces: expect.any(Uint8Array) });
	expect(authority.answerSync('doc', vector, true)).not.toHaveProperty('pieces');
	authority.destroy();
});

it.each([
	['a short document', 1, () => { const doc = new Y.Doc(); doc.getMap('m').set('a', 1); return doc; }],
	['a text with many edits', 2, () => { const doc = new Y.Doc(); for (let i = 0; i < 300; i++) doc.getText('text').insert(i % 7, 'xy'); return doc; }],
	['a document that takes long', 1, () => { const book = guestbook(); for (let i = 0; i < 30; i++) book.getArray('a').delete(i * 90); return book; }]
])('brings the answer for %s into a document of the application', async (name, format, make) => {
	const source = make();
	const authority = await authorityWith(Y.encodeStateAsUpdate(source), { gc: false });
	const answer = authority.answerSync('doc', [0], true);
	expect(answer.format).toBe(format);
	expect('pieces' in answer).toBe(name === 'a document that takes long');
	// As it is, and as JSON over a transport of the application, among other fields.
	const wire = JSON.parse(JSON.stringify({ topic: 'doc', ...answer, diff: [...answer.diff], ...(answer.pieces && { pieces: [...answer.pieces] }) }));
	for (const reply of [answer, wire]) {
		const doc = new Y.Doc();
		const origins = [];
		doc.on('afterTransaction', (transaction) => { origins.push([transaction.origin, transaction.local]); });
		compared = 0;
		count(true);
		try { applySyncAnswer(doc, reply, 'server'); } finally { count(false); }
		expect(compared / 2).toBeLessThan(100_000);
		expect(origins).toEqual([['server', false]]);
		expect(Buffer.from(Y.encodeStateAsUpdate(doc))).toEqual(read(authority.diff('doc'), Y.applyUpdate));
		// Once more, onto what is there already, and an edit on top.
		doc.getText('text').insert(0, 'mine');
		const before = Y.encodeStateAsUpdate(doc);
		applySyncAnswer(doc, reply);
		expect(Buffer.from(Y.encodeStateAsUpdate(doc))).toEqual(Buffer.from(before));
	}
	authority.destroy();
});

it('changes nothing without a diff, and refuses what it cannot apply', () => {
	const doc = new Y.Doc();
	const changed = vi.fn();
	doc.on('afterTransaction', changed);
	for (const diff of [undefined, null, new Uint8Array(0), []]) applySyncAnswer(doc, { format: 1, diff });
	expect(changed).not.toHaveBeenCalled();
	for (const diff of ['AAA=', [256], {}]) expect(() => applySyncAnswer(doc, { diff })).toThrow('diff must be a Uint8Array or an array of bytes');
	expect(() => applySyncAnswer(doc, { diff: Uint8Array.of(9, 9) })).toThrow();
	// A second copy of yjs, as two versions in one installation are.
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const other = createRequire(import.meta.url)('yjs');
	expect(log).toHaveBeenCalledWith(expect.stringContaining('Yjs was already imported'));
	log.mockRestore();
	const foreign = new other.Doc();
	expect(() => applySyncAnswer(foreign, { diff: Y.encodeStateAsUpdate(doc) })).toThrow('npm ls yjs');
	expect(foreign.store.clients.size).toBe(0);
});

it.each(serverSurfaces)('lets a channel build a document that takes Yjs long in pieces on %s', async (_surface, boot) => {
	const server = await boot({ subscribe() {} });
	const { platform } = server;
	const book = guestbook();
	// The host removed 30 entries. Without gc the answer still has their content,
	// and only its deletes say that they are gone.
	for (let i = 0; i < 30; i++) book.getArray('a').delete(i * 90);
	const authority = await authorityWith(Y.encodeStateAsUpdate(book), { gc: false });
	const topic = CRDT_TOPIC_PREFIX + 'doc';
	compared = 0;
	count(true);
	Y.applyUpdate(new Y.Doc(), authority.diff('doc', [0]));
	count(false);
	const asOne = compared / 2;
	expect(asOne).toBeGreaterThan(1_000_000);
	let connection, channel, old, write = true;
	try {
		vi.resetModules();
		const client = await import('../src/client.js');
		const { createCrdtChannel } = await import('../src/plugins/crdt/channel.js');
		const Yc = await import('yjs');
		connection = client.connect({ url: server.wsUrl });
		client.on('rpc').subscribe(() => {});
		let socket;
		await vi.waitFor(() => { platform.forEachSubscriber('rpc', ws => { socket = ws; }); expect(socket).toBeDefined(); }, 4000);
		const replies = new Map(), sent = [];
		client.on('answer').subscribe(event => { if (event) replies.get(event.data.id)?.(event.data.reply); });
		let id = 0;
		const answer = (ws, sv) => {
			const { format, diff, pieces } = authority.answerSync('doc', sv, connectionAcceptsCrdtV2(ws));
			sent.push(pieces);
			return { topic: 'doc', access: { read: true, write }, format, diff: [...diff], ...(pieces && { pieces: [...pieces] }), sv: [...authority.stateVector('doc')] };
		};
		compared = 0;
		itemsOf.push(Yc.Item);
		count(true);
		channel = createCrdtChannel({ reconcileIntervalMs: 0, transport: {
			sendUpdate: bytes => authority.applyUpdate('doc', bytes),
			async sync(sv) {
				const reply = Promise.withResolvers(), n = ++id;
				client.on('request-' + n).subscribe(() => {});
				await vi.waitFor(() => expect(platform.subscribers('request-' + n)).toBe(1), 4000);
				await platform.subscribe(socket, topic);
				replies.set(n, reply.resolve);
				platform.send(socket, 'answer', 'reply', { id: n, reply: answer(socket, sv) });
				return reply.promise;
			}
		} });
		const list = channel.array('a');
		await vi.waitFor(() => expect(channel.synced).toBe(true), 8000);
		count(false);
		expect(sent[0]).toBeInstanceOf(Uint8Array);
		expect(list.length).toBe(2970);
		expect(list.toArray()).toEqual(book.getArray('a').toArray());
		// The channel built it for less than a tenth of what one update takes.
		expect(compared / 2).toBeLessThan(asOne / 10);

		// The right to write ends after an edit. The whole document comes once
		// more, and is built in pieces as well.
		list.insert(0, 'mine');
		await vi.waitFor(() => expect(Y.decodeStateVector(authority.stateVector('doc')).size).toBe(3001), 4000);
		write = false;
		compared = 0;
		count(true);
		channel.resync();
		await vi.waitFor(() => expect([channel.readOnly, channel.synced]).toEqual([true, true]), 8000);
		count(false);
		expect(sent.at(-1)).toBeInstanceOf(Uint8Array);
		expect(list.toArray()).toEqual(['mine', ...book.getArray('a').toArray()]);
		expect(compared / 2).toBeLessThan(asOne / 10);

		// A client that does not know the field gets one update and the same document.
		old = await connectRealClient(server.wsUrl);
		old.send({ type: 'hello', caps: ['crdt.protocol:1'] });
		old.send({ type: 'subscribe', topic: 'old', ref: 1 });
		expect(await old.waitFor(frame => frame?.type === 'subscribed' && frame.ref === 1, 4000)).not.toBeNull();
		platform.forEachSubscriber('old', ws => { platform.send(ws, 'answer', 'reply', answer(ws, [0])); });
		const { parsed } = await old.waitFor(frame => frame?.topic === 'answer', 4000);
		expect(parsed.data.format).toBe(1);
		expect(read(Uint8Array.from(parsed.data.diff), Y.applyUpdate)).toEqual(read(authority.diff('doc'), Y.applyUpdate));
	} finally {
		count(false);
		channel?.destroy();
		connection?.close();
		old?.close();
		authority.destroy();
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 20_000);
