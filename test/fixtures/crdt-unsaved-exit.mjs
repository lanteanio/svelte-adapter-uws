// A server with one shared document. Its visitor edits and leaves, the server
// closes, and nothing but the document can keep the process alive.
import { once } from 'node:events';
import * as Y from 'yjs';
import { createTestServer } from '../../src/testing.js';
import { monotonicNow, setRuntimeEnv } from '../../src/runtime/runtime.js';
import { createCrdtAuthority } from '../../src/plugins/crdt/replica.js';

const fails = process.argv[2] === 'fails';
let left = 3;
const authority = createCrdtAuthority({
	debounceMaxWait: fails ? 1000 : 10_000,
	persist: {
		store() {
			if (fails) throw new Error('disk full');
			if (left-- > 0) throw Object.assign(new Error('busy'), { retryAfterMs: 300 });
			console.log('stored');
		}
	}
});
const server = await createTestServer({
	handler: {
		async message(ws, { data }) {
			const edit = Buffer.from(data);
			await authority.acquire('page');
			authority.applyUpdate('page', edit);
			ws.send('saved');
		},
		close: () => authority.release('page')
	}
});
const doc = new Y.Doc();
doc.getMap('page').set('key', 1);
const ws = new WebSocket(server.wsUrl);
await once(ws, 'open');
ws.send(Y.encodeStateAsUpdate(doc));
await once(ws, 'message');
ws.close();
await once(ws, 'close');
await server.close();
if (fails) {
	const later = monotonicNow() + 61_000;
	setRuntimeEnv({ clock: { monotonic: () => later } });
}
console.log('closed');
