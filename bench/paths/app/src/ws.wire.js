// What came with 0.6: binary frames for clients that read them, and shared documents.
import { createCrdtWireCodec, CRDT_TOPIC_PREFIX } from 'adapter/plugins/crdt';
import { createCrdtAuthority } from 'adapter/plugins/crdt/replica';
import * as Y from 'yjs';
import { message as plain } from './operations.js';

const text = new TextDecoder();
const place = { capability: 'bench.place:1', schemaVersion: 1, encode(/** @type {string} */ _event, /** @type {any} */ data) {
	const bytes = new Uint8Array(24), view = new DataView(bytes.buffer);
	view.setUint32(0, Number(data.n));
	view.setFloat64(4, Number(data.t));
	view.setFloat32(12, 1.5);
	view.setFloat32(16, 2.5);
	return bytes;
} };
const codec = createCrdtWireCodec(), authority = createCrdtAuthority();
await authority.acquire('page');
// One person who types. The document starts anew before it gets long.
let person = new Y.Doc(), typed = 0;
/** @type {Uint8Array} */
let edit;
const listen = () => person.on('update', (/** @type {Uint8Array} */ update) => { edit = update; });
listen();

/** @type {Record<string, (ws: any, message: any, platform: any) => any>} */
const operations = {
	place(_ws, message, platform) { platform.publishWire('bench', 'message', message, place); },
	type(_ws, _message, platform) {
		const words = person.getText('words');
		if (++typed % 5000 === 0) words.delete(0, words.length);
		words.insert(words.length, 'x');
		const bytes = authority.applyUpdate('page', edit);
		if (bytes) platform.publishWire(CRDT_TOPIC_PREFIX + 'page', 'crdt', { op: 'update', bytes: Array.from(bytes) }, codec);
	}
};

export const message = (/** @type {any} */ ws, /** @type {any} */ context) => {
	if (context.isBinary) return plain(ws, context);
	const value = JSON.parse(text.decode(context.data)), operation = operations[value.op];
	return operation === undefined ? plain(ws, context) : operation(ws, value, context.platform);
};
