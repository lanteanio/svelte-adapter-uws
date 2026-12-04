import { parentPort, workerData } from 'node:worker_threads';
import { WebSocket } from 'ws';
import { connect, on } from '../../src/client.js';
import { presence, presenceUpdate } from '../../src/plugins/presence/client.js';

// A worker gives each client its own singleton and a real socket. Supply the
// fixture cookie here in place of the browser cookie jar.
const { url, topic, token } = workerData;
globalThis.window = new EventTarget();
globalThis.WebSocket = class extends WebSocket {
	constructor(target) {
		super(target, { headers: { cookie: 'token=' + token } });
		this.addEventListener('message', ({ data }) => {
			if (typeof data === 'string' && JSON.parse(data).type === 'lease-ok') {
				parentPort.postMessage({ type: 'lease-ready' });
			}
		});
	}
};

const connection = connect({ url, maxReconnectAttempts: 0 });
let releaseTopic;
let releasePresence;
parentPort.on('message', ({ type, updates }) => {
	if (type === 'join') {
		releaseTopic = on(topic).subscribe(() => {});
		releasePresence = presence(topic, { maxAge: 0 }).subscribe((roster) => {
			parentPort.postMessage({ type: 'roster', roster });
		});
	} else if (type === 'update') {
		for (const fields of updates) presenceUpdate(topic, fields);
	} else if (type === 'leave') {
		releasePresence();
		releaseTopic();
		connection.close();
	}
});
